import { instructionQualityReceiptPath } from "../src/instruction-health/quality.js";
import { createSourcePlan } from "../src/lifecycle/source-plan.js";
import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import { measureInstructionHealth } from "../src/instruction-health/index.js";
import { codexAdapter } from "../src/adapters/codex.js";
import { claudeAdapter } from "../src/adapters/claude.js";
import { localTransport } from "../src/transport/local.js";
import { createCombinedInstallPlan } from "../src/install/plan.js";
import { applyCombinedInstallPlan } from "../src/install/apply.js";
import { workspaceConfigSchema, mergeWorkspaceConfig } from "../src/model/workspace.js";
import { renderManagedInstructionBlock } from "../src/install/instructions-block.js";
import type { InstallOperation } from "../src/install/plan.js";

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "instruction-health-")); dirs.push(root);
  const home = join(root, "home"); const project = join(root, "project");
  await mkdir(join(home, ".codex/skills/.system"), { recursive: true }); await mkdir(project);
  return { root, home, project, transport: { ...localTransport, kind: "local" as const, homeRoot: home } };
}
function operation(destPath: string, sourcePath: string, action: "create" | "update" | "remove" = "update"): InstallOperation {
  return { action, artifactType: "instructions", artifactName: "main", logicalSelector: "instructions/main", kind: "file", sourcePath, destPath, relativeDestPath: "AGENTS.md", reason: "fixture", channel: "managed", mode: "managed-block" };
}

