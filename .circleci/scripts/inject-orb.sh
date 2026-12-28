#!/bin/sh
# Builds the continued config: the packed orb inline as `dynamic-ci`, then the integration config.
set -eu

orb=$1
config=$2
out=$3

{
    printf 'version: 2.1\n\norbs:\n  dynamic-ci:\n'
    sed 's/^/    /' "${orb}"
    printf '\n'
    sed '/^version:/d' "${config}"
} >"${out}"
