import { createHash, randomUUID } from "node:crypto";
import { link, open, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

export const codexConcurrencyKey = "agents.max_concurrent_threads_per_session";
const concurrency = z.number().int().positive().nullable();
const planSchema = z.object({
  destination: z.string(),
  owner: z.string(),
  sourceRevision: z.string().regex(/^[a-f0-9]{40}$/).optional(),
  version: z.string(),
  previous: concurrency,
  desired: concurrency,
}).strict();

const intentSchema = planSchema.extend({
  reason: z.string().min(1),
  beforeHash: z.hash("sha256"),
  expectedHash: z.hash("sha256"),
  pid: z.number().int().positive(),
});
const resolutionSchema = intentSchema.extend({
  verifiedVersion: z.string(),
  outcome: z.enum(["applied", "not-applied"]),
});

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

async function durableReceipt(path: string, value: object) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  const receipt = await open(temporary, "wx", 0o600);
  try {
    try {
      await receipt.writeFile(JSON.stringify(value) + "\n");
      await receipt.sync();
    } finally {
      await receipt.close();
    }
    await link(temporary, path);
  } finally {
    await unlink(temporary);
  }
  const directory = await open(dirname(path), "r");
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

function configHash(config: Config) {
  return createHash("sha256").update(JSON.stringify(config, (_key, value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
      : value)).digest("hex");
}

export function codexResolutionPath(intentPath: string) {
  return intentPath.replace(/\.json$/u, "") + ".verified.json";
}

export async function recoverCodexConcurrency(options: {
  call: NativeCall; destination: string; owner: string; intent: unknown;
  receiptPath: string; digest?: string;
}) {
  const intent = intentSchema.parse(options.intent);
  if (intent.destination !== options.destination || intent.owner !== options.owner) {
    throw new Error("Codex recovery intent belongs to a different fleet or file.");
  }
  try {
    process.kill(intent.pid, 0);
    throw new Error("The native Codex process from the intent may still be running.");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
  const current = await readUserLayer(options.call, options.destination);
  const hash = configHash(current.config);
  const outcome = hash === intent.beforeHash && current.version === intent.version ? "not-applied"
    : hash === intent.expectedHash && current.version !== intent.version ? "applied"
      : "ambiguous";
  if (outcome === "ambiguous") {
    throw new Error("Current Codex configuration matches neither known outcome; retain the unresolved intent.");
  }
  const resolution = resolutionSchema.parse({ ...intent, outcome, verifiedVersion: current.version });
  const digest = createHash("sha256").update(JSON.stringify(resolution)).digest("hex");
  if (options.digest !== undefined) {
    if (options.digest !== digest) throw new Error("Codex recovery state changed since preview.");
    await durableReceipt(codexResolutionPath(options.receiptPath), resolution);
  }
  return { outcome, digest, version: current.version, recovered: options.digest !== undefined };
}

// The caller must hold the owning configuration operation and supply its native RPC.
export async function reconcileCodexConcurrency(options: {
  call: NativeCall;
  destination: string;
  owner: string;
  sourceRevision?: string;
  desired?: number;
  rollback?: unknown;
  apply?: { digest: string; reason: string; receiptPath: string; pid: number };
}) {
  const { call, destination, owner, apply } = options;
  const before = await readUserLayer(call, destination);
  if (Object.hasOwn(before.config.agents ?? {}, "max_threads")) {
    throw new Error("Codex already declares the legacy agents.max_threads alias; remove it from this scope through its owner before reconciling.");
  }
  const previous = concurrency.parse(before.config.agents?.max_concurrent_threads_per_session ?? null);
  let desired: number | null;
  if (options.rollback !== undefined) {
    const receipt = resolutionSchema.parse(options.rollback);
    if (receipt.destination !== destination || receipt.owner !== owner || receipt.outcome !== "applied" || receipt.desired !== previous
        || receipt.verifiedVersion !== before.version) {
      throw new Error("Codex rollback destination or current value differs from the receipt.");
    }
    desired = receipt.previous;
  } else {
    desired = concurrency.unwrap().parse(options.desired);
  }
  const plan = planSchema.parse({ destination, owner, sourceRevision: options.sourceRevision, version: before.version, previous, desired });
  const digest = codexConfigPlanDigest(plan);
  if (!apply) return { plan, digest };
  if (apply.digest !== digest) throw new Error("Codex configuration or requested value changed since preview.");
  if (!apply.reason.trim()) throw new Error("A reason is required to apply Codex settings.");
  if (previous === desired) return { plan, digest, applied: false };
  const expected = structuredClone(before.config);
  expected.agents ??= {};
  if (desired === null) delete expected.agents.max_concurrent_threads_per_session;
  else expected.agents.max_concurrent_threads_per_session = desired;
  const intent = intentSchema.parse({ ...plan, reason: apply.reason, pid: apply.pid,
    beforeHash: configHash(before.config), expectedHash: configHash(expected) });
  await durableReceipt(apply.receiptPath, intent);
  await call("config/batchWrite", {
    edits: [{ keyPath: codexConcurrencyKey, value: desired, mergeStrategy: "replace" }],
    filePath: destination,
    expectedVersion: plan.version,
    reloadUserConfig: false,
  });
  const after = await readUserLayer(call, destination);
  if (!isDeepStrictEqual(after.config, expected)) {
    throw new Error(`Codex configuration verification failed; inspect ${apply.receiptPath}.`);
  }
  const verifiedReceipt = codexResolutionPath(apply.receiptPath);
  await durableReceipt(verifiedReceipt, { ...intent, outcome: "applied", verifiedVersion: after.version });
  return { plan, digest, applied: true, version: after.version, receipt: verifiedReceipt };
}
