# Cloud bootstrap

Use a dedicated Linux task home with Bash, Node 22+, npm, curl, OpenSSL and GNU
coreutils. Fetch scripts/bootstrap.sh from a reviewed commit over HTTPS and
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
An existing unrelated executable blocks installation. The same pinned version
can be reused offline. Include ~/.local/bin in PATH for subsequent shells.
Change versions by publishing a new setup on a clean environment snapshot.
