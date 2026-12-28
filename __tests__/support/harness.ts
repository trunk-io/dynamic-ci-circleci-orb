import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import Ajv, { type ValidateFunction } from "ajv";
import contract from "../../src/schema/dynamic-ci-contract.json" with { type: "json" };

export const ROOT = resolve(import.meta.dirname, "../..");
export const PLAN_SCRIPT = join(ROOT, "src/scripts/plan.sh");
export const DECIDE_SCRIPT = join(ROOT, "src/scripts/decide.sh");
export const ORB_VERSION = /^ORB_VERSION=(.+)$/mu.exec(
  readFileSync(PLAN_SCRIPT, "utf8"),
)?.[1];

const ajv = new Ajv({ strict: false, allErrors: true });
ajv.addSchema({ $id: "contract", components: contract.components });

const validator = (name: string): ValidateFunction => {
  const validate = ajv.getSchema(`contract#/components/schemas/${name}`);
  if (validate === undefined) {
    throw new Error(`the contract declares no ${name} schema`);
  }
  return validate;
};

const check =
  (name: string) =>
  (value: unknown): void => {
    const validate = validator(name);
    if (!validate(value)) {
      throw new Error(
        `not a valid ${name}: ${ajv.errorsText(validate.errors)}\n${JSON.stringify(value, null, 2)}`,
      );
    }
  };

export const assertPlanRequest = check("CircleciPlanRequest");
export const assertPlanResponse = check("CircleciPlan");

export const which = (tool: string): string | undefined => {
  try {
    return execFileSync("sh", ["-c", `command -v ${tool}`], {
      encoding: "utf8",
    }).trim();
  } catch {
    return undefined;
  }
};

export const HAS_BUSYBOX = which("busybox") !== undefined;
export const HAS_GNU_WGET = (() => {
  try {
    return execFileSync("wget", ["--version"], { encoding: "utf8" }).startsWith("GNU Wget");
  } catch {
    return false;
  }
})();

export const SHELLS: Record<string, string[]> = {
  sh: ["sh"],
  ...(which("dash") === undefined ? {} : { dash: ["dash"] }),
  ...(HAS_BUSYBOX ? { "busybox sh": ["busybox", "sh"] } : {}),
};

const BASE_TOOLS = [
  "sh",
  "dash",
  "busybox",
  "git",
  "jq",
  "curl",
  "wget",
  "awk",
  "cut",
  "date",
  "head",
  "tr",
  "mkdir",
  "mktemp",
  "mv",
  "rm",
  "cat",
  "printenv",
  "timeout",
];

export const toolsDir = ({
  without = [],
  busybox = [],
  extra = {},
}: {
  without?: readonly string[];
  busybox?: readonly string[];
  extra?: Record<string, string>;
} = {}): string => {
  const dir = mkdtempSync(join(tmpdir(), "dci-bin-"));
  for (const tool of BASE_TOOLS) {
    if (without.includes(tool)) continue;
    const target = busybox.includes(tool) ? which("busybox") : which(tool);
    if (target !== undefined && target !== "") {
      symlinkSync(target, join(dir, tool));
    }
  }
  for (const [name, script] of Object.entries(extra)) {
    writeFileSync(join(dir, name), script, { mode: 0o755 });
  }
  return dir;
};

export const CIRCLE_ENV = {
  CIRCLE_REPOSITORY_URL: "git@github.com:acme/widgets.git",
  CIRCLE_PROJECT_USERNAME: "acme",
  CIRCLE_PROJECT_REPONAME: "widgets",
  CIRCLE_BRANCH: "feature/widget-cache",
  CIRCLE_PULL_REQUEST: "https://github.com/acme/widgets/pull/4213",
  CIRCLE_WORKFLOW_ID: "1853b6e8-2b6a-4d5f-a113-361a7e7e946b",
  CIRCLE_PIPELINE_ID: "0c9f8e7d-6b5a-4c3d-9e2f-1a0b9c8d7e6f",
  CIRCLE_PROJECT_ID: "6b1c7d2e-0f3a-4b5c-8d9e-1a2b3c4d5e6f",
  CIRCLE_USERNAME: "octocat",
  CIRCLE_JOB: "unit-20-linux",
} as const;

export interface RunResult {
  status: number | null;
  stdout: string;
  stderr: string;
  plan: string | undefined;
}

