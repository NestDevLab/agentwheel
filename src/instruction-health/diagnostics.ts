import { dirname, isAbsolute, resolve } from "node:path";

export interface InstructionTextInput {
  id: string;
  path: string;
  content: string;
  certain?: boolean;
}
export interface InstructionFinding {
  code: "duplicate-text" | "missing-reference" | "invalid-reference" | "missing-skill" | "runtime-read-limit";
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
}

/** Local, deterministic checks. No network requests or model judgments. */
export async function inspectInstructionDiagnostics(options: InstructionDiagnosticOptions): Promise<InstructionDiagnostics> {
  const findings: InstructionFinding[] = [];
  const unchecked = new Set<string>();
  const paragraphs = new Map<string, Set<string>>();
  const paths = new Map<string, boolean | undefined>();
  const ids = new Map(options.inputs.map(input => [input.id, input]));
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
      if (raw.startsWith("#")) { unchecked.add("In-document anchors are not validated."); continue; }
      if (/^[a-z][a-z\d+.-]*:/iu.test(raw) || raw.startsWith("//")) {
        unchecked.add("Remote URLs and non-file URI schemes are not fetched."); continue;
      }
      let path: string;
      try {
        const target = decodeURIComponent(raw.split(/[?#]/u, 1)[0]!);
        if (!target) continue;
        if (target.startsWith("~/") && !options.homeRoot) {
          unchecked.add(`Unknown target home for ${raw}.`); continue;
        }
        path = target.startsWith("~/") ? resolve(options.homeRoot!, target.slice(2))
          : isAbsolute(target) ? target : resolve(dirname(input.path), target);
      } catch {
        findings.push({ code: "invalid-reference", severity: "warning", sources: [input.id], detail: `Invalid local reference: ${raw}`, certain: true });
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
