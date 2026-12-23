#!/bin/sh
set -eu

version=1.23.0
sha256=263a30dec51382018aec019ea0a67a0cb5b6bc263a4a9589a4422461ccdd6e99
dir=${1:-"${HOME}/bin"}

tmp=$(mktemp -d)
curl -fsSL -o "${tmp}/cli.tar.gz" \
    "https://github.com/CircleCI-Public/circleci-cli/releases/download/v${version}/circleci-cli_${version}_linux_amd64.tar.gz"
echo "${sha256}  ${tmp}/cli.tar.gz" | sha256sum -c -
tar -xzf "${tmp}/cli.tar.gz" -C "${tmp}" circleci
mkdir -p "${dir}"
mv "${tmp}/circleci" "${dir}/circleci"
rm -rf "${tmp}"
"${dir}/circleci" --skip-update-check version
