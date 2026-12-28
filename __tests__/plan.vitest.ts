import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  FOREIGN_WORKFLOW_ID,
  planText,
  startStub,
} from "../test/stub-plan-server.mjs";
import {
  CIRCLE_ENV,
  HAS_BUSYBOX,
  HAS_GNU_WGET,
  ORB_VERSION,
  PLAN_SCRIPT,
  SHELLS,
  assertPlanRequest,
  assertPlanResponse,
  bloblessCloneWithStalledRemote,
  gitIn,
  gitWithExtraNumstat,
  repoWithChanges,
  repoWithIgnoredSubmodule,
  repoWithLongPath,
  runScript,
  toolsDir,
  which,
} from "./support/harness";

const TOKEN = "stub-token";

type Tools = NonNullable<Parameters<typeof toolsDir>[0]>;
const BUSYBOX_WGET_ONLY: [string, Record<string, string>, Tools] = [
  "busybox wget only",
  {},
  { without: ["curl"], busybox: ["wget"] },
];

type Stub = Awaited<ReturnType<typeof startStub>>;
let stubs: Stub[] = [];

const stub = async (
  options: { skip?: string[]; run?: string[] } = {},
): Promise<Stub> => {
  const started = await startStub({ token: TOKEN, ...options });
  stubs.push(started);
  return started;
};

afterEach(async () => {
  await Promise.all(stubs.map((s) => s.close()));
  stubs = [];
});

const emptyPlan = `trunk-dynamic-ci-plan\t1\nworkflow-id\t${CIRCLE_ENV.CIRCLE_WORKFLOW_ID}\n`;

const plan = (
  apiUrl: string,
  {
    env = {},
    cwd,
    shell,
    path,
  }: {
    env?: Record<string, string>;
    cwd?: string;
    shell?: readonly string[];
    path?: string;
  } = {},
) =>
  runScript({
    script: PLAN_SCRIPT,
    ...(shell === undefined ? {} : { shell }),
    ...(cwd === undefined ? {} : { cwd }),
    ...(path === undefined ? {} : { path }),
    env: {
      ...CIRCLE_ENV,
      CIRCLE_SHA1: "9f2c1b7c2b4c9d1e0a3f5b6c7d8e9f0a1b2c3d4e",
      PARAM_WORKFLOW: "build-and-test",
      PARAM_TRIGGER_TYPE: "github_oauth",
      PARAM_BASE_REVISION: "main",
      PARAM_API_TOKEN_ENV: "TRUNK_API_TOKEN",
      PARAM_API_URL: apiUrl,
      TRUNK_API_TOKEN: TOKEN,
      ...env,
    },
  });

