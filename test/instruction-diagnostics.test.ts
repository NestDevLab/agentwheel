import { describe, expect, it, vi } from "vitest";
import { inspectInstructionDiagnostics, remoteLinkPolicySchema } from "../src/instruction-health/diagnostics.js";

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
    const report = await inspectInstructionDiagnostics({ inputs: [{ id: "root", path: "/project/root.md", referenceBase: "/project",
      content: "[guide](guide.md#start) [old](old%20guide.md) [site](https://example.com)" }], pathExists });
    expect(report.findings).toEqual([expect.objectContaining({ code: "missing-reference", detail: "Missing local reference: /project/old guide.md" })]);
    expect(pathExists).toHaveBeenCalledWith("/project/guide.md");
    expect(pathExists).toHaveBeenCalledTimes(2);
    expect(report.unchecked).toContain("Remote URLs without an allowed host or a conclusive HEAD response, and non-file URI schemes, are unchecked.");
  });

  it("does not claim absence on access errors, missing home or incomplete skill inventories", async () => {
    const report = await inspectInstructionDiagnostics({ inputs: [{ id: "root", path: "/project/root.md",
      content: "[guide](guide.md) `~/policy.md` Use skill `review` and $build." }],
      pathExists: async () => { throw new Error("unavailable"); }, installedSkills: new Set(), skillsComplete: false });
    expect(report.findings).toEqual([]);
    expect(report.unchecked.length).toBe(4);
  });

  it("checks explicitly named skills only against a complete installed inventory", async () => {
    const report = await inspectInstructionDiagnostics({ inputs: [{ id: "root", path: "/project/root.md",
      content: "Use skill `review` and skill `build`. ```not a skill```\n\n```sh\n$hidden\n```" }],
      pathExists: async () => true, installedSkills: new Set(["review"]), skillsComplete: true });
    expect(report.findings).toEqual([expect.objectContaining({ code: "missing-skill", detail: "Explicitly referenced skill is not installed: build" })]);
  });

  it("does not mistake variables or literal Markdown examples for certain missing resources", async () => {
    const report = await inspectInstructionDiagnostics({ inputs: [{ id: "root", path: "/project/root.md",
      content: "Run `echo $project_root`. Example: `[guide](missing.md)` and ``[other](also-missing.md)``." }],
      pathExists: async () => false, installedSkills: new Set(), skillsComplete: true });
    expect(report.findings).toEqual([]);
    expect(report.unchecked).toContain("Dollar expressions may be shell variables or skills; ambiguous names are not checked.");
  });

  it("compares exact raw paragraphs without removing comments or surrounding whitespace", async () => {
    const content = "Keep the release checklist current and verify every required check before delivery.";
    const report = await inspectInstructionDiagnostics({ inputs: [
      { id: "one", path: "/project/one.md", content },
      { id: "two", path: "/project/two.md", content: ` ${content}` },
      { id: "three", path: "/project/three.md", content: `<!-- note -->${content}` },
    ], pathExists: async () => true });
    expect(report.findings).toEqual([]);
  });

  it("keeps a native read limit separate from an arbitrary local readability budget", async () => {
    const report = await inspectInstructionDiagnostics({ inputs: [], pathExists: async () => true,
      runtimeReadLimit: { label: "Project document budget", measuredBytes: 32769, maxBytes: 32768, certain: true } });
    expect(report.findings).toEqual([expect.objectContaining({ code: "runtime-read-limit", certain: true, severity: "warning" })]);
  });

  it("probes only explicitly allowed hosts with bounded credential-free HEAD requests", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async url => new Response(null, { status: String(url).includes("/gone") ? 410 : 200 }));
    const report = await inspectInstructionDiagnostics({ inputs: [{ id: "root", path: "/project/root.md",
      content: "[gone](https://allowed.example/gone?private=value) [ok](https://allowed.example/ok) [other](https://other.example/gone) [credentials](https://user:password@allowed.example/gone)" }],
      pathExists: async () => true, fetch,
      remoteLinks: remoteLinkPolicySchema.parse({ allowedHosts: ["allowed.example"] }) });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenCalledWith("https://allowed.example/gone?private=value", expect.objectContaining({ method: "HEAD", redirect: "manual", credentials: "omit", signal: expect.any(AbortSignal) }));
    expect(report.findings).toEqual([expect.objectContaining({ code: "missing-remote-link", detail: "Remote link returned 404 or 410: https://allowed.example/gone" })]);
    expect(JSON.stringify(report)).not.toContain("private=value");
    expect(JSON.stringify(report)).not.toContain("password");
  });

  it("keeps redirects, HEAD rejection and network failures unknown instead of reporting missing links", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async url => {
      if (String(url).endsWith("/network")) throw new Error("Unavailable");
      return new Response(null, { status: String(url).endsWith("/redirect") ? 302 : 405 });
    });
    const report = await inspectInstructionDiagnostics({ inputs: [{ id: "root", path: "/project/root.md",
      content: "[redirect](https://allowed.example/redirect) [method](https://allowed.example/method) [network](https://allowed.example/network)" }],
      pathExists: async () => true, fetch,
      remoteLinks: remoteLinkPolicySchema.parse({ allowedHosts: ["allowed.example"] }) });
    expect(report.findings).toEqual([]);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(report.unchecked.length).toBeGreaterThan(0);
  });

  it("enforces the request cap and does no remote work by default", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(null, { status: 404 }));
    const inputs = [{ id: "root", path: "/project/root.md", content: "[one](https://allowed.example/one) [two](https://allowed.example/two)" }];
    await inspectInstructionDiagnostics({ inputs, pathExists: async () => true, fetch });
    expect(fetch).not.toHaveBeenCalled();
    const report = await inspectInstructionDiagnostics({ inputs, pathExists: async () => true, fetch,
      remoteLinks: remoteLinkPolicySchema.parse({ allowedHosts: ["allowed.example"], maxRequests: 1 }) });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(report.unchecked).toContain("Remote link request limit reached; remaining URLs are unchecked.");
  });
  it("excludes slash commands and placeholders instead of claiming files are missing", async () => {
    const pathExists = vi.fn(async () => false);
    const report = await inspectInstructionDiagnostics({ inputs: [{ id: "root", path: "/project/AGENTS.md", referenceBase: "/project",
      content: "Run `/goal` and `/self-improve`. See `roles/<name>/AGENTS.md`, `${ROOT}/policy.md`, `/base/{role}/AGENTS.md` and `roles/*/AGENTS.md`." }], pathExists });
    expect(pathExists).not.toHaveBeenCalled(); expect(report.findings).toEqual([]);
    expect(report.unchecked).toContain("Slash command mentions are not filesystem references.");
    expect(report.unchecked).toContain("Template and placeholder references are unchecked.");
  });

  it("does not infer a relative base from an installed path or a root mentioned in prose", async () => {
    const pathExists = vi.fn(async () => false);
    const report = await inspectInstructionDiagnostics({ inputs: [{ id: "fragment", path: "/installed/AGENTS.md",
      content: "Paths refer to repository root /source/repository. Read [guide](docs/guide.md) and `roles/reviewer/AGENTS.md`." }], pathExists });
    expect(pathExists).not.toHaveBeenCalled(); expect(report.findings).toEqual([]);
    expect(report.unchecked).toContain("Relative references without an authoritative base are unchecked.");
  });

  it("still checks concrete absolute and home references without guessing a relative root", async () => {
    const pathExists = vi.fn(async () => false);
    const report = await inspectInstructionDiagnostics({ inputs: [{ id: "root", path: "/installed/AGENTS.md",
      content: "See `/project/policy.md` and `~/rules.md`." }], pathExists, homeRoot: "/home/example" });
    expect(pathExists).toHaveBeenCalledWith("/project/policy.md"); expect(pathExists).toHaveBeenCalledWith("/home/example/rules.md");
    expect(report.findings).toHaveLength(2); expect(report.findings.every((finding) => finding.certain)).toBe(true);
  });

  it("keeps relative bases and encoded slash commands unchecked", async () => {
    const pathExists = vi.fn(async () => false);
    const report = await inspectInstructionDiagnostics({ inputs: [{ id: "root", path: "/project/AGENTS.md", referenceBase: "../other",
      content: "[goal](/goal#section) [improve](/%73elf-improve) [guide](docs/guide.md)" }], pathExists });
    expect(pathExists).not.toHaveBeenCalled(); expect(report.findings).toEqual([]);
    expect(report.unchecked).toContain("Slash command mentions are not filesystem references.");
    expect(report.unchecked).toContain("Relative references without an authoritative base are unchecked.");
  });

});
