import { execFile } from "./helpers/child-process.js";
import { chmod, mkdtemp, mkdir, readFile, readdir, readlink, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { beforeAll } from "./helpers/process-scope.js";
import { ensureCliBuild } from "./helpers/ensure-cli-build.js";
import { stateKeyFor } from "../src/install/paths.js";
import { workspaceOwnerForRoot } from "../src/lifecycle/ownership.js";
import { computeTargetFingerprint } from "../src/model/graph-lock.js";
import { commandGovernance } from "../src/mutation/commands.js";
import { mutationReceiptDigest } from "../src/mutation/receipts.js";

const execFileAsync = promisify(execFile);
const tempRoots: string[] = [];
const cli = join(process.cwd(), "dist", "index.js");
let cliHome: string;

beforeAll(async () => {
  cliHome = await mkdtemp(join(tmpdir(), "agentwheel-cli-home-"));
  await ensureCliBuild(cli);
}, 90_000);

afterEach(async () => {
  await Promise.all(tempRoots.map((path) => rm(path, { recursive: true, force: true })));
  tempRoots.length = 0;
  await cleanCliHomeState();
});

afterAll(async () => {
  if (cliHome) await rm(cliHome, { recursive: true, force: true });
});

describe("CLI verb redesign", () => {
  it("keeps the governance classifier synchronized with every registered CLI leaf", async () => {
    const observed = await registeredCliLeafPaths();
    observed.add("sync"); // Hidden compatibility shim is intentionally absent from Commander help.
    expect([...observed].sort()).toEqual(Object.keys(commandGovernance).sort());
  }, 60_000);

  it("previews and applies Git cache pruning", async () => {
    const workspace = await tempRoot();
    const cacheRoot = join(workspace, ".agentwheel", "cache");
    const checkout = join(cacheRoot, "github.com-example-pack");
    const snapshots = ["aaaaaaaaaaaa", "bbbbbbbbbbbb", "cccccccccccc"].map(
      (commit) => join(cacheRoot, `github.com-example-pack-${commit}`),
    );
    await mkdir(join(checkout, ".git"), { recursive: true });
    for (const [index, snapshot] of snapshots.entries()) {
      await mkdir(snapshot, { recursive: true });
      const timestamp = new Date(Date.UTC(2020, 0, index + 1));
      await utimes(snapshot, timestamp, timestamp);
    }

    const preview = await runCli(["cache", "prune", "--target-root", workspace, "--keep", "1"]);
    expect(preview.stdout).toContain("Would remove");
    expect(preview.stdout).toContain("Preview: 2 snapshots; retained 1.");
    await expect(stat(snapshots[0])).resolves.toBeTruthy();

    const apply = await runCli(["cache", "prune", "--target-root", workspace, "--keep", "1", "--apply"]);
    expect(apply.stdout).toContain("Removed");
    expect(apply.stdout).toContain("Pruned: 2 snapshots; retained 1.");
    await expect(stat(snapshots[0])).rejects.toThrow();
    await expect(stat(snapshots[2])).resolves.toBeTruthy();
  });

  it("drafts a registry publish submission from a GitHub URL without writing workspace state", async () => {
    const { stdout } = await runCli([
      "registry",
      "publish",
      "https://github.com/Owner/Agent-Pack",
      "--description",
      "Reusable rules and skills for coding agents.",
      "--tag",
      "agents,skills",
    ]);

    expect(stdout).toContain("Draft registry entry:");
    expect(stdout).toContain('"name": "agent-pack"');
    expect(stdout).toContain('"source": "github:Owner/Agent-Pack"');
    expect(stdout).toContain("agentwheel install github:Owner/Agent-Pack --adapter codex --local --dry-run");
    expect(stdout).toContain("https://github.com/NestDevLab/agentwheel-registry/issues/new");
    await expect(stat(join(cliHome, ".agentwheel"))).rejects.toThrow();
  });

  it("doctor suggests the Copilot user companion skill install without writing files", async () => {
    const { stdout } = await runCli(["doctor", "--adapter", "copilot", "--user"]);

    expect(stdout).toContain("Agentwheel companion skill: missing");
    expect(stdout).toContain("agentwheel install github:NestDevLab/agentwheel --adapter copilot --user --skill agentwheel --dry-run");
    expect(stdout).toContain("agentwheel install github:NestDevLab/agentwheel --adapter copilot --user --skill agentwheel");
    await expect(stat(join(cliHome, ".copilot"))).rejects.toThrow();
  });

  it("doctor detects an installed Copilot user companion skill", async () => {
    await mkdir(join(cliHome, ".copilot", "skills", "agentwheel"), { recursive: true });
    await writeFile(join(cliHome, ".copilot", "skills", "agentwheel", "SKILL.md"), "# Agentwheel\n", "utf8");

    const { stdout } = await runCli(["doctor", "--adapter", "copilot", "--user"]);

    expect(stdout).toContain("Agentwheel companion skill: installed");
    expect(stdout).not.toContain("Suggested commands:");
  });

  it("doctor reports explicit Syncwheel skill status as JSON without writing files", async () => {
    const root = await tempRoot();
    await mkdir(join(root, ".syncwheel"), { recursive: true });
    await writeFile(join(root, ".syncwheel", "manifest.json"), "{}\n", "utf8");

    const { stdout } = await runCli([
      "doctor",
      "--adapter",
      "codex",
      "--target-root",
      root,
      "--skill",
      "syncwheel",
      "--source",
      "github:NestDevLab/syncwheel",
      "--json",
    ]);
    const report = JSON.parse(stdout);

    expect(report.adapter).toBe("codex");
    expect(report.installationType).toBe("local");
    expect(report.skills).toHaveLength(1);
    expect(report.skills[0]).toMatchObject({
      name: "syncwheel",
      source: "github:NestDevLab/syncwheel",
      status: "missing",
      managed: false,
      present: false,
    });
    expect(report.skills[0].suggestedCommands.dryRun).toContain("agentwheel install github:NestDevLab/syncwheel --adapter codex");
    expect(report.skills[0].suggestedCommands.dryRun).toContain(`--target-root ${root}`);
    expect(report.skills[0].suggestedCommands.dryRun).toContain("--skill syncwheel --dry-run");
    await expect(stat(join(root, ".agents"))).rejects.toThrow();
  });

  it("doctor suggests Syncwheel skill automatically inside Syncwheel-managed workspaces", async () => {
    const root = await tempRoot();
    await mkdir(join(root, ".syncwheel"), { recursive: true });
    await writeFile(join(root, ".syncwheel", "manifest.json"), "{}\n", "utf8");

    const { stdout } = await runCli(["doctor", "--adapter", "codex", "--target-root", root]);

    expect(stdout).toContain("Agentwheel companion skill: missing");
    expect(stdout).toContain("Syncwheel skill: missing");
    expect(stdout).toContain(`agentwheel install github:NestDevLab/syncwheel --adapter codex --target-root ${root}`);
  });

  it("ensures a new source with install <source> and hides the sync shim from top-level help", async () => {
    const root = await tempRoot();
    const source = await packageFixture("ensure");
    const { stdout } = await runCli(["install", source, "--adapter", "codex", "--installation-type", "local", "--target-root", root]);

    expect(stdout).toContain("Applied codex");
    expect(await readFile(join(root, "AGENTS.md"), "utf8")).toContain("ensure");
    const config = JSON.parse(await readFile(join(root, ".agentwheel", "config.json"), "utf8"));
    expect(config.packages[0].source).toBe(source);

    const help = await runCli(["--help"]);
    expect(help.stdout).toContain("install [options] [name-or-source]");
    expect(help.stdout).not.toContain(" sync ");
  });

  it("previews one exact MCP retirement through an explicit agent state key", async () => {
    const workspace = await tempRoot("agentwheel-mcp-retire-workspace-");
    const source = await tempRoot("agentwheel-mcp-retire-source-");
    await mkdir(join(source, "mcp"), { recursive: true });
    const legacyServer = {
      command: "legacy-amf",
      args: ["--stdio"],
      env: { HANDOFF_DIR: "/etc/legacy-amf" },
    };
    await writeFile(join(source, "mcp", "legacy.json"), `${JSON.stringify({
      mcpServers: { "amf-interactive-recall": legacyServer },
    }, null, 2)}\n`, "utf8");
    await writeFile(join(source, "openpack.json"), `${JSON.stringify({
      schemaVersion: 2,
      name: "fixture/mcp-retirement",
      version: "1.0.0",
      provides: [{ type: "mcp", path: "mcp" }],
    }, null, 2)}\n`, "utf8");
    await mkdir(join(workspace, ".agentwheel"), { recursive: true });
    await writeFile(join(workspace, ".agentwheel", "config.json"), `${JSON.stringify({
      schemaVersion: 1,
      packages: [{
        name: "legacy-mcp",
        source,
        driver: "local",
        adapter: "claude",
        installationType: "local",
        mode: "pinned",
        select: ["mcp/legacy.json"],
      }],
      registry: {},
      profiles: {},
      agents: {
        legacy: {
          adapter: "claude",
          root: workspace,
          transport: "local",
          installationType: "local",
          stateKey: "claude.local.legacy-fixture",
        },
      },
    }, null, 2)}\n`, "utf8");
    const configPath = join(workspace, ".mcp.json");
    await writeFile(configPath, `${JSON.stringify({
      keep: true,
      mcpServers: {
        amf: { command: "canonical-amf" },
        "amf-interactive-recall": legacyServer,
      },
    }, null, 2)}\n`, "utf8");
    await writeFile(join(workspace, ".agentwheel", "claude.local.foreign-fixture.install-manifest.json"), `${JSON.stringify({
      version: 2,
      adapter: "claude",
      installationType: "local",
      stateKey: "claude.local.foreign-fixture",
      targetRoot: workspace,
      generatedAt: "2026-08-30T00:00:00.000Z",
      revision: "foreign-fixture-revision",
      entries: [{
        path: ".mcp.json",
        artifactType: "mcp",
        artifactName: "foreign.json",
        installName: "foreign.json",
        dependencyRole: "root",
        owners: ["foreign-package"],
        refCount: 1,
        workspaceOwner: "workspace-root:/foreign-workspace",
        kind: "file",
        hash: "a".repeat(64),
        sourceHash: "b".repeat(64),
        updatedAt: "2026-08-30T00:00:00.000Z",
        channel: "managed",
        mergeStrategy: "json-deep",
      }],
    }, null, 2)}\n`, "utf8");
    const before = await readFile(configPath, "utf8");

    const { stdout } = await runCli([
      "mcp", "retire", "legacy-mcp", "--agent", "legacy", "--dry-run", "--json",
    ], { cwd: workspace });
    const plan = JSON.parse(stdout);
    expect(plan).toMatchObject({
      adapter: "claude",
      stateKey: "claude.local.legacy-fixture",
      targetRoot: workspace,
      hasBlockingChanges: false,
      operations: [{ action: "remove", artifactName: "legacy.json", exactMergeRemoval: true }],
    });
    expect(await readFile(configPath, "utf8")).toBe(before);
  });

  it("updates one focused MCP artifact while preserving sibling package state", async () => {
    const workspace = await tempRoot("agentwheel-focused-mcp-workspace-");
    const source = await tempRoot("agentwheel-focused-mcp-source-");
    const unrelated = await namedSkillPackageFixture("fixture/unrelated", "unrelated", "unrelated-v1");
    await mkdir(join(source, "mcp"), { recursive: true });
    await mkdir(join(source, "skills", "sibling"), { recursive: true });
    const writeMcp = async (command: string) => writeFile(join(source, "mcp", "focused.json"), `${JSON.stringify({
      mcpServers: { focused: { command } },
    }, null, 2)}\n`, "utf8");
    const writeSibling = async (version: string) => writeFile(join(source, "skills", "sibling", "SKILL.md"), [
      "---",
      "name: sibling",
      `description: Focused artifact sibling ${version}.`,
      "---",
      "",
      `# ${version}`,
      "",
    ].join("\n"), "utf8");
    await writeMcp("focused-v1");
    await writeSibling("sibling-v1");
    await writeFile(join(source, "openpack.json"), `${JSON.stringify({
      schemaVersion: 2,
      name: "fixture/focused-mcp",
      version: "1.0.0",
      provides: [
        { type: "mcp", path: "mcp" },
        { type: "skills", path: "skills" },
      ],
    }, null, 2)}\n`, "utf8");
    await mkdir(join(workspace, ".agentwheel"), { recursive: true });
    await writeFile(join(workspace, ".agentwheel", "config.json"), `${JSON.stringify({
      schemaVersion: 1,
      packages: [{
        name: "focused-pack",
        source,
        driver: "local",
        adapter: "codex",
        installationType: "local",
        mode: "tracking",
        select: ["mcp/focused.json", "skills/sibling"],
      }, {
        name: "unrelated-pack",
        source: unrelated,
        driver: "local",
        adapter: "codex",
        installationType: "local",
        mode: "tracking",
        select: ["skills/unrelated"],
      }],
      registry: {},
      profiles: {},
      agents: {
        runtime: {
          adapter: "codex",
          root: workspace,
          transport: "local",
          installationType: "local",
        },
      },
    }, null, 2)}\n`, "utf8");

    await runCli(["install", "--agent", "runtime"], { cwd: workspace });
    const [lockPath] = (await filesBelow(join(workspace, ".agentwheel", "locks")))
      .filter((path) => path.endsWith(".graph-lock.json"));
    const lockBefore = await readTestGraphLock(workspace);
    const unrelatedRoot = lockBefore.canonical.roots.find((root) => root.rootId === "unrelated-pack")!;
    const unrelatedNode = lockBefore.canonical.nodes.find((node) => node.id === unrelatedRoot.graphNodeId)!;
    // A prior focused update moved the root pointer but left another revision owned by that workspace.
    const historicalNode = {
      ...unrelatedNode,
      id: "fixture/unrelated@0.9.0+historical",
      version: "0.9.0",
      requiredBy: [...unrelatedNode.requiredBy],
    };
    const retiredNode = { ...historicalNode, id: "fixture/unrelated@0.8.0+retired", version: "0.8.0", requiredBy: ["workspace:unconfigured"] };
    const historicalEdge = {
      from: historicalNode.id,
      to: unrelatedNode.id,
      alias: "shared",
      source: unrelatedRoot.source,
      normalizedSource: unrelatedRoot.normalizedSource,
      mode: "tracking",
      optional: false,
      selected: [],
    };
    unrelatedNode.requiredBy.push(historicalNode.id);
    lockBefore.canonical.nodes.push(historicalNode, retiredNode);
    lockBefore.canonical.edges.push(historicalEdge);
    await writeFile(lockPath!, `${JSON.stringify(lockBefore, null, 2)}\n`, "utf8");
    const skillPath = join(workspace, ".agents", "skills", "sibling", "SKILL.md");
    expect(await readFile(skillPath, "utf8")).toContain("# sibling-v1");

    await writeMcp("focused-v2");
    await writeSibling("sibling-v2");
    const update = await runCli([
      "update", "focused-pack", "--agent", "runtime", "--only-source", "--artifact", "mcp/focused.json",
    ], { cwd: workspace });

    expect(update.stdout).toContain("UPDATE   MANAGED  mcp/focused.json");
    expect(update.stdout).toContain("KEEP     MANAGED  skills/sibling");
    expect(await readFile(join(workspace, ".codex", "config.toml"), "utf8")).toContain("focused-v2");
    expect(await readFile(skillPath, "utf8")).toContain("# sibling-v1");
    const lockAfter = await readTestGraphLock(workspace);
    expect(lockAfter.canonical.nodes).toContainEqual(historicalNode);
    expect(lockAfter.canonical.nodes.some((node) => node.id === retiredNode.id)).toBe(false);
    expect(lockAfter.canonical.edges).toContainEqual(historicalEdge);
  });

  it("uses verified native storage for a Codex concurrency handoff without changing fleet source", async () => {
    const owner = await tempRoot(), source = await tempRoot(), bin = await tempRoot();
    await Promise.all([".agentwheel", ".syncwheel", "config"].map(path => mkdir(join(owner, path))));
    const declaration = "config/codex-user-settings.json";
    await writeFile(join(owner, declaration), '{"maxConcurrentSubagents":8}');
    await writeFile(join(owner, ".syncwheel/manifest.json"), "{}");
    await writeFile(join(owner, ".agentwheel/config.json"), JSON.stringify({
      schemaVersion: 4, fleetId: "codex-maintenance",
      packages: [{ name: "fixture", source: owner, driver: "local", adapter: "codex", mode: "pinned" }],
      mutationPolicy: { reason: "required", journal: "required", revisioning: { mode: "commit-after-verify",
        allowNoCommitOverride: false, reasonInCommit: "full", provider: { kind: "git", id: "git", protocolVersion: 1 } } },
    }));
    await git(owner, ["init", "-b", "main"]);
    await git(owner, ["config", "user.name", "Fixture"]);
    await git(owner, ["config", "user.email", "fixture@example.invalid"]);
    await git(owner, ["add", "."]);
    await git(owner, ["commit", "-qm", "Fixture fleet"]);
    const revision = (await execFileAsync("git", ["-C", owner, "rev-parse", "HEAD"])).stdout.trim();
    const beforeIndex = await readFile(join(owner, ".git/index"));
    await git(source, ["clone", "--no-hardlinks", owner, "."]);
    await git(source, ["config", "user.name", "Fixture"]);
    await git(source, ["config", "user.email", "fixture@example.invalid"]);
    await runCli(["fleet", "register", "codex-maintenance", "--root", owner, "--required-package", "fixture"]);
    const configPath = join(cliHome, ".codex/config.toml");
    const shim = join(bin, "codex");
    await writeFile(shim, `#!${process.execPath}
const readline = require("node:readline");
readline.createInterface({input: process.stdin}).on("line", line => {
  const {id, method} = JSON.parse(line);
  if (method === "config/batchWrite") process.exit(89);
  if (id) console.log(JSON.stringify({id, result: method === "config/read" ? {
    layers: [{ name: {type:"user", file:${JSON.stringify(configPath)}}, version:"fixture",
      config:{ agents:{ max_concurrent_threads_per_session:8 } } }]
  } : {}}));
});
`);
    await chmod(shim, 0o700);
    const opts = { cwd: owner, env: { PATH: `${bin}:${process.env.PATH}` } };
    const scope = ["codex-subagents", "--fleet", "codex-maintenance"];
    const binding = ["--maintenance-source", source, "--maintenance-revision", revision];
    const plan = JSON.parse((await runCli([...binding, ...scope], opts)).stdout);
    const apply = [...scope, "--apply", "--plan-digest", plan.digest, "--reason", "Verify handoff"];
    await expect(runCli(apply, opts)).rejects.toMatchObject({ stderr: expect.stringContaining("refuses a tracked .syncwheel/manifest.json") });
    expect(JSON.parse((await runCli([...binding, ...apply], opts)).stdout).applied).toBe(false);
    expect((await execFileAsync("git", ["-C", owner, "rev-parse", "HEAD"])).stdout.trim()).toBe(revision);
    expect(await readFile(join(owner, ".git/index"))).toEqual(beforeIndex);

    await git(source, ["rm", declaration]);
    await writeFile(join(source, ".gitignore"), declaration + "\n");
    await git(source, ["add", ".gitignore"]);
    await git(source, ["commit", "-qm", "Fixture without a tracked declaration"]);
    await mkdir(join(source, "config"), { recursive: true });
    await writeFile(join(source, declaration), '{"maxConcurrentSubagents":8}');
    const ignoredRevision = (await execFileAsync("git", ["-C", source, "rev-parse", "HEAD"])).stdout.trim();
    await expect(runCli(["--maintenance-source", source, "--maintenance-revision", ignoredRevision, ...scope], opts))
      .rejects.toMatchObject({ stderr: expect.stringContaining("absent from the reviewed maintenance revision") });
  }, 30_000);

  // This fixture runs multiple real CLI invocations and disposable Git checkouts.
  it.each([false, true, "foreign" as const])("focuses native maintenance plan/install on a pinned rule without updating sibling skills (coOwned=%s)", async (coOwned) => {
    const owner = await tempRoot(), source = await tempRoot(), runtime = await tempRoot();
    const pack = await tempRoot();
    await mkdir(join(pack, "rules"), { recursive: true });
    await mkdir(join(pack, "skills", "sibling"), { recursive: true });
    const rule = join(pack, "rules", "focus.md"), sibling = join(pack, "skills", "sibling", "SKILL.md");
    await writeFile(rule, "Rule v1\n");
    await writeFile(sibling, "---\nname: sibling\ndescription: Sibling fixture.\n---\nSibling v1\n");
    await writeFile(join(pack, "openpack.json"), JSON.stringify({ schemaVersion: 2, name: "fixture/focus",
      version: "1.0.0", provides: [{ type: "rules", path: "rules" }, { type: "skills", path: "skills" }] }));
    await mkdir(join(owner, ".agentwheel"));
    const configPath = join(owner, ".agentwheel", "config.json");
    const config = { schemaVersion: 4, fleetId: "focused-maintenance", packages: [{ name: "focus", source: pack,
      driver: "local", adapter: "claude", mode: "pinned", select: ["rules/focus.md", "skills/sibling"] }, ...(coOwned ? [{ name: "co-owner", source: pack, driver: "local", adapter: "claude", mode: "pinned", select: ["rules/focus.md"] }] : [])],
      agents: { runtime: { adapter: "claude", root: runtime, transport: "local", installationType: "local" } } };
    await writeFile(configPath, JSON.stringify(config));
    await git(owner, ["init", "-b", "main"]);
    await git(owner, ["config", "user.name", "Fixture"]);
    await git(owner, ["config", "user.email", "fixture@example.invalid"]);
    await git(owner, ["add", "."]); await git(owner, ["commit", "-qm", "fixture base"]);
    await runCli(["fleet", "register", "focused-maintenance", "--root", owner, "--required-package", "focus"]);
    await runCli(["install", "--fleet", "focused-maintenance", "--agent", "runtime"]);
    let versionedCoOwner: string | undefined;
    if (coOwned) {
      const manifestPath = (await filesBelow(join(runtime, ".agentwheel"))).find(path => path.endsWith(".install-manifest.json"))!;
      const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
      const entry = manifest.entries.find((item: { artifactName: string }) => item.artifactName === "focus.md");
      // Model an existing legacy claim using a real, already-resolved graph node.
      versionedCoOwner = entry.graphNodeId;
      if (coOwned === "foreign") entry.workspaceOwner = "workspace-root:/foreign-fixture-owner";
      entry.owners.push(versionedCoOwner);
      entry.refCount = entry.owners.length;
      await writeFile(manifestPath, JSON.stringify(manifest));
    }
    const policy = { reason: "required", journal: "required", revisioning: { mode: "commit-after-verify",
      allowNoCommitOverride: false, reasonInCommit: "full", provider: { kind: "command", id: "forbidden",
        command: ["/never/execute"], executableSha256: "a".repeat(64), trustBoundary: "entrypoint", protocolVersion: 1 } } };
    await writeFile(configPath, JSON.stringify({ ...config, mutationPolicy: policy }));
    await git(owner, ["add", "."]); await git(owner, ["commit", "-qm", "guarded owner"]);
    await git(source, ["clone", "--no-hardlinks", owner, "."]);
    await git(source, ["config", "user.name", "Fixture"]);
    await git(source, ["config", "user.email", "fixture@example.invalid"]);
    const native = JSON.parse(await readFile(join(source, ".agentwheel/config.json"), "utf8"));
    native.mutationPolicy.revisioning.provider = { kind: "git", id: "git", protocolVersion: 1 };
    await writeFile(join(source, ".agentwheel/config.json"), JSON.stringify(native));
    await git(source, ["add", "."]); await git(source, ["commit", "-qm", "native source"]);
    const revision = (await execFileAsync("git", ["-C", source, "rev-parse", "HEAD"])).stdout.trim();
    const beforeHead = (await execFileAsync("git", ["-C", owner, "rev-parse", "HEAD"])).stdout;
    const beforeIndex = await readFile(join(owner, ".git/index"));
    const beforeConfig = await readFile(configPath);
    const siblingPath = join(runtime, ".claude/skills/sibling/SKILL.md"), rulePath = join(runtime, ".claude/rules/focus.md");
    const beforeSibling = await readFile(siblingPath);
    const beforeRule = await readFile(rulePath);
    await writeFile(join(owner, ".git/hooks/pre-commit"), "#!/bin/sh\nexit 89\n");
    await chmod(join(owner, ".git/hooks/pre-commit"), 0o700);
    await writeFile(rule, "Rule v2\n"); await writeFile(sibling, "---\nname: sibling\ndescription: Sibling fixture.\n---\nSibling v2\n");
    const binding = ["--maintenance-source", source, "--maintenance-revision", revision, "--reason", "Update one reviewed rule"];
    const scope = ["focus", "--fleet", "focused-maintenance", "--agent", "runtime", "--only-source", "--artifact", "rules/focus.md"];
    if (coOwned === "foreign") {
      const foreignPlan = JSON.parse((await runCli([...binding, "plan", ...scope, "--json"])).stdout);
      expect(foreignPlan.targets[0].summary).toMatchObject({ update: 0, remove: 0, conflict: 0 });
      const foreignRule = foreignPlan.targets[0].operations.find((op: { artifactName: string }) => op.artifactName === "focus.md");
      expect(foreignRule).toMatchObject({ action: "keep", reason: expect.stringContaining("foreign artifact owned by") });
      await runCli([...binding, "install", ...scope]);
      const manifests = await Promise.all((await filesBelow(join(runtime, ".agentwheel"))).filter(path => path.endsWith(".install-manifest.json")).map(async path => JSON.parse(await readFile(path, "utf8"))));
      const foreignEntry = manifests.flatMap(manifest => manifest.entries).find(entry => entry.artifactName === "focus.md");
      expect(foreignEntry.workspaceOwner).toBe("workspace-root:/foreign-fixture-owner");
      expect(foreignEntry.owners).toEqual(expect.arrayContaining(["workspace:co-owner", versionedCoOwner]));
      expect(await readFile(rulePath)).toEqual(beforeRule);
      expect(await readFile(siblingPath)).toEqual(beforeSibling);
      expect((await execFileAsync("git", ["-C", owner, "rev-parse", "HEAD"])).stdout).toBe(beforeHead);
      expect(await readFile(join(owner, ".git/index"))).toEqual(beforeIndex);
      expect(await readFile(configPath)).toEqual(beforeConfig);
      return;
    }
    const preview = JSON.parse((await runCli([...binding, "plan", ...scope, "--json"])).stdout);
    expect(preview.targets[0].summary).toMatchObject({ update: 1, remove: 0, drift: 0, conflict: 0 });
    if (coOwned) {
      const owners = preview.targets[0].operations.find((op: { artifactName: string }) => op.artifactName === "focus.md").owners;
      expect(owners).toEqual(expect.arrayContaining(["workspace:co-owner", versionedCoOwner]));
    }
    expect(preview.targets[0].operations.find((op: { artifactName: string }) => op.artifactName === "sibling").action).toBe("keep");
    expect(await readFile(rulePath)).toEqual(beforeRule);
    await runCli([...binding, "install", ...scope]);
    expect(await readFile(rulePath, "utf8")).toBe("Rule v2\n");
    expect(await readFile(siblingPath)).toEqual(beforeSibling);
    if (coOwned) {
      const manifests = await Promise.all((await filesBelow(join(runtime, ".agentwheel"))).filter(path => path.endsWith(".install-manifest.json")).map(async path => JSON.parse(await readFile(path, "utf8"))));
      const ruleEntry = manifests.flatMap(manifest => manifest.entries).find(entry => entry.artifactName === "focus.md");
      expect(ruleEntry.owners).toEqual(expect.arrayContaining(["workspace:co-owner", versionedCoOwner]));
      expect(ruleEntry.refCount).toBe(ruleEntry.owners.length);
      const locks = await Promise.all((await filesBelow(join(source, ".agentwheel/locks"))).filter(path => path.endsWith(".graph-lock.json")).map(async path => JSON.parse(await readFile(path, "utf8"))));
      expect(locks.flatMap(lock => lock.canonical.artifacts).find(artifact => artifact.name === "focus.md" && artifact.hash === ruleEntry.sourceHash)?.owners)
        .toEqual(expect.arrayContaining(["workspace:co-owner", versionedCoOwner]));
      expect(locks.flatMap(lock => lock.canonical.nodes).some(node => node.id === versionedCoOwner)).toBe(true);
    }
    expect((await execFileAsync("git", ["-C", owner, "rev-parse", "HEAD"])).stdout).toBe(beforeHead);
    expect(await readFile(join(owner, ".git/index"))).toEqual(beforeIndex);
    expect(await readFile(configPath)).toEqual(beforeConfig);
    await expect(runCli([...binding, "plan", "--fleet", "focused-maintenance", "--agent", "runtime", "--artifact", "rules/focus.md"])).rejects.toMatchObject({ stderr: expect.stringContaining("requires a configured package") });
    await expect(runCli([...binding, "plan", ...scope, "--select", "skills/sibling"])).rejects.toMatchObject({ stderr: expect.stringContaining("cannot be combined") });
  }, 30_000);

  it("retires an unconfigured owner from one unchanged skill and preserves a sibling claim", async () => {
    const workspace = await tempRoot();
    const pack = await tempRoot();
    for (const name of ["first", "second"]) {
      await mkdir(join(pack, "skills", name), { recursive: true });
      await writeFile(join(pack, "skills", name, "SKILL.md"),
        `---\nname: ${name}\ndescription: Fixture skill.\n---\nFixture instructions.\n`);
    }
    await writeFile(join(pack, "openpack.json"), JSON.stringify({
      schemaVersion: 2, name: "fixture/skills", version: "1.0.0", provides: [{ type: "skills", path: "skills" }],
    }));
    const configDir = join(workspace, ".agentwheel");
    await mkdir(configDir);
    const configPath = join(configDir, "config.json");
    const packages = ["old-owner", "new-owner"].map(name => ({
      name, source: pack, driver: "local", adapter: "codex", mode: "pinned",
    }));
    const config = {
      schemaVersion: 4, packages,
      agents: { fixture: { adapter: "codex", transport: "local", root: workspace, installationType: "local" } },
    };
    await writeFile(configPath, JSON.stringify(config));
    const cwd = { cwd: workspace };
    await runCli(["install", "--local", "--agent", "fixture"], cwd);
    const args = ["new-owner", "--local", "--agent", "fixture", "--only-source",
      "--artifact", "skills/first", "--retire-owner", "old-owner"];
    await expect(runCli(["plan", ...args], cwd)).rejects.toMatchObject({
      stderr: expect.stringContaining("still configured"),
    });
    await writeFile(configPath, JSON.stringify({ ...config, packages: packages.slice(1) }));

    const paths = await filesBelow(configDir);
    const manifestPath = paths.find(path => path.endsWith(".install-manifest.json"))!;
    const lockPath = paths.find(path => path.endsWith(".graph-lock.json"))!;
    const before = JSON.parse(await readFile(manifestPath, "utf8"));
    const firstSkill = join(workspace, ".agents", "skills", "first", "SKILL.md");
    const secondSkill = join(workspace, ".agents", "skills", "second", "SKILL.md");
    const content = await readFile(firstSkill);
    const siblingContent = await readFile(secondSkill);
    await writeFile(firstSkill, Buffer.concat([content, Buffer.from("Runtime drift.\n")]));
    await expect(runCli(["plan", ...args], cwd)).rejects.toMatchObject({
      stderr: expect.stringContaining("requires one unchanged skill"),
    });
    await writeFile(firstSkill, content);
    const plan = JSON.parse((await runCli(["plan", ...args, "--json"], cwd)).stdout);
    expect(plan.targets[0].summary).toMatchObject({ update: 0, remove: 0, conflict: 0 });
    await runCli(["install", ...args], cwd);
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    const lock = JSON.parse(await readFile(lockPath, "utf8"));
    expect(manifest.entries.find((entry: { artifactName: string }) => entry.artifactName === "first").owners).toEqual(["workspace:new-owner"]);
    const siblingBefore = before.entries.find((entry: { artifactName: string }) => entry.artifactName === "second");
    // Install rewrites the manifest timestamp even for entries preserved by a focused plan.
    expect(manifest.entries.find((entry: { artifactName: string }) => entry.artifactName === "second"))
      .toEqual({ ...siblingBefore, updatedAt: expect.any(String) });
    expect(await readFile(secondSkill)).toEqual(siblingContent);
    expect(lock.canonical.artifacts.find((artifact: { name: string }) => artifact.name === "first").owners)
      .toEqual(["workspace:new-owner"]);
    expect(lock.canonical.artifacts.find((artifact: { name: string }) => artifact.name === "second").owners)
      .toContain("workspace:old-owner");
    expect(await readFile(firstSkill)).toEqual(content);

    const secondArgs = args.map(arg => arg === "skills/first" ? "skills/second" : arg);
    await runCli(["install", ...secondArgs], cwd);
    const finalGraph = JSON.parse(await readFile(lockPath, "utf8"));
    expect(finalGraph.canonical.roots.map((root: { rootId: string }) => root.rootId)).toEqual(["new-owner"]);
    for (const artifact of finalGraph.canonical.artifacts) {
      expect(artifact.owners).toEqual(["workspace:new-owner"]);
    }
    expect(await readFile(firstSkill)).toEqual(content);
  }, 30_000);

  it("updates one member instruction block locally under its existing manifest key", async () => {
    const owner = await tempRoot(), source = await tempRoot(), runtime = await tempRoot();
    const pack = await tempRoot(), instructions = join(pack, "instructions");
    const member = "profiles/member";
    const memberRoot = join(owner, member);
    const manifestKey = `openclaw.user.${"a".repeat(64)}`;
    const content = join(instructions, "guide.md");
    const workspace = join(runtime, "workspace");
    const dest = join(workspace, "AGENTS.md");
    const adapterConfig = join(owner, "adapter.json");
    await writeFile(adapterConfig, JSON.stringify({ name: "openclaw", displayName: "Fixture OpenClaw",
      targets: { instructions: { user: { enabled: true, root: "target", dest: ".openclaw/workspace/AGENTS.md", mode: "managed-block" } } } }));
    await mkdir(instructions);
    await writeFile(content, "Original guidance.\n");
    await writeFile(join(pack, "openpack.json"), JSON.stringify({ schemaVersion: 2, name: "fixture/member",
      version: "1.0.0", provides: [{ type: "instructions", path: "instructions/guide.md" }] }));
    await mkdir(workspace);
    await mkdir(join(runtime, ".openclaw"));
    await symlink(workspace, join(runtime, ".openclaw/workspace"));
    await mkdir(join(memberRoot, ".agentwheel"), { recursive: true });
    const selections = [{ name: "member", source: pack, adapter: "openclaw", driver: "local", mode: "pinned",
      select: ["instructions/guide.md"] }];
    await writeFile(join(memberRoot, ".agentwheel/config.json"), JSON.stringify({ schemaVersion: 1, packages: selections,
      agents: { runtime: { adapter: "openclaw", root: runtime, transport: "local", installationType: "user", stateKey: manifestKey, adapterConfig } } }));
    await mkdir(join(owner, ".agentwheel"));
    const rootConfig = join(owner, ".agentwheel/config.json");
    await writeFile(rootConfig, JSON.stringify({ schemaVersion: 4, fleetId: "member-maintenance", packages: selections }));
    await git(owner, ["init", "-b", "main"]);
    await git(owner, ["config", "user.name", "Fixture"]);
    await git(owner, ["config", "user.email", "fixture@example.invalid"]);
    await git(owner, ["add", "."]); await git(owner, ["commit", "-qm", "fixture base"]);
    await runCli(["fleet", "register", "member-maintenance", "--root", owner, "--required-package", "member"]);
    await runCli(["install", "member", "--local", "--agent", "runtime"], { cwd: memberRoot });
    const before = await readFile(dest, "utf8");
    const untouched = "\n<!-- BEGIN other guidance -->\nKeep these bytes.\n<!-- END other guidance -->\n";
    await writeFile(dest, before + untouched);
    const keyPath = join(runtime, ".agentwheel", `${manifestKey}.install-manifest.json`);
    const oldManifest = JSON.parse(await readFile(keyPath, "utf8"));

    await git(source, ["clone", "--no-hardlinks", owner, "."]);
    await git(source, ["config", "user.name", "Fixture"]);
    await git(source, ["config", "user.email", "fixture@example.invalid"]);
    const config = JSON.parse(await readFile(rootConfig, "utf8"));
    config.mutationPolicy = { reason: "required", journal: "required", revisioning: { mode: "commit-after-verify",
      allowNoCommitOverride: false, reasonInCommit: "full", provider: { kind: "git", id: "git", protocolVersion: 1 } } };
    await writeFile(join(source, ".agentwheel/config.json"), JSON.stringify(config));
    await git(source, ["add", "."]); await git(source, ["commit", "-qm", "reviewed maintenance source"]);
    const { stdout } = await execFileAsync("git", ["-C", source, "rev-parse", "HEAD"]);
    const binding = ["--maintenance-source", source, "--maintenance-revision", stdout.trim(), "--maintenance-member", member,
      "--reason", "Update the reviewed instruction"];
    const scope = ["install", "member", "--fleet", "member-maintenance", "--agent", "runtime", "--artifact", "instructions/guide.md", "--json", "--recover-legacy-state"];
    await writeFile(content, "Original guidance.\nNew rule.\n");
    const preview = JSON.parse((await runCli([...binding, ...scope, "--dry-run"])).stdout);
    expect(preview.targets[0].summary).toMatchObject({ update: 1, remove: 0, conflict: 0, drift: 0 });
    await runCli([...binding, ...scope]);
    expect(await readFile(dest, "utf8")).toContain("New rule.\n");
    expect((await readFile(dest, "utf8")).endsWith(untouched)).toBe(true);
    expect(await readlink(join(runtime, ".openclaw/workspace"))).toBe(workspace);
    const landed = JSON.parse(await readFile(keyPath, "utf8"));
    expect(landed.entries[0].workspaceOwner).toBe(oldManifest.entries[0].workspaceOwner);
    expect(landed.stateKey).toBe(oldManifest.stateKey);
    const post = JSON.parse((await runCli([...binding, ...scope, "--dry-run"])).stdout);
    expect(post.targets[0].summary).toMatchObject({ update: 0, skip: 1, remove: 0, conflict: 0, drift: 0 });
  }, 30_000);

  it("installs a new source into every detected runtime with --all-detected", async () => {
    const root = await tempRoot();
    const source = await packageFixture("detected");
    await mkdir(join(root, ".claude"), { recursive: true });
    await mkdir(join(root, ".codex"), { recursive: true });

    const { stdout } = await runCli(["install", source, "--target-root", root, "--installation-type", "local", "--all-detected"]);

    expect(stdout).toContain("Applied claude");
    expect(stdout).toContain("Applied codex");
    await expect(readFile(join(root, "CLAUDE.md"), "utf8")).resolves.toContain("detected");
    await expect(readFile(join(root, "AGENTS.md"), "utf8")).resolves.toContain("detected");
  });

  it("installs a new source into comma-separated adapters with distinct saved package entries", async () => {
    const root = await tempRoot();
    const source = await packageFixture("multi");

    const { stdout } = await runCli(["install", source, "--adapter", "codex,claude", "--installation-type", "local", "--target-root", root]);

    expect(stdout).toContain("Applied codex");
    expect(stdout).toContain("Applied claude");
    await expect(readFile(join(root, "AGENTS.md"), "utf8")).resolves.toContain("multi");
    await expect(readFile(join(root, "CLAUDE.md"), "utf8")).resolves.toContain("multi");

    const config = JSON.parse(await readFile(join(root, ".agentwheel", "config.json"), "utf8"));
    expect(config.packages.map((pkg: { name: string; adapter: string }) => [pkg.name, pkg.adapter])).toEqual([
      ["multi-claude", "claude"],
      ["multi-codex", "codex"],
    ]);
  });

  it("defaults explicit source installs with explicit adapters to user-scoped targets", async () => {
    const source = await packageFixture("global-default");

    const { stdout } = await runCli(["install", source, "--adapter", "codex,claude"]);

    expect(stdout).toContain("Applied codex");
    expect(stdout).toContain("Applied claude");
    await expect(readFile(join(cliHome, ".codex", "AGENTS.md"), "utf8")).resolves.toContain("global-default");
    await expect(readFile(join(cliHome, ".claude", "CLAUDE.md"), "utf8")).resolves.toContain("global-default");

    const config = JSON.parse(await readFile(join(cliHome, ".agentwheel", "config.json"), "utf8"));
    expect(config.packages.map((pkg: { name: string; adapter: string; installationType: string }) => [pkg.name, pkg.adapter, pkg.installationType])).toContainEqual([
      "global-default-codex",
      "codex",
      "user",
    ]);
    expect(config.packages.map((pkg: { name: string; adapter: string; installationType: string }) => [pkg.name, pkg.adapter, pkg.installationType])).toContainEqual([
      "global-default-claude",
      "claude",
      "user",
    ]);
  });

  it("infers local installation type from a non-home target root", async () => {
    const root = await tempRoot();
    const source = await packageFixture("target-local");

    const { stdout } = await runCli(["install", source, "--adapter", "codex,claude", "-t", root]);

    expect(stdout).toContain("Applied codex");
    expect(stdout).toContain("Applied claude");
    await expect(readFile(join(root, "AGENTS.md"), "utf8")).resolves.toContain("target-local");
    await expect(readFile(join(root, "CLAUDE.md"), "utf8")).resolves.toContain("target-local");

    const config = JSON.parse(await readFile(join(root, ".agentwheel", "config.json"), "utf8"));
    expect(config.packages.map((pkg: { installationType: string }) => pkg.installationType)).toEqual(["local", "local"]);
  });

  it("supports --user, --local, and -i installation type shortcuts", async () => {
    const userSource = await packageFixture("shortcut-user");
    const localRoot = await tempRoot();
    const localSource = await packageFixture("shortcut-local");
    const shortSource = await packageFixture("shortcut-short");

    await runCli(["install", userSource, "--adapter", "codex", "--user", "--only-source"]);
    await expect(readFile(join(cliHome, ".codex", "AGENTS.md"), "utf8")).resolves.toContain("shortcut-user");
    await cleanCliHomeState();

    await runCli(["install", localSource, "--adapter", "codex", "--local", "--only-source"], { cwd: localRoot });
    await expect(readFile(join(localRoot, "AGENTS.md"), "utf8")).resolves.toContain("shortcut-local");
    await cleanCliHomeState();

    await runCli(["install", shortSource, "--adapter", "claude", "-i", "user", "--only-source"]);
    await expect(readFile(join(cliHome, ".claude", "CLAUDE.md"), "utf8")).resolves.toContain("shortcut-short");

    const help = await runCli(["install", "--help"]);
    expect(help.stdout).toContain("-i, --installation-type <type>");
    expect(help.stdout).toContain("-t, --target-root <path>");
    expect(help.stdout).toContain("--user");
    expect(help.stdout).toContain("--local");
  });

  it("rejects ambiguous workspace selectors combined with an explicit target root", async () => {
    const root = await tempRoot();
    const source = await packageFixture("ambiguous-workspace");

    for (const selector of [["--user"], ["--local"], ["--fleet", "delivery"]]) {
      await expect(runCli(["install", source, "--adapter", "codex", ...selector, "--target-root", root]))
        .rejects.toMatchObject({ stderr: expect.stringMatching(/--target-root conflicts with --user, --local, and --fleet/) });
    }
  });

  it("rejects a fleet config selected through --user even when the user runtime root is derived", async () => {
    const source = await packageFixture("invalid-user-fleet-config");
    await mkdir(join(cliHome, ".agentwheel"), { recursive: true });
    await writeFile(join(cliHome, ".agentwheel", "config.json"), `${JSON.stringify({
      schemaVersion: 3,
      fleetId: "misplaced",
      packages: [],
      agents: {},
      profiles: {},
      registry: {},
      trust: {},
      fleets: {},
    }, null, 2)}\n`, "utf8");

    await expect(runCli(["plan", source, "--adapter", "codex", "--user", "--only-source"]))
      .rejects.toMatchObject({ stderr: expect.stringMatching(/user config declares fleetId.*--fleet/i) });
  });

  it.each([
    ["the default user scope", []],
    ["--installation-type user", ["--installation-type", "user"]],
  ])("rejects a fleet config selected through %s before an explicit-source install writes state", async (_label, selector) => {
    const source = await packageFixture("invalid-derived-user-fleet-config");
    const configPath = join(cliHome, ".agentwheel", "config.json");
    const configBytes = `${JSON.stringify({
      schemaVersion: 3,
      fleetId: "misplaced",
      packages: [],
      agents: {},
      profiles: {},
      registry: {},
      trust: {},
      fleets: {},
    }, null, 2)}\n`;
    await mkdir(join(cliHome, ".agentwheel"), { recursive: true });
    await writeFile(configPath, configBytes, "utf8");

    await expect(runCli([
      "install", source, "--adapter", "codex", ...selector, "--only-source",
    ])).rejects.toMatchObject({ stderr: expect.stringMatching(/user config declares fleetId.*--fleet/i) });

    await expect(readFile(configPath, "utf8")).resolves.toBe(configBytes);
    await expect(stat(join(cliHome, ".codex", "AGENTS.md"))).rejects.toThrow();
  });

  it.each([3, 4] as const)("rejects an explicit source install targeting an unregistered schema-v%s fleet config before any state write", async (schemaVersion) => {
    const workspace = await tempRoot("agentwheel-explicit-fleet-root-");
    const source = await packageFixture("invalid-explicit-fleet-root");
    const configPath = join(workspace, ".agentwheel", "config.json");
    const configBytes = `${JSON.stringify({
      schemaVersion,
      fleetId: "unregistered",
      packages: [],
      agents: {},
      profiles: {},
      registry: {},
      trust: {},
      fleets: {},
    }, null, 2)}\n`;
    await mkdir(join(workspace, ".agentwheel"), { recursive: true });
    await writeFile(configPath, configBytes, "utf8");

    await expect(runCli([
      "install", source, "--adapter", "codex", "--target-root", workspace, "--only-source",
    ])).rejects.toMatchObject({
      stdout: "",
      stderr: expect.stringMatching(/local config declares fleetId.*--fleet/i),
    });

    await expect(readFile(configPath, "utf8")).resolves.toBe(configBytes);
    await expect(readdir(join(workspace, ".agentwheel"))).resolves.toEqual(["config.json"]);
    await expect(stat(join(workspace, "AGENTS.md"))).rejects.toThrow();
  });

  it.each([
    ["plan", "delivery"],
    ["install", "delivery"],
    ["plan", "cluster"],
    ["install", "cluster"],
  ])("rejects %s through profile %s when --target-root points at an unregistered fleet config", async (verb, profile) => {
    const workspace = await tempRoot("agentwheel-profile-fleet-root-");
    const runtime = await tempRoot("agentwheel-profile-fleet-runtime-");
    const member = await tempRoot("agentwheel-profile-fleet-member-");
    const source = await packageFixture("invalid-profile-fleet-root");
    const configPath = join(workspace, ".agentwheel", "config.json");
    const configBytes = `${JSON.stringify({
      schemaVersion: 3,
      fleetId: "unregistered",
      packages: [{
        name: "invalid-profile-fleet-root",
        source,
        driver: "local",
        adapter: "codex",
        installationType: "local",
        mode: "pinned",
      }],
      agents: {
        delivery: { adapter: "codex", root: runtime, transport: "local", installationType: "local" },
      },
      profiles: {
        delivery: { runtimes: [{ agent: "delivery" }] },
        cluster: { members: [{ id: "leaf", workspace: member, profile: "delivery", transport: "local" }] },
      },
      registry: {},
      trust: {},
      fleets: {},
    }, null, 2)}\n`;
    await mkdir(join(workspace, ".agentwheel"), { recursive: true });
    await writeFile(configPath, configBytes, "utf8");

    await expect(runCli([verb, "--profile", profile, "--target-root", workspace]))
      .rejects.toMatchObject({
        stdout: "",
        stderr: expect.stringMatching(/local config declares fleetId.*--fleet/i),
      });

    await expect(readFile(configPath, "utf8")).resolves.toBe(configBytes);
    await expect(readdir(join(workspace, ".agentwheel"))).resolves.toEqual(["config.json"]);
    await expect(readdir(runtime)).resolves.toEqual([]);
    await expect(readdir(member)).resolves.toEqual([]);
  });

  it("keeps explicit --target-root installs supported for non-fleet schema-v3 configs", async () => {
    const workspace = await tempRoot("agentwheel-explicit-non-fleet-root-");
    const source = await packageFixture("explicit-non-fleet-root");
    await mkdir(join(workspace, ".agentwheel"), { recursive: true });
    await writeFile(join(workspace, ".agentwheel", "config.json"), `${JSON.stringify({
      schemaVersion: 3,
      packages: [],
      agents: {},
      profiles: {},
      registry: {},
      trust: {},
      fleets: {},
    }, null, 2)}\n`, "utf8");

    const result = await runCli([
      "install", source, "--adapter", "codex", "--target-root", workspace, "--only-source",
    ]);

    expect(result.stdout).toContain("Applied codex");
    await expect(readFile(join(workspace, "AGENTS.md"), "utf8")).resolves.toContain("explicit-non-fleet-root");
  });

  it("registers and selects a governed schema-v4 fleet for status, provider check, and planning", async () => {
    const fleetRoot = await tempRoot("agentwheel-cli-fleet-");
    const runtimeRoot = await tempRoot("agentwheel-cli-fleet-runtime-");
    const source = await packageFixture("fleet-core");
    await mkdir(join(fleetRoot, ".agentwheel"), { recursive: true });
    await writeFile(join(fleetRoot, ".agentwheel", "config.json"), `${JSON.stringify({
      schemaVersion: 4,
      fleetId: "delivery",
      mutationPolicy: {
        reason: "required",
        journal: "required",
        revisioning: {
          mode: "commit-after-verify",
          allowNoCommitOverride: false,
          reasonInCommit: "full",
          provider: { kind: "git", id: "git", protocolVersion: 1 },
        },
      },
      packages: [{
        name: "fleet-core",
        source,
        driver: "local",
        adapter: "codex",
        installationType: "local",
        mode: "pinned",
      }],
      agents: {
        delivery: { adapter: "codex", root: runtimeRoot, installationType: "local", transport: "local" },
      },
      profiles: { daily: { runtimes: [{ agent: "delivery" }] } },
      registry: {},
      trust: {},
      fleets: {},
    }, null, 2)}\n`, "utf8");

    await execFileAsync("git", ["init", "-b", "main"], { cwd: fleetRoot });
    await execFileAsync("git", ["config", "user.name", "Agentwheel Fleet Test"], { cwd: fleetRoot });
    await execFileAsync("git", ["config", "user.email", "fleet@example.test"], { cwd: fleetRoot });
    await execFileAsync("git", ["add", "-f", ".agentwheel/config.json"], { cwd: fleetRoot });
    await execFileAsync("git", ["commit", "-m", "test: governed fleet v4"], { cwd: fleetRoot });

    const help = await runCli(["fleet", "register", "--help"]);
    expect(help.stdout).toContain("register an existing named fleet in the user config");
    expect(help.stdout).not.toContain("schema-v3 fleet");

    await runCli(["fleet", "register", "delivery", "--root", fleetRoot, "--required-package", "fleet-core"]);
    const listed = JSON.parse((await runCli(["fleet", "list", "--json"])).stdout);
    expect(listed).toEqual([{ id: "delivery", root: fleetRoot, requiredPackages: ["fleet-core"] }]);
    const shown = JSON.parse((await runCli(["fleet", "show", "delivery", "--json"])).stdout);
    expect(shown).toEqual(listed[0]);

    const status = await runCli(["status", "--fleet", "delivery", "--agent", "delivery", "--offline"]);
    expect(status.stdout).toContain(`Status for codex/local at ${runtimeRoot}`);
    expect(status.stdout).toContain("fleet-core");
    const providerCheck = JSON.parse((await runCli(["mutation", "check", "--fleet", "delivery", "--json"])).stdout);
    expect(providerCheck).toMatchObject({
      protocolVersion: 1,
      providerId: "git",
      action: "check",
      ok: true,
      status: "ready",
    });

    const plan = await runCli(["plan", "fleet-core", "--fleet", "delivery", "--agent", "delivery", "--only-source", "--json"]);
    expect(plan.stdout).toContain('"packageName": "fleet-core"');
    const profilePlan = await runCli(["plan", "--fleet", "delivery", "--profile", "daily", "--json"]);
    expect(profilePlan.stdout).toContain('"packageName": "fleet-core"');
    expect(profilePlan.stdout).toContain(`"targetRoot": "${runtimeRoot}"`);
    const explicitSource = await packageFixture("fleet-explicit-source");
    const explicitPlan = await runCli([
      "plan", explicitSource, "--fleet", "delivery", "--adapter", "codex", "--installation-type", "local", "--only-source",
    ]);
    expect(explicitPlan.stdout).toContain(`Plan for codex/local at ${fleetRoot}`);
    expect(explicitPlan.stdout).not.toContain(cliHome);
    await expect(stat(join(runtimeRoot, "AGENTS.md"))).rejects.toThrow();
    expect((await execFileAsync("git", ["status", "--short"], { cwd: fleetRoot })).stdout).toBe("");
  }, 30_000);

  it("governs a non-Fleet CLI mutation end to end before write through exact Git commit and receipt", async () => {
    const workspace = await tempRoot("agentwheel-cli-governed-workspace-");
    const source = await packageFixture("cli-governed-source");
    const stateRoot = join(await tempRoot("agentwheel-cli-governed-state-"), "mutations");
    const configPath = join(workspace, ".agentwheel", "config.json");
    await mkdir(dirname(configPath), { recursive: true });
    await writeFile(configPath, `${JSON.stringify({
      schemaVersion: 4,
      mutationPolicy: {
        reason: "required",
        journal: "required",
        revisioning: {
          mode: "commit-after-verify",
          allowNoCommitOverride: false,
          reasonInCommit: "full",
          provider: { kind: "git", id: "git", protocolVersion: 1 },
        },
      },
    }, null, 2)}\n`, "utf8");
    await execFileAsync("git", ["init", "-b", "main"], { cwd: workspace });
    await execFileAsync("git", ["config", "user.name", "Agentwheel CLI Test"], { cwd: workspace });
    await execFileAsync("git", ["config", "user.email", "agentwheel-cli@example.test"], { cwd: workspace });
    await execFileAsync("git", ["add", ".agentwheel/config.json"], { cwd: workspace });
    await execFileAsync("git", ["commit", "-m", "test: initialize governed workspace"], { cwd: workspace });
    const originalConfig = await readFile(configPath, "utf8");
    const originalHead = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: workspace })).stdout.trim();
    const env = { AGENTWHEEL_MUTATION_STATE_ROOT: stateRoot };

    await expect(runCli(["add", source, "--adapter", "codex", "--local"], { cwd: workspace, env }))
      .rejects.toMatchObject({ stderr: expect.stringMatching(/mutation reason required.*--reason/i) });
    await expect(runCli([
      "--reason", "Attempt a forbidden no-commit override",
      "--no-commit", "add", source, "--adapter", "codex", "--local",
    ], { cwd: workspace, env }))
      .rejects.toMatchObject({ stderr: expect.stringMatching(/does not allow.*--no-commit/i) });
    await expect(readFile(configPath, "utf8")).resolves.toBe(originalConfig);
    expect((await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: workspace })).stdout.trim()).toBe(originalHead);

    const applied = await runCli([
      "--reason", "Add the reviewed CLI fixture",
      "--operation-id", "cli-governed-add-1",
      "add", source, "--adapter", "codex", "--local",
    ], { cwd: workspace, env });
    expect(applied.stdout).toContain("Added cli-governed-source");
    expect(applied.stderr).toContain("Agentwheel mutation cli-governed-add-1: succeeded");
    const committedPaths = (await execFileAsync(
      "git",
      ["show", "--format=", "--name-only", "HEAD"],
      { cwd: workspace },
    )).stdout.trim().split("\n").filter(Boolean);
    expect(committedPaths).toEqual([".agentwheel/config.json"]);
    const message = (await execFileAsync("git", ["log", "-1", "--format=%B"], { cwd: workspace })).stdout;
    expect(message).toContain("Add the reviewed CLI fixture");
    expect(message).toContain("Agentwheel-Operation: cli-governed-add-1");
    const receipt = JSON.parse(await readFile(join(stateRoot, "receipts", "cli-governed-add-1.json"), "utf8"));
    expect(receipt).toMatchObject({
      operationId: "cli-governed-add-1",
      status: "succeeded",
      reason: "Add the reviewed CLI fixture",
      paths: [{ path: ".agentwheel/config.json" }],
    });
    expect((await execFileAsync("git", ["status", "--short"], { cwd: workspace })).stdout).toBe("");
  });

  it("keeps deps tree runtime/trust state read-only while allowing incidental source caches", async () => {
    const workspace = await tempRoot("agentwheel-deps-read-only-workspace-");
    const runtime = await tempRoot("agentwheel-deps-read-only-runtime-");
    const dependency = await markdownRulePackageFixture("deps-read-only-dependency", "dependency");
    const source = await packageFixture("deps-read-only-root", {
      requires: { dependency: { source: dependency, select: ["rules/deps-read-only-dependency.md"] } },
    });
    await mkdir(join(workspace, ".agentwheel"), { recursive: true });
    await writeFile(join(workspace, ".agentwheel", "config.json"), `${JSON.stringify({
      schemaVersion: 1,
      packages: [],
      agents: {
        deps: {
          adapter: "codex",
          root: runtime,
          installationType: "local",
          stateKey: "deps-read-only",
          transport: "local",
        },
      },
      profiles: {},
      registry: {},
      trust: {},
    }, null, 2)}\n`, "utf8");
    const journalPath = join(runtime, ".agentwheel", "deps-read-only.apply-journal.json");
    const journalBytes = `${JSON.stringify({
      version: 1,
      adapter: "codex",
      installationType: "local",
      stateKey: "deps-read-only",
      targetRoot: runtime,
      baseRevision: null,
      createdAt: "2026-08-30T00:00:00.000Z",
      updatedAt: "2026-08-30T00:00:00.000Z",
      operations: [],
      completed: [],
      manifest: {
        version: 2,
        adapter: "codex",
        installationType: "local",
        stateKey: "deps-read-only",
        targetRoot: runtime,
        generatedAt: "2026-08-30T00:00:00.000Z",
        revision: "pending-apply-0000",
        legacy: false,
        entries: [],
      },
    }, null, 2)}\n`;
    await mkdir(dirname(journalPath), { recursive: true });
    await writeFile(journalPath, journalBytes, "utf8");

    const result = await runCli([
      "deps", "tree", source, "--local", "--agent", "deps", "--yes", "--trust", "*",
    ], { cwd: workspace });

    expect(result.stdout).toContain("deps-read-only-root");
    await expect(readFile(journalPath, "utf8")).resolves.toBe(journalBytes);
    await expect(stat(join(cliHome, ".agentwheel", "trust.json"))).rejects.toThrow();
  });

  it("exposes fleet normalization recovery through the CLI", async () => {
    const fleetRoot = await tempRoot("agentwheel-cli-fleet-recovery-");
    const source = await packageFixture("fleet-recovery-core");
    await mkdir(join(fleetRoot, ".agentwheel"), { recursive: true });
    await writeFile(join(fleetRoot, ".agentwheel", "config.json"), `${JSON.stringify({
      schemaVersion: 3,
      fleetId: "delivery",
      packages: [{ name: "fleet-recovery-core", source, driver: "local", adapter: "codex", installationType: "local", mode: "pinned" }],
      agents: {},
      profiles: {},
      registry: {},
      trust: {},
      fleets: {},
    }, null, 2)}\n`, "utf8");
    await runCli(["fleet", "register", "delivery", "--root", fleetRoot, "--required-package", "fleet-recovery-core"]);

    await expect(runCli(["fleet", "normalize", "delivery", "--from", "user", "--recover"]))
      .rejects.toMatchObject({ stderr: expect.stringMatching(/No pending fleet normalization journal/) });
  });

  it("prints an explicit owned-but-unpublished provider handoff", async () => {
    const receiptRoot = join(cliHome, ".agentwheel", "mutations", "receipts");
    await mkdir(receiptRoot, { recursive: true });
    const unsealedReceipt = {
      version: 1,
      revision: 1,
      receiptDigest: "0".repeat(64),
      operationId: "owned-op",
      commandName: "agentwheel install",
      reason: "Keep the provider-owned draft unpublished until authorized handoff",
      noCommit: false,
      workspaceRoot: "/tmp/example-product",
      repositoryRoot: "/tmp/example-product",
      expectedHead: "1".repeat(40),
      expectedManifestDigest: null,
      revisionMode: "commit-after-verify",
      provider: {
        kind: "command",
        id: "syncwheel",
        command: ["/opt/syncwheel/bin/syncwheel", "revision-provider"],
        executableSha256: "a".repeat(64),
        trustBoundary: "entrypoint",
        timeoutMs: 30000,
        protocolVersion: 1,
      },
      preexistingPaths: [],
      paths: [],
      runtimeJournals: [],
      status: "succeeded",
      createdAt: "2026-08-30T00:00:00.000Z",
      updatedAt: "2026-08-30T00:00:01.000Z",
      providerResponse: {
        protocolVersion: 1,
        providerId: "syncwheel",
        action: "finalize",
        operationId: "owned-op",
        ok: true,
        status: "verified",
        expectedHead: "1".repeat(40),
        resultingHead: "3".repeat(40),
        productCommitSha: "2".repeat(40),
        draftStackId: "agentwheel-owned-op",
        draftBranch: "syncwheel/draft/agentwheel-owned-op",
        draftTipSha: "4".repeat(40),
        controlCommitSha: "3".repeat(40),
        manifestDigest: "5".repeat(64),
        unmappedIntegrationCommits: [],
        published: false,
      },
    };
    const receipt = {
      ...unsealedReceipt,
      receiptDigest: mutationReceiptDigest(unsealedReceipt),
    };
    await writeFile(join(receiptRoot, "owned-op.json"), `${JSON.stringify(receipt, null, 2)}\n`, "utf8");

    const shown = await runCli(["mutation", "show", "owned-op"]);
    expect(shown.stdout).toContain("Ownership record: owned-but-unpublished (provider=syncwheel, published=false).");
    expect(shown.stdout).toContain("Draft stack: agentwheel-owned-op");
    expect(shown.stdout).toContain("Draft branch: syncwheel/draft/agentwheel-owned-op");
    expect(shown.stdout).toContain(`Draft tip: ${"4".repeat(40)}`);
    expect(shown.stdout).toContain(`Control commit: ${"3".repeat(40)}`);
    expect(shown.stdout).toContain("Read-only inspection: agentwheel mutation show owned-op");
    expect(shown.stdout).toContain("Agentwheel exposes no publication command");
    expect(shown.stdout).toContain("only after separate authorization");
    expect(shown.stdout).toContain("may intentionally block while this ownership remains unresolved");
  });

  it("keeps fleet install, update, and uninstall previews usable after legacy ownership normalization", async () => {
    const fleetRoot = await tempRoot("agentwheel-cli-normalize-fleet-");
    const runtimeRoot = await tempRoot("agentwheel-cli-normalize-runtime-");
    const source = await skillPackageFixture("fleet-normalize-core", "fleet-normalize-core");
    await mkdir(join(fleetRoot, ".agentwheel"), { recursive: true });
    await writeFile(join(fleetRoot, ".agentwheel", "config.json"), `${JSON.stringify({
      schemaVersion: 3,
      fleetId: "delivery",
      packages: [{
        name: "fleet-normalize-core",
        source,
        driver: "local",
        adapter: "codex",
        installationType: "local",
        mode: "pinned",
        select: ["skills/fleet-normalize-core"],
      }],
      agents: {
        runtime: { adapter: "codex", root: runtimeRoot, installationType: "local", transport: "local" },
      },
      profiles: { daily: { runtimes: [{ agent: "runtime" }] } },
      registry: {},
      trust: {},
      fleets: {},
    }, null, 2)}\n`, "utf8");
    await runCli(["fleet", "register", "delivery", "--root", fleetRoot, "--required-package", "fleet-normalize-core"]);
    await runCli(["install", "--fleet", "delivery", "--profile", "daily"]);

    const graphRoot = join(fleetRoot, ".agentwheel", "locks");
    const [qualifiedGraphPath] = (await filesBelow(graphRoot)).filter((path) => path.endsWith(".graph-lock.json"));
    expect(qualifiedGraphPath).toBeTruthy();
    const qualifiedGraph = JSON.parse(await readFile(qualifiedGraphPath!, "utf8"));
    const legacyFingerprint = computeTargetFingerprint({
      adapter: "codex",
      installationType: "local",
      agentName: "runtime",
      targetRoot: runtimeRoot,
      transport: "local",
      ssh: undefined,
    });
    const legacyGraphPath = join(dirname(qualifiedGraphPath!), `${legacyFingerprint}.graph-lock.json`);
    qualifiedGraph.canonical.targetFingerprint = legacyFingerprint;
    for (const incumbent of qualifiedGraph.canonical.plainNameIncumbents ?? []) {
      if (incumbent.targetFingerprint) incumbent.targetFingerprint = legacyFingerprint;
    }
    await writeFile(legacyGraphPath, `${JSON.stringify(qualifiedGraph, null, 2)}\n`, "utf8");
    await rm(qualifiedGraphPath!);

    const metadataRoot = join(runtimeRoot, ".agentwheel");
    const [qualifiedManifestName] = (await readdir(metadataRoot)).filter((name) => name.endsWith(".install-manifest.json"));
    expect(qualifiedManifestName).toBeTruthy();
    const qualifiedManifestPath = join(metadataRoot, qualifiedManifestName!);
    const qualifiedManifest = JSON.parse(await readFile(qualifiedManifestPath, "utf8"));
    const legacyStateKey = stateKeyFor("codex", { installationType: "local", targetFingerprint: legacyFingerprint });
    const legacyManifest = { ...qualifiedManifest };
    legacyManifest.stateKey = legacyStateKey;
    legacyManifest.entries = legacyManifest.entries.map((entry: Record<string, unknown>) => ({
      ...entry,
      workspaceOwner: workspaceOwnerForRoot(fleetRoot),
    }));
    const legacyManifestPath = join(metadataRoot, `${legacyStateKey}.install-manifest.json`);
    await writeFile(legacyManifestPath, `${JSON.stringify(legacyManifest, null, 2)}\n`, "utf8");
    await rm(qualifiedManifestPath);

    const normalization = JSON.parse((await runCli([
      "fleet", "normalize", "delivery", "--from", "fleet:delivery", "--json",
    ])).stdout);
    expect(normalization.planDigest).toMatch(/^[a-f0-9]{64}$/);
    await runCli([
      "fleet", "normalize", "delivery", "--from", "fleet:delivery",
      "--apply", "--plan-digest", normalization.planDigest, "--json",
    ]);

    const install = await runCli(["install", "--fleet", "delivery", "--profile", "daily", "--dry-run"]);
    const update = await runCli(["update", "--fleet", "delivery", "--profile", "daily", "--dry-run"]);
    const uninstall = await runCli([
      "uninstall", "fleet-normalize-core", "--fleet", "delivery", "--agent", "runtime", "--dry-run",
    ]);
    for (const output of [install.stdout, update.stdout, uninstall.stdout]) {
      expect(output).not.toMatch(/(?:drift|conflict) [1-9]/i);
    }
  });

  it("reports correlated released state before target identity migration", async () => {
    const state = await releasedTargetStateFixture();

    const status = JSON.parse((await runCli([
      "status", "--adapter", "codex", "--installation-type", "local",
      "--target-root", state.workspace, "--json",
    ])).stdout);

    expect(status.targets[0]).toMatchObject({
      manifestEntryCount: 1,
      graphLockPath: state.legacyGraphPath,
      artifactCount: 1,
    });
    expect(status.targets[0].artifacts).toEqual([
      expect.objectContaining({
        name: state.skillName,
        installName: state.skillName,
        installed: true,
      }),
    ]);
  });

  it("keeps deps why output shape for current target state", async () => {
    const state = await targetStateCommandFixture({ legacy: false });

    const why = await runCli([
      "deps", "why", `skills/${state.skillName}`,
      "--adapter", "codex", "--installation-type", "local", "--target-root", state.workspace,
    ]);

    expect(why.stdout).toContain(`WHY ${state.logicalSelector}`);
    expect(why.stdout).toContain(`PATH    ${state.relativeRuntimePath}`);
  });

  it("explains an installed artifact from correlated released state", async () => {
    const state = await releasedTargetStateFixture();

    const why = await runCli([
      "deps", "why", `skills/${state.skillName}`,
      "--adapter", "codex", "--installation-type", "local", "--target-root", state.workspace,
    ]);

    expect(why.stdout).toContain(`WHY ${state.logicalSelector}`);
    expect(why.stdout).toContain(`PATH    ${state.relativeRuntimePath}`);
  });

  it("previews full uninstall from correlated released state without changing it", async () => {
    const state = await releasedTargetStateFixture();
    const before = await releasedTargetStateSnapshot(state);

    const preview = await runCli([
      "uninstall", "--adapter", "codex", "--installation-type", "local",
      "--target-root", state.workspace, "--dry-run",
    ]);

    expect(preview.stdout).toContain(`REMOVE   MANAGED  skills/${state.skillName}`);
    expect(await releasedTargetStateSnapshot(state)).toEqual(before);
  });

  it("previews package uninstall from correlated released state without changing it", async () => {
    const state = await releasedTargetStateFixture();
    const before = await releasedTargetStateSnapshot(state);

    const preview = await runCli([
      "uninstall", state.packageName,
      "--adapter", "codex", "--installation-type", "local",
      "--target-root", state.workspace, "--dry-run",
    ]);

    expect(preview.stdout).toContain(`Uninstall ${state.packageName}`);
    expect(preview.stdout).toContain(`REMOVE   MANAGED  skills/${state.skillName}`);
    expect(await releasedTargetStateSnapshot(state)).toEqual(before);
  });

  it("creates local package config explicitly with --local while implicit missing scope still fails", async () => {
    const localRoot = await tempRoot("agentwheel-explicit-local-config-");
    const source = await packageFixture("explicit-local-config");

    await expect(runCli(["add", source, "--adapter", "codex"], { cwd: localRoot }))
      .rejects.toMatchObject({ stderr: expect.stringMatching(/--user.*--local.*--fleet.*init/s) });
    await runCli(["add", source, "--adapter", "codex", "--local"], { cwd: localRoot });
    const config = JSON.parse(await readFile(join(localRoot, ".agentwheel", "config.json"), "utf8"));
    expect(config.packages.map((pkg: { name: string }) => pkg.name)).toContain("explicit-local-config");
  });

  it("forwards the hidden sync shim with a deprecation warning", async () => {
    const root = await tempRoot();
    const source = await packageFixture("shim");
    const { stderr, stdout } = await runCli(["sync", source, "--adapter", "codex", "--installation-type", "local", "--target-root", root]);

    expect(stderr).toContain(`warning: 'agentwheel ${"sync"}' is deprecated`);
    expect(stdout).toContain("Applied codex");
    expect(await readFile(join(root, "AGENTS.md"), "utf8")).toContain("shim");
  });

  it("prints a teaching error for install garbage", async () => {
    const registryRoot = await tempRoot("agentwheel-empty-registry-");
    const registryIndex = join(registryRoot, "index.json");
    await writeFile(registryIndex, `${JSON.stringify({ schemaVersion: 1, entries: [] }, null, 2)}\n`, "utf8");
    const env = { AGENTWHEEL_REGISTRY: registryIndex };

    await expect(runCli(["install", "not-a-real-package", "--target-root", await tempRoot()], { env })).rejects.toMatchObject({
      stderr: expect.stringContaining("not a configured package and could not be resolved as a source"),
    });
    await expect(runCli(["install", "totally-bogus-pkg", "--target-root", await tempRoot()], { env })).rejects.toMatchObject({
      stderr: expect.stringContaining("To add and install a new package:   agentwheel install <source>   (e.g. github:org/pack)"),
    });
  });

  it("honors --no-deps in graph planning", async () => {
    const root = await tempRoot();
    const dep = await packageFixture("dep");
    const source = await tempRoot("agentwheel-no-deps-selection-");
    await mkdir(join(source, "instructions"), { recursive: true });
    await mkdir(join(source, "skills", "app"), { recursive: true });
    await writeFile(join(source, "instructions", "AGENTS.md"), "# Root\n", "utf8");
    await writeFile(join(source, "skills", "app", "SKILL.md"), "---\nname: app\ndescription: Fixture skill.\n---\n\n# App\n", "utf8");
    await writeFile(join(source, "openpack.json"), `${JSON.stringify({
      schemaVersion: 2,
      name: "root",
      version: "1.0.0",
      requires: { dep: { source: dep, select: ["instructions/AGENTS.md"] } },
      provides: [
        {
          type: "instructions",
          path: "instructions/AGENTS.md",
          items: { "AGENTS.md": { compose: [{ include: "dep:instructions/AGENTS.md" }] } },
        },
        { type: "skills", path: "skills" },
      ],
    }, null, 2)}\n`, "utf8");

    const { stdout } = await runCli(["plan", source, "--adapter", "codex", "--installation-type", "local", "--target-root", root, "--only-source", "--skill", "app", "--no-deps"]);
    expect(stdout).toContain("WARN    --no-deps ignored dependencies");
    expect(stdout).toContain("RESOLVE root@");
    expect(stdout).not.toContain("RESOLVE dep@");
    expect(stdout).toContain("skills/app");
  });

  it("uses the graph lock for install and re-resolves tracking packages on update", async () => {
    const workspace = await tempRoot();
    const repo = await gitPackageFixture("v1");
    await runCli(["add", `git:${repo}#main`, "--adapter", "codex", "--installation-type", "local", "--target-root", workspace, "--mode", "tracking"]);
    await runCli(["install", "--adapter", "codex", "--installation-type", "local", "--target-root", workspace]);
    await writeFile(join(repo, "instructions", "AGENTS.md"), "# v2\n", "utf8");
    await git(repo, ["add", "."]);
    await git(repo, ["commit", "-m", "v2"]);

    const install = await runCli(["install", "--adapter", "codex", "--installation-type", "local", "--target-root", workspace, "--dry-run"]);
    expect(install.stdout).toContain("SKIP");
    expect(install.stdout).not.toContain("UPDATE");

    const update = await runCli(["update", "--adapter", "codex", "--installation-type", "local", "--target-root", workspace, "--dry-run"]);
    expect(update.stdout).toContain("UPDATE");
  });

  it("uses the locked release ref for status when it still satisfies the version policy", async () => {
    const workspace = await tempRoot();
    const repo = await gitSkillPackageFixture("locked-version-status", "locked-version-skill");
    await git(repo, ["tag", "v1.0.0"]);
    await runCli([
      "add", `git:${repo}`, "--adapter", "codex", "--installation-type", "local",
      "--target-root", workspace, "--mode", "tracking",
    ]);
    const configPath = join(workspace, ".agentwheel", "config.json");
    const config = JSON.parse(await readFile(configPath, "utf8"));
    config.packages[0].version = "^1.0.0";
    await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
    await runCli(["install", "--adapter", "codex", "--installation-type", "local", "--target-root", workspace]);

    const manifestPath = join(repo, "openpack.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    manifest.version = "2.0.0";
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    await git(repo, ["add", "openpack.json"]);
    await git(repo, ["commit", "-m", "unreleased major"]);

    const status = await runCli([
      "status", "--adapter", "codex", "--installation-type", "local",
      "--target-root", workspace, "--json", "--refresh",
    ]);
    const report = JSON.parse(status.stdout);
    expect(report.targets[0].error).toBeUndefined();
    expect(report.targets[0].packages[0].locked).toBe("1.0.0");
  });

  it("updates one tracking dependency while unrelated dependencies remain locked", async () => {
    const workspace = await tempRoot();
    const alpha = await gitSkillPackageFixture("dep-alpha", "alpha-skill");
    const beta = await skillPackageFixture("dep-beta", "beta-v1");
    const root = await metaPackageFixture("scoped-root", {
      alpha: { source: `git:${alpha}#main`, mode: "tracking", select: ["skills/alpha-skill"] },
      beta: { source: beta, mode: "tracking", select: ["skills/dep-beta"] },
    });
    await runCli(["add", root, "--adapter", "codex", "--installation-type", "local", "--target-root", workspace]);
    await runCli(["install", "--adapter", "codex", "--installation-type", "local", "--target-root", workspace, "--yes"]);
    const betaHashBefore = await lockedPackageSourceHash(workspace, "dep-beta");

    await updateGitSkill(alpha, "alpha-skill", "alpha-v2");
    await writeSkillPackage(beta, "dep-beta", "beta-v2");

    const preview = await runCli([
      "update", "--dependency", "dep-alpha", "--adapter", "codex", "--installation-type", "local", "--target-root", workspace, "--dry-run",
    ]);
    expect(preview.stdout).toContain("UPDATE");
    expect(preview.stdout).toContain("alpha-skill");
    expect(preview.stdout).not.toContain("UPDATE   MANAGED  skills/dep-beta");

    await runCli([
      "update", "--dependency", "dep-alpha", "--adapter", "codex", "--installation-type", "local", "--target-root", workspace,
    ]);
    await expect(readFile(join(workspace, ".agents", "skills", "alpha-skill", "SKILL.md"), "utf8")).resolves.toContain("alpha-v2");
    await expect(readFile(join(workspace, ".agents", "skills", "dep-beta", "SKILL.md"), "utf8")).resolves.not.toContain("beta-v2");
    await expect(lockedPackageSourceHash(workspace, "dep-beta")).resolves.toBe(betaHashBefore);

    const betaPreview = await runCli([
      "install", "--adapter", "codex", "--installation-type", "local", "--target-root", workspace, "--dry-run",
    ]);
    expect(betaPreview.stdout).toContain("UPDATE   MANAGED  skills/dep-beta");
  });

  it("updates a configured tracking root by name or normalized source without moving other roots", async () => {
    const workspace = await tempRoot();
    const alpha = await gitSkillPackageFixture("root-alpha", "alpha-root");
    const beta = await gitSkillPackageFixture("root-beta", "beta-root");
    await runCli(["add", `git:${alpha}#main`, "--adapter", "codex", "--installation-type", "local", "--target-root", workspace, "--mode", "tracking"]);
    await runCli(["add", `git:${beta}#main`, "--adapter", "codex", "--installation-type", "local", "--target-root", workspace, "--mode", "tracking"]);
    await runCli(["install", "--adapter", "codex", "--installation-type", "local", "--target-root", workspace]);
    const betaHashBefore = await lockedPackageSourceHash(workspace, "root-beta");
    const alphaNormalizedSource = await lockedRootNormalizedSource(workspace, "root-alpha");

    await updateGitSkill(alpha, "alpha-root", "alpha-v2");
    await updateGitSkill(beta, "beta-root", "beta-v2");

    const byName = await runCli([
      "update", "--dependency", "root-alpha", "--adapter", "codex", "--installation-type", "local", "--target-root", workspace, "--dry-run",
    ]);
    expect(byName.stdout).toContain("UPDATE");
    expect(byName.stdout).toContain("alpha-root");
    expect(byName.stdout).not.toMatch(/(?:UPDATE|REMOVE).*beta-root/);
    expect(byName.stdout).toContain("Summary: create 0, update 1, skip 1, remove 0, keep 0, drift 0, conflict 0, plugin 0");

    await runCli([
      "update", "--dependency", "root-alpha", "--adapter", "codex", "--installation-type", "local", "--target-root", workspace,
    ]);
    await expect(readFile(join(workspace, ".agents", "skills", "alpha-root", "SKILL.md"), "utf8")).resolves.toContain("alpha-v2");
    await expect(readFile(join(workspace, ".agents", "skills", "beta-root", "SKILL.md"), "utf8")).resolves.not.toContain("beta-v2");
    await expect(lockedPackageSourceHash(workspace, "root-beta")).resolves.toBe(betaHashBefore);

    await updateGitSkill(alpha, "alpha-root", "alpha-v3");
    const byNormalizedSource = await runCli([
      "update", "--dependency", alphaNormalizedSource, "--adapter", "codex", "--installation-type", "local", "--target-root", workspace, "--dry-run",
    ]);
    expect(byNormalizedSource.stdout).toContain("UPDATE");
    expect(byNormalizedSource.stdout).toContain("alpha-root");
    expect(byNormalizedSource.stdout).not.toMatch(/(?:UPDATE|REMOVE).*beta-root/);
    expect(byNormalizedSource.stdout).toContain("Summary: create 0, update 1, skip 1, remove 0, keep 0, drift 0, conflict 0, plugin 0");
  });

  it("preserves the entire non-selected graph when a scoped root update re-resolves a composed root", async () => {
    const workspace = await tempRoot();
    const selected = await gitSkillPackageFixture("selected-root", "selected-skill");
    const shared = await skillPackageFixture("shared-root", "shared-v1");
    const unrelated = await skillPackageFixture("unrelated-root", "unrelated-v1", {
      requires: { shared: { source: shared, mode: "tracking", select: ["skills/shared-root"] } },
    });
    const companion = await skillPackageFixture("companion-root", "companion-v1", {
      requires: { shared: { source: shared, mode: "tracking", select: ["skills/shared-root"] } },
    });
    await addSkillToPackage(unrelated, "unrelated-extra", "unrelated-extra-v1");
    await runCli(["add", `git:${selected}#main`, "--adapter", "codex", "--installation-type", "local", "--target-root", workspace, "--mode", "tracking"]);
    await runCli(["add", unrelated, "--adapter", "codex", "--installation-type", "local", "--target-root", workspace, "--mode", "tracking"]);
    await runCli(["add", companion, "--adapter", "codex", "--installation-type", "local", "--target-root", workspace, "--mode", "tracking"]);
    await runCli(["install", "--adapter", "codex", "--installation-type", "local", "--target-root", workspace, "--yes"]);

    const before = await readTestGraphLock(workspace);
    const sharedNode = before.canonical.nodes.find((node) => node.name === "shared-root");
    if (!sharedNode) throw new Error("Shared node missing from graph lock");
    expect(sharedNode.requiredBy).toHaveLength(2);
    expect(before.canonical.artifacts.find((artifact) => artifact.graphNodeId === sharedNode.id)?.owners).toHaveLength(2);
    const beforeNonSelected = nonSelectedCanonicalGraph(before, "selected-root");

    await updateGitSkill(selected, "selected-skill", "selected-v2");
    await writeSkillPackage(unrelated, "unrelated-root", "unrelated-v2", {
      requires: { shared: { source: shared, mode: "tracking", select: ["skills/shared-root"] } },
    });
    const configPath = join(workspace, ".agentwheel", "config.json");
    const config = JSON.parse(await readFile(configPath, "utf8")) as {
      packages: Array<{ name: string; select?: string[] }>;
    };
    const unrelatedConfig = config.packages.find((pkg) => pkg.name === "unrelated-root");
    if (!unrelatedConfig) throw new Error("Unrelated package missing from config");
    unrelatedConfig.select = ["skills/unrelated-root", "skills/unrelated-extra"];
    await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");

    const preview = await runCli([
      "update", "--dependency", "selected-root", "--adapter", "codex", "--installation-type", "local", "--target-root", workspace, "--dry-run",
    ]);
    expect(preview.stdout).toContain("UPDATE   MANAGED  skills/selected-skill");
    expect(preview.stdout).not.toMatch(/UPDATE\s+MANAGED\s+skills\/(?:unrelated|companion|shared)-/);
    expect(preview.stdout).toContain("Summary: create 0, update 1");
    expect(preview.stdout).toMatch(/remove 0, keep \d+, drift 0, conflict 0, plugin 0/);
    expect(preview.stdout.match(/^MOVED node /gm) ?? []).toHaveLength(1);
    expect(preview.stdout).not.toMatch(/^MOVED node .*unrelated-root/m);

    await runCli([
      "update", "--dependency", "selected-root", "--adapter", "codex", "--installation-type", "local", "--target-root", workspace,
    ]);
    await expect(readFile(join(workspace, ".agents", "skills", "selected-skill", "SKILL.md"), "utf8")).resolves.toContain("selected-v2");

    const after = await readTestGraphLock(workspace);
    expect(nonSelectedCanonicalGraph(after, "selected-root")).toEqual(beforeNonSelected);
    expect(after.canonical.nodes.find((node) => node.name === "selected-root")?.sourceHash)
      .not.toBe(before.canonical.nodes.find((node) => node.name === "selected-root")?.sourceHash);
  });

  it("rejects missing and ambiguous dependency update selectors", async () => {
    const workspace = await tempRoot();
    const source = await packageFixture("dependency-errors");
    await runCli(["add", source, "--adapter", "codex", "--installation-type", "local", "--target-root", workspace]);
    await runCli(["install", "--adapter", "codex", "--installation-type", "local", "--target-root", workspace]);

    await expect(runCli([
      "update", "--dependency", "missing", "--adapter", "codex", "--installation-type", "local", "--target-root", workspace, "--dry-run",
    ])).rejects.toMatchObject({ stderr: expect.stringContaining("Tracking dependency not found in graph lock: missing") });

    const first = await gitSkillPackageFixture("duplicate-dependency", "duplicate-one");
    const second = await gitSkillPackageFixture("duplicate-dependency", "duplicate-two");
    const ambiguousRoot = await metaPackageFixture("ambiguous-root", {
      first: { source: `git:${first}#main`, mode: "tracking", select: ["skills/duplicate-one"] },
      second: { source: `git:${second}#main`, mode: "tracking", select: ["skills/duplicate-two"] },
    });
    const ambiguousWorkspace = await tempRoot();
    await runCli(["add", ambiguousRoot, "--adapter", "codex", "--installation-type", "local", "--target-root", ambiguousWorkspace]);
    await runCli(["install", "--adapter", "codex", "--installation-type", "local", "--target-root", ambiguousWorkspace, "--yes"]);
    await expect(runCli([
      "update", "--dependency", "duplicate-dependency", "--adapter", "codex", "--installation-type", "local", "--target-root", ambiguousWorkspace, "--dry-run",
    ])).rejects.toMatchObject({ stderr: expect.stringContaining("Dependency update selector is ambiguous") });
  });

  it("updates an aliased configured root by node name and normalized source", async () => {
    const workspace = await tempRoot();
    const alpha = await gitSkillPackageFixture("metadata-alpha", "alpha-root");
    const beta = await gitSkillPackageFixture("metadata-beta", "beta-root");
    await runCli(["add", `git:${alpha}#main`, "--name", "alpha-alias", "--adapter", "codex", "--installation-type", "local", "--target-root", workspace, "--mode", "tracking"]);
    await runCli(["add", `git:${beta}#main`, "--adapter", "codex", "--installation-type", "local", "--target-root", workspace, "--mode", "tracking"]);
    await runCli(["install", "--adapter", "codex", "--installation-type", "local", "--target-root", workspace]);
    const betaHashBefore = await lockedPackageSourceHash(workspace, "metadata-beta");
    const alphaNormalizedSource = await lockedRootNormalizedSource(workspace, "alpha-alias");

    await updateGitSkill(alpha, "alpha-root", "alpha-v2");
    await updateGitSkill(beta, "beta-root", "beta-v2");

    const byNodeName = await runCli([
      "update", "--dependency", "metadata-alpha", "--adapter", "codex", "--installation-type", "local", "--target-root", workspace, "--dry-run",
    ]);
    expect(byNodeName.stdout).toContain("UPDATE   MANAGED  skills/alpha-root");
    expect(byNodeName.stdout).toContain("Summary: create 0, update 1, skip 1, remove 0, keep 0, drift 0, conflict 0, plugin 0");

    await runCli([
      "update", "--dependency", "metadata-alpha", "--adapter", "codex", "--installation-type", "local", "--target-root", workspace,
    ]);
    await expect(readFile(join(workspace, ".agents", "skills", "alpha-root", "SKILL.md"), "utf8")).resolves.toContain("alpha-v2");
    await expect(lockedPackageSourceHash(workspace, "metadata-beta")).resolves.toBe(betaHashBefore);

    await updateGitSkill(alpha, "alpha-root", "alpha-v3");
    const byNormalizedSource = await runCli([
      "update", "--dependency", alphaNormalizedSource, "--adapter", "codex", "--installation-type", "local", "--target-root", workspace, "--dry-run",
    ]);
    expect(byNormalizedSource.stdout).toContain("UPDATE   MANAGED  skills/alpha-root");
    expect(byNormalizedSource.stdout).toContain("Summary: create 0, update 1, skip 1, remove 0, keep 0, drift 0, conflict 0, plugin 0");
  });

  it("scopes install <name> without installing or removing other configured packages", async () => {
    const workspace = await tempRoot();
    const alpha = await skillPackageFixture("scoped-alpha", "alpha-v1");
    const beta = await skillPackageFixture("scoped-beta", "beta-v1");
    const alphaDest = join(workspace, ".agents", "skills", "scoped-alpha", "SKILL.md");
    const betaDest = join(workspace, ".agents", "skills", "scoped-beta", "SKILL.md");

    await runCli(["add", alpha, "--adapter", "codex", "--installation-type", "local", "--target-root", workspace]);
    await runCli(["add", beta, "--adapter", "codex", "--installation-type", "local", "--target-root", workspace]);

    const alphaInstall = await runCli(["install", "scoped-alpha", "--adapter", "codex", "--installation-type", "local", "--target-root", workspace]);
    expect(alphaInstall.stdout).toContain("CREATE");
    await expect(readFile(alphaDest, "utf8")).resolves.toContain("alpha-v1");
    await expect(readFile(betaDest, "utf8")).rejects.toThrow();

    await runCli(["install", "scoped-beta", "--adapter", "codex", "--installation-type", "local", "--target-root", workspace]);
    await expect(readFile(betaDest, "utf8")).resolves.toContain("beta-v1");

    const secondAlphaInstall = await runCli(["install", "scoped-alpha", "--adapter", "codex", "--installation-type", "local", "--target-root", workspace]);
    expect(secondAlphaInstall.stdout).toContain("SKIP");
    await expect(readFile(alphaDest, "utf8")).resolves.toContain("alpha-v1");
    await expect(readFile(betaDest, "utf8")).resolves.toContain("beta-v1");
  });

  it.each(["install", "update"])("preserves artifacts selected by another root from the same dependency during only-source %s", async (verb) => {
    const workspace = await tempRoot();
    const shared = await skillPackageFixture("shared-alpha", "alpha");
    await mkdir(join(shared, "skills", "shared-beta"), { recursive: true });
    await writeFile(join(shared, "skills", "shared-beta", "SKILL.md"), "---\nname: shared-beta\ndescription: Shared fixture.\n---\n\n# Beta\n");
    const rootA = await skillPackageFixture("consumer-a", "A", {
      requires: { shared: { source: shared, select: ["skills/shared-alpha"] } },
    });
    const rootB = await skillPackageFixture("consumer-b", "B", {
      requires: { shared: { source: shared, select: ["skills/shared-beta"] } },
    });
    for (const source of [rootA, rootB]) {
      await runCli(["add", source, "--adapter", "codex", "--target-root", workspace, "--mode", "tracking"]);
    }
    const configPath = join(workspace, ".agentwheel", "config.json");
    const config = JSON.parse(await readFile(configPath, "utf8"));
    config.packages.find((pkg: { name: string }) => pkg.name === "consumer-a").aliases = {
      "shared-alpha:skills/shared-alpha": "renamed-shared-alpha",
    };
    await writeFile(configPath, JSON.stringify(config));
    await runCli(["install", "--adapter", "codex", "--target-root", workspace, "--yes"]);
    const result = await runCli([verb, "consumer-a", "--adapter", "codex", "--target-root", workspace, "--only-source", "--yes"]);
    expect(result.stdout).not.toContain("REMOVE");
    await expect(readFile(join(workspace, ".agents", "skills", "shared-beta", "SKILL.md"), "utf8")).resolves.toContain("Beta");
    const lock = await readTestGraphLock(workspace);
    expect(lock.canonical.namespacing.length).toBeGreaterThan(0);
    expect(lock.canonical.artifacts.some((artifact) => artifact.name === "shared-beta")).toBe(true);
    const ownerB = lock.canonical.roots.find((root) => root.rootId === "consumer-b")!;
    expect(lock.canonical.edges.some((edge) => edge.from === ownerB.graphNodeId)).toBe(true);
    // Applying the same scope twice must not lose the preserved graph contribution.
    await runCli([verb, "consumer-a", "--adapter", "codex", "--target-root", workspace, "--only-source", "--yes"]);
    await expect(readFile(join(workspace, ".agents", "skills", "shared-beta", "SKILL.md"), "utf8")).resolves.toContain("Beta");
    expect((await readTestGraphLock(workspace)).canonical).toEqual(lock.canonical);
  });

  it("removes obsolete artifacts exclusively owned by the selected package and its former dependency", async () => {
    const workspace = await tempRoot();
    const dependency = await skillPackageFixture("obsolete-dependency", "old dependency");
    const source = await skillPackageFixture("selected-owner", "selected", {
      requires: { old: { source: dependency, select: ["skills/obsolete-dependency"] } },
    });
    await addSkillToPackage(source, "obsolete-root-skill", "old root skill");
    await runCli(["add", source, "--adapter", "codex", "--target-root", workspace]);
    await runCli(["install", "--adapter", "codex", "--target-root", workspace, "--yes"]);
    await rm(join(source, "skills", "obsolete-root-skill"), { recursive: true });
    await writeSkillManifest(source, "selected-owner");
    const result = await runCli(["install", "selected-owner", "--adapter", "codex", "--target-root", workspace, "--only-source", "--yes"]);
    expect(result.stdout).toContain("REMOVE");
    for (const name of ["obsolete-root-skill", "obsolete-dependency"]) {
      await expect(stat(join(workspace, ".agents", "skills", name))).rejects.toThrow();
      expect((await readCodexManifest(workspace)).entries.some((entry) => entry.artifactName === name)).toBe(false);
    }
  });

  it("preserves stale content when its provenance includes an unidentified owner", async () => {
    const workspace = await tempRoot();
    const source = await skillPackageFixture("selected-known", "selected");
    await addSkillToPackage(source, "unidentified-skill", "preserved");
    await runCli(["add", source, "--adapter", "codex", "--target-root", workspace]);
    await runCli(["install", "--adapter", "codex", "--target-root", workspace]);
    const state = join(workspace, ".agentwheel");
    const file = (await readdir(state)).find((name) => name.startsWith("codex.local.") && name.endsWith(".install-manifest.json"))!;
    const manifest = JSON.parse(await readFile(join(state, file), "utf8"));
    const entry = manifest.entries.find((candidate: TestManifestEntry) => candidate.artifactName === "unidentified-skill");
    entry.owners.push("unidentified-owner");
    entry.refCount = entry.owners.length;
    await writeFile(join(state, file), JSON.stringify(manifest));
    await rm(join(source, "skills", "unidentified-skill"), { recursive: true });
    const result = await runCli(["install", "selected-known", "--adapter", "codex", "--target-root", workspace, "--only-source"]);
    expect(result.stdout).not.toContain("REMOVE");
    await expect(readFile(join(workspace, ".agents", "skills", "unidentified-skill", "SKILL.md"), "utf8")).resolves.toContain("preserved");
    expect(manifestEntry(await readCodexManifest(workspace), ".agents/skills/unidentified-skill").owners).toContain("unidentified-owner");
  });

  it("preserves other packages when installing an explicit source with --only-source", async () => {
    const workspace = await tempRoot();
    const alpha = await skillPackageFixture("selected-pack", "selected-v1");
    const beta = await skillPackageFixture("unrelated-pack", "unrelated-v1");
    for (const source of [alpha, beta]) {
      await runCli(["add", source, "--adapter", "codex", "--target-root", workspace]);
    }
    await runCli(["install", "--adapter", "codex", "--target-root", workspace]);
    const result = await runCli(["install", alpha, "--adapter", "codex", "--target-root", workspace, "--only-source"]);
    expect(result.stdout).not.toContain("REMOVE");
    await expect(readFile(join(workspace, ".agents", "skills", "unrelated-pack", "SKILL.md"), "utf8")).resolves.toContain("unrelated-v1");
    expect((await readTestGraphLock(workspace)).canonical.roots.map((root) => root.rootId).sort()).toEqual([
      "selected-pack", "unrelated-pack",
    ]);
  });

  it("isolates a configured package with --only-source before resolving unrelated packages", async () => {
    const workspace = await tempRoot();
    const source = await skillPackageFixture("only-source-owner", "owner-v1");
    const preserved = await skillPackageFixture("only-source-preserved", "preserved-v1");
    await runCli([
      "add",
      source,
      "--adapter",
      "codex",
      "--installation-type",
      "local",
      "--target-root",
      workspace,
      "--select",
      "skills/only-source-owner",
    ]);
    await runCli([
      "add",
      preserved,
      "--adapter",
      "codex",
      "--installation-type",
      "local",
      "--target-root",
      workspace,
      "--select",
      "skills/only-source-preserved",
    ]);
    await runCli(["install", "--adapter", "codex", "--target-root", workspace]);
    await appendMissingConfiguredPackage(workspace, "unrelated-broken");

    const result = await runCli([
      "install",
      "only-source-owner",
      "--adapter",
      "codex",
      "--installation-type",
      "local",
      "--target-root",
      workspace,
      "--only-source",
    ]);

    expect(result.stdout).toContain("Applied codex");
    await expect(readFile(join(workspace, ".agents", "skills", "only-source-owner", "SKILL.md"), "utf8")).resolves.toContain("owner-v1");
    await expect(readFile(join(workspace, ".agents", "skills", "only-source-preserved", "SKILL.md"), "utf8")).resolves.toContain("preserved-v1");
    expect((await readTestGraphLock(workspace)).canonical.roots.map((root) => root.rootId).sort()).toEqual([
      "only-source-owner",
      "only-source-preserved",
    ]);
  });

  it("updates a configured skill through only its owning package", async () => {
    const workspace = await tempRoot();
    const source = await skillPackageFixture("daily-skill", "daily-v1");
    const destination = join(workspace, ".agents", "skills", "daily-skill", "SKILL.md");
    await runCli([
      "add",
      source,
      "--name",
      "management-pack",
      "--adapter",
      "codex",
      "--installation-type",
      "local",
      "--target-root",
      workspace,
      "--select",
      "skills/daily-skill",
    ]);
    await runCli([
      "install",
      "management-pack",
      "--adapter",
      "codex",
      "--installation-type",
      "local",
      "--target-root",
      workspace,
      "--only-source",
    ]);
    await writeSkillPackage(source, "daily-skill", "daily-v2");
    await appendMissingConfiguredPackage(workspace, "unrelated-broken");

    const result = await runCli([
      "skill",
      "update",
      "daily-skill",
      "--adapter",
      "codex",
      "--installation-type",
      "local",
      "--target-root",
      workspace,
    ]);

    expect(result.stdout).toContain("Skill daily-skill: management-pack (install).");
    expect(result.stdout).toContain("UPDATE");
    await expect(readFile(destination, "utf8")).resolves.toContain("daily-v2");
  });

  it("resolves an implicitly selected skill owner without evaluating unrelated explicit selections", async () => {
    const workspace = await tempRoot();
    const source = await skillPackageFixture("implicit-skill", "implicit-v1");
    await runCli([
      "add", source, "--name", "implicit-pack", "--adapter", "codex", "--target-root", workspace,
    ]);
    await appendMissingConfiguredPackage(workspace, "unrelated-broken");

    const result = await runCli([
      "skill", "update", "implicit-skill", "--adapter", "codex", "--target-root", workspace,
    ]);

    expect(result.stdout).toContain("Skill implicit-skill: implicit-pack (install).");
    await expect(readFile(join(workspace, ".agents", "skills", "implicit-skill", "SKILL.md"), "utf8"))
      .resolves.toContain("implicit-v1");
  });

  it("resolves a skill owner through a first-class selection import", async () => {
    const workspace = await tempRoot();
    const source = await skillPackageFixture("imported-skill", "imported-v1");
    await mkdir(join(source, ".agentwheel"), { recursive: true });
    await writeFile(join(source, ".agentwheel", "config.json"), `${JSON.stringify({
      schemaVersion: 2,
      exports: { selections: { default: { select: ["skills/imported-skill"] } } },
      packages: [],
      registry: {},
      trust: {},
      profiles: {},
      agents: {},
    }, null, 2)}\n`, "utf8");
    await runCli([
      "add", source, "--name", "imported-pack", "--adapter", "codex", "--target-root", workspace,
    ]);
    const configPath = join(workspace, ".agentwheel", "config.json");
    const config = JSON.parse(await readFile(configPath, "utf8"));
    config.schemaVersion = 2;
    config.exports = { selections: {} };
    delete config.packages[0].select;
    delete config.packages[0].skills;
    config.packages[0].selection = { export: "default" };
    await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");

    const result = await runCli([
      "skill", "update", "imported-skill", "--adapter", "codex", "--target-root", workspace,
    ]);

    expect(result.stdout).toContain("Skill imported-skill: imported-pack (install).");
    await expect(readFile(join(workspace, ".agents", "skills", "imported-skill", "SKILL.md"), "utf8"))
      .resolves.toContain("imported-v1");
  });

  it("updates only the requested skill from a multi-skill imported selection", async () => {
    const workspace = await tempRoot();
    const source = await skillPackageFixture("alpha", "alpha-v1");
    await addSkillToPackage(source, "beta", "beta-v1");
    await mkdir(join(source, ".agentwheel"), { recursive: true });
    await writeFile(join(source, ".agentwheel", "config.json"), `${JSON.stringify({
      schemaVersion: 2,
      exports: { selections: { default: { select: ["skills/alpha", "skills/beta"] } } },
      packages: [],
      registry: {},
      trust: {},
      profiles: {},
      agents: {},
    }, null, 2)}\n`, "utf8");
    await runCli([
      "add", source, "--name", "imported-multi-pack", "--adapter", "codex", "--target-root", workspace,
    ]);
    const configPath = join(workspace, ".agentwheel", "config.json");
    const config = JSON.parse(await readFile(configPath, "utf8"));
    config.schemaVersion = 2;
    config.exports = { selections: {} };
    delete config.packages[0].select;
    delete config.packages[0].skills;
    config.packages[0].selection = { export: "default" };
    await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
    await runCli([
      "install", "imported-multi-pack", "--adapter", "codex", "--target-root", workspace, "--only-source",
    ]);

    const alphaPath = join(workspace, ".agents", "skills", "alpha", "SKILL.md");
    const betaPath = join(workspace, ".agents", "skills", "beta", "SKILL.md");
    const betaBytesBefore = await readFile(betaPath);
    const manifestBefore = await readCodexManifest(workspace);
    const betaManifestBefore = manifestBefore.entries.find((entry) => entry.artifactName === "beta");
    const lockBefore = await readTestGraphLock(workspace);
    const betaLockBefore = lockBefore.canonical.artifacts.find((artifact) => artifact.type === "skills" && artifact.name === "beta");
    expect(betaManifestBefore).toBeDefined();
    expect(betaLockBefore).toBeDefined();

    await addSkillToPackage(source, "alpha", "alpha-v2");
    await addSkillToPackage(source, "beta", "beta-v2");
    const result = await runCli([
      "skill", "update", "alpha", "--adapter", "codex", "--target-root", workspace,
    ]);

    expect(result.stdout).toContain("Skill alpha: imported-multi-pack (install).");
    expect(result.stdout).toMatch(/UPDATE.*skills\/alpha/);
    expect(result.stdout).not.toMatch(/UPDATE.*skills\/beta/);
    await expect(readFile(alphaPath, "utf8")).resolves.toContain("alpha-v2");
    expect(await readFile(betaPath)).toEqual(betaBytesBefore);
    const manifestAfter = await readCodexManifest(workspace);
    expect(manifestAfter.entries.find((entry) => entry.artifactName === "beta")).toMatchObject({
      path: betaManifestBefore?.path,
      hash: betaManifestBefore?.hash,
      sourceHash: betaManifestBefore?.sourceHash,
      owners: betaManifestBefore?.owners,
      artifactName: "beta",
    });
    const lockAfter = await readTestGraphLock(workspace);
    expect(lockAfter.canonical.artifacts.find((artifact) => artifact.type === "skills" && artifact.name === "beta"))
      .toEqual(betaLockBefore);
    const fullPreview = await runCli([
      "install", "--adapter", "codex", "--target-root", workspace, "--dry-run",
    ]);
    expect(fullPreview.stdout).toMatch(/UPDATE.*skills\/beta/);
  });

  it("preserves dependency-only sibling graph state during a focused skill update", async () => {
    const workspace = await tempRoot();
    const packages = await tempRoot("agentwheel-focused-sibling-deps-");
    const source = join(packages, "root");
    const reviewCore = join(packages, "review-core");
    const publicCore = join(packages, "public-core");

    await mkdir(join(publicCore, "fragments"), { recursive: true });
    await writeFile(join(publicCore, "fragments", "role-communicator.md"), "Communicator contract\n", "utf8");
    await writeFile(join(publicCore, "fragments", "focused-v1.md"), "Focused version one\n", "utf8");
    await writeFile(join(publicCore, "fragments", "focused-v2.md"), "Focused version two\n", "utf8");
    await writeFile(join(publicCore, "openpack.json"), `${JSON.stringify({
      schemaVersion: 2,
      name: "fixture/public-core",
      version: "1.0.0",
      provides: [{ type: "fragments", path: "fragments" }],
    }, null, 2)}\n`, "utf8");

    await mkdir(join(reviewCore, "skills", "review-pr"), { recursive: true });
    await mkdir(join(reviewCore, "roles", "communicator"), { recursive: true });
    await writeFile(join(reviewCore, "skills", "review-pr", "SKILL.md"), [
      "---",
      "name: review-pr",
      "description: Review fixture.",
      "---",
      "",
      "# Review",
      "",
    ].join("\n"), "utf8");
    await writeFile(
      join(reviewCore, "roles", "communicator", "AGENTS.md"),
      "<!-- openpack:include pub:fragments/role-communicator.md -->\n",
      "utf8",
    );
    await writeFile(join(reviewCore, "openpack.json"), `${JSON.stringify({
      schemaVersion: 2,
      name: "fixture/review-core",
      version: "1.0.0",
      requires: {
        pub: {
          source: "../public-core",
          select: ["fragments/role-communicator.md"],
        },
      },
      provides: [
        { type: "skills", path: "skills" },
        { type: "instructions", path: "roles/communicator/AGENTS.md" },
      ],
    }, null, 2)}\n`, "utf8");

    await writeSkillPackage(source, "alpha", "alpha-v1");
    await addSkillToPackage(source, "beta", "beta-v1");
    await writeFile(join(source, "skills", "alpha", "SKILL.md"), [
      "---",
      "name: alpha",
      "description: alpha-v1",
      "---",
      "",
      "<!-- openpack:include public-core:fragments/focused-v1.md -->",
      "",
    ].join("\n"), "utf8");
    const rootManifestPath = join(source, "openpack.json");
    const rootManifest = JSON.parse(await readFile(rootManifestPath, "utf8"));
    rootManifest.requires = {
      "review-core": {
        source: "../review-core",
        select: ["skills/review-pr"],
      },
      "public-core": {
        source: "../public-core",
      },
    };
    rootManifest.provides[0].items = {
      beta: { requires: ["review-core:skills/review-pr"] },
    };
    await writeFile(rootManifestPath, `${JSON.stringify(rootManifest, null, 2)}\n`, "utf8");

    await mkdir(join(workspace, ".agentwheel"), { recursive: true });
    await writeFile(join(workspace, ".agentwheel", "config.json"), `${JSON.stringify({
      schemaVersion: 2,
      packages: [{
        name: "focused-root",
        source,
        driver: "local",
        adapter: "codex",
        installationType: "local",
        mode: "pinned",
        select: ["skills/alpha", "skills/beta"],
      }],
      exports: { selections: {} },
      registry: {},
      trust: {},
      profiles: {},
      agents: {},
    }, null, 2)}\n`, "utf8");
    await runCli([
      "install", "focused-root", "--adapter", "codex", "--target-root", workspace, "--only-source", "--yes",
    ]);

    const lockBefore = await readTestGraphLock(workspace);
    const publicNodeBefore = lockBefore.canonical.nodes.find((node) => node.name === "fixture/public-core");
    const reviewNodeBefore = lockBefore.canonical.nodes.find((node) => node.name === "fixture/review-core");
    const rootNodeBefore = lockBefore.canonical.roots.find((root) => root.rootId === "focused-root")?.graphNodeId;
    const dependencyEdgeBefore = lockBefore.canonical.edges.find(
      (edge) => edge.from === reviewNodeBefore?.id && edge.to === publicNodeBefore?.id,
    );
    const includeEdgeBefore = lockBefore.canonical.includeEdges.find(
      (edge) => edge.fromNodeId === reviewNodeBefore?.id && edge.toNodeId === publicNodeBefore?.id,
    );
    const focusedIncludeBefore = lockBefore.canonical.includeEdges.find(
      (edge) => edge.fromNodeId === rootNodeBefore
        && edge.toNodeId === publicNodeBefore?.id
        && edge.selector === "fragments/focused-v1.md",
    );
    expect(publicNodeBefore).toBeDefined();
    expect(reviewNodeBefore).toBeDefined();
    expect(dependencyEdgeBefore).toBeDefined();
    expect(includeEdgeBefore).toBeDefined();
    expect(focusedIncludeBefore).toBeDefined();

    await writeFile(join(source, "skills", "alpha", "SKILL.md"), [
      "---",
      "name: alpha",
      "description: alpha-v2",
      "---",
      "",
      "<!-- openpack:include public-core:fragments/focused-v2.md -->",
      "",
    ].join("\n"), "utf8");
    await addSkillToPackage(source, "beta", "beta-v2");
    const update = await runCli([
      "skill", "update", "alpha", "--adapter", "codex", "--target-root", workspace, "--yes",
    ]);

    expect(update.stdout).toMatch(/UPDATE.*skills\/alpha/);
    expect(update.stdout).not.toMatch(/UPDATE.*skills\/beta/);
    const lockAfter = await readTestGraphLock(workspace);
    const rootNodeAfter = lockAfter.canonical.roots.find((root) => root.rootId === "focused-root")?.graphNodeId;
    expect(lockAfter.canonical.nodes.find((node) => node.id === publicNodeBefore?.id)).toMatchObject({
      id: publicNodeBefore?.id,
      name: publicNodeBefore?.name,
      sourceHash: publicNodeBefore?.sourceHash,
      requiredBy: expect.arrayContaining([reviewNodeBefore?.id, rootNodeAfter]),
    });
    expect(lockAfter.canonical.edges.find(
      (edge) => edge.from === reviewNodeBefore?.id && edge.to === publicNodeBefore?.id,
    )).toEqual(dependencyEdgeBefore);
    expect(lockAfter.canonical.includeEdges.find(
      (edge) => edge.fromNodeId === reviewNodeBefore?.id && edge.toNodeId === publicNodeBefore?.id,
    )).toEqual(includeEdgeBefore);
    expect(lockAfter.canonical.includeEdges.some(
      (edge) => edge.fromNodeId === rootNodeBefore
        && edge.toNodeId === publicNodeBefore?.id
        && edge.selector === "fragments/focused-v1.md",
    )).toBe(false);
    expect(lockAfter.canonical.includeEdges.some(
      (edge) => edge.toNodeId === publicNodeBefore?.id && edge.selector === "fragments/focused-v2.md",
    )).toBe(true);
  });

  it("updates only the explicitly selected package when aliased packages provide the same skill", async () => {
    const workspace = await tempRoot();
    const first = await namedSkillPackageFixture("fixture/first-owner", "shared-skill", "first-v1");
    const second = await namedSkillPackageFixture("fixture/second-owner", "shared-skill", "second-v1");
    await runCli([
      "add", first, "--name", "first-owner", "--adapter", "codex", "--target-root", workspace,
      "--skill", "shared-skill",
    ]);
    await runCli([
      "add", second, "--name", "second-owner", "--adapter", "codex", "--target-root", workspace,
      "--skill", "shared-skill",
    ]);
    const configPath = join(workspace, ".agentwheel", "config.json");
    const config = JSON.parse(await readFile(configPath, "utf8"));
    config.packages.find((pkg: { name: string }) => pkg.name === "first-owner").aliases = {
      "fixture/first-owner:skills/shared-skill": "first-shared-skill",
    };
    config.packages.find((pkg: { name: string }) => pkg.name === "second-owner").aliases = {
      "fixture/second-owner:skills/shared-skill": "second-shared-skill",
    };
    await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
    await runCli(["install", "--adapter", "codex", "--target-root", workspace]);

    const firstPath = join(workspace, ".agents", "skills", "first-shared-skill", "SKILL.md");
    const secondPath = join(workspace, ".agents", "skills", "second-shared-skill", "SKILL.md");
    const secondBytesBefore = await readFile(secondPath);
    const manifestBefore = await readCodexManifest(workspace);
    const secondManifestBefore = manifestBefore.entries.find((entry) => entry.path.includes("second-shared-skill"));
    const lockBefore = await readTestGraphLock(workspace);
    const secondRootBefore = lockBefore.canonical.roots.find((root) => root.rootId === "second-owner");
    const secondArtifactBefore = lockBefore.canonical.artifacts.find(
      (artifact) => artifact.graphNodeId === secondRootBefore?.graphNodeId && artifact.name === "shared-skill",
    );
    const secondNamespaceBefore = lockBefore.canonical.namespacing.find(
      (decision) => decision.graphNodeId === secondRootBefore?.graphNodeId,
    );
    const nonSelectedGraphBefore = nonSelectedCanonicalGraph(lockBefore, "fixture/first-owner");
    expect(secondManifestBefore).toBeDefined();
    expect(secondArtifactBefore).toBeDefined();
    expect(secondNamespaceBefore).toBeDefined();

    await addSkillToPackage(first, "shared-skill", "first-v2");
    await addSkillToPackage(second, "shared-skill", "second-v2");
    const result = await runCli([
      "skill", "update", "shared-skill", "--package", "first-owner",
      "--adapter", "codex", "--target-root", workspace,
    ]);

    expect(result.stdout).toContain("Skill shared-skill: first-owner (install).");
    expect(result.stdout).toMatch(/UPDATE.*skills\/first-shared-skill/);
    expect(result.stdout).not.toMatch(/UPDATE.*skills\/second-shared-skill/);
    await expect(readFile(firstPath, "utf8")).resolves.toContain("first-v2");
    expect(await readFile(secondPath)).toEqual(secondBytesBefore);
    const manifestAfter = await readCodexManifest(workspace);
    expect(manifestAfter.entries.find((entry) => entry.path.includes("second-shared-skill")))
      .toMatchObject({
        path: secondManifestBefore?.path,
        hash: secondManifestBefore?.hash,
        sourceHash: secondManifestBefore?.sourceHash,
        owners: secondManifestBefore?.owners,
        artifactName: "shared-skill",
      });
    const lockAfter = await readTestGraphLock(workspace);
    expect(lockAfter.canonical.artifacts.find(
      (artifact) => artifact.graphNodeId === secondRootBefore?.graphNodeId && artifact.name === "shared-skill",
    )).toEqual(secondArtifactBefore);
    expect(lockAfter.canonical.namespacing.find(
      (decision) => decision.graphNodeId === secondRootBefore?.graphNodeId,
    )).toEqual(secondNamespaceBefore);
    expect(nonSelectedCanonicalGraph(lockAfter, "fixture/first-owner")).toEqual(nonSelectedGraphBefore);
  });

  it("uses the canonical skill identity when one sibling install name collides with it", async () => {
    const workspace = await tempRoot();
    const source = await skillPackageFixture("canonical-skill", "canonical-v1");
    await addSkillToPackage(source, "aliased-sibling", "sibling-v1");
    await runCli([
      "add", source, "--name", "alias-collision-pack", "--adapter", "codex", "--target-root", workspace,
      "--skill", "canonical-skill", "--skill", "aliased-sibling",
    ]);
    const configPath = join(workspace, ".agentwheel", "config.json");
    const config = JSON.parse(await readFile(configPath, "utf8"));
    config.packages[0].aliases = {
      "canonical-skill:skills/canonical-skill": "canonical-runtime",
      "canonical-skill:skills/aliased-sibling": "canonical-skill",
    };
    await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
    await runCli(["install", "--adapter", "codex", "--target-root", workspace]);

    const canonicalPath = join(workspace, ".agents", "skills", "canonical-runtime", "SKILL.md");
    const siblingPath = join(workspace, ".agents", "skills", "canonical-skill", "SKILL.md");
    const siblingBytesBefore = await readFile(siblingPath);
    const manifestBefore = await readCodexManifest(workspace);
    const siblingManifestBefore = manifestBefore.entries.find((entry) => entry.artifactName === "aliased-sibling");
    const lockBefore = await readTestGraphLock(workspace);
    const siblingArtifactBefore = lockBefore.canonical.artifacts.find(
      (artifact) => artifact.type === "skills" && artifact.name === "aliased-sibling",
    );
    const siblingNodeBefore = lockBefore.canonical.nodes.find((node) => node.id === siblingArtifactBefore?.graphNodeId);
    expect(siblingManifestBefore).toBeDefined();
    expect(siblingArtifactBefore).toBeDefined();
    expect(siblingNodeBefore).toBeDefined();

    await addSkillToPackage(source, "canonical-skill", "canonical-v2");
    await addSkillToPackage(source, "aliased-sibling", "sibling-v2");
    const result = await runCli([
      "skill", "update", "canonical-skill", "--adapter", "codex", "--target-root", workspace,
    ]);

    expect(result.stdout).toContain("Skill canonical-skill: alias-collision-pack (install).");
    expect(result.stdout).toMatch(/UPDATE.*skills\/canonical-runtime/);
    await expect(readFile(canonicalPath, "utf8")).resolves.toContain("canonical-v2");
    expect(await readFile(siblingPath)).toEqual(siblingBytesBefore);
    const manifestAfter = await readCodexManifest(workspace);
    const siblingManifestAfter = manifestAfter.entries.find((entry) => entry.artifactName === "aliased-sibling");
    expect(manifestIdentity(siblingManifestAfter)).toEqual(manifestIdentity(siblingManifestBefore));
    const lockAfter = await readTestGraphLock(workspace);
    expect(lockAfter.canonical.artifacts.find(
      (artifact) => artifact.type === "skills" && artifact.name === "aliased-sibling",
    )).toEqual(siblingArtifactBefore);
    expect(lockAfter.canonical.nodes.find((node) => node.id === siblingArtifactBefore?.graphNodeId))
      .toEqual(siblingNodeBefore);
  });

  it("re-resolves a tracking package that owns the requested skill", async () => {
    const workspace = await tempRoot();
    const source = await gitSkillPackageFixture("tracking-pack", "tracking-skill");
    const destination = join(workspace, ".agents", "skills", "tracking-skill", "SKILL.md");
    await runCli([
      "add",
      `git:${source}#main`,
      "--name",
      "tracking-pack",
      "--adapter",
      "codex",
      "--target-root",
      workspace,
      "--mode",
      "tracking",
      "--skill",
      "tracking-skill",
    ]);
    await runCli([
      "install", "tracking-pack", "--adapter", "codex", "--target-root", workspace, "--only-source",
    ]);
    await updateGitSkill(source, "tracking-skill", "tracking-v2");
    await appendMissingConfiguredPackage(workspace, "unrelated-broken");

    const result = await runCli([
      "skill", "update", "tracking-skill", "--adapter", "codex", "--target-root", workspace,
    ]);

    expect(result.stdout).toContain("Skill tracking-skill: tracking-pack (update).");
    await expect(readFile(destination, "utf8")).resolves.toContain("tracking-v2");
  });

  it("updates a configured skill across a runtime profile", async () => {
    const workspace = await tempRoot();
    const codexRoot = await tempRoot("agentwheel-skill-profile-codex-");
    const claudeRoot = await tempRoot("agentwheel-skill-profile-claude-");
    const source = await skillPackageFixture("profile-skill", "profile-v1");
    await runCli([
      "add",
      source,
      "--name",
      "profile-pack",
      "--adapter",
      "codex",
      "--installation-type",
      "local",
      "--target-root",
      workspace,
      "--skill",
      "profile-skill",
    ]);
    const configPath = join(workspace, ".agentwheel", "config.json");
    const config = JSON.parse(await readFile(configPath, "utf8"));
    config.agents = {
      codex: { adapter: "codex", transport: "local", root: codexRoot, installationType: "local" },
      claude: { adapter: "claude", transport: "local", root: claudeRoot, installationType: "local" },
    };
    config.profiles = {
      delivery: { runtimes: [{ agent: "codex" }, { agent: "claude" }] },
    };
    await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
    await appendMissingConfiguredPackage(workspace, "unrelated-broken");

    const result = await runCli([
      "skill", "update", "profile-skill", "--profile", "delivery", "--target-root", workspace,
    ]);

    expect(result.stdout.match(/Skill profile-skill: profile-pack \(install\)\./g)).toHaveLength(2);
    await expect(readFile(join(codexRoot, ".agents", "skills", "profile-skill", "SKILL.md"), "utf8")).resolves.toContain("profile-v1");
    await expect(readFile(join(claudeRoot, ".claude", "skills", "profile-skill", "SKILL.md"), "utf8")).resolves.toContain("profile-v1");
  });

  it("chooses the adapter-specific owner for each target in a multi-adapter profile", async () => {
    const workspace = await tempRoot();
    const codexRoot = await tempRoot("agentwheel-skill-owner-codex-");
    const claudeRoot = await tempRoot("agentwheel-skill-owner-claude-");
    const codexSource = await skillPackageFixture("shared-profile-skill", "codex-owner");
    const claudeSource = await skillPackageFixture("shared-profile-skill", "claude-owner");
    await runCli([
      "add", codexSource, "--name", "codex-pack", "--adapter", "codex", "--target-root", workspace,
      "--skill", "shared-profile-skill",
    ]);
    await runCli([
      "add", claudeSource, "--name", "claude-pack", "--adapter", "claude", "--target-root", workspace,
      "--skill", "shared-profile-skill",
    ]);
    const configPath = join(workspace, ".agentwheel", "config.json");
    const config = JSON.parse(await readFile(configPath, "utf8"));
    config.agents = {
      codex: { adapter: "codex", transport: "local", root: codexRoot, installationType: "local" },
      claude: { adapter: "claude", transport: "local", root: claudeRoot, installationType: "local" },
    };
    config.profiles = { delivery: { runtimes: [{ agent: "codex" }, { agent: "claude" }] } };
    await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");

    const result = await runCli([
      "skill", "update", "shared-profile-skill", "--profile", "delivery", "--target-root", workspace,
    ]);

    expect(result.stdout).toContain("Skill shared-profile-skill: codex-pack (install).");
    expect(result.stdout).toContain("Skill shared-profile-skill: claude-pack (install).");
    await expect(readFile(join(codexRoot, ".agents", "skills", "shared-profile-skill", "SKILL.md"), "utf8"))
      .resolves.toContain("codex-owner");
    await expect(readFile(join(claudeRoot, ".claude", "skills", "shared-profile-skill", "SKILL.md"), "utf8"))
      .resolves.toContain("claude-owner");
  });

  it("delegates skill updates through composite profile preflight", async () => {
    const workspace = await tempRoot();
    const member = await tempRoot("agentwheel-composite-skill-member-");
    const source = await skillPackageFixture("composite-skill", "composite-v1");
    await runCli([
      "add", source, "--name", "composite-pack", "--adapter", "codex", "--target-root", member,
      "--skill", "composite-skill",
    ]);
    const memberConfigPath = join(member, ".agentwheel", "config.json");
    const memberConfig = JSON.parse(await readFile(memberConfigPath, "utf8"));
    memberConfig.agents = {
      codex: { adapter: "codex", transport: "local", root: member, installationType: "local" },
    };
    memberConfig.profiles = { delivery: { runtimes: [{ agent: "codex" }] } };
    await writeFile(memberConfigPath, `${JSON.stringify(memberConfig, null, 2)}\n`, "utf8");
    await runCli(["install", "--profile", "delivery", "--target-root", member]);

    await mkdir(join(workspace, ".agentwheel"), { recursive: true });
    await writeFile(join(workspace, ".agentwheel", "config.json"), `${JSON.stringify({
      schemaVersion: 1,
      packages: [],
      registry: {},
      trust: {},
      agents: {},
      profiles: {
        cluster: { members: [{ id: "leaf", workspace: member, profile: "delivery", transport: "local" }] },
      },
    }, null, 2)}\n`, "utf8");

    const result = await runCli([
      "skill", "update", "composite-skill", "--profile", "cluster", "--target-root", workspace, "--dry-run",
    ]);

    expect(result.stdout).toContain("Plan member leaf:");
    expect(result.stdout).toContain("Skill composite-skill: composite-pack (install).");
  }, 60_000);

  it("refuses a composite mutation before any member runs when one member is governed", async () => {
    const workspace = await tempRoot("agentwheel-composite-governance-parent-");
    const member = await tempRoot("agentwheel-composite-governance-member-");
    const runtime = await tempRoot("agentwheel-composite-governance-runtime-");
    const source = await packageFixture("composite-governance-source");
    await mkdir(join(member, ".agentwheel"), { recursive: true });
    await writeFile(join(member, ".agentwheel", "config.json"), `${JSON.stringify({
      schemaVersion: 4,
      mutationPolicy: {
        reason: "required",
        journal: "required",
        revisioning: {
          mode: "commit-after-verify",
          allowNoCommitOverride: false,
          reasonInCommit: "full",
          provider: { kind: "git", id: "git", protocolVersion: 1 },
        },
      },
      packages: [],
      profiles: {
        delivery: { runtimes: [{ adapter: "codex", targetRoot: runtime, installationType: "local" }] },
      },
      agents: {},
      registry: {},
      trust: {},
      fleets: {},
    }, null, 2)}\n`, "utf8");
    await mkdir(join(workspace, ".agentwheel"), { recursive: true });
    await writeFile(join(workspace, ".agentwheel", "config.json"), `${JSON.stringify({
      schemaVersion: 1,
      packages: [],
      profiles: {
        cluster: { members: [{ id: "governed", workspace: member, profile: "delivery", transport: "local" }] },
      },
      agents: {},
      registry: {},
      trust: {},
    }, null, 2)}\n`, "utf8");

    await expect(runCli([
      "install", source, "--profile", "cluster", "--target-root", workspace,
    ])).rejects.toMatchObject({
      stderr: expect.stringMatching(/refused before member execution.*commit-after-verify.*distributed child receipts/is),
    });
    await expect(stat(join(runtime, "AGENTS.md"))).rejects.toThrow();
    await expect(stat(join(runtime, ".agentwheel"))).rejects.toThrow();
  });

  it("requires an explicit package when a skill has multiple configured owners", async () => {
    const workspace = await tempRoot();
    const first = await skillPackageFixture("shared-skill", "first");
    const second = await skillPackageFixture("shared-skill", "second");
    await runCli([
      "add", first, "--name", "first-pack", "--adapter", "codex", "--target-root", workspace, "--skill", "shared-skill",
    ]);
    await runCli([
      "add", second, "--name", "second-pack", "--adapter", "codex", "--target-root", workspace, "--skill", "shared-skill",
    ]);

    await expect(runCli([
      "skill", "update", "shared-skill", "--adapter", "codex", "--target-root", workspace, "--dry-run",
    ])).rejects.toMatchObject({
      stderr: expect.stringContaining(
        "Skill 'shared-skill' has multiple configured owners: first-pack, second-pack. Pass --package <name>.",
      ),
    });
  });

  it("requires package scope for update --only-source and rejects dependency combinations", async () => {
    const workspace = await tempRoot();

    await expect(runCli([
      "update", "--only-source", "--adapter", "codex", "--target-root", workspace,
    ])).rejects.toMatchObject({
      stderr: expect.stringContaining("--only-source requires a configured package argument."),
    });
    await expect(runCli([
      "update", "--only-source", "--dependency", "example", "--adapter", "codex", "--target-root", workspace,
    ])).rejects.toMatchObject({
      stderr: expect.stringContaining("--only-source cannot be combined with --dependency."),
    });
  });

  it("scopes update <name> without blocking on unrelated drift", async () => {
    const workspace = await tempRoot();
    const alpha = await gitSkillPackageFixture("scoped-update-alpha", "alpha-skill");
    const beta = await gitSkillPackageFixture("scoped-update-beta", "beta-skill");
    const betaDest = join(workspace, ".agents", "skills", "beta-skill", "SKILL.md");

    await runCli(["add", `git:${alpha}#main`, "--name", "alpha", "--adapter", "codex", "--installation-type", "local", "--target-root", workspace, "--mode", "tracking"]);
    await runCli(["add", `git:${beta}#main`, "--name", "beta", "--adapter", "codex", "--installation-type", "local", "--target-root", workspace, "--mode", "tracking"]);
    await runCli(["install", "--adapter", "codex", "--installation-type", "local", "--target-root", workspace, "--yes"]);
    const betaHashBefore = await lockedPackageSourceHash(workspace, "scoped-update-beta");
    await updateGitSkill(alpha, "alpha-skill", "alpha-v2");
    await updateGitSkill(beta, "beta-skill", "beta-v2");
    await writeFile(betaDest, "local beta drift\n", "utf8");

    const preview = await runCli(["update", "alpha", "--adapter", "codex", "--installation-type", "local", "--target-root", workspace, "--dry-run"]);
    expect(preview.stdout).toContain("UPDATE   MANAGED  skills/alpha-skill");
    expect(preview.stdout).toContain("KEEP     MANAGED  skills/beta-skill");
    expect(preview.stdout).not.toContain("DRIFT");

    await runCli(["update", "alpha", "--adapter", "codex", "--installation-type", "local", "--target-root", workspace]);
    await expect(readFile(join(workspace, ".agents", "skills", "alpha-skill", "SKILL.md"), "utf8")).resolves.toContain("alpha-v2");
    await expect(readFile(betaDest, "utf8")).resolves.toBe("local beta drift\n");
    await expect(lockedPackageSourceHash(workspace, "scoped-update-beta")).resolves.toBe(betaHashBefore);
  });

  it("scoped install converges out-of-scope ownership without touching shared content", async () => {
    const workspace = await tempRoot();
    const shared = await skillPackageFixture("scope-shared", "shared-v1");
    const rootA = await skillPackageFixture("scope-owner-a", "owner-a", {
      requires: { shared: { source: shared, select: ["skills/scope-shared"] } },
    });
    const rootB = await skillPackageFixture("scope-owner-b", "owner-b", {
      requires: { shared: { source: shared, select: ["skills/scope-shared"] } },
    });
    const sharedDest = join(workspace, ".agents", "skills", "scope-shared", "SKILL.md");

    await runCli(["add", rootA, "--adapter", "codex", "--installation-type", "local", "--target-root", workspace]);
    await runCli(["add", rootB, "--adapter", "codex", "--installation-type", "local", "--target-root", workspace]);
    await runCli(["install", "--adapter", "codex", "--installation-type", "local", "--target-root", workspace, "--yes"]);
    const before = manifestEntry(await readCodexManifest(workspace), ".agents/skills/scope-shared");
    expect(before.owners.filter((owner: string) => owner.includes("scope-owner-"))).toHaveLength(2);

    await writeSkillManifest(rootA, "scope-owner-a");
    await runCli(["install", "scope-owner-a", "--adapter", "codex", "--installation-type", "local", "--target-root", workspace, "--yes"]);

    await expect(readFile(sharedDest, "utf8")).resolves.toContain("shared-v1");
    const after = manifestEntry(await readCodexManifest(workspace), ".agents/skills/scope-shared");
    expect(after.owners.some((owner: string) => owner.includes("scope-owner-a"))).toBe(false);
    expect(after.owners.some((owner: string) => owner.includes("scope-owner-b"))).toBe(true);

    await runCli(["uninstall", "scope-owner-a", "--adapter", "codex", "--installation-type", "local", "--target-root", workspace]);
    await expect(readFile(sharedDest, "utf8")).resolves.toContain("shared-v1");
    await runCli(["uninstall", "scope-owner-b", "--adapter", "codex", "--installation-type", "local", "--target-root", workspace]);
    await expect(readFile(sharedDest, "utf8")).rejects.toThrow();
  });

  it("installs and uninstalls local meta-packages through selected dependencies", async () => {
    const workspace = await tempRoot();
    const dep = await skillPackageFixture("dep", "dep");
    const meta = await metaPackageFixture("meta-pack", {
      dep: { source: dep, select: ["skills/dep"] },
    });
    const depDest = join(workspace, ".agents", "skills", "dep", "SKILL.md");
    const before = await runtimeFiles(workspace);

    await runCli(["install", meta, "--adapter", "codex", "--installation-type", "local", "--target-root", workspace, "--yes"]);
    await expect(readFile(depDest, "utf8")).resolves.toContain("# dep");
    const manifest = await readCodexManifest(workspace);
    expect(manifest.entries.map((entry) => entry.path)).toEqual([".agents/skills/dep"]);

    await runCli(["uninstall", "meta-pack", "--adapter", "codex", "--installation-type", "local", "--target-root", workspace]);
    await expect(readFile(depDest, "utf8")).rejects.toThrow();
    expect(await runtimeFiles(workspace)).toEqual(before);
  });

  it("scoped install preserves out-of-scope merge update hashes until full install", async () => {
    const workspace = await tempRoot();
    const alpha = await packageFixture("scope-update-a");
    const beta = await mcpPackageFixture("scope-update-b", "scope-update-v1");
    const configPath = join(workspace, ".codex", "config.toml");

    await runCli(["add", alpha, "--adapter", "codex", "--installation-type", "local", "--target-root", workspace]);
    await runCli(["add", beta, "--adapter", "codex", "--installation-type", "local", "--target-root", workspace]);
    await runCli(["install", "--adapter", "codex", "--installation-type", "local", "--target-root", workspace]);
    const before = manifestEntry(await readCodexManifest(workspace), ".codex/config.toml");
    expect(await readFile(configPath, "utf8")).toContain('command = "scope-update-v1"');

    await writeMcpPackage(beta, "scope-update-b", "scope-update-v2");
    await runCli(["install", "scope-update-a", "--adapter", "codex", "--installation-type", "local", "--target-root", workspace]);

    expect(await readFile(configPath, "utf8")).toContain('command = "scope-update-v1"');
    expect(await readFile(configPath, "utf8")).not.toContain("scope-update-v2");
    const scoped = manifestEntry(await readCodexManifest(workspace), ".codex/config.toml");
    expect(scoped.hash).toBe(before.hash);
    expect(scoped.sourceHash).toBe(before.sourceHash);

    await runCli(["install", "--adapter", "codex", "--installation-type", "local", "--target-root", workspace]);
    expect(await readFile(configPath, "utf8")).toContain('command = "scope-update-v2"');
    const full = manifestEntry(await readCodexManifest(workspace), ".codex/config.toml");
    expect(full.sourceHash).not.toBe(before.sourceHash);
  });

  it("scoped install does not let out-of-scope drift block or disappear", async () => {
    const workspace = await tempRoot();
    const alpha = await skillPackageFixture("scope-drift-a", "alpha");
    const beta = await skillPackageFixture("scope-drift-b", "beta");
    const betaDest = join(workspace, ".agents", "skills", "scope-drift-b", "SKILL.md");

    await runCli(["add", alpha, "--adapter", "codex", "--installation-type", "local", "--target-root", workspace]);
    await runCli(["add", beta, "--adapter", "codex", "--installation-type", "local", "--target-root", workspace]);
    await runCli(["install", "--adapter", "codex", "--installation-type", "local", "--target-root", workspace]);
    await writeFile(betaDest, "# local drift\n", "utf8");

    const scoped = await runCli(["install", "scope-drift-a", "--adapter", "codex", "--installation-type", "local", "--target-root", workspace]);
    expect(scoped.stdout).toContain("Applied codex");
    await expect(runCli(["plan", "--adapter", "codex", "--installation-type", "local", "--target-root", workspace])).rejects.toMatchObject({
      stdout: expect.stringContaining("DRIFT"),
    });
  });

  it("scoped install preserves out-of-scope removals until full install", async () => {
    const workspace = await tempRoot();
    const alpha = await skillPackageFixture("scope-remove-a", "alpha");
    const beta = await skillPackageFixture("scope-remove-b", "beta");
    const betaDest = join(workspace, ".agents", "skills", "scope-remove-b", "SKILL.md");

    await runCli(["add", alpha, "--adapter", "codex", "--installation-type", "local", "--target-root", workspace]);
    await runCli(["add", beta, "--adapter", "codex", "--installation-type", "local", "--target-root", workspace]);
    await runCli(["install", "--adapter", "codex", "--installation-type", "local", "--target-root", workspace]);
    await removeConfiguredPackage(workspace, "scope-remove-b");

    await runCli(["install", "scope-remove-a", "--adapter", "codex", "--installation-type", "local", "--target-root", workspace]);
    await expect(readFile(betaDest, "utf8")).resolves.toContain("beta");
    expect(manifestEntry(await readCodexManifest(workspace), ".agents/skills/scope-remove-b")).toBeTruthy();

    await runCli(["install", "--adapter", "codex", "--installation-type", "local", "--target-root", workspace]);
    await expect(readFile(betaDest, "utf8")).rejects.toThrow();
    expect((await readCodexManifest(workspace)).entries.some((entry: { path: string }) => entry.path === ".agents/skills/scope-remove-b")).toBe(false);
  });

  it("keeps status read-only even when configured packages have untrusted dependencies", async () => {
    const workspace = await tempRoot();
    const dep = await skillPackageFixture("status-dep", "dep");
    const source = await packageFixture("status-root", {
      requires: { dep: { source: dep, select: ["skills/status-dep"] } },
    });
    await runCli(["add", source, "--adapter", "codex", "--installation-type", "local", "--target-root", workspace]);

    const status = await runCli(["status", "--adapter", "codex", "--installation-type", "local", "--target-root", workspace]);

    expect(status.stdout).toContain("Status for codex/local");
    expect(status.stdout).toContain("status-root");
    expect(status.stdout).toContain("Install manifest: missing");
    expect(status.stdout).toContain("Pending install work:");
  });

  it("pins a configured fleet alias through policy, exact-path commit and durable receipt without normalizing fields", async () => {
    const workspace = await tempRoot();
    const stateRoot = join(await tempRoot(), "mutations");
    const configPath = join(workspace, ".agentwheel", "config.json");
    const commit = "a".repeat(40);
    const config = {
      schemaVersion: 4,
      fleetId: "pin-test",
      mutationPolicy: {
        reason: "required", journal: "required",
        revisioning: {
          mode: "commit-after-verify", allowNoCommitOverride: false, reasonInCommit: "full",
          provider: { kind: "git", id: "git", protocolVersion: 1 },
        },
      },
      packages: [{
        name: "configured", source: "git:https://example.invalid/pack.git#main//pack", driver: "local",
        adapter: "claude", runtimes: ["codex", "claude"], installationType: "user", mode: "pinned",
        requestedRef: "1".repeat(40), select: ["skills/retained"], skills: ["legacy"],
        adapterConfig: "adapter.json", adapterModule: "adapter.mjs", adapterCodeHash: "a".repeat(64),
        version: "^1.0.0", withSuggestions: true, suggestions: ["companion"],
        aliases: { "skills/retained": "renamed" }, overrides: ["other::skills/retained"],
        extension: { untouched: true },
      }, { name: "implicit", source: "missing-source", requestedRef: "2".repeat(40) },
      { name: "different", source: "another-missing-source", requestedRef: "3".repeat(40) }],
    };
    await mkdir(dirname(configPath), { recursive: true });
    await writeFile(configPath, `${JSON.stringify(config)}\n`);
    await git(workspace, ["init", "-b", "main"]);
    await git(workspace, ["config", "user.name", "Test"]);
    await git(workspace, ["config", "user.email", "test@example.test"]);
    await git(workspace, ["add", ".agentwheel/config.json"]);
    await git(workspace, ["commit", "-m", "Initialize pin fixture"]);
    await runCli(["fleet", "register", "pin-test", "--root", workspace, "--required-package", "configured"]);
    const env = { AGENTWHEEL_MUTATION_STATE_ROOT: stateRoot };
    const pinsPath = join(await tempRoot(), "pins.json");
    await writeFile(pinsPath, JSON.stringify([
      { alias: "configured", commit },
      { alias: "implicit", commit, select: ["skills/implicit"] },
      { alias: "different", commit: "b".repeat(40), select: ["skills/different", "rules/different.md"] },
    ]));
    const args = ["pin", "--pins-file", pinsPath, "--fleet", "pin-test"];
    const before = await readFile(configPath, "utf8");
    await expect(runCli(args, { env })).rejects.toThrow(/mutation reason required/i);
    await expect(runCli(["--reason", "Forbidden override", "--no-commit", ...args], { env })).rejects.toThrow(/does not allow/i);
    expect(await readFile(configPath, "utf8")).toBe(before);
    const applied = await runCli(["--reason", "Pin reviewed source", "--operation-id", "cli-pin-fixture", ...args], { env });
    expect(applied.stderr).toContain("Agentwheel mutation cli-pin-fixture: succeeded");
    config.packages[0].requestedRef = commit;
    config.packages[1].requestedRef = commit;
    config.packages[1].select = ["skills/implicit"];
    config.packages[2].requestedRef = "b".repeat(40);
    config.packages[2].select = ["skills/different", "rules/different.md"];
    expect(JSON.parse(await readFile(configPath, "utf8"))).toEqual(config);
    const receipt = JSON.parse(await readFile(join(stateRoot, "receipts", "cli-pin-fixture.json"), "utf8"));
    expect(receipt).toMatchObject({ status: "succeeded", commandName: "agentwheel pin", paths: [{ path: ".agentwheel/config.json" }] });
    expect((await execFileAsync("git", ["show", "--format=", "--name-only", "HEAD"], { cwd: workspace })).stdout.trim()).toBe(".agentwheel/config.json");
    expect((await execFileAsync("git", ["status", "--short"], { cwd: workspace })).stdout).toBe("");
    expect(await readdir(join(workspace, ".agentwheel"))).toEqual(["config.json"]);
    await expect(stat(join(cliHome, ".claude"))).rejects.toThrow();
    await expect(stat(join(cliHome, ".agents"))).rejects.toThrow();
  });

  it("previews and replaces exact package declarations through the governed config-only path", async () => {
    const workspace = await tempRoot();
    const stateRoot = join(await tempRoot(), "mutations");
    const configPath = join(workspace, ".agentwheel", "config.json");
    const config = {
      schemaVersion: 4, fleetId: "package-test", bootstrapSkills: false,
      mutationPolicy: {
        reason: "required", journal: "required",
        revisioning: {
          mode: "commit-after-verify", allowNoCommitOverride: false, reasonInCommit: "full",
          provider: { kind: "git", id: "git", protocolVersion: 1 },
        },
      },
      packages: [{ name: "old", source: "missing-old" }],
    };
    await mkdir(dirname(configPath), { recursive: true });
    await writeFile(configPath, JSON.stringify(config));
    await git(workspace, ["init", "-b", "main"]);
    await git(workspace, ["config", "user.name", "Test"]);
    await git(workspace, ["config", "user.email", "test@example.test"]);
    await git(workspace, ["add", ".agentwheel/config.json"]);
    await git(workspace, ["commit", "-m", "Initialize declaration fixture"]);
    await runCli(["fleet", "register", "package-test", "--root", workspace, "--required-package", "old"]);
    const declarations = [
      { name: "old", source: "git:https://example.invalid/pack.git#main", driver: "local",
        adapter: "claude", runtimes: ["codex", "claude"], mode: "pinned", requestedRef: "a".repeat(40),
        select: ["skills/reviewed"], aliases: { "skills/reviewed": "renamed" },
        overrides: ["other:skills/reviewed"], extension: { retained: true } },
      { name: "a-second", source: "missing-source", selection: { export: "reviewed" } },
    ];
    const input = join(await tempRoot(), "packages.json");
    await writeFile(input, JSON.stringify(declarations));
    const args = ["pin", "--packages-file", input, "--fleet", "package-test"];
    const env = { AGENTWHEEL_MUTATION_STATE_ROOT: stateRoot };
    const before = await readFile(configPath, "utf8");
    const head = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: workspace })).stdout.trim();
    const preview = await runCli([...args, "--dry-run"], { env });
    expect(JSON.parse(preview.stdout)).toEqual({ ...config, packages: declarations });
    expect(await readFile(configPath, "utf8")).toBe(before);
    expect((await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: workspace })).stdout.trim()).toBe(head);
    await expect(stat(stateRoot)).rejects.toThrow();
    await expect(runCli(args, { env })).rejects.toThrow(/mutation reason required/i);
    await expect(runCli(["--reason", "Forbidden override", "--no-commit", ...args], { env })).rejects.toThrow(/does not allow/i);
    expect(await readFile(configPath, "utf8")).toBe(before);
    await runCli(["--reason", "Apply reviewed declarations", "--operation-id", "package-fixture", ...args], { env });
    expect(JSON.parse(await readFile(configPath, "utf8"))).toEqual({ ...config, packages: declarations });
    const receipt = JSON.parse(await readFile(join(stateRoot, "receipts", "package-fixture.json"), "utf8"));
    expect(receipt).toMatchObject({ status: "succeeded", commandName: "agentwheel pin", paths: [{ path: ".agentwheel/config.json" }] });
    expect((await execFileAsync("git", ["show", "--format=", "--name-only", "HEAD"], { cwd: workspace })).stdout.trim()).toBe(".agentwheel/config.json");
    expect(await readdir(join(workspace, ".agentwheel"))).toEqual(["config.json"]);
    await expect(stat(join(cliHome, ".claude"))).rejects.toThrow();
    await expect(stat(join(cliHome, ".agents"))).rejects.toThrow();
  }, 30_000);

  it("rejects invalid or mixed package declaration inputs before writes and allows explicit empty declarations", async () => {
    const workspace = await tempRoot();
    const configPath = join(workspace, ".agentwheel", "config.json");
    const config = { schemaVersion: 2, bootstrapSkills: false, packages: [{ name: "old", source: "missing-old" }] };
    await mkdir(dirname(configPath), { recursive: true });
    await writeFile(configPath, JSON.stringify(config));
    const before = await readFile(configPath, "utf8");
    const input = join(await tempRoot(), "packages.json");
    const valid = { name: "declared", source: "missing-source" };
    for (const invalid of [{ packages: [valid] }, [valid, valid], [{ ...valid, runtimes: ["claude", "claude"] }],
      [{ ...valid, mode: "unknown" }], [{ ...valid, selection: { export: "x" }, select: ["skills/x"] }]]) {
      await writeFile(input, JSON.stringify(invalid));
      await expect(runCli(["pin", "--packages-file", input, "--target-root", workspace, "--dry-run"])).rejects.toThrow();
      expect(await readFile(configPath, "utf8")).toBe(before);
    }
    await writeFile(input, JSON.stringify([valid]));
    for (const mixed of [["declared", "a".repeat(40)], ["--pins-file", input], ["--select", "skills/x"]]) {
      await expect(runCli(["pin", "--packages-file", input, ...mixed, "--target-root", workspace, "--dry-run"])).rejects.toThrow(/exclusively/i);
      expect(await readFile(configPath, "utf8")).toBe(before);
    }
    await writeFile(input, "[]");
    const preview = await runCli(["pin", "--packages-file", input, "--target-root", workspace, "--dry-run"]);
    expect(JSON.parse(preview.stdout)).toEqual({ ...config, packages: [] });
    expect(await readFile(configPath, "utf8")).toBe(before);
    await runCli(["pin", "--packages-file", input, "--target-root", workspace]);
    expect(JSON.parse(await readFile(configPath, "utf8"))).toEqual({ ...config, packages: [] });
  }, 30_000);

  it.each([{ skills: ["legacy"] }, { selection: { export: "reviewed", exclude: ["skills/old"] } }])(
    "preserves omitted pin selection and replaces the complete explicit selection (%j)", async (selection) => {
      const workspace = await tempRoot();
      const configPath = join(workspace, ".agentwheel", "config.json");
      const entry = { name: "configured", source: "unavailable", driver: "local", mode: "pinned", ...selection };
      await mkdir(dirname(configPath), { recursive: true });
      await writeFile(configPath, JSON.stringify({ schemaVersion: 3, packages: [entry] }));
      const commit = "a".repeat(40);
      const args = ["pin", "configured", commit, "--target-root", workspace];
      await runCli(args);
      expect(JSON.parse(await readFile(configPath, "utf8"))).toEqual({ schemaVersion: 3, packages: [{ ...entry, requestedRef: commit }] });
      await runCli([...args, "--select", "skills/new,rules/new.md", "--select", "skills/second"]);
      expect(JSON.parse(await readFile(configPath, "utf8"))).toEqual({ schemaVersion: 3, packages: [{
        name: "configured", source: "unavailable", driver: "local", mode: "pinned", requestedRef: commit,
        select: ["skills/new", "rules/new.md", "skills/second"],
      }] });
    },
  );

  it("refuses invalid pin scope, aliases, revisions and selections before config writes", async () => {
    const workspace = await tempRoot();
    const configPath = join(workspace, ".agentwheel", "config.json");
    await mkdir(dirname(configPath), { recursive: true });
    const packages = [
      { name: "configured", source: "unavailable", mode: "pinned" },
      { name: "tracking", source: "unavailable", mode: "tracking" },
      { name: "duplicate", source: "one" }, { name: "duplicate", source: "two" },
    ];
    const before = JSON.stringify({ schemaVersion: 3, packages });
    await writeFile(configPath, before);
    const commit = "a".repeat(40);
    for (const [args, error] of [
      [["missing", commit], /alias not found/i],
      [["duplicate", commit], /ambiguous.*alias/i],
      [["tracking", commit], /requires pinned mode/i],
      [["configured", "main"], /40-hex/],
      [["configured", "a".repeat(39)], /40-hex/],
      [["configured", "g".repeat(40)], /40-hex/],
      [["configured", commit, "--select", ""], /too small/i],
      [["configured", commit, "--select", "invalid"], /invalid artifact selector/i],
      [[], /choose pin/i],
      [["configured", commit, "--user", "--fleet", "unknown"], /exactly one workspace selector/i],
    ] as const) {
      await expect(runCli(["pin", ...args, "--target-root", workspace])).rejects.toThrow(error);
      expect(await readFile(configPath, "utf8")).toBe(before);
    }
    const pinsPath = join(await tempRoot(), "pins.json");
    const valid = { alias: "configured", commit };
    for (const pins of [
      [], [valid, valid], [valid, { alias: "missing", commit }],
      [valid, { alias: "tracking", commit }], [valid, { alias: "configured", commit: "main" }],
      [valid, { alias: "tracking", commit, source: "injected" }],
      [valid, { alias: "tracking", commit, runtimes: ["claude"] }],
      [valid, { alias: "tracking", commit, select: [] }],
      [valid, { alias: "tracking", commit, select: ["invalid"] }],
    ]) {
      await writeFile(pinsPath, JSON.stringify(pins));
      await expect(runCli(["pin", "--pins-file", pinsPath, "--target-root", workspace])).rejects.toThrow();
      expect(await readFile(configPath, "utf8")).toBe(before);
    }
    await writeFile(pinsPath, JSON.stringify([valid]));
    for (const args of [["configured", commit], ["--select", "skills/new"]]) {
      await expect(runCli(["pin", ...args, "--pins-file", pinsPath, "--target-root", workspace])).rejects.toThrow(/exclusively/i);
      expect(await readFile(configPath, "utf8")).toBe(before);
    }
  }, 30_000);

  it("validates repeatable runtime restrictions while leaving omitted restrictions unset", async () => {
    const workspace = await tempRoot();
    const source = await skillPackageFixture("runtime-option-skill", "runtime-option");
    const add = ["add", source, "--name", "runtime-option", "--adapter", "codex", "--target-root", workspace];
    await runCli([...add, "--runtimes", "codex,claude", "--runtimes", "openclaw"]);
    const configPath = join(workspace, ".agentwheel", "config.json");
    const saved = await readFile(configPath, "utf8");
    expect(JSON.parse(saved).packages[0].runtimes).toEqual(["claude", "codex", "openclaw"]);
    await expect(runCli([...add, "--runtimes", "unknown-adapter"])).rejects.toThrow("Unknown package runtime adapter");
    expect(await readFile(configPath, "utf8")).toBe(saved);
    await runCli(add);
    expect(JSON.parse(await readFile(configPath, "utf8")).packages[0]).not.toHaveProperty("runtimes");
  });

  it("keeps restricted package roots out of agent status, update, and install plans", async () => {
    const workspace = await tempRoot();
    const claudeRoot = await tempRoot("agentwheel-restricted-claude-");
    const codexRoot = await tempRoot("agentwheel-restricted-codex-");
    const source = await skillPackageFixture("restricted-skill", "restricted");
    const config = {
      schemaVersion: 3,
      packages: [],
      agents: {
        claude: { adapter: "claude", root: claudeRoot, installationType: "local" },
        codex: { adapter: "codex", root: codexRoot, installationType: "local" },
      },
      profiles: { all: { runtimes: [{ agent: "claude" }, { agent: "codex" }] } },
    };
    await mkdir(join(workspace, ".agentwheel"), { recursive: true });
    await writeFile(join(workspace, ".agentwheel", "config.json"), `${JSON.stringify(config)}\n`);

    await runCli([
      "add", source, "--name", "restricted", "--adapter", "claude", "--mode", "tracking",
      "--runtimes", "claude", "--select", "skills/restricted-skill", "--target-root", workspace,
    ]);
    // Replacing the alias must retain the explicitly supplied restriction and selection.
    const replacement = await skillPackageFixture("restricted-skill", "updated");
    await runCli([
      "add", replacement, "--name", "restricted", "--adapter", "claude", "--mode", "pinned",
      "--runtimes", "claude", "--select", "skills/restricted-skill", "--target-root", workspace,
    ]);
    const saved = JSON.parse(await readFile(join(workspace, ".agentwheel", "config.json"), "utf8"));
    expect(saved.packages).toHaveLength(1);
    expect(saved.packages[0]).toMatchObject({
      source: replacement, mode: "pinned", runtimes: ["claude"], select: ["skills/restricted-skill"],
    });

    const profile = await runCli(["install", "--profile", "all", "--target-root", workspace, "--dry-run"]);
    expect(profile.stdout).toContain("(no packages)");
    const status = await runCli(["status", "--agent", "codex"], { cwd: workspace });
    expect(status.stdout).toContain("Pending install work: none");
    const update = await runCli(["update", "--agent", "codex", "--dry-run"], { cwd: workspace });
    expect(update.stdout).not.toContain("CREATE");
    const install = await runCli(["install", "--agent", "codex", "--dry-run"], { cwd: workspace });
    expect(install.stdout).not.toContain("CREATE");
  });

  it("matches a configured package adapter in plain cwd mode", async () => {
    const workspace = await tempRoot();
    const source = await skillPackageFixture("cwd-claude-skill", "cwd-claude");
    const config = {
      schemaVersion: 3,
      packages: [{ name: "cwd-claude", source, driver: "local", adapter: "claude", mode: "pinned", runtimes: ["claude"] }],
    };
    await mkdir(join(workspace, ".agentwheel"), { recursive: true });
    await writeFile(join(workspace, ".agentwheel", "config.json"), `${JSON.stringify(config)}\n`);

    const preview = await runCli(["install", "--dry-run"], { cwd: workspace });
    expect(preview.stdout).toContain("claude/local");
    expect(preview.stdout).toContain("CREATE");
    expect(preview.stdout).toContain("cwd-claude-skill");
    expect(preview.stdout).not.toContain("REMOVE");
  });

  it("includes unmatched package warnings in JSON profile plans", async () => {
    const workspace = await tempRoot();
    const target = await tempRoot("agentwheel-unmatched-codex-");
    const source = await skillPackageFixture("unmatched-skill", "unmatched");
    const config = {
      schemaVersion: 3,
      packages: [{ name: "unmatched", source, driver: "local", adapter: "claude", mode: "pinned", runtimes: ["claude"] }],
      profiles: { all: { runtimes: [{ adapter: "codex", targetRoot: target, installationType: "local" }] } },
    };
    await mkdir(join(workspace, ".agentwheel"), { recursive: true });
    await writeFile(join(workspace, ".agentwheel", "config.json"), `${JSON.stringify(config)}\n`);

    const plan = JSON.parse((await runCli(["plan", "--profile", "all", "--target-root", workspace, "--format", "json"])).stdout);
    expect(plan.warnings).toContain("Package 'unmatched' matches no runtime in profile 'all'.");
  });

  it("does not report foreign kept artifacts as pending status work", async () => {
    const ownerWorkspace = await tempRoot("agentwheel-status-owner-");
    const observerWorkspace = await tempRoot("agentwheel-status-observer-");
    const target = await tempRoot("agentwheel-status-target-");
    const source = await skillPackageFixture("status-foreign", "foreign");
    const config = {
      schemaVersion: 1,
      packages: [{
        name: "status-foreign",
        source,
        driver: "local",
        adapter: "codex",
        installationType: "local",
        mode: "tracking",
      }],
      registry: {},
      trust: {},
      agents: {
        lab: { adapter: "codex", root: target, transport: "local", installationType: "local" },
      },
      profiles: {
        all: { runtimes: [{ agent: "lab" }] },
      },
    };
    for (const root of [ownerWorkspace, observerWorkspace]) {
      await mkdir(join(root, ".agentwheel"), { recursive: true });
      await writeFile(join(root, ".agentwheel", "config.json"), `${JSON.stringify(config, null, 2)}\n`, "utf8");
    }

    await runCli(["install", "--profile", "all", "--target-root", ownerWorkspace]);
    const dryRun = await runCli(["install", "--profile", "all", "--target-root", observerWorkspace, "--dry-run"]);
    expect(dryRun.stdout).toContain("KEEP");

    const status = await runCli(["status", "--profile", "all", "--target-root", observerWorkspace]);

    expect(status.stdout).toContain("Install manifest: 1 entries");
    expect(status.stdout).toContain("Pending install work: none");
    expect(status.stdout).not.toContain("Pending install work: 1 operations");
  });

  it("reports profile status with profile runtime adapter config and graph lock state", async () => {
    const workspace = await tempRoot();
    const target = await tempRoot("agentwheel-profile-status-target-");
    const source = await markdownRulePackageFixture("profile-status-rule", "profile-status");
    const adapterConfig = join(workspace, "profile-adapter.json");
    await writeFile(adapterConfig, `${JSON.stringify({
      name: "profile-status",
      displayName: "Profile Status",
      targets: {
        rules: {
          local: { enabled: true, dest: ".profile/rules" },
        },
      },
    }, null, 2)}\n`, "utf8");
    await mkdir(join(workspace, ".agentwheel"), { recursive: true });
    await writeFile(join(workspace, ".agentwheel", "config.json"), `${JSON.stringify({
      schemaVersion: 1,
      packages: [{
        name: "profile-status-rule",
        source,
        driver: "local",
        adapter: "openclaw",
        installationType: "local",
        mode: "tracking",
      }],
      registry: {},
      trust: {},
      agents: {
        lab: { adapter: "openclaw", root: target, transport: "local", installationType: "local" },
      },
      profiles: {
        all: {
          runtimes: [{ agent: "lab", adapterConfig }],
        },
      },
    }, null, 2)}\n`, "utf8");

    await runCli(["install", "--profile", "all", "--target-root", workspace]);
    const status = await runCli(["status", "--profile", "all", "--target-root", workspace]);
    const allStatus = await runCli(["status", "--all", "--target-root", workspace]);

    expect(status.stdout).toContain("Status for profile-status/local");
    expect(status.stdout).toContain("Install manifest: 1 entries");
    expect(status.stdout).toContain("Graph lock:");
    expect(status.stdout).toContain("Pending install work: none");
    expect(status.stdout).not.toContain("unavailable");
    expect(allStatus.stdout).toContain("Status for profile-status/local");
    expect(allStatus.stdout).toContain("Pending install work: none");
    expect(allStatus.stdout).not.toContain("unavailable");

    await writeFile(join(source, "rules", "profile-status-rule.md"), "# profile-status-v2\n", "utf8");
    const update = await runCli(["update", "profile-status-rule", "--all", "--target-root", workspace]);
    expect(update.stdout).toContain("UPDATE");
    await expect(readFile(join(target, ".profile", "rules", "profile-status-rule.md"), "utf8")).resolves.toContain("profile-status-v2");
  });

  it("runs configured runtime reload commands after executed profile plugin changes", async () => {
    const workspace = await tempRoot();
    const target = await tempRoot("agentwheel-profile-reload-target-");
    const source = await openClawPluginPackageFixture("profile-reload-plugin");
    const bin = await tempRoot("agentwheel-profile-reload-bin-");
    const log = join(workspace, "reload-log.jsonl");
    await writeFakeExecutable(join(bin, "openclaw"), "openclaw");
    await writeFakeExecutable(join(bin, "agentwheel-test-reload"), "reload");
    await mkdir(join(workspace, ".agentwheel"), { recursive: true });
    await writeFile(join(workspace, ".agentwheel", "config.json"), `${JSON.stringify({
      schemaVersion: 1,
      packages: [{
        name: "profile-reload-plugin",
        source,
        driver: "local",
        adapter: "openclaw",
        installationType: "local",
        mode: "tracking",
        select: ["plugins/profile-reload-plugin"],
      }],
      registry: {},
      trust: {},
      agents: {
        lab: {
          adapter: "openclaw",
          root: target,
          transport: "local",
          installationType: "local",
          reloadCommands: [["agentwheel-test-reload", "lab"]],
        },
      },
      profiles: {
        all: { runtimes: [{ agent: "lab" }] },
      },
    }, null, 2)}\n`, "utf8");

    const { stdout } = await runCli([
      "install",
      "--profile",
      "all",
      "--target-root",
      workspace,
      "--execute-plugins",
      "--reload-runtimes",
    ], {
      env: {
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        AGENTWHEEL_TEST_RELOAD_LOG: log,
      },
    });

    expect(stdout).toContain("Reloaded runtime via agentwheel-test-reload lab.");
    const events = (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    expect(events).toEqual([
      {
        name: "openclaw",
        args: ["plugins", "install", "--help"],
      },
      {
        name: "openclaw",
        args: ["--version"],
      },
      {
        name: "openclaw",
        args: ["plugins", "install", "--force", expect.stringContaining("profile-reload-plugin")],
      },
      {
        name: "reload",
        args: ["lab"],
      },
    ]);
  });

  it("rejects conflicting uninstall --keep-files and --force flags", async () => {
    await expect(runCli(["uninstall", "anything", "--keep-files", "--force", "--target-root", await tempRoot()])).rejects.toMatchObject({
      stderr: expect.stringContaining("--keep-files cannot be combined with --force."),
    });
  });

  it("does not persist a new source when install source preflight is offline", async () => {
    const workspace = await tempRoot();
    const repo = await gitPackageFixture("offline-new");

    await expect(runCli(["install", `git:${repo}#main`, "--adapter", "codex", "--installation-type", "local", "--target-root", workspace, "--offline"])).rejects.toMatchObject({
      stderr: expect.stringContaining("requires cached git checkout"),
    });
    await expect(readFile(join(workspace, ".agentwheel", "config.json"), "utf8")).rejects.toThrow();
  });

  it("scopes --skill selectors to an only-source install source", async () => {
    const workspace = await tempRoot();
    const unrelated = await packageFixture("agent-core-toolkit-private");
    const source = await gitSkillPackageFixture("agent-mesh", "agent-tmux");

    await runCli(["add", unrelated, "--adapter", "codex", "--installation-type", "local", "--target-root", workspace]);

    const { stdout } = await runCli([
      "install",
      `git:${source}#main`,
      "--adapter",
      "codex",
      "--installation-type",
      "local",
      "--target-root",
      workspace,
      "--skill",
      "agent-tmux",
      "--only-source",
      "--no-deps",
    ]);

    expect(stdout).toContain("Applied codex");
    await expect(readFile(join(workspace, ".agents", "skills", "agent-tmux", "SKILL.md"), "utf8")).resolves.toContain("agent-tmux");
    await expect(readFile(join(workspace, "AGENTS.md"), "utf8")).rejects.toThrow();

    const config = JSON.parse(await readFile(join(workspace, ".agentwheel", "config.json"), "utf8"));
    expect(config.packages.map((pkg: { name: string }) => pkg.name)).toEqual(["agent-core-toolkit-private"]);
  });

  it("installs an only-source skill composed from a dependency fragment", async () => {
    const workspace = await tempRoot();
    const packages = await tempRoot("agentwheel-cross-package-cli-");
    const source = join(packages, "root");
    const dependency = join(packages, "core");

    await mkdir(join(source, "skills", "app"), { recursive: true });
    await writeFile(
      join(source, "skills", "app", "SKILL.md"),
      "---\nname: app\ndescription: Fixture composed skill.\n---\n\n# App\n\n<!-- openpack:include core:fragments/risk.md -->\n",
      "utf8",
    );
    await writeFile(join(source, "openpack.json"), `${JSON.stringify({
      schemaVersion: 2,
      name: "cli/composed-root",
      version: "1.0.0",
      requires: { core: { source: "../core" } },
      provides: [{ type: "skills", path: "skills" }],
    }, null, 2)}\n`, "utf8");
    await mkdir(join(dependency, "fragments"), { recursive: true });
    await writeFile(join(dependency, "fragments", "risk.md"), "Dependency risk rubric\n", "utf8");
    await writeFile(join(dependency, "openpack.json"), `${JSON.stringify({
      schemaVersion: 2,
      name: "cli/composed-core",
      version: "1.0.0",
      provides: [{ type: "fragments", path: "fragments" }],
    }, null, 2)}\n`, "utf8");

    await mkdir(join(workspace, ".agentwheel"), { recursive: true });
    await writeFile(join(workspace, ".agentwheel", "config.json"), `${JSON.stringify({
      schemaVersion: 2,
      packages: [{
        name: "composed-root",
        source,
        driver: "local",
        adapter: "codex",
        installationType: "local",
        mode: "pinned",
        select: ["skills/app"],
      }],
      exports: { selections: {} },
      registry: {},
      trust: {},
      profiles: {},
      agents: {},
    }, null, 2)}\n`, "utf8");
    const { stdout } = await runCli([
      "install",
      "composed-root",
      "--adapter",
      "codex",
      "--installation-type",
      "local",
      "--target-root",
      workspace,
      "--only-source",
      "--yes",
    ]);

    expect(stdout).toContain("CREATE   MANAGED  skills/app");
    expect(stdout).toContain("INCLUDE cli/composed-root@");
    expect(stdout).toContain("Applied codex");
    const installed = await readFile(join(workspace, ".agents", "skills", "app", "SKILL.md"), "utf8");
    expect(installed).toContain("Dependency risk rubric");
    expect(installed).toContain("BEGIN openpack:include cli/composed-core@");

    await writeFile(join(dependency, "fragments", "risk.md"), "Updated dependency risk rubric\n", "utf8");
    const updated = await runCli([
      "skill", "update", "app", "--adapter", "codex", "--target-root", workspace,
    ]);
    expect(updated.stdout).toMatch(/UPDATE.*skills\/app/);
    await expect(readFile(join(workspace, ".agents", "skills", "app", "SKILL.md"), "utf8"))
      .resolves.toContain("Updated dependency risk rubric");
    expect((await readTestGraphLock(workspace)).canonical.includeEdges).toHaveLength(1);
  });

  it("installs suggested companions only when requested and persists that choice", async () => {
    const companion = await skillPackageFixture("brainstorming", "Brainstorming");
    const source = await tempRoot("agentwheel-convergent-pack-");
    await mkdir(join(source, "skills", "convergent"), { recursive: true });
    await writeFile(
      join(source, "skills", "convergent", "SKILL.md"),
      "---\nname: convergent\ndescription: Fixture convergent skill.\n---\n\n# Convergent\n",
      "utf8",
    );
    await writeFile(join(source, "openpack.json"), `${JSON.stringify({
      schemaVersion: 2,
      name: "convergent-pack",
      version: "1.0.0",
      suggests: {
        brainstorm: {
          source: companion,
          select: ["skills/brainstorming"],
          reason: "Generate options before converging.",
        },
      },
      provides: [
        {
          type: "skills",
          path: "skills",
          items: {
            convergent: { suggests: ["brainstorm"] },
          },
        },
      ],
    }, null, 2)}\n`, "utf8");

    const defaultWorkspace = await tempRoot();
    await runCli(["install", source, "--adapter", "codex", "--installation-type", "local", "--target-root", defaultWorkspace, "--skill", "convergent"]);
    await expect(readFile(join(defaultWorkspace, ".agents", "skills", "convergent", "SKILL.md"), "utf8")).resolves.toContain("Convergent");
    await expect(readFile(join(defaultWorkspace, ".agents", "skills", "brainstorming", "SKILL.md"), "utf8")).rejects.toThrow();
    const defaultConfig = JSON.parse(await readFile(join(defaultWorkspace, ".agentwheel", "config.json"), "utf8"));
    expect(defaultConfig.packages[0]?.withSuggestions).toBeUndefined();

    const suggestedWorkspace = await tempRoot();
    await runCli(["install", source, "--adapter", "codex", "--installation-type", "local", "--target-root", suggestedWorkspace, "--skill", "convergent", "--with-suggestions", "--yes"]);
    await expect(readFile(join(suggestedWorkspace, ".agents", "skills", "convergent", "SKILL.md"), "utf8")).resolves.toContain("Convergent");
    await expect(readFile(join(suggestedWorkspace, ".agents", "skills", "brainstorming", "SKILL.md"), "utf8")).resolves.toContain("Brainstorming");
    const suggestedConfig = JSON.parse(await readFile(join(suggestedWorkspace, ".agentwheel", "config.json"), "utf8"));
    expect(suggestedConfig.packages[0]?.withSuggestions).toBe(true);
  });

  it("uninstall --keep-files removes management state but leaves runtime files alone", async () => {
    const workspace = await tempRoot();
    const source = await packageFixture("keep-files");
    await runCli(["install", source, "--adapter", "codex", "--installation-type", "local", "--target-root", workspace]);

    await runCli(["uninstall", "keep-files", "--adapter", "codex", "--installation-type", "local", "--target-root", workspace, "--keep-files"]);
    await expect(readFile(join(workspace, "AGENTS.md"), "utf8")).resolves.toContain("keep-files");
    const config = JSON.parse(await readFile(join(workspace, ".agentwheel", "config.json"), "utf8"));
    expect(config.packages).toEqual([]);

    const followUp = await runCli(["install", "--adapter", "codex", "--installation-type", "local", "--target-root", workspace]);
    expect(followUp.stdout).toContain("No packages configured");
    await expect(readFile(join(workspace, "AGENTS.md"), "utf8")).resolves.toContain("keep-files");
  });

  it("uninstall --agent reuses the named Hermes agent adapterConfig and manifest fingerprint", async () => {
    const workspace = await tempRoot("agentwheel-hermes-uninstall-workspace-");
    const runtime = await tempRoot("agentwheel-hermes-uninstall-runtime-");
    const source = await skillPackageFixture("odido-daily-checkin", "odido-v1");
    const adapterConfig = join(workspace, "hermes-odino.json");
    await writeFile(adapterConfig, `${JSON.stringify({
      name: "hermes",
      targets: {
        skills: {
          "profile-odino": { enabled: true, dest: ".hermes/profiles/odino/skills" },
        },
      },
    }, null, 2)}\n`, "utf8");
    await mkdir(join(workspace, ".agentwheel"), { recursive: true });
    await writeFile(join(workspace, ".agentwheel", "config.json"), `${JSON.stringify({
      schemaVersion: 2,
      packages: [{
        name: "odido-pack",
        source,
        driver: "local",
        adapter: "hermes",
        installationType: "profile-odino",
        mode: "pinned",
        select: ["skills/odido-daily-checkin"],
      }],
      agents: {
        odino: {
          adapter: "hermes",
          root: runtime,
          transport: "local",
          installationType: "profile-odino",
          adapterConfig,
        },
      },
      profiles: { odino: { runtimes: [{ agent: "odino" }] } },
      registry: {},
      trust: {},
      exports: { selections: {} },
    }, null, 2)}\n`, "utf8");

    await runCli(["install", "odido-pack", "--agent", "odino", "--only-source", "--yes"], { cwd: workspace });
    const installed = join(runtime, ".hermes", "profiles", "odino", "skills", "odido-daily-checkin", "SKILL.md");
    await expect(readFile(installed, "utf8")).resolves.toContain("odido-v1");

    const removed = await runCli(["uninstall", "odido-pack", "--agent", "odino"], { cwd: workspace });
    expect(removed.stdout).toContain(`Uninstall odido-pack (hermes at ${runtime})`);
    expect(removed.stdout).toContain("Removed 1 managed file.");
    await expect(stat(installed)).rejects.toThrow();
  }, 30_000);

  it("lists and aborts a pending apply journal for a resolved runtime target", async () => {
    const workspace = await tempRoot();
    const source = await packageFixture("journal-cli");
    await runCli(["install", source, "--adapter", "codex", "--installation-type", "local", "--target-root", workspace]);
    const metadataRoot = join(workspace, ".agentwheel");
    const stateKey = (await readdir(metadataRoot))
      .find((entry) => entry.startsWith("codex.local.") && entry.endsWith(".install-manifest.json"))
      ?.replace(".install-manifest.json", "");
    if (!stateKey) throw new Error("Codex state key not found");
    await writeFile(join(metadataRoot, `${stateKey}.apply-journal.json`), `${JSON.stringify({
      version: 1,
      adapter: "codex",
      installationType: "local",
      stateKey,
      targetRoot: workspace,
      baseRevision: null,
      createdAt: "2026-07-10T00:00:00.000Z",
      updatedAt: "2026-07-10T00:00:01.000Z",
      operations: [],
      completed: [],
      manifest: {
        version: 2,
        adapter: "codex",
        installationType: "local",
        stateKey,
        targetRoot: workspace,
        generatedAt: "2026-07-10T00:00:00.000Z",
        revision: "pending-apply-0000",
        legacy: false,
        entries: [],
      },
    }, null, 2)}\n`, "utf8");

    const listed = await runCli(["journal", "list", "--adapter", "codex", "--installation-type", "local", "--target-root", workspace]);
    expect(listed.stdout).toContain("PENDING codex/local");
    expect(listed.stdout).toContain(`stateKey: ${stateKey}`);

    const aborted = await runCli(["journal", "abort", "--adapter", "codex", "--installation-type", "local", "--target-root", workspace]);
    expect(aborted.stdout).toContain("Archived codex/local pending journal:");
    await expect(stat(join(metadataRoot, `${stateKey}.apply-journal.json`))).rejects.toThrow();
    const archives = await readdir(join(metadataRoot, "archive"));
    expect(archives.some((entry) => entry.startsWith(`${stateKey}.apply-journal.failed-`))).toBe(true);

    const clean = await runCli(["journal", "list", "--adapter", "codex", "--installation-type", "local", "--target-root", workspace]);
    expect(clean.stdout).toContain("No pending apply journals.");
  });
});

