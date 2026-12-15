import { localTransport } from "../transport/local.js";
import { workspaceStorageRoot } from "../model/maintenance-storage.js";
import { declareMutationPath } from "../mutation/declarations.js";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import type { TargetTransport } from "../transport/types.js";

export const instructionQualityPolicySchema = z.object({
  maxAgeDays: z.number().int().positive().default(30),
  storage: z.enum(["target", "workspace"]).default("target"),
}).strict();
export type InstructionQualityPolicy = z.infer<typeof instructionQualityPolicySchema>;

/** Receipt storage is independent of the runtime identity and its observation transport. */
export function resolveInstructionQualityStorage(targetTransport: TargetTransport, targetRoot: string,
  policy?: { storage?: "target" | "workspace" }, workspaceRoot?: string): { transport: TargetTransport; stateRoot: string } {
  if (policy?.storage === "workspace") {
    if (!workspaceRoot) throw new Error("Workspace quality storage requires the owning workspace root.");
    return { transport: localTransport, stateRoot: join(workspaceStorageRoot(workspaceRoot), ".agentwheel") };
  }
  return { transport: targetTransport, stateRoot: join(targetRoot, ".agentwheel") };
}

const digest = z.string().regex(/^[a-f0-9]{64}$/);

/** An external assessment is evidence, never authority to mutate instructions. */
export const instructionQualityReceiptSchema = z.object({
  schemaVersion: z.literal(1),
  adapter: z.string().min(1),
  installationType: z.string().min(1),
  targetFingerprint: digest,
  contentHash: digest,
  reviewer: z.string().trim().min(1).max(240),
  assessedAt: z.string().datetime({ offset: true }),
  verdict: z.enum(["pass", "needs-work"]),
  compactness: z.enum(["pass", "needs-work"]),
  systemAccuracy: z.enum(["pass", "needs-work"]),
  notes: z.string().max(8000).optional(),
}).strict();

export type InstructionQualityReceipt = z.infer<typeof instructionQualityReceiptSchema>;

export interface InstructionQualityContext {
  adapter: string;
  installationType: string;
  targetFingerprint: string;
  contentHash: string;
  complete: boolean;
}

export const instructionQualityReportSchema = z.object({
  status: z.enum(["missing", "invalid", "wrong-target", "incomplete", "changed", "stale", "needs-work", "current"]),
  warning: z.string().optional(), receipt: instructionQualityReceiptSchema.optional(),
});
export type InstructionQualityReport = z.infer<typeof instructionQualityReportSchema>;

function identityMatches(receipt: InstructionQualityReceipt, context: InstructionQualityContext): boolean {
  return receipt.adapter === context.adapter
    && receipt.installationType === context.installationType
    && receipt.targetFingerprint === context.targetFingerprint;
}

/** Stable partition; arbitrary adapter/type strings cannot escape the state directory. */
export function instructionQualityPartitionKey(context: InstructionQualityContext): string {
  return createHash("sha256").update(JSON.stringify([
    context.adapter, context.installationType, context.targetFingerprint,
  ])).digest("hex");
}
export function instructionQualityReceiptPath(stateRoot: string, context: InstructionQualityContext): string {
  return join(stateRoot, "instruction-quality", `${instructionQualityPartitionKey(context)}.json`);
}

export function evaluateInstructionQuality(
  input: unknown,
  context: InstructionQualityContext,
  maxAgeDays = 30,
  now = new Date(),
): InstructionQualityReport {
  if (!Number.isInteger(maxAgeDays) || maxAgeDays < 1 || !Number.isFinite(now.getTime())) {
    throw new Error("Quality receipt age must be a positive integer and the clock must be valid.");
  }
  if (input === undefined) return { status: "missing", warning: "No external instruction quality receipt is stored." };
  const parsed = instructionQualityReceiptSchema.safeParse(input);
  if (!parsed.success) return { status: "invalid", warning: "Instruction quality receipt does not match the supported schema." };
  const receipt = parsed.data;
  const assessedAt = Date.parse(receipt.assessedAt);
  if (!Number.isFinite(assessedAt) || assessedAt > now.getTime()) {
    return { status: "invalid", warning: "Instruction quality receipt has an invalid or future assessment date." };
  }
  if (!identityMatches(receipt, context)) {
    return { status: "wrong-target", warning: "Instruction quality receipt belongs to a different runtime context." };
  }
  if (receipt.contentHash !== context.contentHash) {
    return { status: "changed", receipt, warning: "Instruction content changed after the external quality assessment." };
  }
  if (!context.complete) {
    return { status: "incomplete", receipt, warning: "Instruction coverage is incomplete; the quality receipt cannot attest to the full context." };
  }
  if (now.getTime() - assessedAt >= maxAgeDays * 86_400_000) {
    return { status: "stale", receipt, warning: `Instruction quality receipt is at least ${maxAgeDays} days old.` };
  }
  if ([receipt.verdict, receipt.compactness, receipt.systemAccuracy].includes("needs-work")) {
    return { status: "needs-work", receipt, warning: "The external instruction assessment requests improvements." };
  }
  return { status: "current", receipt };
}

export async function readInstructionQuality(
  transport: TargetTransport,
  stateRoot: string,
  context: InstructionQualityContext,
  maxAgeDays = 30,
  now = new Date(),
): Promise<InstructionQualityReport> {
  // Configuration failures are caller errors, not corrupt storage.
  evaluateInstructionQuality(undefined, context, maxAgeDays, now);
  const path = instructionQualityReceiptPath(stateRoot, context);
  try {
    if (!await transport.pathExists(path)) return evaluateInstructionQuality(undefined, context, maxAgeDays, now);
    const text = await transport.readFile(path);
    return evaluateInstructionQuality(JSON.parse(text), context, maxAgeDays, now);
  } catch {
    return { status: "invalid", warning: "The stored instruction quality receipt could not be read or parsed." };
  }
}

/** Call only inside a declared, explicit mutation. The selected storage transport owns the write. */
export async function storeInstructionQuality(
  transport: TargetTransport,
  stateRoot: string,
  context: InstructionQualityContext,
  input: unknown,
  maxAgeDays = 30,
  now = new Date(),
): Promise<{ path: string; report: InstructionQualityReport }> {
  const report = evaluateInstructionQuality(input, context, maxAgeDays, now);
  if (!report.receipt || ["invalid", "wrong-target", "changed"].includes(report.status)) {
    throw new Error(report.warning ?? "Instruction quality receipt cannot be stored.");
  }
  const path = instructionQualityReceiptPath(stateRoot, context);
  if (transport.kind === "local-run-as" || !transport.instructionHealthState) throw new Error("Private instruction state writes are unsupported by this target transport.");
  declareMutationPath(path);
  await transport.instructionHealthState.write(stateRoot, "instruction-quality", instructionQualityPartitionKey(context), report.receipt);
  return { path, report };
}
