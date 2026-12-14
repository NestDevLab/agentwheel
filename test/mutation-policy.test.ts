import { createHash } from "node:crypto";
import { execFile } from "./helpers/child-process.js";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { chmod, mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { commandGovernance, commandGovernanceMode, isGovernedCommand, requiresCleanMutationPreflight } from "../src/mutation/commands.js";
import { GovernedMutation, mergeMutationPolicies, recoverMutationRuntime, resumeMutation } from "../src/mutation/coordinator.js";
import * as declarations from "../src/mutation/declarations.js";
import { declareMutationPath } from "../src/mutation/declarations.js";
import { assertHeadLease, committedRecoveryPaths } from "../src/mutation/repository.js";
import * as providers from "../src/mutation/providers.js";
import { invokeRevisionProvider } from "../src/mutation/providers.js";
import {
  revisionPathSchema,
  revisionProviderErrorResponseSchema,
  revisionProviderRequestSchema,
  revisionProviderResponseSchema,
  type RevisionProviderRequest,
} from "../src/mutation/protocol.js";
import {
  acquireMutationLock,
  createMutationReceipt,
  listMutationReceipts,
  matchesMutationDeclarationProof,
  mutationReceiptDigest,
  mutationStateRoot,
  readMutationReceipt,
  updateMutationReceipt,
} from "../src/mutation/receipts.js";
import { workspaceConfigPath, workspaceConfigSchema, writeWorkspaceConfig } from "../src/model/workspace.js";
import { revisionProviderConfigSchema } from "../src/model/mutation.js";
import type { AdapterConfig } from "../src/model/adapter.js";
import type { GraphLock } from "../src/model/graph-lock.js";
import { applyCombinedInstallPlan, createCombinedInstallPlan, type DesiredArtifact } from "../src/install/index.js";
import { writeInstallManifest } from "../src/install/manifest.js";
import { installManifestPath } from "../src/install/paths.js";
import { applyJournalPath } from "../src/install/transaction.js";
import { applyRetireStaleOwnership, planRetireStaleOwnership } from "../src/lifecycle/ownership-retire-stale.js";
import { workspaceOwnerForRoot } from "../src/model/workspace-owner.js";
import { localTransport, type TargetTransport } from "../src/transport/index.js";
import { hashPath, pathExists } from "../src/utils/fs.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    async rename(source: Parameters<typeof fs.rename>[0], destination: Parameters<typeof fs.rename>[1]) {
      if (destination === failedProofRenamePath) throw Object.assign(new Error("Sidecar rename failed"), { code: "EIO" });
      await fs.rename(source, destination);
    },
  };
});

let failedProofRenamePath: string | undefined;
const execFileAsync = promisify(execFile);
const roots: string[] = [];
const originalStateRoot = process.env.AGENTWHEEL_MUTATION_STATE_ROOT;
const nodeExecutableSha256 = sha256(readFileSync(process.execPath));
const localSyncwheelSource = [
  process.env.SYNCWHEEL_SOURCE_ROOT,
  resolve(process.cwd(), "..", "syncwheel-revision-provider-work"),
  resolve(process.cwd(), "..", "syncwheel"),
].find((candidate): candidate is string => Boolean(candidate)
  && existsSync(join(candidate!, "scripts", "syncwheel.py"))
  && existsSync(join(candidate!, "scripts", "syncwheel_revision_provider.py")));