describe.each(Object.entries(SHELLS))("plan.sh under %s", (_name, shell) => {
  it("sends a request the contract accepts and writes the plan unchanged", async () => {
    const server = await stub({ skip: ["unit-20-linux"], run: ["lint"] });
    const { dir, mergeBase, head } = repoWithChanges();

    const result = await plan(`${server.url}/plan`, {
      shell,
      cwd: dir,
      env: { CIRCLE_SHA1: head },
    });

    expect(result.status).toBe(0);
    expect(server.requests).toHaveLength(1);
    const [request] = server.requests;
    expect(request?.problems).toEqual([]);
    expect(request?.authorization).toBe(true);
    expect(request?.userAgent).toBe(`trunk-dynamic-ci-circleci-orb/${ORB_VERSION}`);
    const body = request?.body;
    assertPlanRequest(body);
    expect(body).toMatchObject({
      repo: { host: "github.com", owner: "acme", name: "widgets" },
      commitSha: head,
      baseSha: mergeBase,
      branch: "feature/widget-cache",
      prNumber: 4213,
      runId: CIRCLE_ENV.CIRCLE_WORKFLOW_ID,
      runAttempt: 1,
      triggeringActor: "octocat",
      eventName: "github_oauth",
      jobKeys: [],
      circleciProjectId: CIRCLE_ENV.CIRCLE_PROJECT_ID,
      circleciWorkflowName: "build-and-test",
      circleciPipelineId: CIRCLE_ENV.CIRCLE_PIPELINE_ID,
    });
    expect(body).not.toHaveProperty("ignoreSignals");
    expect(body).not.toHaveProperty("impacts");
    expect(result.plan).toBe(
      planText(body, { skip: ["unit-20-linux"], run: ["lint"] }),
    );
    expect(result.stdout).toContain("skip unit-20-linux");
  });

  it("diffs from the merge base with origin/<base-revision>", async () => {
    const server = await stub();
    const { dir, mergeBase, head } = repoWithChanges();

    await plan(`${server.url}/plan`, { shell, cwd: dir, env: { CIRCLE_SHA1: head } });

    expect(server.requests[0]?.body.changedFiles).toEqual({
      base: mergeBase,
      totalFiles: 5,
      totalAdditions: 5,
      totalDeletions: 3,
      files: [
        { path: "added with space é.txt", status: "added", additions: 2, deletions: 0 },
        { path: "gone.txt", status: "removed", additions: 0, deletions: 2 },
        { path: "keep.txt", status: "modified", additions: 2, deletions: 1 },
        {
          path: "moved.txt",
          previousPath: "same.txt",
          status: "renamed",
          additions: 0,
          deletions: 0,
        },
        {
          path: "new.txt",
          previousPath: "old.txt",
          status: "renamed",
          additions: 1,
          deletions: 0,
        },
      ],
    });
  });

  it("fails safe: a server error leaves a plan that lists no job", async () => {
    const server = await stub({ skip: ["unit-20-linux"] });
    const result = await plan(`${server.url}/error`, { shell });
    expect(result.status).toBe(0);
    expect(server.requests).toHaveLength(1);
    expect(result.plan).toBe(emptyPlan);
    expect(result.stderr).toContain("HTTP 500");
  });
});

