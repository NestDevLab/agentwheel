import { execFile } from "./helpers/child-process.js";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { stateKeyFor } from "../src/install/paths.js";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { beforeAll } from "./helpers/process-scope.js";
import { ensureCliBuild } from "./helpers/ensure-cli-build.js";

const exec = promisify(execFile);
const cli = join(process.cwd(), "dist/index.js");
const temporary: string[] = [];
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
beforeAll(async () => { await ensureCliBuild(cli); }, 90_000);
afterEach(async () => { await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "instruction-actions-cli-")); temporary.push(root);
  const project = join(root, "project"), home = join(root, "home"), source = join(root, "source");
  for (const dir of [project, home, source]) await mkdir(dir, { mode: 0o700 });
  await mkdir(join(project, ".agentwheel"), { mode: 0o700 });
  await writeFile(join(project, "AGENTS.md"), "Runtime policy.\n");
  const config = { schemaVersion: 4, packages: [] } as Record<string, unknown>;
  const save = () => writeFile(join(project, ".agentwheel/config.json"), JSON.stringify(config));
  await save();
  const env: NodeJS.ProcessEnv & { AGENTWHEEL_MUTATION_STATE_ROOT: string } = { ...process.env, HOME: home, AGENTWHEEL_TEST_HOME: home, CODEX_HOME: "", AGENTWHEEL_MUTATION_STATE_ROOT: join(root, "mutations") };
  const run = async (args: string[]) => exec(process.execPath, [cli, "--no-update-check", "doctor", "--adapter", "codex", "--installation-type", "local", "--target-root", project, "--json", ...args], {
    env, maxBuffer: 8 * 1024 * 1024,
  });
  return { root, project, home, source, config, save, run, env };
}
async function remediationFixture(authorship = "machine") {
  const f = await fixture(); const content = `---\r\nauthoredBy: ${authorship}\r\n---\r\nSource policy.\r\n`;
  await writeFile(join(f.source, "instructions.md"), content);
  await exec("git", ["init", "-q", f.source]); await exec("git", ["-C", f.source, "add", "instructions.md"]);
  const marker = join(f.root, "invocations.txt");
  await writeFile(join(f.source, "executor.mjs"), `import fs from 'node:fs';let text='';for await(const chunk of process.stdin)text+=chunk;const r=JSON.parse(text),p=r.proposal;fs.appendFileSync(${JSON.stringify(marker)},'called\\n');process.stdout.write(JSON.stringify({schemaVersion:1,operationId:r.operationId,repository:p.repository,sourceId:p.sourceId,path:p.path,beforeHash:p.beforeHash,afterHash:p.afterHash,transformation:p.transformation,revision:'a'.repeat(40),pullRequestUrl:'https://example.com/example/policy/pull/1'}));`);
  const policy = { mode: "automatic", sources: [{ id: "policy", repository: "example/policy", root: f.source, path: "instructions.md", authoredBy: "machine", expectedHash: hash(content), transformation: "normalize-crlf" }], executor: { command: [process.execPath, "executor.mjs"] } };
  f.config.instructionHealth = { remediation: policy }; await f.save();
  return { ...f, content, marker, policy };
}

