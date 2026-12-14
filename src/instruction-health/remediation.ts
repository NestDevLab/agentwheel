import { parse as parseYaml } from "yaml";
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
    root: z.string().min(1).refine(isAbsolute, "Source roots must be absolute owning repository paths."),
    path: z.string().min(1),
    authoredBy: z.enum(["human", "machine"]).default("human"),
    expectedHash: sha256,
    transformation: z.literal("normalize-crlf"),
  }).strict()).default([]).refine((sources) => new Set(sources.map((source) => source.id)).size === sources.length, "Source ids must be unique.").refine((sources) => new Set(sources.map((source) => resolve(source.root, source.path))).size === sources.length, "Source mappings must name distinct files."),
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
  status: "pending" | "pr-created" | "delivery-unknown" | "not-dispatched";
  proposal: InstructionRemediationProposal;
  result?: InstructionRemediationResult;
}

/** Durable storage is supplied by the owning workspace's governed operation. */
export interface InstructionRemediationJournal {
  /** Atomically create pending intent, or return the existing record. Never overwrite. */
  claim(key: string, record: InstructionRemediationRecord): Promise<{ claimed: boolean; record: unknown }>;
  write(key: string, record: InstructionRemediationRecord): Promise<void>;
}

const proposalSchema = z.object({
  sourceId: z.string().min(1), repository: z.string().min(1), path: z.string().min(1),
  transformation: z.literal("normalize-crlf"), beforeHash: sha256, afterHash: sha256,
  beforeBytes: z.number().int().nonnegative(), afterBytes: z.number().int().nonnegative(),
  disposition: z.enum(["warning", "proposal", "automatic", "unchanged"]), reason: z.string(),
}).strict();
export const instructionRemediationRecordSchema = z.object({
  schemaVersion: z.literal(1), operationId: z.string().uuid(),
  status: z.enum(["pending", "pr-created", "delivery-unknown", "not-dispatched"]),
  proposal: proposalSchema, result: instructionRemediationResultSchema.optional(),
}).strict().superRefine((record, ctx) => {
  if ((record.status === "pr-created") !== Boolean(record.result)) {
    ctx.addIssue({ code: "custom", message: "Only a completed source PR record requires a result." });
  }
});

function assertCorrelated(result: InstructionRemediationResult, record: InstructionRemediationRecord): void {
  const proposal = record.proposal;
  for (const [actual, expected] of [
    [result.operationId, record.operationId], [result.repository, proposal.repository],
    [result.sourceId, proposal.sourceId], [result.path, proposal.path],
    [result.beforeHash, proposal.beforeHash], [result.afterHash, proposal.afterHash],
    [result.transformation, proposal.transformation],
  ]) if (actual !== expected) throw new Error("Source PR executor returned an uncorrelated result.");
}

export function validateInstructionRemediationRecord(input: unknown, proposal: InstructionRemediationProposal): InstructionRemediationRecord {
  const previous = instructionRemediationRecordSchema.parse(input);
  for (const property of ["sourceId", "repository", "path", "transformation", "beforeHash", "afterHash"] as const) {
    if (previous.proposal[property] !== proposal[property]) throw new Error("Stored remediation intent belongs to a different source proposal.");
  }
  if (previous.result) assertCorrelated(previous.result, previous);
  return previous;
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
  let sourceAuthorship: "human" | "machine" | "unknown" = "unknown";
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(text);
  if (frontmatter) {
    try {
      const metadata = parseYaml(frontmatter[1]!);
      if (metadata?.authoredBy === "human" || metadata?.authoredBy === "machine") sourceAuthorship = metadata.authoredBy;
    } catch { /* Unverified source authorship remains proposal-only. */ }
  }
  if (source.authoredBy === "human") sourceAuthorship = "human";
  const disposition = after === text ? "unchanged" : policy.mode === "warn" ? "warning"
    : policy.mode === "automatic" && sourceAuthorship === "machine" && policy.executor ? "automatic" : "proposal";
  return {
    sourceId: source.id, repository: source.repository, path: source.path,
    transformation: source.transformation, beforeHash: source.expectedHash, afterHash: hash(after),
    beforeBytes: Buffer.byteLength(text), afterBytes: Buffer.byteLength(after), disposition,
    reason: disposition === "unchanged" ? "Source already uses LF line endings."
      : sourceAuthorship === "human" ? "Human-authored sources allow proposals only."
      : sourceAuthorship === "unknown" ? "Source authorship is unverified; proposal only."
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
  options: { beforeDispatch?: () => Promise<void> } = {},
): Promise<InstructionRemediationRecord> {
  const policy = instructionRemediationPolicySchema.parse(policyInput);
  const source = policy.sources.find(candidate => candidate.id === sourceInput.id);
  if (!source) throw new Error("Remediation source is not declared by this policy.");
  const proposal = await proposeInstructionRemediation(policy, sourceInput);
  if (proposal.disposition !== "automatic" || !policy.executor) throw new Error("This source is proposal-only; no executor was invoked.");
  const key = hash(JSON.stringify([source.repository, source.id, source.path, proposal.beforeHash, proposal.afterHash]));
  const record: InstructionRemediationRecord = { schemaVersion: 1, operationId: randomUUID(), status: "pending", proposal };
  const claim = await journal.claim(key, record);
  const previous = validateInstructionRemediationRecord(claim.record, proposal);
  // A prior invocation might have created a PR. Reconcile it externally using its ID.
  if (!claim.claimed) return previous;
  if (previous.operationId !== record.operationId || previous.status !== "pending") throw new Error("Journal claim did not preserve the pending operation.");
  let dispatched = false;
  try {
    const text = await sourceContent(source); // Revalidate after durable intent, immediately before dispatch.
    await options.beforeDispatch?.();
    dispatched = true;
    const response = await runProcess(policy.executor.command[0]!, policy.executor.command.slice(1), {
      cwd: source.root,
      input: JSON.stringify({ ...record, action: "create-source-pull-request", sourceRoot: source.root,
        proposedContent: text.replace(/\r\n/gu, "\n") }),
      timeoutMs: policy.executor.timeoutMs, maxOutputBytes: 65_536,
      includeFailureOutput: false, killProcessGroup: true,
    });
    const result = instructionRemediationResultSchema.parse(JSON.parse(response.stdout.toString("utf8")));
    assertCorrelated(result, record);
    const completed: InstructionRemediationRecord = { ...record, status: "pr-created", result };
    await journal.write(key, completed);
    return completed;
  } catch {
    const unknown: InstructionRemediationRecord = { ...record, status: dispatched ? "delivery-unknown" : "not-dispatched" };
    try { await journal.write(key, unknown); } catch { /* Durable pending intent remains reserved; reconcile by operationId. */ }
    return unknown;
  }
}
