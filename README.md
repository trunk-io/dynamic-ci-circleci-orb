# dynamic-ci-circleci-orb

A CircleCI orb for [Trunk Dynamic CI](https://trunk.io/dynamic-ci). One plan job per workflow asks Trunk which jobs to skip. Each job with the `decide` pre-step halts before checkout when the plan says skip. CircleCI reports a halted job as a success.

If anything goes wrong (no API key, a missing tool, a server error, a timeout, an unreadable answer), every job runs.

Trunk plans for GitHub repositories only. Don't add the orb to a GitLab, Bitbucket Cloud or Bitbucket Data Center project: it gets no plan, and `<< pipeline.trigger.type >>` may be unavailable on those integrations.

## Setup

1. In CircleCI's organization settings, add `https://raw.githubusercontent.com/trunk-io/dynamic-ci-circleci-orb/` to the URL orb allow-list. A URL orb that is not on the list fails the whole pipeline, so do this before you change the config.
2. Create a context holding `TRUNK_API_TOKEN`, a Trunk API key with the **Generate Dynamic CI plans** permission. Restrict the context: a project that passes secrets to forked pull requests exposes it to fork code.
3. Add the orb, one plan job per workflow, and the `decide` pre-step on each job Dynamic CI may skip:

```yaml
version: 2.1

orbs:
  dynamic-ci: https://raw.githubusercontent.com/trunk-io/dynamic-ci-circleci-orb/v0.1.0/orb.yml

workflows:
  build:
    jobs:
      - dynamic-ci/plan:
          workflow: build
          trigger-type: << pipeline.trigger.type >>
          context: trunk
      - test:
          requires: [dynamic-ci/plan]
          pre-steps: [dynamic-ci/decide]
      - lint # no decide: always runs
```

- `workflow` must be the workflow's name, as `workflows:` declares it. No environment variable carries it.
- Each job with `decide` must `requires` the plan job, so the plan is in the workspace when it starts.
- A job without `decide` is never skipped.
- In Learning mode you only need the plan job.
- With setup workflows (dynamic config), put the plan job in the continued workflow. A continued workflow can't read the setup workflow's workspace.
- The repository comes from `CIRCLE_REPOSITORY_URL`, else the checkout's `origin` remote, else `CIRCLE_PROJECT_USERNAME`/`CIRCLE_PROJECT_REPONAME` on github.com. Trunk supports GitHub only, so a GitLab, Bitbucket Cloud or Bitbucket Data Center project gets no plan and every job runs.
- Windows executors and images without `/bin/sh` are not supported.

## Commands and jobs

### `plan` (job and command)

The job checks out the repository on `cimg/base` and runs the command. To fold the plan into an early job of your own, run the `plan` command after `checkout`. It needs `git`, `jq`, and `curl`, or `wget` and `timeout`. Without them, it writes an empty plan and every job runs.

The command diffs `CIRCLE_SHA1` against its merge base with `origin/<base-revision>`. It fetches the base branch if needed and sends at most 200 changed files. On the base branch itself, or when there is no merge base, it sends no diff. It then asks Trunk once, with a 30 s limit, and saves the plan to the workspace. It always exits 0.

| Parameter        | Default                | Description                                                                               |
| ---------------- | ---------------------- | ----------------------------------------------------------------------------------------- |
| `workflow`       | required               | This workflow's name.                                                                     |
| `trigger-type`   | `""`                   | Set to `<< pipeline.trigger.type >>`. Orb parameter defaults can't read pipeline values.   |
| `base-revision`  | `main`                 | The branch to diff against.                                                               |
| `job-keys`       | `""`                   | Comma-separated job names to decide. Empty decides every job of the workflow.            |
| `ignore-signals` | `""`                   | Comma-separated signals to leave out, such as `estimated-cost`.                          |
| `impacts`        | `""`                   | A JSON array of impact measures, such as `[{"source":"tainted-packages","count":12}]`.   |
| `api-token-env`  | `TRUNK_API_TOKEN`      | The variable holding the Trunk API key.                                                   |
| `api-url`        | `https://api.trunk.io` | Trunk's public API.                                                                       |
| `resource-class` | `small`                | The plan job's resource class (job only).                                                 |

### `decide` (command)

Add it to a job's `pre-steps`. It reads the plan from the workspace and looks up `CIRCLE_JOB`. It halts the job with `circleci-agent step halt` only when the plan was made for this workflow and says skip. Otherwise the job runs. It makes no network call and needs only `sh` and `awk`, so it works on `alpine`.

It has no parameters. Don't rename its step, `Trunk Dynamic CI`: Trunk reads that name to tell a skip from a pass.

A rerun is a new workflow. Its jobs find the original workflow's plan and run. A rerun from the beginning runs the plan job again.

## Development

- `pnpm install`, then `pnpm typecheck` and `pnpm test`, to run the scripts against a stub plan server under `dash` and `busybox sh`. The tests check the request body against the vendored contract in `src/schema/`, which Trunk's schema sync keeps current.
- `circleci orb pack src > orb.yml` packs the orb.
- CircleCI runs `.circleci/config.yml`, a setup config. It runs shellcheck and the unit tests, packs `src/`, then continues with `.circleci/integration.yml`, using the packed orb inline against the stub server. The integration workflows check that:
  - a skipped job halts, on docker, `alpine` and two parallel nodes;
  - a job the plan runs, or doesn't list, runs;
  - a server error, a plan made for another workflow, an unreachable API, and a workflow with no plan job (so no workspace) all run every job.

### Releasing

1. Set `ORB_VERSION` in `src/scripts/plan.sh`.
2. Commit `orb.yml` packed from `src/`.
3. Check that the integration run on that commit passed. Its plan check fails unless `<< pipeline.trigger.type >>` arrived as a trigger type Trunk maps, and prints the value it got.
4. Tag `v<ORB_VERSION>`, then publish a GitHub release for the tag.

The release workflow checks that the tag, `ORB_VERSION` and `orb.yml` agree, and attaches `orb.yml` to the release. Never move a tag: customers pin it.
