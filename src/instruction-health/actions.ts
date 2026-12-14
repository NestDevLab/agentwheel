import type { MutationPolicy } from "../model/mutation.js";
import { workspaceStorageRoot } from "../model/maintenance-storage.js";
import { discoverGitRepository } from "../mutation/repository.js";
import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { declareMutationPath } from "../mutation/declarations.js";
import { runProcess } from "../mutation/process.js";
import { instructionStateDigest, instructionStatePath } from "../transport/instruction-state.js";
import type { TargetTransport } from "../transport/types.js";
import {
  instructionRemediationRecordSchema, validateInstructionRemediationRecord, type InstructionRemediationProposal, type InstructionRemediationJournal,
  type InstructionRemediationSource,
} from "./remediation.js";

/** A successful source PR executor receives only independently verified source mappings. */
export async function assertInstructionSourceMapping(
  source: InstructionRemediationSource,
  installedPaths: string[],
  transport: TargetTransport,
): Promise<void> {
  const root = await realpath(source.root);
  const path = await realpath(resolve(root, source.path));
  const within = relative(root, path);
  if (!within || within === ".." || within.startsWith(`..${sep}`) || isAbsolute(within)) throw new Error("Source escapes its mapped repository root.");
  if (/(?:^|[/\\])(?:\.agentwheel|agentwheel-stage-[^/\\]*|agentwheel-render-[^/\\]*)(?:[/\\]|$)/u.test(path)) throw new Error("Runtime, cache and staging copies cannot be remediation sources.");
  for (const installed of installedPaths) {
    let targetPath = installed;
    if (transport.kind === "local") {
      try { targetPath = await realpath(installed); } catch { targetPath = resolve(installed); }
    }
    if (path === targetPath || path.startsWith(`${targetPath}${sep}`)) throw new Error("Installed instruction and rule copies cannot be remediation sources.");
  }
  if (root !== resolve(source.root) || path !== resolve(root, source.path)) throw new Error("Automatic source mappings require canonical repository paths without symlinks.");
  const result = await runProcess("git", ["rev-parse", "--show-toplevel"], { cwd: root, includeFailureOutput: false });
  if (await realpath(result.stdout.toString("utf8").trim()) !== root) throw new Error("Source root must be its owning Git repository.");
  await runProcess("git", ["ls-files", "--error-unmatch", "--", within], { cwd: root, includeFailureOutput: false });
}

/** Claim is complete-before-visible; replay never dispatches an existing pending intent. */
export function instructionRemediationJournal(
  transport: TargetTransport,
  stateRoot: string,
  targetFingerprint: string,
): InstructionRemediationJournal {
  const partition = (key: string) => createHash("sha256").update(JSON.stringify([targetFingerprint, key])).digest("hex");
  const storage = transport.instructionHealthState;
  if (transport.kind === "local-run-as" || !storage) throw new Error("Private instruction state writes are unsupported by this target transport.");
  return {
    async claim(key, record) {
      const identity = partition(key);
      declareMutationPath(instructionStatePath(stateRoot, "instruction-remediation", identity));
      const claim = await storage.claim(stateRoot, "instruction-remediation", identity, record);
      if (claim.record === undefined) {
        // Missing/corrupt reservations cannot authorize a second external invocation.
        return { claimed: false, record: { ...record, status: "delivery-unknown" } };
      }
      const previous = instructionRemediationRecordSchema.parse(claim.record);
      return { claimed: claim.claimed, record: !claim.claimed && previous.status === "pending"
        ? { ...previous, status: "delivery-unknown" } : previous };
    },
    async write(key, record) {
      const identity = partition(key);
      const path = instructionStatePath(stateRoot, "instruction-remediation", identity);
      const pending = instructionRemediationRecordSchema.parse(JSON.parse(await transport.readFile(path)));
      if (pending.operationId !== record.operationId || pending.status !== "pending") throw new Error("Remediation pending intent changed before completion.");
      declareMutationPath(path);
      await storage.write(stateRoot, "instruction-remediation", identity, record,
        { digest: instructionStateDigest(pending), operationId: pending.operationId });
    },
  };
}

export function instructionRemediationIntentPath(stateRoot: string, fingerprint: string, source: InstructionRemediationSource, afterHash: string): string {
  const key = createHash("sha256").update(JSON.stringify([source.repository, source.id, source.path, source.expectedHash, afterHash])).digest("hex");
  const identity = createHash("sha256").update(JSON.stringify([fingerprint, key])).digest("hex");
  return instructionStatePath(stateRoot, "instruction-remediation", identity);
}

export async function readInstructionRemediationRecord(transport: TargetTransport, stateRoot: string, fingerprint: string,
  source: InstructionRemediationSource, proposal: InstructionRemediationProposal) {
  const path = instructionRemediationIntentPath(stateRoot, fingerprint, source, proposal.afterHash);
  if (!await transport.pathExists(path)) return undefined;
  const record = validateInstructionRemediationRecord(JSON.parse(await transport.readFile(path)), proposal);
  return record.status === "pending" ? { ...record, status: "delivery-unknown" as const } : record;
}

/** The current revision protocol can audit only local instruction state owned by its Git root. */
export async function assertInstructionHealthStateAuditScope(workspaceRoot: string, stateRoot: string,
  transport: TargetTransport, policy: MutationPolicy | undefined): Promise<void> {
  if (policy?.revisioning.mode !== "commit-after-verify") return;
  if (transport.kind !== "local") throw new Error("Doctor --apply cannot audit remote instruction state with commit-after-verify.");
  const owner = await discoverGitRepository(workspaceStorageRoot(workspaceRoot));
  if (!owner) throw new Error("Doctor --apply requires an owning Git repository under commit-after-verify.");
  const ownerRoot = await realpath(owner.root);
  const exists = await transport.pathExists(stateRoot);
  const physical = exists ? await realpath(stateRoot) : join(await realpath(dirname(stateRoot)), basename(stateRoot));
  const within = relative(ownerRoot, physical);
  if (within === ".." || within.startsWith(`..${sep}`) || isAbsolute(within)) throw new Error("Doctor --apply cannot audit instruction state outside its owning Git repository with commit-after-verify.");
  const targetOwner = await discoverGitRepository(exists ? physical : dirname(physical));
  if (!targetOwner || await realpath(targetOwner.root) !== ownerRoot) throw new Error("Doctor --apply cannot audit instruction state in another owning Git repository with commit-after-verify.");
}