export const runScript = async ({
  script,
  shell = ["dash"],
  env,
  cwd,
  path,
  workspace = mkdtempSync(join(tmpdir(), "dci-ws-")),
}: {
  script: string;
  shell?: readonly string[];
  env: Record<string, string>;
  cwd?: string;
  path?: string;
  workspace?: string;
}): Promise<RunResult & { workspace: string }> => {
  const [command, ...args] = shell;
  const child = spawn(command ?? "sh", [...args, script], {
    cwd: cwd ?? mkdtempSync(join(tmpdir(), "dci-cwd-")),
    env: {
      PATH: path ?? process.env["PATH"] ?? "",
      HOME: workspace,
      TRUNK_DCI_WORKSPACE: workspace,
      ...env,
    },
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  const status = await new Promise<number | null>((done) =>
    child.on("close", done),
  );
  const planFile = join(workspace, "trunk-dynamic-ci/plan.txt");
  return {
    status,
    stdout,
    stderr,
    plan: existsSync(planFile) ? readFileSync(planFile, "utf8") : undefined,
    workspace,
  };
};

export const writePlan = (workspace: string, text: string): void => {
  mkdirSync(join(workspace, "trunk-dynamic-ci"), { recursive: true });
  writeFileSync(join(workspace, "trunk-dynamic-ci/plan.txt"), text);
};

export const gitIn = (dir: string) => (...args: readonly string[]): string =>
  execFileSync("git", [...args], {
    cwd: dir,
    encoding: "utf8",
    env: {
      PATH: process.env["PATH"] ?? "",
      HOME: dir,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  }).trim();

/**
 * `origin/main` holds `keep.txt`, `old.txt` and `gone.txt`; the checkout edits, renames, deletes and adds,
 * plus `extra` new files. `main` moves on after the branch point, so only a merge-base diff is right.
 */
export const repoWithChanges = (
  extra = 0,
): { dir: string; mergeBase: string; head: string } => {
  const dir = mkdtempSync(join(tmpdir(), "dci-repo-"));
  const git = gitIn(dir);
  const write = (path: string, content: string): void =>
    writeFileSync(join(dir, path), content);
  git("init", "--quiet", "--initial-branch=main");
  write("keep.txt", "a\nb\nc\n");
  write("old.txt", `${Array.from({ length: 20 }, (_u, i) => i).join("\n")}\n`);
  write("gone.txt", "x\ny\n");
  write("same.txt", "unchanged by the rename\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "base");
  const mergeBase = git("rev-parse", "HEAD");
  git("checkout", "--quiet", "-b", "feature");
  write("keep.txt", "a\nB\nc\nd\n");
  git("mv", "old.txt", "new.txt");
  write("new.txt", `${Array.from({ length: 21 }, (_u, i) => i).join("\n")}\n`);
  git("rm", "--quiet", "gone.txt");
  git("mv", "same.txt", "moved.txt");
  write("added with space é.txt", "1\n2\n");
  if (extra > 0) {
    mkdirSync(join(dir, "many"));
    for (let i = 0; i < extra; i += 1) {
      write(join("many", `f${String(i).padStart(4, "0")}.txt`), "1\n");
    }
  }
  git("add", ".");
  git("commit", "--quiet", "-m", "change");
  const head = git("rev-parse", "HEAD");
  git("checkout", "--quiet", "main");
  write("main-only.txt", "m\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "main moves on");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("checkout", "--quiet", "feature");
  git("branch", "--quiet", "-D", "main");
  return { dir, mergeBase, head };
};

/** `feature` moves a submodule that `.gitmodules` tells git to ignore. */
export const repoWithIgnoredSubmodule = (): { dir: string; head: string } => {
  const { dir } = repoWithChanges();
  const git = gitIn(dir);
  const gitlink = (sha: string) =>
    git("update-index", "--add", "--cacheinfo", `160000,${sha},dep`);
  writeFileSync(
    join(dir, ".gitmodules"),
    '[submodule "dep"]\n\tpath = dep\n\turl = ../dep\n\tignore = all\n',
  );
  git("add", ".gitmodules");
  gitlink("1".repeat(40));
  git("commit", "--quiet", "-m", "add dep");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  gitlink("2".repeat(40));
  git("commit", "--quiet", "-m", "move dep");
  return { dir, head: git("rev-parse", "HEAD") };
};

/** A blobless clone whose remote accepts a connection and never answers. */
export const bloblessCloneWithStalledRemote = (): { dir: string; head: string } => {
  const { dir: origin, head } = repoWithChanges();
  gitIn(origin)("config", "uploadpack.allowFilter", "true");
  gitIn(origin)("branch", "main", "refs/remotes/origin/main");
  const parent = mkdtempSync(join(tmpdir(), "dci-clone-"));
  gitIn(parent)("clone", "--quiet", "--no-checkout", "--filter=blob:none", `file://${origin}`, "c");
  const dir = join(parent, "c");
  const stalled = join(parent, "stalled");
  writeFileSync(stalled, `#!/bin/sh\nexec "${which("sleep")}" 20\n`, { mode: 0o755 });
  gitIn(dir)("config", "remote.origin.uploadpack", stalled);
  return { dir, head };
};

export const repoWithLongPath = (): { dir: string; head: string } => {
  const { dir, mergeBase } = repoWithChanges();
  const git = gitIn(dir);
  const run = (args: readonly string[], input: string): string =>
    execFileSync("git", [...args], { cwd: dir, input, encoding: "utf8" }).trim();
  const blob = run(["hash-object", "-w", "--stdin"], "deep\n");
  let entry = `100644 blob ${blob}\tleaf.txt\n`;
  for (let level = 0; level < 20; level += 1) {
    const tree = run(["mktree"], entry);
    entry = `040000 tree ${tree}\t${"d".repeat(240)}${level}\n`;
  }
  const base = git("ls-tree", mergeBase);
  const tree = run(["mktree"], `${base}\n${entry}`);
  const head = git("commit-tree", tree, "-p", mergeBase, "-m", "deep");
  return { dir, head };
};

export const gitWithExtraNumstat = (): string => {
  const real = which("git");
  return `#!/bin/sh\ncase " $* " in\n*" --numstat "*) "${real}" "$@" && printf '1\\t0\\tunpaired.txt\\000' ;;\n*) exec "${real}" "$@" ;;\nesac\n`;
};
