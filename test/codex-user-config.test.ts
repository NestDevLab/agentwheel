import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { codexConcurrencyKey, reconcileCodexConcurrency, recoverCodexConcurrency } from "../src/adapters/codex-user-config.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "agentwheel-codex-config-"));
  roots.push(root);
  const owner = join(root, "fleet");
  const destination = join(root, "config.toml");
  const receiptPath = join(root, "receipt.json");
  const config = {
    model: "fixture",
    agents: { max_depth: 2, max_concurrent_threads_per_session: undefined as number | undefined },
    mcp_servers: { existing: { command: "fixture" } },
  };
  delete config.agents.max_concurrent_threads_per_session;
  let version = "before";
  const call = vi.fn(async (method: string, params: object) => {
    if (method === "config/read") return { layers: [{ name: { type: "user", file: destination }, version, config: structuredClone(config) }] };
    expect(method).toBe("config/batchWrite");
    const { edits, expectedVersion } = params as { edits: Array<{ value: number | null }>; expectedVersion: string };
    expect(expectedVersion).toBe(version);
    if (edits[0].value === null) delete config.agents.max_concurrent_threads_per_session;
    else config.agents.max_concurrent_threads_per_session = edits[0].value;
    version = "after";
  });
  return { destination, owner, receiptPath, config, call, setVersion: (value: string) => { version = value; } };
}

it("previews, writes exactly one native key with CAS, and restores the missing key from the receipt", async () => {
  const { destination, owner, receiptPath, config, call } = await fixture();
  const initial = structuredClone(config);
  const options = { call, destination, owner, desired: 8 };
  const preview = await reconcileCodexConcurrency(options);
  expect(preview.plan).toMatchObject({ previous: null, desired: 8, version: "before" });
  expect(call).toHaveBeenCalledTimes(1);
  await expect(readFile(receiptPath)).rejects.toMatchObject({ code: "ENOENT" });
  const result = await reconcileCodexConcurrency({ ...options, apply: { digest: preview.digest, reason: "Test", pid: process.pid, receiptPath } });
  expect(result.applied).toBe(true);
  expect(call).toHaveBeenCalledWith("config/batchWrite", {
    edits: [{ keyPath: codexConcurrencyKey, value: 8, mergeStrategy: "replace" }],
    filePath: destination, expectedVersion: "before", reloadUserConfig: false,
  });
  const rollback = JSON.parse(await readFile(receiptPath.replace(/\.json$/, ".verified.json"), "utf8"));
  const restore = await reconcileCodexConcurrency({ call, destination, owner, rollback });
  await reconcileCodexConcurrency({ call, destination, owner, rollback, apply: {
    digest: restore.digest, reason: "Restore", pid: process.pid, receiptPath: receiptPath + ".rollback",
  } });
  expect(config).toEqual(initial);
});

it("refuses drift before issuing a write or creating a receipt", async () => {
  const { destination, owner, receiptPath, call, setVersion } = await fixture();
  const options = { call, destination, owner, desired: 8 };
  const preview = await reconcileCodexConcurrency(options);
  setVersion("changed");
  await expect(reconcileCodexConcurrency({ ...options, apply: {
    digest: preview.digest, reason: "Test", pid: process.pid, receiptPath,
  } })).rejects.toThrow("changed since preview");
  expect(call.mock.calls.every(([method]) => method === "config/read")).toBe(true);
  await expect(readFile(receiptPath)).rejects.toMatchObject({ code: "ENOENT" });
});

it("rejects a rollback when the current key was updated by another writer", async () => {
  const { destination, owner, call, config } = await fixture();
  config.agents.max_concurrent_threads_per_session = 6;
  await expect(reconcileCodexConcurrency({ call, destination, owner, rollback: {
    destination, owner, version: "before", previous: null, desired: 8, reason: "Test",
    verifiedVersion: "before", outcome: "applied", beforeHash: "a".repeat(64), expectedHash: "b".repeat(64), pid: process.pid,
  } })).rejects.toThrow("differs from the receipt");
  expect(call.mock.calls.every(([method]) => method === "config/read")).toBe(true);
});


it("refuses the native legacy alias before writing a competing key", async () => {
  const { destination, owner, call, config } = await fixture();
  Object.assign(config.agents, { max_threads: 7 });
  await expect(reconcileCodexConcurrency({ call, destination, owner, desired: 8 }))
    .rejects.toThrow("legacy agents.max_threads alias");
  expect(call.mock.calls.every(([method]) => method === "config/read")).toBe(true);
});

it("retains intent without issuing a verified receipt when the native write outcome is uncertain", async () => {
  const { destination, owner, receiptPath, call } = await fixture();
  const options = { call, destination, owner, desired: 8 };
  const preview = await reconcileCodexConcurrency(options);
  const simulate = call.getMockImplementation()!;
  call.mockImplementation(async (method, params) => {
    if (method === "config/batchWrite") throw new Error("transport interrupted");
    return simulate(method, params);
  });
  await expect(reconcileCodexConcurrency({ ...options, apply: {
    digest: preview.digest, reason: "Test", pid: process.pid, receiptPath,
  } })).rejects.toThrow("transport interrupted");
  expect(JSON.parse(await readFile(receiptPath, "utf8"))).toMatchObject({ desired: 8, version: "before" });
  await expect(readFile(receiptPath.replace(/\.json$/, ".verified.json"))).rejects.toMatchObject({ code: "ENOENT" });
});


it.each([false, true])("recovers a stopped native process with or without a committed write (%s)", async (applied) => {
  const { destination, owner, receiptPath, call } = await fixture();
  const options = { call, destination, owner, desired: 8 };
  const child = spawn(process.execPath, ["-e", ""]);
  const pid = child.pid!;
  await once(child, "close");
  const preview = await reconcileCodexConcurrency(options);
  const simulate = call.getMockImplementation()!;
  call.mockImplementation(async (method, params) => {
    if (method === "config/batchWrite") {
      if (applied) await simulate(method, params);
      throw new Error("transport interrupted");
    }
    return simulate(method, params);
  });
  await expect(reconcileCodexConcurrency({ ...options, apply: {
    digest: preview.digest, reason: "Test", pid, receiptPath,
  } })).rejects.toThrow("transport interrupted");
  const intent = JSON.parse(await readFile(receiptPath, "utf8"));
  const recovery = { call, destination, owner, receiptPath, intent };
  const plan = await recoverCodexConcurrency(recovery);
  expect(plan.outcome).toBe(applied ? "applied" : "not-applied");
  await recoverCodexConcurrency({ ...recovery, digest: plan.digest });
  expect(JSON.parse(await readFile(receiptPath.replace(/\.json$/, ".verified.json"), "utf8")).outcome).toBe(plan.outcome);
  expect(call.mock.calls.filter(([method]) => method === "config/batchWrite")).toHaveLength(1);
});
