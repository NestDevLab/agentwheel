import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parse as parseToml } from "smol-toml";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import type { AdapterConfig } from "../model/adapter.js";
import type { InstructionBudget } from "../model/workspace.js";
import type { InstallOperation, InstallPlan } from "../install/plan.js";
import { managedInstructionSelector, removeManagedBlockFromContent, renderManagedInstructionBlock, upsertManagedInstructionBlock } from "../install/instructions-block.js";
import type { TargetTransport } from "../transport/types.js";

export const instructionHealthReportSchema = z.object({
  runtime: z.string(), installationType: z.string(), targetRoot: z.string(),
  observation: z.enum(["candidate", "installed"]),
  totalBytes: z.number().int().nonnegative(), conditionalBytes: z.number().int().nonnegative(), unknownBytes: z.number().int().nonnegative(), certainBytes: z.number().int().nonnegative(), contentHash: z.string(),
  coverage: z.enum(["complete", "uncertain"]),
  uncertainties: z.array(z.string()), exclusions: z.array(z.string()),
  sources: z.array(z.object({ path: z.string(), source: z.string(), loading: z.enum(["always", "conditional", "unknown"]), occurrence: z.number().int(), bytes: z.number().int().nonnegative(), hash: z.string() })),
  budget: z.object({ mode: z.enum(["off", "warn", "block"]), maxBytes: z.number().optional(), exceeded: z.boolean(), blocking: z.boolean() }),
});
export type InstructionHealthReport = z.infer<typeof instructionHealthReportSchema>;
export interface InstructionHealthOptions {
  adapter: AdapterConfig;
  installationType: string;
  /** Already resolved installation root, on the target transport. */
  targetRoot: string;
  transport: TargetTransport;
  operations?: InstallOperation[];
  policy?: InstructionBudget;
}
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

