# Native maintenance storage

When a registered fleet's repository depends on the tool being maintained, use
an independently reviewed Git checkout for configuration and graph-lock storage.
This is an explicit maintenance operation, not a provider bypass or a new owner.
The registered workspace root and fleet ID continue to own installed files,
runtime journals and receipts. Its existing mutation lock remains authoritative.

```sh
agentwheel --maintenance-source "$SOURCE" --maintenance-revision "$REVIEWED_SHA" \
  --reason "Install reviewed maintenance resources" \
  install example-pack --fleet example-fleet --agent example-agent --only-source --dry-run
```

Inspect the plan, then apply the same command without `--dry-run`. The global
options also support `pin`, `plan`, `status` and mutation recovery. They require
an existing `--fleet`; they do not register or transfer ownership. Composite
profiles must be qualified one owning workspace at a time.

For a tracked workspace contained by the registered fleet, pass its relative
path with `--maintenance-member profiles/example`. Select the member's named
agent with `--agent`; the registered fleet retains ownership, and the member
keeps its existing install-state namespace. The source must retain the member's
runtime declarations, inherit the registered mutation policy, and store changes
only below the selected member's `.agentwheel/config.json` or
`.agentwheel/locks/`. Repeat the same member flag when recovering its receipt.

For a configured package, select one registered agent at a time and preserve its
configured adapter options. Do not combine a package argument with `--profile`:
that path treats the argument as a standalone source and can propose removal of
unrelated installed artifacts. A scoped plan must preserve unrelated resources.
When only one configured rule, instruction or role is in scope, use
`plan PACKAGE --agent AGENT --only-source --artifact TYPE/NAME`, then the same
`install` command after review. This preserves sibling package artifacts;
`--select` changes the package selection and is not equivalent. Focused
installation rejects new sources, profiles and combined selection flags.

To retire one obsolete package alias from a skill whose installed bytes already
match its configured replacement, add `--retire-owner OLD_ALIAS` to a focused
`plan` or `install --dry-run` with `--agent`, `--only-source` and
`--artifact skills/NAME`. The old alias must be absent from the configuration
and present on the same workspace's installed skill. The applied install
updates that skill's ownership metadata while preserving sibling claims.

Repository-local Git environment selectors must be unset; Agentwheel rejects
them rather than changing effective configuration or hooks. The canonical Git
root is frozen in the receipt and rechecked for normal operations and recovery.
The source must be clean, use a separate Git directory, and have no redirected
or executable commit/ref hooks. Its exact reviewed 40-hex revision must descend
from the registered workspace HEAD. Later commits may change only
`.agentwheel/config.json` and `.agentwheel/locks/**`; history that changes and
then reverts other files is rejected. Configuration and graph-lock storage may
not use symlinks. Fleet identity and runtime profiles must match the registered
configuration; package selections may differ. The source policy must require a
reason, journal and native Git commit-after-verify, with no no-commit override.

Agentwheel reads configuration and graph locks from the independent source,
commits only those paths there, and records that binding in its mutation receipt.
It rechecks the registered workspace's HEAD, configuration bytes and registration
before revisioning. A pending operation must be recovered with its original
source/revision binding. Recovery may reopen dirty configuration/lock paths only
with that original operation receipt; ordinary installs still require clean
source storage. It never changes the registered repository's refs,
index, configuration or hooks as part of this storage binding. Runtime installs
still require their ordinary plan, drift, ownership and verification checks.

## Qualify a candidate CLI

On Linux, build the candidate with `pnpm build`, then run the isolated smoke
fixture with Git, Python 3 and `strace` available:

```sh
python3 scripts/qualify-native-agentwheel-maintenance.py \
  --agentwheel "$PWD/dist/index.js" --receipt /tmp/native-maintenance-proof.json
```

The fixture verifies native Git revisioning, exact installed bytes, retained
runtime ownership, an unchanged registered checkout and no Syncwheel executable
in the traced process tree. It uses disposable state and redacts process arguments.

Do not disable hooks or relax another repository's provider. Deliver and review
the source first, preserve rollback pins, and verify installed bytes and actual
subprocesses independently before declaring a maintenance rollout complete.
