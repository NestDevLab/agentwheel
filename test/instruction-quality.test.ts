import { describe, expect, it, vi } from "vitest";
import type { TargetTransport } from "../src/transport/types.js";
import {
  evaluateInstructionQuality, instructionQualityReceiptPath,
  readInstructionQuality, storeInstructionQuality, resolveInstructionQualityStorage, instructionQualityPolicySchema,
} from "../src/instruction-health/quality.js";

const now = new Date("2026-01-31T12:00:00Z");
const context = {
  adapter: "example", installationType: "user", targetFingerprint: "a".repeat(64),
  contentHash: "b".repeat(64), complete: true,
};
const receipt = {
  schemaVersion: 1, adapter: context.adapter, installationType: context.installationType,
  targetFingerprint: context.targetFingerprint, contentHash: context.contentHash,
  reviewer: "External reviewer", assessedAt: "2026-01-30T12:00:00Z", verdict: "pass",
  compactness: "pass", systemAccuracy: "pass",
};

describe("external instruction quality receipts", () => {
  it("defaults to target storage and requires an explicit owner for workspace storage", () => {
    const remote = { kind: "ssh" } as TargetTransport;
    expect(instructionQualityPolicySchema.parse({})).toEqual({ maxAgeDays: 30, storage: "target" });
    expect(instructionQualityPolicySchema.safeParse({ storage: "other" }).success).toBe(false);
    expect(resolveInstructionQualityStorage(remote, "/runtime")).toEqual({ transport: remote, stateRoot: "/runtime/.agentwheel" });
    expect(() => resolveInstructionQualityStorage(remote, "/runtime", { storage: "workspace" })).toThrow(/owning workspace/);
    const storage = resolveInstructionQualityStorage(remote, "/runtime", { storage: "workspace" }, "/workspace");
    expect(storage.transport.kind).toBe("local"); expect(storage.stateRoot).toBe("/workspace/.agentwheel");
  });

  it("binds a current assessment to the complete content and exact runtime identity", () => {
    expect(evaluateInstructionQuality(receipt, context, 30, now).status).toBe("current");
    expect(evaluateInstructionQuality(receipt, { ...context, contentHash: "c".repeat(64) }, 30, now).status).toBe("changed");
    expect(evaluateInstructionQuality(receipt, { ...context, complete: false }, 30, now).status).toBe("incomplete");
    for (const change of [{ adapter: "other" }, { installationType: "local" }, { targetFingerprint: "c".repeat(64) }]) {
      expect(evaluateInstructionQuality(receipt, { ...context, ...change }, 30, now).status).toBe("wrong-target");
    }
  });

  it("expires at the configured boundary and never accepts future or malformed dates", () => {
    expect(evaluateInstructionQuality(receipt, context, 1, now).status).toBe("stale");
    for (const assessedAt of ["2026-02-01T00:00:00Z", "2026-02-30T00:00:00Z", "invalid"]) {
      expect(evaluateInstructionQuality({ ...receipt, assessedAt }, context, 30, now).status).toBe("invalid");
    }
    expect(() => evaluateInstructionQuality(receipt, context, 0, now)).toThrow();
  });

  it("reports missing and negative assessments as warnings, never mutation instructions", () => {
    expect(evaluateInstructionQuality(undefined, context, 30, now)).toMatchObject({ status: "missing", warning: expect.any(String) });
    expect(evaluateInstructionQuality({ ...receipt, systemAccuracy: "needs-work" }, context, 30, now).status).toBe("needs-work");
    expect(evaluateInstructionQuality({ ...receipt, command: ["run"] }, context, 30, now).status).toBe("invalid");
  });

  it("partitions storage by target and installation type without using raw names as paths", () => {
    const path = instructionQualityReceiptPath("/state", context);
    expect(path).not.toBe(instructionQualityReceiptPath("/state", { ...context, installationType: "local" }));
    expect(path).not.toBe(instructionQualityReceiptPath("/state", { ...context, targetFingerprint: "c".repeat(64) }));
    expect(instructionQualityReceiptPath("/state", { ...context, adapter: "../../escape" })).toMatch(/^\/state\/instruction-quality\/[a-f0-9]{64}\.json$/);
  });

  it("reads only through transport without writing and warns on corrupt state", async () => {
    const writeJsonAtomic = vi.fn();
    const transport = { pathExists: vi.fn().mockResolvedValue(true), readFile: vi.fn().mockResolvedValue(JSON.stringify(receipt)), writeJsonAtomic } as unknown as TargetTransport;
    expect((await readInstructionQuality(transport, "/state", context, 30, now)).status).toBe("current");
    expect(writeJsonAtomic).not.toHaveBeenCalled();
    vi.mocked(transport.readFile).mockResolvedValue("{");
    expect((await readInstructionQuality(transport, "/state", context, 30, now)).status).toBe("invalid");
  });

  it("stores explicit valid evidence atomically and rejects wrong content without a write", async () => {
    const writeJsonAtomic = vi.fn().mockResolvedValue(undefined);
    const transport = { instructionHealthState: { write: writeJsonAtomic } } as unknown as TargetTransport;
    await expect(storeInstructionQuality(transport, "/state", context, { ...receipt, contentHash: "c".repeat(64) }, 30, now)).rejects.toThrow();
    expect(writeJsonAtomic).not.toHaveBeenCalled();
    const stored = await storeInstructionQuality(transport, "/state", context, receipt, 30, now);
    expect(writeJsonAtomic).toHaveBeenCalledWith("/state", "instruction-quality", stored.path.split("/").at(-1)!.slice(0, -5), receipt);
    expect(stored.report.status).toBe("current");
  });

  it("retains matching evidence for incomplete coverage without treating it as current approval", async () => {
    const writeJsonAtomic = vi.fn().mockResolvedValue(undefined);
    const transport = { instructionHealthState: { write: writeJsonAtomic } } as unknown as TargetTransport;
    const incomplete = { ...context, complete: false };
    const stored = await storeInstructionQuality(transport, "/state", incomplete, receipt, 30, now);
    expect(stored.report.status).toBe("incomplete");
    expect(writeJsonAtomic).toHaveBeenCalledOnce();
    await expect(storeInstructionQuality(transport, "/state", incomplete, { ...receipt, contentHash: "c".repeat(64) }, 30, now)).rejects.toThrow();
    expect(writeJsonAtomic).toHaveBeenCalledOnce();
  });
});
