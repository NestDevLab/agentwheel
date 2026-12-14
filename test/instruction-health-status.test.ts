import { execFile } from "./helpers/child-process.js";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { beforeAll } from "./helpers/process-scope.js";
import type { StatusTarget } from "../src/status/report.js";
import { ensureCliBuild } from "./helpers/ensure-cli-build.js";

const exec = promisify(execFile);
const cli = join(process.cwd(), "dist/index.js");
const roots: string[] = [];
beforeAll(async () => { await ensureCliBuild(cli); }, 90_000);
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

async function installedUserSkills(mode?: "off" | "warn") {
  const root = await mkdtemp(join(tmpdir(), "instruction-status-")); roots.push(root);
  const home = join(root, "home"), source = join(root, "source");
  await mkdir(join(home, ".agentwheel"), { recursive: true, mode: 0o700 });
  await mkdir(join(source, "skills/status-skill"), { recursive: true, mode: 0o700 });
  await writeFile(join(source, "skills/status-skill/SKILL.md"), "---\nname: status-skill\ndescription: Example skill.\n---\n# Example\n");
  await writeFile(join(source, "openpack.json"), JSON.stringify({ schemaVersion: 2, name: "status-skills", version: "1.0.0", provides: [{ type: "skills", path: "skills" }] }));
  const configPath = join(home, ".agentwheel/config.json");
  await writeFile(configPath, JSON.stringify({ schemaVersion: 4,
    packages: [{ name: "status-skills", source, driver: "local", adapter: "codex", installationType: "user", mode: "pinned" }],
    ...(mode ? { instructionHealth: { runtimes: { codex: { mode, maxBytes: 65536 } } } } : {}),
  }));
  const run = (command: string, args: string[] = []) => exec(process.execPath,
    [cli, "--no-update-check", command, "--user", "--adapter", "codex", "--installation-type", "user", "--json", ...args],
    { cwd: root, env: { ...process.env, HOME: home, AGENTWHEEL_TEST_HOME: home, CODEX_HOME: "" } });
  await run("install", ["--yes"]);
  return { home, configPath, status: async () => JSON.parse((await run("status", ["--refresh"])).stdout).targets[0] };
}

function expectHealthyInstalledTarget(target: StatusTarget) {
  expect(target).toMatchObject({ manifestEntryCount: 1, packageCount: 1, artifactCount: 1, pendingCount: 0, driftCount: 0, conflictCount: 0 });
  expect(target.packages[0]).toMatchObject({ availability: "FRESH", updateAvailableAllowed: false, updateAvailableOverall: false });
  expect(target.packages[0].error).toBeUndefined();
}

describe("instruction health status opt-in", () => {
  it.each([undefined, "off", "warn"] as const)("keeps uncertain user coverage informational with policy %s", async (mode) => {
    const fixture = await installedUserSkills(mode); const target = await fixture.status();
    expectHealthyInstalledTarget(target);
    expect(target.instructionHealth).toMatchObject({ coverage: "uncertain", budget: { mode: mode ?? "off", exceeded: false, blocking: false }, diagnostics: { findings: [] } });
    expect(target.instructionHealth.quality).toBeUndefined();
    expect(target.health).toBe(mode === "warn" ? "WARN" : "PASS");
  });

  it("retains diagnostic warnings while the budget is off", async () => {
    const fixture = await installedUserSkills("off"); await mkdir(join(fixture.home, ".codex"), { mode: 0o700 });
    await writeFile(join(fixture.home, ".codex/AGENTS.md"), `Read [the guide](${join(fixture.home, ".codex/absent-guide.md")}).\n`);
    const target = await fixture.status(); expectHealthyInstalledTarget(target);
    expect(target.instructionHealth.diagnostics.findings).toEqual(expect.arrayContaining([expect.objectContaining({ code: "missing-reference" })]));
    expect(target.health).toBe("WARN");
  });

  it("retains configured quality warnings while the budget is off", async () => {
    const fixture = await installedUserSkills("off"); const config = JSON.parse(await readFile(fixture.configPath, "utf8"));
    config.instructionHealth.quality = { maxAgeDays: 30 }; await writeFile(fixture.configPath, JSON.stringify(config));
    const target = await fixture.status(); expectHealthyInstalledTarget(target);
    expect(target.instructionHealth.quality.status).toBe("missing");
    expect(target.health).toBe("WARN");
  });
});
