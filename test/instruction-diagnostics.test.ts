import { describe, expect, it, vi } from "vitest";
import { inspectInstructionDiagnostics } from "../src/instruction-health/diagnostics.js";

describe("deterministic instruction diagnostics", () => {
  it("reports exact duplicate paragraphs across distinct sources without suggesting semantic deletion", async () => {
    const content = "Keep the release checklist current and verify every required check before delivery.";
    const report = await inspectInstructionDiagnostics({ inputs: [
      { id: "one", path: "/project/one.md", content }, { id: "two", path: "/project/two.md", content },
    ], pathExists: async () => true });
    expect(report.findings).toEqual([expect.objectContaining({ code: "duplicate-text", sources: ["one", "two"] })]);
    expect(report.findings[0]!.detail).not.toContain(content);
  });

  it("resolves local links from each source using the supplied target transport", async () => {
    const pathExists = vi.fn(async (path: string) => path === "/project/guide.md");
    const report = await inspectInstructionDiagnostics({ inputs: [{ id: "root", path: "/project/root.md",
      content: "[guide](guide.md#start) [old](old%20guide.md) [site](https://example.com)" }], pathExists });
    expect(report.findings).toEqual([expect.objectContaining({ code: "missing-reference", detail: "Missing local reference: /project/old guide.md" })]);
    expect(pathExists).toHaveBeenCalledWith("/project/guide.md");
    expect(pathExists).toHaveBeenCalledTimes(2);
    expect(report.unchecked).toContain("Remote URLs and non-file URI schemes are not fetched.");
  });

  it("does not claim absence on access errors, missing home or incomplete skill inventories", async () => {
    const report = await inspectInstructionDiagnostics({ inputs: [{ id: "root", path: "/project/root.md",
      content: "[guide](guide.md) `~/policy.md` Use skill `review` and $build." }],
      pathExists: async () => { throw new Error("unavailable"); }, installedSkills: new Set(), skillsComplete: false });
    expect(report.findings).toEqual([]);
    expect(report.unchecked.length).toBe(3);
  });

  it("checks explicitly named skills only against a complete installed inventory", async () => {
    const report = await inspectInstructionDiagnostics({ inputs: [{ id: "root", path: "/project/root.md",
      content: "Use skill `review` and $build. ```not a skill```\n\n```sh\n$hidden\n```" }],
      pathExists: async () => true, installedSkills: new Set(["review"]), skillsComplete: true });
    expect(report.findings).toEqual([expect.objectContaining({ code: "missing-skill", detail: "Explicitly referenced skill is not installed: build" })]);
  });

  it("keeps a native read limit separate from an arbitrary local readability budget", async () => {
    const report = await inspectInstructionDiagnostics({ inputs: [], pathExists: async () => true,
      runtimeReadLimit: { label: "Project document budget", measuredBytes: 32769, maxBytes: 32768, certain: true } });
    expect(report.findings).toEqual([expect.objectContaining({ code: "runtime-read-limit", certain: true, severity: "warning" })]);
  });
});
