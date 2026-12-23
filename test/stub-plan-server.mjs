#!/usr/bin/env node
// A stand-in for POST /v2/dynamic-ci/generate-circleci-plan. The first path segment picks the answer, so one
// server serves every scenario: /plan, /foreign (a plan for another workflow), /error, /garbage, /no-plan.
import { appendFileSync } from "node:fs";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";

export const PLAN_PATH = "/v2/dynamic-ci/generate-circleci-plan";
export const USER_AGENT_PREFIX = "trunk-dynamic-ci-circleci-orb/";
export const FOREIGN_WORKFLOW_ID = "00000000-0000-4000-8000-00000000f0e1";

const REQUIRED = [
  "repo",
  "commitSha",
  "branch",
  "runId",
  "runAttempt",
  "circleciProjectId",
  "circleciWorkflowName",
  "circleciPipelineId",
];

export const problemsOf = (body) => {
  if (body === null || typeof body !== "object") {
    return ["the body is not a JSON object"];
  }
  const problems = REQUIRED.filter((key) => !(key in body)).map(
    (key) => `missing ${key}`,
  );
  if (body.runAttempt !== 1) problems.push("runAttempt is not 1");
  if (!("baseSha" in body)) problems.push("missing baseSha");
  if (!("prNumber" in body)) problems.push("missing prNumber");
  if (!Array.isArray(body.jobKeys)) problems.push("jobKeys is not an array");
  if (body.changedFiles !== undefined && body.changedFiles.files.length === 0) {
    problems.push("changedFiles is an empty list");
  }
  return problems;
};

const field = (value) => String(value ?? "").replaceAll(/[\t\r\n]/gu, " ");

export const planText = (body, { skip = [], run = [], workflowId }) =>
  [
    ["trunk-dynamic-ci-plan", "1"],
    ["workflow-id", workflowId ?? body.runId],
    ["workflow-name", body.circleciWorkflowName],
    ["pipeline-id", body.circleciPipelineId],
    ["project-id", body.circleciProjectId],
    ["repo", `${body.repo.host}/${body.repo.owner}/${body.repo.name}`],
    ["commit", body.commitSha],
    ["branch", body.branch],
    ["pr", body.prNumber === null ? "" : String(body.prNumber)],
  ]
    .map(([key, value]) => `${key}\t${field(value)}`)
    .concat(skip.map((name) => `job\tskip\t${name}\tSkipping: the stub said so.`))
    .concat(run.map((name) => `job\trun\t${name}\tRunning: the stub said so.`))
    .map((line) => `${line}\n`)
    .join("");

const verdict = (name, run) => ({
  jobKey: name,
  run,
  summary: run ? "Running: the stub said so." : "Skipping: the stub said so.",
  signals: [],
});

export const answerFor = (scenario, body, { skip, run }) => {
  switch (scenario) {
    case "plan":
    case "foreign":
      return {
        status: 200,
        body: JSON.stringify({
          jobs: [
            ...skip.map((name) => verdict(name, false)),
            ...run.map((name) => verdict(name, true)),
          ],
          circleciPlan: planText(body, {
            skip,
            run,
            workflowId: scenario === "foreign" ? FOREIGN_WORKFLOW_ID : undefined,
          }),
        }),
      };
    case "error":
      return {
        status: 500,
        body: JSON.stringify({ code: "INTERNAL_ERROR", message: "stub" }),
      };
    case "garbage":
      return { status: 200, body: "<html>not json</html>" };
    case "no-plan":
      return { status: 200, body: JSON.stringify({ jobs: [] }) };
    case "bad-header":
      return {
        status: 200,
        body: JSON.stringify({
          jobs: [],
          circleciPlan: `something-else\t2\njob\tskip\t${skip[0] ?? "x"}\tno\n`,
        }),
      };
    default:
      return { status: 404, body: JSON.stringify({ code: "NOT_FOUND" }) };
  }
};

export const startStub = ({ port = 0, token, skip = [], run = [], log }) =>
  new Promise((resolve) => {
    const requests = [];
    const server = createServer((req, res) => {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        if (req.method === "GET" && req.url === "/healthz") {
          res.writeHead(200).end("ok");
          return;
        }
        const [, scenario = "", ...rest] = (req.url ?? "").split("/");
        const path = `/${rest.join("/")}`;
        let body = null;
        try {
          body = JSON.parse(raw);
        } catch {
          body = null;
        }
        const problems = [];
        if (req.method !== "POST" || path !== PLAN_PATH) {
          problems.push(`unexpected ${req.method} ${req.url}`);
        }
        if (req.headers.authorization !== `Bearer ${token}`) {
          problems.push("wrong or missing Authorization header");
        }
        if (!(req.headers["user-agent"] ?? "").startsWith(USER_AGENT_PREFIX)) {
          problems.push(`unexpected User-Agent ${req.headers["user-agent"]}`);
        }
        problems.push(...problemsOf(body));
        const record = {
          scenario,
          method: req.method,
          url: req.url,
          userAgent: req.headers["user-agent"] ?? null,
          authorization: req.headers.authorization === `Bearer ${token}`,
          body,
          problems,
        };
        requests.push(record);
        if (log !== undefined) {
          appendFileSync(log, `${JSON.stringify(record)}\n`);
        }
        const answer =
          problems.length > 0
            ? { status: 400, body: JSON.stringify({ code: "VALIDATION_FAILED", problems }) }
            : answerFor(scenario, body, { skip, run });
        res
          .writeHead(answer.status, { "content-type": "application/json" })
          .end(answer.body);
      });
    });
    server.listen(port, "127.0.0.1", () => {
      const address = server.address();
      resolve({
        url: `http://127.0.0.1:${address.port}`,
        requests,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });

const list = (value) =>
  (value ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "");

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const args = new Map();
  for (let i = 2; i < process.argv.length; i += 2) {
    args.set(process.argv[i].replace(/^--/u, ""), process.argv[i + 1]);
  }
  const stub = await startStub({
    port: Number(args.get("port") ?? 8080),
    token: args.get("token") ?? "stub-token",
    skip: list(args.get("skip")),
    run: list(args.get("run")),
    log: args.get("log"),
  });
  console.log(`stub plan server on ${stub.url}`);
}
