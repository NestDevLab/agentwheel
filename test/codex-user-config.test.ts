import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { codexConcurrencyKey, reconcileCodexConcurrency } from "../src/adapters/codex-user-config.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "agentwheel-codex-config-"));
  roots.push(root);
  const destination = join(root, "config.toml");
  const receiptPath = join(root, "receipt.json");
  const config = {
    model: "fixture",
    agents: { max_threads: 7, max_concurrent_threads_per_session: undefined as number | undefined },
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
  return { destination, receiptPath, config, call, setVersion: (value: string) => { version = value; } };
}

it("previews, writes exactly one native key with CAS, and restores the missing key from the receipt", async () => {
  const { destination, receiptPath, config, call } = await fixture();
  const initial = structuredClone(config);
  const options = { call, destination, desired: 8 };
  const preview = await reconcileCodexConcurrency(options);
  expect(preview.plan).toMatchObject({ previous: null, desired: 8, version: "before" });
  expect(call).toHaveBeenCalledTimes(1);
  await expect(readFile(receiptPath)).rejects.toMatchObject({ code: "ENOENT" });
  const result = await reconcileCodexConcurrency({ ...options, apply: { digest: preview.digest, reason: "Test", receiptPath } });
  expect(result.applied).toBe(true);
  expect(call).toHaveBeenCalledWith("config/batchWrite", {
    edits: [{ keyPath: codexConcurrencyKey, value: 8, mergeStrategy: "replace" }],
    filePath: destination, expectedVersion: "before", reloadUserConfig: false,
  });
  const rollback = JSON.parse(await readFile(receiptPath, "utf8"));
  const restore = await reconcileCodexConcurrency({ call, destination, rollback });
  await reconcileCodexConcurrency({ call, destination, rollback, apply: {
    digest: restore.digest, reason: "Restore", receiptPath: receiptPath + ".rollback",
  } });
  expect(config).toEqual(initial);
});

it("refuses drift before issuing a write or creating a receipt", async () => {
  const { destination, receiptPath, call, setVersion } = await fixture();
  const options = { call, destination, desired: 8 };
  const preview = await reconcileCodexConcurrency(options);
  setVersion("changed");
  await expect(reconcileCodexConcurrency({ ...options, apply: {
    digest: preview.digest, reason: "Test", receiptPath,
  } })).rejects.toThrow("changed since preview");
  expect(call.mock.calls.every(([method]) => method === "config/read")).toBe(true);
  await expect(readFile(receiptPath)).rejects.toMatchObject({ code: "ENOENT" });
});

it("rejects a rollback when the current key was updated by another writer", async () => {
  const { destination, call, config } = await fixture();
  config.agents.max_concurrent_threads_per_session = 6;
  await expect(reconcileCodexConcurrency({ call, destination, rollback: {
    destination, version: "before", previous: null, desired: 8, reason: "Test",
  } })).rejects.toThrow("differs from the receipt");
  expect(call.mock.calls.every(([method]) => method === "config/read")).toBe(true);
});
