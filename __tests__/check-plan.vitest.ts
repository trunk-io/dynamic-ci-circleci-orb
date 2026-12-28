import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { planText } from "../test/stub-plan-server.mjs";
import { CIRCLE_ENV, ROOT } from "./support/harness";

const SHA = "9f2c1b7c2b4c9d1e0a3f5b6c7d8e9f0a1b2c3d4e";

const check = (eventName: string | undefined) => {
  const dir = mkdtempSync(join(tmpdir(), "dci-check-"));
  const body = {
    repo: { host: "github.com", owner: "acme", name: "widgets" },
    commitSha: SHA,
    baseSha: null,
    branch: "main",
    prNumber: null,
    runId: CIRCLE_ENV.CIRCLE_WORKFLOW_ID,
    runAttempt: 1,
    jobKeys: [],
    circleciProjectId: CIRCLE_ENV.CIRCLE_PROJECT_ID,
    circleciWorkflowName: "integration-skip",
    circleciPipelineId: CIRCLE_ENV.CIRCLE_PIPELINE_ID,
    ...(eventName === undefined ? {} : { eventName }),
  };
  writeFileSync(join(dir, "log.jsonl"), `${JSON.stringify({ body, problems: [] })}\n`);
  writeFileSync(join(dir, "plan.txt"), planText(body, { skip: ["a"], run: [] }));
  return spawnSync(
    "node",
    [
      join(ROOT, "test/check-plan.mjs"),
      "--scenario", "plan",
      "--workflow", "integration-skip",
      "--log", join(dir, "log.jsonl"),
      "--plan", join(dir, "plan.txt"),
      "--skip", "a",
      "--run", "",
    ],
    { encoding: "utf8", env: { ...process.env, ...CIRCLE_ENV, CIRCLE_SHA1: SHA } },
  );
};

describe("check-plan.mjs, the first-release trigger type check", () => {
  it.each(["github_app", "github_oauth", "bitbucket_cloud", "webhook", "schedule", "api"])(
    "passes for %s and prints it",
    (eventName) => {
      const result = check(eventName);
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      expect(result.stdout).toContain(`pipeline.trigger.type as sent: "${eventName}"`);
    },
  );

  it.each([
    ["no eventName", undefined, "undefined"],
    ["an empty one", "", '""'],
    ["CircleCI's <nil>", "<nil>", '"<nil>"'],
    ["the retired trigger_source value", "scheduled_pipeline", '"scheduled_pipeline"'],
    ["an unknown type", "gitlab", '"gitlab"'],
  ])("fails for %s, printing the raw value", (_name, eventName, printed) => {
    const result = check(eventName);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`eventName ${printed} is not a pipeline.trigger.type`);
  });
});