async function runCli(args: string[], options: { env?: Record<string, string>; cwd?: string } = {}) {
  try {
    return await execFileAsync("node", [cli, "--no-update-check", ...args], {
      cwd: options.cwd ?? process.cwd(),
      env: { ...process.env, ...options.env, HOME: cliHome },
      maxBuffer: 20 * 1024 * 1024,
    });
  } catch (error) {
    throw error as { stdout: string; stderr: string; code: number };
  }
}

interface TargetStateCommandFixture {
  workspace: string;
  packageName: string;
  skillName: string;
  logicalSelector: string;
  relativeRuntimePath: string;
  runtimePath: string;
  legacyGraphPath: string;
  legacyManifestPath: string;
  configPath: string;
}

async function releasedTargetStateFixture(): Promise<TargetStateCommandFixture> {
  return targetStateCommandFixture({ legacy: true });
}

async function targetStateCommandFixture(options: { legacy: boolean }): Promise<TargetStateCommandFixture> {
  const workspace = await tempRoot("agentwheel-released-target-state-");
  const packageName = "released-target-state-pack";
  const skillName = "released-target-state-skill";
  const source = await namedSkillPackageFixture(packageName, skillName, "released state");
  await runCli([
    "add", source, "--adapter", "codex", "--installation-type", "local", "--target-root", workspace,
  ]);
  await runCli([
    "install", "--adapter", "codex", "--installation-type", "local", "--target-root", workspace,
  ]);

  const graphRoot = join(workspace, ".agentwheel", "locks", "codex", "codex");
  const [currentGraphPath] = (await filesBelow(graphRoot)).filter((path) => path.endsWith(".graph-lock.json"));
  if (!currentGraphPath) throw new Error("fixture install did not create a graph lock");
  const graphLock = JSON.parse(await readFile(currentGraphPath, "utf8"));
  const logicalSelector = graphLock.canonical.artifacts[0]?.logicalSelector;
  if (!logicalSelector) throw new Error("fixture graph lock does not contain one artifact selector");
  const legacyFingerprint = computeTargetFingerprint({
    adapter: "codex",
    installationType: "local",
    targetRoot: workspace,
    transport: "local",
  });
  expect(graphLock.canonical.targetFingerprint).toBe(legacyFingerprint);
  const legacyGraphPath = join(graphRoot, `${legacyFingerprint}.graph-lock.json`);
  if (options.legacy && currentGraphPath !== legacyGraphPath) {
    await writeFile(legacyGraphPath, `${JSON.stringify(graphLock, null, 2)}\n`, "utf8");
    await rm(currentGraphPath);
  }

  const metadataRoot = join(workspace, ".agentwheel");
  const [currentManifestName] = (await readdir(metadataRoot)).filter((name) => name.endsWith(".install-manifest.json"));
  if (!currentManifestName) throw new Error("fixture install did not create an install manifest");
  const currentManifestPath = join(metadataRoot, currentManifestName);
  const legacyStateKey = stateKeyFor("codex", { installationType: "local", targetFingerprint: legacyFingerprint });
  const legacyManifestPath = join(metadataRoot, `${legacyStateKey}.install-manifest.json`);
  const manifest = JSON.parse(await readFile(currentManifestPath, "utf8"));
  const relativeRuntimePath = manifest.entries[0]?.path;
  if (!relativeRuntimePath) throw new Error("fixture install manifest does not contain one artifact path");
  if (options.legacy && currentManifestPath !== legacyManifestPath) {
    await writeFile(legacyManifestPath, `${JSON.stringify({ ...manifest, stateKey: legacyStateKey }, null, 2)}\n`, "utf8");
    await rm(currentManifestPath);
  }

  return {
    workspace,
    packageName,
    skillName,
    logicalSelector,
    relativeRuntimePath,
    runtimePath: join(workspace, ".agents", "skills", skillName, "SKILL.md"),
    legacyGraphPath: options.legacy ? legacyGraphPath : currentGraphPath,
    legacyManifestPath: options.legacy ? legacyManifestPath : currentManifestPath,
    configPath: join(workspace, ".agentwheel", "config.json"),
  };
}

