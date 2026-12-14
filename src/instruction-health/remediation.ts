import { createHash, randomUUID } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { runProcess } from "../mutation/process.js";

const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
export const instructionRemediationPolicySchema = z.object({
  mode: z.enum(["warn", "propose", "automatic"]).default("warn"),
  sources: z.array(z.object({
    id: z.string().min(1),
    repository: z.string().min(1),
    root: z.string().min(1),
    path: z.string().min(1),
    authoredBy: z.enum(["human", "machine"]).default("human"),
    expectedHash: sha256,
    transformation: z.literal("normalize-crlf"),
  }).strict()).default([]),
  executor: z.object({
    command: z.array(z.string().min(1)).min(1),
    timeoutMs: z.number().int().positive().max(300_000).default(30_000),
  }).strict().optional(),
}).strict();
export type InstructionRemediationPolicy = z.infer<typeof instructionRemediationPolicySchema>;
export type InstructionRemediationSource = InstructionRemediationPolicy["sources"][number];

export interface InstructionRemediationProposal {
  sourceId: string;
  repository: string;
  path: string;
  transformation: "normalize-crlf";
  beforeHash: string;
  afterHash: string;
  beforeBytes: number;
  afterBytes: number;
  disposition: "warning" | "proposal" | "automatic" | "unchanged";
  reason: string;
}

export const instructionRemediationResultSchema = z.object({
  schemaVersion: z.literal(1),
  operationId: z.string().uuid(),
  repository: z.string().min(1),
  sourceId: z.string().min(1),
  path: z.string().min(1),
  beforeHash: sha256,
  afterHash: sha256,
  transformation: z.literal("normalize-crlf"),
  revision: z.string().regex(/^[a-f0-9]{40,64}$/),
  pullRequestUrl: z.url().refine(value => new URL(value).protocol === "https:", "PR URL must use HTTPS"),
}).strict();
export type InstructionRemediationResult = z.infer<typeof instructionRemediationResultSchema>;

export interface InstructionRemediationRecord {
  schemaVersion: 1;
  operationId: string;
  status: "pending" | "pr-created" | "delivery-unknown";
  proposal: InstructionRemediationProposal;
  result?: InstructionRemediationResult;
}

/** Durable storage is supplied by the owning workspace's governed operation. */
export interface InstructionRemediationJournal {
  read(key: string): Promise<InstructionRemediationRecord | undefined>;
  write(key: string, record: InstructionRemediationRecord): Promise<void>;
}

const hash = (text: string) => createHash("sha256").update(text).digest("hex");

async function sourceContent(source: InstructionRemediationSource): Promise<string> {
  // An explicit source mapping is mandatory. Provenance/cache paths are never used.
  if (isAbsolute(source.path)) throw new Error("Remediation source path must be relative to its declared source root.");
  const root = await realpath(source.root);
  const path = await realpath(resolve(root, source.path));
  const within = relative(root, path);
  if (!within || within === ".." || within.startsWith(`..${sep}`) || isAbsolute(within)) {
    throw new Error("Remediation source escapes its declared source root.");
  }
  const text = await readFile(path, "utf8");
  if (hash(text) !== source.expectedHash) throw new Error("Remediation source changed; a new exact source hash is required.");
  return text;
}

export async function proposeInstructionRemediation(
  policyInput: InstructionRemediationPolicy,
  sourceInput: InstructionRemediationSource,
): Promise<InstructionRemediationProposal> {
  const policy = instructionRemediationPolicySchema.parse(policyInput);
  const source = policy.sources.find(candidate => candidate.id === sourceInput.id);
  if (!source || JSON.stringify(source) !== JSON.stringify(sourceInput)) throw new Error("Remediation source is not declared by this policy.");
  const text = await sourceContent(source);
  const after = text.replace(/\r\n/gu, "\n");
  const disposition = after === text ? "unchanged" : policy.mode === "warn" ? "warning"
    : policy.mode === "automatic" && source.authoredBy === "machine" && policy.executor ? "automatic" : "proposal";
  return {
    sourceId: source.id, repository: source.repository, path: source.path,
    transformation: source.transformation, beforeHash: source.expectedHash, afterHash: hash(after),
    beforeBytes: Buffer.byteLength(text), afterBytes: Buffer.byteLength(after), disposition,
    reason: disposition === "unchanged" ? "Source already uses LF line endings."
      : source.authoredBy === "human" ? "Human-authored sources allow proposals only."
      : disposition === "automatic" ? "Eligible deterministic source transformation through a pull request."
      : policy.mode === "automatic" && !policy.executor ? "No source PR executor is configured; proposal only."
      : "Normalize CRLF to LF in the owning source through a pull request.",
  };
}

/** Never edits source or installed files. A trusted executor owns the source PR workflow. */
export async function executeInstructionRemediation(
  policyInput: InstructionRemediationPolicy,
  sourceInput: InstructionRemediationSource,
  journal: InstructionRemediationJournal,
): Promise<InstructionRemediationRecord> {
  const policy = instructionRemediationPolicySchema.parse(policyInput);
  const source = policy.sources.find(candidate => candidate.id === sourceInput.id);
  if (!source) throw new Error("Remediation source is not declared by this policy.");
  const proposal = await proposeInstructionRemediation(policy, sourceInput);
  if (proposal.disposition !== "automatic" || !policy.executor) throw new Error("This source is proposal-only; no executor was invoked.");
  const key = hash(JSON.stringify([source.repository, source.id, source.path, proposal.beforeHash, proposal.afterHash]));
  const previous = await journal.read(key);
  // A prior invocation might have created a PR. Reconcile it externally using its ID.
  if (previous) return previous;
  const record: InstructionRemediationRecord = { schemaVersion: 1, operationId: randomUUID(), status: "pending", proposal };
  await journal.write(key, record);
  try {
    const text = await sourceContent(source); // Revalidate after durable intent, immediately before dispatch.
    const response = await runProcess(policy.executor.command[0]!, policy.executor.command.slice(1), {
      cwd: source.root,
      input: JSON.stringify({ ...record, action: "create-source-pull-request", sourceRoot: source.root,
        proposedContent: text.replace(/\r\n/gu, "\n") }),
      timeoutMs: policy.executor.timeoutMs, maxOutputBytes: 65_536,
      includeFailureOutput: false, killProcessGroup: true,
    });
    const result = instructionRemediationResultSchema.parse(JSON.parse(response.stdout.toString("utf8")));
    for (const [actual, expected] of [
      [result.operationId, record.operationId], [result.repository, source.repository],
      [result.sourceId, source.id], [result.path, source.path],
      [result.beforeHash, proposal.beforeHash], [result.afterHash, proposal.afterHash],
      [result.transformation, proposal.transformation],
    ]) if (actual !== expected) throw new Error("Source PR executor returned an uncorrelated result.");
    const completed: InstructionRemediationRecord = { ...record, status: "pr-created", result };
    await journal.write(key, completed);
    return completed;
  } catch {
    const unknown: InstructionRemediationRecord = { ...record, status: "delivery-unknown" };
    await journal.write(key, unknown);
    return unknown;
  }
}
