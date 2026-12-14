import { execFile } from "./helpers/child-process.js";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createRequire } from "node:module";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

const exec = promisify(execFile);
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true }))); });
async function fixture() { const root = await mkdtemp(join(tmpdir(), "test-child-cleanup-")); roots.push(root); return root; }
async function running(pid: number): Promise<boolean> {
  try { const stat = await readFile(`/proc/${pid}/stat`, "utf8"); return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0] !== "Z"; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}

async function isolated(root: string, name: string) {
  const pids = join(root, "pids"); await mkdir(pids);
  const config = join(root, "vitest.config.mjs");
  await writeFile(config, `export default ${JSON.stringify({ root: process.cwd(), test: { include: [resolve(`test/fixtures/child-process-${name}.fixture.ts`)], maxWorkers: 1, fileParallelism: false, testTimeout: 2000, hookTimeout: 3000 } })}`);
  const require = createRequire(import.meta.url), runner = join(dirname(require.resolve("vitest/package.json")), "vitest.mjs");
  return { pids, args: [runner, "run", "--config", config], env: { ...process.env, AGENTWHEEL_CHILD_PIDS_DIR: pids } };
}
async function expectTerminated(pids: string, expected: string[]) {
  const files = await readdir(pids);
  expect(files.sort()).toEqual(expected.sort());
  for (const file of files) expect(await running(Number(await readFile(join(pids, file), "utf8"))), file).toBe(false);
}

describe("test child process ownership", () => {
  it("preserves text, buffers, nonzero exits and spawn errors", async () => {
    expect(await exec(process.execPath, ["-e", "process.stdout.write('out');process.stderr.write('err')"])).toEqual({ stdout: "out", stderr: "err" });
    const result = await exec(process.execPath, ["-e", "process.stdout.write('bytes')"], { encoding: "buffer" });
    expect(result.stdout).toEqual(Buffer.from("bytes"));
    await expect(exec(process.execPath, ["-e", "process.stdout.write('out');process.stderr.write('err');process.exit(7)"])).rejects.toMatchObject({ code: 7, stdout: "out", stderr: "err" });
    await expect(exec("/nonexistent/test-executable")).rejects.toMatchObject({ code: "ENOENT", stdout: "", stderr: "" });
  });
  it("bounds output and supports explicit cancellation without losing captured output", async () => {
    await expect(exec(process.execPath, ["-e", "process.stdout.write('x'.repeat(10000))"], { maxBuffer: 10 })).rejects.toMatchObject({ code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", stdout: "x".repeat(10) });
    const controller = new AbortController();
    const command = exec(process.execPath, ["-e", "process.on('SIGTERM',()=>{});process.stdout.write('ready');setInterval(()=>{},1000)"], { signal: controller.signal });
    command.child.stdout!.once("data", () => controller.abort());
    await expect(command).rejects.toMatchObject({ code: "ABORT_ERR", stdout: "ready" });
  });
  it.skipIf(process.platform !== "linux")("cleans child and detached grandchild after pass, failure and actual runner timeout", async () => {
    const { pids, args, env } = await isolated(await fixture(), "lifecycle");
    let failure: { code?: number; stdout?: string; stderr?: string } | undefined;
    try { await exec(process.execPath, args, { env, timeout: 15_000 }); }
    catch (error) { failure = error as typeof failure; }
    expect(failure?.code).toBe(1);
    expect(`${failure?.stdout}${failure?.stderr}`).toContain("Deliberate fixture failure");
    await expectTerminated(pids, ["fail.child", "fail.grand", "pass.child", "pass.grand", "timeout.child", "timeout.grand"]);
  }, 20_000);
  it.skipIf(process.platform !== "linux")("cleans a tree when the actual beforeAll hook times out", async () => {
    const { pids, args, env } = await isolated(await fixture(), "hook");
    let failure: { code?: number; stdout?: string; stderr?: string } | undefined;
    try { await exec(process.execPath, args, { env, timeout: 15_000 }); }
    catch (error) { failure = error as typeof failure; }
    expect(failure?.code).toBe(1);
    expect(`${failure?.stdout}${failure?.stderr}`).toContain("Hook timed out");
    await expectTerminated(pids, ["hook.child", "hook.grand"]);
  }, 20_000);
  it.skipIf(process.platform !== "linux")("retains ancestor ownership when cancelling a nested runner before its teardown", async () => {
    const { pids, args, env } = await isolated(await fixture(), "nested");
    const controller = new AbortController();
    const command = exec(process.execPath, args, { env, timeout: 15_000, signal: controller.signal });
    // Observe the result immediately, so cancellation cannot create an unhandled rejection.
    const result = command.catch(error => error);
    try {
      for (let attempt = 0; attempt < 200; attempt++) {
        if ((await readdir(pids)).length === 2) break;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      expect((await readdir(pids)).length).toBe(2);
    } finally { controller.abort(); }
    expect(await result).toMatchObject({ code: "ABORT_ERR" });
    await expectTerminated(pids, ["nested.child", "nested.grand"]);
  }, 20_000);

});
