#!/usr/bin/env bash
# Install an exact Agentwheel build and optionally run a verified profile installer.
set -euo pipefail
umask 077
die() { echo "$*" >&2; exit 1; }
version=0.26.0
integrity='RMPVKkZIprwOqDDgnw/5lNFUWonGWhp10YHyTLadHLFvL91Zqr8A4wlfyc6FRMxd6XB7ICldpZpytotolXqXoQ=='
if (( $# )); then
  [[ $# == 4 && $1 == --profile && $2 =~ ^[a-z][a-z0-9-]*$ && $4 =~ ^[a-f0-9]{64}$ ]] ||
    die 'Usage: bootstrap.sh [--profile NAME INSTALLER SHA256]'
  [[ -f $3 && ! -L $3 ]] || die 'Expected a local profile installer'
fi
root="$HOME/.local/share/agentwheel-cli"
bin="$HOME/.local/bin"
mkdir -p "$root" "$bin"
stage=$(mktemp -d "$root/.build.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
if (( $# )); then
  cp -- "$3" "$stage/profile"
  [[ $(sha256sum < "$stage/profile") == "$4  -" ]] || die 'Profile digest mismatch'
fi
dest="$root/$version"
link="$bin/agentwheel"
entry="$dest/node_modules/.bin/agentwheel"
if [[ -e $link || -L $link ]]; then
  [[ -L $link && $(readlink "$link") == "$entry" ]] || die 'Existing CLI is unmanaged'
fi
if [[ ! -e $dest ]]; then
  curl -fsS --proto '=https' --max-time 120 "https://registry.npmjs.org/agentwheel/-/agentwheel-$version.tgz" -o "$stage/cli.tgz"
  [[ $(openssl dgst -sha512 -binary "$stage/cli.tgz" | openssl base64 -A) == "$integrity" ]] ||
    die 'Agentwheel digest mismatch'
  npm install --prefix "$stage/app" --ignore-scripts --no-audit --no-fund --no-save "$stage/cli.tgz" >&2
  [[ $("$stage/app/node_modules/.bin/agentwheel" --version) == "$version" ]] || die 'CLI smoke failed'
  mv -T "$stage/app" "$dest"
fi
[[ ! -L $dest && $("$entry" --version) == "$version" ]] || die 'Unexpected CLI installation'
if [[ ! -L $link ]]; then ln -s "$entry" "$link"; fi
export PATH="$bin:$PATH"
if (( $# )); then bash "$stage/profile" "$2"; else agentwheel --version; fi