afterEach(async () => {
  failedProofRenamePath = undefined;
  vi.restoreAllMocks();
  if (originalStateRoot === undefined) delete process.env.AGENTWHEEL_MUTATION_STATE_ROOT;
  else process.env.AGENTWHEEL_MUTATION_STATE_ROOT = originalStateRoot;
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe.sequential("mutation policy and revision provider v1", () => {
  // Run the same assertions against main and the candidate.
  it.each([
    ["unchanged HEAD", undefined],
    ["undeclared path", "outside.txt"],
    ["declared path without delta", "policy-input.txt"],
    ["delta path", "notes.txt"],
  ] as const)("preserves ordinary completion after preflight (%s)", async (_scenario, concurrentPath) => {
    const { repo, globalRoot } = await pathScopedRepo();
    const policyInput = "policy-input.txt";
    await commitExternal(repo, policyInput, "original\n");
    const mutation = (await GovernedMutation.begin({
      workspaceRoot: repo, globalRoot, commandName: "agentwheel install", reason: "Update notes",
      anticipatedPaths: [join(repo, "notes.txt"), join(repo, policyInput)],
    }))!;
    await writeFile(join(repo, "notes.txt"), "mutation\n");

    let preflightHead: string | undefined;
    const invoke = providers.invokeRevisionProvider;
    vi.spyOn(providers, "invokeRevisionProvider").mockImplementation(async (provider, request, options) => {
      const response = await invoke(provider, request, options);
      if (request.action === "preflight") {
        expect(response.status).toBe("prepared");
        expect(request.paths.map(({ path }) => path)).toEqual(["notes.txt"]);
        if (concurrentPath) await commitExternal(repo, concurrentPath, "external\n");
        preflightHead = (await git(repo, ["rev-parse", "HEAD"])).trim();
      }
      return response;
    });

    const completion = mutation.complete();
    if (concurrentPath === "notes.txt") {
      await expect(completion).rejects.toThrow(/commit-pending.*overlaps protected paths/);
      expect((await readMutationReceipt(mutation.operationId)).status).toBe("commit-pending");
      expect(preflightHead).toBeDefined();
      expect((await git(repo, ["rev-parse", "HEAD"])).trim()).toBe(preflightHead);
      expect(await readFile(join(repo, "notes.txt"), "utf8")).toBe("external\n");
    } else {
      const receipt = await completion;
      expect(receipt.status).toBe("succeeded");
      expect(receipt.paths.map(({ path }) => path)).toEqual(["notes.txt"]);
      expect(receipt).not.toHaveProperty("declarationJournalSha256");
      expect(preflightHead).toBeDefined();
      expect((await git(repo, ["rev-parse", "HEAD^"])).trim()).toBe(preflightHead);
      expect((await git(repo, ["show", "--name-only", "--format=", "HEAD"])).trim()).toBe("notes.txt");
      expect(await readFile(join(repo, "notes.txt"), "utf8")).toBe("mutation\n");
      if (concurrentPath) expect(await readFile(join(repo, concurrentPath), "utf8")).toBe("external\n");
    }
    expect(await git(repo, ["status", "--porcelain"])).toBe("");
  });

  it.for(["directory at proof path", "read-only declarations", "failed proof rename"] as const)(
    "commits an ordinary profile lock update when the sidecar cannot be written (%s)", async (scenario, { skip }) => {
      if (scenario === "read-only declarations" && (process.platform === "win32" || process.getuid?.() === 0)) skip();

      const { repo, globalRoot, stateRoot } = await pathScopedRepo();
      const lockPath = "profiles/example/.agentwheel/locks/profile.graph-lock.json";
      const before = JSON.stringify(emptyGraphLock("original"));
      const after = JSON.stringify(emptyGraphLock("updated"));
      await commitExternal(repo, lockPath, before);
      const originalHead = (await git(repo, ["rev-parse", "HEAD"])).trim();
      const mutation = (await GovernedMutation.begin({
        workspaceRoot: repo, globalRoot, commandName: "agentwheel install", reason: "Update profile lock",
        anticipatedPaths: [join(repo, lockPath)],
      }))!;
      const declarationDir = join(stateRoot, "declarations");
      const proofPath = join(declarationDir, `${mutation.operationId}.proof.json`);
      await writeFile(join(repo, lockPath), after);
      if (scenario === "directory at proof path") await mkdir(proofPath);
      if (scenario === "read-only declarations") await chmod(declarationDir, 0o500);
      if (scenario === "failed proof rename") failedProofRenamePath = proofPath;

      try {
        const receipt = await mutation.complete();
        const head = (await git(repo, ["rev-parse", "HEAD"])).trim();
        expect(receipt.status).toBe("succeeded");
        expect(receipt.error).toBeUndefined();
        expect(receipt.paths).toEqual([{ path: lockPath, beforeSha256: sha256(Buffer.from(before)), afterSha256: sha256(Buffer.from(after)) }]);
        expect(await readMutationReceipt(mutation.operationId)).toEqual(receipt);
        expect((await git(repo, ["rev-parse", "HEAD^"])).trim()).toBe(originalHead);
        expect((await git(repo, ["diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"])).trim()).toBe(lockPath);
        expect(await git(repo, ["show", `HEAD:${lockPath}`])).toBe(after);
        expect(await git(repo, ["status", "--porcelain"])).toBe("");
        expect((await readdir(declarationDir)).sort()).toEqual([
          `${mutation.operationId}.jsonl`,
          ...(scenario === "directory at proof path" ? [`${mutation.operationId}.proof.json`] : []),
        ]);
        for (const action of ["finalize", "recover"] as const) {
          expect(await resumeMutation(mutation.operationId, action)).toEqual(receipt);
        }
        expect((await git(repo, ["rev-parse", "HEAD"])).trim()).toBe(head);
      } finally {
        if (scenario === "read-only declarations") await chmod(declarationDir, 0o700);
      }
    },
  );

  // Keep this matrix runnable against the previous ordinary retry implementation.
  const ordinaryRetryScenarios = [
    "unchanged HEAD", "changed declaration without delta", "truncated journal", "missing journal", "changed delta path",
  ] as const;
  const ordinaryRetryActions = ["finalize", "recover"] as const;

  it.each(ordinaryRetryActions.flatMap((action) => ordinaryRetryScenarios.map((scenario) => ({ action, scenario }))))(
    "preserves ordinary retry behavior ($action, $scenario)", async ({ action, scenario }) => {
      const { repo, globalRoot, stateRoot } = await pathScopedRepo();
      const policyInput = "policy-input.txt";
      await commitExternal(repo, policyInput, "original\n");
      const mutation = await GovernedMutation.begin({
        workspaceRoot: repo, globalRoot, commandName: "agentwheel install", reason: "Update notes",
        anticipatedPaths: [join(repo, "notes.txt"), join(repo, policyInput)],
      });
      await writeFile(join(repo, "notes.txt"), "mutation\n");
      const hook = join(repo, ".git", "hooks", "pre-commit");
      await writeFile(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      await expect(mutation!.complete()).rejects.toThrow(/commit-pending.*pre-commit/i);
      await rm(hook);

      const pending = await readMutationReceipt(mutation!.operationId);
      expect(pending.paths.map((entry) => entry.path)).toEqual(["notes.txt"]);
      const journalPath = join(stateRoot, "declarations", `${pending.operationId}.jsonl`);
      if (scenario === "truncated journal") await writeFile(journalPath, '{"path":');
      if (scenario === "missing journal") await rm(journalPath);
      if (scenario === "changed declaration without delta") await commitExternal(repo, policyInput, "external\n");
      if (scenario === "changed delta path") await commitExternal(repo, "notes.txt", "external\n");

      const head = (await git(repo, ["rev-parse", "HEAD"])).trim();
      const retry = resumeMutation(pending.operationId, action);
      if (scenario === "changed delta path") {
        await expect(retry).rejects.toThrow(/overlaps protected path/);
        expect((await readMutationReceipt(pending.operationId)).status).toBe("commit-pending");
        expect((await git(repo, ["rev-parse", "HEAD"])).trim()).toBe(head);
        expect(await readFile(join(repo, "notes.txt"), "utf8")).toBe("external\n");
        return;
      }

      const receipt = await retry;
      expect(receipt.status).toBe("succeeded");
      expect(receipt.paths).toEqual(pending.paths);
      expect((await git(repo, ["rev-parse", "HEAD^"])).trim()).toBe(head);
      expect((await git(repo, ["diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"])).trim()).toBe("notes.txt");
      expect(await readFile(join(repo, "notes.txt"), "utf8")).toBe("mutation\n");
      expect(await readFile(join(repo, policyInput), "utf8")).toBe(
        scenario === "changed declaration without delta" ? "external\n" : "original\n",
      );
      expect(await git(repo, ["status", "--porcelain"])).toBe("");
    },
  );

  it.skipIf(!process.env.AGENTWHEEL_V1_CLI).each(ordinaryRetryActions)(
    "keeps ordinary profile lock receipts readable and retryable by the previous CLI (%s)", async (action) => {
      const { repo, globalRoot } = await pathScopedRepo();
      const profile = "profiles/example";
      const lockPath = `${profile}/.agentwheel/locks/profile.graph-lock.json`;
      await commitExternal(repo, `${profile}/.agentwheel/config.json`,
        await readFile(workspaceConfigPath(repo), "utf8"));
      await commitExternal(repo, lockPath, JSON.stringify(emptyGraphLock("original")));
      const begin = () => GovernedMutation.begin({
        workspaceRoot: join(repo, profile), globalRoot, commandName: "agentwheel install",
        reason: "Update profile lock", anticipatedPaths: [join(repo, lockPath)],
      });
      const previousCli = async (...args: string[]) => {
        const { stdout } = await execFileAsync(process.execPath, [
          process.env.AGENTWHEEL_V1_CLI!, "--no-update-check", "mutation", ...args, "--json",
        ], { cwd: repo, env: { ...process.env, HOME: globalRoot } });
        return JSON.parse(stdout);
      };

      const completed = (await begin())!;
      await writeFile(join(repo, lockPath), JSON.stringify(emptyGraphLock("completed")));
      const succeeded = await completed.complete();
      const interrupted = (await begin())!;
      const pendingBytes = JSON.stringify(emptyGraphLock("pending"));
      await writeFile(join(repo, lockPath), pendingBytes);
      const hook = join(repo, ".git", "hooks", "pre-commit");
      await writeFile(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      await expect(interrupted.complete()).rejects.toThrow(/commit-pending.*pre-commit/i);
      await rm(hook);
      const pending = await readMutationReceipt(interrupted.operationId);

      expect(await previousCli("list")).toEqual(expect.arrayContaining([succeeded, pending]));
      expect(await previousCli("show", succeeded.operationId)).toEqual(succeeded);
      expect(await previousCli("show", pending.operationId)).toEqual(pending);
      expect(await previousCli(action, succeeded.operationId)).toEqual(succeeded);
      expect(await previousCli(action, pending.operationId)).toMatchObject({ status: "succeeded", paths: pending.paths });
      expect(await git(repo, ["show", `HEAD:${lockPath}`])).toBe(pendingBytes);
      expect(await git(repo, ["status", "--porcelain"])).toBe("");
    },
    60_000,
  );

  it("binds the declaration proof to the snapshot used to collect receipt deltas", async () => {
    const { repo, globalRoot, stateRoot } = await pathScopedRepo();
    const lockPath = "profiles/example/.agentwheel/locks/profile.graph-lock.json";
    await commitExternal(repo, lockPath, JSON.stringify(emptyGraphLock("original")));
    const mutation = await GovernedMutation.begin({
      workspaceRoot: repo, globalRoot, commandName: "agentwheel install", reason: "Update profile lock",
      anticipatedPaths: [join(repo, lockPath)],
    });
    await writeFile(join(repo, lockPath), JSON.stringify(emptyGraphLock("example")));
    await commitExternal(repo, "other.txt", "external\n");

    const journalPath = join(stateRoot, "declarations", `${mutation!.operationId}.jsonl`);
    const originalJournal = await readFile(journalPath);
    const readSnapshot = declarations.readMutationDeclarationJournal;
    vi.spyOn(declarations, "readMutationDeclarationJournal").mockImplementationOnce((operationId) => {
      const snapshot = readSnapshot(operationId);
      appendFileSync(journalPath, '{"path":"other.txt"}\n');
      return snapshot;
    });

    const receipt = await mutation!.complete();
    expect(receipt.status).toBe("succeeded");
    expect(receipt.paths.map((entry) => entry.path)).toEqual([lockPath]);
    expect(receipt).not.toHaveProperty("declarationJournalSha256");
    const originalDigest = sha256(originalJournal);
    expect(await matchesMutationDeclarationProof(receipt, originalDigest)).toBe(true);
    expect(await matchesMutationDeclarationProof(receipt, sha256(await readFile(journalPath)))).toBe(false);
    expect(await matchesMutationDeclarationProof({ ...receipt, expectedHead: "0".repeat(40) }, originalDigest)).toBe(false);
    const changedPaths = receipt.paths.map((entry) => ({ ...entry, afterSha256: "0".repeat(64) }));
    expect(await matchesMutationDeclarationProof({ ...receipt, paths: changedPaths }, originalDigest)).toBe(false);
  });

  it("defaults legacy provider configurations to an exact HEAD lease", async () => {
    expect(revisionProviderConfigSchema.parse({ kind: "git", protocolVersion: 1 }).headLease).toBeUndefined();
    const { repo, globalRoot } = await governedRepo();
    const mutation = await GovernedMutation.begin({ workspaceRoot: repo, globalRoot, commandName: "agentwheel lock", reason: "Exact lease" });
    declareMutationPath(join(repo, "feature.txt"));
    await writeFile(join(repo, "feature.txt"), "feature\n");
    await commitExternal(repo, "outside.txt", "outside\n");
    await expect(mutation!.complete()).rejects.toThrow(/HEAD lease/);
  });

  it.each([false, true])("accepts disjoint advancement and preserves external dirt committed by another writer (resume=%s)", async (resume) => {
    const { repo, globalRoot } = await pathScopedRepo();
    await writeFile(join(repo, "notes.txt"), "external dirty bytes\n");
    const mutation = await GovernedMutation.begin({ workspaceRoot: repo, globalRoot, commandName: "agentwheel lock", reason: "Disjoint lease", requireCleanWorkingTree: true });
    declareMutationPath(join(repo, "feature.txt"));
    await writeFile(join(repo, "feature.txt"), "feature\n");
    await git(repo, ["add", "notes.txt"]);
    await git(repo, ["commit", "-m", "Record external bytes"]);
    const parent = (await git(repo, ["rev-parse", "HEAD"])).trim();
    let result;
    if (resume) {
      await mutation!.fail(new Error("Interrupted before collection"));
      await updateMutationReceipt(await readMutationReceipt(mutation!.operationId), { status: "handler-succeeded", paths: [] });
      result = await resumeMutation(mutation!.operationId, "recover");
    } else result = await mutation!.complete();
    expect(result.status).toBe("succeeded");
    expect(result.paths.map((entry) => entry.path)).toEqual(["feature.txt"]);
    expect((await git(repo, ["rev-parse", "HEAD^"])).trim()).toBe(parent);
    expect(await readFile(join(repo, "notes.txt"), "utf8")).toBe("external dirty bytes\n");
    expect(await git(repo, ["status", "--porcelain"])).toBe("");
  });

  it.each(["overlap", "revert", "merge", "rename", "delete", "config", "manifest"])("rejects path-scoped %s history", async (kind) => {
    const { repo } = await pathScopedRepo();
    const expected = (await git(repo, ["rev-parse", "HEAD"])).trim();
    if (kind === "merge") await git(repo, ["switch", "-c", "side"]);
    const path = kind === "config" ? ".agentwheel/config.json" : kind === "manifest" ? ".syncwheel/manifest.json" : "notes.txt";
    if (kind === "rename") {
      await git(repo, ["mv", "notes.txt", "renamed.txt"]);
      await git(repo, ["commit", "-m", "Rename protected path"]);
    } else if (kind === "delete") {
      await git(repo, ["rm", "notes.txt"]);
      await git(repo, ["commit", "-m", "Delete protected path"]);
    } else await commitExternal(repo, path, "changed\n");
    if (kind === "revert") await git(repo, ["revert", "--no-edit", "HEAD"]);
    if (kind === "merge") {
      await git(repo, ["switch", "main"]);
      await commitExternal(repo, "outside.txt", "outside\n");
      await git(repo, ["merge", "--no-ff", "side", "-m", "Merge protected side"]);
    }
    await expect(assertHeadLease(repo, expected, (await git(repo, ["rev-parse", "HEAD"])).trim(), ["notes.txt"], scopedProvider))
      .rejects.toThrow(/overlaps protected/);
  });

  it.each(["policy", "provider", "source", "select", "trust", "runtimes", "addition", "removal", "order",
    "invalid-old-ref", "invalid-new-ref", "tracking", "implicit-mode", "non-git", "owned-config", "policy-revert", "mode", "symlink", "rename", "dirty-config"])(
    "rejects requestedRef pin exceptions with %s", async (kind) => {
      const { repo } = await pathScopedRepo();
      const config = JSON.parse(await readFile(workspaceConfigPath(repo), "utf8"));
      config.packages = ["tools-a", "tools-b"].map((name) => ({
        name, source: `github:example/${name}`, driver: "git", mode: "pinned", requestedRef: "1".repeat(40),
      }));
      if (kind === "invalid-old-ref") config.packages[0].requestedRef = "main";
      if (kind === "tracking") config.packages[0].mode = "tracking";
      if (kind === "implicit-mode") delete config.packages[0].mode;
      if (kind === "non-git") config.packages[0].driver = "local";
      await commitExternal(repo, ".agentwheel/config.json", JSON.stringify(config));
      const expected = (await git(repo, ["rev-parse", "HEAD"])).trim();
      const pinned = structuredClone(config);
      pinned.packages[0].requestedRef = "2".repeat(40);
      if (kind === "policy" || kind === "policy-revert") pinned.mutationPolicy.reason = "optional";
      if (kind === "provider") pinned.mutationPolicy.revisioning.provider.id = "another-provider";
      if (kind === "source") pinned.packages[0].source = "github:example/another-source";
      if (kind === "select") pinned.packages[0].select = ["skills/another-skill"];
      if (kind === "trust") pinned.trust = { changed: true };
      if (kind === "runtimes") pinned.packages[0].runtimes = ["codex"];
      if (kind === "addition") pinned.packages.push({ ...pinned.packages[0], name: "tools-c" });
      if (kind === "removal") pinned.packages.pop();
      if (kind === "order") pinned.packages.reverse();
      if (kind === "invalid-new-ref") pinned.packages[0].requestedRef = "main";
      await commitExternal(repo, ".agentwheel/config.json", JSON.stringify(pinned));
      const pinCommit = (await git(repo, ["rev-parse", "HEAD"])).trim();
      if (kind === "policy-revert") {
        pinned.mutationPolicy.reason = config.mutationPolicy.reason;
        await commitExternal(repo, ".agentwheel/config.json", JSON.stringify(pinned));
      }
      if (kind === "mode") {
        await chmod(workspaceConfigPath(repo), 0o755);
        await git(repo, ["add", ".agentwheel/config.json"]);
        await git(repo, ["commit", "-m", "Change config mode"]);
      }
      if (kind === "symlink") {
        await rm(workspaceConfigPath(repo));
        await symlink("../notes.txt", workspaceConfigPath(repo));
        await git(repo, ["add", ".agentwheel/config.json"]);
        await git(repo, ["commit", "-m", "Substitute config identity"]);
      }
      if (kind === "rename") {
        await git(repo, ["mv", ".agentwheel/config.json", ".agentwheel/renamed.json"]);
        await git(repo, ["commit", "-m", "Move config"]);
        await git(repo, ["mv", ".agentwheel/renamed.json", ".agentwheel/config.json"]);
        await git(repo, ["commit", "-m", "Restore config location"]);
      }
      if (kind === "dirty-config") await writeFile(workspaceConfigPath(repo), JSON.stringify(config));
      const lockPath = "profiles/example/.agentwheel/locks/profile.graph-lock.json";
      const graphLock = JSON.stringify(emptyGraphLock("example"));
      await mkdir(join(repo, lockPath, ".."), { recursive: true });
      await writeFile(join(repo, lockPath), graphLock);
      const declarations = [lockPath, ...(kind === "owned-config" ? [".agentwheel/config.json"] : [])];
      await expect(assertHeadLease(repo, expected, (await git(repo, ["rev-parse", "HEAD"])).trim(), declarations, scopedProvider,
        { declarations, pendingPaths: [{ path: lockPath, beforeSha256: null, afterSha256: sha256(Buffer.from(graphLock)) }],
          journalVerified: true, confirmation: { commitSha: pinCommit, matched: false } }))
        .rejects.toThrow();
    });

  it.each(["wrong-hash", "local-drift", "config", "manifest", "revert", "merge", "missing-proof", "undeclared", "before-hash", "legacy", "empty-declarations"])("refuses recovery projection with %s", async (kind) => {
    const { repo } = await (kind === "legacy" ? governedRepo() : pathScopedRepo());
    const path = ".agentwheel/locks/saved.graph-lock.json";
    const before = "original committed bytes\n";
    await commitExternal(repo, path, before);
    const expected = (await git(repo, ["rev-parse", "HEAD"])).trim();
    const after = "original operation bytes\n";
    const proof: { path: string; beforeSha256: string | null; afterSha256: string } = { path, beforeSha256: sha256(Buffer.from(before)), afterSha256: sha256(Buffer.from(after)) };
    if (kind === "merge") await git(repo, ["switch", "-c", "side"]);
    if (kind === "revert" || kind === "merge") await commitExternal(repo, path, "intermediate foreign bytes\n");
    await commitExternal(repo, path, kind === "wrong-hash" ? "foreign bytes\n" : after);
    if (kind === "merge") {
      await git(repo, ["switch", "main"]);
      await commitExternal(repo, "outside.txt", "unrelated\n");
      await git(repo, ["merge", "--no-ff", "side", "-m", "Merge hidden mismatch"]);
    }
    if (kind === "local-drift") await writeFile(join(repo, path), "local foreign bytes\n");
    if (kind === "config") await commitExternal(repo, ".agentwheel/config.json", (await readFile(workspaceConfigPath(repo), "utf8")) + "\n");
    if (kind === "manifest") await commitExternal(repo, ".syncwheel/manifest.json", "{}\n");
    const head = (await git(repo, ["rev-parse", "HEAD"])).trim();
    if (kind === "before-hash") proof.beforeSha256 = "0".repeat(64);
    await expect(committedRecoveryPaths(repo, expected, head,
      kind === "undeclared" || kind === "empty-declarations" ? [] : [path],
      kind === "missing-proof" ? [] : [proof],
      kind === "legacy" ? { kind: "git", protocolVersion: 1 } : scopedProvider)).rejects.toThrow();
  });

  it.each(["symlink", "executable", "symlink-parent"])("refuses recovery identity substitution: %s", async (kind) => {
    const { repo } = await pathScopedRepo();
    const path = "saved/file.txt";
    const before = "original bytes\n";
    const after = "receipt bytes";
    await commitExternal(repo, path, before);
    const expected = (await git(repo, ["rev-parse", "HEAD"])).trim();
    await writeFile(join(repo, path), after);
    const proof = { path, beforeSha256: sha256(Buffer.from(before)), afterSha256: sha256(Buffer.from(after)) };
    if (kind === "symlink") {
      await rm(join(repo, path));
      await symlink(after, join(repo, path));
    } else if (kind === "executable") await chmod(join(repo, path), 0o755);
    await git(repo, ["add", path]);
    await git(repo, ["commit", "-m", "Save substituted identity"]);
    if (kind === "symlink-parent") {
      const outside = await tempRoot("agentwheel-path-identity-");
      await writeFile(join(outside, "file.txt"), after);
      await rm(join(repo, "saved"), { recursive: true });
      await symlink(outside, join(repo, "saved"));
    }
    await expect(committedRecoveryPaths(repo, expected, (await git(repo, ["rev-parse", "HEAD"])).trim(), [path], [proof], scopedProvider)).rejects.toThrow();
  });

  it("refuses a dirty config that widens an originally exact lease", async () => {
    const { repo, globalRoot } = await governedRepo();
    const raw = JSON.parse(await readFile(workspaceConfigPath(repo), "utf8"));
    raw.mutationPolicy.revisioning.provider.headLease = "path-scoped";
    await writeFile(workspaceConfigPath(repo), JSON.stringify(raw));
    const mutation = await GovernedMutation.begin({ workspaceRoot: repo, globalRoot, commandName: "agentwheel lock", reason: "Untrusted widening" });
    declareMutationPath(join(repo, "feature.txt"));
    await writeFile(join(repo, "feature.txt"), "feature\n");
    await commitExternal(repo, "outside.txt", "outside\n");
    await expect(mutation!.complete()).rejects.toThrow(/committed provider policy/);
  });

  it.each([".agentwheel/locks/test.json", "profiles/test/.agentwheel/locks/test.json"])("rejects Agentwheel dirt at %s", async (path) => {
    const { repo, globalRoot } = await governedRepo();
    await mkdir(join(repo, path, ".."), { recursive: true });
    await writeFile(join(repo, path), "dirty\n");
    await expect(GovernedMutation.begin({ workspaceRoot: repo, globalRoot, commandName: "agentwheel lock", reason: "Scoped clean tree", requireCleanWorkingTree: true }))
      .rejects.toThrow(/clean Agentwheel paths/);
  });

  it("preserves unrelated dirt with exact segment boundaries", async () => {
    const { repo, globalRoot } = await pathScopedRepo();
    const dirty = ["notes.txt", ".agentwheel-extra/file", "profiles/test/.agentwheel-extra/file", "profiles/test/nested/.agentwheel/file"];
    for (const path of dirty) {
      await mkdir(join(repo, path, ".."), { recursive: true });
      await writeFile(join(repo, path), "external dirty bytes\n");
    }
    const mutation = await GovernedMutation.begin({ workspaceRoot: repo, globalRoot, commandName: "agentwheel lock", reason: "Preserve unrelated work", requireCleanWorkingTree: true });
    declareMutationPath(join(repo, "feature.txt"));
    await writeFile(join(repo, "feature.txt"), "feature\n");
    expect((await mutation!.complete()).status).toBe("succeeded");
    for (const path of dirty) expect(await readFile(join(repo, path), "utf8")).toBe("external dirty bytes\n");
  });

  it("cannot claim preexisting dirty paths even after another writer commits them", async () => {
    const { repo, globalRoot } = await pathScopedRepo();
    await writeFile(join(repo, "notes.txt"), "external dirt\n");
    const mutation = await GovernedMutation.begin({ workspaceRoot: repo, globalRoot, commandName: "agentwheel lock", reason: "Preserve original ownership" });
    await git(repo, ["add", "notes.txt"]);
    await git(repo, ["commit", "-m", "External commit"]);
    expect(() => declareMutationPath(join(repo, "notes.txt"))).toThrow(/dirty/);
    await mutation!.fail(new Error("Expected declaration refusal"));
  });

  it.each([false, true])("retains exact HEAD for empty and noCommit operations (noCommit=%s)", async (noCommit) => {
    const { repo, globalRoot } = await pathScopedRepo();
    const mutation = await GovernedMutation.begin({ workspaceRoot: repo, globalRoot, commandName: "agentwheel lock", reason: "Exact terminal no-op", noCommit });
    if (noCommit) {
      declareMutationPath(join(repo, "feature.txt"));
      await writeFile(join(repo, "feature.txt"), "feature\n");
    }
    await commitExternal(repo, "outside.txt", "outside\n");
    await expect(mutation!.complete()).rejects.toThrow(/HEAD lease/);
  });

  it.each([false, true])("recovers after collection on a disjoint parent (providerCommitted=%s)", async (providerCommitted) => {
    const { repo, globalRoot } = await pathScopedRepo();
    const mutation = await GovernedMutation.begin({ workspaceRoot: repo, globalRoot, commandName: "agentwheel lock", reason: "Recover committed lease" });
    declareMutationPath(join(repo, "feature.txt"));
    await writeFile(join(repo, "feature.txt"), "feature\n");
    await commitExternal(repo, "outside.txt", "outside\n");
    const expectedHead = (await readMutationReceipt(mutation!.operationId)).expectedHead!;
    await mutation!.fail(new Error("Interrupted handler"));
    let receipt = await readMutationReceipt(mutation!.operationId);
    const paths = [{ path: "feature.txt", beforeSha256: null, afterSha256: sha256(Buffer.from("feature\n")) }];
    receipt = await updateMutationReceipt(receipt, { paths, status: "mutation-applied" });
    const request = revisionProviderRequestSchema.parse({ protocolVersion: 1, action: "finalize", operationId: receipt.operationId,
      repositoryRoot: repo, expectedHead, commandName: receipt.commandName, reason: receipt.reason, noCommit: false, paths });
    if (providerCommitted) await invokeRevisionProvider(scopedProvider, request, { workspaceRoot: repo });
    const committed = (await git(repo, ["rev-parse", "HEAD"])).trim();
    expect((await resumeMutation(receipt.operationId, "recover")).status).toBe("succeeded");
    if (providerCommitted) expect((await git(repo, ["rev-parse", "HEAD"])).trim()).toBe(committed);
  });

  it.skipIf(localSyncwheelSource === undefined)("uses a real journal provider across disjoint advancement and durable recovery", async () => {
    const source = await snapshotSyncwheelSource(localSyncwheelSource!);
    for (const phase of ["prepared", "product_committed", "verified"]) {
      const fixture = await tempRoot("agentwheel-journal-provider-");
      const repo = await syncwheelProviderRepo(source, fixture, true);
      const bridgeSource = await readFile(join(process.cwd(), "test/fixtures/revision-provider-v1/syncwheel-fault-bridge.py"));
      const bridge = join(fixture, "bridge.py");
      await writeFile(bridge, bridgeSource, { mode: 0o700 });
      const provider = { kind: "command" as const, id: "syncwheel", protocolVersion: 1 as const, headLease: "path-scoped" as const,
        command: [bridge, source, phase, join(fixture, "faulted")], executableSha256: sha256(bridgeSource), trustBoundary: "entrypoint" as const };
      await mkdir(join(repo, ".agentwheel"), { recursive: true });
      await writeFile(workspaceConfigPath(repo), JSON.stringify({ schemaVersion: 4, mutationPolicy: {
        ...mutationPolicy(), revisioning: { ...mutationPolicy().revisioning, provider },
      } }));
      await git(repo, ["add", ".agentwheel/config.json"]);
      await git(repo, ["commit", "-m", "Configure journal provider"]);
      const expectedHead = (await git(repo, ["rev-parse", "HEAD"])).trim();
      const base = { protocolVersion: 1, operationId: `journal-${phase.replaceAll("_", "-")}`, repositoryRoot: repo,
        expectedHead, commandName: "agentwheel lock", reason: "Verify journal recovery", noCommit: false,
        paths: [{ path: "feature.txt", beforeSha256: null, afterSha256: sha256(Buffer.from("feature\n")) }] };
      await invokeRevisionProvider(provider, revisionProviderRequestSchema.parse({ ...base, action: "check", paths: [] }), { workspaceRoot: repo });
      await commitExternal(repo, "outside.txt", "outside\n");
      await writeFile(join(repo, "feature.txt"), "feature\n");
      const preflight = revisionProviderRequestSchema.parse({ ...base, action: "preflight" });
      if (phase === "prepared") await expect(invokeRevisionProvider(provider, preflight, { workspaceRoot: repo })).rejects.toThrow(/injected/);
      else {
        await invokeRevisionProvider(provider, preflight, { workspaceRoot: repo });
        await expect(invokeRevisionProvider(provider, revisionProviderRequestSchema.parse({ ...base, action: "finalize" }), { workspaceRoot: repo })).rejects.toThrow(/injected/);
      }
      const response = await invokeRevisionProvider(provider, revisionProviderRequestSchema.parse({ ...base, action: "recover" }), { workspaceRoot: repo });
      expect(response).toMatchObject({ status: "verified", draftStackId: null, controlCommitSha: null, published: false });
      expect(await git(repo, ["status", "--porcelain"])).toBe("");
      expect((await git(repo, ["show", "--format=", "--name-only", "HEAD"])).trim()).toBe("feature.txt");
    }
  }, 120_000);

  it("bounds command provider timeouts at ten minutes without changing the default", () => {
    const provider = {
      kind: "command",
      id: "bounded-command",
      command: [process.execPath],
      executableSha256: nodeExecutableSha256,
      trustBoundary: "entrypoint",
      protocolVersion: 1,
    };
    expect(revisionProviderConfigSchema.parse(provider)).toMatchObject({ timeoutMs: 30_000 });
    for (const timeoutMs of [100, 300_000, 600_000]) {
      expect(revisionProviderConfigSchema.parse({ ...provider, timeoutMs })).toMatchObject({ timeoutMs });
    }
    for (const timeoutMs of [99, 600_001, 600_000.5]) {
      expect(() => revisionProviderConfigSchema.parse({ ...provider, timeoutMs })).toThrow();
    }
  });

  it("keeps v1-v3 compatible while making mutationPolicy a strict v4-only field", () => {
    for (const schemaVersion of [1, 2, 3] as const) {
      expect(workspaceConfigSchema.parse({ schemaVersion }).schemaVersion).toBe(schemaVersion);
      expect(() => workspaceConfigSchema.parse({ schemaVersion, mutationPolicy: mutationPolicy() })).toThrow();
    }
    const parsed = workspaceConfigSchema.parse({ schemaVersion: 4, mutationPolicy: mutationPolicy() });
    expect(parsed.schemaVersion).toBe(4);
    expect(() => workspaceConfigSchema.parse({
      schemaVersion: 4,
      mutationPolicy: { ...mutationPolicy(), extra: true },
    })).toThrow();
  });

  it("parses canonical golden request/success/error fixtures and rejects product control paths", async () => {
    const fixtureRoot = join(process.cwd(), "test", "fixtures", "revision-provider-v1");
    expect(revisionProviderRequestSchema.parse(
      JSON.parse(await readFile(join(fixtureRoot, "check-request.json"), "utf8")),
    ).action).toBe("check");
    expect(revisionProviderResponseSchema.parse(
      JSON.parse(await readFile(join(fixtureRoot, "check-response.json"), "utf8")),
    ).status).toBe("ready");
    const request = revisionProviderRequestSchema.parse(JSON.parse(await readFile(join(fixtureRoot, "request-finalize.json"), "utf8")));
    expect(request.action).toBe("finalize");
    expect(revisionProviderResponseSchema.parse(
      JSON.parse(await readFile(join(fixtureRoot, "response-finalize.json"), "utf8")),
    ).ok).toBe(true);
    expect(revisionProviderErrorResponseSchema.parse(
      JSON.parse(await readFile(join(fixtureRoot, "response-finalize-error.json"), "utf8")),
    ).ok).toBe(false);
    for (const path of [".git", ".git/config", ".syncwheel/manifest.json", ".syncwheel/ledger/event.json"]) {
      expect(() => revisionPathSchema.parse({ path, beforeSha256: null, afterSha256: "a".repeat(64) })).toThrow();
    }
    expect(() => revisionProviderRequestSchema.parse({ ...request, unexpected: true })).toThrow();
    expect(() => revisionProviderRequestSchema.parse({ ...request, protocolVersion: 2 })).toThrow();
    expect(() => revisionProviderRequestSchema.parse({ ...request, operationId: "contains.dot" })).toThrow();
    const negativeVectors = JSON.parse(
      await readFile(join(fixtureRoot, "negative-request-vectors.json"), "utf8"),
    ) as Array<{ name: string; overrides: Record<string, unknown> }>;
    for (const vector of negativeVectors) {
      expect(
        () => revisionProviderRequestSchema.parse({ ...request, ...vector.overrides }),
        vector.name,
      ).toThrow();
    }
  });

  it("accepts exit 2 only as a strict structured command-provider rejection", async () => {
    const root = await tempRoot("agentwheel-provider-command-");
    const script = join(root, "reject.mjs");
    await writeFile(script, `let input=""; for await (const chunk of process.stdin) input+=chunk; const request=JSON.parse(input); process.stdout.write(JSON.stringify({protocolVersion:1,providerId:"command-test",action:request.action,operationId:request.operationId,ok:false,status:"rejected",error:"synthetic rejection"})); process.exitCode=2;\n`);
    await expect(invokeRevisionProvider({
      kind: "command",
      id: "command-test",
      command: [process.execPath, script],
      executableSha256: nodeExecutableSha256,
      trustBoundary: "entrypoint",
      protocolVersion: 1,
    }, checkRequest(root), { workspaceRoot: root })).rejects.toThrow(/synthetic rejection/);

    const hanging = join(root, "hang.mjs");
    await writeFile(hanging, "setInterval(() => {}, 1000);\n", "utf8");
    await expect(invokeRevisionProvider({
      kind: "command",
      id: "command-test",
      command: [process.execPath, hanging],
      executableSha256: nodeExecutableSha256,
      trustBoundary: "entrypoint",
      timeoutMs: 100,
      protocolVersion: 1,
    }, checkRequest(root), { workspaceRoot: root })).rejects.toThrow(/100ms execution timeout/i);

    await expect(invokeRevisionProvider({
      kind: "command",
      id: "command-test",
      command: ["node", script],
      executableSha256: nodeExecutableSha256,
      trustBoundary: "entrypoint",
      protocolVersion: 1,
    }, checkRequest(root), { workspaceRoot: root })).rejects.toThrow(/absolute normalized path/i);
    await expect(invokeRevisionProvider({
      kind: "command",
      id: "command-test",
      command: [process.execPath, script],
      executableSha256: "0".repeat(64),
      trustBoundary: "entrypoint",
      protocolVersion: 1,
    }, checkRequest(root), { workspaceRoot: root })).rejects.toThrow(/executable hash mismatch/i);
    expect(() => revisionProviderConfigSchema.parse({
      kind: "command",
      id: "command-test",
      command: [process.execPath, script],
      executableSha256: nodeExecutableSha256,
      protocolVersion: 1,
    })).toThrow(/trustBoundary/i);
    expect(() => revisionProviderConfigSchema.parse({
      kind: "module",
      id: "removed-module-provider",
      module: "/tmp/provider.mjs",
      sha256: "a".repeat(64),
      protocolVersion: 1,
    })).toThrow();
  });

  it("executes immutable verified bytes when the configured executable is rewritten in place", async () => {
    const root = await tempRoot("agentwheel-provider-substitution-");
    const executable = join(root, "provider");
    const providerScript = join(root, "provider.mjs");
    const source = readFileSync(process.execPath);
    await writeFile(providerScript, [
      "let input = '';",
      "for await (const chunk of process.stdin) input += chunk;",
      "const request = JSON.parse(input);",
      "process.stdout.write(JSON.stringify({ protocolVersion: 1, providerId: 'pinned-command', action: request.action, operationId: request.operationId, ok: true, status: 'ready' }));",
      "",
    ].join("\n"), "utf8");
    await writeFile(executable, source, { mode: 0o700 });
    const replacement = await readFile("/bin/false");

    await expect(invokeRevisionProvider({
      kind: "command",
      id: "pinned-command",
      command: [executable, providerScript],
      executableSha256: sha256(source),
      trustBoundary: "entrypoint",
      protocolVersion: 1,
    }, checkRequest(root), {
      workspaceRoot: root,
      afterCommandExecutablePinned: async () => writeFile(executable, replacement, { mode: 0o700 }),
    })).resolves.toMatchObject({ providerId: "pinned-command", status: "ready" });
    expect(sha256(await readFile(executable))).not.toBe(sha256(source));
  });

  it("kills the complete command-provider process group on timeout", async () => {
    const root = await tempRoot("agentwheel-provider-process-group-");
    const script = join(root, "spawn-grandchild.mjs");
    const marker = join(root, "grandchild-survived");
    await writeFile(script, [
      "import { spawn } from 'node:child_process';",
      "const marker = process.argv[2];",
      "const node = process.argv[3];",
      "spawn(node, ['-e', `setTimeout(() => require('node:fs').writeFileSync(process.argv[1], 'survived'), 350)`, marker], { stdio: 'ignore' });",
      "setInterval(() => {}, 1000);",
      "",
    ].join("\n"), "utf8");

    await expect(invokeRevisionProvider({
      kind: "command",
      id: "process-group-test",
      command: [process.execPath, script, marker, process.execPath],
      executableSha256: nodeExecutableSha256,
      trustBoundary: "entrypoint",
      timeoutMs: 100,
      protocolVersion: 1,
    }, checkRequest(root), { workspaceRoot: root })).rejects.toThrow(/100ms execution timeout/i);
    await new Promise((resolveWait) => setTimeout(resolveWait, 500));
    await expect(stat(marker)).rejects.toThrow();
  });

  it.skipIf(localSyncwheelSource === undefined)(
    "recovers idempotently through Agentwheel against real Syncwheel after every durable phase",
    async () => {
      const syncwheelSource = await snapshotSyncwheelSource(localSyncwheelSource!);
      const bridgeSource = await readFile(
        join(process.cwd(), "test", "fixtures", "revision-provider-v1", "syncwheel-fault-bridge.py"),
      );
      for (const phase of ["prepared", "product_committed", "stack_owned", "control_committed", "verified"]) {
        const fixtureRoot = await tempRoot(`agentwheel-syncwheel-${phase}-`);
        const repo = await syncwheelProviderRepo(syncwheelSource, fixtureRoot);
        const bridge = join(fixtureRoot, "syncwheel-fault-bridge.py");
        const marker = join(fixtureRoot, `${phase}.faulted`);
        await writeFile(bridge, bridgeSource, { mode: 0o700 });
        const provider = {
          kind: "command" as const,
          id: "syncwheel",
          command: [bridge, syncwheelSource, phase, marker],
          executableSha256: sha256(bridgeSource),
          trustBoundary: "entrypoint" as const,
          timeoutMs: 30_000,
          protocolVersion: 1 as const,
        };
        const expectedHead = (await git(repo, ["rev-parse", "HEAD"])).trim();
        const operationId = `agentwheel-syncwheel-${phase.replaceAll("_", "-")}`;
        const base = {
          protocolVersion: 1 as const,
          operationId,
          repositoryRoot: repo,
          expectedHead,
          commandName: "agentwheel install",
          reason: `Verify black-box recovery after Syncwheel phase ${phase}`,
          noCommit: false,
          paths: [{
            path: "feature.txt",
            beforeSha256: null,
            afterSha256: sha256(Buffer.from("feature\n")),
          }],
        };
        await expect(invokeRevisionProvider(provider, revisionProviderRequestSchema.parse({
          ...base,
          action: "check",
          paths: [],
        }), { workspaceRoot: repo })).resolves.toMatchObject({ status: "ready" });
        await writeFile(join(repo, "feature.txt"), "feature\n", "utf8");
        const preflight = revisionProviderRequestSchema.parse({ ...base, action: "preflight" });
        if (phase === "prepared") {
          await expect(invokeRevisionProvider(provider, preflight, { workspaceRoot: repo }))
            .rejects.toThrow(/injected Agentwheel black-box fault/);
        } else {
          await expect(invokeRevisionProvider(provider, preflight, { workspaceRoot: repo }))
            .resolves.toMatchObject({ status: "prepared" });
          await expect(invokeRevisionProvider(provider, revisionProviderRequestSchema.parse({
            ...base,
            action: "finalize",
          }), { workspaceRoot: repo })).rejects.toThrow(/injected Agentwheel black-box fault/);
        }

        await expect(invokeRevisionProvider(provider, preflight, { workspaceRoot: repo }))
          .resolves.toMatchObject({ status: "prepared" });
        const recover = revisionProviderRequestSchema.parse({ ...base, action: "recover" });
        const recovered = await invokeRevisionProvider(provider, recover, { workspaceRoot: repo });
        expect(recovered).toMatchObject({
          action: "recover",
          status: "verified",
          published: false,
          unmappedIntegrationCommits: [],
        });
        if (recovered.action !== "recover") throw new Error("Expected a terminal recover response.");
        expect(recovered.draftStackId).toBe(`agentwheel-${operationId}`);
        expect(recovered.draftBranch).toBe(`syncwheel/draft/agentwheel-${operationId}`);
        expect(recovered.draftTipSha).toMatch(/^[a-f0-9]{40}$/);
        await expect(invokeRevisionProvider(provider, recover, { workspaceRoot: repo }))
          .resolves.toEqual(recovered);
        expect(await git(repo, ["status", "--porcelain"])).toBe("");
      }
    },
    120_000,
  );

  it("fails closed on provider response correlation and action-specific statuses", async () => {
    const root = await tempRoot("agentwheel-provider-correlation-");
    const script = join(root, "emit.mjs");
    await writeFile(script, "process.stdout.write(process.argv[2]); process.exitCode = Number(process.argv[3]);\n", "utf8");
    const base = {
      protocolVersion: 1,
      providerId: "command-test",
      action: "check",
      operationId: "provider-check-1",
      ok: false,
      status: "rejected",
      error: "synthetic rejection",
    };
    for (const [override, message] of [
      [{ providerId: "wrong-provider" }, /provider id mismatch/i],
      [{ action: "preflight" }, /provider action mismatch/i],
      [{ operationId: "wrong-operation" }, /provider operation mismatch/i],
    ] as const) {
      await expect(invokeRevisionProvider({
        kind: "command",
        id: "command-test",
        command: [process.execPath, script, JSON.stringify({ ...base, ...override }), "2"],
        executableSha256: nodeExecutableSha256,
        trustBoundary: "entrypoint",
        protocolVersion: 1,
      }, checkRequest(root), { workspaceRoot: root })).rejects.toThrow(message);
    }

    await expect(invokeRevisionProvider({
      kind: "command",
      id: "command-test",
      command: [process.execPath, script, JSON.stringify({
        ...base,
        ok: true,
        status: "prepared",
        error: undefined,
      }), "0"],
      executableSha256: nodeExecutableSha256,
      trustBoundary: "entrypoint",
      protocolVersion: 1,
    }, checkRequest(root), { workspaceRoot: root })).rejects.toThrow(/invalid check status 'prepared'/i);
  });

  it("accepts every durable Syncwheel phase on idempotent preflight replay", async () => {
    const root = await tempRoot("agentwheel-provider-preflight-phases-");
    const script = join(root, "emit.mjs");
    await writeFile(script, "process.stdout.write(process.argv[2]);\n", "utf8");
    const request = revisionProviderRequestSchema.parse({ ...checkRequest(root), action: "preflight" });
    for (const status of ["prepared", "product_committed", "stack_owned", "control_committed", "verified"]) {
      const response = {
        protocolVersion: 1,
        providerId: "syncwheel",
        action: "preflight",
        operationId: request.operationId,
        ok: true,
        status,
      };
      await expect(invokeRevisionProvider({
        kind: "command",
        id: "syncwheel",
        command: [process.execPath, script, JSON.stringify(response)],
        executableSha256: nodeExecutableSha256,
        trustBoundary: "entrypoint",
        protocolVersion: 1,
      }, request, { workspaceRoot: root })).resolves.toMatchObject({ status });
    }
  });

  it("validates terminal provider semantics against the exact request and repository", async () => {
    const repo = await plainRepo();
    const script = join(await tempRoot("agentwheel-provider-semantics-"), "emit.mjs");
    await writeFile(script, "process.stdout.write(process.argv[2]);\n", "utf8");
    const head = (await git(repo, ["rev-parse", "HEAD"])).trim();
    const request = revisionProviderRequestSchema.parse({
      protocolVersion: 1,
      action: "finalize",
      operationId: "semantic-check-1",
      repositoryRoot: repo,
      expectedHead: head,
      commandName: "agentwheel install",
      reason: "Validate terminal response semantics",
      noCommit: true,
      paths: [],
    });
    const valid = {
      protocolVersion: 1,
      providerId: "semantic-provider",
      action: "finalize",
      operationId: request.operationId,
      ok: true,
      status: "revisioning-skipped",
      expectedHead: head,
      resultingHead: head,
      productCommitSha: null,
      draftStackId: null,
      draftBranch: null,
      draftTipSha: null,
      controlCommitSha: null,
      manifestDigest: null,
      unmappedIntegrationCommits: [],
      published: false,
    };
    const invoke = (response: Record<string, unknown>) => invokeRevisionProvider({
      kind: "command",
      id: "semantic-provider",
      command: [process.execPath, script, JSON.stringify(response)],
      executableSha256: nodeExecutableSha256,
      trustBoundary: "entrypoint",
      protocolVersion: 1,
    }, request, { workspaceRoot: repo });

    await expect(invoke(valid)).resolves.toMatchObject({ status: "revisioning-skipped" });
    await expect(invoke({ ...valid, expectedHead: "1".repeat(40) })).rejects.toThrow(/expectedHead mismatch/i);
    await expect(invoke({ ...valid, status: "verified" })).rejects.toThrow(/noCommit requires/i);
    await expect(invoke({ ...valid, unmappedIntegrationCommits: ["2".repeat(40)] })).rejects.toThrow(/unmapped integration/i);
    await expect(invoke({ ...valid, draftStackId: "partial" })).rejects.toThrow(/incomplete draft ownership/i);
    await expect(invoke({
      ...valid,
      draftStackId: "owned-stack",
      draftBranch: "syncwheel/draft/owned-stack",
      draftTipSha: head,
      controlCommitSha: head,
    })).rejects.toThrow(/without a manifest digest/i);
  });

  it("distinguishes a projected draft tip from the integration control commit", async () => {
    const repo = await plainRepo();
    const script = join(await tempRoot("agentwheel-provider-draft-tip-"), "emit.mjs");
    await writeFile(script, "process.stdout.write(process.argv[2]);\n", "utf8");
    const expectedHead = (await git(repo, ["rev-parse", "HEAD"])).trim();
    await writeFile(join(repo, "feature.txt"), "feature\n", "utf8");
    await git(repo, ["add", "feature.txt"]);
    await git(repo, ["commit", "-m", "product commit"]);
    const productCommitSha = (await git(repo, ["rev-parse", "HEAD"])).trim();
    const productTree = (await git(repo, ["rev-parse", `${productCommitSha}^{tree}`])).trim();
    const draftTipSha = (await git(repo, ["commit-tree", productTree, "-p", expectedHead, "-m", "projected draft"])).trim();
    const draftBranch = "syncwheel/draft/owned-stack";
    await git(repo, ["update-ref", `refs/heads/${draftBranch}`, draftTipSha]);
    await git(repo, ["commit", "--allow-empty", "-m", "integration control"]);
    const controlCommitSha = (await git(repo, ["rev-parse", "HEAD"])).trim();
    const request = revisionProviderRequestSchema.parse({
      protocolVersion: 1,
      action: "finalize",
      operationId: "draft-tip-check-1",
      repositoryRoot: repo,
      expectedHead,
      commandName: "agentwheel install",
      reason: "Validate independent projected draft and integration ownership",
      noCommit: false,
      paths: [{
        path: "feature.txt",
        beforeSha256: null,
        afterSha256: sha256(Buffer.from("feature\n")),
      }],
    });
    const response = {
      protocolVersion: 1,
      providerId: "semantic-provider",
      action: "finalize",
      operationId: request.operationId,
      ok: true,
      status: "verified",
      expectedHead,
      resultingHead: controlCommitSha,
      productCommitSha,
      draftStackId: "owned-stack",
      draftBranch,
      draftTipSha,
      controlCommitSha,
      manifestDigest: "a".repeat(64),
      unmappedIntegrationCommits: [],
      published: false,
    };
    const invoke = (candidate: Record<string, unknown>) => invokeRevisionProvider({
      kind: "command",
      id: "semantic-provider",
      command: [process.execPath, script, JSON.stringify(candidate)],
      executableSha256: nodeExecutableSha256,
      trustBoundary: "entrypoint",
      protocolVersion: 1,
    }, request, { workspaceRoot: repo });

    await expect(invoke(response)).resolves.toMatchObject({ draftTipSha, controlCommitSha });
    await expect(invoke({ ...response, draftTipSha: "1".repeat(40) })).rejects.toThrow(/not draft tip/i);
    await expect(invoke({ ...response, draftTipSha: null })).rejects.toThrow(/incomplete draft ownership/i);
  });

  it("fails an anticipated dirty path before handler side effects but preserves unrelated dirt", async () => {
    const { repo, globalRoot } = await governedRepo();
    const configPath = workspaceConfigPath(repo);
    await writeFile(configPath, `${(await readFile(configPath, "utf8")).trim()}\n `, "utf8");
    const marker = join(repo, "handler-ran");
    await expect(GovernedMutation.begin({
      workspaceRoot: repo,
      globalRoot,
      commandName: "agentwheel add",
      reason: "Test dirty intended path refusal",
      anticipatedPaths: [configPath],
    })).rejects.toThrow(/already dirty/i);
    await expect(stat(marker)).rejects.toThrow();

    await git(repo, ["checkout", "--", ".agentwheel/config.json"]);
    await writeFile(join(repo, "notes.txt"), "unrelated dirty\n", "utf8");
    const mutation = await GovernedMutation.begin({
      workspaceRoot: repo,
      globalRoot,
      commandName: "agentwheel add",
      reason: "Commit only the exact desired-state path",
      anticipatedPaths: [configPath],
    });
    expect(mutation).toBeTruthy();
    await changeWorkspaceConfig(repo);
    const receipt = await mutation!.complete();
    expect(receipt.status).toBe("succeeded");
    expect((await git(repo, ["show", "--name-only", "--format=", "HEAD"])).trim()).toBe(".agentwheel/config.json");
    expect(await readFile(join(repo, "notes.txt"), "utf8")).toBe("unrelated dirty\n");
    expect(await git(repo, ["status", "--short"])).toContain("notes.txt");
  });

  it("allows an install plan whose declared path does not overlap unrelated dirt", async () => {
    const { repo, globalRoot } = await governedRepo();
    const graphLockPath = join(repo, ".agentwheel", "locks", "install.graph-lock.json");
    await writeFile(join(repo, "notes.txt"), "unrelated dirty\n", "utf8");

    const mutation = await GovernedMutation.begin({
      workspaceRoot: repo,
      globalRoot,
      commandName: "agentwheel install",
      reason: "Allow unrelated dirt outside the declared install plan",
      requireCleanWorkingTree: requiresCleanMutationPreflight("install"),
    });
    expect(mutation).toBeTruthy();
    expect(() => declareMutationPath(graphLockPath)).not.toThrow();
    await mutation!.fail(new Error("test cleanup"));
  });

  it("refuses an install when a declared plan path overlaps existing dirt", async () => {
    const { repo, globalRoot } = await governedRepo();
    const graphLockPath = join(repo, ".agentwheel", "locks", "install.graph-lock.json");
    await mkdir(join(repo, ".agentwheel", "locks"), { recursive: true });
    await writeFile(graphLockPath, "{\"version\":1}\n", "utf8");
    await git(repo, ["add", "-f", ".agentwheel/locks/install.graph-lock.json"]);
    await git(repo, ["commit", "-m", "add graph lock"]);
    await writeFile(graphLockPath, "{\"version\":1,\"dirty\":true}\n", "utf8");

    const mutation = await GovernedMutation.begin({
      workspaceRoot: repo,
      globalRoot,
      commandName: "agentwheel install",
      reason: "Refuse a dirty dynamically planned install path",
      requireCleanWorkingTree: false,
    });
    let runtimeSideEffects = 0;
    let declarationError: unknown;
    try {
      declareMutationPath(graphLockPath);
      runtimeSideEffects += 1;
    } catch (error) {
      declarationError = error;
    }
    expect(declarationError).toBeInstanceOf(Error);
    expect((declarationError as Error).message).toMatch(/already dirty.*install\.graph-lock\.json/i);
    expect(runtimeSideEffects).toBe(0);
    await mutation!.fail(declarationError);
    expect(requiresCleanMutationPreflight("add")).toBe(false);
  });

  it("reports only declared dirty path conflicts, not unrelated dirty files", async () => {
    const { repo, globalRoot } = await governedRepo();
    const graphLockPath = join(repo, ".agentwheel", "locks", "install.graph-lock.json");
    const configPath = workspaceConfigPath(repo);
    await mkdir(join(repo, ".agentwheel", "locks"), { recursive: true });
    await writeFile(graphLockPath, "{\"version\":1}\n", "utf8");
    await git(repo, ["add", "-f", ".agentwheel/locks/install.graph-lock.json"]);
    await git(repo, ["commit", "-m", "add graph lock"]);
    await writeFile(graphLockPath, "{\"version\":1,\"dirty\":true}\n", "utf8");
    await writeFile(configPath, `${(await readFile(configPath, "utf8")).trim()}\n `, "utf8");
    await writeFile(join(repo, "notes.txt"), "unrelated dirty\n", "utf8");

    let precheckError: unknown;
    try {
      await GovernedMutation.begin({
        workspaceRoot: repo,
        globalRoot,
        commandName: "agentwheel install",
        reason: "Report only dirty paths declared by the install plan",
        anticipatedPaths: [graphLockPath, configPath],
        requireCleanWorkingTree: requiresCleanMutationPreflight("install"),
      });
    } catch (error) {
      precheckError = error;
    }
    expect(precheckError).toBeInstanceOf(Error);
    const message = (precheckError as Error).message;
    expect(message).toContain(".agentwheel/config.json");
    expect(message).toContain(".agentwheel/locks/install.graph-lock.json");
    expect(message).not.toContain("notes.txt");
    expect(message).toMatch(/Owner unknown.*Inspect the Agent Mesh session graph.*do not remove the safety block/i);
  });

  it("reports a dynamically declared dirty path without unrelated dirt", async () => {
    const { repo, globalRoot } = await governedRepo();
    const graphLockPath = join(repo, ".agentwheel", "locks", "install.graph-lock.json");
    await mkdir(join(repo, ".agentwheel", "locks"), { recursive: true });
    await writeFile(graphLockPath, "{\"version\":1}\n", "utf8");
    await git(repo, ["add", "-f", ".agentwheel/locks/install.graph-lock.json"]);
    await git(repo, ["commit", "-m", "add graph lock"]);
    await writeFile(graphLockPath, "{\"version\":1,\"dirty\":true}\n", "utf8");
    await writeFile(join(repo, "notes.txt"), "unrelated dirty\n", "utf8");

    const mutation = await GovernedMutation.begin({
      workspaceRoot: repo,
      globalRoot,
      commandName: "agentwheel install",
      reason: "Report a dynamically declared dirty install path",
      requireCleanWorkingTree: false,
    });
    let declarationError: unknown;
    try {
      declareMutationPath(graphLockPath);
    } catch (error) {
      declarationError = error;
    }
    expect(declarationError).toBeInstanceOf(Error);
    const message = (declarationError as Error).message;
    expect(message).toContain(".agentwheel/locks/install.graph-lock.json");
    expect(message).not.toContain("notes.txt");
    expect(message).toMatch(/Owner unknown.*Inspect the Agent Mesh session graph.*do not remove the safety block/i);
    await mutation!.fail(declarationError);
  });

  it("turns a rejecting Git hook into commit-pending and finalizes idempotently without rerunning the handler", async () => {
    const { repo, globalRoot, stateRoot } = await governedRepo();
    const hook = join(repo, ".git", "hooks", "pre-commit");
    await writeFile(hook, "#!/bin/sh\nexit 1\n", "utf8");
    await chmod(hook, 0o755);
    const before = await git(repo, ["rev-parse", "HEAD"]);
    let handlerRuns = 0;
    const mutation = await GovernedMutation.begin({
      workspaceRoot: repo,
      globalRoot,
      commandName: "agentwheel add",
      operationId: "hook-retry-1",
      reason: "Exercise retryable hook refusal",
      anticipatedPaths: [workspaceConfigPath(repo)],
    });
    handlerRuns += 1;
    await changeWorkspaceConfig(repo);
    await expect(mutation!.complete()).rejects.toThrow(/commit-pending/i);
    expect((await git(repo, ["rev-parse", "HEAD"])).trim()).toBe(before.trim());
    expect((await readMutationReceipt("hook-retry-1")).status).toBe("commit-pending");

    await rm(hook);
    process.env.AGENTWHEEL_MUTATION_STATE_ROOT = stateRoot;
    const recovered = await resumeMutation("hook-retry-1", "finalize");
    expect(recovered.status).toBe("succeeded");
    expect(handlerRuns).toBe(1);
    expect((await git(repo, ["rev-parse", "HEAD"])).trim()).not.toBe(before.trim());
  });

  const concurrentPinCases = [
    "no confirmation", "confirmed", "wrong SHA", "abbreviated SHA", "no journal", "truncated journal",
    "changed journal bytes", "unwritten proof", "directory at proof path", "declared config",
    "another config field", "another file", "formatting only", "incompatible merge parent",
    "another pin commit", "no config change", "ordinary mutation", "root lock", "changed unchanged-lock",
    "provider failure after confirmation", "confirmed with a resolved runtime journal",
  ] as const;
  const retryActions = ["finalize", "recover"] as const;

  it.each(retryActions.flatMap((action) => concurrentPinCases.map((kind) => ({ action, kind }))))(
    "requires a valid concurrent pin confirmation ($action, $kind)", async ({ action, kind }) => {
      const { repo, globalRoot, stateRoot } = await pathScopedRepo();
      const configPath = workspaceConfigPath(repo);
      const config = JSON.parse(await readFile(configPath, "utf8"));
      // The lock uses the pinned package. The operator owns the judgment about the pin.
      const source = "github:example/tools";
      config.packages = [{ name: "tools", source, driver: "git", mode: "pinned", requestedRef: "1".repeat(40) }];
      await commitExternal(repo, ".agentwheel/config.json", JSON.stringify(config));

      const profile = "profiles/example";
      const inProfile = kind !== "root lock" && kind !== "ordinary mutation";
      const path = inProfile ? `${profile}/.agentwheel/locks/profile.graph-lock.json`
        : kind === "root lock" ? ".agentwheel/locks/root.graph-lock.json" : "notes.txt";
      if (inProfile) {
        await commitExternal(repo, `${profile}/.agentwheel/config.json`,
          JSON.stringify({ schemaVersion: 4, mutationPolicy: config.mutationPolicy }));
      }
      const lock = emptyGraphLock("example");
      lock.canonical.nodes.push({
        id: "tools", name: "tools", version: "1.0.0", source, normalizedSource: source, driver: "git",
        mode: "pinned", sourceHash: "a".repeat(64), requiredBy: [], selected: ["skills/example"],
      });
      const before = JSON.stringify(emptyGraphLock("original"));
      const after = JSON.stringify(lock);
      const anticipatedPaths = [join(repo, path)];
      const declaresConfig = kind === "declared config" || kind === "truncated journal";
      if (declaresConfig) anticipatedPaths.push(configPath);
      const unchanged = `${profile}/.agentwheel/locks/unchanged.graph-lock.json`;
      if (kind === "changed unchanged-lock") {
        await commitExternal(repo, unchanged, before);
        anticipatedPaths.push(join(repo, unchanged));
      }
      await commitExternal(repo, path, before);
      const originalHead = (await git(repo, ["rev-parse", "HEAD"])).trim();

      const mutation = await GovernedMutation.begin({
        workspaceRoot: inProfile ? join(repo, profile) : repo,
        globalRoot,
        commandName: kind === "ordinary mutation" ? "agentwheel add" : "agentwheel install",
        reason: "Revise graph lock",
        anticipatedPaths,
      });
      if (kind === "confirmed with a resolved runtime journal") {
        await mutation!.transitionRuntimeJournal({
          path: join(globalRoot, "runtime-journal.json"),
          transport: "local",
          transportDescription: "local",
          journalDigest: "a".repeat(64),
        }, "resolved");
      }
      await writeFile(join(repo, path), after);
      const proofPath = join(stateRoot, "declarations", `${mutation!.operationId}.proof.json`);
      if (kind === "unwritten proof") failedProofRenamePath = proofPath;
      if (kind === "directory at proof path") await mkdir(proofPath);
      const hook = join(repo, ".git", "hooks", "pre-commit");
      await writeFile(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      await expect(mutation!.complete()).rejects.toThrow(/commit-pending.*pre-commit/i);
      const pending = await readMutationReceipt(mutation!.operationId);
      expect(pending.status).toBe("commit-pending");
      expect(pending.paths).toEqual([{ path, beforeSha256: sha256(Buffer.from(before)), afterSha256: sha256(Buffer.from(after)) }]);
      await rm(hook);

      if (kind === "unwritten proof") expect(await pathExists(proofPath)).toBe(false);
      const journalPath = join(stateRoot, "declarations", `${pending.operationId}.jsonl`);
      if (kind === "no journal") await rm(journalPath);
      if (kind === "truncated journal") {
        await writeFile(journalPath, `${JSON.stringify({ path })}\n`);
      }
      if (kind === "changed journal bytes") {
        // A duplicate record keeps the same declared path set but changes the original journal.
        appendFileSync(journalPath, `${JSON.stringify({ path })}\n`);
      }

      const pinned = structuredClone(config);
      pinned.packages[0].requestedRef = "2".repeat(40);
      if (kind === "another config field") pinned.bootstrapSkills = !config.bootstrapSkills;
      if (kind === "incompatible merge parent") {
        await git(repo, ["switch", "-c", "side"]);
        const changedPolicy = structuredClone(config);
        changedPolicy.mutationPolicy.reason = "optional";
        await commitExternal(repo, ".agentwheel/config.json", JSON.stringify(changedPolicy));
        await git(repo, ["switch", "main"]);
        await git(repo, ["merge", "--no-commit", "--no-ff", "-s", "ours", "side"]);
      }
      const pinnedBytes = kind === "formatting only" ? JSON.stringify(config, null, 2) : JSON.stringify(pinned);
      if (kind === "another file") {
        await writeFile(join(repo, "other.txt"), "also changed\n");
        await git(repo, ["add", "other.txt"]);
      }
      if (kind !== "no config change") await commitExternal(repo, ".agentwheel/config.json", pinnedBytes);
      const pinCommit = (await git(repo, ["rev-parse", "HEAD"])).trim();
      if (kind === "another pin commit") {
        pinned.packages[0].requestedRef = "3".repeat(40);
        await commitExternal(repo, ".agentwheel/config.json", JSON.stringify(pinned));
      }
      if (kind === "changed unchanged-lock") await commitExternal(repo, unchanged, JSON.stringify(emptyGraphLock("changed")));
      const head = (await git(repo, ["rev-parse", "HEAD"])).trim();
      const configBeforeRetry = await readFile(configPath, "utf8");
      const fetchRepository = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network request"));
      const retry = (sha?: string) => resumeMutation(pending.operationId, action, { acceptConcurrentPin: sha });

      const hint = `--accept-concurrent-pin ${pinCommit}`;
      const errors = {
        "no confirmation": new RegExp(`overlaps protected paths in intervening commit ${pinCommit}`),
        "wrong SHA": new RegExp(hint),
        "abbreviated SHA": /full 40-character/,
        "no journal": /complete declaration journal/,
        "truncated journal": /complete declaration journal/,
        "changed journal bytes": /complete declaration journal/,
        "unwritten proof": /persisted declaration proof/,
        "directory at proof path": /persisted declaration proof/,
        "declared config": /config\.json.*declared it/,
        "another config field": /overlaps protected path/,
        "another file": /overlaps protected path/,
        "formatting only": /overlaps protected path/,
        "incompatible merge parent": new RegExp(`overlaps protected path.*${pinCommit}`),
        "another pin commit": new RegExp(`overlaps protected path.*${head}`),
        "no config change": /did not match a concurrent pin/,
        "ordinary mutation": /requires a pending profile graph-lock mutation/,
        "root lock": /requires a pending profile graph-lock mutation/,
        "changed unchanged-lock": /overlaps protected path/,
      };
      if (kind !== "confirmed" && kind !== "provider failure after confirmation"
        && kind !== "confirmed with a resolved runtime journal") {
        const supplied = kind === "no confirmation" ? undefined : kind === "wrong SHA" ? originalHead
          : kind === "abbreviated SHA" ? pinCommit.slice(0, 7) : pinCommit;
        await expect(retry(supplied)).rejects.toThrow(errors[kind]);
        const rejected = await readMutationReceipt(pending.operationId);
        expect(rejected.status).toBe("commit-pending");
        expect(rejected.concurrentPinAcceptances).toBeUndefined();
        expect((await git(repo, ["rev-parse", "HEAD"])).trim()).toBe(head);
        expect(await readFile(configPath, "utf8")).toBe(configBeforeRetry);
        expect(await readFile(join(repo, path), "utf8")).toBe(after);
        expect(fetchRepository).not.toHaveBeenCalled();
        return;
      }

      let previousAcceptance;
      if (kind === "provider failure after confirmation") {
        await writeFile(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
        await expect(retry(pinCommit)).rejects.toThrow(/pre-commit/i);
        previousAcceptance = (await readMutationReceipt(pending.operationId)).concurrentPinAcceptances;
        expect(previousAcceptance).toHaveLength(1);
        await rm(hook);
        await expect(retry()).rejects.toThrow(errors["no confirmation"]);
      }
      const recovered = await retry(pinCommit);
      expect(recovered.status).toBe("succeeded");
      expect(recovered.expectedHead).toBe(pending.expectedHead);
      expect(recovered.provider).toEqual(pending.provider);
      expect(recovered.paths).toEqual(pending.paths);
      expect(recovered.concurrentPinAcceptances).toEqual([{
        commitSha: pinCommit, path: ".agentwheel/config.json", acceptedAt: expect.any(String),
      }]);
      expect(new Date(recovered.concurrentPinAcceptances![0]!.acceptedAt).toISOString())
        .toBe(recovered.concurrentPinAcceptances![0]!.acceptedAt);
      expect((await readMutationReceipt(pending.operationId)).concurrentPinAcceptances).toEqual(recovered.concurrentPinAcceptances);
      if (previousAcceptance) expect(recovered.concurrentPinAcceptances).toEqual(previousAcceptance);
      expect((await git(repo, ["rev-parse", "HEAD^"])).trim()).toBe(pinCommit);
      expect((await git(repo, ["diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"])).trim()).toBe(path);
      expect(await readFile(configPath, "utf8")).toBe(configBeforeRetry);
      expect(await readFile(join(repo, path), "utf8")).toBe(after);
      expect(await git(repo, ["status", "--porcelain"])).toBe("");
      expect(fetchRepository).not.toHaveBeenCalled();
    },
  );

  it("preserves structured terminal provider rejection fields in a commit-pending receipt", async () => {
    const { repo, globalRoot } = await governedRepo();
    const providerRoot = await tempRoot("agentwheel-rejection-receipt-");
    const script = join(providerRoot, "provider.mjs");
    await writeFile(script, `
let input = "";
for await (const chunk of process.stdin) input += chunk;
const request = JSON.parse(input);
const base = {protocolVersion: 1, providerId: "rejecting-provider", action: request.action, operationId: request.operationId};
if (request.action === "check") process.stdout.write(JSON.stringify({...base, ok: true, status: "ready"}));
else if (request.action === "preflight") process.stdout.write(JSON.stringify({...base, ok: true, status: "prepared"}));
else {
  process.stdout.write(JSON.stringify({...base, ok: false, status: "rejected", error: "synthetic finalize rejection", expectedHead: request.expectedHead, resultingHead: null, productCommitSha: null, draftStackId: "reserved-stack", draftBranch: "syncwheel/draft/reserved-stack", draftTipSha: "4444444444444444444444444444444444444444", controlCommitSha: null, manifestDigest: null, unmappedIntegrationCommits: [], published: false}));
  process.exitCode = 2;
}
`, "utf8");
    const configPath = workspaceConfigPath(repo);
    const config = JSON.parse(await readFile(configPath, "utf8"));
    config.mutationPolicy.revisioning.provider = {
      kind: "command",
      id: "rejecting-provider",
      command: [process.execPath, script],
      executableSha256: nodeExecutableSha256,
      trustBoundary: "entrypoint",
      protocolVersion: 1,
    };
    await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
    await git(repo, ["add", ".agentwheel/config.json"]);
    await git(repo, ["commit", "-m", "configure rejecting provider"]);

    const mutation = await GovernedMutation.begin({
      workspaceRoot: repo,
      globalRoot,
      commandName: "agentwheel add",
      operationId: "structured-rejection-1",
      reason: "Preserve recovery coordinates from a provider rejection",
      anticipatedPaths: [configPath],
    });
    await changeWorkspaceConfig(repo);
    await expect(mutation!.complete()).rejects.toThrow(/commit-pending/i);
    const receipt = await readMutationReceipt("structured-rejection-1");
    expect(receipt.providerResponse).toMatchObject({
      ok: false,
      action: "finalize",
      expectedHead: expect.stringMatching(/^[a-f0-9]{40}$/),
      resultingHead: null,
      draftStackId: "reserved-stack",
      draftTipSha: "4".repeat(40),
      published: false,
    });
  });

  it("preflights/finalizes noCommit without moving HEAD and refuses failed partial handlers", async () => {
    const { repo, globalRoot } = await governedRepo();
    const before = (await git(repo, ["rev-parse", "HEAD"])).trim();
    const skipped = await GovernedMutation.begin({
      workspaceRoot: repo,
      globalRoot,
      commandName: "agentwheel add",
      operationId: "no-commit-1",
      reason: "Apply with audited no-commit override",
      noCommit: true,
      anticipatedPaths: [workspaceConfigPath(repo)],
    });
    await changeWorkspaceConfig(repo);
    expect((await skipped!.complete()).status).toBe("revisioning-skipped");
    expect((await git(repo, ["rev-parse", "HEAD"])).trim()).toBe(before);

    await git(repo, ["checkout", "--", ".agentwheel/config.json"]);
    const partial = await GovernedMutation.begin({
      workspaceRoot: repo,
      globalRoot,
      commandName: "agentwheel add",
      operationId: "partial-1",
      reason: "Simulate handler failure",
      anticipatedPaths: [workspaceConfigPath(repo)],
    });
    await changeWorkspaceConfig(repo);
    await partial!.fail(new Error("synthetic handler failure"));
    expect((await readMutationReceipt("partial-1")).status).toBe("partial");
    await expect(resumeMutation("partial-1", "recover")).rejects.toThrow(/refused|partial/i);
    expect((await git(repo, ["rev-parse", "HEAD"])).trim()).toBe(before);
  });

  it.each([false, true])("recovers a receipt-bound journal after a post-copy crash (pathScoped=%s)", async (pathScoped) => {
    const { repo, globalRoot } = await (pathScoped ? pathScopedRepo() : governedRepo());
    const sourceRoot = await tempRoot("agentwheel-crash-source-");
    const runtimeRoot = await tempRoot("agentwheel-crash-runtime-");
    const sourcePath = join(sourceRoot, "rule.md");
    await writeFile(sourcePath, "recovered runtime rule\n", "utf8");
    const adapter: AdapterConfig = {
      name: "crash-test",
      targets: { rules: { local: { enabled: true, dest: ".runtime/rules" } } },
    };
    const artifact: DesiredArtifact = {
      type: "rules",
      name: "rule.md",
      sourcePath,
      stagedPath: sourcePath,
      relativePath: "rules/rule.md",
      kind: "file",
      hash: await hashPath(sourcePath),
      channel: "managed",
      meta: {
        logicalSelector: "rules/rule.md",
        dependencyRole: "root",
        owners: ["crash-test"],
      },
    };
    const plan = await createCombinedInstallPlan([artifact], adapter, runtimeRoot);
    const graphLockPath = join(repo, ".agentwheel", "locks", "crash.graph-lock.json");
    const graphLock = emptyGraphLock("crash-test");
    const crashingTransport: TargetTransport = {
      ...localTransport,
      async atomicCopy(source, destination, kind) {
        await localTransport.atomicCopy(source, destination, kind);
        throw new Error("injected post-copy crash");
      },
    };
    const mutation = await GovernedMutation.begin({
      workspaceRoot: repo,
      globalRoot,
      commandName: "agentwheel install",
      operationId: "runtime-crash-1",
      reason: "Recover a verified interrupted runtime install",
      anticipatedPaths: [graphLockPath],
    });
    let crash: unknown;
    try {
      await applyCombinedInstallPlan(plan, {
        transport: crashingTransport,
        graphLockDigest: "crash-lock-digest",
        graphLock: { path: graphLockPath, lock: graphLock },
      });
    } catch (error) {
      crash = error;
      await mutation!.fail(error);
    }
    expect(String(crash)).toContain("injected post-copy crash");
    const interrupted = await readMutationReceipt("runtime-crash-1");
    expect(interrupted.status).toBe("partial");
    expect(interrupted.runtimeJournals).toEqual([{
      path: applyJournalPath(runtimeRoot, adapter.name, { installationType: "local" }),
      status: "pending",
      transport: "local",
      transportDescription: "local filesystem",
      journalDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
    }]);
    expect(await readFile(join(runtimeRoot, ".runtime", "rules", "rule.md"), "utf8")).toBe("recovered runtime rule\n");

    if (pathScoped) await commitExternal(repo, "outside.txt", "outside\n");
    const recovered = await recoverMutationRuntime("runtime-crash-1");
    expect(recovered.status).toBe("succeeded");
    expect(recovered.runtimeJournals[0]?.status).toBe("resolved");
    expect(await pathExists(applyJournalPath(runtimeRoot, adapter.name, { installationType: "local" }))).toBe(false);
    expect((await git(repo, ["show", "--name-only", "--format=", "HEAD"])).trim()).toBe(
      ".agentwheel/locks/crash.graph-lock.json",
    );
  });

  it("recovers local runtime journals when durable journaling is required but Git revisioning is off", async () => {
    const { repo, globalRoot } = await governedRepo();
    const configPath = workspaceConfigPath(repo);
    const config = JSON.parse(await readFile(configPath, "utf8"));
    config.mutationPolicy = {
      reason: "required",
      journal: "required",
      revisioning: { mode: "off" },
    };
    await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
    await git(repo, ["add", ".agentwheel/config.json"]);
    await git(repo, ["commit", "-m", "journal-only policy"]);
    const expectedHead = (await git(repo, ["rev-parse", "HEAD"])).trim();
    const fixture = await runtimePlanFixture("journal-only-recovery");
    const graphLockPath = join(repo, ".agentwheel", "locks", "journal-only.graph-lock.json");
    let injected = false;
    const crashingTransport: TargetTransport = {
      ...localTransport,
      async atomicCopy(source, destination, kind) {
        await localTransport.atomicCopy(source, destination, kind);
        if (!injected) {
          injected = true;
          throw new Error("injected journal-only runtime crash");
        }
      },
    };
    const mutation = await GovernedMutation.begin({
      workspaceRoot: repo,
      globalRoot,
      commandName: "agentwheel install",
      operationId: "journal-only-recovery",
      reason: "Recover local runtime state without creating a Git revision",
      anticipatedPaths: [graphLockPath],
    });
    try {
      await applyCombinedInstallPlan(fixture.plan, {
        transport: crashingTransport,
        graphLockDigest: "journal-only-digest",
        graphLock: { path: graphLockPath, lock: emptyGraphLock("journal-only") },
      });
      throw new Error("expected injected journal-only crash");
    } catch (error) {
      await mutation!.fail(error);
    }

    const recovered = await recoverMutationRuntime("journal-only-recovery");
    expect(recovered.status).toBe("succeeded");
    expect(recovered.revisionMode).toBe("off");
    expect(recovered.runtimeJournals[0]?.status).toBe("resolved");
    expect((await git(repo, ["rev-parse", "HEAD"])).trim()).toBe(expectedHead);
    expect(await pathExists(graphLockPath)).toBe(true);
    expect((await git(repo, ["status", "--short"]))).toContain("?? .agentwheel/locks/");
  });

  it("recovers receipt-linked runtime-only stale ownership removal without requiring a Git delta", async () => {
    const { repo, globalRoot } = await governedRepo();
    const beforeHead = (await git(repo, ["rev-parse", "HEAD"])).trim();
    const runtimeRoot = await tempRoot("agentwheel-retire-runtime-");
    const fromRoot = await tempRoot("agentwheel-retire-source-owner-");
    const fleetRoot = await tempRoot("agentwheel-retire-fleet-owner-");
    const sourceStateKey = "codex.user.legacy";
    const destinationStateKey = "codex.user.fleet-delivery.fixture";
    const runtimePath = join(runtimeRoot, "managed.json");
    await writeFile(runtimePath, "managed\n", "utf8");
    const artifactHash = await hashPath(runtimePath);
    const manifestEntry = (workspaceOwner: string) => ({
      path: "managed.json",
      artifactType: "settings" as const,
      artifactName: "managed.json",
      installName: "managed.json",
      logicalSelector: "settings/managed.json",
      kind: "file" as const,
      hash: artifactHash,
      sourceHash: artifactHash,
      updatedAt: "2026-08-31T00:00:00.000Z",
      channel: "managed" as const,
      dependencyRole: "root" as const,
      owners: ["managed.json"],
      refCount: 1,
      workspaceOwner,
    });
    const manifest = (stateKey: string, entry: ReturnType<typeof manifestEntry>) => ({
      version: 2 as const,
      adapter: "codex",
      installationType: "user",
      stateKey,
      targetRoot: runtimeRoot,
      generatedAt: "2026-08-31T00:00:00.000Z",
      revision: "pending-retire-fixture",
      legacy: false as const,
      entries: [entry],
    });
    await writeInstallManifest(manifest(sourceStateKey, manifestEntry(workspaceOwnerForRoot(fromRoot))));
    await writeInstallManifest(manifest(destinationStateKey, manifestEntry(workspaceOwnerForRoot(fleetRoot, "delivery"))));
    const request = {
      targetRoot: runtimeRoot,
      adapter: "codex",
      installationType: "user",
      sourceStateKey,
      destinationStateKey,
      fromWorkspaceRoot: fromRoot,
      toWorkspaceRoot: fleetRoot,
      toFleetId: "delivery",
    };
    const plan = await planRetireStaleOwnership(request);
    const sourceManifestPath = installManifestPath(runtimeRoot, "codex", { installationType: "user", stateKey: sourceStateKey });
    const destinationManifestPath = installManifestPath(runtimeRoot, "codex", { installationType: "user", stateKey: destinationStateKey });
    const destinationBefore = await readFile(destinationManifestPath);
    let injected = false;
    const crashingTransport: TargetTransport = {
      ...localTransport,
      rm: async (path) => {
        await localTransport.rm(path);
        if (!injected && path === sourceManifestPath) {
          injected = true;
          throw new Error("injected receipt-linked manifest removal crash");
        }
      },
    };
    const mutation = await GovernedMutation.begin({
      workspaceRoot: repo,
      globalRoot,
      commandName: "agentwheel ownership retire-stale",
      operationId: "retire-stale-runtime-only",
      reason: "Recover exact stale manifest ownership without a repository delta",
      requireCleanWorkingTree: true,
    });
    try {
      await applyRetireStaleOwnership({
        ...request,
        planDigest: plan.planDigest,
        expectedSourceRevision: plan.source.revision,
        expectedDestinationRevision: plan.destination.revision,
        expectedInventoryRevision: plan.manifestInventoryRevision,
        transport: crashingTransport,
      });
      throw new Error("expected retirement crash");
    } catch (error) {
      await mutation!.fail(error);
    }
    const partial = await readMutationReceipt("retire-stale-runtime-only");
    expect(partial.status).toBe("partial");
    expect(partial.runtimeJournals).toEqual([expect.objectContaining({
      path: applyJournalPath(runtimeRoot, "codex", { installationType: "user", stateKey: sourceStateKey }),
      status: "pending",
      journalDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
    })]);
    const recovered = await recoverMutationRuntime("retire-stale-runtime-only");
    expect(recovered.status).toBe("no-repository-delta");
    expect(recovered.runtimeJournals[0]?.status).toBe("resolved");
    expect((await git(repo, ["rev-parse", "HEAD"])).trim()).toBe(beforeHead);
    await expect(stat(sourceManifestPath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(destinationManifestPath)).toEqual(destinationBefore);
    expect(await readFile(runtimePath, "utf8")).toBe("managed\n");
  });

  it.each([
    { status: "closed-unapplied", digest: "a".repeat(64), valid: true },
    { status: "closed-unapplied", digest: undefined, valid: true },
    { status: "closed-unapplied", digest: "invalid", valid: false },
    { status: "succeeded", digest: "a".repeat(64), valid: false },
  ])("validates the closure plan digest when listing receipts ($status, digest=$digest)", async ({ status, digest, valid }) => {
    const stateRoot = await tempRoot("agentwheel-receipt-state-");
    process.env.AGENTWHEEL_MUTATION_STATE_ROOT = stateRoot;
    const receipt = {
      version: 1,
      revision: 2,
      operationId: "closed-unapplied-1",
      commandName: "agentwheel ownership retire-stale",
      reason: "Synthetic receipt for an unapplied retirement",
      noCommit: false,
      workspaceRoot: stateRoot,
      repositoryRoot: null,
      expectedHead: null,
      expectedManifestDigest: null,
      revisionMode: "off",
      provider: null,
      preexistingPaths: [],
      paths: [],
      runtimeJournals: [],
      status,
      ...(digest === undefined ? {} : { closurePlanDigest: digest }),
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:01:00.000Z",
    };
    const sealedReceipt = { ...receipt, receiptDigest: mutationReceiptDigest(receipt) };
    const receiptsDir = join(stateRoot, "receipts");
    await mkdir(receiptsDir);
    await writeFile(join(receiptsDir, `${receipt.operationId}.json`), JSON.stringify(sealedReceipt));

    if (valid) {
      await expect(listMutationReceipts()).resolves.toEqual([sealedReceipt]);
    } else {
      await expect(listMutationReceipts()).rejects.toMatchObject({
        issues: [expect.objectContaining({ path: ["closurePlanDigest"] })],
      });
    }
  });

  it.each(["finalize", "recover"] as const)("refuses to %s a closed-unapplied receipt before locking", async (action) => {
    const { repo, stateRoot } = await governedRepo();
    const receipt = await createMutationReceipt({
      operationId: "closed-unapplied-1",
      commandName: "agentwheel ownership retire-stale",
      reason: "Synthetic receipt for an unapplied retirement",
      noCommit: false,
      workspaceRoot: repo,
      repositoryRoot: repo,
      expectedHead: (await git(repo, ["rev-parse", "HEAD"])).trim(),
      expectedManifestDigest: null,
      revisionMode: "commit-after-verify",
      provider: scopedProvider,
      preexistingPaths: [],
      paths: [],
      runtimeJournals: [],
      status: "closed-unapplied",
      closurePlanDigest: "a".repeat(64),
    });
    const receiptPath = join(stateRoot, "receipts", `${receipt.operationId}.json`);
    const before = await readFile(receiptPath);
    const provider = vi.spyOn(providers, "invokeRevisionProvider").mockRejectedValue(new Error("Unexpected provider call"));

    await expect(resumeMutation(receipt.operationId, action)).rejects.toThrow(/closed-unapplied; finalize\/recover is refused/);
    expect(await readFile(receiptPath)).toEqual(before);
    await expect(stat(join(stateRoot, "locks"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(provider).not.toHaveBeenCalled();
  });

  it("uses receipt revision/digest CAS and rereads recovery state after acquiring the mutation lock", async () => {
    const workspaceRoot = await tempRoot("agentwheel-receipt-cas-");
    const stateRoot = join(await tempRoot("agentwheel-receipt-state-"), "mutations");
    process.env.AGENTWHEEL_MUTATION_STATE_ROOT = stateRoot;
    const journalPath = join(workspaceRoot, ".agentwheel", "synthetic.apply-journal.json");
    const created = await createMutationReceipt({
      operationId: "receipt-cas-1",
      commandName: "agentwheel install",
      reason: "Prove receipt compare-and-swap recovery barriers",
      noCommit: false,
      workspaceRoot,
      repositoryRoot: null,
      expectedHead: null,
      expectedManifestDigest: null,
      revisionMode: "off",
      provider: null,
      preexistingPaths: [],
      paths: [],
      runtimeJournals: [{
        path: journalPath,
        status: "reserved",
        transport: "local",
        transportDescription: "local filesystem",
        journalDigest: "a".repeat(64),
      }],
      status: "partial",
    });
    expect(created.revision).toBe(1);
    expect(created.receiptDigest).toMatch(/^[a-f0-9]{64}$/);
    const stale = created;
    const second = await updateMutationReceipt(created, { error: "first durable transition" });
    expect(second.revision).toBe(2);
    await expect(updateMutationReceipt(stale, { error: "stale writer" }))
      .rejects.toThrow(/changed concurrently.*expected revision 1/i);

    await expect(recoverMutationRuntime("receipt-cas-1", {
      afterLockAcquired: async () => {
        const underLock = await readMutationReceipt("receipt-cas-1");
        await updateMutationReceipt(underLock, {
          runtimeJournals: underLock.runtimeJournals.map((entry) => ({ ...entry, status: "resolved" as const })),
        });
      },
    })).rejects.toThrow(/no pending linked runtime apply journals/i);
    const afterBarrier = await readMutationReceipt("receipt-cas-1");
    expect(afterBarrier.revision).toBe(3);
    expect(afterBarrier.runtimeJournals[0]?.status).toBe("resolved");

    const receiptPath = join(stateRoot, "receipts", "receipt-cas-1.json");
    const tampered = JSON.parse(await readFile(receiptPath, "utf8"));
    tampered.error = "unaudited tamper";
    await writeFile(receiptPath, `${JSON.stringify(tampered, null, 2)}\n`, "utf8");
    await expect(readMutationReceipt("receipt-cas-1")).rejects.toThrow(/receipt digest mismatch/i);
  });

  it("recovers both initial journal-link crash windows without adopting unjournaled handler work", async () => {
    for (const crashAfterWrite of [false, true]) {
      const { repo, globalRoot } = await governedRepo();
      const fixture = await runtimePlanFixture(`link-window-${crashAfterWrite ? "after" : "before"}`);
      const graphLockPath = join(repo, ".agentwheel", "locks", `${fixture.adapter.name}.graph-lock.json`);
      let injected = false;
      const crashingTransport: TargetTransport = {
        ...localTransport,
        async writeJsonAtomic(path, data) {
          if (!injected && path.endsWith(".apply-journal.json")) {
            injected = true;
            if (crashAfterWrite) await localTransport.writeJsonAtomic(path, data);
            throw new Error(`injected ${crashAfterWrite ? "after" : "before"} journal publication`);
          }
          await localTransport.writeJsonAtomic(path, data);
        },
      };
      const operationId = `journal-link-${crashAfterWrite ? "after" : "before"}`;
      const mutation = await GovernedMutation.begin({
        workspaceRoot: repo,
        globalRoot,
        commandName: "agentwheel install",
        operationId,
        reason: "Exercise the two-phase runtime journal link",
        anticipatedPaths: [graphLockPath],
      });
      try {
        await applyCombinedInstallPlan(fixture.plan, {
          transport: crashingTransport,
          graphLockDigest: "link-window-digest",
          graphLock: { path: graphLockPath, lock: emptyGraphLock(fixture.adapter.name) },
        });
        throw new Error("expected injected journal publication crash");
      } catch (error) {
        await mutation!.fail(error);
      }
      const interrupted = await readMutationReceipt(operationId);
      expect(interrupted.runtimeJournals[0]).toMatchObject({ status: "reserved", transport: "local" });
      expect(await pathExists(interrupted.runtimeJournals[0]!.path)).toBe(crashAfterWrite);

      if (crashAfterWrite) {
        const recovered = await recoverMutationRuntime(operationId);
        expect(recovered.status).toBe("succeeded");
        expect(recovered.runtimeJournals[0]?.status).toBe("resolved");
      } else {
        await expect(recoverMutationRuntime(operationId)).rejects.toThrow(/never created.*rerun/i);
        expect((await readMutationReceipt(operationId)).runtimeJournals[0]?.status).toBe("resolved");
        expect(await pathExists(join(fixture.runtimeRoot, ".runtime", "rules", "rule.md"))).toBe(false);
      }
    }
  });

  it("finishes a verified runtime transaction after a crash between journal removal and receipt resolution", async () => {
    const { repo, globalRoot } = await governedRepo();
    const fixture = await runtimePlanFixture("journal-remove-window");
    const graphLockPath = join(repo, ".agentwheel", "locks", "journal-remove.graph-lock.json");
    let injected = false;
    const crashingTransport: TargetTransport = {
      ...localTransport,
      async rm(path) {
        if (!injected && path.endsWith(".apply-journal.json")) {
          injected = true;
          await localTransport.rm(path);
          throw new Error("injected after runtime journal removal");
        }
        await localTransport.rm(path);
      },
    };
    const mutation = await GovernedMutation.begin({
      workspaceRoot: repo,
      globalRoot,
      commandName: "agentwheel install",
      operationId: "journal-remove-window",
      reason: "Recover the journal removal receipt window",
      anticipatedPaths: [graphLockPath],
    });
    try {
      await applyCombinedInstallPlan(fixture.plan, {
        transport: crashingTransport,
        graphLockDigest: "journal-remove-digest",
        graphLock: { path: graphLockPath, lock: emptyGraphLock("journal-remove") },
      });
      throw new Error("expected injected journal removal crash");
    } catch (error) {
      await mutation!.fail(error);
    }
    const interrupted = await readMutationReceipt("journal-remove-window");
    expect(interrupted.runtimeJournals[0]?.status).toBe("resolving");
    expect(await pathExists(interrupted.runtimeJournals[0]!.path)).toBe(false);

    const recovered = await recoverMutationRuntime("journal-remove-window");
    expect(recovered.status).toBe("succeeded");
    expect(recovered.runtimeJournals[0]?.status).toBe("resolved");
    expect((await git(repo, ["status", "--short"])).trim()).toBe("");
  });

  it("refuses governed remote runtime apply before acquiring or writing a remote lock", async () => {
    const { repo, globalRoot } = await governedRepo();
    const fixture = await runtimePlanFixture("remote-refusal");
    let remoteMutations = 0;
    const remoteTransport: TargetTransport = {
      ...localTransport,
      kind: "ssh",
      description: "ssh://synthetic.invalid",
      async mkdirExclusive(path) {
        remoteMutations += 1;
        await localTransport.mkdirExclusive(path);
      },
      async writeJsonAtomic(path, value) {
        remoteMutations += 1;
        await localTransport.writeJsonAtomic(path, value);
      },
    };
    const mutation = await GovernedMutation.begin({
      workspaceRoot: repo,
      globalRoot,
      commandName: "agentwheel install",
      operationId: "remote-refusal-1",
      reason: "Refuse runtime mutation without durable remote recovery",
      requireCleanWorkingTree: true,
    });
    await expect(applyCombinedInstallPlan(fixture.plan, { transport: remoteTransport }))
      .rejects.toThrow(/durable remote journal recovery is not implemented/i);
    expect(remoteMutations).toBe(0);
    await mutation!.fail(new Error("expected remote refusal"));

    const journalOnly = await governedRepo();
    const journalOnlyConfigPath = workspaceConfigPath(journalOnly.repo);
    const journalOnlyConfig = JSON.parse(await readFile(journalOnlyConfigPath, "utf8"));
    journalOnlyConfig.mutationPolicy = {
      reason: "required",
      journal: "required",
      revisioning: { mode: "off" },
    };
    await writeFile(journalOnlyConfigPath, `${JSON.stringify(journalOnlyConfig, null, 2)}\n`, "utf8");
    await git(journalOnly.repo, ["add", ".agentwheel/config.json"]);
    await git(journalOnly.repo, ["commit", "-m", "journal-only policy"]);
    const journalOnlyMutation = await GovernedMutation.begin({
      workspaceRoot: journalOnly.repo,
      globalRoot: journalOnly.globalRoot,
      commandName: "agentwheel install",
      operationId: "remote-refusal-journal-only",
      reason: "Refuse remote runtime mutation even without Git revisioning",
    });
    await expect(applyCombinedInstallPlan(fixture.plan, { transport: remoteTransport }))
      .rejects.toThrow(/durable remote journal recovery is not implemented/i);
    expect(remoteMutations).toBe(0);
    await journalOnlyMutation!.fail(new Error("expected journal-only remote refusal"));
  });

  it("recovers after a declarative write without rerunning a clean-only provider check", async () => {
    const { repo, globalRoot } = await governedRepo();
    const providerRoot = await tempRoot("agentwheel-strict-provider-");
    const providerScript = join(providerRoot, "provider.mjs");
    const providerLog = join(providerRoot, "actions.log");
    await writeFile(providerScript, `
import { appendFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
let input = "";
for await (const chunk of process.stdin) input += chunk;
const request = JSON.parse(input);
appendFileSync(process.argv[2], request.action + "\\n");
const base = {protocolVersion: 1, providerId: "strict-command", action: request.action, operationId: request.operationId};
if (request.action === "check") {
  const dirty = execFileSync("git", ["-C", request.repositoryRoot, "status", "--porcelain"], {encoding: "utf8"}).trim();
  if (dirty) {
    process.stdout.write(JSON.stringify({...base, ok: false, status: "dirty", error: "check requires a clean worktree"}));
    process.exitCode = 2;
  } else process.stdout.write(JSON.stringify({...base, ok: true, status: "ready"}));
} else if (request.action === "preflight" || request.action === "release") {
  process.stdout.write(JSON.stringify({...base, ok: true, status: request.action === "preflight" ? "prepared" : "released"}));
} else {
  if (request.paths.length > 0) {
    execFileSync("git", ["-C", request.repositoryRoot, "add", "--", ...request.paths.map((entry) => entry.path)]);
    execFileSync("git", ["-C", request.repositoryRoot, "commit", "-m", "strict recovery provider"]);
  }
  const head = execFileSync("git", ["-C", request.repositoryRoot, "rev-parse", "HEAD"], {encoding: "utf8"}).trim();
  process.stdout.write(JSON.stringify({...base, ok: true, status: "verified", expectedHead: request.expectedHead, resultingHead: head, productCommitSha: request.paths.length > 0 ? head : null, draftStackId: null, draftBranch: null, draftTipSha: null, controlCommitSha: null, manifestDigest: request.expectedManifestDigest ?? null, unmappedIntegrationCommits: [], published: false}));
}
`, "utf8");
    const configPath = workspaceConfigPath(repo);
    const config = JSON.parse(await readFile(configPath, "utf8"));
    config.mutationPolicy.revisioning.provider = {
      kind: "command",
      id: "strict-command",
      command: [process.execPath, providerScript, providerLog],
      executableSha256: nodeExecutableSha256,
      trustBoundary: "entrypoint",
      protocolVersion: 1,
    };
    await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
    await git(repo, ["add", ".agentwheel/config.json"]);
    await git(repo, ["commit", "-m", "configure strict provider"]);

    const sourceRoot = await tempRoot("agentwheel-late-crash-source-");
    const runtimeRoot = await tempRoot("agentwheel-late-crash-runtime-");
    const sourcePath = join(sourceRoot, "late.md");
    await writeFile(sourcePath, "late crash rule\n", "utf8");
    const adapter: AdapterConfig = {
      name: "late-crash",
      targets: { rules: { local: { enabled: true, dest: ".runtime/rules" } } },
    };
    const artifact: DesiredArtifact = {
      type: "rules",
      name: "late.md",
      sourcePath,
      stagedPath: sourcePath,
      relativePath: "rules/late.md",
      kind: "file",
      hash: await hashPath(sourcePath),
      channel: "managed",
      meta: { logicalSelector: "rules/late.md", dependencyRole: "root", owners: ["late-crash"] },
    };
    const plan = await createCombinedInstallPlan([artifact], adapter, runtimeRoot);
    const graphLockPath = join(repo, ".agentwheel", "locks", "late-crash.graph-lock.json");
    let injected = false;
    const crashingTransport: TargetTransport = {
      ...localTransport,
      async readFile(path) {
        if (!injected && path.endsWith(".install-manifest.json") && await pathExists(graphLockPath)) {
          injected = true;
          throw new Error("injected crash after declarative write");
        }
        return localTransport.readFile(path);
      },
    };
    const mutation = await GovernedMutation.begin({
      workspaceRoot: repo,
      globalRoot,
      commandName: "agentwheel install",
      operationId: "late-runtime-crash-1",
      reason: "Recover after verified declarative state was written",
      anticipatedPaths: [graphLockPath],
    });
    try {
      await applyCombinedInstallPlan(plan, {
        transport: crashingTransport,
        graphLockDigest: "late-crash-lock-digest",
        graphLock: { path: graphLockPath, lock: emptyGraphLock("late-crash") },
      });
      throw new Error("expected injected crash");
    } catch (error) {
      await mutation!.fail(error);
    }
    expect(await pathExists(graphLockPath)).toBe(true);
    expect((await readMutationReceipt("late-runtime-crash-1")).runtimeJournals[0]?.status).toBe("pending");

    const recovered = await recoverMutationRuntime("late-runtime-crash-1");
    expect(recovered.status).toBe("succeeded");
    expect((await readFile(providerLog, "utf8")).trim().split("\n")).toEqual([
      "check",
      "release",
      "preflight",
      "recover",
    ]);
    expect((await git(repo, ["status", "--short"])).trim()).toBe("");
  });

  it.each([false, true, "noCommit", "index", "legacy", "race", "merged-race"] as const)("recovers receipt-proven declarative bytes already committed by another writer (remaining=%s)", async (remaining) => {
    const { repo, globalRoot } = await (remaining === "legacy" ? governedRepo() : pathScopedRepo());
    const sourceRoot = await tempRoot("agentwheel-late-crash-source-");
    const runtimeRoot = await tempRoot("agentwheel-late-crash-runtime-");
    const sourcePath = join(sourceRoot, "late.md");
    await writeFile(sourcePath, "late crash rule\n", "utf8");
    const adapter: AdapterConfig = {
      name: "late-crash",
      targets: { rules: { local: { enabled: true, dest: ".runtime/rules" } } },
    };
    const artifact: DesiredArtifact = {
      type: "rules",
      name: "late.md",
      sourcePath,
      stagedPath: sourcePath,
      relativePath: "rules/late.md",
      kind: "file",
      hash: await hashPath(sourcePath),
      channel: "managed",
      meta: { logicalSelector: "rules/late.md", dependencyRole: "root", owners: ["late-crash"] },
    };
    const plan = await createCombinedInstallPlan([artifact], adapter, runtimeRoot);
    const graphLockPath = join(repo, ".agentwheel", "locks", "late-crash.graph-lock.json");
    await mkdir(join(repo, ".agentwheel", "locks"), { recursive: true });
    await writeFile(graphLockPath, JSON.stringify(emptyGraphLock("original-target")) + "\n");
    await git(repo, ["add", ".agentwheel/locks/late-crash.graph-lock.json"]);
    await git(repo, ["commit", "-m", "Record original graph file identity"]);
    let injected = false;
    const crashingTransport: TargetTransport = {
      ...localTransport,
      async readFile(path) {
        if (!injected && path.endsWith(".install-manifest.json") && await pathExists(graphLockPath)) {
          injected = true;
          throw new Error("injected crash after declarative write");
        }
        return localTransport.readFile(path);
      },
    };
    const mutation = await GovernedMutation.begin({
      workspaceRoot: repo,
      globalRoot,
      commandName: "agentwheel install",
      operationId: "late-runtime-crash-1",
      noCommit: remaining === "noCommit",
      reason: "Recover after verified declarative state was written",
      anticipatedPaths: [graphLockPath],
    });
    try {
      await applyCombinedInstallPlan(plan, {
        transport: crashingTransport,
        graphLockDigest: "late-crash-lock-digest",
        graphLock: { path: graphLockPath, lock: emptyGraphLock("late-crash") },
      });
      throw new Error("expected injected crash");
    } catch (error) {
      await mutation!.fail(error);
    }
    expect(await pathExists(graphLockPath)).toBe(true);
    expect((await readMutationReceipt("late-runtime-crash-1")).runtimeJournals[0]?.status).toBe("pending");

    const original = await readMutationReceipt("late-runtime-crash-1");
    expect(original.paths).toHaveLength(1);
    await git(repo, ["add", ".agentwheel/locks/late-crash.graph-lock.json"]);
    await git(repo, ["commit", "-m", "Save interrupted declarative bytes"]);
    await commitExternal(repo, "outside.txt", "unrelated later commit\n");
    if (remaining === true || remaining === "race" || remaining === "merged-race") {
      // The interrupted operation can own a second declared delta still awaiting revisioning.
      const { resumeMutationPathDeclarations, endMutationPathDeclarations } = await import("../src/mutation/declarations.js");
      resumeMutationPathDeclarations(repo, original.operationId);
      declareMutationPath(join(repo, "remaining.txt"));
      endMutationPathDeclarations();
      await writeFile(join(repo, "remaining.txt"), "remaining operation bytes\n");
    }
    const savedHead = (await git(repo, ["rev-parse", "HEAD"])).trim();
    if (remaining === "index") {
      await writeFile(join(repo, "staged.txt"), "foreign staged bytes\n");
      await git(repo, ["add", "staged.txt"]);
    }
    if (remaining === "race" || remaining === "merged-race") {
      await expect(recoverMutationRuntime("late-runtime-crash-1", {
        async beforeProviderCompletion() {
          const originalBytes = await readFile(graphLockPath, "utf8");
          if (remaining === "merged-race") await git(repo, ["switch", "-c", "race-side"]);
          await commitExternal(repo, ".agentwheel/locks/late-crash.graph-lock.json", "foreign intermediate bytes\n");
          await commitExternal(repo, ".agentwheel/locks/late-crash.graph-lock.json", originalBytes);
          if (remaining === "merged-race") {
            await git(repo, ["switch", "main"]);
            await commitExternal(repo, "race-outside.txt", "unrelated branch\n");
            await git(repo, ["merge", "--no-ff", "race-side", "-m", "Merge hidden recovery race"]);
          }
        },
      })).rejects.toThrow(/overlaps protected/);
      return;
    }
    if (typeof remaining === "string") {
      await expect(recoverMutationRuntime("late-runtime-crash-1")).rejects.toThrow(remaining === "index" ? /clean Git index/ : /HEAD lease/);
      expect((await readMutationReceipt(original.operationId)).runtimeJournals[0]?.status).toBe("pending");
      expect((await git(repo, ["rev-parse", "HEAD"])).trim()).toBe(savedHead);
      return;
    }
    const recovered = await recoverMutationRuntime("late-runtime-crash-1");
    expect(recovered.status).toBe(remaining === true ? "succeeded" : "no-repository-delta");
    expect(recovered.expectedHead).toBe(original.expectedHead);
    expect(recovered.paths).toEqual(expect.arrayContaining(original.paths));
    expect(recovered.paths).toHaveLength(remaining === true ? 2 : 1);
    expect(recovered.runtimeJournals[0]?.status).toBe("resolved");
    const terminalHead = (await git(repo, ["rev-parse", "HEAD"])).trim();
    if (remaining === true) expect((await git(repo, ["show", "--name-only", "--format=", "HEAD"])).trim()).toBe("remaining.txt");
    else expect(terminalHead).toBe(savedHead);
    expect(recovered.providerResponse).toMatchObject({ action: "recover", expectedHead: savedHead, status: remaining === true ? "verified" : "no-repository-delta" });
    expect(await resumeMutation(original.operationId, "recover")).toEqual(recovered);
    expect((await git(repo, ["rev-parse", "HEAD"])).trim()).toBe(terminalHead);
    expect((await git(repo, ["status", "--short"])).trim()).toBe("");
  });

  it("refuses tracked Syncwheel control state and multi-repository revisioning before handlers", async () => {
    const first = await governedRepo({ trackedSyncwheel: true });
    await expect(GovernedMutation.begin({
      workspaceRoot: first.repo,
      globalRoot: first.globalRoot,
      commandName: "agentwheel add",
      reason: "Reject builtin Git in a Syncwheel repository",
      anticipatedPaths: [workspaceConfigPath(first.repo)],
    })).rejects.toThrow(/tracked \.syncwheel\/manifest/i);

    const left = await governedRepo();
    const right = await plainRepo();
    await expect(GovernedMutation.begin({
      workspaceRoot: left.repo,
      globalRoot: left.globalRoot,
      commandName: "agentwheel fleet normalize",
      reason: "Reject non-atomic multi-repository mutation",
      anticipatedPaths: [workspaceConfigPath(left.repo)],
      additionalWorkspaceRoots: [right],
    })).rejects.toThrow(/multiple repositories/i);

    await expect(GovernedMutation.begin({
      workspaceRoot: left.repo,
      globalRoot: left.globalRoot,
      commandName: "agentwheel ownership handoff",
      reason: "Refuse runtime-only ownership without declarative state",
      requiresDeclarativeRepositoryDelta: true,
    })).rejects.toThrow(/runtime-only ownership transition.*before writes/i);
  });

  it("treats an owner-missing mutation lock as busy instead of reaping a live mkdir race", async () => {
    const { repo, stateRoot } = await governedRepo();
    const digest = createHash("sha256").update(repo).digest("hex");
    const lockPath = join(stateRoot, "locks", `${digest}.lock`);
    await mkdir(lockPath, { recursive: true });

    await expect(acquireMutationLock(repo, "lock-race-contender"))
      .rejects.toThrow(/another Agentwheel mutation owns.*Owner unknown.*Inspect the Agent Mesh session graph.*do not remove the safety block/i);
    await expect(stat(lockPath)).resolves.toBeTruthy();
    await expect(stat(join(lockPath, "owner.json"))).rejects.toThrow();
    expect(mutationStateRoot()).toBe(stateRoot);
  });

  it("merges global policy without allowing scoped weakening", () => {
    const global = mutationPolicy({ required: true, allowNoCommit: false });
    const scopedOff = {
      reason: "optional" as const,
      journal: "off" as const,
      revisioning: { mode: "off" as const },
    };
    const inherited = mergeMutationPolicies(global, scopedOff)!;
    expect(inherited.reason).toBe("required");
    expect(inherited.journal).toBe("required");
    expect(inherited.revisioning.mode).toBe("commit-after-verify");
    if (inherited.revisioning.mode !== "commit-after-verify") throw new Error("expected commit policy");
    expect(inherited.revisioning.allowNoCommitOverride).toBe(false);

    const scoped = mutationPolicy({ providerId: "scoped", allowNoCommit: true });
    const merged = mergeMutationPolicies(global, scoped)!;
    if (merged.revisioning.mode !== "commit-after-verify") throw new Error("expected commit policy");
    expect(merged.revisioning.provider.id).toBe("scoped");
    expect(merged.revisioning.allowNoCommitOverride).toBe(false);
  });

  it("applies a global-only policy and requires Git identity during precheck", async () => {
    const globalOnly = await governedRepo();
    const localConfig = JSON.parse(await readFile(workspaceConfigPath(globalOnly.repo), "utf8"));
    delete localConfig.mutationPolicy;
    await writeFile(workspaceConfigPath(globalOnly.repo), `${JSON.stringify(localConfig, null, 2)}\n`, "utf8");
    await git(globalOnly.repo, ["add", ".agentwheel/config.json"]);
    await git(globalOnly.repo, ["commit", "-m", "use global mutation policy"]);
    await mkdir(join(globalOnly.globalRoot, ".agentwheel"), { recursive: true });
    await writeFile(workspaceConfigPath(globalOnly.globalRoot), `${JSON.stringify({
      schemaVersion: 4,
      mutationPolicy: mutationPolicy(),
    }, null, 2)}\n`, "utf8");
    await expect(GovernedMutation.begin({
      workspaceRoot: globalOnly.repo,
      globalRoot: globalOnly.globalRoot,
      commandName: "agentwheel add",
      anticipatedPaths: [workspaceConfigPath(globalOnly.repo)],
    })).rejects.toThrow(/reason required/i);
    const inherited = await GovernedMutation.begin({
      workspaceRoot: globalOnly.repo,
      globalRoot: globalOnly.globalRoot,
      commandName: "agentwheel add",
      reason: "Exercise the inherited global mutation policy",
      anticipatedPaths: [workspaceConfigPath(globalOnly.repo)],
    });
    await inherited!.complete();

    const noIdentityRepo = await plainRepo({ configureIdentity: false });
    const noIdentityGlobal = await tempRoot("agentwheel-no-identity-global-");
    const noIdentityState = join(await tempRoot("agentwheel-no-identity-state-"), "mutations");
    process.env.AGENTWHEEL_MUTATION_STATE_ROOT = noIdentityState;
    await mkdir(join(noIdentityRepo, ".agentwheel"), { recursive: true });
    await writeFile(workspaceConfigPath(noIdentityRepo), `${JSON.stringify({
      schemaVersion: 4,
      mutationPolicy: mutationPolicy(),
    }, null, 2)}\n`, "utf8");
    await git(noIdentityRepo, ["add", ".agentwheel/config.json"]);
    await git(noIdentityRepo, ["-c", "user.name=Bootstrap", "-c", "user.email=bootstrap@example.test", "commit", "-m", "policy"]);
    await git(noIdentityRepo, ["config", "user.name", ""]);
    await git(noIdentityRepo, ["config", "user.email", ""]);
    await expect(GovernedMutation.begin({
      workspaceRoot: noIdentityRepo,
      globalRoot: noIdentityGlobal,
      commandName: "agentwheel add",
      reason: "Require configured author and committer identities",
      anticipatedPaths: [workspaceConfigPath(noIdentityRepo)],
    })).rejects.toThrow(/identity/i);
  });

  it("keeps the governed-command classifier explicit and excludes incidental registry refresh", () => {
    for (const [path, mode] of Object.entries(commandGovernance)) {
      expect(commandGovernanceMode(path)).toBe(mode);
      if (mode === "governed-always") expect(isGovernedCommand(path)).toBe(true);
      else if (mode === "governed-unless-dry-run") {
        expect(isGovernedCommand(path, { dryRun: false })).toBe(true);
        expect(isGovernedCommand(path, { dryRun: true })).toBe(false);
      } else if (mode === "governed-apply") {
        expect(isGovernedCommand(path, { apply: true })).toBe(true);
        expect(isGovernedCommand(path)).toBe(false);
      } else if (mode === "governed-apply-or-recover") {
        expect(isGovernedCommand(path, { apply: true })).toBe(true);
        expect(isGovernedCommand(path, { recover: true })).toBe(true);
        expect(isGovernedCommand(path)).toBe(false);
      } else expect(isGovernedCommand(path)).toBe(false);
    }
    expect(commandGovernance["deps tree"]).toBe("incidental-cache");
    expect(commandGovernance["registry update"]).toBe("incidental-cache");
    expect(commandGovernance["mutation recover"]).toBe("receipt-recovery");
    expect(() => isGovernedCommand("unclassified mutation")).toThrow(/no mutation-governance classification/i);
  });

  it("rejects a meaningless noCommit override when no effective policy exists", async () => {
    const repo = await plainRepo();
    const globalRoot = await tempRoot("agentwheel-empty-global-");
    await expect(GovernedMutation.begin({
      workspaceRoot: repo,
      globalRoot,
      commandName: "agentwheel add",
      reason: "No policy exists",
      noCommit: true,
    })).rejects.toThrow(/requires.*commit-after-verify/i);
  });
});

function mutationPolicy(options: { required?: boolean; allowNoCommit?: boolean; providerId?: string } = {}) {
  return {
    reason: options.required === false ? "optional" as const : "required" as const,
    journal: "required" as const,
    revisioning: {
      mode: "commit-after-verify" as const,
      allowNoCommitOverride: options.allowNoCommit ?? true,
      reasonInCommit: "full" as const,
      provider: { kind: "git" as const, id: options.providerId ?? "git", protocolVersion: 1 as const },
    },
  };
}

function checkRequest(root: string): RevisionProviderRequest {
  return revisionProviderRequestSchema.parse({
    protocolVersion: 1,
    action: "check",
    operationId: "provider-check-1",
    repositoryRoot: root,
    expectedHead: "1".repeat(40),
    commandName: "mutation check",
    reason: "Check provider conformance",
    noCommit: false,
    paths: [],
  });
}

async function governedRepo(options: { trackedSyncwheel?: boolean } = {}) {
  const repo = await plainRepo({ configureIdentity: true });
  const globalRoot = await tempRoot("agentwheel-global-");
  const stateRoot = join(await tempRoot("agentwheel-state-parent-"), "mutations");
  process.env.AGENTWHEEL_MUTATION_STATE_ROOT = stateRoot;
  await mkdir(join(repo, ".agentwheel"), { recursive: true });
  await writeFile(workspaceConfigPath(repo), `${JSON.stringify({ schemaVersion: 4, mutationPolicy: mutationPolicy() }, null, 2)}\n`);
  await writeFile(join(repo, "notes.txt"), "clean\n", "utf8");
  if (options.trackedSyncwheel) {
    await mkdir(join(repo, ".syncwheel"), { recursive: true });
    await writeFile(join(repo, ".syncwheel", "manifest.json"), "{}\n", "utf8");
  }
  await git(repo, ["add", "-f", ".agentwheel/config.json", "notes.txt", ...(options.trackedSyncwheel ? [".syncwheel/manifest.json"] : [])]);
  await git(repo, ["commit", "-m", "initial"]);
  return { repo, globalRoot, stateRoot };
}

async function plainRepo(options: { configureIdentity?: boolean } = {}): Promise<string> {
  const repo = await tempRoot("agentwheel-git-");
  await git(repo, ["init", "-b", "main"]);
  if (options.configureIdentity !== false) {
    await git(repo, ["config", "user.name", "Agentwheel Test"]);
    await git(repo, ["config", "user.email", "agentwheel@example.test"]);
  }
  await writeFile(join(repo, "README.md"), "# fixture\n", "utf8");
  await git(repo, ["add", "README.md"]);
  if (options.configureIdentity === false) {
    await git(repo, ["-c", "user.name=Bootstrap", "-c", "user.email=bootstrap@example.test", "commit", "-m", "initial"]);
  } else {
    await git(repo, ["commit", "-m", "initial"]);
  }
  return repo;
}

async function changeWorkspaceConfig(repo: string): Promise<void> {
  const raw = JSON.parse(await readFile(workspaceConfigPath(repo), "utf8"));
  await writeWorkspaceConfig(repo, { ...raw, bootstrapSkills: raw.bootstrapSkills !== false ? false : true });
}

async function git(root: string, args: string[]): Promise<string> {
  const result = await execFileAsync("git", ["-C", root, ...args], { maxBuffer: 10 * 1024 * 1024 });
  return result.stdout;
}

async function snapshotSyncwheelSource(sourceRoot: string): Promise<string> {
  const snapshot = await tempRoot("agentwheel-syncwheel-source-");
  const scripts = join(snapshot, "scripts");
  await mkdir(scripts, { recursive: true });
  await Promise.all([
    writeFile(join(scripts, "syncwheel.py"), await readFile(join(sourceRoot, "scripts", "syncwheel.py")), { mode: 0o700 }),
    ...(await readdir(join(sourceRoot, "scripts")))
      .filter(name => name.startsWith("syncwheel_") && name.endsWith(".py"))
      .map(async name => writeFile(join(scripts, name), await readFile(join(sourceRoot, "scripts", name)), { mode: 0o600 })),
    writeFile(join(snapshot, "VERSION"), await readFile(join(sourceRoot, "VERSION")), { mode: 0o600 }),
  ]);
  return snapshot;
}

async function syncwheelProviderRepo(syncwheelSource: string, root: string, journal = false): Promise<string> {
  const origin = join(root, "origin.git");
  const repo = join(root, "repo");
  await execFileAsync("git", ["init", "--bare", "-q", origin]);
  await execFileAsync("git", ["init", "-q", "-b", "main", repo]);
  await git(repo, ["config", "user.name", "Agentwheel Syncwheel Test"]);
  await git(repo, ["config", "user.email", "agentwheel-syncwheel@example.test"]);
  await git(repo, ["remote", "add", "origin", origin]);
  await writeFile(join(repo, "base.txt"), "base\n", "utf8");
  await writeFile(
    join(repo, ".gitignore"),
    ".syncwheel/profile.local.json\n.syncwheel/ledger/\nvar/syncwheel/\n",
    "utf8",
  );
  await mkdir(join(repo, ".syncwheel"), { recursive: true });
  await writeFile(join(repo, ".syncwheel", "manifest.json"), `${JSON.stringify({
    version: 2,
    repository_mode: "delivery",
    syncwheel_tracking: "git-tracked",
    syncwheel_worktree_root: "var/syncwheel",
    defaults: {
      canonical_remote: "origin",
      publication_remote: "origin",
      base_branch: "main",
      base_ref: "origin/main",
      integration_membership: "required",
    },
    integration: {
      branch: "main-integration",
      base: "origin/main",
      strategy: "cherry-pick",
      stacks: [],
    },
    stacks: [],
    coordination: {
      mode: "disabled",
      id: "agentwheel-black-box",
      remote: "origin",
      state_branch: "syncwheel/state/agentwheel-black-box",
      gc: { worktree_grace_days: 7, backup_retention_days: 30, backup_keep: 2 },
    },
    channels: [],
  }, null, 2)}\n`, "utf8");
  if (journal) await writeFile(join(repo, ".syncwheel", "manifest.json"), JSON.stringify({
    version: 2, repository_mode: "journal", syncwheel_tracking: "git-tracked",
    journal: { branch: "main", remote: "origin", include: ["**"], exclude: [], max_file_bytes: 10485760, interval: "30m" },
  }));
  await execFileAsync("python3", [
    join(syncwheelSource, "scripts", "syncwheel.py"),
    "hooks",
    "remove",
    "--disable",
    "--reason",
    "isolated Agentwheel black-box fixture",
    "--apply",
  ], {
    cwd: repo,
    env: { ...process.env, SYNCWHEEL_UPDATE_MODE: "off" },
    maxBuffer: 10 * 1024 * 1024,
  });
  await git(repo, ["add", ".gitignore", "base.txt", ".syncwheel/manifest.json"]);
  await git(repo, ["commit", "-q", "-m", "test: initialize Syncwheel provider fixture"]);
  await git(repo, ["push", "-q", "-u", "origin", "main"]);
  if (!journal) await git(repo, ["switch", "-q", "-c", "main-integration", "main"]);
  return repo;
}

async function tempRoot(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

async function runtimePlanFixture(label: string) {
  const sourceRoot = await tempRoot(`agentwheel-${label}-source-`);
  const runtimeRoot = await tempRoot(`agentwheel-${label}-runtime-`);
  const sourcePath = join(sourceRoot, "rule.md");
  await writeFile(sourcePath, `${label}\n`, "utf8");
  const adapter: AdapterConfig = {
    name: label,
    targets: { rules: { local: { enabled: true, dest: ".runtime/rules" } } },
  };
  const artifact: DesiredArtifact = {
    type: "rules",
    name: "rule.md",
    sourcePath,
    stagedPath: sourcePath,
    relativePath: "rules/rule.md",
    kind: "file",
    hash: await hashPath(sourcePath),
    channel: "managed",
    meta: { logicalSelector: "rules/rule.md", dependencyRole: "root", owners: [label] },
  };
  return {
    adapter,
    runtimeRoot,
    plan: await createCombinedInstallPlan([artifact], adapter, runtimeRoot),
  };
}

function sha256(value: Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function emptyGraphLock(targetFingerprint: string): GraphLock {
  return {
    version: 1,
    generatedAt: new Date().toISOString(),
    canonical: {
      targetFingerprint,
      roots: [],
      nodes: [],
      edges: [],
      includeEdges: [],
      artifacts: [],
      namespacing: [],
      overrides: [],
      plainNameIncumbents: [],
    },
  };
}

const scopedProvider = { kind: "git" as const, id: "git", protocolVersion: 1 as const, headLease: "path-scoped" as const };

async function pathScopedRepo() {
  const fixture = await governedRepo();
  const raw = JSON.parse(await readFile(workspaceConfigPath(fixture.repo), "utf8"));
  raw.mutationPolicy.revisioning.provider = scopedProvider;
  await writeFile(workspaceConfigPath(fixture.repo), JSON.stringify(raw));
  await git(fixture.repo, ["add", ".agentwheel/config.json"]);
  await git(fixture.repo, ["commit", "-m", "Enable path-scoped lease"]);
  return fixture;
}

async function commitExternal(repo: string, path: string, content: string) {
  await mkdir(join(repo, path, ".."), { recursive: true });
  await writeFile(join(repo, path), content);
  await git(repo, ["add", "--", path]);
  await git(repo, ["commit", "-m", "Record external change"]);
}
