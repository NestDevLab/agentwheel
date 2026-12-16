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
[[ $HOME == /* ]] || die 'Expected an absolute home directory'
root="$HOME/.local/share/agentwheel-cli"
bin="$HOME/.local/bin"
for dir in "$HOME/.local" "$HOME/.local/share" "$root" "$bin"; do
  [[ ! -L $dir ]] || die 'Linked installation directory'
done
mkdir -p "$root" "$bin"
exec 7<"$root"
flock -n 7 || die 'Bootstrap already running'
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
if [[ -L $dest || -e $dest ]]; then
  [[ -d $dest && ! -L $dest && -L $link ]] || die 'Unverified installation directory'
fi
# Rebuild from the verified tarball before trusting any executable, including on replay.
curl -fsS --proto '=https' --max-time 120 "https://registry.npmjs.org/agentwheel/-/agentwheel-$version.tgz" -o "$stage/cli.tgz"
[[ $(openssl dgst -sha512 -binary "$stage/cli.tgz" | openssl base64 -A) == "$integrity" ]] ||
  die 'Agentwheel digest mismatch'
npm install --prefix "$stage/app" --ignore-scripts --no-audit --no-fund --no-save "$stage/cli.tgz" >&2
[[ $("$stage/app/node_modules/.bin/agentwheel" --version) == "$version" ]] || die 'CLI smoke failed'
if [[ -e $dest ]]; then
  [[ ! -L $dest ]] && diff --no-dereference -qr "$stage/app" "$dest" >/dev/null ||
    die 'Installed tree differs from the verified build'
else
  mv -Tn "$stage/app" "$dest"
  [[ ! -e $stage/app ]] || die 'Installation directory appeared during setup'
fi
if [[ ! -L $link ]]; then ln -sT "$entry" "$link"; fi
[[ $(readlink "$link") == "$entry" ]] || die 'Unexpected CLI link'
[[ -f $entry && -x $entry ]] || die 'Installed CLI is not executable'
installed_version=$("$entry" --version) || die 'Installed CLI smoke failed'
[[ $installed_version == "$version" ]] || die 'Installed CLI version mismatch'
export PATH="$bin:$PATH"
if (( $# )); then bash "$stage/profile" "$2"; else echo "$installed_version"; fi
