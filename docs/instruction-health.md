# Instruction health

Instruction health accounts for the UTF-8 bytes in an effective runtime instruction
context. It is separate from package integrity and installation drift. The design
and delivery boundaries are in [the design note](design/instruction-health.md).

## Measurement and local budgets

Plan and install inspect candidate contents, including preserved unmanaged text.
Status and doctor inspect installed contents. Source attribution partitions the
loaded bytes: embedded OpenPack fragments are not added a second time as separate
files. Native imports can add reads; conditional inputs and unknown runtime settings
must be reported rather than silently treated as a complete observation.

Existing workspaces do not acquire a blocking budget during an upgrade. Opt in using
workspace schema v4. A recommended starting proposal is:

```json
{
  "instructionHealth": {
    "runtimes": {
      "codex": { "mode": "block", "warningBytes": 18432, "blockingBytes": 24576 },
      "claude": { "mode": "block", "warningBytes": 18432, "blockingBytes": 24576 }
    },
    "quality": { "maxAgeDays": 30 }
  }
}
```

This is an opt-in proposal, not an installed configuration or a complete workspace.
For both runtimes, warn above 18 KiB and block above 24 KiB. A target size around
15 KiB leaves 3 KiB before the first warning. `off` disables budget enforcement,
`warn` only reports excess, and `block` also refuses a certain blocking-threshold
excess before installation writes. An incomplete observation cannot establish an estimated excess;
its certain lower bound can still prove that a budget has already been exceeded.
Review coverage and runtime settings before adopting `block`. Upgrades do not add
this proposal to existing workspaces. To introduce warnings first, set `mode` to
`warn` while retaining the two thresholds.

Existing `maxBytes` configurations keep their behavior: it supplies both thresholds
unless the corresponding `warningBytes` or `blockingBytes` overrides it. The effective
warning threshold cannot exceed the blocking threshold. `block` requires a blocking
threshold; `warn` requires a warning threshold. Thresholds are positive integer bytes.

A user-only installation observes the global instruction baseline. It cannot attest
to an undeclared session working directory, so its project coverage remains incomplete.
Use a selected local working context to inspect the combined user/project chain.
Certain global bytes can still establish a lower-bound excess.

The proposed 24 KiB blocking threshold leaves room under Codex's documented default 32 KiB
**project** instruction budget. Global instructions and project instructions do not
necessarily share a native cap. The proposed Claude thresholds are local policy,
not an asserted native read limit. Budgets measure instruction bytes, not model tokens.

Native behavior references:

