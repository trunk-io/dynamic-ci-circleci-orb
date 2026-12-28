#!/usr/bin/env node
// Run after the plan command in an integration job: checks what it sent the stub and what it wrote.
import { existsSync, readFileSync } from "node:fs";
import { FOREIGN_WORKFLOW_ID, planText } from "./stub-plan-server.mjs";

const args = new Map();
for (let i = 2; i < process.argv.length; i += 2) {
  args.set(process.argv[i].replace(/^--/u, ""), process.argv[i + 1] ?? "");
}
const list = (value) =>
  (value ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "");

// The keys of trunk2's CIRCLECI_TRIGGER_KINDS (public-api wire.ts): the trigger types circleciTriggerKind maps.
const MAPPED_TRIGGER_TYPES = {
  github_app: "push",
  github_oauth: "push",
  github_server: "push",
  bitbucket_cloud: "push",
  bitbucket_dc: "push",
  forgejo: "push",
  webhook: "push",
  schedule: "schedule",
  api: "api",
};

const scenario = args.get("scenario");
const workflow = args.get("workflow");
const skip = list(args.get("skip"));
const run = list(args.get("run"));
const failures = [];
const fail = (message) => failures.push(message);

const requests = existsSync(args.get("log"))
  ? readFileSync(args.get("log"), "utf8")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line))
  : [];
const plan = existsSync(args.get("plan"))
  ? readFileSync(args.get("plan"), "utf8")
  : undefined;

if (requests.length !== 1) {
  fail(`expected one plan request, got ${requests.length}`);
}
const [request] = requests;
if (request !== undefined) {
  if (request.problems.length > 0) {
    fail(`the stub rejected the request: ${request.problems.join("; ")}`);
  }
  const { body } = request;
  const expected = {
    runId: process.env.CIRCLE_WORKFLOW_ID,
    commitSha: process.env.CIRCLE_SHA1,
    circleciPipelineId: process.env.CIRCLE_PIPELINE_ID,
    circleciProjectId: process.env.CIRCLE_PROJECT_ID,
    circleciWorkflowName: workflow,
  };
  const triggerType = body?.eventName;
  console.log(`pipeline.trigger.type as sent: ${JSON.stringify(triggerType)}`);
  if (
    typeof triggerType !== "string" ||
    !Object.hasOwn(MAPPED_TRIGGER_TYPES, triggerType)
  ) {
    fail(
      `eventName ${JSON.stringify(triggerType)} is not a pipeline.trigger.type that circleciTriggerKind maps (${Object.keys(MAPPED_TRIGGER_TYPES).join(", ")})`,
    );
  } else {
    console.log(`stored as: ${MAPPED_TRIGGER_TYPES[triggerType]}`);
  }
  for (const [key, value] of Object.entries(expected)) {
    if (body?.[key] !== value) {
      fail(`${key} is ${JSON.stringify(body?.[key])}, expected ${JSON.stringify(value)}`);
    }
  }
  console.log(
    JSON.stringify(
      {
        ...body,
        changedFiles:
          body?.changedFiles === undefined
            ? undefined
            : { ...body.changedFiles, files: `${body.changedFiles.files.length} files` },
      },
      null,
      2,
    ),
  );
}

const empty = `trunk-dynamic-ci-plan\t1\nworkflow-id\t${process.env.CIRCLE_WORKFLOW_ID}\n`;
if (plan === undefined) {
  fail("no plan file was written");
} else if (scenario === "plan" && request !== undefined) {
  if (plan !== planText(request.body, { skip, run })) {
    fail("the plan file is not the server's circleciPlan, unchanged");
  }
} else if (scenario === "foreign") {
  if (!plan.includes(`workflow-id\t${FOREIGN_WORKFLOW_ID}\n`)) {
    fail("the plan file is not the foreign workflow's plan");
  }
} else if (plan !== empty) {
  fail("the plan file is not the empty plan for this workflow");
}
console.log(plan);

if (failures.length > 0) {
  for (const failure of failures) console.error(`FAIL: ${failure}`);
  process.exit(1);
}
