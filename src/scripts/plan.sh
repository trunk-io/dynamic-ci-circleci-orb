#!/bin/sh
# POSIX sh, not bash: folded into a customer's job it may run on an image without bash, and must still write a plan and exit 0.

ORB_VERSION=0.1.0
PLAN_PATH=/v2/dynamic-ci/generate-circleci-plan
DEFAULT_API_URL=https://api.trunk.io
TIMEOUT_SECONDS=30
DIFF_SECONDS=90
MAX_CHANGED_FILES=200
MAX_PATH_BYTES=4096
HEADER="trunk-dynamic-ci-plan	1"

log() { printf '%s\n' "$*" >&2; }

one_line() { printf '%s' "$1" | tr '\t\r\n' '   '; }

workspace=${TRUNK_DCI_WORKSPACE:-/tmp/trunk-dynamic-ci-workspace}
plan_dir="${workspace}/trunk-dynamic-ci"
plan_file="${plan_dir}/plan.txt"

write_empty_plan() {
    printf '%s\nworkflow-id\t%s\n' "${HEADER}" "$(one_line "${CIRCLE_WORKFLOW_ID:-}")" >"${plan_file}"
}

parse_remote() {
    rest=${1##*@}
    rest=${rest#*://}
    rest=${rest#www.}
    case ${rest%%/*} in
    *:*)
        repo_host=${rest%%:*}
        repo_path=${rest#*:}
        ;;
    *)
        repo_host=${rest%%/*}
        repo_path=${rest#*/}
        ;;
    esac
    repo_path=${repo_path%/}
    repo_path=${repo_path%.git}
    repo_owner=${repo_path%%/*}
    repo_name=${repo_path#*/}
    [ -n "${repo_host}" ] && [ -n "${repo_owner}" ] && [ -n "${repo_name}" ] &&
        [ "${repo_owner}" != "${repo_path}" ] && [ "${repo_name#*/}" = "${repo_name}" ]
}

resolve_repo() {
    if [ -n "${CIRCLE_REPOSITORY_URL:-}" ] && parse_remote "${CIRCLE_REPOSITORY_URL}"; then
        return 0
    fi
    origin=$(git remote get-url origin 2>/dev/null || true)
    if [ -n "${origin}" ] && parse_remote "${origin}"; then
        return 0
    fi
    if [ -n "${CIRCLE_PROJECT_USERNAME:-}" ] && [ -n "${CIRCLE_PROJECT_REPONAME:-}" ]; then
        repo_host=github.com
        repo_owner=${CIRCLE_PROJECT_USERNAME}
        repo_name=${CIRCLE_PROJECT_REPONAME}
        return 0
    fi
    log "could not read the repository from CIRCLE_REPOSITORY_URL, the origin remote or CIRCLE_PROJECT_USERNAME/CIRCLE_PROJECT_REPONAME"
    return 1
}

pr_number() {
    n=${CIRCLE_PULL_REQUEST:-}
    n=${n%/}
    n=${n##*/}
    case ${n} in
    '' | *[!0-9]*) ;;
    *) printf '%s' "${n}" ;;
    esac
}

now() { date +%s 2>/dev/null || echo 0; }

# The whole diff shares one deadline: a blobless clone downloads file contents during `git diff`.
start_diff_clock() {
    diff_deadline=$(($(now) + DIFF_SECONDS))
    GIT_TERMINAL_PROMPT=0
    export GIT_TERMINAL_PROMPT
    if ! command -v timeout >/dev/null 2>&1; then
        # Nothing can stop a stalled transfer, so git may not use the network.
        GIT_ALLOW_PROTOCOL=none
        export GIT_ALLOW_PROTOCOL
    fi
}

bounded() {
    if ! command -v timeout >/dev/null 2>&1; then
        "$@"
        return
    fi
    left=$((diff_deadline - $(now)))
    [ "${left}" -gt 0 ] || return 1
    timeout "${left}" "$@"
}

merge_base_of() {
    rev=$1
    if ! bounded git rev-parse -q --verify "refs/remotes/origin/${rev}^{commit}" >/dev/null 2>&1; then
        bounded git fetch -q origin "+refs/heads/${rev}:refs/remotes/origin/${rev}" >/dev/null 2>&1 || true
    fi
    bounded git merge-base "refs/remotes/origin/${rev}" "${CIRCLE_SHA1}" 2>/dev/null ||
        bounded git merge-base "${rev}" "${CIRCLE_SHA1}" 2>/dev/null
}

# Fails rather than writing a short or empty list, which would read as "these files are all that changed".
changed_files() {
    base=$1
    out=$2
    bounded git diff -z -M --ignore-submodules=none --no-ext-diff --no-textconv --name-status "${base}" "${CIRCLE_SHA1}" >"${work}/status" 2>/dev/null || return 1
    bounded git diff -z -M --ignore-submodules=none --no-ext-diff --no-textconv --numstat "${base}" "${CIRCLE_SHA1}" >"${work}/numstat" 2>/dev/null || return 1
    # shellcheck disable=SC2016
    bounded jq -n \
        --rawfile status "${work}/status" \
        --rawfile numstat "${work}/numstat" \
        --arg base "${base}" \
        --argjson max "${MAX_CHANGED_FILES}" \
        --argjson max_path "${MAX_PATH_BYTES}" '
        def fields($raw): $raw | split("\u0000") | if length > 0 and last == "" then .[:-1] else . end;
        def statuses:
          fields($status) as $f
          | { i: 0, out: [] }
          | until(.i >= ($f | length);
              ($f[.i] | .[0:1]) as $code
              | if $code == "R" or $code == "C" then
                  .out += [{ code: $code, previousPath: $f[.i + 1], path: $f[.i + 2] }] | .i += 3
                else
                  .out += [{ code: $code, path: $f[.i + 1] }] | .i += 2
                end)
          | .out;
        def lines: if . == "-" then 0 else tonumber end;
        def counts:
          fields($numstat) as $f
          | { i: 0, out: {} }
          | until(.i >= ($f | length);
              ($f[.i] | split("\t")) as $cols
              | if ($cols | length) == 3 and $cols[2] == "" then
                  .out[$f[.i + 2]] = { additions: ($cols[0] | lines), deletions: ($cols[1] | lines) } | .i += 3
                else
                  .out[$cols[2:] | join("\t")] = { additions: ($cols[0] | lines), deletions: ($cols[1] | lines) } | .i += 1
                end)
          | .out;
        def status_of($code):
          { A: "added", M: "modified", D: "removed", R: "renamed", C: "copied", T: "modified" }[$code]
          // error("unknown git status \($code)");
        counts as $counts
        | [statuses[]
            | . as $entry
            | ($counts[$entry.path] // error("no line counts for \($entry.path)")) as $lines
            | { path: $entry.path }
              + (if $entry.previousPath then { previousPath: $entry.previousPath } else {} end)
              + { status: status_of($entry.code) }
              + $lines]
        | sort_by(.path)
        | if length != ($counts | length) then error("the two listings disagree") else . end
        | if any(.[0:$max][]; [.path, .previousPath][] | strings | utf8bytelength > $max_path)
          then error("a path is too long to send") else . end
        | {
            base: $base,
            totalFiles: length,
            totalAdditions: (map(.additions) | add // 0),
            totalDeletions: (map(.deletions) | add // 0),
            files: .[0:$max]
          }' >"${out}" 2>/dev/null
}

build_body() {
    # shellcheck disable=SC2016
    jq -n \
        --arg host "${repo_host}" \
        --arg owner "${repo_owner}" \
        --arg name "${repo_name}" \
        --arg commitSha "${CIRCLE_SHA1:-}" \
        --arg baseSha "${base_sha}" \
        --arg branch "${CIRCLE_BRANCH:-}" \
        --arg prNumber "$(pr_number)" \
        --arg runId "${CIRCLE_WORKFLOW_ID:-}" \
        --arg actor "${CIRCLE_USERNAME:-}" \
        --arg eventName "${trigger_type}" \
        --arg jobKeys "${PARAM_JOB_KEYS:-}" \
        --arg ignoreSignals "${PARAM_IGNORE_SIGNALS:-}" \
        --arg impacts "${impacts}" \
        --arg projectId "${CIRCLE_PROJECT_ID:-}" \
        --arg workflowName "${PARAM_WORKFLOW:-}" \
        --arg pipelineId "${CIRCLE_PIPELINE_ID:-}" \
        --slurpfile changedFiles "${work}/changed-files.json" '
        def list: split(",") | map(gsub("^\\s+|\\s+$"; "")) | map(select(. != ""));
        def opt($key; $value): if $value == "" then {} else { ($key): $value } end;
        {
          repo: { host: $host, owner: $owner, name: $name },
          commitSha: $commitSha,
          baseSha: (if $baseSha == "" then null else $baseSha end),
          branch: $branch,
          prNumber: (if $prNumber == "" then null else ($prNumber | tonumber) end),
          runId: $runId,
          runAttempt: 1
        }
        + opt("triggeringActor"; $actor)
        + opt("eventName"; $eventName)
        + { jobKeys: ($jobKeys | list) }
        + (($ignoreSignals | list) as $signals | if $signals == [] then {} else { ignoreSignals: $signals } end)
        + (if $changedFiles == [] then {} else { changedFiles: $changedFiles[0] } end)
        + (if $impacts == "" then {} else { impacts: ($impacts | fromjson) } end)
        + {
            circleciProjectId: $projectId,
            circleciWorkflowName: $workflowName,
            circleciPipelineId: $pipelineId
          }' >"${work}/body.json"
}

post() {
    url=$1
    token=$2
    agent="trunk-dynamic-ci-circleci-orb/${ORB_VERSION}"
    case ${token} in
    *[\"\\[:cntrl:]]*)
        log "the Trunk API key holds a character no key has"
        return 1
        ;;
    esac
    # The key goes through stdin or a private file: `ps` shows arguments.
    if command -v curl >/dev/null 2>&1; then
        status=$(printf 'header = "Authorization: Bearer %s"\n' "${token}" | curl -K - -sS -o "${work}/response.json" -w '%{http_code}' \
            --max-time "${TIMEOUT_SECONDS}" -X POST "${url}" -A "${agent}" \
            -H "Content-Type: application/json" \
            --data-binary "@${work}/body.json") || {
            log "the plan request could not be made"
            return 1
        }
        case ${status} in
        2??) ;;
        *)
            log "the plan request returned HTTP ${status}"
            head -c 500 "${work}/response.json" >&2
            echo >&2
            return 1
            ;;
        esac
    elif command -v wget >/dev/null 2>&1; then
        if ! command -v timeout >/dev/null 2>&1; then
            log "wget needs timeout to bound the plan request, and timeout is not installed"
            return 1
        fi
        # busybox wget can skip the TLS certificate check.
        case $(wget --version 2>/dev/null) in
        "GNU Wget"*) ;;
        *)
            log "this wget is not GNU wget, so it may not check TLS certificates: install curl"
            return 1
            ;;
        esac
        # WGETRC replaces the user's own file, which may set a proxy, so copy that in first.
        (
            umask 077
            cat "${WGETRC:-${HOME:-}/.wgetrc}" >"${work}/wgetrc" 2>/dev/null
            printf '\nheader = Authorization: Bearer %s\n' "${token}" >>"${work}/wgetrc"
        ) || return 1
        WGETRC="${work}/wgetrc" timeout "${TIMEOUT_SECONDS}" wget -q -O "${work}/response.json" -U "${agent}" \
            --header "Content-Type: application/json" \
            --post-file "${work}/body.json" "${url}" || {
            log "the plan request failed"
            return 1
        }
    else
        log "neither curl nor wget is installed"
        return 1
    fi
}

plan() {
    if ! command -v jq >/dev/null 2>&1; then
        log "jq is not installed"
        return 1
    fi
    if [ -z "${PARAM_WORKFLOW:-}" ] || [ -z "${CIRCLE_WORKFLOW_ID:-}" ] || [ -z "${CIRCLE_SHA1:-}" ] ||
        [ -z "${CIRCLE_PIPELINE_ID:-}" ] || [ -z "${CIRCLE_PROJECT_ID:-}" ]; then
        log "the workflow parameter, CIRCLE_WORKFLOW_ID, CIRCLE_SHA1, CIRCLE_PIPELINE_ID and CIRCLE_PROJECT_ID must all be set"
        return 1
    fi
    resolve_repo || return 1

    token_env=${PARAM_API_TOKEN_ENV:-TRUNK_API_TOKEN}
    token=$(printenv "${token_env}" 2>/dev/null || true)
    if [ -z "${token}" ]; then
        log "no Trunk API key in \$${token_env}: add it to a context with a key that has the Generate Dynamic CI plans permission"
        return 1
    fi

    trigger_type=${PARAM_TRIGGER_TYPE:-}
    if [ "${trigger_type}" = "<nil>" ]; then
        trigger_type=""
    fi

    if [ -n "${CIRCLE_TAG:-}" ] || [ "${trigger_type}" = schedule ]; then
        log "tag and scheduled pipelines run every job"
        return 1
    fi

    impacts=${PARAM_IMPACTS:-}
    if [ -n "${impacts}" ] && ! printf '%s' "${impacts}" | jq -e 'type == "array"' >/dev/null 2>&1; then
        log "impacts is not a JSON array; sending none"
        impacts=""
    fi

    base_sha=""
    start_diff_clock
    : >"${work}/changed-files.json"
    if base_sha=$(merge_base_of "${PARAM_BASE_REVISION:-main}") && [ -n "${base_sha}" ]; then
        if [ "${base_sha}" = "${CIRCLE_SHA1}" ]; then
            log "${CIRCLE_SHA1} is on ${PARAM_BASE_REVISION:-main}; sending no diff"
            base_sha=""
        elif ! changed_files "${base_sha}" "${work}/changed-files.json"; then
            log "could not diff ${base_sha}..${CIRCLE_SHA1}; sending no diff"
            : >"${work}/changed-files.json"
            base_sha=""
        fi
    else
        log "no merge base with ${PARAM_BASE_REVISION:-main} was found in time; sending no diff"
        base_sha=""
    fi

    build_body || {
        log "could not build the request body"
        return 1
    }
    api_url=${PARAM_API_URL:-${DEFAULT_API_URL}}
    post "${api_url%/}${PLAN_PATH}" "${token}" || return 1

    if ! jq -j '.circleciPlan | strings' "${work}/response.json" >"${work}/plan.txt" 2>/dev/null ||
        [ "$(head -n 1 "${work}/plan.txt")" != "${HEADER}" ]; then
        log "the plan response could not be read"
        return 1
    fi
    mv "${work}/plan.txt" "${plan_file}"
}

summarize() {
    awk -F '\t' '
        $1 == "job" { printf "  %-4s %s%s\n", $2, $3, ($4 == "" ? "" : "  (" $4 ")"); jobs++ }
        END { if (jobs == 0) print "  no jobs listed: every job runs" }
    ' "${plan_file}"
}

mkdir -p "${plan_dir}"
write_empty_plan
work=$(mktemp -d 2>/dev/null || echo "${plan_dir}/.work")
mkdir -p "${work}"
if ! plan; then
    log "Trunk Dynamic CI: no plan, so every job in this workflow runs."
    write_empty_plan
fi
rm -rf "${work}"
echo "Trunk Dynamic CI plan for workflow ${PARAM_WORKFLOW:-} (${CIRCLE_WORKFLOW_ID:-}):"
summarize
exit 0
