import { expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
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

it("refuses an orphan version directory without invoking its executable", () => {
  const HOME = mkdtempSync(join(tmpdir(), "bootstrap-"));
  try {
    const script = readFileSync("scripts/bootstrap.sh", "utf8");
    const version = /^version=(.+)$/m.exec(script)![1]!;
    const dir = join(HOME, ".local/share/agentwheel-cli", version, "node_modules/.bin");
    mkdirSync(dir, { recursive: true });
    const marker = join(HOME, "marker");
    writeFileSync(marker, "untouched");
    writeFileSync(join(dir, "agentwheel"), '#!/bin/sh\necho ran > "$HOME/marker"\n', { mode: 0o700 });
    const result = spawnSync("bash", ["scripts/bootstrap.sh"],
      { env: { ...process.env, HOME }, encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Unverified installation");
    expect(readFileSync(marker, "utf8")).toBe("untouched");
  } finally {
    rmSync(HOME, { recursive: true, force: true });
  }
});

it("never falls back to PATH when an installed CLI loses execute permission", () => {
  const HOME = mkdtempSync(join(tmpdir(), "bootstrap-"));
  try {
    const script = readFileSync("scripts/bootstrap.sh", "utf8");
    const version = /^version=(.+)$/m.exec(script)![1]!;
    const installer = join(HOME, "bootstrap.sh");
    const digest = createHash("sha512").update("fixture").digest("base64");
    writeFileSync(installer, script.replace(/^integrity=.+$/m, "integrity='" + digest + "'"));
    const stub = (name: string, body: string) =>
      writeFileSync(join(HOME, name), "#!/bin/bash\nset -eu\n" + body, { mode: 0o700 });
    stub("curl", 'printf fixture > "${!#}"');
    stub("npm", [
      'dir="$3/node_modules/.bin"',
      'mkdir -p "$dir"',
      'printf "#!/bin/sh\\necho %s\\n" "$VERSION" > "$dir/agentwheel"',
      'chmod +x "$dir/agentwheel"',
    ].join("\n"));
    stub("agentwheel", 'echo fallback >> "$HOME/marker"\necho "$VERSION"');
    const marker = join(HOME, "marker");
    writeFileSync(marker, "untouched");
    const profile = join(HOME, "profile");
    const body = 'echo profile >> "$HOME/marker"';
    writeFileSync(profile, body);
    const run = (...args: string[]) => spawnSync("bash", [installer, ...args], {
      env: { ...process.env, HOME, PATH: HOME + ":" + process.env.PATH, VERSION: version },
      encoding: "utf8",
    });
    expect(run().stdout.trim()).toBe(version);
    expect(run().status).toBe(0);
    chmodSync(join(HOME, ".local/bin/agentwheel"), 0o600);
    const standalone = run();
    const chained = run("--profile", "example", profile, createHash("sha256").update(body).digest("hex"));
    expect(readFileSync(marker, "utf8")).toBe("untouched");
    for (const result of [standalone, chained]) {
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("not executable");
    }
  } finally {
    rmSync(HOME, { recursive: true, force: true });
  }
});
