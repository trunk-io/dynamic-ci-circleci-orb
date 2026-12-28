#!/bin/sh
# POSIX sh and awk only, with no network call, so busybox images can decide; any doubt runs the job.

plan_file="${TRUNK_DCI_WORKSPACE:-/tmp/trunk-dynamic-ci-workspace}/trunk-dynamic-ci/plan.txt"
job=${CIRCLE_JOB:-}

if [ ! -r "${plan_file}" ]; then
    echo "Trunk Dynamic CI: no plan was found, so ${job} runs."
    exit 0
fi

# The "" makes awk compare text: it reads the job names 3.1 and 3.10 as equal numbers.
verdict=$(TRUNK_DCI_JOB="${job}" awk -F '\t' '
    NR == 1 { if ($0 != "trunk-dynamic-ci-plan\t1") { out = "unreadable"; exit } next }
    $1 == "workflow-id" { planned = $2; next }
    $1 == "job" && ($3 "") == (ENVIRON["TRUNK_DCI_JOB"] "") && found == "" { found = $2; reason = $4 }
    END {
        if (out != "") { print out }
        else if ((planned "") != (ENVIRON["CIRCLE_WORKFLOW_ID"] "")) { print "other\t" planned }
        else if (found == "") { print "absent" }
        else { print found "\t" reason }
    }
' "${plan_file}" 2>/dev/null) || verdict=unreadable

tab=$(printf '\t')
decision=${verdict%%"${tab}"*}
detail=${verdict#"${decision}"}
detail=${detail#"${tab}"}

case ${decision} in
skip)
    echo "Trunk Dynamic CI: skipping ${job}. ${detail}"
    if circleci-agent step halt; then
        exit 0
    fi
    echo "Trunk Dynamic CI: could not halt, so ${job} runs."
    ;;
run)
    echo "Trunk Dynamic CI: ${job} runs. ${detail}"
    ;;
absent)
    echo "Trunk Dynamic CI: ${job} is not in the plan, so it runs."
    ;;
other)
    echo "Trunk Dynamic CI: the plan was made for workflow ${detail}, not ${CIRCLE_WORKFLOW_ID:-}, so ${job} runs."
    ;;
*)
    echo "Trunk Dynamic CI: the plan could not be read, so ${job} runs."
    ;;
esac
exit 0
