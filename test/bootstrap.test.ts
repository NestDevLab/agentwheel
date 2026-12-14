import { expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

it("rejects a changed profile and preserves an unmanaged executable", () => {
  const HOME = mkdtempSync(join(tmpdir(), "bootstrap-"));
  try {
    const file = join(HOME, "profile");
    const bin = join(HOME, ".local/bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(file, "echo ran");
    writeFileSync(join(bin, "agentwheel"), "keep");
    const run = (digest: string) => spawnSync("bash",
      ["scripts/bootstrap.sh", "--profile", "example", file, digest],
      { env: { ...process.env, HOME }, encoding: "utf8" });
    expect(run("0".repeat(64)).stderr).toContain("digest mismatch");
    expect(run(createHash("sha256").update("echo ran").digest("hex")).stderr).toContain("unmanaged");
    expect(readFileSync(join(bin, "agentwheel"), "utf8")).toBe("keep");
    execFileSync("bash", ["-n", "scripts/bootstrap.sh"]);
  } finally {
    rmSync(HOME, { recursive: true, force: true });
  }
});