async function releasedTargetStateSnapshot(state: TargetStateCommandFixture): Promise<Record<string, string>> {
  return Object.fromEntries(await Promise.all([
    state.runtimePath,
    state.legacyGraphPath,
    state.legacyManifestPath,
    state.configPath,
  ].map(async (path) => [path, await readFile(path, "utf8")] as const)));
}

async function registeredCliLeafPaths(): Promise<Set<string>> {
  const leaves = new Set<string>();
  const queue: string[][] = [[]];
  while (queue.length > 0) {
    // Help exits before handlers; bound independent reads without dropping leaves.
    const batch = queue.splice(0, 4);
    const helps = await Promise.all(batch.map(path => runCli([...path, "--help"])));
    for (const [index, path] of batch.entries()) {
      const children = commandNamesFromHelp(helps[index]!.stdout);
      if (children.length === 0) {
        if (path.length > 0) leaves.add(path.join(" "));
        continue;
      }
      for (const child of children) queue.push([...path, child]);
    }
  }
  return leaves;
}

function commandNamesFromHelp(help: string): string[] {
  const marker = "Commands:\n";
  const offset = help.indexOf(marker);
  if (offset < 0) return [];
  return help.slice(offset + marker.length)
    .split("\n")
    .map((line) => line.match(/^\s{2}([a-z][a-z0-9-]*)\b/i)?.[1])
    .filter((name): name is string => Boolean(name) && name !== "help");
}

