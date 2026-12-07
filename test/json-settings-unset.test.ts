import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { claudeAdapter } from "../src/adapters/claude.js";
import { formatPlan, installPlanReportTarget } from "../src/cli/format.js";
import { applyInstallPlan, createInstallPlan, createUninstallPlan, uninstall } from "../src/install/index.js";
import type { InstallManifest } from "../src/model/manifest.js";
import { LocalSourceDriver } from "../src/source/local.js";
import { stageSource } from "../src/staging/staging.js";

let root: string;
let source: string;
let target: string;
let settings: string;
let manifest: InstallManifest | undefined;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "agentwheel-json-unset-"));
  source = join(root, "pack");
  target = join(root, "target");
  settings = join(target, ".claude", "settings.json");
  manifest = undefined;
  await mkdir(source);
  await mkdir(join(target, ".claude"), { recursive: true });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function withPlan<T>(
  settingsSource: object,
  unset: string[] | undefined,
  use: (plan: Awaited<ReturnType<typeof createInstallPlan>>, bundle: Awaited<ReturnType<typeof stageSource>>) => Promise<T>,
): Promise<T> {
  await writeFile(join(source, "openpack.json"), JSON.stringify({
    schemaVersion: 3, name: "example/settings", version: "1.0.0",
    provides: [{ type: "settings", path: "settings.json", unset }],
  }));
  await writeFile(join(source, "settings.json"), JSON.stringify(settingsSource));
  const bundle = await stageSource(new LocalSourceDriver(), source, { adapter: claudeAdapter });
  try {
    return await use(await createInstallPlan(bundle, claudeAdapter, target, manifest), bundle);
  } finally {
    await rm(bundle.root, { recursive: true, force: true });
  }
}

async function install(settingsSource: object, unset?: string[]): Promise<void> {
  manifest = await withPlan(settingsSource, unset, apply);
}

async function apply(plan: Awaited<ReturnType<typeof createInstallPlan>>, bundle: Awaited<ReturnType<typeof stageSource>>) {
  return applyInstallPlan(plan, bundle.sourceLock);
}