describe("instruction health doctor actions", () => {
  it("previews a quality import without writes and stores private evidence only with --apply", async () => {
    const f = await fixture(); const initial = JSON.parse((await f.run([])).stdout);
    expect(initial.instructionHealth.quality).toBeUndefined();
    const receipt = { ...initial.receiptTemplate, reviewer: "Example reviewer" };
    const input = join(f.root, "receipt.json"); await writeFile(input, JSON.stringify(receipt));
    const before = await readdir(join(f.project, ".agentwheel"));
    expect(JSON.parse((await f.run(["--quality-receipt", input])).stdout).importedQuality.status).toBe("current");
    expect(await readdir(join(f.project, ".agentwheel"))).toEqual(before);
    const applied = JSON.parse((await f.run(["--quality-receipt", input, "--apply"])).stdout);
    expect(applied.importedQuality.status).toBe("current");
    const state = join(f.project, ".agentwheel/instruction-quality"); const files = await readdir(state);
    expect(files).toHaveLength(1); expect((await stat(join(state, files[0]!))).mode & 0o777).toBe(0o600);
    expect(JSON.parse((await f.run([])).stdout).instructionHealth.quality.status).toBe("current");
    await writeFile(join(f.project, "AGENTS.md"), "Changed runtime policy.\n");
    expect(JSON.parse((await f.run([])).stdout).instructionHealth.quality.status).toBe("changed");
    await expect(f.run(["--quality-receipt", input, "--apply"])).rejects.toMatchObject({ code: 1 });
  });
  it("rejects wrong-target and future receipts before a private state write", async () => {
    const f = await fixture(); const receipt = JSON.parse((await f.run([])).stdout).receiptTemplate;
    const input = join(f.root, "receipt.json");
    for (const change of [{ targetFingerprint: "a".repeat(64) }, { assessedAt: "2999-01-01T00:00:00Z" }]) {
      await writeFile(input, JSON.stringify({ ...receipt, ...change }));
      await expect(f.run(["--quality-receipt", input, "--apply"])).rejects.toMatchObject({ code: 1 });
      expect(await readdir(join(f.project, ".agentwheel"))).toEqual(["config.json"]);
    }
  });
  it("previews source proposals immutably and atomically invokes a source PR executor once", async () => {
    const f = await remediationFixture();
    const preview = JSON.parse((await f.run(["--remediate"])).stdout);
    expect(preview.remediations[0].proposal.disposition).toBe("automatic");
    expect(await readdir(join(f.project, ".agentwheel"))).toEqual(["config.json"]);
    await expect(readFile(f.marker)).rejects.toThrow();
    const results = await Promise.all([f.run(["--remediate", "--apply"]), f.run(["--remediate", "--apply"])]);
    expect(results.map((result) => JSON.parse(result.stdout).remediations[0].status)).toContain("pr-created");
    expect((await readFile(f.marker, "utf8")).match(/called/gu)).toHaveLength(1);
    expect(JSON.parse((await f.run(["--remediate", "--apply"])).stdout).remediations[0].status).toBe("pr-created");
    expect((await readFile(f.marker, "utf8")).match(/called/gu)).toHaveLength(1);
    expect(await readFile(join(f.source, "instructions.md"), "utf8")).toBe(f.content);
    expect(await readFile(join(f.project, "AGENTS.md"), "utf8")).toBe("Runtime policy.\n");
  });
  it("reports a reserved pending operation as unknown and never replays its executor", async () => {
    const f = await remediationFixture(); const executor = join(f.source, "executor.mjs");
    const script = await readFile(executor, "utf8");
    await writeFile(executor, script.replace("process.stdout.write", "await new Promise(r=>setTimeout(r,500));process.stdout.write"));
    const running = f.run(["--remediate", "--apply"]);
    const state = join(f.project, ".agentwheel/instruction-remediation");
    let pendingPath: string | undefined;
    for (let attempt = 0; attempt < 150 && !pendingPath; attempt++) {
      try { const file = (await readdir(state)).find((name) => name.endsWith(".json")); if (file) pendingPath = join(state, file); }
      catch { /* Wait for the complete atomic intent to become visible. */ }
      if (!pendingPath) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(pendingPath).toBeDefined();
    const lock = pendingPath! + ".lock"; await mkdir(lock, { mode: 0o700 });
    expect(JSON.parse((await running).stdout).remediations[0].status).toBe("delivery-unknown");
    expect(JSON.parse((await f.run(["--remediate"])).stdout).remediations[0].status).toBe("delivery-unknown");
    expect(JSON.parse((await f.run(["--remediate", "--apply"])).stdout).remediations[0].status).toBe("delivery-unknown");
    expect((await readFile(f.marker, "utf8")).match(/called/gu)).toHaveLength(1);
    expect((await stat(lock)).isDirectory()).toBe(true);
  });

  it("keeps a human source declaration proposal-only despite workspace machine attribution", async () => {
    const f = await remediationFixture("human");
    const report = JSON.parse((await f.run(["--remediate", "--apply"])).stdout);
    expect(report.remediations[0].proposal.disposition).toBe("proposal");
    await expect(readFile(f.marker)).rejects.toThrow();
    expect(await readdir(join(f.project, ".agentwheel"))).toEqual(["config.json"]);
  });
  it("rejects an installed instruction copy even through a mapped source symlink", async () => {
    const f = await remediationFixture();
    await exec("git", ["init", "-q", f.project]);
    await writeFile(join(f.project, "AGENTS.md"), f.content);
    await symlink("AGENTS.md", join(f.project, "alias.md"));
    await exec("git", ["-C", f.project, "add", "AGENTS.md", "alias.md"]);
    f.policy.sources[0]!.root = f.project; f.policy.sources[0]!.path = "alias.md"; await f.save();
    const report = JSON.parse((await f.run(["--remediate", "--apply"])).stdout);
    expect(report.remediations[0]).toMatchObject({ status: "pending", reason: expect.stringContaining("Installed") });
    await expect(readFile(f.marker)).rejects.toThrow();
  });
  it("refuses external target state before audit begins under commit-after-verify", async () => {
    const f = await fixture(); const external = join(f.root, "external"); await mkdir(external, { mode: 0o700 });
    await writeFile(join(external, "AGENTS.md"), "External baseline.");
    f.config.agents = { runtime: { adapter: "codex", installationType: "local", root: external } };
    f.config.mutationPolicy = { reason: "optional", journal: "required", revisioning: { mode: "commit-after-verify", reasonInCommit: "full", provider: { kind: "git", protocolVersion: 1 } } };
    await f.save(); await exec("git", ["init", "-q", f.project]); await exec("git", ["-C", f.project, "add", "."]);
    await exec("git", ["-C", f.project, "-c", "user.name=Example", "-c", "user.email=example@example.com", "commit", "-qm", "Initial fixture"]);
    const run = (args: string[]) => exec(process.execPath, [cli, "--no-update-check", "doctor", "--local", "--agent", "runtime", "--json", ...args], { cwd: f.project, env: f.env });
    const receipt = JSON.parse((await run([])).stdout).receiptTemplate; const input = join(f.root, "receipt.json"); await writeFile(input, JSON.stringify(receipt));
    await expect(run(["--quality-receipt", input, "--apply"])).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("outside its owning Git repository") });
    expect(await readdir(external)).toEqual(["AGENTS.md"]);
    await expect(stat(f.env.AGENTWHEEL_MUTATION_STATE_ROOT)).rejects.toThrow();
  });

  it("audits workspace receipts for external fleet targets without writing their runtime state", async () => {
    const f = await fixture(); const external = join(f.root, "external"); await mkdir(external, { mode: 0o700 });
    await writeFile(join(external, "AGENTS.md"), "External baseline.\n");
    await mkdir(join(f.source, "skills/example"), { recursive: true, mode: 0o700 });
    await writeFile(join(f.source, "skills/example/SKILL.md"), "---\nname: example\ndescription: Example.\n---\n# Example\n");
    await writeFile(join(f.source, "openpack.json"), JSON.stringify({ schemaVersion: 2, name: "example-pack", version: "1.0.0", provides: [{ type: "skills", path: "skills" }] }));
    f.config.fleetId = "example";
    f.config.packages = [{ name: "example-pack", source: f.source, driver: "local", mode: "pinned", adapter: "codex" }];
    f.config.agents = { runtime: { adapter: "codex", installationType: "local", root: external }, other: { adapter: "codex", installationType: "local", root: f.source } };
    f.config.instructionHealth = { quality: { storage: "workspace" } };
    f.config.mutationPolicy = { reason: "optional", journal: "required", revisioning: { mode: "commit-after-verify", reasonInCommit: "full", provider: { kind: "git", protocolVersion: 1 } } };
    await mkdir(join(f.home, ".agentwheel"), { mode: 0o700 });
    await writeFile(join(f.home, ".agentwheel/config.json"), JSON.stringify({ schemaVersion: 4, fleets: { example: { root: f.project, requiredPackages: ["example-pack"] } } }));
    await f.save(); await exec("git", ["init", "-q", f.project]); await exec("git", ["-C", f.project, "add", "."]);
    await exec("git", ["-C", f.project, "-c", "user.name=Example", "-c", "user.email=example@example.com", "commit", "-qm", "Initial fixture"]);
    await exec("git", ["-C", f.project, "config", "user.name", "Example"]); await exec("git", ["-C", f.project, "config", "user.email", "example@example.com"]);
    const run = async (command: string, agent = "runtime", args: string[] = []) => {
      const invocation = exec(process.execPath, [cli, "--no-update-check", command, "--fleet", "example", "--agent", agent, "--json", ...args], { cwd: f.project, env: f.env });
      try { return await invocation; } catch (error) {
        // An uninitialized status retains its existing nonzero exit; its report is still inspectable.
        if (command === "status" && (error as { stdout?: string }).stdout?.trim().startsWith("{")) return error as unknown as { stdout: string; stderr: string };
        throw error;
      }
    };
    const initial = JSON.parse((await run("doctor")).stdout);
    const receipt = { ...initial.receiptTemplate, reviewer: "Example reviewer" };
    const input = join(f.root, "receipt.json"); await writeFile(input, JSON.stringify(receipt));
    const runtimeBefore = await fileBytes(external), before = (await exec("git", ["-C", f.project, "rev-parse", "HEAD"])).stdout;
    expect(JSON.parse((await run("doctor", "runtime", ["--quality-receipt", input])).stdout).importedQuality.status).toBe("current");
    expect((await exec("git", ["-C", f.project, "rev-parse", "HEAD"])).stdout).toBe(before);
    expect(JSON.parse((await run("doctor", "runtime", ["--quality-receipt", input, "--apply"])).stdout).importedQuality.status).toBe("current");
    expect((await exec("git", ["-C", f.project, "rev-parse", "HEAD"])).stdout).not.toBe(before);
    expect((await exec("git", ["-C", f.project, "ls-files", ".agentwheel/instruction-quality"])).stdout.trim()).not.toBe("");
    expect((await exec("git", ["-C", f.project, "status", "--porcelain"])).stdout.trim()).toBe("");
    expect(await fileBytes(external)).toEqual(runtimeBefore);
    expect(JSON.parse((await run("doctor")).stdout).instructionHealth.quality).toMatchObject({ status: "current", receipt });
    expect(JSON.parse((await run("status")).stdout).targets[0].instructionHealth.quality).toMatchObject({ status: "current", receipt });
    expect(JSON.parse((await run("doctor", "other")).stdout).instructionHealth.quality.status).toBe("missing");
    expect(await readdir(join(f.project, ".agentwheel/instruction-quality"))).toHaveLength(1);
    await expect(run("doctor", "other", ["--quality-receipt", input, "--apply"])).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("different runtime context") });
    // Remediation still targets external state even when quality is workspace-local.
    await expect(run("doctor", "runtime", ["--remediate", "--apply"])).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("outside its owning Git repository") });
    expect(await fileBytes(external)).toEqual(runtimeBefore);
  }, 30_000);

  it("audits and commits same-repository private quality evidence with the Git provider", async () => {
    const f = await fixture();
    f.config.mutationPolicy = { reason: "optional", journal: "required", revisioning: { mode: "commit-after-verify", reasonInCommit: "full", provider: { kind: "git", protocolVersion: 1 } } };
    await f.save(); await exec("git", ["init", "-q", f.project]); await exec("git", ["-C", f.project, "add", "."]);
    await exec("git", ["-C", f.project, "-c", "user.name=Example", "-c", "user.email=example@example.com", "commit", "-qm", "Initial fixture"]);
    await exec("git", ["-C", f.project, "config", "user.name", "Example"]); await exec("git", ["-C", f.project, "config", "user.email", "example@example.com"]);
    const receipt = JSON.parse((await f.run([])).stdout).receiptTemplate; const input = join(f.root, "receipt.json"); await writeFile(input, JSON.stringify(receipt));
    const before = (await exec("git", ["-C", f.project, "rev-parse", "HEAD"])).stdout;
    expect(JSON.parse((await f.run(["--quality-receipt", input, "--apply"])).stdout).importedQuality.status).toBe("current");
    expect((await exec("git", ["-C", f.project, "rev-parse", "HEAD"])).stdout).not.toBe(before);
    expect((await exec("git", ["-C", f.project, "ls-files", ".agentwheel/instruction-quality"])).stdout.trim()).not.toBe("");
  });

  it("observes remote companion skills through SSH instead of the host filesystem", async () => {
    const f = await fixture(); const remote = join(f.root, "remote-files");
    await mkdir(join(remote, ".agents/skills/agentwheel"), { recursive: true, mode: 0o700 });
    await writeFile(join(remote, ".agents/skills/agentwheel/SKILL.md"), "# Remote companion");
    await writeFile(join(remote, "AGENTS.md"), "Remote baseline.");
    f.config.agents = { runtime: { adapter: "codex", installationType: "local", root: "/virtual/runtime", transport: "ssh", host: "fixture" } }; await f.save();
    const bin = join(f.root, "bin"); await mkdir(bin, { mode: 0o700 });
    await writeFile(join(bin, "ssh"), `#!/usr/bin/env node\nconst fs=require('node:fs'),{spawnSync}=require('node:child_process');const command=process.argv.at(-1).replaceAll('/virtual/runtime',${JSON.stringify(remote)});const result=spawnSync('/bin/sh',['-c',command],{input:''});process.stdout.write(result.stdout);process.stderr.write(result.stderr);process.exit(result.status??1);\n`, { mode: 0o700 });
    const result = await exec(process.execPath, [cli, "--no-update-check", "doctor", "--local", "--agent", "runtime", "--json"], { cwd: f.project, env: { ...f.env, PATH: `${bin}:${f.env.PATH}` } });
    const report = JSON.parse(result.stdout);
    expect(report.skills.find((skill: { name: string }) => skill.name === "agentwheel")).toMatchObject({ present: true, status: "present-unmanaged", path: "/virtual/runtime/.agents/skills/agentwheel" });
    f.config.mutationPolicy = { reason: "optional", journal: "required", revisioning: { mode: "commit-after-verify", reasonInCommit: "full", provider: { kind: "git", protocolVersion: 1 } } }; await f.save();
    await exec("git", ["init", "-q", f.project]); await exec("git", ["-C", f.project, "add", "."]);
    await exec("git", ["-C", f.project, "-c", "user.name=Example", "-c", "user.email=example@example.com", "commit", "-qm", "Initial fixture"]);
    const input = join(f.root, "receipt.json"); await writeFile(input, JSON.stringify(report.receiptTemplate));
    await expect(exec(process.execPath, [cli, "--no-update-check", "doctor", "--local", "--agent", "runtime", "--json", "--quality-receipt", input, "--apply"], { cwd: f.project, env: { ...f.env, PATH: `${bin}:${f.env.PATH}` } })).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("cannot audit remote instruction state") });
    await expect(stat(f.env.AGENTWHEEL_MUTATION_STATE_ROOT)).rejects.toThrow();
  });

  it("measures read-only despite inconsistent legacy graph digests without ownership or state repairs", async () => {
    const f = await fixture();
    for (const name of ["agentwheel", "second"]) {
      await mkdir(join(f.source, "skills", name), { recursive: true, mode: 0o700 });
      await writeFile(join(f.source, "skills", name, "SKILL.md"), `---\nname: ${name}\ndescription: Example.\n---\n# Example\n`);
    }
    await writeFile(join(f.source, "openpack.json"), JSON.stringify({ schemaVersion: 2, name: "doctor-state", version: "1.0.0", provides: [{ type: "skills", path: "skills" }] }));
    f.config.packages = [{ name: "doctor-state", source: f.source, driver: "local", adapter: "codex", installationType: "local", mode: "pinned" }]; await f.save();
    await exec(process.execPath, [cli, "--no-update-check", "install", "--adapter", "codex", "--installation-type", "local", "--target-root", f.project, "--json", "--yes"], { env: f.env });
    const healthy = JSON.parse((await f.run([])).stdout); const input = join(f.root, "receipt.json");
    await writeFile(input, JSON.stringify(healthy.receiptTemplate)); await f.run(["--quality-receipt", input, "--apply"]);
    const metadata = join(f.project, ".agentwheel");
    const graphPath = (await filesBelow(join(metadata, "locks"))).find((path) => path.endsWith(".graph-lock.json"))!;
    const graphBytes = await readFile(graphPath, "utf8"), graph = JSON.parse(graphBytes);
    const legacyGraphPath = join(dirname(graphPath), `${graph.canonical.targetFingerprint}.graph-lock.json`);
    expect(legacyGraphPath).not.toBe(graphPath); await writeFile(legacyGraphPath, graphBytes); await rm(graphPath);
    const name = (await readdir(metadata)).find((name) => name.endsWith(".install-manifest.json"))!;
    const manifestPath = join(metadata, name), manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    const oldKey = name.slice(0, -".install-manifest.json".length);
    const legacyKey = stateKeyFor("codex", { installationType: "local", targetFingerprint: graph.canonical.targetFingerprint });
    manifest.stateKey = legacyKey; manifest.entries[0].graphLockDigest = "a".repeat(64); manifest.entries[1].graphLockDigest = "b".repeat(64);
    await writeFile(join(metadata, `${legacyKey}.install-manifest.json`), JSON.stringify(manifest)); await rm(manifestPath);
    const sourceLock = join(metadata, `${oldKey}.source-lock.json`);
    try { await writeFile(join(metadata, `${legacyKey}.source-lock.json`), await readFile(sourceLock)); await rm(sourceLock); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    const before = await fileBytes(f.project);
    const observed = JSON.parse((await f.run([])).stdout);
    expect(observed.stateWarnings.join(" ")).toContain("inconsistent graph-lock digests");
    expect(observed.instructionHealth).toMatchObject({ totalBytes: Buffer.byteLength("Runtime policy.\n"), coverage: "uncertain", contentHash: healthy.instructionHealth.contentHash, quality: { status: "incomplete" } });
    expect(observed.qualityContext.complete).toBe(false); expect(observed.manifest).toBeNull();
    expect(observed.skills.find((skill: { name: string }) => skill.name === "agentwheel")).toMatchObject({ managed: false, present: true, status: "present-unmanaged" });
    for (const args of [["--remediate"], ["--quality-receipt", input], ["--quality-receipt", input, "--apply"]]) {
      await expect(f.run(args)).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("inconsistent graph-lock digests") });
    }
    expect(await fileBytes(f.project)).toEqual(before);
  });

  it("does not reinterpret invalid adapter or workspace configuration as a state warning", async () => {
    const f = await fixture(); const invalid = join(f.root, "invalid-adapter.json"); await writeFile(invalid, "{");
    await expect(f.run(["--adapter-config", invalid])).rejects.toMatchObject({ code: 1, stdout: "" });
    await writeFile(join(f.project, ".agentwheel/config.json"), JSON.stringify({ schemaVersion: 999 }));
    await expect(f.run([])).rejects.toMatchObject({ code: 1, stdout: "" });
  });

});

async function filesBelow(root: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) files.push(...await filesBelow(path)); else if (entry.isFile()) files.push(path);
  }
  return files.sort();
}
async function fileBytes(root: string): Promise<Record<string, string>> {
  const entries = await Promise.all((await filesBelow(root)).map(async (path) => [path, (await readFile(path)).toString("base64")]));
  return Object.fromEntries(entries);
}