describe("plan.sh request body", () => {
  it("sends no diff and a null baseSha for a push to the base branch", async () => {
    const server = await stub();
    const { dir, mergeBase } = repoWithChanges();

    await plan(`${server.url}/plan`, { cwd: dir, env: { CIRCLE_SHA1: mergeBase } });

    const body = server.requests[0]?.body;
    assertPlanRequest(body);
    expect(body.baseSha).toBeNull();
    expect(body).not.toHaveProperty("changedFiles");
  });

  it("sends no diff when there is no repository to diff", async () => {
    const server = await stub();
    await plan(`${server.url}/plan`);
    const body = server.requests[0]?.body;
    assertPlanRequest(body);
    expect(body.baseSha).toBeNull();
    expect(body).not.toHaveProperty("changedFiles");
  });

  it("sends no diff when base-revision does not exist", async () => {
    const server = await stub();
    const { dir, head } = repoWithChanges();
    await plan(`${server.url}/plan`, {
      cwd: dir,
      env: { CIRCLE_SHA1: head, PARAM_BASE_REVISION: "no-such-branch" },
    });
    const body = server.requests[0]?.body;
    expect(body.baseSha).toBeNull();
    expect(body).not.toHaveProperty("changedFiles");
  });

  it("sends no diff and a null baseSha when a path is too long to send", async () => {
    const server = await stub();
    const { dir, head } = repoWithLongPath();
    const result = await plan(`${server.url}/plan`, { cwd: dir, env: { CIRCLE_SHA1: head } });
    const body = server.requests[0]?.body;
    assertPlanRequest(body);
    expect(body.baseSha).toBeNull();
    expect(body).not.toHaveProperty("changedFiles");
    expect(result.stderr).toContain("could not diff");
  });

  it("sends no diff and a null baseSha when the two listings cannot be paired", async () => {
    const server = await stub();
    const { dir, head } = repoWithChanges();
    const result = await plan(`${server.url}/plan`, {
      cwd: dir,
      env: { CIRCLE_SHA1: head },
      path: toolsDir({ without: ["git"], extra: { git: gitWithExtraNumstat() } }),
    });
    const body = server.requests[0]?.body;
    assertPlanRequest(body);
    expect(body.baseSha).toBeNull();
    expect(body).not.toHaveProperty("changedFiles");
    expect(result.stderr).toContain("could not diff");
  });

  it("reads the host from the origin remote when CIRCLE_REPOSITORY_URL is unset", async () => {
    const server = await stub();
    const { dir, head } = repoWithChanges();
    gitIn(dir)("remote", "add", "origin", "https://gitlab.com/acme/widgets.git");
    await plan(`${server.url}/plan`, {
      cwd: dir,
      env: { CIRCLE_SHA1: head, CIRCLE_REPOSITORY_URL: "" },
    });
    expect(server.requests[0]?.body.repo).toEqual({ host: "gitlab.com", owner: "acme", name: "widgets" });
  });

  it("sends no eventName for CircleCI's <nil> placeholder", async () => {
    const server = await stub();
    await plan(`${server.url}/plan`, { env: { PARAM_TRIGGER_TYPE: "<nil>" } });
    expect(server.requests[0]?.body).not.toHaveProperty("eventName");
  });

  it("caps the files at 200 and keeps the totals", async () => {
    const server = await stub();
    const { dir, head } = repoWithChanges(250);
    await plan(`${server.url}/plan`, { cwd: dir, env: { CIRCLE_SHA1: head } });
    const body = server.requests[0]?.body;
    assertPlanRequest(body);
    expect(body.changedFiles.totalFiles).toBe(255);
    expect(body.changedFiles.files).toHaveLength(200);
    expect(body.changedFiles.totalAdditions).toBe(255);
  });

  it("lists a submodule change that .gitmodules says to ignore", async () => {
    const server = await stub();
    const { dir, head } = repoWithIgnoredSubmodule();
    await plan(`${server.url}/plan`, { cwd: dir, env: { CIRCLE_SHA1: head } });
    expect(server.requests[0]?.body.changedFiles.files).toMatchObject([{ path: "dep", status: "modified" }]);
  });

  it.each<[string, Tools]>([
    ["stops a stalled download at the time limit", { extra: { timeout: `#!/bin/sh\nshift\nexec "${which("timeout")}" 2 "$@"\n` }, without: ["timeout"] }],
    ["never starts a download without timeout", { without: ["timeout"] }],
  ])("%s, and sends no diff", async (_name, tools) => {
    const server = await stub();
    const { dir, head } = bloblessCloneWithStalledRemote();
    const started = Date.now();
    await plan(`${server.url}/plan`, {
      cwd: dir,
      env: { CIRCLE_SHA1: head },
      path: toolsDir(tools),
    });
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(server.requests[0]?.body.baseSha).toBeNull();
    expect(server.requests[0]?.body).not.toHaveProperty("changedFiles");
  }, 30_000);

  it("gives every git call what is left of one 90 s limit", async () => {
    const server = await stub();
    const { dir, head } = repoWithChanges();
    const log = join(mkdtempSync(join(tmpdir(), "dci-limits-")), "limits");
    const slow = `#!/bin/sh\ncase "$2" in git) echo "$1" >>"${log}"; "${which("sleep")}" 1 ;; esac\nexec "${which("timeout")}" "$@"\n`;
    await plan(`${server.url}/plan`, {
      cwd: dir,
      env: { CIRCLE_SHA1: head },
      path: toolsDir({ without: ["timeout"], extra: { timeout: slow } }),
    });
    const limits = readFileSync(log, "utf8").trim().split("\n").map(Number);
    expect(limits).toHaveLength(4);
    expect(limits[0]).toBeLessThanOrEqual(90);
    expect(limits[3]).toBeLessThanOrEqual(87);
    expect(limits[3]).toBeGreaterThan(60);
    expect(server.requests[0]?.body.changedFiles.totalFiles).toBe(5);
  }, 20_000);

  it.skipIf(!HAS_GNU_WGET)("keeps the user's wgetrc", async () => {
    const server = await stub();
    const rc = join(mkdtempSync(join(tmpdir(), "dci-wgetrc-")), "wgetrc");
    writeFileSync(rc, "use_proxy = on\nhttp_proxy = http://127.0.0.1:9/");
    const result = await plan(`${server.url}/plan`, {
      env: { WGETRC: rc },
      path: toolsDir({ without: ["curl"] }),
    });
    expect(server.requests).toHaveLength(0);
    expect(result.plan).toBe(emptyPlan);
  }, 40_000);

  it("passes job-keys, ignore-signals and impacts through", async () => {
    const server = await stub();
    await plan(`${server.url}/plan`, {
      env: {
        PARAM_JOB_KEYS: "unit-20-linux, lint ,",
        PARAM_IGNORE_SIGNALS: "estimated-cost,paths-filter",
        PARAM_IMPACTS: '[{"source":"tainted-packages","count":12}]',
      },
    });
    const body = server.requests[0]?.body;
    assertPlanRequest(body);
    expect(body.jobKeys).toEqual(["unit-20-linux", "lint"]);
    expect(body.ignoreSignals).toEqual(["estimated-cost", "paths-filter"]);
    expect(body.impacts).toEqual([{ source: "tainted-packages", count: 12 }]);
  });

  it("drops impacts that are not a JSON array", async () => {
    const server = await stub();
    const result = await plan(`${server.url}/plan`, {
      env: { PARAM_IMPACTS: "{not json" },
    });
    expect(server.requests[0]?.body).not.toHaveProperty("impacts");
    expect(result.stderr).toContain("impacts is not a JSON array");
  });

  it.each([
    ["git@github.com:acme/widgets.git", "github.com"],
    ["https://github.com/acme/widgets", "github.com"],
    ["https://www.github.com/acme/widgets.git", "github.com"],
    ["ssh://git@github.com/acme/widgets.git", "github.com"],
  ])("reads the repository from %s", async (remote, host) => {
    const server = await stub();
    await plan(`${server.url}/plan`, { env: { CIRCLE_REPOSITORY_URL: remote } });
    expect(server.requests[0]?.body.repo).toEqual({ host, owner: "acme", name: "widgets" });
  });

  it("falls back to the project user and repository names", async () => {
    const server = await stub();
    await plan(`${server.url}/plan`, {
      env: { CIRCLE_REPOSITORY_URL: "", CIRCLE_PROJECT_USERNAME: "other", CIRCLE_PROJECT_REPONAME: "repo" },
    });
    expect(server.requests[0]?.body.repo).toEqual({ host: "github.com", owner: "other", name: "repo" });
  });

  it("sends a null prNumber and no eventName when they are unset", async () => {
    const server = await stub();
    await plan(`${server.url}/plan`, {
      env: { CIRCLE_PULL_REQUEST: "", PARAM_TRIGGER_TYPE: "", CIRCLE_USERNAME: "" },
    });
    const body = server.requests[0]?.body;
    assertPlanRequest(body);
    expect(body.prNumber).toBeNull();
    expect(body).not.toHaveProperty("eventName");
    expect(body).not.toHaveProperty("triggeringActor");
  });

  it("reads the token from the variable api-token-env names", async () => {
    const server = await stub();
    await plan(`${server.url}/plan`, {
      env: { PARAM_API_TOKEN_ENV: "MY_TRUNK_KEY", TRUNK_API_TOKEN: "", MY_TRUNK_KEY: TOKEN },
    });
    expect(server.requests[0]?.authorization).toBe(true);
  });

  it.skipIf(!HAS_GNU_WGET)("uses GNU wget when curl is missing", async () => {
    const server = await stub({ skip: ["unit-20-linux"] });
    const result = await plan(`${server.url}/plan`, {
      path: toolsDir({ without: ["curl"] }),
    });
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]?.problems).toEqual([]);
    expect(server.requests[0]?.authorization).toBe(true);
    expect(result.plan).toContain("job\tskip\tunit-20-linux\t");
  });
});

