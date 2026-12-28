import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FOREIGN_WORKFLOW_ID } from "../test/stub-plan-server.mjs";
import {
  CIRCLE_ENV,
  DECIDE_SCRIPT,
  HAS_BUSYBOX,
  ROOT,
  SHELLS,
  runScript,
  toolsDir,
  writePlan,
} from "./support/harness";

const WORKFLOW_ID = CIRCLE_ENV.CIRCLE_WORKFLOW_ID;

const planFor = (workflowId: string, ...jobs: string[]): string =>
  [
    "trunk-dynamic-ci-plan\t1",
    `workflow-id\t${workflowId}`,
    "workflow-name\tbuild-and-test",
    `pipeline-id\t${CIRCLE_ENV.CIRCLE_PIPELINE_ID}`,
    `project-id\t${CIRCLE_ENV.CIRCLE_PROJECT_ID}`,
    "repo\tgithub.com/acme/widgets",
    "commit\t9f2c1b7c2b4c9d1e0a3f5b6c7d8e9f0a1b2c3d4e",
    "branch\tfeature/widget-cache",
    "pr\t",
    ...jobs,
  ]
    .map((line) => `${line}\n`)
    .join("");

const agent = (exitCode = 0) => {
  const log = join(mkdtempSync(join(tmpdir(), "dci-agent-")), "calls");
  return {
    log,
    script: `#!/bin/sh\necho "$*" >> "${log}"\nexit ${exitCode}\n`,
  };
};

const decide = async ({
  plan,
  job = "unit-20-linux",
  shell,
  busyboxAwk = false,
  haltExit = 0,
}: {
  plan: string | undefined;
  job?: string;
  shell: readonly string[];
  busyboxAwk?: boolean;
  haltExit?: number;
}) => {
  const fake = agent(haltExit);
  const workspace = mkdtempSync(join(tmpdir(), "dci-ws-"));
  if (plan !== undefined) {
    writePlan(workspace, plan);
  }
  const result = await runScript({
    script: DECIDE_SCRIPT,
    shell,
    workspace,
    path: toolsDir({
      without: ["git", "jq", "curl", "wget", "cut"],
      busybox: busyboxAwk ? ["awk"] : [],
      extra: { "circleci-agent": fake.script },
    }),
    env: { CIRCLE_WORKFLOW_ID: WORKFLOW_ID, CIRCLE_JOB: job },
  });
  const calls = existsSync(fake.log)
    ? readFileSync(fake.log, "utf8").trim().split("\n")
    : [];
  return { ...result, calls };
};

const variants = Object.entries(SHELLS).flatMap(([name, shell]) => [
  { name, shell, busyboxAwk: false },
  ...(HAS_BUSYBOX ? [{ name: `${name} with busybox awk`, shell, busyboxAwk: true }] : []),
]);

describe.each(variants)("decide.sh under $name", ({ shell, busyboxAwk }) => {
  it("halts a job the plan skips", async () => {
    const result = await decide({
      shell,
      busyboxAwk,
      plan: planFor(
        WORKFLOW_ID,
        "job\trun\tlint\tRunning.",
        "job\tskip\tunit-20-linux\tSkipping: no changed file has ever broken this job.",
      ),
    });
    expect(result.status).toBe(0);
    expect(result.calls).toEqual(["step halt"]);
    expect(result.stdout).toContain("no changed file has ever broken this job");
  });

  it.each([
    ["the plan runs it", planFor(WORKFLOW_ID, "job\trun\tunit-20-linux\tRunning.")],
    ["the plan does not list it", planFor(WORKFLOW_ID, "job\tskip\tlint\tSkipping.")],
    ["only a longer name is skipped", planFor(WORKFLOW_ID, "job\tskip\tunit-20-linux-extra\tSkipping.")],
    ["the plan lists no job (the fail-safe plan)", planFor(WORKFLOW_ID)],
    ["the plan is for another workflow (a rerun)", planFor(FOREIGN_WORKFLOW_ID, "job\tskip\tunit-20-linux\tSkipping.")],
    ["the plan has no workflow id", "trunk-dynamic-ci-plan\t1\njob\tskip\tunit-20-linux\tSkipping.\n"],
    ["the plan is in an unknown format", "trunk-dynamic-ci-plan\t2\nworkflow-id\t" + WORKFLOW_ID + "\njob\tskip\tunit-20-linux\tx\n"],
    ["the plan file is empty", ""],
    ["there is no plan file", undefined],
  ])("runs the job when %s", async (_why, plan) => {
    const result = await decide({ shell, busyboxAwk, plan });
    expect(result.status).toBe(0);
    expect(result.calls).toEqual([]);
    expect(result.stdout).toContain("runs");
  });

  it("matches job names exactly, regex characters included", async () => {
    const plan = planFor(WORKFLOW_ID, "job\tskip\ttest (a.b)*\tSkipping.");
    expect((await decide({ shell, busyboxAwk, plan, job: "test (a.b)*" })).calls).toEqual(["step halt"]);
    expect((await decide({ shell, busyboxAwk, plan, job: "test (aXb)" })).calls).toEqual([]);
  });

  it.each([
    ["3.1", "3.10"],
    ["1000", "1e3"],
  ])("does not read job %s as the skipped job %s", async (job, skipped) => {
    const plan = planFor(WORKFLOW_ID, `job\tskip\t${skipped}\tSkipping.`, `job\trun\t${job}\tRunning.`);
    expect((await decide({ shell, busyboxAwk, plan, job })).calls).toEqual([]);
    expect((await decide({ shell, busyboxAwk, plan, job: skipped })).calls).toEqual(["step halt"]);
  });

  it("exits 0 and runs the job when the halt fails", async () => {
    const result = await decide({
      shell,
      busyboxAwk,
      haltExit: 1,
      plan: planFor(WORKFLOW_ID, "job\tskip\tunit-20-linux\tSkipping."),
    });
    expect(result.status).toBe(0);
    expect(result.calls).toEqual(["step halt"]);
    expect(result.stdout).toContain("could not halt");
  });
});

describe("the decide command", () => {
  it("names its step Trunk Dynamic CI, which ingestion reads as the halt", () => {
    const command = readFileSync(join(ROOT, "src/commands/decide.yml"), "utf8");
    const names = [...command.matchAll(/^\s+name: (.+)$/gmu)].map((m) => m[1]);
    expect(names).toEqual(["Trunk Dynamic CI"]);
  });
});