async function tempRoot(prefix = "agentwheel-cli-"): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  tempRoots.push(root);
  return root;
}

async function cleanCliHomeState(): Promise<void> {
  await Promise.all([
    rm(join(cliHome, ".agentwheel"), { recursive: true, force: true }),
    rm(join(cliHome, ".agents"), { recursive: true, force: true }),
    rm(join(cliHome, ".copilot"), { recursive: true, force: true }),
    rm(join(cliHome, ".codex"), { recursive: true, force: true }),
    rm(join(cliHome, ".claude"), { recursive: true, force: true }),
  ]);
}

async function appendMissingConfiguredPackage(workspace: string, name: string): Promise<void> {
  const configPath = join(workspace, ".agentwheel", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.packages.push({
    name,
    source: join(workspace, `${name}-missing`),
    driver: "local",
    adapter: "codex",
    installationType: "local",
    mode: "pinned",
    select: [`skills/${name}`],
  });
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
}

async function packageFixture(name: string, options: { requires?: unknown } = {}): Promise<string> {
  const root = await tempRoot(`agentwheel-${name}-`);
  await mkdir(join(root, "instructions"), { recursive: true });
  await writeFile(join(root, "instructions", "AGENTS.md"), `# ${name}\n`, "utf8");
  await writeFile(join(root, "openpack.json"), `${JSON.stringify({
    schemaVersion: 2,
    name,
    version: "1.0.0",
    requires: options.requires,
    provides: [{ type: "instructions", path: "instructions/AGENTS.md" }],
  }, null, 2)}\n`, "utf8");
  return root;
}

async function openClawPluginPackageFixture(name: string): Promise<string> {
  const root = await tempRoot(`agentwheel-${name}-`);
  await mkdir(join(root, "plugins", name), { recursive: true });
  await writeFile(join(root, "plugins", name, "plugin.json"), `${JSON.stringify({ name }, null, 2)}\n`, "utf8");
  await writeFile(join(root, "openpack.json"), `${JSON.stringify({
    schemaVersion: 2,
    name,
    version: "1.0.0",
    provides: [{ type: "plugins", path: "plugins" }],
  }, null, 2)}\n`, "utf8");
  return root;
}

async function writeFakeExecutable(path: string, name: string): Promise<void> {
  await writeFile(path, [
    "#!/usr/bin/env node",
    "const fs = require('node:fs');",
    "const log = process.env.AGENTWHEEL_TEST_RELOAD_LOG;",
    "if (log) fs.appendFileSync(log, JSON.stringify({ name: process.argv[1].split('/').pop() === 'openclaw' ? 'openclaw' : '" + name + "', args: process.argv.slice(2) }) + '\\n');",
  ].join("\n"), "utf8");
  await chmod(path, 0o755);
}

async function markdownRulePackageFixture(name: string, content: string, options: { requires?: unknown } = {}): Promise<string> {
  const root = await tempRoot(`agentwheel-${name}-`);
  await mkdir(join(root, "rules"), { recursive: true });
  await writeFile(join(root, "rules", `${name}.md`), `# ${content}\n`, "utf8");
  await writeFile(join(root, "openpack.json"), `${JSON.stringify({
    schemaVersion: 2,
    name,
    version: "1.0.0",
    requires: options.requires,
    provides: [{ type: "rules", path: "rules" }],
  }, null, 2)}\n`, "utf8");
  return root;
}

async function skillPackageFixture(name: string, content: string, options: { requires?: unknown } = {}): Promise<string> {
  const root = await tempRoot(`agentwheel-${name}-`);
  await writeSkillPackage(root, name, content, options);
  return root;
}

async function namedSkillPackageFixture(packageName: string, skillName: string, content: string): Promise<string> {
  const root = await tempRoot(`agentwheel-${skillName}-`);
  await writeSkillPackage(root, skillName, content);
  const manifestPath = join(root, "openpack.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.name = packageName;
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return root;
}

async function writeSkillPackage(root: string, name: string, content: string, options: { requires?: unknown } = {}): Promise<void> {
  await mkdir(join(root, "skills", name), { recursive: true });
  await writeFile(join(root, "skills", name, "SKILL.md"), [
    "---",
    `name: ${name}`,
    `description: Fixture skill for ${name}.`,
    "---",
    "",
    `# ${content}`,
    "",
  ].join("\n"), "utf8");
  await writeFile(join(root, "openpack.json"), `${JSON.stringify({
    schemaVersion: 2,
    name,
    version: "1.0.0",
    requires: options.requires,
    provides: [{ type: "skills", path: "skills" }],
  }, null, 2)}\n`, "utf8");
}

async function metaPackageFixture(name: string, requires: unknown): Promise<string> {
  const root = await tempRoot(`agentwheel-${name}-`);
  await writeFile(join(root, "openpack.json"), `${JSON.stringify({
    schemaVersion: 2,
    name,
    version: "1.0.0",
    requires,
  }, null, 2)}\n`, "utf8");
  return root;
}

async function writeSkillManifest(root: string, name: string, options: { requires?: unknown } = {}): Promise<void> {
  await writeSkillPackage(root, name, name, options);
}

async function mcpPackageFixture(name: string, command: string): Promise<string> {
  const root = await tempRoot(`agentwheel-${name}-`);
  await writeMcpPackage(root, name, command);
  return root;
}

async function writeMcpPackage(root: string, name: string, command: string): Promise<void> {
  await mkdir(join(root, "mcp"), { recursive: true });
  await writeFile(join(root, "mcp", "server.json"), JSON.stringify({
    mcpServers: { [name]: { command } },
  }, null, 2), "utf8");
  await writeFile(join(root, "openpack.json"), `${JSON.stringify({
    schemaVersion: 2,
    name,
    version: "1.0.0",
    provides: [{ type: "mcp", path: "mcp" }],
  }, null, 2)}\n`, "utf8");
}

async function gitPackageFixture(label: string): Promise<string> {
  const root = await packageFixture(label);
  await git(root, ["init", "-b", "main"]);
  await git(root, ["add", "."]);
  await git(root, ["commit", "-m", label]);
  return root;
}

async function gitSkillPackageFixture(name: string, skillName: string): Promise<string> {
  const root = await tempRoot(`agentwheel-${name}-`);
  await mkdir(join(root, "skills", skillName), { recursive: true });
  await writeFile(
    join(root, "skills", skillName, "SKILL.md"),
    `---\nname: ${skillName}\ndescription: Fixture skill for tests.\n---\n\n# ${skillName}\n`,
    "utf8",
  );
  await writeFile(join(root, "openpack.json"), `${JSON.stringify({
    schemaVersion: 2,
    name,
    version: "1.0.0",
    provides: [{ type: "skills", path: "skills" }],
  }, null, 2)}\n`, "utf8");
  await git(root, ["init", "-b", "main"]);
  await git(root, ["add", "."]);
  await git(root, ["commit", "-m", name]);
  return root;
}

async function updateGitSkill(root: string, skillName: string, content: string): Promise<void> {
  await writeFile(
    join(root, "skills", skillName, "SKILL.md"),
    `---\nname: ${skillName}\ndescription: Fixture skill for tests.\n---\n\n# ${content}\n`,
    "utf8",
  );
  await git(root, ["add", "."]);
  await git(root, ["commit", "-m", content]);
}

async function addSkillToPackage(root: string, skillName: string, content: string): Promise<void> {
  await mkdir(join(root, "skills", skillName), { recursive: true });
  await writeFile(
    join(root, "skills", skillName, "SKILL.md"),
    `---\nname: ${skillName}\ndescription: Fixture skill for tests.\n---\n\n# ${content}\n`,
    "utf8",
  );
}

async function git(cwd: string, args: string[]): Promise<void> {
  await execFileAsync("git", ["-c", "user.email=test@example.com", "-c", "user.name=Test", ...args], { cwd });
}

type TestManifestEntry = {
  path: string;
  hash: string;
  sourceHash: string;
  owners: string[];
  artifactName?: string;
  updatedAt?: string;
};

type TestManifest = {
  entries: TestManifestEntry[];
};

async function readCodexManifest(workspace: string): Promise<TestManifest> {
  const metadata = join(workspace, ".agentwheel");
  const file = (await readdir(metadata))
    .filter((entry) => entry.startsWith("codex.local.") && entry.endsWith(".install-manifest.json"))
    .sort()[0];
  if (!file) throw new Error("Codex local install manifest not found");
  return JSON.parse(await readFile(join(metadata, file), "utf8")) as TestManifest;
}

function manifestIdentity(entry: TestManifestEntry | undefined): Omit<TestManifestEntry, "updatedAt"> | undefined {
  if (!entry) return undefined;
  const { updatedAt: _updatedAt, ...identity } = entry;
  return identity;
}

async function lockedPackageSourceHash(workspace: string, packageName: string): Promise<string> {
  const locksRoot = join(workspace, ".agentwheel", "locks");
  const lockPath = (await filesBelow(locksRoot)).find((path) => path.endsWith(".graph-lock.json"));
  if (!lockPath) throw new Error("Graph lock not found");
  const lock = JSON.parse(await readFile(lockPath, "utf8")) as {
    canonical: { nodes: Array<{ name: string; sourceHash: string }> };
  };
  const node = lock.canonical.nodes.find((candidate) => candidate.name === packageName);
  if (!node) throw new Error(`Locked package not found: ${packageName}`);
  return node.sourceHash;
}

async function lockedRootNormalizedSource(workspace: string, rootId: string): Promise<string> {
  const locksRoot = join(workspace, ".agentwheel", "locks");
  const lockPath = (await filesBelow(locksRoot)).find((path) => path.endsWith(".graph-lock.json"));
  if (!lockPath) throw new Error("Graph lock not found");
  const lock = JSON.parse(await readFile(lockPath, "utf8")) as {
    canonical: { roots: Array<{ rootId: string; normalizedSource: string }> };
  };
  const root = lock.canonical.roots.find((candidate) => candidate.rootId === rootId);
  if (!root) throw new Error(`Locked root not found: ${rootId}`);
  return root.normalizedSource;
}

type TestGraphLock = {
  canonical: {
    targetFingerprint?: string;
    roots: Array<Record<string, unknown> & { rootId: string; graphNodeId: string }>;
    nodes: Array<Record<string, unknown> & { id: string; name: string; requiredBy: string[] }>;
    edges: Array<Record<string, unknown> & { from: string; to: string }>;
    includeEdges: Array<Record<string, unknown> & { fromNodeId: string; toNodeId: string }>;
    artifacts: Array<Record<string, unknown> & { graphNodeId: string; owners: string[]; type?: string; name?: string }>;
    namespacing: Array<Record<string, unknown> & { graphNodeId: string }>;
    overrides: Array<Record<string, unknown> & { rootId: string; graphNodeId: string; overriddenGraphNodeId: string }>;
    plainNameIncumbents: Array<Record<string, unknown> & { graphNodeId: string }>;
  };
};

async function readTestGraphLock(workspace: string): Promise<TestGraphLock> {
  const locksRoot = join(workspace, ".agentwheel", "locks");
  const lockPath = (await filesBelow(locksRoot)).find((path) => path.endsWith(".graph-lock.json"));
  if (!lockPath) throw new Error("Graph lock not found");
  return JSON.parse(await readFile(lockPath, "utf8")) as TestGraphLock;
}

function nonSelectedCanonicalGraph(lock: TestGraphLock, selectedRootName: string): Record<string, unknown> {
  const nodesById = new Map(lock.canonical.nodes.map((node) => [node.id, node]));
  const selectedRoots = lock.canonical.roots.filter((root) => nodesById.get(root.graphNodeId)?.name === selectedRootName);
  const selectedRootIds = new Set(selectedRoots.map((root) => root.rootId));
  const selectedClosureIds = new Set(selectedRoots.map((root) => root.graphNodeId));
  const queue = [...selectedClosureIds];
  while (queue.length > 0) {
    const from = queue.shift()!;
    for (const edge of lock.canonical.edges) {
      if (edge.from !== from || selectedClosureIds.has(edge.to)) continue;
      selectedClosureIds.add(edge.to);
      queue.push(edge.to);
    }
  }
  return {
    targetFingerprint: lock.canonical.targetFingerprint,
    roots: lock.canonical.roots.filter((root) => !selectedRootIds.has(root.rootId) && !selectedClosureIds.has(root.graphNodeId)),
    nodes: lock.canonical.nodes.filter((node) => !selectedClosureIds.has(node.id)),
    edges: lock.canonical.edges.filter((edge) => !selectedClosureIds.has(edge.from) && !selectedClosureIds.has(edge.to)),
    includeEdges: lock.canonical.includeEdges.filter((edge) => !selectedClosureIds.has(edge.fromNodeId) && !selectedClosureIds.has(edge.toNodeId)),
    artifacts: lock.canonical.artifacts.filter((artifact) => !selectedClosureIds.has(artifact.graphNodeId)),
    namespacing: lock.canonical.namespacing.filter((entry) => !selectedClosureIds.has(entry.graphNodeId)),
    overrides: lock.canonical.overrides.filter((entry) => !selectedRootIds.has(entry.rootId)
      && !selectedClosureIds.has(entry.graphNodeId) && !selectedClosureIds.has(entry.overriddenGraphNodeId)),
    plainNameIncumbents: lock.canonical.plainNameIncumbents.filter((entry) => !selectedClosureIds.has(entry.graphNodeId)),
  };
}

async function filesBelow(root: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) files.push(...await filesBelow(path));
    else if (entry.isFile()) files.push(path);
  }
  return files;
}

function manifestEntry(manifest: TestManifest, path: string): TestManifestEntry {
  const entry = manifest.entries.find((candidate) => candidate.path === path);
  if (!entry) throw new Error(`Missing manifest entry: ${path}`);
  return entry;
}

async function runtimeFiles(root: string, prefix = ""): Promise<string[]> {
  const dir = join(root, prefix);
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const entry of entries) {
    const relativePath = (prefix ? join(prefix, entry.name) : entry.name).replaceAll("\\", "/");
    if (relativePath === ".agentwheel" || relativePath.startsWith(".agentwheel/")) continue;
    if (entry.isDirectory()) {
      files.push(...await runtimeFiles(root, relativePath));
    } else if (entry.isFile()) {
      files.push(relativePath);
    }
  }
  return files.sort();
}

async function removeConfiguredPackage(workspace: string, name: string): Promise<void> {
  const configPath = join(workspace, ".agentwheel", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8")) as {
    packages: Array<{ name: string; source: string }>;
  };
  config.packages = config.packages.filter((pkg) => pkg.name !== name && pkg.source !== name);
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
}
