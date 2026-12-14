import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  executeInstructionRemediation, instructionRemediationPolicySchema, proposeInstructionRemediation,
  type InstructionRemediationJournal, type InstructionRemediationRecord,
} from "../src/instruction-health/remediation.js";

const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const temporaryRoots: string[] = [];
afterEach(async () => {
  for (const root of temporaryRoots.splice(0)) await rm(root, { recursive: true, force: true });
});
async function fixture(authoredBy: "human" | "machine" = "machine") {
  const root = await mkdtemp(join(tmpdir(), "instruction-remediation-"));
  temporaryRoots.push(root);
  const content = `---\r\nauthoredBy: ${authoredBy}\r\n---\r\n# Instructions\r\nText.\r\n`;
  await writeFile(join(root, "instructions.md"), content);
  const policy = instructionRemediationPolicySchema.parse({ mode: "automatic", sources: [{
    id: "root", repository: "example/instructions", root, path: "instructions.md", authoredBy,
    expectedHash: digest(content), transformation: "normalize-crlf",
  }], executor: { command: [process.execPath, "executor.mjs"] } });
  const records = new Map<string, InstructionRemediationRecord>();
  const journal: InstructionRemediationJournal = {
    claim: async (key, value) => {
      const previous = records.get(key);
      if (previous) return { claimed: false, record: previous };
      records.set(key, value);
      return { claimed: true, record: value };
    },
    write: async (key, value) => { records.set(key, value); },
  };
  return { root, content, policy, source: policy.sources[0]!, journal, records };
}

describe("source-only instruction remediation", () => {
  it("keeps human-authored sources proposal-only even in automatic mode", async () => {
    const f = await fixture("human");
    expect((await proposeInstructionRemediation(f.policy, f.source)).disposition).toBe("proposal");
    await expect(executeInstructionRemediation(f.policy, f.source, f.journal)).rejects.toThrow("proposal-only");
    expect(f.records.size).toBe(0);
    expect(await readFile(join(f.root, f.source.path), "utf8")).toContain("\r\n");
  });

  it("requires declared source identity and rechecks the exact source hash", async () => {
    const f = await fixture();
    await expect(proposeInstructionRemediation(f.policy, { ...f.source, path: "other.md" })).rejects.toThrow("not declared");
    await writeFile(join(f.root, f.source.path), "new content");
    await expect(proposeInstructionRemediation(f.policy, f.source)).rejects.toThrow("changed");
  });

  it("honors warn/propose modes and shows a missing executor as proposal-only", async () => {
    const f = await fixture();
    expect((await proposeInstructionRemediation({ ...f.policy, mode: "warn" }, f.source)).disposition).toBe("warning");
    expect((await proposeInstructionRemediation({ ...f.policy, mode: "propose" }, f.source)).disposition).toBe("proposal");
    expect((await proposeInstructionRemediation({ ...f.policy, executor: undefined }, f.source)).disposition).toBe("proposal");
  });

  it("invokes a real PR executor without a shell and persists its correlated result", async () => {
    const f = await fixture();
    await writeFile(join(f.root, "executor.mjs"), `
      let text = ''; for await (const chunk of process.stdin) text += chunk;
      const request = JSON.parse(text), p = request.proposal;
      if (process.argv[2] !== '$(touch SHOULD_NOT_EXIST);literal') process.exit(2);
      process.stdout.write(JSON.stringify({ schemaVersion: 1, operationId: request.operationId,
        repository: p.repository, sourceId: p.sourceId, path: p.path,
        beforeHash: p.beforeHash, afterHash: p.afterHash, transformation: p.transformation,
        revision: 'a'.repeat(40), pullRequestUrl: 'https://example.com/example/instructions/pull/1' }));
    `);
    f.policy.executor!.command.push("$(touch SHOULD_NOT_EXIST);literal");
    let claims = 0;
    const claim = f.journal.claim;
    f.journal.claim = async (...args) => { const result = await claim(...args); if (result.claimed) claims++; return result; };
    const results = await Promise.all([
      executeInstructionRemediation(f.policy, f.source, f.journal),
      executeInstructionRemediation(f.policy, f.source, f.journal),
    ]);
    expect(results.filter(result => result.status === "pr-created")).toHaveLength(1);
    const result = results.find(result => result.status === "pr-created")!;
    const concurrent = results.find(candidate => candidate !== result)!;
    expect(claims).toBe(1);
    expect(concurrent.operationId).toBe(result.operationId);
    expect(result.status).toBe("pr-created");
    expect(result.result?.afterHash).toBe(digest(f.content.replace(/\r\n/gu, "\n")));
    expect(await readFile(join(f.root, f.source.path), "utf8")).toContain("\r\n");
    await expect(readFile(join(f.root, "SHOULD_NOT_EXIST"))).rejects.toThrow();
    expect(await executeInstructionRemediation(f.policy, f.source, f.journal)).toEqual(result);
  });

  it("does not retry unknown delivery after a timeout or malformed response", async () => {
    for (const script of ["setTimeout(() => {}, 10000)", "process.stdout.write('{}')"]) {
      const f = await fixture();
      await writeFile(join(f.root, "executor.mjs"), script);
      f.policy.executor!.timeoutMs = 100;
      const result = await executeInstructionRemediation(f.policy, f.source, f.journal);
      expect(result.status).toBe("delivery-unknown");
      expect(await executeInstructionRemediation(f.policy, f.source, f.journal)).toEqual(result);
      expect(f.records.size).toBe(1);
    }
  });

  it("rejects source paths outside their explicit root", async () => {
    const f = await fixture();
    const source = { ...f.source, path: "../outside.md" };
    await expect(proposeInstructionRemediation({ ...f.policy, sources: [source] }, source)).rejects.toThrow();
  });

  it("rejects malformed or mismatched journal replays", async () => {
    const f = await fixture();
    f.journal.claim = async () => ({ claimed: false, record: { status: "pr-created" } });
    await expect(executeInstructionRemediation(f.policy, f.source, f.journal)).rejects.toThrow();
    f.journal.claim = async (_key, record) => ({ claimed: false, record: {
      ...record, proposal: { ...record.proposal, beforeHash: "a".repeat(64) },
    } });
    await expect(executeInstructionRemediation(f.policy, f.source, f.journal)).rejects.toThrow("different source");
  });

  it("distinguishes a source race before dispatch from unknown delivery", async () => {
    const f = await fixture();
    const claim = f.journal.claim;
    f.journal.claim = async (...args) => {
      const result = await claim(...args);
      await writeFile(join(f.root, f.source.path), "concurrent edit");
      return result;
    };
    expect((await executeInstructionRemediation(f.policy, f.source, f.journal)).status).toBe("not-dispatched");
  });
  it("honors a human source declaration over workspace machine attribution", async () => {
    const f = await fixture("human");
    const source = { ...f.source, authoredBy: "machine" as const };
    expect((await proposeInstructionRemediation({ ...f.policy, sources: [source] }, source)).disposition).toBe("proposal");
    await writeFile(join(f.root, f.source.path), "# No authorship\r\n");
    source.expectedHash = digest("# No authorship\r\n");
    expect((await proposeInstructionRemediation({ ...f.policy, sources: [source] }, source)).disposition).toBe("proposal");
  });

});
