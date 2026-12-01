import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

export const codexConcurrencyKey = "agents.max_concurrent_threads_per_session";
const concurrency = z.number().int().positive().nullable();
const planSchema = z.object({
  destination: z.string(),
  version: z.string(),
  previous: concurrency,
  desired: concurrency,
}).strict();

type Config = Record<string, unknown> & { agents?: Record<string, unknown> };
type UserLayer = { config: Config; version: string };
type NativeCall = (method: string, params: object) => Promise<unknown>;
type Plan = z.infer<typeof planSchema>;

async function readUserLayer(call: NativeCall, destination: string): Promise<UserLayer> {
  const result = await call("config/read", { includeLayers: true }) as {
    layers?: Array<UserLayer & { name: { type: string; file?: string; profile?: string } }>;
  };
  const layer = result.layers?.find(({ name }) => name.type === "user" &&
    name.file === destination && name.profile == null);
  if (!layer) throw new Error("Codex did not report the expected unprofiled user configuration.");
  return layer;
}

function codexConfigPlanDigest(plan: Plan) {
  return createHash("sha256").update(JSON.stringify(planSchema.parse(plan))).digest("hex");
}

// The caller must hold the owning configuration operation and supply its native RPC.
export async function reconcileCodexConcurrency(options: {
  call: NativeCall;
  destination: string;
  desired?: number;
  rollback?: unknown;
  apply?: { digest: string; reason: string; receiptPath: string };
}) {
  const { call, destination, apply } = options;
  const before = await readUserLayer(call, destination);
  const previous = concurrency.parse(before.config.agents?.max_concurrent_threads_per_session ?? null);
  let desired: number | null;
  if (options.rollback !== undefined) {
    const receipt = planSchema.extend({ reason: z.string() }).parse(options.rollback);
    if (receipt.destination !== destination || receipt.desired !== previous) {
      throw new Error("Codex rollback destination or current value differs from the receipt.");
    }
    desired = receipt.previous;
  } else {
    desired = concurrency.unwrap().parse(options.desired);
  }
  const plan = planSchema.parse({ destination, version: before.version, previous, desired });
  const digest = codexConfigPlanDigest(plan);
  if (!apply) return { plan, digest };
  if (apply.digest !== digest) throw new Error("Codex configuration or requested value changed since preview.");
  if (!apply.reason.trim()) throw new Error("A reason is required to apply Codex settings.");
  if (previous === desired) return { plan, digest, applied: false };
  const receipt = await open(apply.receiptPath, "wx", 0o600);
  try {
    await receipt.writeFile(JSON.stringify({ ...plan, reason: apply.reason }) + "\n");
    await receipt.sync();
  } finally {
    await receipt.close();
  }
  await call("config/batchWrite", {
    edits: [{ keyPath: codexConcurrencyKey, value: desired, mergeStrategy: "replace" }],
    filePath: destination,
    expectedVersion: plan.version,
    reloadUserConfig: false,
  });
  const expected = structuredClone(before.config);
  expected.agents ??= {};
  if (desired === null) delete expected.agents.max_concurrent_threads_per_session;
  else expected.agents.max_concurrent_threads_per_session = desired;
  const after = await readUserLayer(call, destination);
  if (!isDeepStrictEqual(after.config, expected)) {
    throw new Error(`Codex configuration verification failed; inspect ${apply.receiptPath}.`);
  }
  return { plan, digest, applied: true, version: after.version, receipt: apply.receiptPath };
}