describe("instruction health", () => {
  it("counts UTF-8 bytes from combined user and ancestor context and honors override precedence", async () => {
    const f = await fixture();
    await writeFile(join(f.home, ".codex/AGENTS.md"), "user é");
    await writeFile(join(f.root, "AGENTS.md"), "ancestor");
    await mkdir(join(f.root, ".git"));
    await writeFile(join(f.project, "AGENTS.md"), "ignored");
    await writeFile(join(f.project, "AGENTS.override.md"), "project 🐈");
    const report = await measureInstructionHealth({ adapter: codexAdapter, installationType: "local", targetRoot: f.project, transport: f.transport });
    expect(report.coverage).toBe("complete");
    expect(report.totalBytes).toBe(Buffer.byteLength("user éancestorproject 🐈"));
    expect(report.sources.map((s) => s.path)).not.toContain(join(f.project, "AGENTS.md"));
    expect(report.sources.reduce((n, s) => n + s.bytes, 0)).toBe(report.totalBytes);
  });
  it("partitions nested provenance without counting fragments as extra file reads", async () => {
    const f = await fixture();
    const fragment = "<!-- BEGIN openpack:include fragments/rule.md sha256:aaaaaaaaaaaaaaaa -->\n嵐\n<!-- END openpack:include fragments/rule.md -->\n";
    const text = "unmanaged prefix\n" + renderManagedInstructionBlock("instructions/main", fragment).block + "unmanaged suffix\n";
    await writeFile(join(f.project, "AGENTS.md"), text);
    const report = await measureInstructionHealth({ adapter: codexAdapter, installationType: "local", targetRoot: f.project, transport: f.transport });
    expect(report.totalBytes).toBe(Buffer.byteLength(text));
    expect(report.sources.reduce((n, s) => n + s.bytes, 0)).toBe(report.totalBytes);
    expect(report.sources.map((s) => s.source)).toContain("fragments/rule.md");
    expect(report.sources.find((s) => s.source === "unmanaged")?.bytes).toBeGreaterThan(0);
  });
  it("simulates candidate updates and removals, preserving unmanaged bytes and stable hashes", async () => {
    const f = await fixture(); const dest = join(f.project, "AGENTS.md"); const source = join(f.root, "input.md");
    const prefix = "human text\n\n";
    await writeFile(dest, prefix + renderManagedInstructionBlock("instructions/main", "old").block);
    await writeFile(source, "new é");
    const options = { adapter: codexAdapter, installationType: "local", targetRoot: f.project, transport: f.transport };
    const candidate = await measureInstructionHealth({ ...options, operations: [operation(dest, source)] });
    expect(candidate.totalBytes).toBe(Buffer.byteLength(prefix + renderManagedInstructionBlock("instructions/main", "new é").block));
    expect((await measureInstructionHealth({ ...options, operations: [operation(dest, source)] })).contentHash).toBe(candidate.contentHash);
    expect((await readFile(dest, "utf8"))).toContain("old");
    const removed = await measureInstructionHealth({ ...options, operations: [operation(dest, source, "remove")] });
    expect(removed.totalBytes).toBe(Buffer.byteLength(prefix));
    expect(removed.contentHash).not.toBe(candidate.contentHash);
  });
  it("expands Claude imports per occurrence and reports missing imports and cycles", async () => {
    const f = await fixture();
    await writeFile(join(f.project, "CLAUDE.md"), "@./shared.md\n@./shared.md\n@./missing.md\n");
    await writeFile(join(f.project, "shared.md"), "hello\n@./CLAUDE.md\n");
    const report = await measureInstructionHealth({ adapter: claudeAdapter, installationType: "local", targetRoot: f.project, transport: f.transport, policy: { mode: "block", maxBytes: 1 } });
    expect(report.sources.filter((s) => s.path.endsWith("shared.md"))).toHaveLength(2);
    expect(report.sources.filter((s) => s.path.endsWith("shared.md") && s.loading === "unknown")).toHaveLength(1);
    expect(report.coverage).toBe("uncertain");
    expect(report.uncertainties.join(" ")).toContain("cycle");
    expect(report.uncertainties.join(" ")).toContain("Missing native import");
  });
  it("counts unconditional Claude rules, excludes path-scoped rules and code imports", async () => {
    const f = await fixture(); await mkdir(join(f.project, ".claude/rules/nested"), { recursive: true });
    await writeFile(join(f.project, "CLAUDE.md"), "`@./missing.md`\n```text\n@./missing.md\n```\n");
    await writeFile(join(f.project, ".claude/rules/nested/global.md"), "always");
    await writeFile(join(f.project, ".claude/rules/scoped.md"), "---\npaths: [src/**]\n---\nconditional");
    const report = await measureInstructionHealth({ adapter: claudeAdapter, installationType: "local", targetRoot: f.project, transport: f.transport });
    expect(report.sources.some((s) => s.path.endsWith("global.md"))).toBe(true);
    expect(report.sources.find((s) => s.path.endsWith("scoped.md"))?.loading).toBe("conditional");
    expect(report.conditionalBytes).toBeGreaterThan(0);
    expect(report.exclusions.join(" ")).toContain("Conditional rule");
    expect(report.coverage).toBe("complete");
  });
  it("never reads remote destinations using local filesystem and makes missing home explicit", async () => {
    const files = new Map([["/remote/project/AGENTS.md", "remote"]]);
    const transport = { ...localTransport, kind: "ssh" as const, description: "fixture", pathExists: async (p: string) => files.has(p), readFile: async (p: string) => { if (!files.has(p)) throw new Error("missing"); return files.get(p)!; } };
    const report = await measureInstructionHealth({ adapter: codexAdapter, installationType: "local", targetRoot: "/remote/project", transport, policy: { mode: "block", maxBytes: 100 } });
    expect(report.totalBytes).toBe(6); expect(report.coverage).toBe("uncertain"); expect(report.budget.blocking).toBe(false);
    const custom = await measureInstructionHealth({ adapter: { name: "custom", targets: { instructions: { custom: { enabled: true, dest: "AGENTS.md" } } } }, installationType: "custom", targetRoot: "/remote/project", transport });
    expect(custom.totalBytes).toBe(6); expect(custom.coverage).toBe("uncertain");
  });
  it("reads workspace evidence locally for a remote runtime, including candidate refreshes", async () => {
    const f = await fixture(); const targetRoot = "/remote/project", fingerprint = "a".repeat(64);
    const requested: string[] = [];
    const transport = { ...localTransport, kind: "ssh" as const, homeRoot: undefined, description: "fixture",
      pathExists: async (path: string) => { requested.push(path); return path === targetRoot + "/AGENTS.md"; },
      readFile: async (path: string) => { requested.push(path); if (path !== targetRoot + "/AGENTS.md") throw new Error("missing"); return "Remote baseline."; },
    };
    const options = { adapter: codexAdapter, installationType: "local", targetRoot, transport,
      workspaceRoot: f.project, targetFingerprint: fingerprint, quality: { storage: "workspace" as const, maxAgeDays: 30 } };
    const initial = await measureInstructionHealth(options); expect(initial.quality?.status).toBe("missing");
    const receipt = { schemaVersion: 1, adapter: "codex", installationType: "local", targetFingerprint: fingerprint,
      contentHash: initial.contentHash, reviewer: "Example", assessedAt: new Date().toISOString(), verdict: "pass", compactness: "pass", systemAccuracy: "pass" };
    const path = instructionQualityReceiptPath(join(f.project, ".agentwheel"), { ...receipt, complete: false });
    await mkdir(join(f.project, ".agentwheel/instruction-quality"), { recursive: true }); await writeFile(path, JSON.stringify(receipt));
    expect((await measureInstructionHealth(options)).quality).toMatchObject({ status: "incomplete", receipt });
    const plan = await createCombinedInstallPlan([], codexAdapter, targetRoot, undefined, transport, { installationType: "local",
      targetFingerprint: fingerprint, instructionQuality: options.quality, instructionWorkspaceRoot: f.project });
    expect(plan.instructionHealth?.quality).toMatchObject({ status: "incomplete", receipt });
    const { refreshInstructionHealth } = await import("../src/instruction-health/index.js");
    await refreshInstructionHealth(plan, transport);
    expect(plan.instructionHealth?.quality).toMatchObject({ status: "incomplete", receipt });
    expect(requested.some((path) => path.includes("instruction-quality"))).toBe(false);
    expect((await measureInstructionHealth({ ...options, targetFingerprint: "b".repeat(64) })).quality?.status).toBe("missing");
  });

  it.each(["off", "warn", "block"] as const)("evaluates %s policy without making old workspaces blocking", async (mode) => {
    const f = await fixture(); await writeFile(join(f.project, "AGENTS.md"), "long instructions");
    const report = await measureInstructionHealth({ adapter: codexAdapter, installationType: "local", targetRoot: f.project, transport: f.transport, policy: { mode, maxBytes: 1 } });
    expect(report.budget.blocking).toBe(mode === "block");
    expect(report.budget.exceeded).toBe(mode !== "off");
    const legacy = workspaceConfigSchema.parse({ schemaVersion: 1 }); expect(legacy.schemaVersion).toBe(1);
    expect(workspaceConfigSchema.safeParse({ schemaVersion: 4, instructionHealth: { runtimes: { codex: { mode: "block" } } } }).success).toBe(false);
  });
  it("merges runtime policy with project overrides", () => {
    const global = workspaceConfigSchema.parse({ schemaVersion: 4, instructionHealth: { runtimes: { codex: { mode: "block", maxBytes: 100 }, claude: { mode: "warn", maxBytes: 200 } } } });
    const project = workspaceConfigSchema.parse({ schemaVersion: 4, instructionHealth: { runtimes: { codex: { mode: "off" } } } });
    const merged = mergeWorkspaceConfig(global, project);
    expect(merged.schemaVersion === 4 && merged.instructionHealth?.runtimes.codex.mode).toBe("off");
    expect(merged.schemaVersion === 4 && merged.instructionHealth?.runtimes.claude.maxBytes).toBe(200);
  });
  it("blocks apply before target metadata writes and revalidates unmanaged input", async () => {
    const f = await fixture(); const dest = join(f.project, "AGENTS.md");
    await writeFile(dest, "within");
    const plan = await createCombinedInstallPlan([], codexAdapter, f.project, undefined, f.transport, { installationType: "local", instructionBudget: { mode: "block", maxBytes: 10 } });
    expect(plan.hasBlockingChanges).toBe(false);
    await writeFile(dest, "now beyond the configured budget");
    await expect(applyCombinedInstallPlan(plan, { transport: f.transport })).rejects.toThrow("Instruction budget exceeded");
    expect(await readdir(f.project)).toEqual(["AGENTS.md"]);
    await writeFile(dest, "changed");
    await expect(applyCombinedInstallPlan(plan, { transport: f.transport })).rejects.toThrow("Instruction inputs changed");
    expect(await readdir(f.project)).toEqual(["AGENTS.md"]);
  });
  it("does not count Codex instructions above the repository, and honors user overrides", async () => {
    const f = await fixture();
    await writeFile(join(f.root, "AGENTS.md"), "outside".repeat(100));
    await mkdir(join(f.project, ".git"));
    await writeFile(join(f.project, "AGENTS.md"), "project");
    await writeFile(join(f.home, ".codex/AGENTS.md"), "ignored".repeat(100));
    await writeFile(join(f.home, ".codex/AGENTS.override.md"), "user");
    const report = await measureInstructionHealth({ adapter: codexAdapter, installationType: "local", targetRoot: f.project, transport: f.transport, policy: { mode: "block", maxBytes: 20 } });
    expect(report.totalBytes).toBe(11); expect(report.budget.blocking).toBe(false);
  });
  it("separates physical Claude bytes from stripped comments and YAML", async () => {
    const f = await fixture(); await mkdir(join(f.project, ".claude/rules"), { recursive: true });
    await writeFile(join(f.project, "CLAUDE.md"), "<!-- " + "notes".repeat(100) + " -->\nreal\n");
    await writeFile(join(f.project, ".claude/rules/always.md"), "---\nmetadata: " + "notes".repeat(100) + "\n---\nrule\n");
    const report = await measureInstructionHealth({ adapter: claudeAdapter, installationType: "local", targetRoot: f.project, transport: f.transport, policy: { mode: "block", maxBytes: 20 } });
    expect(report.totalBytes).toBeGreaterThan(1000); expect(report.certainBytes).toBe(10); expect(report.budget.blocking).toBe(false);
  });
  it("keeps external imports conditional and resolves native escaped spaces", async () => {
    const f = await fixture();
    await writeFile(join(f.project, "CLAUDE.md"), "@./with\\ space.md\n@../outside.md\n");
    await writeFile(join(f.project, "with space.md"), "inside");
    await writeFile(join(f.root, "outside.md"), "external".repeat(100));
    const report = await measureInstructionHealth({ adapter: claudeAdapter, installationType: "local", targetRoot: f.project, transport: f.transport, policy: { mode: "block", maxBytes: 100 } });
    expect(report.sources.find((source) => source.path.endsWith("with space.md"))?.loading).toBe("always");
    expect(report.sources.find((source) => source.path.endsWith("outside.md"))?.loading).toBe("conditional");
    expect(report.conditionalBytes).toBe(800); expect(report.budget.blocking).toBe(false);
  });
  it("does not count bridged AGENTS as an additional independent Claude root", async () => {
    const f = await fixture(); const source = join(f.root, "input.md");
    await writeFile(join(f.project, "CLAUDE.md"), "@./AGENTS.md\n");
    await writeFile(source, "managed");
    const report = await measureInstructionHealth({ adapter: claudeAdapter, installationType: "local", targetRoot: f.project, transport: f.transport, operations: [operation(join(f.project, "AGENTS.md"), source, "create")] });
    expect(report.sources.filter((source) => source.path.endsWith("AGENTS.md") && source.source === "instructions/main")).toHaveLength(1);
  });
  it("does not block uncertain effective Codex configuration and hashes settings", async () => {
    const f = await fixture(); await mkdir(join(f.project, ".codex"));
    await writeFile(join(f.project, "AGENTS.md"), "instructions");
    await writeFile(join(f.project, ".codex/config.toml"), 'project_doc_fallback_filenames = ["TEAM.md"]');
    const options = { adapter: codexAdapter, installationType: "local", targetRoot: f.project, transport: f.transport, policy: { mode: "block" as const, maxBytes: 1 } };
    const before = await measureInstructionHealth(options); expect(before.budget.blocking).toBe(false); expect(before.coverage).toBe("uncertain");
    await writeFile(join(f.project, ".codex/config.toml"), 'project_doc_fallback_filenames = ["OTHER.md"]');
    expect((await measureInstructionHealth(options)).contentHash).not.toBe(before.contentHash);
  });
  it("makes external symlinked Claude rules conditional", async () => {
    const f = await fixture(); await mkdir(join(f.project, ".claude/rules"), { recursive: true });
    await writeFile(join(f.root, "external.md"), "external".repeat(100));
    await symlink(join(f.root, "external.md"), join(f.project, ".claude/rules/external.md"));
    const report = await measureInstructionHealth({ adapter: claudeAdapter, installationType: "local", targetRoot: f.project, transport: f.transport, policy: { mode: "block", maxBytes: 1 } });
    expect(report.conditionalBytes).toBe(800); expect(report.budget.blocking).toBe(false);
  });

  it("reports failed Codex boundary probes without throwing or blocking", async () => {
    const f = await fixture(); await writeFile(join(f.project, "AGENTS.md"), "instructions");
    const transport = { ...f.transport, pathExists: async (path: string) => {
      if (path.endsWith("/.git")) throw new Error("probe denied");
      return f.transport.pathExists(path);
    } };
    for (const mode of ["off", "block"] as const) {
      const report = await measureInstructionHealth({ adapter: codexAdapter, installationType: "local", targetRoot: f.project, transport, policy: { mode, maxBytes: 1 } });
      expect(report.coverage).toBe("uncertain"); expect(report.budget.blocking).toBe(false);
      expect(report.uncertainties.join(" ")).toContain("boundary could not be observed");
    }
  });
  it("stops Claude native imports after four hops before reading oversized deeper files", async () => {
    const f = await fixture(); await writeFile(join(f.project, "CLAUDE.md"), "@./n0.md\n");
    for (let index = 0; index < 5; index++) await writeFile(join(f.project, `n${index}.md`), index === 4 ? "beyond depth".repeat(100) : `@./n${index + 1}.md\n`);
    const report = await measureInstructionHealth({ adapter: claudeAdapter, installationType: "local", targetRoot: f.project, transport: f.transport, policy: { mode: "block", maxBytes: 100 } });
    expect(report.sources.some((source) => source.path.endsWith("n3.md"))).toBe(true);
    expect(report.sources.some((source) => source.path.endsWith("n4.md"))).toBe(false);
    expect(report.uncertainties.join(" ")).toContain("4 hops"); expect(report.budget.blocking).toBe(false);
  });

  it("diagnoses composed duplicates and both user and project skill references without extra fragment reads", async () => {
    const f = await fixture();
    const paragraph = "Use the documented review procedure before publishing any source changes.";
    const fragment = (name: string) => `<!-- BEGIN openpack:include fragments/${name} sha256:${"a".repeat(64)} -->\n${paragraph}\n<!-- END openpack:include fragments/${name} -->\n`;
    await writeFile(join(f.project, "AGENTS.md"), fragment("first") + fragment("second") + "\n[missing](./missing.md)\nUse skill `project-skill` and skill `user-skill` and skill `absent-skill`.\n");
    for (const [root, name] of [[f.project, "project-skill"], [f.home, "user-skill"]]) {
      await mkdir(join(root!, ".agents/skills", name!), { recursive: true });
      await writeFile(join(root!, ".agents/skills", name!, "SKILL.md"), "# Available");
    }
    const captured: string[] = [];
    const report = await measureInstructionHealth({ adapter: codexAdapter, installationType: "local", targetRoot: f.project, transport: f.transport, onText: (input) => captured.push(input.id) });
    expect(report.diagnostics.findings.filter((finding) => finding.code === "duplicate-text")).toHaveLength(1);
    expect(report.diagnostics.findings.filter((finding) => finding.code === "missing-reference")).toHaveLength(0);
    expect(report.diagnostics.unchecked).toContain("Relative references without an authoritative base are unchecked.");
    expect(report.diagnostics.findings.filter((finding) => finding.code === "missing-skill").map((finding) => finding.detail)).toEqual([expect.stringContaining("absent-skill")]);
    expect(captured.some((id) => id.endsWith("fragments/first"))).toBe(true);
    expect(report.sources.every((source) => source.path === join(f.project, "AGENTS.md"))).toBe(true);
  });
  it("checks Codex project read limits independently of large user instructions", async () => {
    const f = await fixture();
    await writeFile(join(f.home, ".codex/AGENTS.md"), "user".repeat(10000));
    await writeFile(join(f.project, "AGENTS.md"), "project");
    const report = await measureInstructionHealth({ adapter: codexAdapter, installationType: "local", targetRoot: f.project, transport: f.transport });
    expect(report.coverage).toBe("complete");
    expect(report.runtimeReadLimit?.measuredBytes).toBe(7);
    expect(report.diagnostics.findings.some((finding) => finding.code === "runtime-read-limit")).toBe(false);
  });

  it("includes ancestor skills and reports incomplete distributed scopes conservatively", async () => {
    const f = await fixture(); await mkdir(join(f.root, ".git"));
    await mkdir(join(f.root, ".agents/skills/ancestor-skill"), { recursive: true });
    await writeFile(join(f.root, ".agents/skills/ancestor-skill/SKILL.md"), "# Ancestor");
    await writeFile(join(f.project, "AGENTS.md"), "Use skill `ancestor-skill` and skill `missing-skill`.\n");
    const options = { adapter: codexAdapter, installationType: "local", targetRoot: f.project, transport: f.transport };
    const complete = await measureInstructionHealth(options);
    expect(complete.diagnostics.findings.filter((finding) => finding.code === "missing-skill").map((finding) => finding.detail)).toEqual([expect.stringContaining("missing-skill")]);
    await rm(join(f.home, ".codex/skills/.system"), { recursive: true });
    const incomplete = await measureInstructionHealth(options);
    expect(incomplete.diagnostics.findings.some((finding) => finding.code === "missing-skill")).toBe(false);
    expect(incomplete.diagnostics.unchecked.join(" ")).toContain("Skill availability is incomplete");
  });

  it("marks user-only project scope incomplete while retaining a certain global lower bound", async () => {
    const f = await fixture(); await writeFile(join(f.home, ".codex/AGENTS.md"), "global baseline");
    const report = await measureInstructionHealth({ adapter: codexAdapter, installationType: "user", targetRoot: f.home, transport: f.transport, targetFingerprint: "a".repeat(64), policy: { mode: "block", maxBytes: 1 } });
    expect(report.coverage).toBe("uncertain"); expect(report.uncertainties.join(" ")).toContain("Project working-directory scope");
    expect(report.targetFingerprint).toBe("a".repeat(64));
    expect(report.certainBytes).toBe(Buffer.byteLength("global baseline")); expect(report.budget.blocking).toBe(true);
  });
  it("does not block based on unproven repeated native import multiplicity", async () => {
    const f = await fixture(); await writeFile(join(f.project, "CLAUDE.md"), "@./shared.md\n@./shared.md\n");
    await writeFile(join(f.project, "shared.md"), "shared policy ".repeat(10));
    const report = await measureInstructionHealth({ adapter: claudeAdapter, installationType: "local", targetRoot: f.project, transport: f.transport, policy: { mode: "block", maxBytes: 200 } });
    expect(report.unknownBytes).toBe(140); expect(report.certainBytes).toBeLessThan(200); expect(report.budget.blocking).toBe(false);
    expect(report.uncertainties.join(" ")).toContain("multiplicity is not verified");
  });

  it("does not load Claude memory from the filesystem root above the selected context", async () => {
    const f = await fixture();
    const rootFile = join(parse(f.project).root, "CLAUDE.md");
    const contents = new Map([[rootFile, "x".repeat(4096)], [join(f.project, "CLAUDE.md"), "safe"]]);
    const reads: string[] = [];
    const transport = { ...f.transport,
      pathExists: async (path: string) => contents.has(path),
      readFile: async (path: string) => { reads.push(path); return contents.get(path)!; },
      listDir: async () => [],
    };
    const report = await measureInstructionHealth({ adapter: claudeAdapter, installationType: "local",
      targetRoot: f.project, transport, policy: { mode: "block", maxBytes: 8 } });
    expect(report.totalBytes).toBe(4);
    expect(report.budget.blocking).toBe(false);
    expect(reads).not.toContain(rootFile);
  });

  it("forwards configured quality policy through the single-source lifecycle entry point", async () => {
    const f = await fixture(); const source = join(f.root, "source"); await mkdir(source);
    await writeFile(join(source, "instructions.md"), "Source instructions.");
    await writeFile(join(source, "openpack.json"), JSON.stringify({ schemaVersion: 2, name: "example-instructions", version: "1.0.0", provides: [{ type: "instructions", path: "instructions.md" }] }));
    await mkdir(join(f.project, ".agentwheel"));
    await writeFile(join(f.project, ".agentwheel/config.json"), JSON.stringify({ schemaVersion: 4, instructionHealth: { quality: { maxAgeDays: 30 } } }));
    const result = await createSourcePlan({ source, targetRoot: f.project, workspaceRoot: f.project, adapter: codexAdapter, transport: f.transport, installationType: "local" });
    try { expect(result.plan.instructionHealth?.quality).toMatchObject({ status: "incomplete" }); }
    finally { await rm(result.bundle.root, { recursive: true, force: true }); }
  });

  it("supports distinct opt-in warning and blocking limits without changing legacy maxBytes", async () => {
    const f = await fixture(); const target = join(f.project, "AGENTS.md");
    const policy = { mode: "block" as const, warningBytes: 18432, blockingBytes: 24576 };
    for (const [bytes, exceeded, blocking] of [[18432, false, false], [18433, true, false], [24576, true, false], [24577, true, true]] as const) {
      await writeFile(target, "x".repeat(bytes));
      const report = await measureInstructionHealth({ adapter: codexAdapter, installationType: "local", targetRoot: f.project, transport: f.transport, policy });
      expect(report.budget).toMatchObject({ warningBytes: 18432, blockingBytes: 24576, exceeded, blocking });
    }
    const legacy = await measureInstructionHealth({ adapter: codexAdapter, installationType: "local", targetRoot: f.project, transport: f.transport, policy: { mode: "block", maxBytes: 24576 } });
    expect(legacy.budget).toMatchObject({ maxBytes: 24576, warningBytes: 24576, blockingBytes: 24576, blocking: true });
    for (const mode of ["warn", "off"] as const) {
      const report = await measureInstructionHealth({ adapter: codexAdapter, installationType: "local", targetRoot: f.project, transport: f.transport, policy: { ...policy, mode } });
      expect(report.budget).toMatchObject({ exceeded: mode === "warn", blocking: false });
    }
    const plan = await createCombinedInstallPlan([], codexAdapter, f.project, undefined, f.transport, { installationType: "local", instructionBudget: policy });
    await expect(applyCombinedInstallPlan(plan, { transport: f.transport })).rejects.toThrow("24577 > 24576");
    expect(await readdir(f.project)).toEqual(["AGENTS.md"]);
    await writeFile(target, "x".repeat(20000));
    for (const mixed of [{ mode: "block" as const, maxBytes: 24576, warningBytes: 18432 }, { mode: "block" as const, maxBytes: 18432, blockingBytes: 24576 }]) {
      const report = await measureInstructionHealth({ adapter: codexAdapter, installationType: "local", targetRoot: f.project, transport: f.transport, policy: mixed });
      expect(report.budget).toMatchObject({ warningBytes: 18432, blockingBytes: 24576, exceeded: true, blocking: false });
    }
    const parse = (budget: unknown) => workspaceConfigSchema.safeParse({ schemaVersion: 4, instructionHealth: { runtimes: { codex: budget } } }).success;
    expect(parse(policy)).toBe(true); expect(parse({ mode: "off" })).toBe(true);
    expect(parse({ mode: "block", warningBytes: 18432 })).toBe(false);
    expect(parse({ mode: "warn", blockingBytes: 24576 })).toBe(false);
    expect(parse({ mode: "block", warningBytes: 24577, blockingBytes: 24576 })).toBe(false);
    expect(parse({ mode: "warn", warningBytes: 18432 })).toBe(true);
  });

});
