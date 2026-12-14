import { afterEach, describe, expect, it } from "vitest";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localTransport } from "../src/transport/local.js";
import { createSshTransport } from "../src/transport/ssh.js";
import { instructionStateDigest, instructionStatePath } from "../src/transport/instruction-state.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });
async function fixture() { const target = await mkdtemp(join(tmpdir(), "instruction-state-")); roots.push(target); return { target, root: join(target, ".agentwheel") }; }
const key = "a".repeat(64);
const storage = localTransport.instructionHealthState!;

describe("private instruction state transport", () => {
  it("creates private files and namespaces under a permissive umask", async () => {
    const f = await fixture(); const old = process.umask(0o002);
    try { await storage.write(f.root, "instruction-quality", key, { reviewer: "Example" }); }
    finally { process.umask(old); }
    expect((await readFile(instructionStatePath(f.root, "instruction-quality", key), "utf8")).endsWith("\n")).toBe(true);
    expect((await stat(instructionStatePath(f.root, "instruction-quality", key))).mode & 0o777).toBe(0o600);
    expect((await stat(join(f.root, "instruction-quality"))).mode & 0o777).toBe(0o700);
  });
  it("claims complete pending intents atomically across independent processes", async () => {
    const f = await fixture();
    const claims = await Promise.all(Array.from({ length: 6 }, (_, index) => storage.claim(f.root, "instruction-remediation", key, { operationId: String(index), status: "pending" })));
    expect(claims.filter((claim) => claim.claimed)).toHaveLength(1);
    expect(new Set(claims.map((claim) => JSON.stringify(claim.record))).size).toBe(1);
    const actual = JSON.parse(await readFile(instructionStatePath(f.root, "instruction-remediation", key), "utf8"));
    expect(actual).toEqual(claims[0]!.record);
  });
  it("requires exact pending generation CAS before replacing remediation state", async () => {
    const f = await fixture(); const pending = { operationId: "first", status: "pending" };
    await storage.claim(f.root, "instruction-remediation", key, pending);
    const completed = { ...pending, status: "pr-created" };
    await expect(storage.write(f.root, "instruction-remediation", key, completed, { digest: "b".repeat(64), operationId: "first" })).rejects.toThrow();
    expect(JSON.parse(await readFile(instructionStatePath(f.root, "instruction-remediation", key), "utf8"))).toEqual(pending);
    await storage.write(f.root, "instruction-remediation", key, completed, { digest: instructionStateDigest(pending), operationId: "first" });
    await expect(storage.write(f.root, "instruction-remediation", key, pending, { digest: instructionStateDigest(pending), operationId: "first" })).rejects.toThrow();
  });
  it("preserves another writer's existing lock and refuses unsafe paths", async () => {
    const f = await fixture(); await storage.write(f.root, "instruction-quality", key, {});
    const lock = instructionStatePath(f.root, "instruction-quality", key) + ".lock";
    await mkdir(lock, { mode: 0o700 });
    await expect(storage.write(f.root, "instruction-quality", key, {})).rejects.toThrow();
    expect((await stat(lock)).isDirectory()).toBe(true);
    await expect(storage.write(f.root, "other" as "instruction-quality", key, {})).rejects.toThrow();
    await expect(storage.write(f.root, "instruction-quality", "../escape", {})).rejects.toThrow();
  });
  it("refuses symlinked and broadly accessible state without repairing it", async () => {
    const f = await fixture(); await storage.write(f.root, "instruction-quality", key, {});
    const path = instructionStatePath(f.root, "instruction-quality", key);
    await chmod(path, 0o644);
    await expect(storage.write(f.root, "instruction-quality", key, {})).rejects.toThrow();
    expect((await stat(path)).mode & 0o777).toBe(0o644);
    await rm(path); const outside = join(f.target, "outside.json"); await writeFile(outside, "{}", { mode: 0o600 });
    await symlink(outside, path);
    await expect(storage.write(f.root, "instruction-quality", key, { changed: true })).rejects.toThrow();
    expect(await readFile(outside, "utf8")).toBe("{}");
  });
  it("uses the identical structured private writer over the SSH channel", async () => {
    const f = await fixture(); const bin = join(f.target, "bin"); await mkdir(bin);
    const ssh = join(bin, "ssh");
    await writeFile(ssh, `#!/usr/bin/env node\nconst {spawnSync}=require('node:child_process'),fs=require('node:fs');const r=spawnSync('/bin/sh',['-c',process.argv.at(-1)],{input:fs.readFileSync(0)});process.stdout.write(r.stdout);process.stderr.write(r.stderr);process.exit(r.status??1);\n`, { mode: 0o700 });
    const old = process.env.PATH; process.env.PATH = `${bin}:${old}`;
    try {
      const remote = createSshTransport({ host: "fixture" }).instructionHealthState!;
      const claimed = await remote.claim(f.root, "instruction-remediation", key, { operationId: "remote", status: "pending" });
      expect(claimed.claimed).toBe(true);
      await remote.write(f.root, "instruction-remediation", key, { operationId: "remote", status: "delivery-unknown" }, { digest: instructionStateDigest(claimed.record), operationId: "remote" });
      expect(JSON.parse(await readFile(instructionStatePath(f.root, "instruction-remediation", key), "utf8")).status).toBe("delivery-unknown");
    } finally { process.env.PATH = old; }
  });
  it("rejects a sticky writable target instead of treating it as a trusted ancestor", async () => {
    const f = await fixture(); await chmod(f.target, 0o1777);
    await expect(storage.write(f.root, "instruction-quality", key, {})).rejects.toThrow();
    await expect(stat(f.root)).rejects.toThrow();
  });

});
