# Instruction health

## Goal and boundaries

Account for always-loaded instruction bytes and prevent silent growth. Reuse plan,
install, status and doctor; no model calls, runtime rewriting, scheduler, release,
or implicit repository publication. Existing workspaces remain non-blocking.

## Delivery batches

1. Measure and enforce: typed workspace policy by runtime (`off`, `warn`, `block`),
   UTF-8 bytes, stable content hash and per-source attribution. Measure effective
   candidate contents for plan/install, installed contents for status/doctor. Include
   unmanaged prefixes/suffixes, composed fragments and native always-loaded rules.
   Resolve native includes with cycle protection, count loaded occurrences without
   double-counting embedded provenance, and report incomplete observations explicitly.
   Only certain deterministic budget violations may block, before any install write.
   A runtime context combines its discoverable user, applicable ancestor and selected
   workspace inputs, rather than treating adapter ownership as the context boundary.
   Report conditional bytes separately and unknown roots/settings as incomplete.
   A certain lower-bound excess may block even if other inputs remain unknown;
   an estimated or merely possible excess never blocks. Candidate rendering preserves
   unmanaged content. Shared apply checks precede transport preparation, locks and
   journals, and revalidate the observed inputs before mutation.
2. Deterministic diagnostics: exact duplicate blocks across sources, resolvable local
   references, explicitly named skills and documented runtime read limits. Distinguish
   unknown/conditional inputs from verified missing inputs. Optional bounded HEAD
   probes use an explicit workspace host allowlist and never follow redirects.
   Link checks and heuristic model verdicts never block. Native mapping assumptions need documentation
   and tests, including nonstandard adapters and target transports.
3. External quality and remediation: accept a validated external-agent receipt bound
   to runtime, complete content hash, reviewer, timestamp and verdict. Expiry is locally
   configurable; missing, changed and stale receipts only warn. Reuse existing receipt
   and doctor/status conventions, keeping quality distinct from mutation success.
   Modes are warn, propose and automatic. Automatic actions are a small allowlist of
   byte-preconditioned, repeatable source transformations delivered through a PR;
   never change installed copies. Human-authored sources force proposal-only behavior.
   An unavailable source or PR executor yields a visible pending proposal, never a
   claim of applied remediation. Read commands remain read-only.

## Model and integration

Keep measurement in a dedicated typed module, independent from rendering and policy.
Use existing target identity, transport, adapter mappings, composed-source metadata,
install plan and merged workspace configuration. Expose one structured report in
human and JSON output, including coverage and exclusions. Existing manifests and
receipt protocols must remain backwards compatible. Quality cannot widen mutation
authority or installation ownership.

## Acceptance

Temporary target fixtures cover Unicode bytes, unmanaged text, embedded fragments,
native includes, cycles, conditional rules, missing inputs, candidate updates/removals,
multi-target isolation and all policy modes. Verify old workspaces do not block and
blocked installation leaves target/state untouched. Later batches test references,
receipt hash/date validation, human-authored protection and source-only remediation.
Run typecheck, relevant tests, full tests and build. Independent review covers the
delivered revision; required CI and repository merge authority remain mandatory.

## Configuration proposal

Recommend warning at 18 KiB and blocking at 24 KiB for both Codex and Claude,
with a 30-day quality receipt age. These are local growth budgets, not claimed native
read caps. Confirm effective runtime settings before opting into blocking. Keep
human-authored roots proposal-only.
This document proposes settings; it does not change any installed workspace.

## Follow-up design

Reference certainty requires a known resolution base as well as a readable input.
Slash commands and template placeholders are not file references. Ambiguous relative
references remain unchecked; prose naming another root cannot establish a trusted
base automatically. Synthetic fixtures cover these cases without private inputs.

Doctor must separate installation-state integrity from instruction-byte observation.
When legacy state cannot be validated, preserve that diagnostic and report observable
instruction bytes with incomplete evidence. Never repair state during inspection or
relax installation validation. Named fleet agents select their owning configuration
and adapter mapping; a user workspace is a separate scope.

Add independent warning and blocking thresholds while preserving legacy maxBytes
semantics and non-blocking upgrades. External agents perform semantic assessment via
the existing receipt contract. A documented monthly/content-change dispatch proposal
provides an owner, input identity, deduplication and completion evidence; it creates no
scheduler or model call inside Agentwheel.

## Workspace-owned assessment receipts

Periodic review must not require writing outside the governing repository merely
because a runtime lives elsewhere. Add an opt-in quality receipt storage selector:
the existing target storage remains the default; workspace storage keeps the same
runtime fingerprint and content hash in the owning workspace's private receipt
namespace. All readers and explicit imports must resolve the same location.

Workspace evidence uses the caller's local filesystem, even when instruction inputs
were observed through a target transport. It remains subject to ordinary mutation
reason, audit and revision requirements. This does not authorize remote/run-as target
writes, change remediation journals, repair legacy state or establish completeness.
An explicitly selected, fully observed review context is still required for a current
receipt. Tests must prove source-owned import/readback, target isolation, unchanged
default refusal and no writes to the installed runtime.
