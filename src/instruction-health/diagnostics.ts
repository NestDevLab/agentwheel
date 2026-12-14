import { z } from "zod";
import { isAbsolute, resolve } from "node:path";

export const remoteLinkPolicySchema = z.object({
  allowedHosts: z.array(z.string().trim().min(1).max(255).refine(host =>
    !/[\s/@?#]/u.test(host) && !host.includes("://"), "Use an exact host with optional port, not a URL")).default([]),
  timeoutMs: z.number().int().positive().max(10_000).default(3000),
  maxRequests: z.number().int().positive().max(100).default(20),
}).strict();
export type RemoteLinkPolicy = z.infer<typeof remoteLinkPolicySchema>;

export interface InstructionTextInput {
  id: string;
  path: string;
  content: string;
  certain?: boolean;
  /** Explicit authoritative base; an installed file path alone does not establish one. */
  referenceBase?: string;
}
export interface InstructionFinding {
  code: "duplicate-text" | "missing-reference" | "missing-remote-link" | "invalid-reference" | "missing-skill" | "runtime-read-limit";
  severity: "warning";
  sources: string[];
  detail: string;
  certain: boolean;
}
export interface InstructionDiagnostics {
  findings: InstructionFinding[];
  unchecked: string[];
}
export interface InstructionDiagnosticOptions {
  inputs: InstructionTextInput[];
  pathExists(path: string): Promise<boolean>;
  installedSkills?: ReadonlySet<string>;
  skillsComplete?: boolean;
  homeRoot?: string;
  runtimeReadLimit?: { label: string; maxBytes: number; measuredBytes: number; certain: boolean };
  remoteLinks?: RemoteLinkPolicy;
  fetch?: typeof globalThis.fetch;
}

/** Deterministic checks. Remote probes require an explicit workspace host allowlist. */
export async function inspectInstructionDiagnostics(options: InstructionDiagnosticOptions): Promise<InstructionDiagnostics> {
  const findings: InstructionFinding[] = [];
  const unchecked = new Set<string>();
  const paragraphs = new Map<string, Set<string>>();
  const paths = new Map<string, boolean | undefined>();
  const ids = new Map(options.inputs.map(input => [input.id, input]));
  const remotePolicy = options.remoteLinks ? remoteLinkPolicySchema.parse(options.remoteLinks) : undefined;
  const remoteResults = new Map<string, "exists" | "missing" | "unknown">();
  const allowedHosts = new Set(remotePolicy?.allowedHosts.map(host => host.toLowerCase()) ?? []);
  const probeRemote = async (raw: string): Promise<{ outcome: "exists" | "missing" | "unknown"; label?: string }> => {
    let url: URL;
    try { url = new URL(raw); } catch { return { outcome: "unknown" }; }
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return { outcome: "unknown" };
    if (!remotePolicy || !allowedHosts.has(url.host.toLowerCase())) return { outcome: "unknown" };
    url.hash = "";
    const key = url.href;
    const label = `${url.origin}${url.pathname}`; // Do not echo query credentials into reports.
    if (remoteResults.has(key)) return { outcome: remoteResults.get(key)!, label };
    if (remoteResults.size >= remotePolicy.maxRequests) {
      unchecked.add("Remote link request limit reached; remaining URLs are unchecked.");
      return { outcome: "unknown", label };
    }
    // Reserve the bounded request before dispatch. Redirects never contact another host.
    remoteResults.set(key, "unknown");
    try {
      const response = await (options.fetch ?? globalThis.fetch)(key, {
        method: "HEAD", redirect: "manual", credentials: "omit",
        signal: AbortSignal.timeout(remotePolicy.timeoutMs),
      });
      const outcome = response.status === 404 || response.status === 410 ? "missing"
        : response.status >= 200 && response.status < 300 ? "exists" : "unknown";
      await response.body?.cancel();
      remoteResults.set(key, outcome);
      return { outcome, label };
    } catch { return { outcome: "unknown", label }; }
  };
  for (const input of options.inputs) {
    // Ignore comments and fenced code for semantic reference/skill checks. Duplicate
    // paragraphs remain exact text matches, not a recommendation to delete policy.
    const text = input.content.replace(/<!--[^]*?-->/gu, "")
      .replace(/^\s*(`{3,}|~{3,})[^\n]*\n[^]*?^\s*\1\s*$/gmu, "");
    for (const block of input.content.split(/\r?\n\s*\r?\n/gu)) {
      if (block.length < 40) continue;
      const sources = paragraphs.get(block) ?? new Set<string>();
      sources.add(input.id);
      paragraphs.set(block, sources);
    }
    const references = new Set<string>();
    const outsideCode = text.replace(/(`+)[^]*?\1(?!`)/gu, "");
    for (const match of outsideCode.matchAll(/!?\[[^\]\n]*\]\(<?([^\s)>]+)>?(?:\s+"[^"]*")?\)/gu)) references.add(match[1]!);
    for (const match of text.matchAll(/`((?:\.{1,2}\/|~\/|\/)[^`\n]+|[^`\s]+\.(?:md|json|jsonc|toml|ya?ml))`/gu)) {
      if (!/\s/u.test(match[1]!)) references.add(match[1]!);
    }
    for (const raw of references) {
      if (/^\/[a-z][\w:-]*$/iu.test(raw)) {
        unchecked.add("Slash command mentions are not filesystem references."); continue;
      }
      if (isTemplateReference(raw)) {
        unchecked.add("Template and placeholder references are unchecked."); continue;
      }
      if (raw.startsWith("#")) { unchecked.add("In-document anchors are not validated."); continue; }
      if (/^[a-z][a-z\d+.-]*:/iu.test(raw) || raw.startsWith("//")) {
        const probe = await probeRemote(raw);
        if (probe.outcome === "missing") findings.push({ code: "missing-remote-link", severity: "warning", sources: [input.id],
          detail: `Remote link returned 404 or 410: ${probe.label}`, certain: input.certain !== false });
        else if (probe.outcome === "unknown") unchecked.add("Remote URLs without an allowed host or a conclusive HEAD response, and non-file URI schemes, are unchecked.");
        continue;
      }
      let path: string;
      try {
        const target = decodeURIComponent(raw.split(/[?#]/u, 1)[0]!);
        if (!target) continue;
        if (/^\/[a-z][\w:-]*$/iu.test(target)) { unchecked.add("Slash command mentions are not filesystem references."); continue; }
        if (isTemplateReference(target)) { unchecked.add("Template and placeholder references are unchecked."); continue; }
        if (!isAbsolute(target) && !target.startsWith("~/") && (!input.referenceBase || !isAbsolute(input.referenceBase))) {
          unchecked.add("Relative references without an authoritative base are unchecked."); continue;
        }
        if (target.startsWith("~/") && !options.homeRoot) {
          unchecked.add(`Unknown target home for ${raw}.`); continue;
        }
        path = target.startsWith("~/") ? resolve(options.homeRoot!, target.slice(2))
          : isAbsolute(target) ? target : resolve(input.referenceBase!, target);
      } catch {
        findings.push({ code: "invalid-reference", severity: "warning", sources: [input.id], detail: `Invalid local reference: ${raw}`, certain: input.certain !== false });
        continue;
      }
      if (!paths.has(path)) {
        try { paths.set(path, await options.pathExists(path)); }
        catch { paths.set(path, undefined); }
      }
      if (paths.get(path) === undefined) { unchecked.add(`Local reference could not be checked: ${path}`); continue; }
      if (!paths.get(path)) findings.push({ code: "missing-reference", severity: "warning", sources: [input.id], detail: `Missing local reference: ${path}`, certain: input.certain !== false });
    }
    const skills = new Set<string>();
    for (const match of text.matchAll(/(?:\bskill\s+`([a-z\d][a-z\d._:-]*)`|\bskills\/([a-z\d][a-z\d._:-]*))/giu)) {
      const skill = (match[1] ?? match[2]!).replace(/[.:]+$/u, "");
      skills.add(skill);
    }
    if (/\$[a-z_]/iu.test(text)) unchecked.add("Dollar expressions may be shell variables or skills; ambiguous names are not checked.");
    for (const skill of skills) {
      if (!options.installedSkills || !options.skillsComplete) {
        unchecked.add("Skill availability is incomplete; absence cannot be verified."); continue;
      }
      if (!options.installedSkills.has(skill)) findings.push({ code: "missing-skill", severity: "warning", sources: [input.id], detail: `Explicitly referenced skill is not installed: ${skill}`, certain: input.certain !== false });
    }
  }
  for (const [paragraph, sources] of paragraphs) {
    if (sources.size < 2) continue;
    const sourceIds = [...sources].sort();
    findings.push({ code: "duplicate-text", severity: "warning", sources: sourceIds,
      detail: `Exact paragraph repeated across ${sources.size} sources (${Buffer.byteLength(paragraph)} bytes).`,
      certain: sourceIds.every(id => ids.get(id)?.certain !== false) });
  }
  const limit = options.runtimeReadLimit;
  if (limit) {
    if (!Number.isInteger(limit.maxBytes) || limit.maxBytes < 0 || !Number.isInteger(limit.measuredBytes) || limit.measuredBytes < 0) {
      throw new Error("Runtime read limits and observations must be nonnegative integer bytes.");
    }
    if (limit.measuredBytes > limit.maxBytes) findings.push({ code: "runtime-read-limit", severity: "warning", sources: [],
      detail: `${limit.label}: ${limit.measuredBytes} bytes exceeds the ${limit.maxBytes}-byte read limit.`, certain: limit.certain });
  }
  return { findings, unchecked: [...unchecked].sort() };
}

export const instructionDiagnosticsSchema: z.ZodType<InstructionDiagnostics> = z.object({
  findings: z.array(z.object({
    code: z.enum(["duplicate-text", "missing-reference", "missing-remote-link", "invalid-reference", "missing-skill", "runtime-read-limit"]),
    severity: z.literal("warning"), sources: z.array(z.string()), detail: z.string(), certain: z.boolean(),
  })), unchecked: z.array(z.string()),
});

function isTemplateReference(value: string): boolean {
  return /<[^>]+>|\$\{[^}]+\}|\$[a-z_][\w]*|\{[^}]+\}|[*]/iu.test(value);
}