describe("plan.sh fails safe", () => {
  it.each([
    ["garbage", "a 200 that is not JSON"],
    ["no-plan", "a 200 with no circleciPlan"],
    ["bad-header", "a plan in an unknown format"],
  ])("on %s (%s)", async (scenario) => {
    const server = await stub({ skip: ["unit-20-linux"] });
    const result = await plan(`${server.url}/${scenario}`);
    expect(result.status).toBe(0);
    expect(server.requests).toHaveLength(1);
    expect(result.plan).toBe(emptyPlan);
  });

  it("when the server cannot be reached", async () => {
    const result = await plan("http://127.0.0.1:9");
    expect(result.status).toBe(0);
    expect(result.plan).toBe(emptyPlan);
    expect(result.stderr).toContain("could not be made");
  });

  it.each<[string, Record<string, string>, Tools]>([
    ["no API key", { TRUNK_API_TOKEN: "" }, {}],
    ["no CIRCLE_PROJECT_ID", { CIRCLE_PROJECT_ID: "" }, {}],
    ["no workflow parameter", { PARAM_WORKFLOW: "" }, {}],
    ["no repository", { CIRCLE_REPOSITORY_URL: "", CIRCLE_PROJECT_USERNAME: "" }, {}],
    ["a tag", { CIRCLE_TAG: "v1.2.3" }, {}],
    ["a schedule", { PARAM_TRIGGER_TYPE: "schedule" }, {}],
    ["a key that would break out of the header", { TRUNK_API_TOKEN: 'a"b' }, {}],
    ...(HAS_BUSYBOX ? [BUSYBOX_WGET_ONLY] : []),
    ["no jq", {}, { without: ["jq"] }],
    ["neither curl nor wget", {}, { without: ["curl", "wget"] }],
    ["wget but no timeout", {}, { without: ["curl", "timeout"] }],
  ])("with %s, and makes no request", async (_name, env, tools) => {
    const server = await stub({ skip: ["unit-20-linux"] });
    const result = await plan(`${server.url}/plan`, {
      env,
      path: toolsDir(tools),
    });
    expect(result.status).toBe(0);
    expect(server.requests).toHaveLength(0);
    expect(result.plan).toBe(emptyPlan);
    expect(result.stdout).toContain("every job runs");
  });

  it.each(["curl", ...(HAS_GNU_WGET ? ["wget"] : [])])("never passes the API key to %s as an argument", async (tool) => {
    const server = await stub();
    const log = join(mkdtempSync(join(tmpdir(), "dci-argv-")), "argv");
    const spy = `#!/bin/sh\nprintf '%s\\n' "$@" >>"${log}"\nexec "${which(tool)}" "$@"\n`;
    await plan(`${server.url}/plan`, {
      path: toolsDir({ without: ["curl", tool], extra: { [tool]: spy } }),
    });
    expect(server.requests[0]?.authorization).toBe(true);
    expect(readFileSync(log, "utf8")).not.toContain(TOKEN);
  });

  it("never prints the API key", async () => {
    const server = await stub();
    const result = await plan(`${server.url}/error`);
    expect(`${result.stdout}${result.stderr}`).not.toContain(TOKEN);
  });
});

describe("the stub", () => {
  it("answers with a response the contract accepts", async () => {
    const server = await stub({ skip: ["a"], run: ["b"] });
    for (const scenario of ["plan", "foreign"]) {
      const response = await fetch(`${server.url}/${scenario}/v2/dynamic-ci/generate-circleci-plan`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${TOKEN}`,
          "user-agent": "trunk-dynamic-ci-circleci-orb/test",
        },
        body: JSON.stringify({
          repo: { host: "github.com", owner: "acme", name: "widgets" },
          commitSha: "c",
          baseSha: null,
          branch: "b",
          prNumber: null,
          runId: "w",
          runAttempt: 1,
          jobKeys: [],
          circleciProjectId: "p",
          circleciWorkflowName: "n",
          circleciPipelineId: "i",
        }),
      });
      const answer = (await response.json()) as { circleciPlan: string };
      assertPlanResponse(answer);
      expect(answer.circleciPlan.includes(FOREIGN_WORKFLOW_ID)).toBe(scenario === "foreign");
    }
  });
});
