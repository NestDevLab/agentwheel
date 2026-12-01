# Fleet-owned Codex concurrency

Declare the limit in `config/codex-user-settings.json` in the registered
fleet's source. For example, `{"maxConcurrentSubagents":8}` allows eight
subagents per session. The primary agent is counted separately.

For the user running Agentwheel, preview and reconcile through native Codex:

```sh
agentwheel codex-subagents --fleet example
agentwheel codex-subagents --fleet example --apply --plan-digest "$REVIEWED_DIGEST" \
  --reason "Reconcile the reviewed Codex concurrency setting"
```

The preview displays the destination, the configured value before and after the
change, and its digest. Apply requires a fleet mutation policy, an explicit
reason, and the digest from the preview. Codex compares the full user
configuration revision before changing the setting. The existing Fleet
mutation lock and journal apply. Agentwheel verifies the full configuration
after the write. A matching value makes apply a no-op on the Codex file.

Only the unprofiled user configuration is supported. A legacy
`agents.max_threads` entry conflicts with the native key and must be resolved
by its owner. Effective limits may also depend on higher-precedence Codex
configuration. Verify the advertised limit in a new session.

For a verified standalone operation, run
`agentwheel codex-subagents --fleet example --rollback <operation-id>` to
preview restoration, then apply the returned digest with a reason. Rollback
stops if the user configuration revision has changed since that operation.
For an uncertain write, preview `--recover <operation-id>` as the original
fleet. Apply the returned digest with a reason to record an outcome without
writing Codex configuration. Recovery waits for the original native process
to exit and only resolves an exact match for the old or intended full
configuration. If the file matches neither, keep the intent for investigation.
The lock and unresolved-intent check are shared by all fleets for this user.

For a registered fleet with tracked Syncwheel metadata and a native Git
revision policy, use the [verified maintenance source binding](native-maintenance.md).
Supply both global options `--maintenance-source` and
`--maintenance-revision` on preview, apply or recovery. The declaration is
read from that verified checkout, while runtime receipts and locking remain
with the registered fleet and the Codex destination. The unbound native Git
provider continues to refuse a tracked Syncwheel manifest.