/** Read-only observation. Source files are local staging inputs; destinations always use transport. */
export async function measureInstructionHealth(options: InstructionHealthOptions): Promise<InstructionHealthReport> {
  const { adapter, installationType, targetRoot, transport, operations } = options;
  const uncertainties = new Set<string>();
  const exclusions = new Set<string>();
  const candidates = new Map<string, string | undefined>();
  const uncertainCandidates = new Set<string>();
  const cache = new Map<string, string | undefined>();
  const nativeConfiguration = new Map<string, string | undefined>();
  const sources: InstructionHealthReport["sources"] = [];
  type Loading = "always" | "conditional" | "unknown";
  const loaded: [string, string, Loading][] = [];
  const conditionalPaths = new Set<string>();
  const unknownPaths = new Set<string>();
  const rulePaths = new Set<string>();
  let uncertainNativeSettings = false;
  let codexReadLimit = 32 * 1024;
  const textAt = async (path: string): Promise<string | undefined> => {
    if (candidates.has(path)) return candidates.get(path);
    if (cache.has(path)) return cache.get(path);
    try {
      const content = await transport.pathExists(path) ? await transport.readFile(path) : undefined;
      cache.set(path, content);
      if (/\.codex\/config\.toml$|\.claude\/settings(?:\.local)?\.json$/u.test(path)) nativeConfiguration.set(path, content);
      return content;
    } catch { uncertainties.add(`Unreadable input: ${path}`); return undefined; }
  };
  // Reuse the install renderer, including separators, banners and literal unmanaged bytes.
  for (const op of operations ?? []) {
    if (!["instructions", "rules"].includes(op.artifactType) || !["create", "update", "remove"].includes(op.action)) continue;
    try {
      const current = await textAt(op.destPath) ?? "";
      const selector = managedInstructionSelector(op.logicalSelector, op.artifactType, op.artifactName);
      if (op.mode === "managed-block") {
        candidates.set(op.destPath, op.action === "remove"
          ? removeManagedBlockFromContent(current, selector, { allowDrift: op.overrideDrift })
          : upsertManagedInstructionBlock(current, selector, renderManagedInstructionBlock(selector, await readFile(op.sourcePath!, "utf8")).block,
            { allowDrift: op.overrideDrift }));
      } else candidates.set(op.destPath, op.action === "remove" ? undefined : await readFile(op.sourcePath!, "utf8"));
    } catch { uncertainCandidates.add(op.destPath); uncertainties.add(`Candidate could not be rendered: ${op.destPath}`); }
  }
  const attribute = (path: string, content: string, occurrence: number, loading: Loading) => {
    // Partition a physical read into disjoint byte ranges. Markers are literal loaded text;
    // nested fragment bodies belong to the innermost source, never to every ancestor.
    const stack: string[] = [];
    const chunks = new Map<string, string>();
    for (const line of content.match(/[^\n]*\n|[^\n]+$/gu) ?? []) {
      const begin = /^<!-- BEGIN openpack:include (.*?) sha256:[a-f0-9]+ -->\r?\n?$/u.exec(line);
      const end = /^<!-- END openpack:include (.*?) -->\r?\n?$/u.exec(line);
      const source = stack.at(-1) ?? "unmanaged";
      chunks.set(source, (chunks.get(source) ?? "") + line);
      if (begin) stack.push(begin[1]!);
      if (end && stack.pop() !== end[1]) uncertainties.add(`Malformed composition markers: ${path}`);
    }
    if (stack.length) uncertainties.add(`Unclosed composition markers: ${path}`);
    for (const [source, text] of chunks) sources.push({ path, source, loading, occurrence, bytes: Buffer.byteLength(text, "utf8"), hash: digest(text) });
  };
  const load = async (path: string, chain: string[] = [], loading: Loading = "always") => {
    if (conditionalPaths.has(path)) loading = "conditional";
    if (unknownPaths.has(path)) loading = "unknown";
    if (chain.includes(path)) { uncertainties.add(`Native import cycle: ${[...chain, path].join(" -> ")}`); return; }
    if (chain.length > 4) { uncertainties.add(`Claude native import depth limit (4 hops): ${path}`); return; }
    if (loaded.length >= 512) { uncertainties.add(`Native input traversal limit: ${path}`); return; }
    const content = await textAt(path);
    if (content === undefined) { if (chain.length) uncertainties.add(`Missing native import: ${path}`); return; }
    if (adapter.name === "claude" && transport.kind === "local" && loading === "always") {
      try {
        const physical = await realpath(path);
        if (physical !== path && installationType === "local" && !inside(targetRoot, physical)) {
          loading = "conditional"; uncertainties.add(`External instruction symlink approval is unknown: ${path}`);
        }
      } catch { /* Candidate-only files do not exist yet. */ }
    }
    const occurrence = loaded.length;
    loaded.push([path, content, loading]);
    attribute(path, content, occurrence, loading);
    if (adapter.name !== "claude") return;
    // Claude @path imports are ignored inside inline/fenced code. Ordinary Markdown links
    // and OpenPack provenance markers are not native imports.
    const importText = effectiveClaudeText(content, rulePaths.has(path)).replace(/^\s*(```|~~~)[^\n]*\n[\s\S]*?^\s*\1[^\n]*$/gmu, "").replace(/`[^`\n]*`/gu, "");
    for (const match of importText.matchAll(/(?:^|\s)@((?:\\.|[^\s<>])+)/gmu)) {
      const raw = match[1]!.replace(/\\ /gu, " ");
      if (/^["']/u.test(raw) || /^[\w-]+$/u.test(raw)) { uncertainties.add(`Ambiguous native import: ${raw} in ${path}`); continue; }
      if (raw.startsWith("~/") && !home) { uncertainties.add(`Unknown target home for native import: ${raw}`); continue; }
      const imported = raw.startsWith("~/") ? join(home!, raw.slice(2)) : resolve(dirname(path), raw);
      let importedLoading = loading;
      if (installationType === "local" && !inside(targetRoot, imported)) {
        importedLoading = "conditional";
        uncertainties.add(`External native import approval is unknown: ${imported}`);
      }
      await load(imported, [...chain, path], importedLoading);
    }
  };
  for (const op of operations ?? []) {
    if (["settings", "mcp"].includes(op.artifactType) && ["create", "update", "remove"].includes(op.action)) {
      uncertainties.add(`Candidate runtime settings may affect native instruction discovery: ${op.destPath}`);
      uncertainNativeSettings = true;
      nativeConfiguration.set(`candidate:${op.destPath}`, op.desiredHash ?? op.action);
    }
  }
  const home = installationType === "user" ? targetRoot : transport.homeRoot
    ?? (transport.kind === "local" ? process.env.AGENTWHEEL_TEST_HOME ?? process.env.HOME : undefined);
  const roots = new Set<string>();
  const instructionMapping = adapter.targets.instructions?.[installationType];
  if (instructionMapping?.enabled) roots.add(join(targetRoot, instructionMapping.dest));
  for (const op of operations ?? []) if (op.artifactType === "instructions") roots.add(op.destPath);
  const ancestors: string[] = [];
  if (installationType === "local") {
    let at = resolve(targetRoot);
    while (true) { ancestors.unshift(at); const parent = dirname(at); if (at === parent) break; at = parent; }
    if (!home) uncertainties.add("Target home is unknown; user instructions were not observed.");
  } else if (installationType !== "user") uncertainties.add("Nonstandard installation type: native discovery scope is unknown.");
  const ruleDirs = new Set<string>();
  if (adapter.programmatic) uncertainties.add("Programmatic adapter may load additional instructions.");
  if (transport.kind === "ssh" && adapter.name === "claude") uncertainties.add("Transport rule listings do not attest complete directory coverage.");
  if (adapter.name === "codex") {
    roots.clear();
    let fallbacks: string[] = [];
    let rootMarkers = [".git"];
    const codexHome = transport.kind === "local" && process.env.CODEX_HOME
      ? process.env.CODEX_HOME : home ? join(home, ".codex") : undefined;
    if (codexHome) {
      for (const name of ["AGENTS.override.md", "AGENTS.md"]) {
        const path = join(codexHome, name);
        if ((await textAt(path))?.length) { roots.add(path); break; }
      }
      const config = await textAt(join(codexHome, "config.toml"));
      if (config) {
        try {
          const parsed = parseToml(config);
          if (Array.isArray(parsed.project_doc_fallback_filenames)) fallbacks = parsed.project_doc_fallback_filenames.filter((name): name is string => typeof name === "string");
          if (typeof parsed.project_doc_max_bytes === "number" && Number.isInteger(parsed.project_doc_max_bytes) && parsed.project_doc_max_bytes > 0) codexReadLimit = parsed.project_doc_max_bytes;
          if (Array.isArray(parsed.project_root_markers)) rootMarkers = parsed.project_root_markers.filter((name): name is string => typeof name === "string");
        } catch { uncertainties.add("Codex project document configuration is unreadable."); }
      }
    }
    let projectRootIndex = ancestors.length - 1;
    for (let index = ancestors.length - 1; index >= 0; index--) {
      try {
        if ((await Promise.all(rootMarkers.map((marker) => transport.pathExists(join(ancestors[index]!, marker))))).some(Boolean)) {
          projectRootIndex = index; break;
        }
      } catch {
        uncertainNativeSettings = true;
        uncertainties.add(`Codex project boundary could not be observed: ${ancestors[index]}`);
      }
    }
    for (const dir of ancestors.slice(Math.max(0, projectRootIndex))) {
      const projectConfig = await textAt(join(dir, ".codex/config.toml"));
      if (projectConfig && /project_doc_|project_root_markers/u.test(projectConfig)) {
        uncertainNativeSettings = true;
        uncertainties.add(`Effective Codex project configuration requires trust/profile resolution: ${join(dir, ".codex/config.toml")}`);
      }
      for (const name of ["AGENTS.override.md", "AGENTS.md", ...fallbacks]) {
        const path = join(dir, name);
        if ((await textAt(path))?.length) { roots.add(path); break; }
      }
    }
    if (instructionMapping?.enabled && !["AGENTS.md", ".codex/AGENTS.md"].includes(instructionMapping.dest)) {
      roots.add(join(targetRoot, instructionMapping.dest));
      uncertainties.add("Nonstandard Codex instruction destination; native loading is unknown.");
    }
    exclusions.add("Codex command policy rules, skills and conditional descendant instructions.");
  } else if (adapter.name === "claude") {
    roots.clear();
    if (home) { roots.add(join(home, ".claude/CLAUDE.md")); ruleDirs.add(join(home, ".claude/rules")); }
    for (const dir of ancestors) {
      for (const name of ["CLAUDE.md", "CLAUDE.local.md", ".claude/CLAUDE.md"]) roots.add(join(dir, name));
      ruleDirs.add(join(dir, ".claude/rules"));
    }
    if (instructionMapping?.enabled && !["CLAUDE.md", ".claude/CLAUDE.md"].includes(instructionMapping.dest)) {
      const path = join(targetRoot, instructionMapping.dest); roots.add(path); unknownPaths.add(path);
      uncertainties.add("Nonstandard Claude instruction destination; native loading is unknown.");
    }
    for (const settingsPath of [home && join(home, ".claude/settings.json"), ...ancestors.flatMap((dir) => [join(dir, ".claude/settings.json"), join(dir, ".claude/settings.local.json")])].filter((path): path is string => Boolean(path))) {
      const content = await textAt(settingsPath);
      if (!content) continue;
      try {
        const settings = JSON.parse(content);
        if (settings.claudeMdExcludes !== undefined || settings.env?.CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD) {
          uncertainNativeSettings = true; uncertainties.add(`Claude memory selection settings are not resolved: ${settingsPath}`);
        }
      } catch { uncertainNativeSettings = true; uncertainties.add(`Unreadable Claude settings: ${settingsPath}`); }
    }
    const managedPath = "/etc/claude-code/CLAUDE.md";
    if (await textAt(managedPath) !== undefined) roots.add(managedPath);
  } else if (adapter.name === "copilot") {
    for (const dir of ancestors) { roots.add(join(dir, "AGENTS.md")); roots.add(join(dir, ".github/copilot-instructions.md")); }
    if (home) roots.add(join(home, ".copilot/copilot-instructions.md"));
    uncertainties.add("Copilot context-dependent instruction discovery is not fully observable.");
  } else if (adapter.name === "hermes") {
    if (home) roots.add(join(home, ".hermes/SOUL.md"));
    for (const dir of ancestors) for (const name of ["AGENTS.md", ".hermes.md", "HERMES.md", "CLAUDE.md"]) roots.add(join(dir, name));
    uncertainties.add("Hermes alternative-file precedence and context selection are not fully observable.");
  } else if (adapter.name === "openclaw") {
    if (instructionMapping?.enabled) for (const name of ["SOUL.md", "TOOLS.md", "IDENTITY.md", "USER.md", "HEARTBEAT.md"]) roots.add(join(dirname(join(targetRoot, instructionMapping.dest)), name));
    uncertainties.add("OpenClaw bootstrap selection, truncation and session-specific memory are not fully observable.");
  } else uncertainties.add("Custom adapter native discovery is unknown; configured instruction destinations only.");
  if (adapter.name === "claude") {
    const mapping = adapter.targets.rules?.[installationType];
    if (mapping?.enabled) ruleDirs.add(join(targetRoot, mapping.dest));
    const walkRules = async (dir: string, depth = 0): Promise<void> => {
      if (depth > 20) { uncertainties.add(`Rule traversal limit: ${dir}`); return; }
      try {
        if (!(await transport.pathExists(dir)) && ![...candidates.keys()].some((path) => path.startsWith(`${dir}/`))) return;
        const names = new Set(await transport.listDir(dir));
        for (const path of candidates.keys()) if (dirname(path) === dir) names.add(path.slice(dir.length + 1));
        for (const name of [...names].sort()) {
          const path = join(dir, name);
          if (!name.endsWith(".md")) {
            // Transport directory listings do not expose type; non-Markdown files are ignored.
            try { await transport.readFile(path); } catch { await walkRules(path, depth + 1); }
            continue;
          }
          const content = await textAt(path);
          if (content === undefined) continue;
          rulePaths.add(path);
          const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(content);
          try {
            const metadata = frontmatter ? parseYaml(frontmatter[1]!) : undefined;
            if (metadata?.paths !== undefined) { conditionalPaths.add(path); exclusions.add(`Conditional rule: ${path}`); }
          } catch { uncertainties.add(`Unparseable rule frontmatter: ${path}`); }
          if (transport.kind === "local") {
            try {
              if (installationType === "local" && !inside(targetRoot, await realpath(path)) && !(home && inside(join(home, ".claude/rules"), path))) {
                conditionalPaths.add(path); uncertainties.add(`External rule approval is unknown: ${path}`);
              }
            } catch { /* Candidate-only paths need not exist yet. */ }
          } else {
            unknownPaths.add(path); uncertainties.add(`Rule symlink approval cannot be observed: ${path}`);
          }
          roots.add(path);
        }
      } catch { uncertainties.add(`Unreadable rule directory: ${dir}`); }
    };
    for (const dir of [...ruleDirs].sort()) await walkRules(dir);
  }
  for (const path of roots) await load(path);
  const nativeCertain = ["codex", "claude"].includes(adapter.name) && !adapter.programmatic && !uncertainNativeSettings
    && !(instructionMapping?.enabled && !["AGENTS.md", ".codex/AGENTS.md", "CLAUDE.md", ".claude/CLAUDE.md"].includes(instructionMapping.dest));
  const effectiveCertainBytes = nativeCertain ? loaded.reduce((sum, [path, text, loading]) => sum +
    (loading !== "always" || uncertainCandidates.has(path) ? 0 : Buffer.byteLength(adapter.name === "claude" ? effectiveClaudeText(text, rulePaths.has(path)) : text, "utf8")), 0) : 0;
  const certainBytes = adapter.name === "codex" ? Math.min(effectiveCertainBytes, codexReadLimit) : effectiveCertainBytes;
  const totalBytes = loaded.reduce((sum, [, text, loading]) => sum + (loading === "always" ? Buffer.byteLength(text, "utf8") : 0), 0);
  if (adapter.name === "codex" && totalBytes > codexReadLimit) uncertainties.add(`Codex project document read limit may truncate observed physical inputs: ${codexReadLimit} bytes.`);
  const conditionalBytes = loaded.reduce((sum, [, text, loading]) => sum + (loading === "conditional" ? Buffer.byteLength(text, "utf8") : 0), 0);
  const unknownBytes = loaded.reduce((sum, [, text, loading]) => sum + (loading === "unknown" ? Buffer.byteLength(text, "utf8") : 0), 0);
  const mode = options.policy?.mode ?? "off";
  const maxBytes = options.policy?.maxBytes;
  const exceeded = mode !== "off" && maxBytes !== undefined && totalBytes > maxBytes;
  const coverage = uncertainties.size ? "uncertain" : "complete";
  return {
    runtime: adapter.name, installationType, targetRoot, observation: operations ? "candidate" : "installed",
    totalBytes, conditionalBytes, unknownBytes, certainBytes, contentHash: digest(JSON.stringify([adapter.name, installationType, targetRoot, loaded, [...nativeConfiguration].sort(([a], [b]) => a.localeCompare(b))])),
    coverage, uncertainties: [...uncertainties].sort(), exclusions: [...exclusions].sort(), sources,
    budget: { mode, maxBytes, exceeded, blocking: mode === "block" && maxBytes !== undefined && certainBytes > maxBytes },
  };
}

export function formatInstructionHealth(report: InstructionHealthReport): string {
  const budget = report.budget;
  const verdict = budget.blocking ? "BLOCK" : budget.exceeded || report.coverage === "uncertain" ? "WARN" : "PASS";
  const lines = [`Instructions: ${report.totalBytes} physical UTF-8 bytes; ${report.certainBytes} certain loaded bytes; ${report.conditionalBytes} conditional bytes; ${report.unknownBytes} unknown bytes; ${report.coverage}; ${verdict}; budget ${budget.mode}${budget.maxBytes === undefined ? "" : ` ${budget.maxBytes} bytes`}; hash ${report.contentHash}`];
  for (const source of report.sources) lines.push(`  ${source.bytes} bytes ${source.path} [${source.source}; ${source.loading}] occurrence ${source.occurrence}`);
  for (const item of report.uncertainties) lines.push(`  Uncertain: ${item}`);
  for (const item of report.exclusions) lines.push(`  Excluded: ${item}`);
  return lines.join("\n");
}

/** Refresh after callers narrow or transform operations; never retain an unscoped candidate. */
export async function refreshInstructionHealth(plan: InstallPlan, transport: TargetTransport): Promise<void> {
  if (!plan.instructionHealthContext) return;
  plan.instructionHealth = await measureInstructionHealth({ ...plan.instructionHealthContext,
    installationType: plan.installationType, targetRoot: plan.targetRoot, transport, operations: plan.operations });
  plan.hasBlockingChanges = plan.instructionHealth.budget.blocking
    || plan.operations.some((operation) => operation.action === "drift" || operation.action === "conflict");
}

function inside(root: string, path: string): boolean {
  return path === root || path.startsWith(`${root}/`);
}

/** Native Claude strips frontmatter and block HTML comments, preserving fenced examples. */
function effectiveClaudeText(content: string, rule: boolean): string {
  let text = rule ? content.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/u, "") : content;
  const fences: string[] = [];
  text = text.replace(/^\s*(```|~~~)[^\n]*\n[\s\S]*?^\s*\1[^\n]*$/gmu, (fence) => `\u0000${fences.push(fence) - 1}\u0000`);
  text = text.replace(/^[ \t]*<!--[\s\S]*?-->[ \t]*(?:\r?\n|$)/gmu, "");
  return text.replace(/\u0000(\d+)\u0000/gu, (_, index: string) => fences[Number(index)]!);
}