describe("declarative JSON settings unset", () => {
  it("preserves an omitted key until explicitly unset", async () => {
    await install({ retired: "original", keep: null });
    await install({ keep: null });
    expect(JSON.parse(await readFile(settings, "utf8"))).toEqual({ retired: "original", keep: null });
    await withPlan({ keep: null }, undefined, async (plan) => {
      expect(plan.operations[0]?.reason).toBe("merged source already up to date");
    });
    await install({ keep: null }, ["retired"]);
    expect(JSON.parse(await readFile(settings, "utf8"))).toEqual({ keep: null });
  });

  it("reports the current value and preserves a manual edit until resolved", async () => {
    await install({ retired: "original" });
    await writeFile(settings, '{"retired":"edited"}\n');
    await withPlan({}, ["retired"], async (plan, bundle) => {
      expect(plan.hasBlockingChanges).toBe(true);
      expect(formatPlan(plan)).toContain('UNSET CONFLICT retired = "edited"');
      expect(installPlanReportTarget(plan).operations[0]).toMatchObject({
        action: "conflict", unset: [{ path: "retired", current: "edited", action: "conflict" }],
      });
      await expect(apply(plan, bundle)).rejects.toThrow(/blocking changes/);
    });
    expect(await readFile(settings, "utf8")).toBe('{"retired":"edited"}\n');
    await writeFile(settings, '{}\n');
    await install({}, ["retired"]);
    expect(manifest?.entries[0]?.mergeRemoval).toEqual({});
  });

  it("uses the last value written by an update", async () => {
    await install({ retired: "first" });
    await install({ retired: "latest" });
    await install({}, ["retired"]);
    expect(JSON.parse(await readFile(settings, "utf8"))).toEqual({});
  });

  it("cleans up created parents and preserves unrelated bytes and key order", async () => {
    await writeFile(settings, '{"userParent":{},"first":1,"last":2}\n');
    await install({ env: { retired: true }, userParent: { retired: null } });
    await writeFile(settings, '{\r\n\t"first" : 1,\r\n\t"env": {"retired":true},\r\n  "userParent" : {"retired" : null},\r\n\t"last"  : 2\r\n}\r\n');
    const before = await readFile(settings, "utf8");
    await withPlan({}, ["env.retired", "userParent.retired"], async (plan) => {
      expect(formatPlan(plan)).toContain("UNSET REMOVE env.retired = true");
      expect(formatPlan(plan)).toContain("UNSET REMOVE userParent.retired = null");
    });
    expect(await readFile(settings, "utf8")).toBe(before);
    await install({}, ["env.retired", "userParent.retired"]);
    expect(await readFile(settings, "utf8")).toBe('{\r\n\t"first" : 1,\r\n  "userParent" : {},\r\n\t"last"  : 2\r\n}\r\n');
  });

  it("leaves nonempty parents, is idempotent and never restores retired keys on uninstall", async () => {
    await writeFile(settings, '{"unrelated":true}\n');
    await install({ env: { retired: true }, other: 1 });
    await writeFile(settings, '{"unrelated":true,"env":{"retired":true,"keep":7},"other":1}\n');
    await install({ other: 1 }, ["env.retired"]);
    const converged = await readFile(settings, "utf8");
    await withPlan({ other: 1 }, ["env.retired"], async (plan) => {
      expect(plan.operations[0]?.action).toBe("skip");
      expect(installPlanReportTarget(plan).operations[0]).toMatchObject({
        unset: [{ path: "env.retired", action: "missing" }],
      });
    });
    await install({ other: 1 }, ["env.retired"]);
    await install({ other: 1 });
    expect(await readFile(settings, "utf8")).toBe(converged);
    await uninstall(await createUninstallPlan(manifest!));
    expect(JSON.parse(await readFile(settings, "utf8"))).toEqual({ unrelated: true, env: { keep: 7 } });
  });

  it("retains validation of other managed keys when an unset path is missing", async () => {
    await writeFile(settings, '{"unrelated":true}\n');
    await install({ keep: 1 });
    await writeFile(settings, '{"unrelated":true,"keep":2}\n');
    await withPlan({ keep: 1 }, ["absent"], async (plan, bundle) => {
      expect(plan.operations[0]?.action).toBe("skip");
      await expect(apply(plan, bundle)).rejects.toThrow(/differs or is missing/);
    });
    expect(await readFile(settings, "utf8")).toBe('{"unrelated":true,"keep":2}\n');
  });

  it.each(["env", "env.old"])("forgets a manually removed parent when unsetting %s", async (path) => {
    await install({ first: true, env: { old: true } });
    await install({ first: true });
    await writeFile(settings, '{"first":true}\n');
    await install({ first: true }, [path]);
    await writeFile(settings, '{"first":true,"env":{}}\n');
    await install({ first: true, env: { latest: true } });
    await install({ first: true }, ["env.latest"]);
    expect(JSON.parse(await readFile(settings, "utf8"))).toEqual({ first: true, env: {} });
  });

  it("tracks replaced scalars and leaves identical pre-existing values unowned", async () => {
    await writeFile(settings, '{"retired":"user","unowned":true}\n');
    await install({ retired: "written", unowned: true });
    await withPlan({}, ["unowned"], async (plan) => {
      expect(plan.operations[0]?.unset).toMatchObject([{ path: "unowned", current: true, action: "conflict" }]);
    });
    await install({ unowned: true }, ["retired"]);
    expect(JSON.parse(await readFile(settings, "utf8"))).toEqual({ unowned: true });
  });

  it("refuses a stale plan after a hand edit", async () => {
    await install({ retired: "original" });
    await withPlan({}, ["retired"], async (plan, bundle) => {
      await writeFile(settings, '{"retired":"edited"}\n');
      await expect(apply(plan, bundle)).rejects.toThrow(/settings changed after planning/i);
    });
    expect(await readFile(settings, "utf8")).toBe('{"retired":"edited"}\n');
  });
});
