import { createHash } from "node:crypto";
import { lstat, readFile, readlink, readdir } from "node:fs/promises";
import { dirname, posix, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { graphLockSchema, type GraphLockCanonical } from "../model/graph-lock.js";
import { parseGitSource } from "../source/git-source.js";
import type { RevisionProviderConfigInput } from "../model/mutation.js";
import type { RevisionPath } from "./protocol.js";
import { runProcess } from "./process.js";

export interface GitRepositoryState {
  root: string;
  head: string;
  branch: string;
}

export interface RepositorySnapshot {
  changed: Map<string, string | null>;
}

export async function discoverGitRepository(start: string): Promise<GitRepositoryState | undefined> {
  const probe = await runProcess("git", ["-C", start, "rev-parse", "--show-toplevel"], { allowExitCodes: [0, 128] });
  if (probe.exitCode !== 0) return undefined;
  const root = probe.stdout.toString("utf8").trim();
  const head = (await runProcess("git", ["-C", root, "rev-parse", "HEAD"])).stdout.toString("utf8").trim();
  const branchProbe = await runProcess("git", ["-C", root, "symbolic-ref", "--quiet", "--short", "HEAD"], { allowExitCodes: [0, 1] });
  if (branchProbe.exitCode !== 0) throw new Error(`Revisioning requires an attached Git branch at ${root}.`);
  return { root, head, branch: branchProbe.stdout.toString("utf8").trim() };
}

export async function assertGitPreflight(repository: GitRepositoryState): Promise<void> {
  const current = (await runProcess("git", ["-C", repository.root, "rev-parse", "HEAD"])).stdout.toString("utf8").trim();
  if (current !== repository.head) throw new Error(`Git HEAD changed during mutation preflight: expected ${repository.head}, found ${current}.`);
  const staged = await runProcess("git", ["-C", repository.root, "diff", "--cached", "--quiet"], { allowExitCodes: [0, 1] });
  if (staged.exitCode !== 0) throw new Error("Revisioning requires a clean Git index; existing staged changes are not owned by this operation.");
  const conflicts = (await runProcess("git", ["-C", repository.root, "diff", "--name-only", "--diff-filter=U", "-z"])).stdout;
  if (conflicts.length > 0) throw new Error("Revisioning refuses a repository with unresolved Git conflicts.");
  const gitDir = (await runProcess("git", ["-C", repository.root, "rev-parse", "--absolute-git-dir"])).stdout.toString("utf8").trim();
  for (const marker of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD"]) {
    const result = await runProcess("git", ["-C", repository.root, "rev-parse", "--verify", "--quiet", marker], { allowExitCodes: [0, 1, 128] });
    if (result.exitCode === 0) throw new Error(`Revisioning refuses an in-progress Git operation (${marker}) in ${gitDir}.`);
  }
  for (const marker of ["rebase-merge", "rebase-apply"]) {
    if (await exists(resolve(gitDir, marker))) throw new Error(`Revisioning refuses an in-progress Git operation (${marker}) in ${gitDir}.`);
  }
}

export interface ProfileLockRetry {
  declarations: string[];
  pendingPaths: RevisionPath[];
  /** Reuse verified IDs across the preflight and terminal checks of this retry. */
  repositoryIds: Map<string, number>;
}

/** Missing policy retains the v1 exact-HEAD contract, including old durable receipts. */
export async function assertHeadLease(
  repositoryRoot: string,
  expectedHead: string,
  head: string,
  paths: string[],
  provider?: RevisionProviderConfigInput | null,
  profileLockRetry?: ProfileLockRetry,
): Promise<void> {
  return assertHeadLeaseWithRecovery(repositoryRoot, expectedHead, head, paths, provider, [], profileLockRetry);
}

async function assertHeadLeaseWithRecovery(
  repositoryRoot: string,
  expectedHead: string,
  head: string,
  paths: string[],
  provider: RevisionProviderConfigInput | null | undefined,
  recoveryPaths: RevisionPath[],
  profileLockRetry: ProfileLockRetry | undefined,
  terminalChanges: Map<string, Set<string>> = new Map(),
): Promise<void> {
  if (head === expectedHead) return;
  if (provider?.headLease !== "path-scoped" || paths.length === 0) {
    throw new Error(`Git HEAD lease mismatch: expected ${expectedHead}, found ${head}.`);
  }
  // Trust the original committed policy, never an uncommitted configuration expansion.
  const config = await runProcess("git", ["-C", repositoryRoot, "show", `${expectedHead}:.agentwheel/config.json`], {
    allowExitCodes: [0, 128],
  });
  let committedLease: unknown;
  try {
    committedLease = JSON.parse(config.stdout.toString("utf8")).mutationPolicy?.revisioning?.provider?.headLease;
  } catch { /* A missing or invalid committed configuration cannot widen the lease. */ }
  if (committedLease !== "path-scoped") {
    throw new Error("Path-scoped HEAD lease requires committed provider policy at expectedHead.");
  }
  const ancestor = await runProcess("git", ["-C", repositoryRoot, "merge-base", "--is-ancestor", expectedHead, head], {
    allowExitCodes: [0, 1],
  });
  if (ancestor.exitCode !== 0) throw new Error("Git HEAD lease does not descend from expectedHead.");
  const protectedPaths = [...paths, ".agentwheel/config.json", ".syncwheel/manifest.json"];
  const commits = (await runProcess("git", ["-C", repositoryRoot, "rev-list", `${expectedHead}..${head}`]))
    .stdout.toString("utf8").trim().split("\n").filter(Boolean);
  let profileDependencies: ReturnType<typeof readPendingProfileDependencies> | undefined;
  for (const commit of commits) {
    // Inspect each commit against every parent, with renames expanded into delete/add.
    // A net diff would miss change/revert and hidden changes on merged branches.
    const touched = splitNull((await runProcess("git", ["-C", repositoryRoot, "diff-tree", "--root", "-m",
      "--no-commit-id", "--name-only", "--no-renames", "-r", "-z", commit])).stdout);
    for (const path of touched) {
      if (!protectedPaths.some((protectedPath) => overlaps(path, protectedPath))) continue;
      if (terminalChanges.get(commit)?.has(path)) continue;
      if (path === ".agentwheel/config.json" && profileLockRetry?.pendingPaths.length) {
        profileDependencies ??= readPendingProfileDependencies(repositoryRoot, expectedHead, profileLockRetry);
        const dependencies = await profileDependencies;
        if (dependencies && await isDisjointPinCommit(repositoryRoot, commit, head, dependencies, profileLockRetry.repositoryIds)) continue;
      }
      const proof = recoveryPaths.find((entry) => entry.path === path && paths.includes(path));
      if (!proof || overlaps(path, ".agentwheel/config.json") || overlaps(path, ".syncwheel/manifest.json")
        || await gitPathMode(repositoryRoot, commit, path) !== "100644"
        || await hashHeadPath(repositoryRoot, expectedHead, path) !== proof.beforeSha256
        || await hashHeadPath(repositoryRoot, commit, path) !== proof.afterSha256
        || await hashHeadPath(repositoryRoot, head, path) !== proof.afterSha256
        || await hashWorkingPath(repositoryRoot, path) !== proof.afterSha256) {
        throw new Error(`Git HEAD lease overlaps protected paths in intervening commit ${commit}.`);
      }
    }
  }
}

interface ProfileDependencies {
  selectors: Set<string>;
  repositoryNames: Set<string>;
}

async function readPendingProfileDependencies(
  repositoryRoot: string,
  expectedHead: string,
  { declarations, pendingPaths }: ProfileLockRetry,
): Promise<ProfileDependencies | undefined> {
  const isProfileLockPath = (path: string) => /^profiles\/[^/]+\/\.agentwheel\/locks\/.+\.graph-lock\.json$/u.test(path);
  if (!declarations.every(isProfileLockPath)
    || pendingPaths.some((entry) => entry.afterSha256 === null || !declarations.includes(entry.path))) return undefined;

  const pendingByPath = new Map(pendingPaths.map((entry) => [entry.path, entry]));
  const dependencies: ProfileDependencies = { selectors: new Set(), repositoryNames: new Set() };
  try {
    for (const path of declarations) {
      const entry = pendingByPath.get(path);
      const absolute = resolve(repositoryRoot, path);
      if (!(await lstat(absolute)).isFile()) return undefined;
      const after = await readFile(absolute);
      const afterHash = sha256(after);
      if (entry && afterHash !== entry.afterSha256) return undefined;
      const snapshots: Buffer[] = [after];
      if (entry?.beforeSha256 !== null) {
        const before = (await runProcess("git", ["-C", repositoryRoot, "show", `${expectedHead}:${path}`])).stdout;
        if (sha256(before) !== (entry?.beforeSha256 ?? afterHash)) return undefined;
        if (entry) snapshots.push(before);
      }
      for (const bytes of snapshots) {
        const { canonical } = graphLockSchema.parse(JSON.parse(bytes.toString("utf8")));
        if (!collectProfileDependencies(canonical, dependencies)) return undefined;
      }
    }
  } catch {
    // Without receipt-verified dependency evidence, a root-config change remains an overlap.
    return undefined;
  }
  return dependencies;
}

/** Collect all package selectors and require a known repository for every resolved node. */
function collectProfileDependencies(
  { roots, nodes, edges, includeEdges }: GraphLockCanonical,
  { selectors, repositoryNames }: ProfileDependencies,
): boolean {
  const nodeIds = new Set(nodes.map(({ id }) => id));
  if (nodeIds.size !== nodes.length || nodes.some(({ driver }) => driver !== "git")
    || roots.some(({ graphNodeId }) => !nodeIds.has(graphNodeId))
    || edges.some(({ from, to }) => !nodeIds.has(from) || !nodeIds.has(to))
    || includeEdges.some(({ fromNodeId, toNodeId }) => !nodeIds.has(fromNodeId) || !nodeIds.has(toNodeId))) return false;

  for (const { rootId } of roots) selectors.add(rootId);
  for (const { name, id } of nodes) {
    selectors.add(name);
    selectors.add(id);
  }
  for (const { alias } of [...edges, ...includeEdges]) selectors.add(alias);

  // An edge can retain a declared selector (e.g. a registry name) alongside its resolved node.
  const gitSources = new Set(nodes.map(({ source }) => source));
  for (const { source, normalizedSource } of [...roots, ...nodes, ...edges]) {
    for (const value of [source, normalizedSource]) {
      const selector = value.trim();
      selectors.add(selector);
      const registry = /^registry:([^:]+)(?::(.+))?$/u.exec(selector);
      if (registry?.[1]) selectors.add(registry[1].trim());
      const remote = registry?.[2] ?? selector;
      if (/^(?:github|git):/u.test(remote)) gitSources.add(remote);
    }
  }
  for (const source of gitSources) {
    const name = githubRepositoryName(source);
    if (!name) return false;
    repositoryNames.add(name);
  }
  return true;
}

const defaultGitPorts = new Map([["http", 80], ["https", 443], ["ssh", 22], ["git", 9418]]);

/** Normalize known GitHub endpoints for name comparison and REST API lookup. */
function githubRepositoryName(source: string): string | undefined {
  const { url } = parseGitSource(source.trim());
  if (!/^[!-~]+$/u.test(url) || /[\\?#]/u.test(url)) return undefined;
  const explicit = /^(?<scheme>https?|ssh|git):\/\/(?:[^/@]+@)?(?<host>[a-z0-9.-]+)(?::(?<port>[0-9]+))?\/(?<path>.+)$/iu.exec(url)?.groups;
  const scp = /^(?:[\w.-]+@)?(?<host>[a-z0-9.-]+):(?<path>[^/].*)$/iu.exec(url)?.groups;
  const remote = explicit ?? scp;
  if (!remote?.host || !remote.path) return undefined;

  const host = remote.host.toLowerCase().replace(/\.$/u, "");
  const scheme = remote.scheme?.toLowerCase() ?? "ssh";
  if (host === "ssh.github.com") {
    if (scheme !== "ssh" || Number(remote.port) !== 443) return undefined;
  } else if ((host !== "github.com" && host !== "www.github.com")
    || (remote.port !== undefined && Number(remote.port) !== defaultGitPorts.get(scheme))) {
    return undefined;
  }

  // Inspect the raw path so dot segments and encoded separators cannot disappear during URL parsing.
  const path = /^([a-z0-9]+(?:-[a-z0-9]+)*)\/([a-z0-9_.-]+)\/?$/iu.exec(remote.path);
  const repo = path?.[2]?.replace(/\.git$/iu, "");
  if (!path?.[1] || !repo || repo === "." || repo === "..") return undefined;
  return `${path[1].toLowerCase()}/${repo.toLowerCase()}`;
}

/** A pending profile lock can cross unrelated pins only, with every parent checked. */
async function isDisjointPinCommit(
  repositoryRoot: string,
  commit: string,
  head: string,
  dependencies: ProfileDependencies,
  repositoryIds: Map<string, number>,
): Promise<boolean> {
  const path = ".agentwheel/config.json";
  const parents = (await runProcess("git", ["-C", repositoryRoot, "rev-list", "--parents", "-n", "1", commit]))
    .stdout.toString("utf8").trim().split(/\s+/u).slice(1);
  if (parents.length === 0 || await gitPathMode(repositoryRoot, commit, path) !== "100644") return false;
  await assertRecoveryFileIdentity(repositoryRoot, commit, head, path);
  if (await hashWorkingPath(repositoryRoot, path) !== await hashHeadPath(repositoryRoot, head, path)) return false;
  const after = await readCommittedConfig(repositoryRoot, commit);
  let changed = false;
  for (const parent of parents) {
    if (await gitPathMode(repositoryRoot, parent, path) !== "100644") return false;
    const before = await readCommittedConfig(repositoryRoot, parent);
    if (before === after) continue;
    if (!await isRequestedRefOnlyPin(before, after, dependencies, repositoryIds)) return false;
    changed = true;
  }
  return changed;
}

async function readCommittedConfig(repositoryRoot: string, commit: string): Promise<string> {
  const result = await runProcess("git", ["-C", repositoryRoot, "show", `${commit}:.agentwheel/config.json`]);
  return result.stdout.toString("utf8");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function isRequestedRefOnlyPin(
  before: string, after: string, dependencies: ProfileDependencies, repositoryIds: Map<string, number>,
): Promise<boolean> {
  try {
    return await isDisjointPinDiff(JSON.parse(before), JSON.parse(after), dependencies, repositoryIds);
  } catch {
    return false;
  }
}

async function isDisjointPinDiff(
  before: unknown, after: unknown, dependencies: ProfileDependencies, repositoryIds: Map<string, number>,
): Promise<boolean> {
  if (!isRecord(before) || !isRecord(after) || before.schemaVersion !== 4 || after.schemaVersion !== 4) return false;
  const { packages: oldPackages, ...oldConfig } = before;
  const { packages: newPackages, ...newConfig } = after;
  if (!isDeepStrictEqual(oldConfig, newConfig) || !Array.isArray(oldPackages) || !Array.isArray(newPackages)
    || oldPackages.length !== newPackages.length) return false;
  const names = new Set<string>();
  const pinRepositories = new Set<string>();
  for (let index = 0; index < oldPackages.length; index += 1) {
    const oldPackage: unknown = oldPackages[index];
    const newPackage: unknown = newPackages[index];
    if (!isRecord(oldPackage) || !isRecord(newPackage) || typeof oldPackage.name !== "string"
      || names.has(oldPackage.name)) return false;
    names.add(oldPackage.name);
    const { requestedRef: oldRef, ...oldFields } = oldPackage;
    const { requestedRef: newRef, ...newFields } = newPackage;
    if (!isDeepStrictEqual(oldFields, newFields)) return false;
    if (oldRef === newRef) continue;
    if (oldPackage.driver !== "git" || oldPackage.mode !== "pinned"
      || typeof oldRef !== "string" || !/^[a-f0-9]{40}$/iu.test(oldRef)
      || typeof newRef !== "string" || !/^[a-f0-9]{40}$/iu.test(newRef)
      || typeof oldPackage.source !== "string"
      || dependencies.selectors.has(oldPackage.name)
      || dependencies.selectors.has(oldPackage.source.trim())) return false;
    const name = githubRepositoryName(oldPackage.source);
    if (!name || dependencies.repositoryNames.has(name)) return false;
    pinRepositories.add(name);
  }
  if (pinRepositories.size === 0) return false;

  const pinIds = new Set<number>();
  for (const name of pinRepositories) {
    const id = await resolveGitHubRepositoryId(name, repositoryIds);
    if (id === undefined) return false;
    pinIds.add(id);
  }
  for (const name of dependencies.repositoryNames) {
    const id = await resolveGitHubRepositoryId(name, repositoryIds);
    if (id === undefined || pinIds.has(id)) return false;
  }
  return true;
}

async function resolveGitHubRepositoryId(name: string, repositoryIds: Map<string, number>): Promise<number | undefined> {
  const cached = repositoryIds.get(name);
  if (cached !== undefined) return cached;

  const apiOrigin = "https://api.github.com";
  const headers: Record<string, string> = { accept: "application/vnd.github+json" };
  if (process.env.GH_TOKEN) headers.authorization = `Bearer ${process.env.GH_TOKEN}`;
  const response = await fetch(`${apiOrigin}/repos/${name}`, { headers, signal: AbortSignal.timeout(5_000) });
  // Renames and transfers can redirect to a repository endpoint on the same API host.
  if (!response.ok || (response.redirected && new URL(response.url).origin !== apiOrigin)) {
    await response.body?.cancel();
    return undefined;
  }
  const repository: unknown = await response.json();
  if (!isRecord(repository) || typeof repository.id !== "number"
    || !Number.isSafeInteger(repository.id) || repository.id <= 0) return undefined;
  repositoryIds.set(name, repository.id);
  return repository.id;
}

function overlaps(left: string, right: string): boolean {
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

/** Only receipt-owned, declared, unchanged bytes can be projected out during recovery. */
export async function committedRecoveryPaths(
  repositoryRoot: string,
  expectedHead: string,
  head: string,
  declarations: string[],
  receiptPaths: RevisionPath[],
  provider: RevisionProviderConfigInput | null,
  profileLockRetry?: ProfileLockRetry,
): Promise<RevisionPath[]> {
  await verifyRevisionPaths(repositoryRoot, expectedHead, receiptPaths);
  const committed: RevisionPath[] = [];
  for (const entry of receiptPaths) {
    if (!declarations.includes(entry.path)) throw new Error(`Recovery path was not declared: ${entry.path}.`);
    if (await hashHeadPath(repositoryRoot, head, entry.path) === entry.afterSha256
      && entry.beforeSha256 !== entry.afterSha256) {
      await assertRecoveryFileIdentity(repositoryRoot, expectedHead, head, entry.path);
      committed.push(entry);
    }
  }
  await assertHeadLeaseWithRecovery(repositoryRoot, expectedHead, head, declarations, provider, committed, profileLockRetry);
  return committed;
}

export async function verifyCompletedRecoveryPaths(
  repositoryRoot: string,
  expectedHead: string,
  declarations: string[],
  savedPaths: RevisionPath[],
  provider: RevisionProviderConfigInput | null,
  productCommitSha: string | null,
  productPaths: string[],
  controlCommitSha: string | null,
  profileLockRetry?: ProfileLockRetry,
): Promise<void> {
  const head = await currentHead(repositoryRoot);
  await verifyRevisionPaths(repositoryRoot, expectedHead, savedPaths);
  for (const entry of savedPaths) {
    await assertRecoveryFileIdentity(repositoryRoot, expectedHead, head, entry.path);
    if (await hashHeadPath(repositoryRoot, head, entry.path) !== entry.afterSha256) {
      throw new Error(`Committed recovery path changed during provider completion: ${entry.path}.`);
    }
  }
  // Provider semantics already verified the exact product delta and its control parent.
  // Only those specific commits may change the remaining delta or provider manifest.
  const terminalChanges = new Map<string, Set<string>>();
  if (productCommitSha) terminalChanges.set(productCommitSha, new Set(productPaths));
  if (controlCommitSha) terminalChanges.set(controlCommitSha, new Set([".syncwheel/manifest.json"]));
  await assertHeadLeaseWithRecovery(repositoryRoot, expectedHead, head, declarations, provider, savedPaths,
    profileLockRetry, terminalChanges);
}

async function gitPathMode(repositoryRoot: string, head: string, path: string): Promise<string | undefined> {
  const tree = (await runProcess("git", ["-C", repositoryRoot, "ls-tree", "-z", head, "--", path])).stdout.toString("utf8");
  const entry = tree.split("\0").find((value) => value.slice(value.indexOf("\t") + 1) === path);
  return entry?.split(" ")[0];
}

async function assertRecoveryFileIdentity(repositoryRoot: string, expectedHead: string, head: string, path: string): Promise<void> {
  if (await gitPathMode(repositoryRoot, expectedHead, path) !== "100644"
    || await gitPathMode(repositoryRoot, head, path) !== "100644") {
    throw new Error(`Recovery requires an existing regular non-executable Git file: ${path}.`);
  }
  const absolute = resolve(repositoryRoot, ...path.split("/"));
  const stats = await lstat(absolute);
  if (!stats.isFile() || (stats.mode & 0o111) !== 0) throw new Error(`Recovery file identity changed: ${path}.`);
  let ancestor = dirname(absolute);
  while (true) {
    if ((await lstat(ancestor)).isSymbolicLink()) throw new Error(`Recovery symlink ancestor is unsupported: ${path}.`);
    const parent = dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
}

export function isAgentwheelWritablePath(path: string): boolean {
  return /^\.agentwheel(?:\/|$)/u.test(path) || /^profiles\/[^/]+\/\.agentwheel(?:\/|$)/u.test(path);
}

export async function snapshotRepository(repositoryRoot: string): Promise<RepositorySnapshot> {
  const paths = await changedRepositoryPaths(repositoryRoot);
  const changed = new Map<string, string | null>();
  for (const path of paths) changed.set(path, await hashWorkingPath(repositoryRoot, path));
  return { changed };
}

export async function collectIntroducedPaths(
  repositoryRoot: string,
  expectedHead: string,
  before: RepositorySnapshot,
  declaredPaths: string[],
): Promise<RevisionPath[]> {
  const after = await snapshotRepository(repositoryRoot);
  const touchedPreexisting = new Set<string>();
  for (const [path, hash] of before.changed) {
    if (declaredPaths.includes(path)) touchedPreexisting.add(path);
    else if (!after.changed.has(path)) {
      const head = await currentHead(repositoryRoot);
      const ancestor = await runProcess("git", ["-C", repositoryRoot, "merge-base", "--is-ancestor", expectedHead, head], {
        allowExitCodes: [0, 1],
      });
      // Another writer may commit the very bytes already present at begin. This is
      // preservation only when both the current tree and working bytes prove it.
      if (head === expectedHead || ancestor.exitCode !== 0
        || await hashWorkingPath(repositoryRoot, path) !== hash
        || await hashHeadPath(repositoryRoot, head, path) !== hash) touchedPreexisting.add(path);
    } else if (after.changed.get(path) !== hash) touchedPreexisting.add(path);
  }
  if (touchedPreexisting.size > 0) {
    throw new Error(`Mutation touched pre-existing dirty paths: ${[...touchedPreexisting].sort().join(", ")}.`);
  }

  const introduced = [...after.changed.keys()]
    .filter((path) => !before.changed.has(path))
    .sort((a, b) => a.localeCompare(b));
  const allowed = new Set(declaredPaths);
  const unexpected = introduced.filter((path) => !allowed.has(path));
  if (unexpected.length > 0) {
    throw new Error(`Mutation produced undeclared repository paths: ${unexpected.join(", ")}.`);
  }
  const result: RevisionPath[] = [];
  for (const path of introduced) {
    result.push({
      path,
      beforeSha256: await hashHeadPath(repositoryRoot, expectedHead, path),
      afterSha256: after.changed.get(path) ?? null,
    });
  }
  return result;
}

export async function verifyRevisionPaths(repositoryRoot: string, expectedHead: string, paths: RevisionPath[]): Promise<void> {
  for (const entry of paths) {
    const before = await hashHeadPath(repositoryRoot, expectedHead, entry.path);
    const after = await hashWorkingPath(repositoryRoot, entry.path);
    if (before !== entry.beforeSha256 || after !== entry.afterSha256) {
      throw new Error(`Revision path lease changed for ${entry.path}.`);
    }
  }
}

export async function stageExactPaths(repositoryRoot: string, paths: RevisionPath[]): Promise<void> {
  if (paths.length === 0) return;
  await runProcess("git", ["-C", repositoryRoot, "add", "--", ...paths.map((entry) => entry.path)]);
  const staged = splitNull((await runProcess("git", ["-C", repositoryRoot, "diff", "--cached", "--name-only", "-z"])).stdout);
  const expected = paths.map((entry) => entry.path).sort((a, b) => a.localeCompare(b));
  const actual = [...new Set(staged)].sort((a, b) => a.localeCompare(b));
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`Exact staging mismatch: expected [${expected.join(", ")}], found [${actual.join(", ")}].`);
  }
}

export async function currentHead(repositoryRoot: string): Promise<string> {
  return (await runProcess("git", ["-C", repositoryRoot, "rev-parse", "HEAD"])).stdout.toString("utf8").trim();
}

async function changedRepositoryPaths(repositoryRoot: string): Promise<string[]> {
  const result = await runProcess("git", [
    "-C",
    repositoryRoot,
    "ls-files",
    "-m",
    "-d",
    "-o",
    "--exclude-standard",
    "-z",
  ]);
  return [...new Set(splitNull(result.stdout).map(normalizeRepoPath))].sort((a, b) => a.localeCompare(b));
}

async function hashHeadPath(repositoryRoot: string, head: string, path: string): Promise<string | null> {
  const result = await runProcess("git", ["-C", repositoryRoot, "show", `${head}:${path}`], { allowExitCodes: [0, 128] });
  if (result.exitCode !== 0) return null;
  return sha256(result.stdout);
}

async function hashWorkingPath(repositoryRoot: string, path: string): Promise<string | null> {
  const absolute = resolve(repositoryRoot, ...path.split("/"));
  let stats;
  try {
    stats = await lstat(absolute);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
  if (stats.isSymbolicLink()) return sha256(Buffer.from(await readlink(absolute), "utf8"));
  if (stats.isFile()) return sha256(await readFile(absolute));
  if (stats.isDirectory()) return hashDirectory(absolute);
  throw new Error(`Unsupported repository path kind: ${path}`);
}

async function hashDirectory(root: string): Promise<string> {
  const hash = createHash("sha256");
  async function walk(dir: string): Promise<void> {
    for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const absolute = resolve(dir, entry.name);
      const relativePath = normalizeRepoPath(relative(root, absolute));
      if (entry.isDirectory()) await walk(absolute);
      else if (entry.isSymbolicLink()) hash.update(relativePath).update("\0").update(await readlink(absolute)).update("\0");
      else if (entry.isFile()) hash.update(relativePath).update("\0").update(await readFile(absolute)).update("\0");
    }
  }
  await walk(root);
  return hash.digest("hex");
}

function splitNull(value: Buffer): string[] {
  return value.toString("utf8").split("\0").filter(Boolean);
}

function normalizeRepoPath(path: string): string {
  return sep === "/" ? path : path.split(sep).join(posix.sep);
}

function sha256(value: Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: string }).code === "ENOENT";
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}