- [Codex instruction discovery and configured project budget](https://learn.chatgpt.com/docs/agent-configuration/agents-md)
- [Claude instruction files, imports and conditional rules](https://code.claude.com/docs/en/memory)

## Deterministic diagnostics

Diagnostics warn about exact repeated paragraphs across sources, broken local file
references, explicitly named unavailable skills and known native read-limit excess.
Examples inside code, ambiguous dollar expressions, incomplete skill inventories and
unreadable paths are not proof that a resource is missing. Slash commands such as
`/goal` and `/review` and placeholder paths such as `roles/<name>/AGENTS.md` are
excluded. Relative references without an authoritative resolution base are unchecked;
an installed file's directory or another root mentioned in prose does not establish
the original author's intended base.

Doctor keeps instruction observation separate from installation-state validation.
If legacy state cannot be validated, read-only doctor still reports observable bytes,
marks the evidence incomplete and includes the state diagnostic. It does not repair
locks or manifests. Evidence imports and remediation still require valid state.
For managed installations, select the governing fleet and named agent, for example
`doctor --fleet example-fleet --agent example-codex --json`; `--user` selects the
separate user workspace. Mixed graph-lock digests in legacy manifest contributions
require a separately reviewed state reconciliation, with source/runtime hash checks
and an existing recovery procedure. Do not replace digest fields merely to silence
the warning. Instruction counts alone do not prove installation integrity.

Remote links are unchecked by default. To enable bounded checks, configure
`instructionHealth.diagnostics.remoteLinks` with an `allowedHosts` array of exact
hosts (including a port when needed), optional `timeoutMs` (default 3000, maximum
10000) and `maxRequests` (default 20, maximum 100). Agentwheel sends credential-free
HEAD requests only to those hosts and does not follow redirects. Only 404/410 prove a
missing link; authentication failures, redirects, unsupported HEAD and network errors
remain unchecked. Request limits and other exclusions stay visible in the report.

## External quality assessments

An external agent assesses compactness and correspondence with the actual system.
Follow the [external reviewer procedure](instruction-quality-review.md), including
the inactive monthly and content-change scheduling proposal, evidence checklist,
hash recheck and receipt readback.
Agentwheel performs no model calls. Assessment evidence contains the exact runtime,
installation type, target fingerprint, complete-context content hash, reviewer, date,
overall verdict, compactness verdict and system-accuracy verdict. It cannot contain
executable instructions. A changed hash, stale date, incomplete context or negative
assessment is a warning, never an installation blocker.

Use a 30-day assessment age initially. A current receipt means that its declared
assessment matches the observed content and date; Agentwheel cannot certify that an
external review was correct or that the system has remained unchanged since review.

Enable receipt checks explicitly with `instructionHealth.quality.maxAgeDays: 30`.
An existing imported receipt is checked automatically even without that setting,
using the default 30-day age.

Receipts use target storage by default. To retain assessment evidence in the owning
workspace instead, set `instructionHealth.quality.storage` to `workspace`:

```json
{ "instructionHealth": { "quality": { "maxAgeDays": 30, "storage": "workspace" } } }
```

Workspace storage uses the local owning workspace's `.agentwheel/instruction-quality`
namespace. A verified independent maintenance storage binding is respected. It does
not change the observed runtime, target fingerprint or content hash. Plan, install,
status and doctor resolve the same receipt location. Changing storage does not move
existing receipts automatically; preview and explicitly import matching evidence into
the selected location. Unknown storage or an unavailable workspace is not an approval.

An import into workspace storage follows the workspace's normal reason, journal and
revision policy. This permits source-owned evidence when a runtime home is outside
the repository; it never authorizes writes to that external home. Reading inputs over
SSH or run-as remains distinct from reading locally owned evidence. Target storage
and its transport restrictions remain unchanged. Remediation intent stays in target
storage regardless of this quality-only setting.

A current receipt still requires complete observation. A user-only target does not
attest an unspecified project directory. For a known review working directory, use
a separately named native local observation context with its own identity and state
key. Import only the fingerprint/hash reported for that context. It does not certify
other working directories or become an assessment of the user target by relabelling.
Use the context identity and content hash reported by `doctor --json` when preparing
the external assessment. Preview an import first; storing it is a separate explicit
mutation:

```sh
agentwheel doctor --adapter codex --local --json
agentwheel doctor --adapter codex --local --quality-receipt assessment.json
agentwheel doctor --adapter codex --local --quality-receipt assessment.json --apply --reason "Record external instruction assessment"
```

The assessment JSON uses this schema (replace the digest placeholders with the
reported identity and hash, and supply the actual review date):

```json
{
  "schemaVersion": 1,
  "adapter": "codex",
  "installationType": "local",
  "targetFingerprint": "<64-character target fingerprint>",
  "contentHash": "<64-character content hash>",
  "reviewer": "External reviewer",
  "assessedAt": "2026-01-30T12:00:00Z",
  "verdict": "pass",
  "compactness": "pass",
  "systemAccuracy": "pass"
}
```

Use `needs-work` for any negative verdict. Matching evidence for incomplete coverage
can be retained, but it remains an incomplete warning rather than a current approval.

## Source remediation contract

Remediation modes are `warn`, `propose` and `automatic`. A source defaults to
human-authored. Human-authored sources stay proposal-only even under automatic mode.
Unknown ownership, unavailable source mappings or a missing executor cannot authorize
an automatic edit. Runtime copies and staging caches are never remediation targets.

The initial deterministic allowlist contains `normalize-crlf`: replace CRLF line
endings with LF, with an exact before-content hash. This does not summarize, remove
instructions or choose which repeated policy to keep. Such semantic edits remain
proposals for a person or external agent to review.

Configure `instructionHealth.remediation.mode` and explicitly map each eligible
source with `id`, `repository`, `root`, repository-relative `path`, `expectedHash`,
`authoredBy` and `transformation`. `authoredBy` defaults to `human`; use `machine`
only for a source that is genuinely managed automatically. Replace the exact source
hash whenever the approved source changes. Configure an executor with a `command`
argv array and optional `timeoutMs`; a receipt never selects an executable.

A source can declare authorship in its own YAML frontmatter:

```yaml
---
authoredBy: human
---
```

A human declaration in either the source or workspace wins. Unknown authorship
remains proposal-only. Automatic eligibility requires an explicit machine-authored
source, an exact matching hash and a verified owning source repository.

```sh
agentwheel doctor --adapter codex --local --remediate
agentwheel doctor --adapter codex --local --remediate --apply --reason "Open deterministic instruction source PR"
```

An automatic source PR executor receives a JSON request over standard input, through
an explicit executable/argv configuration without a shell. It owns the governed source
repository workflow and returns a correlated PR result: operation ID, repository,
source ID/path, transformation, before/after hashes, resulting revision and HTTPS PR
URL. Agentwheel stores intent before dispatch and validates the response. A PR receipt
proves reported PR creation, not merge, installation or verified remote contents.

The durable journal must claim intent atomically across processes. On pending or
unknown delivery, reconcile the original operation ID before any retry; do not make
a second PR merely because a process timed out. Failure before dispatch is recorded
separately. Read-only inspection never invokes the executor.

Instruction-health evidence writes are supported by local and SSH transports.
Local run-as transports can inspect evidence but cannot write the new namespaces;
they fail explicitly before an import or PR dispatch. The existing confined private
manifest/journal protocol is unchanged.
Under `commit-after-verify`, doctor refuses remote or external target-state writes
before mutation when they cannot be bound to the owning repository's revision.
Same-repository local evidence and explicitly selected workspace quality storage
remain supported. Read-only inspection and proposals
remain available; this feature does not create a distributed revision binding.

This proposal changes no installed configuration, runtime service, schedule or release.
