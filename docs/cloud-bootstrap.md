# Cloud bootstrap

Use a dedicated Linux task home with Bash, Node 22+, npm, curl, OpenSSL and GNU
coreutils, diffutils and flock. Fetch scripts/bootstrap.sh from a reviewed commit over HTTPS and
verify its SHA-256 against a separately reviewed digest before invoking Bash.
Keep the setup script and its inputs outside project checkouts.

Run `bash bootstrap.sh` for the CLI alone. To chain a trusted profile, download
its installer through the environment's authorized client to a private temporary
directory, then run `bash bootstrap.sh --profile example "$file" "$sha256"`.
The installer is executed as Bash with the profile name as its only argument.
It has the task user's privileges. Never accept a digest supplied by the payload.
No credentials belong in the installer or command line.

The npm tarball is pinned by SHA-512. npm resolves its transitive dependencies
with lifecycle scripts disabled. This is not a hermetic dependency lock.
An existing unrelated executable blocks installation. Each bootstrap requires network access to rebuild
from the verified tarball. Before reusing an existing linked CLI, compare the
entire tree including link targets with that fresh build. Both standalone and
profile installs require an executable file at the verified absolute path.
Run its version check directly before dispatching a profile. An orphan directory,
changed dependency or content mismatch requires a clean environment. Routine
profile reconciliation uses the enrolled tools and does not rerun bootstrap. Include ~/.local/bin in PATH for subsequent shells.
Change versions by publishing a new setup on a clean environment snapshot.
