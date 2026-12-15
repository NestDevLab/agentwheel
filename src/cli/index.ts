import { instructionQualityContext } from "../instruction-health/index.js";
import { evaluateInstructionQuality, resolveInstructionQualityStorage, instructionQualityReceiptPath, storeInstructionQuality } from "../instruction-health/quality.js";
import { proposeInstructionRemediation, executeInstructionRemediation } from "../instruction-health/remediation.js";
import { assertInstructionSourceMapping, assertInstructionHealthStateAuditScope, instructionRemediationJournal, instructionRemediationIntentPath, readInstructionRemediationRecord } from "../instruction-health/actions.js";
import { measureInstructionHealth, refreshInstructionHealth, formatInstructionHealth } from "../instruction-health/index.js";
import { runProcess } from "../mutation/process.js";
import { codexResolutionPath, reconcileCodexConcurrency, recoverCodexConcurrency } from "../adapters/codex-user-config.js";
import { withCodexConfigRpc } from "../adapters/codex-native-rpc.js";
import { mutationOperationIdSchema } from "../mutation/protocol.js";
import { withMaintenanceStorageContext, activateMaintenanceStorage, assertMaintenanceLease, maintenanceStorage, workspaceStorageRoot } from "../model/maintenance-storage.js";
import { applyOpenClawKeyMigration, applyOpenClawKeyRepair, planOpenClawKeyMigration, planOpenClawKeyRepair, type OpenClawRehomeSource } from "../lifecycle/openclaw-key-migration.js";
import { inspectOpenClawTopicOwnership } from "../lifecycle/openclaw-topic-ownership.js";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { assertNoSymlinkPath } from "../install/transaction.js";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { Command } from "commander";
import { resolveAdapter } from "../adapters/resolve.js";
import {
  installRootForAdapterInstallationType,
  resolveInstallationTypeForAdapter,
  resolveInstallationTypeForArtifacts,
  targetMappingForArtifact,
  type AdapterConfig,
} from "../model/adapter.js";
import { abortApplyJournal, applyCombinedInstallPlan, computeSourceLockRevision, createOwnershipUninstallPlan, createUninstallPlan, normalizeTargetRoot, readApplyJournal, readInstallManifest, readSourceLock, recoverPendingApply, uninstall } from "../install/index.js";
import { stateKeyFor } from "../install/paths.js";
import { formatDependencyTree, formatDepsWhy, formatGraphPlan, formatLockDependencyTree, formatPlan, graphPlanReport, installPlanReportTarget, planReport, type PlanReport, type PlanReportTarget } from "./format.js";
import { renderReport, type ReportFormat } from "./render.js";
import { parseServeIntervalSeconds, parseServePort, servePlanDashboard } from "./serve.js";
import { getSourceDriver } from "../source/index.js";
import { inferSourceDriverName } from "../source/identify.js";
import { stageSource, stageSourceRaw } from "../staging/staging.js";
import { CURRENT_WORKSPACE_SCHEMA_VERSION, findExistingWorkspaceRoot, globalWorkspaceConfigPath, isCompositeWorkspaceProfile, packagesForTarget, pinConfiguredPackages, readMergedWorkspaceConfig, readWorkspaceConfig, supportsFleetConfig, upsertPackage, workspaceConfigPath, workspaceConfigSchema, writeWorkspaceConfig } from "../model/workspace.js";
import type { WorkspacePackage, WorkspaceProfile } from "../model/workspace.js";
import { ejectArtifact, remember } from "../lifecycle/customization.js";
import { syncProfile } from "../lifecycle/profile.js";
import { refuseNewPinCollisions } from "../lifecycle/pin-preflight.js";
import { forgetTrustedSources } from "../lifecycle/trust.js";
import { assertNoForeignWorkspaceStateForPlan, createGraphSourcePlan, desiredArtifactsFromGraphBundle, discoverTargetApplyJournal, graphLockPathForTarget, inspectFreshGraphSources, resolvePriorTargetState, type GraphSourcePlanOptions, type GraphSourcePlanResult } from "../lifecycle/source-plan.js";
import { RegistryClient, resolvePackageSource, selectorsFromRegistryEntry } from "../registry/client.js";
import { createRegistryPublishDraft } from "../registry/publish.js";
import { formatReloadCommands, reloadRuntimeAfterPluginChanges } from "../runtime/reload.js";
import { resolveAllDetectedRuntimeTargets, resolveAllRuntimeTargets, resolveProfileRuntimeTargets, resolveRuntimeTarget, type RuntimeTarget } from "../runtime/target.js";
import { isPendingInstallOperation, type InstallOperation, type InstallPlan } from "../install/plan.js";
import type { InstallManifest } from "../model/manifest.js";
import { dependencyUpdateSelectorMatchesRoot, type GraphRootRequest } from "../resolve/graph.js";
import { filterArtifactsBySelection, normalizeArtifactSelectors, splitSelectorList } from "../model/selection.js";
import { maybeCheckForUpdate } from "./update-check.js";
import { pathExists } from "../utils/fs.js";
import { transportForTarget } from "../transport/index.js";
import { validatePackage } from "../model/package-validate.js";
import { migratePackageManifest } from "../model/package-migrate.js";
import { CURRENT_OPENPACK_SCHEMA_VERSION, findPackageManifestPath } from "../model/package.js";
import { canonicalGraphLockJson, canonicalizeGraphLock, computeTargetFingerprint, readGraphLock, type GraphLock } from "../model/graph-lock.js";
import { resolveTargetStateIdentity } from "../model/target-state.js";
import { diffGraphLocks } from "../resolve/graph-diff.js";
import { resolveCliVersion } from "./version.js";
import { applyArtifactOwnershipHandoff, planArtifactOwnershipHandoff, workspaceOwnerForRoot } from "../lifecycle/ownership.js";
import { applyRetireStaleOwnership, ownershipRunAsEndpoint, planRetireStaleOwnership } from "../lifecycle/ownership-retire-stale.js";
import { applyReleaseOwnership, planReleaseOwnership } from "../lifecycle/ownership-release.js";
import { applyMigrateLegacyOwnership, planMigrateLegacyOwnership } from "../lifecycle/ownership-migrate-legacy.js";
import { applyAdoptLegacyOwnership, desiredCoverageFromPlan, planAdoptLegacyOwnership } from "../lifecycle/ownership-adopt-legacy.js";
import { inventoryHistoricalLocks, planLegacyRecovery } from "../lifecycle/legacy-recovery-plan.js";
import { discoverPackageVersions, effectiveTrackingRef, type VersionAvailability } from "../version/policy.js";
import { compareSemverStrings, satisfiesVersionRange } from "../resolve/semver.js";
import { assertNoCompositeCycle, collectCompositeMembers, compositeKey, parseCompositeChain, runMemberAgentwheel } from "../profile/members.js";
import { blocksCompositeApply, worstStatusHealth, type StatusHealth, type StatusPackage, type StatusReport, type StatusTarget } from "../status/report.js";
import { collectRepositoryStatus } from "../status/repository.js";
import { CatalogueClient } from "../catalogue/client.js";
import { buildSearchEntries, searchEntries } from "../search/index.js";
import { SemanticSearchClient } from "../semantic/index.js";
import { createSkillTrial } from "../trial/skill.js";
import {
  searchEcosystemSchema,
  searchScopeSchema,
  searchTypeSchema,
  type SearchEcosystem,
  type SearchResponse,
  type SearchResult,
  type SearchScope,
  type SearchType,
} from "../model/catalogue.js";
import { pruneGitCache, releaseGitSnapshotLease } from "../source/cache.js";
import { listRegisteredFleets, registerFleet, resolveWorkspaceOwnershipScope, resolveWorkspaceScope, showRegisteredFleet } from "../model/fleet.js";
import { applyFleetNormalization, planFleetNormalization, recoverFleetNormalization, type FleetNormalizationSource } from "../lifecycle/fleet-normalize.js";
import { declareMutationPath } from "../mutation/declarations.js";
import { GovernedMutation, checkMutationProvider, mutationPolicyForWorkspace, recoverMutationRuntime, resumeMutation } from "../mutation/coordinator.js";
import { acquireMutationLock, listMutationReceipts, readMutationReceipt, type MutationReceipt } from "../mutation/receipts.js";
import { isGovernedCommand, requiresCleanMutationPreflight } from "../mutation/commands.js";

const CLI_VERSION = resolveCliVersion();
const COMPANION_SKILL_SOURCE = "github:NestDevLab/agentwheel";
const COMPANION_SKILL_NAME = "agentwheel";
const planOutputFormats = ["human", "json", "mermaid", "html"] as const;
type PlanOutputFormat = "human" | ReportFormat;

const program = new Command();

program
  .name("agentwheel")
  .description("Multi-runtime agent artifact orchestrator")
  .version(CLI_VERSION)
  .showSuggestionAfterError(false)
  .option("--no-update-check", "disable npm version update check", false)
  .option("--reason <text>", "full reason for a governed mutation")
  .option("--operation-id <id>", "stable governed-mutation operation id")
  .option("--no-commit", "apply under an audited policy override without creating a revision")
  .option("--maintenance-source <path>", "independent Git configuration/lock checkout for registered-fleet maintenance")
  .option("--maintenance-revision <sha>", "exact reviewed source revision for native maintenance")
  .option("--maintenance-member <path>", "relative workspace path inside the registered fleet")
  .addHelpText("after", `

Core flow:
  $ agentwheel add github:org/agent-pack --adapter codex
  $ agentwheel plan
  $ agentwheel install
`);

program
  .command("codex-subagents")
  .description("preview or reconcile the registered fleet's Codex user concurrency limit")
  .requiredOption("--fleet <id>", "owning fleet with a config/codex-user-settings.json declaration")
  .option("--apply", "apply the reviewed preview")
  .option("--plan-digest <sha256>", "digest returned by preview")
  .option("--rollback <operation-id>", "preview restoration from a verified operation")
  .option("--recover <operation-id>", "classify an unresolved write without editing Codex")
  .action(async (options, command) => {
    if (options.rollback && options.recover) throw new Error("Choose either --rollback or --recover.");
    const scope = await resolveWorkspaceScope({ fleet: options.fleet });
    const destination = join(homedir(), ".codex", "config.toml");
    // All fleets for this user share the destination, lock, and recovery history.
    const receiptRoot = join(homedir(), ".agentwheel", "codex-subagents");
    await assertNoSymlinkPath(destination);
    await assertNoSymlinkPath(receiptRoot);
    const reason = command.optsWithGlobals().reason?.trim();
    if (options.apply && (!activeMutation || !reason || !/^[a-f0-9]{64}$/.test(options.planDigest ?? ""))) {
      throw new Error("Apply requires an active fleet mutation policy, a reviewed --plan-digest and --reason.");
    }
    const lock = options.apply
      ? await acquireMutationLock(destination, activeMutation!.operationId, receiptRoot)
      : undefined;
    try {
      if (options.recover) {
        const id = mutationOperationIdSchema.parse(options.recover);
        const receiptPath = join(receiptRoot, `${id}.json`);
        await assertNoSymlinkPath(receiptPath);
        if (await pathExists(codexResolutionPath(receiptPath))) {
          throw new Error("This Codex operation already has a resolved outcome.");
        }
        const intent = JSON.parse(await readFile(receiptPath, "utf8"));
        const outcome = await withCodexConfigRpc(call => recoverCodexConcurrency({
          call, destination, owner: scope.root, intent, receiptPath,
          digest: options.apply ? options.planDigest : undefined,
        }));
        console.log(JSON.stringify(outcome, null, 2));
        return;
      }
      if (options.apply) {
        // Acquiring the destination lock created this directory even on the first apply.
        for (const name of (await readdir(receiptRoot)).filter(entry => entry.endsWith(".json") && !entry.endsWith(".verified.json"))) {
          const intent = join(receiptRoot, name);
          if (!await pathExists(codexResolutionPath(intent))) {
            throw new Error(`Prior Codex settings outcome is unresolved: ${intent}`);
          }
        }
      }
      let rollback: unknown;
      let desired: number | undefined;
      if (options.rollback) {
        const id = mutationOperationIdSchema.parse(options.rollback);
        const path = codexResolutionPath(join(receiptRoot, `${id}.json`));
        await assertNoSymlinkPath(path);
        rollback = JSON.parse(await readFile(path, "utf8"));
      } else {
        const declarationPath = "config/codex-user-settings.json";
        const declaration = join(workspaceStorageRoot(scope.root), declarationPath);
        await assertNoSymlinkPath(declaration);
        const binding = maintenanceStorage();
        let data: Buffer;
        if (binding) {
          const blob = await runProcess("git", ["-C", binding.sourceRoot, "cat-file", "blob",
            `${binding.sourceRevision}:${declarationPath}`], { allowExitCodes: [0, 128], includeFailureOutput: false });
          if (blob.exitCode !== 0) throw new Error("Codex declaration is absent from the reviewed maintenance revision.");
          data = blob.stdout;
          if (!(await readFile(declaration)).equals(data)) {
            throw new Error("Codex declaration differs from the reviewed maintenance revision.");
          }
        } else {
          data = await readFile(declaration);
        }
        desired = z.object({ maxConcurrentSubagents: z.number().int().positive() })
          .strict().parse(JSON.parse(data.toString("utf8"))).maxConcurrentSubagents;
      }
      const outcome = await withCodexConfigRpc((call, pid) => reconcileCodexConcurrency({
        call, destination, desired, rollback, owner: scope.root, sourceRevision: maintenanceStorage()?.sourceRevision,
        apply: options.apply ? { digest: options.planDigest, reason, pid,
          receiptPath: join(receiptRoot, `${activeMutation!.operationId}.json`) } : undefined,
      }));
      console.log(JSON.stringify(outcome, null, 2));
    } finally {
      await lock?.release();
    }
  });

program
  .command("init")
  .description("initialize an agentwheel workspace or package")
  .argument("[kind]", "workspace or package", "workspace")
  .option("-t, --target-root <path>", "workspace root", process.cwd())
  .option("--fleet-example", "scaffold example agents and profiles in workspace config", false)
  .action(async (kind, options) => {
    const root = normalizeTargetRoot(options.targetRoot);
    if (kind === "package") {
      await initPackage(root);
      console.log("Initialized agentwheel package.");
      return;
    }
    if (kind !== "workspace") {
      throw new Error(`Unknown init kind: ${kind}`);
    }
    const config = await pathExists(workspaceConfigPath(root))
      ? await readWorkspaceConfig(root)
      : workspaceConfigSchema.parse({ schemaVersion: CURRENT_WORKSPACE_SCHEMA_VERSION });
    const bootstrapPackage = config.bootstrapSkills === false ? undefined : await defaultBootstrapPackage(root);
    const withBootstrap = bootstrapPackage ? upsertPackage(config, bootstrapPackage) : config;
    await writeWorkspaceConfig(root, options.fleetExample ? withFleetExample(withBootstrap) : withBootstrap);
    console.log(`Initialized ${workspaceConfigPath(root)}.`);
    if (bootstrapPackage) console.log("Auto-added the agentwheel bootstrap skill for openclaw.");
    console.log(nextInstallNudge());
  });

const cacheCommand = program
  .command("cache")
  .description("inspect and maintain local source caches");

const fleetCommand = program
  .command("fleet")
  .description("register, inspect, and normalize isolated named fleets");

fleetCommand
  .command("register")
  .description("register an existing named fleet in the user config")
  .argument("<id>", "fleet id")
  .requiredOption("--root <path>", "absolute canonical fleet root")
  .requiredOption("--required-package <name>", "required package (repeatable)", collectValueOption, [] as string[])
  .action(async (id, options) => {
    const registered = await registerFleet({ id, root: options.root, requiredPackages: options.requiredPackage });
    console.log(`Registered fleet '${registered.id}' at ${registered.root}.`);
  });

fleetCommand
  .command("list")
  .description("list registered fleets")
  .option("--json", "print registrations as JSON", false)
  .action(async (options) => {
    const fleets = await listRegisteredFleets();
    if (options.json) return console.log(JSON.stringify(fleets, null, 2));
    if (fleets.length === 0) return console.log("No named fleets registered.");
    for (const fleet of fleets) console.log(`${fleet.id}\t${fleet.root}\t${fleet.requiredPackages.join(",")}`);
  });

fleetCommand
  .command("show")
  .description("show one registered fleet")
  .argument("<id>", "fleet id")
  .option("--json", "print registration as JSON", false)
  .action(async (id, options) => {
    const fleet = await showRegisteredFleet(id);
    console.log(options.json ? JSON.stringify(fleet, null, 2) : `${fleet.id}\nRoot: ${fleet.root}\nRequired packages: ${fleet.requiredPackages.join(", ")}`);
  });

fleetCommand
  .command("normalize")
  .description("plan or apply duplicate desired-state ownership normalization")
  .argument("<destinationFleet>", "destination fleet id")
  .requiredOption("--from <scope>", "user or fleet:<sourceFleet>")
  .option("--package <name>", "limit to one duplicate package (repeatable)", collectValueOption, [] as string[])
  .option("--artifact <type/name>", "limit same-fleet ownership normalization to one artifact (repeatable)", collectValueOption, [] as string[])
  .option("--profile <name>", "limit same-fleet installed-state normalization to one concrete profile")
  .option("--agent <name>", "limit same-fleet ownership normalization to one configured local agent")
  .option("--orphaned-owner <workspace-root>", "explicit missing workspace root whose verified runtime ownership may be recovered (repeatable)", collectValueOption, [] as string[])
  .option("--apply", "apply a reviewed plan", false)
  .option("--recover", "restore source state from a pending normalization journal", false)
  .option("--plan-digest <sha256>", "exact digest from the reviewed dry-run")
  .option("--json", "print the plan or result as JSON", false)
  .action(async (destinationFleet, options) => {
    const request = {
      destinationFleet,
      from: options.from as FleetNormalizationSource,
      ...(options.package.length > 0 ? { packages: options.package } : {}),
      ...(options.artifact.length > 0 ? { artifacts: options.artifact } : {}),
      ...(options.profile ? { profile: options.profile } : {}),
      ...(options.agent ? { agent: options.agent } : {}),
      ...(options.orphanedOwner.length > 0 ? { orphanedOwnerRoots: options.orphanedOwner } : {}),
    };
    if (options.recover && (options.apply || options.planDigest || options.package.length > 0 || options.artifact.length > 0 || options.profile || options.agent || options.orphanedOwner.length > 0)) {
      throw new Error("--recover cannot be combined with --apply, --plan-digest, --package, --artifact, --profile, --agent, or --orphaned-owner.");
    }
    const result = options.recover
      ? await recoverFleetNormalization(request)
      : options.apply
        ? await applyFleetNormalization({ ...request, apply: true, planDigest: options.planDigest })
        : await planFleetNormalization(request);
    console.log(options.json ? JSON.stringify(result, null, 2) : formatFleetNormalization(result));
  });

cacheCommand
  .command("prune")
  .description("remove old Git source snapshots while preserving locked commits")
  .option("--user", "use the user workspace", false)
  .option("--local", "use the nearest local workspace", false)
  .option("--fleet <id>", "use one registered named fleet")
  .option("-t, --target-root <path>", "explicit workspace root")
  .option("--keep <count>", "newest snapshots to retain per source", parsePositiveInteger, 3)
  .option("--apply", "delete the selected snapshots; without this flag only preview", false)
  .action(async (options) => {
    const targetRoot = await workspaceContextRootFromOptions(normalizeRuntimeScopeOptions(options));
    const cacheRoot = join(targetRoot, ".agentwheel", "cache");
    const result = await pruneGitCache(cacheRoot, { keepSnapshots: options.keep, dryRun: !options.apply });
    const verb = options.apply ? "Removed" : "Would remove";
    for (const path of result.removedPaths) console.log(`${verb} ${path}`);
    console.log(`${options.apply ? "Pruned" : "Preview"}: ${result.removedPaths.length} snapshots; retained ${result.retainedPaths.length}.`);
  });

program
  .command("add")
  .description("add a package to .agentwheel/config.json without touching runtimes")
  .argument("<source>", "package source")
  .option("--driver <driver>", "source driver (local, git, skillkit, vercel-skills, mcp-registry, or clawhub)")
  .option("--adapter <adapter>", "built-in adapter", "openclaw")
  .option("--runtimes <adapters>", "restrict package runtimes (repeatable or comma-separated)", collectSelectOption, [] as string[])
  .option("-i, --installation-type <type>", "installation type (for example local or user)")
  .option("--user", "use the user workspace", false)
  .option("--local", "use the nearest local workspace", false)
  .option("--fleet <id>", "use one registered named fleet")
  .option("--adapter-config <path>", "adapter JSON/JSONC file")
  .option("--adapter-module <path>", "local programmatic adapter module")
  .option("--allow-adapter-code", "allow loading local adapter code", false)
  .option("-t, --target-root <path>", "workspace root")
  .option("--mode <mode>", "pinned or tracking", "pinned")
  .option("--version <range>", "root package version policy (exact, ~, ^, or *)")
  .option("--name <name>", "package alias")
  .option("--select <type/name>", "select an artifact by type/name (repeatable or comma-separated)", collectSelectOption, [] as string[])
  .option("--skill <name>", "select a skill by name (repeatable or comma-separated)", collectSkillOption, [] as string[])
  .option("--with-suggestions", "include suggested companion artifacts for selected roots on future installs", false)
  .option("--suggestion <alias>", "include one suggested companion alias on future installs (repeatable or comma-separated)", collectSuggestionOption, [] as string[])
  .option("--override <source-or-package::type/name>", "allow this package to replace a colliding artifact (repeatable)", collectOverrideOption, [] as string[])
  .action(async (source, options) => {
    const normalizedOptions = normalizeRuntimeScopeOptions(options);
    const targetRoot = await workspaceRootFromOptions(normalizedOptions);
    const entry = await packageEntryFromSource(source, targetRoot, normalizedOptions);
    await writeWorkspaceConfig(targetRoot, upsertPackage(await readWorkspaceConfig(targetRoot), entry));
    console.log(`Added ${entry.name}. Preview: agentwheel plan - Apply: agentwheel install`);
  });

program
  .command("pin")
  .description("pin configured revisions or replace package declarations without touching runtimes")
  .argument("[alias]", "exact configured package alias")
  .argument("[commit]", "exact 40-hex commit SHA")
  .option("--user", "use the user workspace", false)
  .option("--local", "use the nearest local workspace", false)
  .option("--fleet <id>", "use one registered named fleet")
  .option("-t, --target-root <path>", "explicit workspace root")
  .option("--pins-file <path>", "JSON array of {alias, commit, select?} pins in one mutation")
  .option("--packages-file <path>", "JSON array replacing the complete configured packages list")
  .option("--dry-run", "print the complete proposed config as JSON without writing", false)
  .option("--select <type/name>", "replace the complete selection (repeatable or comma-separated)", collectSelectOption)
  .action(async (alias, commit, options) => {
    const workspaceRoot = await workspaceRootFromOptions(normalizeRuntimeScopeOptions(options));
    const positional = alias !== undefined || commit !== undefined || options.select !== undefined;
    if (options.packagesFile ? positional || options.pinsFile : options.pinsFile ? positional : !alias || !commit) {
      throw new Error("Choose pin <alias> <commit> [--select ...], --pins-file <path>, or --packages-file <path>, exclusively.");
    }
    const inputFile = options.packagesFile ?? options.pinsFile;
    const input: unknown = inputFile
      ? JSON.parse(await readFile(resolve(inputFile), "utf8"))
      : [{ alias, commit, ...(options.select === undefined ? {} : { select: options.select }) }];
    const config = await pinConfiguredPackages(workspaceRoot, input, {
      dryRun: options.dryRun,
      replacePackages: options.packagesFile !== undefined,
      beforeWrite: (proposed) => refuseNewPinCollisions(workspaceRoot, proposed, (message) => console.warn(message)),
    });
    if (options.dryRun) console.log(JSON.stringify(config, null, 2));
    else console.log("Pinned configured packages. Preview: agentwheel plan - Apply: agentwheel install");
  });

program
  .command("list")
  .description("list artifacts exposed by a package source")
  .argument("<source>", "package source")
  .option("--driver <driver>", "source driver")
  .option("--user", "use the user workspace", false)
  .option("--local", "use the nearest local workspace", false)
  .option("--fleet <id>", "use one registered named fleet")
  .option("-t, --target-root <path>", "explicit workspace root")
  .option("--select <type/name>", "select an artifact by type/name (repeatable or comma-separated)", collectSelectOption, [] as string[])
  .option("--skill <name>", "select a skill by name (repeatable or comma-separated)", collectSkillOption, [] as string[])
  .action(async (source, options) => {
    const targetRoot = await workspaceContextRootFromOptions(normalizeRuntimeScopeOptions(options));
    const resolvedInput = await resolvePackageSource(source, targetRoot);
    const selectedArtifacts = selectedArtifactsFromOptionsOrRegistry(options, resolvedInput.registryEntry);
    const driver = getSourceDriver(options.driver ?? inferSourceDriverName(resolvedInput.source));
    const resolved = await driver.export(await driver.translate(await driver.fetch(await driver.resolve(resolvedInput.source, { cacheRoot: join(targetRoot, ".agentwheel", "cache") }))));
    try {
      const artifacts = filterArtifactsBySelection(await driver.list(resolved), selectedArtifacts);
      for (const artifact of artifacts) {
        console.log(`${artifact.type}\t${artifact.name}\t${artifact.relativePath}`);
      }
    } finally {
      await releaseGitSnapshotLease(resolved.cacheLeasePath);
    }
  });

program
  .command("search")
  .description("search registry and public catalogue artifacts")
  .argument("<query>", "search query")
  .option("--json", "print the versioned search response as JSON", false)
  .option("--scope <scope>", "search scope: all, registry, enriched, or vercel", "all")
  .option("--type <type>", "artifact type: package, skill, plugin, mcp, or adapter")
  .option("--ecosystem <ecosystem>", "ecosystem: official, openpack, mcp-registry, clawhub, skillkit, or vercel")
  .option("--limit <n>", "maximum number of results (1-100)", "20")
  .option("--include-archived", "include archived catalogue entries", false)
  .option("--refresh", "refresh registry and catalogue caches", false)
  .option("--offline", "use compatible local caches without network access", false)
  .option("--semantic", "rank published catalogue entries with the verified semantic index", false)
  .option("--user", "use the user workspace", false)
  .option("--local", "use the nearest local workspace", false)
  .option("--fleet <id>", "use one registered named fleet")
  .option("-t, --target-root <path>", "explicit workspace root")
  .action(async (query: string, options: SearchCliOptions) => {
    const trimmedQuery = query.trim();
    if (!trimmedQuery) {
      throw new Error("Search query must not be empty.");
    }
    const scope = parseSearchScope(options.scope);
    const type = options.type === undefined ? undefined : parseSearchType(options.type);
    const ecosystem = options.ecosystem === undefined ? undefined : parseSearchEcosystem(options.ecosystem);
    const limit = parseSearchLimit(options.limit);
    if (options.refresh && options.offline) {
      throw new Error("--refresh cannot be used with --offline.");
    }
    if (options.semantic && scope === "registry") {
      throw new Error("--semantic requires a catalogue scope: all, enriched, or vercel.");
    }

    const warning = (message: string) => console.error(message);
    const targetRoot = await workspaceContextRootFromOptions(normalizeRuntimeScopeOptions(options));
    const registryRequest = scope === "all" || scope === "registry"
      ? new RegistryClient({ workspaceRoot: targetRoot, offline: options.offline, warn: warning }).getIndex({ refresh: options.refresh })
      : undefined;
    const catalogueRequest = scope === "all" || scope === "enriched" || scope === "vercel"
      ? new CatalogueClient({ offline: options.offline, warn: warning }).getIndex({ refresh: options.refresh || (options.semantic && !options.offline) })
      : undefined;
    const [registryIndex, catalogueIndex] = await Promise.all([registryRequest, catalogueRequest]);

    const entries = buildSearchEntries({
      registry: registryIndex?.entries,
      enriched: scope === "all" || scope === "enriched" ? catalogueIndex?.enriched : undefined,
      vercel: scope === "all" || scope === "vercel" ? catalogueIndex?.vercel : undefined,
    });
    const results = options.semantic
      ? await new SemanticSearchClient({ warn: warning }).search({
        query: trimmedQuery,
        entries,
        catalogueDigests: catalogueIndex?.sourceDigests,
        type,
        ecosystem,
        limit,
        includeArchived: options.includeArchived,
      })
      : searchEntries(entries, trimmedQuery, {
        type,
        ecosystem,
        limit,
        includeArchived: options.includeArchived,
      });
    const loadedIndexes = [registryIndex, catalogueIndex].filter((index) => index !== undefined);
    const response = {
      schemaVersion: 1,
      query: trimmedQuery,
      scope,
      fromCache: loadedIndexes.every((index) => index.fromCache),
      results,
      ...(options.semantic ? { searchMode: "semantic" as const } : {}),
    } satisfies SearchResponse;

    if (options.json) {
      console.log(JSON.stringify(response, null, 2));
      return;
    }
    printSearchResults(trimmedQuery, results);
  });

program
  .command("try")
  .description("read and validate one skill for the current task without installing it")
  .argument("<source>", "package source")
  .option("--driver <driver>", "source driver")
  .option("--json", "print the read-only skill trial as JSON", false)
  .option("--user", "use the user workspace", false)
  .option("--local", "use the nearest local workspace", false)
  .option("--fleet <id>", "use one registered named fleet")
  .option("-t, --target-root <path>", "explicit workspace root")
  .option("--select <type/name>", "select exactly one skill artifact", collectSelectOption, [] as string[])
  .option("--skill <name>", "select exactly one skill by name", collectSkillOption, [] as string[])
  .action(async (source: string, options: SkillTrialCliOptions) => {
    const targetRoot = await workspaceContextRootFromOptions(normalizeRuntimeScopeOptions(options));
    const resolvedInput = await resolvePackageSource(source, targetRoot);
    const driver = getSourceDriver(options.driver ?? inferSourceDriverName(resolvedInput.source));
    const resolved = await driver.export(await driver.translate(await driver.fetch(await driver.resolve(resolvedInput.source, {
      cacheRoot: join(targetRoot, ".agentwheel", "cache"),
    }))));
    try {
      const trial = await createSkillTrial(driver, resolved, selectedArtifactsFromOptionsOrRegistry(options, resolvedInput.registryEntry));
      if (options.json) {
        console.log(JSON.stringify(trial, null, 2));
        return;
      }
      console.log(`Read-only skill trial: ${trial.skill.name}`);
      console.log(`Source: ${trial.source}`);
      console.log(`Description: ${trial.skill.frontmatter.description}`);
      console.log("No configuration or runtime files were changed.");
      console.log("\n--- SKILL.md ---\n");
      console.log(trial.skill.content);
    } finally {
      await releaseGitSnapshotLease(resolved.cacheLeasePath);
    }
  });

program
  .command("scan")
  .description("scan a package source for validation findings")
  .argument("<source>", "package source")
  .option("--driver <driver>", "source driver")
  .option("--user", "use the user workspace", false)
  .option("--local", "use the nearest local workspace", false)
  .option("--fleet <id>", "use one registered named fleet")
  .option("-t, --target-root <path>", "explicit workspace root")
  .action(async (source, options) => {
    const targetRoot = await workspaceContextRootFromOptions(normalizeRuntimeScopeOptions(options));
    const resolvedInput = await resolvePackageSource(source, targetRoot);
    const driver = getSourceDriver(options.driver ?? inferSourceDriverName(resolvedInput.source));
    const resolved = await driver.export(await driver.translate(await driver.fetch(await driver.resolve(resolvedInput.source, { cacheRoot: join(targetRoot, ".agentwheel", "cache") }))));
    try {
      const result = await driver.scan(resolved);
      if (result.findings.length === 0) {
        console.log("Scan ok: no findings");
      } else {
        for (const finding of result.findings) {
          console.log(`${finding.level.toUpperCase()}: ${finding.message}${finding.path ? ` (${finding.path})` : ""}`);
        }
      }
      if (!result.ok) process.exitCode = 1;
    } finally {
      await releaseGitSnapshotLease(resolved.cacheLeasePath);
    }
  });

program
  .command("plan")
  .description("preview what install would reconcile without writing")
  .argument("[name-or-source]", "configured package name/source or package source to preview")
  .option("--driver <driver>", "source driver")
  .option("--adapter <adapter>", "built-in adapter or comma-separated adapters")
  .option("-i, --installation-type <type>", "installation type (for example local or user)")
  .option("--user", "use the user workspace", false)
  .option("--local", "use the nearest local workspace", false)
  .option("--fleet <id>", "use one registered named fleet")
  .option("--adapter-config <path>", "adapter JSON/JSONC file")
  .option("--adapter-module <path>", "local programmatic adapter module")
  .option("--allow-adapter-code", "allow loading local adapter code", false)
  .option("-t, --target-root <path>", "runtime/project root")
  .option("--agent <name>", "named agent from merged config")
  .option("--all", "run for every configured agent", false)
  .option("--all-detected", "run for every runtime directory detected in the target root", false)
  .option("--profile <name>", "workspace runtime profile")
  .option("--mode <mode>", "pinned or tracking")
  .option("--artifact <type/name>", "install only one configured artifact while preserving sibling state")
  .option("--retire-owner <alias>", "retire one unconfigured package alias from a byte-identical focused skill")
  .option("--select <type/name>", "select an artifact by type/name (repeatable or comma-separated)", collectSelectOption, [] as string[])
  .option("--skill <name>", "select a skill by name (repeatable or comma-separated)", collectSkillOption, [] as string[])
  .option("--with-suggestions", "include suggested companion artifacts for selected roots", false)
  .option("--suggestion <alias>", "include one suggested companion alias (repeatable or comma-separated)", collectSuggestionOption, [] as string[])
  .option("--override <source-or-package::type/name>", "for source previews, allow the source to replace a colliding artifact (repeatable)", collectOverrideOption, [] as string[])
  .option("--dry-run", "accepted for symmetry; plan never writes", false)
  .option("--adopt", "adopt unmanaged destinations; managed drift and foreign ownership remain protected", false)
  .option("--format <fmt>", "output format: human|json|mermaid|html", "human")
  .option("--json", "print the resolved plan as JSON", false)
  .option("--force-drift", "replace drifted managed artifacts during install planning", false)
  .option("--force-foreign-state", "plan even when another workspace owns install state at the same paths", false)
  .option("--force-conflict", "adopt unmanaged destinations when their content already matches the desired artifact", false)
  .option("--replace-conflict", "replace unmanaged destinations even when their content differs", false)
  .option("--recover-legacy-state", "build a stable state while preserving invalid legacy candidates", false)
  .option("--no-deps", "resolve only root sources and ignore requires with a warning")
  .option("--only-source", "exclude unrelated configured workspace packages", false)
  .option("--frozen-lock", "resolve strictly from the existing graph lock and cached sources", false)
  .option("--offline", "resolve strictly from graph locks and local caches", false)
  .option("--refresh", "refresh available package versions even when the version-index TTL is fresh", false)
  .option("--yes", "trust all new transitive sources", false)
  .option("--trust <pattern>", "pre-approve a transitive source glob (repeatable)", collectTrustOption, [] as string[])
  .action(async (source, options) => {
    await runInstallCommand(source, { ...options, dryRun: true }, { apply: false });
  });

program
  .command("install")
  .description("install configured packages into runtime targets")
  .argument("[name-or-source]", "configured package name/source or package source to add and install")
  .option("--driver <driver>", "source driver")
  .option("--adapter <adapter>", "built-in adapter or comma-separated adapters")
  .option("-i, --installation-type <type>", "installation type (for example local or user)")
  .option("--user", "use the user workspace", false)
  .option("--local", "use the nearest local workspace", false)
  .option("--fleet <id>", "use one registered named fleet")
  .option("--adapter-config <path>", "adapter JSON/JSONC file")
  .option("--adapter-module <path>", "local programmatic adapter module")
  .option("--allow-adapter-code", "allow loading local adapter code", false)
  .option("-t, --target-root <path>", "runtime/project root")
  .option("--agent <name>", "named agent from merged config")
  .option("--all", "run for every configured agent", false)
  .option("--all-detected", "run for every runtime directory detected in the target root", false)
  .option("--mode <mode>", "pinned or tracking")
  .option("--artifact <type/name>", "install only one configured artifact while preserving sibling state")
  .option("--retire-owner <alias>", "retire one unconfigured package alias from a byte-identical focused skill")
  .option("--select <type/name>", "select an artifact by type/name (repeatable or comma-separated)", collectSelectOption, [] as string[])
  .option("--skill <name>", "select a skill by name (repeatable or comma-separated)", collectSkillOption, [] as string[])
  .option("--with-suggestions", "include suggested companion artifacts for selected roots", false)
  .option("--suggestion <alias>", "include one suggested companion alias (repeatable or comma-separated)", collectSuggestionOption, [] as string[])
  .option("--override <source-or-package::type/name>", "when adding a source, allow it to replace a colliding artifact (repeatable)", collectOverrideOption, [] as string[])
  .option("--profile <name>", "workspace runtime profile")
  .option("--dry-run", "show plan without writing", false)
  .option("--adopt", "adopt unmanaged destinations; managed drift and foreign ownership remain protected", false)
  .option("--format <fmt>", "output format: human|json|mermaid|html", "human")
  .option("--json", "print the resolved plan as JSON", false)
  .option("--force-drift", "replace drifted managed artifacts", false)
  .option("--force-foreign-state", "plan even when another workspace owns install state at the same paths", false)
  .option("--force-conflict", "adopt unmanaged destinations when their content already matches the desired artifact", false)
  .option("--replace-conflict", "replace unmanaged destinations even when their content differs", false)
  .option("--recover-legacy-state", "build a stable state while preserving invalid legacy candidates", false)
  .option("--execute-plugins", "execute semantic plugin installs", false)
  .option("--reload-runtimes", "run configured runtime reload commands after executed semantic plugin changes", false)
  .option("--restart-runtimes", "alias for --reload-runtimes", false)
  .option("--no-deps", "resolve only root sources and ignore requires with a warning")
  .option("--only-source", "exclude unrelated configured workspace packages", false)
  .option("--frozen-lock", "resolve strictly from the existing graph lock and cached sources", false)
  .option("--offline", "resolve strictly from graph locks and local caches", false)
  .option("--refresh", "refresh available package versions even when the version-index TTL is fresh", false)
  .option("--yes", "trust all new transitive sources", false)
  .option("--trust <pattern>", "pre-approve a transitive source glob (repeatable)", collectTrustOption, [] as string[])
  .addHelpText("after", "\nScoped install never removes files owned only by other configured packages; run a full install to reconcile those removals.\n")
  .action(async (source, options) => {
    await runInstallCommand(source, options, { apply: !options.dryRun });
  });

program
  .command("serve")
  .description("serve a read-only live dashboard for the resolved install plan")
  .argument("[name-or-source]", "configured package name/source or package source to preview")
  .option("--driver <driver>", "source driver")
  .option("--adapter <adapter>", "built-in adapter or comma-separated adapters")
  .option("-i, --installation-type <type>", "installation type (for example local or user)")
  .option("--user", "use the user workspace", false)
  .option("--local", "use the nearest local workspace", false)
  .option("--fleet <id>", "use one registered named fleet")
  .option("--adapter-config <path>", "adapter JSON/JSONC file")
  .option("--adapter-module <path>", "local programmatic adapter module")
  .option("--allow-adapter-code", "allow loading local adapter code", false)
  .option("-t, --target-root <path>", "runtime/project root")
  .option("--agent <name>", "named agent from merged config")
  .option("--all", "run for every configured agent", false)
  .option("--all-detected", "run for every runtime directory detected in the target root", false)
  .option("--profile <name>", "workspace runtime profile")
  .option("--mode <mode>", "pinned or tracking")
  .option("--select <type/name>", "select an artifact by type/name (repeatable or comma-separated)", collectSelectOption, [] as string[])
  .option("--skill <name>", "select a skill by name (repeatable or comma-separated)", collectSkillOption, [] as string[])
  .option("--with-suggestions", "include suggested companion artifacts for selected roots", false)
  .option("--suggestion <alias>", "include one suggested companion alias (repeatable or comma-separated)", collectSuggestionOption, [] as string[])
  .option("--override <source-or-package::type/name>", "for source previews, allow the source to replace a colliding artifact (repeatable)", collectOverrideOption, [] as string[])
  .option("--force-drift", "replace drifted managed artifacts during install planning", false)
  .option("--force-foreign-state", "plan even when another workspace owns install state at the same paths", false)
  .option("--force-conflict", "adopt unmanaged destinations when their content already matches the desired artifact", false)
  .option("--replace-conflict", "replace unmanaged destinations even when their content differs", false)
  .option("--no-deps", "resolve only root sources and ignore requires with a warning")
  .option("--only-source", "exclude unrelated configured workspace packages", false)
  .option("--frozen-lock", "resolve strictly from the existing graph lock and cached sources", false)
  .option("--offline", "resolve strictly from graph locks and local caches", false)
  .option("--refresh", "refresh available package versions even when the version-index TTL is fresh", false)
  .option("--yes", "trust all new transitive sources", false)
  .option("--trust <pattern>", "pre-approve a transitive source glob (repeatable)", collectTrustOption, [] as string[])
  .option("--bind <addr>", "interface to bind", "127.0.0.1")
  .option("--port <n>", "TCP port (0 selects an ephemeral port)", "8765")
  .option("--interval <seconds>", "background re-render cadence in seconds", "60")
  .option("--once", "render once and skip the background re-render loop", false)
  .action(async (source, options) => {
    await servePlanDashboard({
      bind: options.bind,
      port: parseServePort(options.port),
      intervalSeconds: parseServeIntervalSeconds(options.interval),
      once: options.once === true,
      buildReport: () => buildPlanReport(source, options),
    });
  });

program
  .command("sync", { hidden: true })
  .argument("[name-or-source]", "configured package name/source or package source")
  .option("--driver <driver>", "source driver")
  .option("--adapter <adapter>", "built-in adapter or comma-separated adapters")
  .option("-i, --installation-type <type>", "installation type (for example local or user)")
  .option("--user", "use the user workspace", false)
  .option("--local", "use the nearest local workspace", false)
  .option("--fleet <id>", "use one registered named fleet")
  .option("--adapter-config <path>", "adapter JSON/JSONC file")
  .option("--adapter-module <path>", "local programmatic adapter module")
  .option("--allow-adapter-code", "allow loading local adapter code", false)
  .option("-t, --target-root <path>", "runtime/project root")
  .option("--agent <name>", "named agent from merged config")
  .option("--all", "run for every configured agent", false)
  .option("--all-detected", "run for every runtime directory detected in the target root", false)
  .option("--mode <mode>", "pinned or tracking")
  .option("--select <type/name>", "select an artifact by type/name (repeatable or comma-separated)", collectSelectOption, [] as string[])
  .option("--skill <name>", "select a skill by name (repeatable or comma-separated)", collectSkillOption, [] as string[])
  .option("--with-suggestions", "include suggested companion artifacts for selected roots", false)
  .option("--suggestion <alias>", "include one suggested companion alias (repeatable or comma-separated)", collectSuggestionOption, [] as string[])
  .option("--override <source-or-package::type/name>", "when adding a source, allow it to replace a colliding artifact (repeatable)", collectOverrideOption, [] as string[])
  .option("--profile <name>", "workspace runtime profile")
  .option("--dry-run", "show plan without writing", false)
  .option("--force-drift", "replace drifted managed artifacts", false)
  .option("--force-foreign-state", "plan even when another workspace owns install state at the same paths", false)
  .option("--force-conflict", "adopt unmanaged destinations when their content already matches the desired artifact", false)
  .option("--replace-conflict", "replace unmanaged destinations even when their content differs", false)
  .option("--execute-plugins", "execute semantic plugin installs", false)
  .option("--reload-runtimes", "run configured runtime reload commands after executed semantic plugin changes", false)
  .option("--restart-runtimes", "alias for --reload-runtimes", false)
  .option("--no-deps", "resolve only root sources and ignore requires with a warning")
  .option("--only-source", "exclude unrelated configured workspace packages", false)
  .option("--frozen-lock", "resolve strictly from the existing graph lock and cached sources", false)
  .option("--offline", "resolve strictly from graph locks and local caches", false)
  .option("--refresh", "refresh available package versions even when the version-index TTL is fresh", false)
  .option("--yes", "trust all new transitive sources", false)
  .option("--trust <pattern>", "pre-approve a transitive source glob (repeatable)", collectTrustOption, [] as string[])
  .action(async (source, options) => {
    console.error("warning: 'agentwheel sync' is deprecated and will be removed in 0.10. Use 'agentwheel install'.");
    await runInstallCommand(source, options, { apply: !options.dryRun });
  });

program
  .command("update")
  .description("re-resolve tracking packages, then apply the result")
  .argument("[name]", "configured package name or source to update")
  .option("--adapter <adapter>", "built-in adapter or comma-separated adapters")
  .option("-i, --installation-type <type>", "installation type (for example local or user)")
  .option("--user", "use the user workspace", false)
  .option("--local", "use the nearest local workspace", false)
  .option("--fleet <id>", "use one registered named fleet")
  .option("-t, --target-root <path>", "workspace root")
  .option("--agent <name>", "named agent from merged config")
  .option("--all", "run for every configured agent", false)
  .option("--profile <name>", "workspace runtime profile")
  .option("--dry-run", "show plans without writing", false)
  .option("--force-drift", "replace drifted managed artifacts", false)
  .option("--force-foreign-state", "plan even when another workspace owns install state at the same paths", false)
  .option("--force-conflict", "adopt unmanaged destinations when their content already matches the desired artifact", false)
  .option("--replace-conflict", "replace unmanaged destinations even when their content differs", false)
  .option("--recover-legacy-state", "build a stable state while preserving invalid legacy candidates", false)
  .option("--execute-plugins", "execute semantic plugin installs", false)
  .option("--reload-runtimes", "run configured runtime reload commands after executed semantic plugin changes", false)
  .option("--restart-runtimes", "alias for --reload-runtimes", false)
  .option("--allow-adapter-code", "allow loading local adapter code from configured packages", false)
  .option("--select <type/name>", "temporarily select an artifact by type/name (repeatable or comma-separated)", collectSelectOption, [] as string[])
  .option("--artifact <type/name>", "update only one configured artifact while preserving sibling state")
  .option("--skill <name>", "temporarily select a skill by name (repeatable or comma-separated)", collectSkillOption, [] as string[])
  .option("--dependency <name-or-source>", "update one tracking dependency while keeping unrelated graph nodes locked (repeatable)", collectDependencyOption, [] as string[])
  .option("--with-suggestions", "include suggested companion artifacts for selected roots", false)
  .option("--suggestion <alias>", "include one suggested companion alias (repeatable or comma-separated)", collectSuggestionOption, [] as string[])
  .option("--no-deps", "resolve only root sources and ignore requires with a warning")
  .option("--only-source", "exclude unrelated configured workspace packages", false)
  .option("--frozen-lock", "resolve strictly from the existing graph lock and cached sources", false)
  .option("--offline", "resolve strictly from graph locks and local caches", false)
  .option("--refresh", "refresh available package versions even when the version-index TTL is fresh", false)
  .option("--yes", "trust all new transitive sources", false)
  .option("--trust <pattern>", "pre-approve a transitive source glob (repeatable)", collectTrustOption, [] as string[])
  .action(async (name, options) => {
    if (options.onlySource && options.dependency.length > 0) throw new Error("--only-source cannot be combined with --dependency.");
    if (options.onlySource && !name) throw new Error("--only-source requires a configured package argument.");
    if (name && options.dependency.length > 0) throw new Error("A package argument cannot be combined with --dependency.");
    if (options.dependency.length > 0 && (options.select.length > 0 || options.skill.length > 0)) {
      throw new Error("--dependency cannot be combined with --select or --skill; package selections remain unchanged.");
    }
    if (options.dependency.length > 0 && (options.frozenLock || options.offline)) {
      throw new Error("--dependency cannot be combined with --frozen-lock or --offline.");
    }
    if (options.artifact && !name) throw new Error("--artifact requires a configured package argument.");
    if (options.artifact && (options.select.length > 0 || options.skill.length > 0 || options.dependency.length > 0)) {
      throw new Error("--artifact cannot be combined with --select, --skill, or --dependency.");
    }
    const focusedArtifact = options.artifact ? parseFocusedArtifact(options.artifact) : undefined;
    const normalizedOptions = normalizeRuntimeScopeOptions(options);
    const composite = await resolveSelectedCompositeProfile(normalizedOptions);
    if (composite) {
      if (focusedArtifact) throw new Error("--artifact does not support composite profiles; select one concrete profile or agent.");
      await runCompositeUpdate(composite.workspaceRoot, composite.name, composite.profile, name, normalizedOptions);
      return;
    }
    const targets = await resolveCliTargets(normalizedOptions, { preferAllProfile: true });
    for (const target of targets) {
      await runConfiguredGraphPackages(target, { ...normalizedOptions, scope: name, focusedArtifact }, { mode: "update" });
    }
  });

program
  .command("skill")
  .description("operate on configured skills")
  .addCommand(
    new Command("update")
      .description("reconcile one skill through its configured owning package")
      .argument("<name>", "configured skill name")
      .option("--package <name>", "owning configured package when automatic ownership is ambiguous")
      .option("--adapter <adapter>", "built-in adapter or comma-separated adapters")
      .option("-i, --installation-type <type>", "installation type (for example local or user)")
      .option("--user", "use the user workspace", false)
      .option("--local", "use the nearest local workspace", false)
      .option("--fleet <id>", "use one registered named fleet")
      .option("-t, --target-root <path>", "workspace root")
      .option("--agent <name>", "named agent from merged config")
      .option("--all", "run for every configured agent", false)
      .option("--profile <name>", "workspace runtime profile")
      .option("--dry-run", "show plans without writing", false)
      .option("--adopt", "replace unmanaged destinations in the owning package closure", false)
      .option("--force-drift", "replace drifted managed artifacts", false)
      .option("--force-foreign-state", "plan even when another workspace owns install state at the same paths", false)
      .option("--allow-adapter-code", "allow loading local adapter code from the owning package", false)
      .option("--no-deps", "resolve only the owning package and ignore its requires with a warning")
      .option("--frozen-lock", "resolve strictly from the existing graph lock and cached sources", false)
      .option("--offline", "resolve strictly from graph locks and local caches", false)
      .option("--refresh", "refresh available package versions even when the version-index TTL is fresh", false)
      .option("--yes", "trust all new transitive sources", false)
      .option("--trust <pattern>", "pre-approve a transitive source glob (repeatable)", collectTrustOption, [] as string[])
      .action(async (name, options) => {
        await runSkillUpdateCommand(name, options);
      }),
  );

program
  .command("deps")
  .description("inspect the OpenPack dependency graph")
  .addCommand(
    new Command("tree")
      .description("print the OpenPack dependency graph")
      .argument("[source]", "optional package source to resolve")
      .option("--adapter <adapter>", "built-in adapter or comma-separated adapters")
      .option("-i, --installation-type <type>", "installation type (for example local or user)")
      .option("--user", "use the user workspace", false)
      .option("--local", "use the nearest local workspace", false)
      .option("--fleet <id>", "use one registered named fleet")
      .option("--adapter-config <path>", "adapter JSON/JSONC file")
      .option("--adapter-module <path>", "local programmatic adapter module")
      .option("--allow-adapter-code", "allow loading local adapter code", false)
      .option("-t, --target-root <path>", "runtime/project root")
      .option("--agent <name>", "named agent from merged config")
      .option("--all", "run for every configured agent", false)
      .option("--mode <mode>", "pinned or tracking")
      .option("--select <type/name>", "select an artifact by type/name (repeatable or comma-separated)", collectSelectOption, [] as string[])
      .option("--skill <name>", "select a skill by name (repeatable or comma-separated)", collectSkillOption, [] as string[])
      .option("--with-suggestions", "include suggested companion artifacts for selected roots", false)
      .option("--suggestion <alias>", "include one suggested companion alias (repeatable or comma-separated)", collectSuggestionOption, [] as string[])
      .option("--no-deps", "resolve only root sources and ignore requires with a warning")
      .option("--frozen-lock", "resolve strictly from the existing graph lock and cached sources", false)
      .option("--offline", "resolve strictly from graph locks and local caches", false)
      .option("--yes", "trust all new transitive sources", false)
      .option("--trust <pattern>", "pre-approve a transitive source glob (repeatable)", collectTrustOption, [] as string[])
      .action(async (source, options) => {
        const normalizedOptions = normalizeRuntimeScopeOptions(options, { defaultUser: shouldDefaultUserInstall(source, options) });
        const targets = await resolveCliTargets(normalizedOptions);
        for (const target of targets) {
          if (source) {
            for (const result of await buildGraphPlansForTarget(
              target,
              source,
              normalizedOptions,
              { mode: "install", readOnly: true },
            )) {
              console.log(formatDependencyTree(result.graph).join("\n"));
              for (const decision of result.bundle.graphLock.canonical.namespacing) {
                console.log(`NAMESPACE ${decision.graphNodeId}:${decision.type}/${decision.name} -> ${decision.type}/${decision.installName} (${decision.reason})`);
              }
              for (const decision of result.bundle.graphLock.canonical.overrides) {
                console.log(`OVERRIDE ${decision.graphNodeId}:${decision.type}/${decision.name} replaces ${decision.overriddenGraphNodeId}:${decision.type}/${decision.name} via ${decision.rootId} (${decision.selector})`);
              }
              await rm(result.bundle.root, { recursive: true, force: true });
            }
            continue;
          }
          const { lock } = await readTargetGraphLock(target, normalizedOptions);
          console.log(formatLockDependencyTree(lock));
        }
      }),
  )
  .addCommand(
    new Command("why")
      .description("explain why an artifact is installed")
      .argument("<selector>", "installed path, type/installName, or graphNodeId:type/name")
      .option("--adapter <adapter>", "built-in adapter or comma-separated adapters")
      .option("-i, --installation-type <type>", "installation type (for example local or user)")
      .option("--user", "use the user workspace", false)
      .option("--local", "use the nearest local workspace", false)
      .option("--fleet <id>", "use one registered named fleet")
      .option("--adapter-config <path>", "adapter JSON/JSONC file")
      .option("--adapter-module <path>", "local programmatic adapter module")
      .option("--allow-adapter-code", "allow loading local adapter code", false)
      .option("-t, --target-root <path>", "runtime/project root")
      .option("--agent <name>", "named agent from merged config")
      .option("--all", "run for every configured agent", false)
      .action(async (selector, options) => {
        const normalizedOptions = normalizeRuntimeScopeOptions(options);
        const targets = await resolveCliTargets(normalizedOptions);
        for (const target of targets) {
          const state = await resolveCliTargetState(target, normalizedOptions);
          if (!state.graphLock) {
            throw new Error(`No graph lock for ${state.adapter.name} at ${target.targetRoot}: ${state.stableGraphLockPath}`);
          }
          console.log(formatDepsWhy(state.graphLock, state.manifest, selector));
        }
      }),
  );

program
  .command("registry")
  .description("manage optional registry indexes")
  .addCommand(
    new Command("update")
      .description("refresh the local registry cache")
      .option("--user", "use the user workspace", false)
      .option("--local", "use the nearest local workspace", false)
      .option("--fleet <id>", "use one registered named fleet")
      .option("-t, --target-root <path>", "explicit workspace root")
      .action(async (options) => {
        const workspaceRoot = await workspaceContextRootFromOptions(normalizeRuntimeScopeOptions(options));
        const client = new RegistryClient({ workspaceRoot, warn: (message) => console.warn(message) });
        const index = await client.getIndex({ refresh: true });
        console.log(`Registry refreshed: ${index.entries.length} entries from ${index.sources.join(", ")}`);
      }),
  )
  .addCommand(
    new Command("list")
      .description("list available registry entries")
      .option("--user", "use the user workspace", false)
      .option("--local", "use the nearest local workspace", false)
      .option("--fleet <id>", "use one registered named fleet")
      .option("-t, --target-root <path>", "explicit workspace root")
      .action(async (options) => {
        const workspaceRoot = await workspaceContextRootFromOptions(normalizeRuntimeScopeOptions(options));
        const client = new RegistryClient({ workspaceRoot, warn: (message) => console.warn(message) });
        printRegistryEntries((await client.getIndex()).entries);
      }),
  )
  .addCommand(
    new Command("publish")
      .description("draft a catalogue submission for a public source")
      .argument("<source>", "public resource source or GitHub URL")
      .option("--name <name>", "registry short name")
      .option("--type <type>", "entry type (package, skill, plugin, mcp, or adapter)")
      .option("--description <text>", "short catalogue description")
      .option("--tag <tag>", "search tag (repeatable or comma-separated)", collectTagOption, [] as string[])
      .option("--select <type/name>", "selected artifact inside a larger package (repeatable or comma-separated)", collectSelectOption, [] as string[])
      .option("--skill <name>", "selected skill inside a larger package (repeatable or comma-separated)", collectSkillOption, [] as string[])
      .option("--json", "print only the registry entry JSON", false)
      .action(async (source, options) => {
        const draft = createRegistryPublishDraft(source, {
          name: options.name,
          type: options.type,
          description: options.description,
          tags: options.tag,
          select: options.select,
          skills: options.skill,
        });
        if (options.json) {
          console.log(JSON.stringify(draft.entry, null, 2));
          return;
        }
        console.log("Draft registry entry:");
        console.log(JSON.stringify(draft.entry, null, 2));
        console.log("");
        console.log(`Verify: ${draft.installCommand}`);
        if (!draft.entry.description) console.log("Tip: add --description \"...\" or fill the description before submitting.");
        console.log("");
        console.log("Submit:");
        console.log(draft.issueUrl);
      }),
  );

program
  .command("trust")
  .description("manage persisted source trust decisions")
  .addCommand(
    new Command("forget")
      .description("forget a persisted trusted source pattern")
      .argument("<pattern>", "trusted source glob to revoke")
      .option("--user", "use the user workspace", false)
      .option("--local", "use the nearest local workspace", false)
      .option("--fleet <id>", "use one registered named fleet")
      .option("-t, --target-root <path>", "explicit workspace root")
      .action(async (pattern, options) => {
        const normalized = normalizeRuntimeScopeOptions(options);
        const removed = await forgetTrustedSources(await workspaceRootFromOptions(normalized), pattern);
        if (removed.length === 0) {
          console.log(`No persisted trust matched ${pattern}.`);
          return;
        }
        console.log(`Forgot ${removed.length} trusted source${removed.length === 1 ? "" : "s"}:`);
        for (const source of removed) console.log(`- ${source}`);
      }),
  );

program
  .command("package")
  .description("validate and migrate OpenPack packages")
  .addCommand(
    new Command("validate")
      .description("validate an OpenPack package manifest and local composition")
      .argument("[source]", "package directory", ".")
      .action(async (source) => {
        const result = await validatePackage(source);
        for (const finding of result.findings) {
          console.log(`${finding.level.toUpperCase()}: ${finding.message}${finding.path ? ` (${finding.path})` : ""}`);
        }
        if (result.findings.length === 0) {
          console.log(`Package validate ok${result.manifestPath ? `: ${result.manifestPath}` : ""}`);
        }
        if (!result.ok) process.exitCode = 1;
      }),
  )
  .addCommand(
    new Command("migrate")
      .description("rename agentwheel.json(c) to openpack.json(c) and upgrade schemaVersion")
      .argument("[path]", "package directory", ".")
      .action(async (path) => {
        const result = await migratePackageManifest(path);
        console.log(result.message);
      }),
  );

program
  .command("remember")
  .description("append text to the local instructions overlay")
  .requiredOption("--runtime <runtime>", "runtime/adapter name")
  .option("--user", "use the user workspace", false)
  .option("--local", "use the nearest local workspace", false)
  .option("--fleet <id>", "use one registered named fleet")
  .option("-t, --target-root <path>", "explicit workspace root")
  .argument("<text>", "text to append to the local instructions overlay")
  .action(async (text, options) => {
    const targetRoot = await workspaceRootFromOptions(normalizeRuntimeScopeOptions(options));
    const result = await remember(targetRoot, options.runtime, text);
    console.log(`Remembered in ${result.overlayPath}.`);
    console.log(nextInstallNudge());
  });

const ownershipCommand = program
  .command("ownership")
  .description("inspect and transfer manifest ownership without rewriting runtime artifacts");

ownershipCommand
  .command("release-claim")
  .description("release one exact plain ownership claim while preserving runtime bytes and package declarations")
  .argument("<selector>", "exact artifact selector in type/name form")
  .requiredOption("--path <relative-path>", "exact owned runtime path from the install manifest")
  .requiredOption("--state-key <key>", "exact source install-manifest state key")
  .requiredOption("--from-workspace-root <path>", "exact current workspace owner root")
  .option("--from-fleet-id <id>", "qualify the recorded owner with its Fleet id")
  .option("--fleet <id>", "governing registered Fleet workspace")
  .option("--user", "use the user workspace", false)
  .option("--local", "use the nearest local workspace", false)
  .option("--adapter <adapter>", "built-in adapter")
  .option("--adapter-config <path>", "adapter JSON/JSONC file")
  .option("-i, --installation-type <type>", "exact installation type")
  .option("-t, --target-root <path>", "runtime/project root")
  .option("--agent <name>", "configured agent resolving to one local target")
  .option("--profile <name>", "profile resolving to one local target")
  .option("--plan-digest <sha256>", "reviewed plan digest; required with --apply")
  .option("--expected-source-revision <sha256>", "reviewed source manifest revision; required with --apply")
  .option("--expected-inventory-revision <sha256>", "reviewed manifest inventory revision; required with --apply")
  .option("--apply", "apply the exact reviewed metadata-only release", false)
  .option("--json", "print the complete plan or result as JSON", false)
  .action(async (selector, _options, command: Command) => {
    const options = command.optsWithGlobals();
    if (!options.reason) throw new Error("Ownership release requires --reason <why> for planning and applying.");
    const normalized = normalizeRuntimeScopeOptions(options);
    const targets = await resolveCliTargets(normalized);
    if (targets.length !== 1) throw new Error("Ownership release requires exactly one target.");
    const target = targets[0]!;
    const adapterOptions = adapterOptionsForTarget(target, normalized);
    const adapter = await resolveAdapterForTarget(target, adapterOptions);
    const installationType = normalized.installationType ?? target.installationType ?? resolveInstallationTypeForAdapter(adapter);
    const state = installStateForTarget(target, adapter, adapterOptions, installationType);
    const request = {
      workspaceRoot: await workspaceRootFromOptions(normalized),
      fromWorkspaceRoot: normalizeCliPath(options.fromWorkspaceRoot),
      fromFleetId: options.fromFleetId,
      targetRoot: state.installRoot,
      adapter: adapter.name,
      installationType,
      stateKey: options.stateKey,
      selector,
      path: options.path,
      reason: options.reason,
      planDigest: options.planDigest,
      expectedSourceRevision: options.expectedSourceRevision,
      expectedInventoryRevision: options.expectedInventoryRevision,
      operationId: options.operationId,
      noCommit: options.commit === false,
      transport: transportForTarget(target),
    };
    const result = options.apply ? await applyReleaseOwnership(request) : await planReleaseOwnership(request);
    if (options.json) { console.log(JSON.stringify(result, null, 2)); return; }
    console.log(`${options.apply ? "Released ownership claim" : "Ownership release plan"}: ${result.selector} at ${result.path}`);
    console.log(`Owner: ${result.owner}`);
    console.log(`Source: ${result.source.stateKey} revision ${result.source.revision}`);
    console.log(`Recorded hash: ${result.recordedHash}; actual runtime hash: ${result.runtimeHash}`);
    console.log(`Inventory revision: ${result.manifestInventoryRevision}`);
    console.log(`Plan digest: ${result.planDigest}`);
    if (!options.apply) console.log("Apply with this same scope and reason plus --apply --plan-digest, --expected-source-revision and --expected-inventory-revision from this plan.");
  });

ownershipCommand
  .command("handoff")
  .description("transfer one managed artifact between Agentwheel workspace roots")
  .argument("<selector>", "exact artifact selector in type/name form")
  .option("--from-workspace-root <path>", "current owning workspace root")
  .option("--from-fleet <id>", "qualify the current owner with a registered fleet id")
  .option("--from-unknown-owner", "hand off an artifact recorded as workspace:unknown", false)
  .requiredOption("--to-workspace-root <path>", "new owning workspace root")
  .option("--source-state-key <key>", "explicit source install-manifest state key for this handoff only")
  .option("--to-fleet <id>", "qualify the new owner with a registered fleet id")
  .option("--expected-hash <sha256>", "expected recorded artifact hash; required when applying")
  .option("--expected-revision <sha256>", "expected install manifest revision; required when applying")
  .option("--plan-digest <sha256>", "reviewed plan digest; required for run-as handoff")
  .option("--expected-inventory-revision <sha256>", "reviewed full inventory revision; required for run-as handoff")
  .option("--carry-drift", "accept a file or directory whose runtime differs from the recorded hash; the recorded hash is kept", false)
  .option("--expected-runtime-hash <sha256>", "expected drifted runtime hash; required when applying with --carry-drift")
  .option("--adapter <adapter>", "built-in adapter")
  .option("-i, --installation-type <type>", "installation type (for example local or user)")
  .option("--user", "use the user workspace", false)
  .option("--local", "use the nearest local workspace", false)
  .option("--fleet <id>", "use one registered named fleet")
  .option("--adapter-config <path>", "adapter JSON/JSONC file")
  .option("--adapter-module <path>", "local programmatic adapter module")
  .option("--allow-adapter-code", "allow loading local adapter code", false)
  .option("-t, --target-root <path>", "runtime/project root")
  .option("--agent <name>", "named agent from merged config")
  .option("--profile <name>", "workspace runtime profile (must resolve to one target)")
  .option("--dry-run", "validate all preconditions without writing the manifest", false)
  .option("--json", "print the complete deterministic ownership handoff plan", false)
  .action(async (selector, options) => {
    if (!options.dryRun && (!options.expectedHash || !options.expectedRevision)) {
      throw new Error("Applying an ownership handoff requires --expected-hash and --expected-revision from a reviewed --dry-run.");
    }
    if (Boolean(options.fromWorkspaceRoot) === (options.fromUnknownOwner === true)) {
      throw new Error("Ownership handoff requires exactly one of --from-workspace-root or --from-unknown-owner.");
    }
    if (options.fromFleet !== undefined && (!options.fromWorkspaceRoot || options.fromUnknownOwner)) {
      throw new Error("--from-fleet requires --from-workspace-root and cannot be combined with --from-unknown-owner.");
    }
    const fromWorkspaceRoot = options.fromWorkspaceRoot === undefined ? undefined : normalizeCliPath(options.fromWorkspaceRoot);
    const toWorkspaceRoot = normalizeCliPath(options.toWorkspaceRoot);
    // Owner qualification is independent of the workspace/target selected by --fleet.
    for (const [id, root, label] of [
      [options.fromFleet, fromWorkspaceRoot, "Source"],
      [options.toFleet, toWorkspaceRoot, "Destination"],
    ] as const) {
      if (id === undefined) continue;
      const fleet = await showRegisteredFleet(id);
      if (resolve(fleet.root) !== resolve(root!)) {
        throw new Error(`${label} fleet '${id}' is registered at ${fleet.root}, not ${root}.`);
      }
    }
    const normalizedOptions = normalizeRuntimeScopeOptions(options);
    const targets = await resolveCliTargets(normalizedOptions);
    if (targets.length !== 1) {
      throw new Error(`Ownership handoff requires exactly one runtime target, found ${targets.length}. Select one --agent or adapter target.`);
    }
    const [artifactType, artifactName, ...extra] = selector.split("/");
    if (!artifactType || !artifactName || extra.length > 0) {
      throw new Error(`Ownership handoff selector must be exactly type/name: ${selector}`);
    }
    const target = options.sourceStateKey === undefined
      ? targets[0]
      : { ...targets[0], stateKey: options.sourceStateKey };
    if (options.sourceStateKey !== undefined
      && (stateKeyFor(target.adapter, { stateKey: options.sourceStateKey }) !== options.sourceStateKey
        || !options.sourceStateKey.startsWith(`${target.adapter}.`))) {
      throw new Error("The source state key must be exact, canonical, and scoped to the selected adapter.");
    }
    const state = await resolveCliTargetState(target, normalizedOptions);
    const { adapter, installationType } = state;
    if (options.sourceStateKey !== undefined
      && options.sourceStateKey !== `${adapter.name}.${installationType}`
      && !options.sourceStateKey.startsWith(`${adapter.name}.${installationType}.`)) {
      throw new Error("The source state key must match the selected installation type.");
    }
    if (state.migration) {
      throw new Error(
        "Migrate the target state before ownership handoff by running a full agentwheel install for this target.",
      );
    }
    const request = {
      workspaceRoot: await workspaceRootFromOptions(normalizedOptions),
      reason: options.reason,
      operationId: options.operationId,
      noCommit: options.commit === false,
      installationType,
      stateKey: state.stableStateKey,
      targetRoot: state.installRoot,
      adapter: adapter.name,
      artifactType,
      artifactName,
      ...(options.fromUnknownOwner === true
        ? { fromUnknownOwner: true }
        : { fromWorkspaceRoot, fromFleetId: options.fromFleet }),
      toWorkspaceRoot,
      toFleetId: options.toFleet,
      expectedHash: options.expectedHash,
      expectedRevision: options.expectedRevision,
      planDigest: options.planDigest,
      expectedInventoryRevision: options.expectedInventoryRevision,
      carryDrift: options.carryDrift === true,
      expectedRuntimeHash: options.expectedRuntimeHash,
      transport: transportForTarget(target),
    };
    const result = options.dryRun
      ? await planArtifactOwnershipHandoff(request)
      : await applyArtifactOwnershipHandoff(request);
    if (options.json) { console.log(JSON.stringify(result, null, 2)); return; }
    console.log(`${options.dryRun ? "Ownership handoff plan" : "Ownership handed off"}: ${result.selector}`);
    console.log(`Target: ${result.adapter}/${result.installationType ?? "default"} at ${result.targetRoot}`);
    console.log(`Path: ${result.path}`);
    console.log(`Hash: ${result.artifactHash}`);
    if (result.drifted) console.log(`Runtime hash: ${result.runtimeHash} (drift carried; the recorded hash is kept)`);
    console.log(`Manifest revision: ${result.manifestRevision}`);
    console.log(`Owner: ${result.fromOwner} -> ${result.toOwner}`);
    if (result.planDigest) console.log(`Plan digest: ${result.planDigest}`);
    if (result.manifestInventoryRevision) console.log(`Inventory revision: ${result.manifestInventoryRevision}`);
  });

ownershipCommand
  .command("inspect-openclaw-topic")
  .description("inspect the exact settings claims for an OpenClaw Telegram topic")
  .requiredOption("--agent <name>", "exact named OpenClaw target")
  .requiredOption("--source-state-key <key>", "exact donor install manifest")
  .requiredOption("--source-owner <owner>", "exact donor workspace owner")
  .requiredOption("--chat-id <id>", "exact Telegram group ID")
  .requiredOption("--topic-id <id>", "exact Telegram topic ID")
  .option("--local", "use the nearest local workspace", false)
  .option("--fleet <id>", "use one registered named fleet")
  .action(async (options) => {
    const targets = await resolveCliTargets({ agent: options.agent, local: options.local, fleet: options.fleet });
    if (targets.length !== 1 || targets[0]?.adapter !== "openclaw") {
      throw new Error("Topic ownership inspection requires one named OpenClaw target.");
    }
    const target = targets[0];
    const result = await inspectOpenClawTopicOwnership({
      targetRoot: target.targetRoot,
      installationType: target.installationType ?? "user",
      sourceStateKey: options.sourceStateKey,
      sourceOwner: options.sourceOwner,
      chatId: options.chatId,
      topicId: options.topicId,
      transport: transportForTarget(target),
    });
    console.log(JSON.stringify(result, null, 2));
  });

ownershipCommand
  .command("migrate-openclaw-keys")
  .description("migrate an exact OpenClaw legacy fragment claim without rewriting the live config")
  .requiredOption("--agent <name>", "exact named OpenClaw user target")
  .requiredOption("--source-state-key <key>", "exact legacy install manifest")
  .requiredOption("--source-owner <owner>", "exact recorded workspace owner")
  .requiredOption("--historical-artifact <path>", "exact historical artifact bytes in a caller-owned file")
  .requiredOption("--decisions <path>", "reviewed JSON decision list for every historical or recorded key")
  .option("--rehome-artifact <path>", "prove the exact configured fragment in the named workspace at the same state key")
  .option("--recipients <path>", "JSON list of configured recipient workspaces and agents for handoff decisions")
  .option("--local", "use the nearest local workspace", false)
  .option("--fleet <id>", "use one registered named fleet")
  .option("--plan-digest <sha256>", "exact reviewed plan digest, required to apply")
  .option("--apply", "commit the reviewed metadata-only migration", false)
  .action(async (options) => {
    const targets = await resolveCliTargets({ agent: options.agent, local: options.local, fleet: options.fleet });
    const [target] = targets;
    if (targets.length !== 1 || !target || target.adapter !== "openclaw"
      || (target.installationType !== undefined && target.installationType !== "user")) {
      throw new Error("OpenClaw migration requires one named OpenClaw user target.");
    }
    const decisionsPath = normalizeCliPath(options.decisions);
    await assertNoSymlinkPath(decisionsPath);
    if (!(await lstat(decisionsPath)).isFile()) throw new Error("Migration decisions must be a regular file.");
    const rehome = options.rehomeArtifact
      ? await describeOpenClawRehome(target, options.sourceStateKey, normalizeCliPath(options.rehomeArtifact))
      : undefined;
    const request = {
      targetRoot: target.targetRoot, sourceStateKey: options.sourceStateKey, sourceOwner: options.sourceOwner,
      historicalArtifact: normalizeCliPath(options.historicalArtifact),
      decisions: JSON.parse(await readFile(decisionsPath, "utf8")),
      recipients: options.recipients
        ? await Promise.all(z.array(z.strictObject({
          workspace: z.string().min(1), agent: z.string().min(1),
        })).min(1).parse(await readOwnershipInput(options.recipients)).map(({ workspace, agent }) =>
          describeOpenClawKeyRecipient(target, workspace, agent)))
        : undefined,
      rehome,
      transport: transportForTarget(target),
    };
    const result = options.apply
      ? await applyOpenClawKeyMigration(request, options.planDigest ?? "")
      : await planOpenClawKeyMigration(request);
    console.log(JSON.stringify(result, null, 2));
  });

ownershipCommand
  .command("repair-openclaw-key-handoffs")
  .description("correct the owner of unconsumed OpenClaw key reservations without writing runtime configuration")
  .requiredOption("--agent <name>", "named OpenClaw user target for the existing donor")
  .requiredOption("--source-state-key <key>", "exact migrated donor install state")
  .requiredOption("--source-owner <owner>", "exact recorded donor workspace owner")
  .requiredOption("--recipient-workspace <path>", "workspace of the configured recipient")
  .requiredOption("--recipient-agent <name>", "named recipient agent in that workspace")
  .requiredOption("--paths <path>", "JSON array of exact reserved key paths to repair")
  .option("--local", "use the nearest local workspace", false)
  .option("--fleet <id>", "use one registered named fleet")
  .option("--plan-digest <sha256>", "exact reviewed repair plan digest")
  .option("--apply", "commit the reviewed metadata-only repair", false)
  .action(async (options) => {
    const targets = await resolveCliTargets({ agent: options.agent, local: options.local, fleet: options.fleet });
    const [target] = targets;
    if (targets.length !== 1 || !target || target.adapter !== "openclaw"
      || (target.installationType !== undefined && target.installationType !== "user")) {
      throw new Error("OpenClaw repair requires one named OpenClaw user target.");
    }
    const request = {
      targetRoot: target.targetRoot, sourceStateKey: options.sourceStateKey, sourceOwner: options.sourceOwner,
      recipient: await describeOpenClawKeyRecipient(target, options.recipientWorkspace, options.recipientAgent),
      paths: await readOwnershipInput(options.paths),
      transport: transportForTarget(target),
    };
    const result = options.apply
      ? await applyOpenClawKeyRepair(request, options.planDigest ?? "")
      : await planOpenClawKeyRepair(request);
    console.log(JSON.stringify(result, null, 2));
  });

ownershipCommand
  .command("recovery-plan")
  .description("write a read-only per-path legacy ownership evidence report")
  .option("--fleet <id>", "required for a registered Fleet target; omit for a non-Fleet workspace")
  .requiredOption("--report <path>", "new private JSON report path")
  .option("--agent <name>", "one named target")
  .option("--profile <name>", "profile resolving to one target")
  .action(async (options) => {
    const targets = await resolveCliTargets({ fleet: options.fleet, agent: options.agent, profile: options.profile });
    if (targets.length !== 1) throw new Error(`Recovery planning requires one target, found ${targets.length}.`);
    const target = targets[0]!;
    const config = await readMergedWorkspaceConfig(target.workspaceRoot);
    if (!options.fleet && (target.fleetId || (supportsFleetConfig(config) && config.fleetId))) {
      throw new Error("Recovery planning for a Fleet target requires --fleet <id>.");
    }
    if (options.fleet && target.fleetId !== options.fleet) throw new Error("Resolved target does not belong to the selected Fleet.");
    const adapter = await resolveAdapterForTarget(target, {});
    const transport = transportForTarget(target);
    const requestedReport = normalizeCliPath(options.report);
    const reportPath = join(await realpath(dirname(requestedReport)), basename(requestedReport));
    const reportInsideTarget = relative(resolve(target.targetRoot), reportPath);
    if (reportInsideTarget === "" || (!reportInsideTarget.startsWith("..") && !isAbsolute(reportInsideTarget))) {
      throw new Error("Recovery report must be outside the runtime target root.");
    }
    const installationType = target.installationType ?? resolveInstallationTypeForAdapter(adapter, undefined);
    const targetPackages = packagesForCliTarget(config.packages, target, {});
    if (targetPackages.length === 0) throw new Error("Recovery target has no configured source packages.");
    await withFreshReadOnlyGraphPlan(target, adapter, adapterOptionsForTarget(target, {}), installationType, targetPackages, async (graphPlan) => {
      const installRoot = installRootForAdapterInstallationType(adapter, target.targetRoot, installationType, transport);
      const report = await planLegacyRecovery({
        graphPlan, installRoot, workspaceRoot: target.workspaceRoot,
        fleetId: target.fleetId, explicitStateKey: target.stateKey,
        targetKey: targetKeyForTarget(target, adapter.name), adapter: adapter.name, installationType,
        historicalLocks: await inventoryHistoricalLocks(target.workspaceRoot), transport,
      });
      await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600, flag: "wx" });
      console.log(`Recovery report: ${reportPath}`);
      console.log(JSON.stringify(report.counts));
    });
  });

ownershipCommand
  .command("retire-stale")
  .description("retire stale source-manifest ownership already covered by one Fleet manifest")
  .requiredOption("--from-workspace-root <path>", "exact stale workspace owner root")
  .option("--from-fleet-id <id>", "exact stale Fleet owner id for same-Fleet duplicate state")
  .requiredOption("--to-workspace-root <path>", "registered destination Fleet root")
  .requiredOption("--source-state-key <key>", "exact source install-manifest state key")
  .option("--destination-state-key <key>", "exact Fleet-owned destination install-manifest state key (defaults to the stable target state)")
  .option("--to-fleet <id>", "registered destination Fleet owner, independent of target workspace scope")
  .option("--user", "use the user workspace", false)
  .option("--local", "use the nearest local workspace", false)
  .option("--fleet <id>", "use one registered named fleet (also the destination owner unless --to-fleet is set)")
  .option("--adapter <adapter>", "built-in adapter")
  .option("-i, --installation-type <type>", "installation type (for example local or user)")
  .option("--adapter-config <path>", "adapter JSON/JSONC file")
  .option("--adapter-module <path>", "local programmatic adapter module")
  .option("--allow-adapter-code", "allow loading local adapter code", false)
  .option("-t, --target-root <path>", "runtime/project root")
  .option("--agent <name>", "named destination Fleet agent")
  .option("--profile <name>", "destination Fleet profile resolving to one target")
  .option("--plan-digest <sha256>", "reviewed plan digest; required with --apply")
  .option("--expected-source-revision <sha256>", "reviewed source manifest revision; required with --apply")
  .option("--expected-destination-revision <sha256>", "reviewed destination manifest revision; required with --apply")
  .option("--expected-inventory-revision <sha256>", "reviewed runtime manifest inventory revision; required with --apply")
  .option("--abandon-incomplete-merge-owner", "explicitly retire incomplete legacy merge metadata without changing runtime bytes", false)
  .option("--apply", "apply the exact reviewed metadata-only retirement", false)
  .option("--json", "print the complete deterministic plan as JSON", false)
  .action(async (options) => {
    const normalizedOptions = normalizeRuntimeScopeOptions(options);
    const destinationFleet = options.toFleet ?? options.fleet;
    if (!destinationFleet) throw new Error("Stale ownership retirement requires --to-fleet <id> or the legacy --fleet <id> scope.");
    const fleet = await showRegisteredFleet(destinationFleet);
    const toWorkspaceRoot = normalizeCliPath(options.toWorkspaceRoot);
    if (resolve(fleet.root) !== resolve(toWorkspaceRoot)) {
      throw new Error(`Destination Fleet '${destinationFleet}' is registered at ${fleet.root}, not ${toWorkspaceRoot}.`);
    }
    const assertDestinationWorkspace = async (workspaceRoot: string, fleetId?: string): Promise<void> => {
      const fleetRoot = resolve(fleet.root);
      const canonicalFleetRoot = await realpath(fleetRoot);
      const within = (root: string, path: string): boolean => {
        const suffix = relative(root, path);
        return suffix === "" || (suffix !== ".." && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix));
      };
      if (canonicalFleetRoot !== fleetRoot
        || (fleetId !== undefined && fleetId !== fleet.id)
        || !within(fleetRoot, resolve(workspaceRoot))
        || !within(canonicalFleetRoot, await realpath(workspaceRoot))) {
        throw new Error(`Resolved target workspace does not belong to destination Fleet '${fleet.id}'.`);
      }
    };
    if (options.toFleet) {
      // Validate the destination's current registration/config contract as well
      // as the independently selected caller workspace.
      await resolveWorkspaceScope({ fleet: fleet.id });
      // Named run-as target resolution inspects its service root. Validate the
      // caller workspace scope before resolving any configured runtime target.
      if (normalizedOptions.targetRoot && !normalizedOptions.workspaceTargetDerived) {
        await assertDestinationWorkspace(normalizedOptions.targetRoot);
      }
      const scope = await resolveCliWorkspaceScope(normalizedOptions);
      await assertDestinationWorkspace(scope.root, scope.fleetId);
    }
    const targets = await resolveCliTargets(normalizedOptions);
    if (targets.length !== 1) {
      throw new Error(`Stale ownership retirement requires exactly one destination Fleet target, found ${targets.length}.`);
    }
    const target = targets[0]!;
    if (options.toFleet) {
      await assertDestinationWorkspace(target.workspaceRoot, target.fleetId);
    } else if (target.fleetId !== fleet.id || resolve(target.workspaceRoot) !== resolve(fleet.root)) {
      throw new Error(`Resolved target does not belong to destination Fleet '${fleet.id}'.`);
    }
    const adapterOptions = adapterOptionsForTarget(target, normalizedOptions);
    const adapter = await resolveAdapterForTarget(target, adapterOptions);
    const installationType = normalizedOptions.installationType
      ?? target.installationType
      ?? resolveInstallationTypeForAdapter(adapter, undefined);
    const stableState = installStateForTarget(target, adapter, adapterOptions, installationType);
    const request = {
      targetRoot: stableState.installRoot,
      adapter: adapter.name,
      installationType,
      sourceStateKey: options.sourceStateKey,
      destinationStateKey: options.destinationStateKey ?? stableState.stateKey,
      fromWorkspaceRoot: normalizeCliPath(options.fromWorkspaceRoot),
      fromFleetId: options.fromFleetId,
      toWorkspaceRoot,
      toFleetId: fleet.id,
      planDigest: options.planDigest,
      expectedSourceRevision: options.expectedSourceRevision,
      expectedDestinationRevision: options.expectedDestinationRevision,
      expectedInventoryRevision: options.expectedInventoryRevision,
      abandonIncompleteMergeOwner: options.abandonIncompleteMergeOwner,
      transport: transportForTarget(target),
    };
    const result = options.apply
      ? await applyRetireStaleOwnership(request)
      : await planRetireStaleOwnership(request);
    const workspaceArgs = options.toFleet
      ? options.fleet ? ["--fleet", options.fleet]
        : options.user ? ["--user"]
          : options.targetRoot ? [] : ["--local"]
      : ["--fleet", fleet.id];
    const targetArgs = options.profile
      ? ["--profile", options.profile]
      : target.agentName
        ? ["--agent", target.agentName]
        : ["--adapter", adapter.name, ...(workspaceArgs.length ? [] : ["--target-root", target.targetRoot])];
    const applyArgs = [
      "agentwheel", "ownership", "retire-stale",
      "--from-workspace-root", request.fromWorkspaceRoot,
      ...(request.fromFleetId ? ["--from-fleet-id", request.fromFleetId] : []),
      "--to-workspace-root", request.toWorkspaceRoot,
      "--source-state-key", request.sourceStateKey,
      "--destination-state-key", request.destinationStateKey,
      ...(options.toFleet ? ["--to-fleet", request.toFleetId] : []),
      ...workspaceArgs,
      ...((options.profile || target.agentName) && options.targetRoot ? ["--target-root", normalizedOptions.targetRoot!] : []),
      ...targetArgs,
      "--installation-type", installationType,
      ...(options.adapterConfig ? ["--adapter-config", options.adapterConfig] : []),
      ...(options.adapterModule ? ["--adapter-module", options.adapterModule] : []),
      ...(options.allowAdapterCode ? ["--allow-adapter-code"] : []),
      ...(options.abandonIncompleteMergeOwner ? ["--abandon-incomplete-merge-owner"] : []),
      "--plan-digest", result.planDigest,
      "--expected-source-revision", result.source.revision,
      "--expected-destination-revision", result.destination.revision,
      "--expected-inventory-revision", result.manifestInventoryRevision,
      "--apply",
    ];
    const applyCommand = applyArgs.map(shellQuoteArgument).join(" ");
    if (options.json) {
      console.log(JSON.stringify({ ...result, applyCommand }, null, 2));
      return;
    }
    console.log(`${options.apply ? "Retired stale ownership" : "Stale ownership retirement plan"}: ${result.selected.length} entr${result.selected.length === 1 ? "y" : "ies"}`);
    console.log(`Target: ${result.adapter}/${result.installationType} at ${result.targetRoot}`);
    console.log(`Source: ${result.source.stateKey} revision ${result.source.revision}`);
    console.log(`Destination: ${result.destination.stateKey} revision ${result.destination.revision}`);
    console.log(`Manifest inventory revision: ${result.manifestInventoryRevision}`);
    for (const entry of result.selected) console.log(`- ${entry.path}: ${entry.sourceEntryDigest} -> ${entry.destinationEntryDigest}`);
    console.log(`Plan digest: ${result.planDigest}`);
    if (!options.apply) console.log(`Apply: ${applyCommand}`);
  });

/** What a plain install of the group would install now, resolved against the same stable state identity. */
async function legacyDesiredCoverage(group: PackageGraphGroup, adapter: Awaited<ReturnType<typeof resolveAdapterForTarget>>, stableStateKey: string, action: string) {
  const { installationType, adapterOptions } = group;
  const stableGraphLockPath = graphLockPathForTarget(
    group.target.workspaceRoot,
    targetKeyForTarget(group.target, adapter.name),
    adapter.name,
    targetFingerprintParts(group.target, adapter, adapterOptions, installationType),
    targetIdentityContext(group.target, adapter, installationType),
  );
  const desiredCoverage = await withFreshReadOnlyGraphPlan(group.target, adapter, adapterOptions, installationType, group.packages, async (graphPlan) => {
    if (graphPlan.plan.stateKey !== stableStateKey || graphPlan.graphLockPath !== stableGraphLockPath) {
      throw new Error(`Current source graph resolved a different target state identity; ${action} cannot proceed.`);
    }
    return desiredCoverageFromPlan(graphPlan.plan);
  });
  return { stableGraphLockPath, desiredCoverage };
}

ownershipCommand
  .command("migrate-legacy")
  .description("plan metadata-only migration of current-owner entries into the current install state; runtime bytes never change")
  .requiredOption("--source-state-key <key>", "exact old install-manifest state key")
  .option("--path <path>", "select one exact relative runtime path (repeatable); defaults to all current-owner entries", (value: string, previous: string[]) => [...previous, value], [])
  .option("--agent <name>", "one named local or local-run-as target")
  .option("--profile <name>", "profile resolving to one target")
  .option("--fleet <id>", "registered governing fleet")
  .option("--local", "use the nearest local workspace", false)
  .option("--user", "use the user workspace", false)
  .option("-i, --installation-type <type>", "installation type used by configured packages")
  .option("--allow-undesired", "also migrate entries the configured packages no longer install; the next install removes them", false)
  .option("--plan-digest <sha256>", "reviewed plan digest; required with --apply")
  .option("--expected-source-revision <sha256|absent>", "reviewed source revision; required with --apply")
  .option("--expected-destination-revision <sha256|absent>", "reviewed destination revision; required with --apply")
  .option("--expected-inventory-revision <sha256>", "reviewed full inventory revision; required with --apply")
  .option("--apply", "apply the exact reviewed metadata migration", false)
  .option("--json", "print the complete deterministic plan as JSON", false)
  .action(async (options, command: Command) => {
    if (Boolean(options.agent) === Boolean(options.profile)) throw new Error("Legacy state migration requires exactly one of --agent or --profile.");
    const plainOptions = { ...normalizeRuntimeScopeOptions(options), installationType: undefined };
    const targets = await resolveCliTargets(plainOptions);
    if (targets.length !== 1) throw new Error("Legacy state migration requires exactly one target.");
    const target = targets[0]!;
    if (target.transport === "ssh") throw new Error("Legacy state migration does not support SSH targets.");
    const config = await readMergedWorkspaceConfig(target.workspaceRoot);
    const groups = new Map<string, PackageGraphGroup>();
    for (const pkg of packagesForCliTarget(config.packages, target, plainOptions)) graphGroupForPackage(groups, target, pkg, plainOptions).packages.push(pkg);
    if (groups.size !== 1) throw new Error("Legacy state migration requires packages resolving to exactly one adapter configuration and installation type.");
    const group = [...groups.values()][0]!;
    if (options.installationType && options.installationType !== group.installationType) throw new Error("Requested installation type differs from configured install state.");
    const adapter = await resolveAdapterForTarget(group.target, group.adapterOptions);
    const stable = installStateForTarget(group.target, adapter, group.adapterOptions, group.installationType);
    const { stableGraphLockPath, desiredCoverage } = await legacyDesiredCoverage(group, adapter, stable.stateKey, "legacy state migration");
    const request = { targetRoot: stable.installRoot, adapter: adapter.name, installationType: group.installationType,
      sourceStateKey: options.sourceStateKey, destinationStateKey: stable.stateKey, workspaceRoot: target.workspaceRoot,
      desiredCoverage, destinationGraphLockPath: stableGraphLockPath, allowUndesired: options.allowUndesired === true,
      paths: options.path.length ? options.path : undefined, transport: transportForTarget(target),
      planDigest: options.planDigest, expectedSourceRevision: options.expectedSourceRevision,
      expectedDestinationRevision: options.expectedDestinationRevision, expectedInventoryRevision: options.expectedInventoryRevision };
    const result = options.apply ? await applyMigrateLegacyOwnership(request) : await planMigrateLegacyOwnership(request);
    const applyArgs = ["agentwheel", "ownership", "migrate-legacy", "--source-state-key", result.source.stateKey,
      ...(options.agent ? ["--agent", options.agent] : ["--profile", options.profile]),
      ...(options.fleet ? ["--fleet", options.fleet] : []), ...(options.local ? ["--local"] : []), ...(options.user ? ["--user"] : []),
      "--installation-type", group.installationType,
      ...options.path.flatMap((path: string) => ["--path", path]),
      ...(result.allowUndesired ? ["--allow-undesired"] : []),
      "--plan-digest", result.planDigest, "--expected-source-revision", result.source.revision ?? "absent",
      "--expected-destination-revision", result.destination.revision ?? "absent", "--expected-inventory-revision", result.manifestInventoryRevision, "--apply",
      "--reason", (command.optsWithGlobals() as GlobalMutationOptions).reason ?? "<reason>"];
    const applyCommand = applyArgs.map(shellQuoteArgument).join(" ");
    if (options.json) { console.log(JSON.stringify({ ...result, applyCommand }, null, 2)); return; }
    console.log(`${options.apply ? "Migrated legacy state" : "Legacy state migration plan"}: ${result.selected.length} entries`);
    console.log(`Owner: ${result.owner}`);
    console.log(`Source: ${result.source.stateKey} revision ${result.source.revision ?? "absent"}`);
    console.log(`Destination: ${result.destination.stateKey} revision ${result.destination.revision ?? "absent"}`);
    for (const entry of result.selected) console.log(`- ${entry.path}: ${entry.action}${entry.desired ? "" : " (not desired: the next install removes it)"}`);
    for (const entry of result.alreadyMigrated) console.log(`  already migrated ${entry.path}`);
    console.log(`Plan digest: ${result.planDigest}`);
    if (!options.apply) console.log(`Apply from ${target.workspaceRoot}: ${applyCommand}`);
  });

ownershipCommand
  .command("adopt-legacy")
  .description("move proven legacy-keyed ownership into this workspace's stable target state without rewriting runtime artifacts")
  .requiredOption("--source-state-key <key>", "exact legacy install-manifest state key")
  .requiredOption("--from-workspace-root <path>", "exact plain workspace owner root of the entries to move")
  .option("--agent <name>", "named agent of this workspace")
  .option("--profile <name>", "workspace profile resolving to one target")
  .option("-i, --installation-type <type>", "installation type (for example local or user)")
  .option("--adapter-config <path>", "adapter JSON/JSONC file")
  .option("--adapter-module <path>", "local programmatic adapter module")
  .option("--allow-adapter-code", "allow loading local adapter code", false)
  .option("--carry-drift", "also move drifted plain entries while keeping the recorded hash; forbidden for managed blocks", false)
  .option("--plan-digest <sha256>", "reviewed plan digest; required with --apply")
  .option("--expected-source-revision <sha256>", "reviewed source manifest revision; required with --apply")
  .option("--expected-destination-revision <sha256|absent>", "reviewed destination manifest revision; required with --apply")
  .option("--expected-inventory-revision <sha256>", "reviewed runtime manifest inventory revision; required with --apply")
  .option("--apply", "apply the exact reviewed metadata-only adoption", false)
  .option("--json", "print the complete deterministic plan as JSON", false)
  .action(async (options) => {
    if (Boolean(options.agent) === Boolean(options.profile)) {
      throw new Error("Legacy ownership adoption requires exactly one of --agent or --profile.");
    }
    const normalizedOptions = normalizeRuntimeScopeOptions(options);
    const requestedInstallationType = normalizedOptions.installationType;
    // group like a plain install, without -i or adapter flags: each forces one setting on every
    // package, so we'd adopt paths the next plain install removes
    const plainInstallOptions = {
      ...normalizedOptions,
      installationType: undefined,
      adapterConfig: undefined,
      adapterModule: undefined,
    };
    const targets = await resolveCliTargets(plainInstallOptions);
    if (targets.length !== 1) {
      throw new Error(`Legacy ownership adoption requires exactly one runtime target, found ${targets.length}.`);
    }
    const target = targets[0]!;
    if (target.fleetId) {
      throw new Error("Legacy ownership adoption targets a nested workspace; a Fleet target uses fleet normalize or ownership retire-stale.");
    }
    if (target.transport === "ssh") throw new Error("Legacy ownership adoption does not support SSH targets.");
    const config = await readMergedWorkspaceConfig(target.workspaceRoot);
    const groups = new Map<string, PackageGraphGroup>();
    for (const pkg of packagesForCliTarget(config.packages, target, plainInstallOptions)) graphGroupForPackage(groups, target, pkg, plainInstallOptions).packages.push(pkg);
    if (groups.size === 0) throw new Error(`No configured source packages in ${target.workspaceRoot}.`);
    const installationTypes = [...new Set([...groups.values()].map((candidate) => candidate.installationType))];
    if (installationTypes.length > 1) {
      throw new Error(
        `Configured packages use installation types ${installationTypes.join(", ")}, each with its own install state; `
        + "legacy ownership adoption needs exactly one.",
      );
    }
    if (requestedInstallationType !== undefined && requestedInstallationType !== installationTypes[0]) {
      throw new Error(
        `--installation-type ${requestedInstallationType} does not match installation type ${installationTypes[0]}, `
        + "which install uses for the configured packages.",
      );
    }
    if (groups.size > 1) {
      throw new Error(
        `Configured packages resolve to ${groups.size} adapter configurations for ${installationTypes[0]}, each with its own install state; `
        + "legacy ownership adoption needs exactly one.",
      );
    }
    const group = [...groups.values()][0]!;
    const { installationType, adapterOptions } = group;
    const requestedAdapterSettings = [
      { flag: "--adapter-config", requested: normalizedOptions.adapterConfig, resolved: adapterOptions.adapterConfig, none: "no adapter config" },
      { flag: "--adapter-module", requested: normalizedOptions.adapterModule, resolved: adapterOptions.adapterModule, none: "no adapter module" },
    ];
    for (const { flag, requested, resolved, none } of requestedAdapterSettings) {
      if (requested === undefined) continue;
      // adapter files load relative to the workspace root, not cwd
      if (resolved !== undefined && resolve(target.workspaceRoot, requested) === resolve(target.workspaceRoot, resolved)) continue;
      throw new Error(`${flag} ${requested} does not match what install resolves for the configured packages: ${resolved ?? none}.`);
    }
    const adapter = await resolveAdapterForTarget(group.target, adapterOptions);
    const stable = installStateForTarget(group.target, adapter, adapterOptions, installationType);
    const { stableGraphLockPath, desiredCoverage } = await legacyDesiredCoverage(group, adapter, stable.stateKey, "legacy ownership adoption");
    const request = {
      targetRoot: stable.installRoot,
      adapter: adapter.name,
      installationType,
      sourceStateKey: options.sourceStateKey,
      destinationStateKey: stable.stateKey,
      fromWorkspaceRoot: normalizeCliPath(options.fromWorkspaceRoot),
      workspaceRoot: target.workspaceRoot,
      destinationFleetId: target.fleetId,
      destinationGraphLockPath: stableGraphLockPath,
      desiredCoverage,
      carryDrift: options.carryDrift === true,
      planDigest: options.planDigest,
      expectedSourceRevision: options.expectedSourceRevision,
      expectedDestinationRevision: options.expectedDestinationRevision,
      expectedInventoryRevision: options.expectedInventoryRevision,
      transport: transportForTarget(target),
    };
    const result = options.apply
      ? await applyAdoptLegacyOwnership(request)
      : await planAdoptLegacyOwnership(request);
    const destinationRevision = result.destination.revision ?? "absent";
    const applyArgs = [
      "agentwheel", "ownership", "adopt-legacy",
      "--source-state-key", result.source.stateKey,
      "--from-workspace-root", request.fromWorkspaceRoot,
      ...(options.profile ? ["--profile", options.profile] : ["--agent", options.agent]),
      "--installation-type", installationType,
      ...(options.adapterConfig ? ["--adapter-config", options.adapterConfig] : []),
      ...(options.adapterModule ? ["--adapter-module", options.adapterModule] : []),
      ...(options.allowAdapterCode ? ["--allow-adapter-code"] : []),
      ...(request.carryDrift ? ["--carry-drift"] : []),
      "--plan-digest", result.planDigest,
      "--expected-source-revision", result.source.revision,
      "--expected-destination-revision", destinationRevision,
      "--expected-inventory-revision", result.manifestInventoryRevision,
      "--apply",
    ];
    const applyCommand = applyArgs.map(shellQuoteArgument).join(" ");
    if (options.json) {
      console.log(JSON.stringify({ ...result, applyCommand }, null, 2));
      return;
    }
    console.log(`${options.apply ? "Adopted legacy ownership" : "Legacy ownership adoption plan"}: ${result.selected.length} entr${result.selected.length === 1 ? "y" : "ies"}`);
    console.log(`Target: ${result.adapter}/${result.installationType} at ${result.targetRoot}`);
    console.log(`Source: ${result.source.stateKey} revision ${result.source.revision} (${result.source.class}, ${result.source.owner})`);
    console.log(`Provenance: ${result.source.provenanceLock.path} (${result.source.provenanceLock.digest})`);
    console.log(`Destination: ${result.destination.stateKey} revision ${destinationRevision} (${result.destination.owner})`);
    console.log(`Manifest inventory revision: ${result.manifestInventoryRevision}`);
    for (const entry of result.selected) {
      const drift = entry.drift ? ` drift: recorded ${entry.recordedHash}, runtime ${entry.runtimeHash ?? "missing"}` : "";
      console.log(`- ${entry.path}: ${entry.action}${drift}`);
    }
    for (const entry of result.retained) console.log(`  retained ${entry.path} (${entry.reason}, ${entry.owner})`);
    for (const entry of result.remainingDuplicates) console.log(`  duplicate claim remains in ${entry.stateKey}: ${entry.path}`);
    console.log(`Plan digest: ${result.planDigest}`);
    if (!options.apply) console.log(`Apply from ${target.workspaceRoot}: ${applyCommand}`);
  });

const mcpCommand = program
  .command("mcp")
  .description("operate on MCP runtime configuration");

mcpCommand
  .command("retire")
  .description("remove one exact legacy MCP contribution with explicit state ownership")
  .argument("<package>", "configured package containing exactly one legacy MCP artifact")
  .option("--user", "use the user workspace", false)
  .option("--local", "use the nearest local workspace", false)
  .option("--fleet <id>", "use one registered named fleet")
  .option("-t, --target-root <path>", "explicit runtime/project root")
  .option("--agent <name>", "one named agent from merged config")
  .option("--profile <name>", "workspace runtime profile resolving to one target")
  .option("-i, --installation-type <type>", "installation type (for example local or user)")
  .option("--from-workspace-root <path>", "required previous owner when managed legacy state exists")
  .option("--dry-run", "show the retirement plan without writing (default)", false)
  .option("--apply", "apply the exact reviewed retirement plan", false)
  .option("--json", "print the install plan as JSON", false)
  .action(async (packageName, options) => {
    if (options.apply && options.dryRun) throw new Error("--apply cannot be combined with --dry-run.");
    await runExactMcpRetirement(packageName, { ...options, dryRun: !options.apply });
  });

program
  .command("eject")
  .description("copy a managed artifact into local ownership")
  .argument("<item>", "package/type/name")
  .option("--user", "use the user workspace", false)
  .option("--local", "use the nearest local workspace", false)
  .option("--fleet <id>", "use one registered named fleet")
  .option("-t, --target-root <path>", "explicit workspace root")
  .action(async (item, options) => {
    const targetRoot = await workspaceRootFromOptions(normalizeRuntimeScopeOptions(options));
    const result = await ejectArtifact(targetRoot, item);
    console.log(`Ejected ${item} to ${result.ejectedPath}.`);
    console.log(nextInstallNudge());
  });

program
  .command("uninstall")
  .description("remove configured packages or managed runtime files")
  .argument("[package]", "configured package name or source to remove from the ownership graph")
  .option("--adapter <adapter>", "adapter or comma-separated adapters")
  .option("-i, --installation-type <type>", "installation type (for example local or user)")
  .option("--user", "use the user workspace", false)
  .option("--local", "use the nearest local workspace", false)
  .option("--fleet <id>", "use one registered named fleet")
  .option("--adapter-module <path>", "local programmatic adapter module")
  .option("--allow-adapter-code", "allow loading local adapter code", false)
  .option("-t, --target-root <path>", "runtime/project root")
  .option("--agent <name>", "named agent from merged config")
  .option("--all", "run for every configured agent", false)
  .option("--dry-run", "show removals without writing", false)
  .option("--force", "remove drifted managed files too", false)
  .option("--keep-files", "remove from config and manifest but leave runtime files unmanaged", false)
  .option("--select <type/name>", "uninstall only selected artifact type/name (repeatable or comma-separated)", collectSelectOption, [] as string[])
  .option("--skill <name>", "uninstall only selected skill name (repeatable or comma-separated)", collectSkillOption, [] as string[])
  .option("--frozen-lock", "resolve remaining packages strictly from the existing graph lock and cached sources", false)
  .option("--offline", "resolve remaining packages strictly from graph locks and local caches", false)
  .option("--yes", "trust all new transitive sources while resolving remaining packages", false)
  .option("--trust <pattern>", "pre-approve a transitive source glob (repeatable)", collectTrustOption, [] as string[])
  .action(async (packageName, options) => {
    if (options.keepFiles && options.force) {
      throw new Error("--keep-files cannot be combined with --force.");
    }
    const normalizedOptions = normalizeRuntimeScopeOptions(options);
    const targets = await resolveCliTargets(normalizedOptions);
    for (const target of targets) {
      if (packageName) {
        await uninstallConfiguredPackage(target, packageName, normalizedOptions);
        continue;
      }
      if (normalizedOptions.keepFiles) {
        throw new Error("--keep-files requires a configured package name or source.");
      }
      const adapterOptions = adapterOptionsForTarget(target, normalizedOptions);
      const adapter = await resolveAdapterForTarget(target, adapterOptions);
      const transport = transportForTarget(target);
      const installationType = normalizedOptions.installationType ?? target.installationType ?? resolveInstallationTypeForAdapter(adapter);
      const state = await resolveCliTargetState(target, normalizedOptions);
      const manifest = state.manifest;
      if (!manifest) {
        console.log(`No install manifest for ${adapter.name}/${installationType} at ${state.installRoot}`);
        continue;
      }
      const plan = {
        ...filterUninstallPlanBySelection(await createUninstallPlan(manifest, transport, state.workspaceOwner), selectedArtifactsFromOptions(options)),
        stateKey: state.stableStateKey,
        stateMigration: state.migration,
        targetStateFilePreconditions: state.targetStateFilePreconditions,
      };
      console.log(formatPlan(plan));
      const result = await uninstall(plan, { dryRun: normalizedOptions.dryRun, force: normalizedOptions.force, transport });
      if (!normalizedOptions.dryRun) {
        if (transport.kind !== "local" && adapter.programmatic?.uninstall) {
          throw new Error(`Cannot execute programmatic adapter uninstall over ${transport.description}.`);
        }
        await adapter.programmatic?.uninstall?.({ targetRoot: state.installRoot, adapterName: adapter.name });
        console.log(formatUninstallResult(result));
      }
      if (plan.hasBlockingChanges) process.exitCode = 1;
    }
  });

program
  .command("status")
  .description("show configured packages and runtime install state")
  .option("--adapter <adapter>", "built-in adapter or comma-separated adapters")
  .option("-i, --installation-type <type>", "installation type (for example local or user)")
  .option("--user", "use the user workspace", false)
  .option("--local", "use the nearest local workspace", false)
  .option("--fleet <id>", "use one registered named fleet")
  .option("--adapter-config <path>", "adapter JSON/JSONC file")
  .option("--adapter-module <path>", "local programmatic adapter module")
  .option("--allow-adapter-code", "allow loading local adapter code", false)
  .option("-t, --target-root <path>", "runtime/project root")
  .option("--agent <name>", "named agent from merged config")
  .option("--all", "run for every configured agent", false)
  .option("--profile <name>", "workspace runtime profile")
  .option("--json", "print the versioned status protocol as JSON", false)
  .option("--offline", "use cached version and member status even when stale", false)
  .option("--refresh", "refresh package and member status regardless of TTL", false)
  .option("--recover-legacy-state", "inspect stable state while preserving invalid historical state", false)
  .action(async (options) => {
    const normalizedOptions = normalizeRuntimeScopeOptions(options);
    const composite = await resolveSelectedCompositeProfile(normalizedOptions);
    if (composite) {
      const report = await collectCompositeStatus(composite.workspaceRoot, composite.name, composite.profile, normalizedOptions);
      if (options.json) console.log(JSON.stringify(report, null, 2));
      else printStatusReport(report);
      if (!["PASS", "WARN"].includes(report.health)) process.exitCode = 1;
      return;
    }
    const targets = await resolveCliTargets(normalizedOptions, { preferAllProfile: true });
    if (options.json) {
      const targetReports = [];
      for (const target of targets) targetReports.push(await collectTargetStatus(target, normalizedOptions));
      const report = await statusReport(targets[0]?.workspaceRoot ?? process.cwd(), options.profile ?? null, targetReports);
      console.log(JSON.stringify(report, null, 2));
      if (!["PASS", "WARN"].includes(report.health)) process.exitCode = 1;
      return;
    }
    for (const target of targets) {
      await printStatus(target, normalizedOptions);
    }
  });

const journalCommand = program
  .command("journal")
  .description("inspect or abort pending apply journals");

journalCommand
  .command("list")
  .description("show pending apply journals for resolved runtime targets")
  .option("--adapter <adapter>", "built-in adapter or comma-separated adapters")
  .option("-i, --installation-type <type>", "installation type (for example local or user)")
  .option("--user", "use the user workspace", false)
  .option("--local", "use the nearest local workspace", false)
  .option("--fleet <id>", "use one registered named fleet")
  .option("--adapter-config <path>", "adapter JSON/JSONC file")
  .option("--adapter-module <path>", "local programmatic adapter module")
  .option("--allow-adapter-code", "allow loading local adapter code", false)
  .option("-t, --target-root <path>", "runtime/project root")
  .option("--agent <name>", "named agent from merged config")
  .option("--all", "run for every configured agent", false)
  .option("--profile <name>", "workspace runtime profile")
  .action(async (options) => {
    const normalizedOptions = normalizeRuntimeScopeOptions(options);
    const targets = await resolveCliTargets(normalizedOptions, { preferAllProfile: true });
    let pending = 0;
    for (const target of targets) {
      const state = await journalStateForTarget(target, normalizedOptions);
      const journal = await readApplyJournal(state.installRoot, state.adapter.name, state.transport, state.state);
      if (!journal) continue;
      pending += 1;
      console.log(`PENDING ${state.adapter.name}/${state.installationType} at ${state.installRoot}`);
      console.log(`  journal: ${join(state.installRoot, ".agentwheel", `${state.state.stateKey}.apply-journal.json`)}`);
      console.log(`  stateKey: ${state.state.stateKey}`);
      console.log(`  createdAt: ${journal.createdAt}`);
      console.log(`  updatedAt: ${journal.updatedAt}`);
      console.log(`  operations: ${journal.operations.length}, completed: ${journal.completed.length}`);
    }
    if (pending === 0) console.log("No pending apply journals.");
  });

journalCommand
  .command("abort")
  .description("archive pending apply journals without touching runtime files")
  .option("--adapter <adapter>", "built-in adapter or comma-separated adapters")
  .option("-i, --installation-type <type>", "installation type (for example local or user)")
  .option("--user", "use the user workspace", false)
  .option("--local", "use the nearest local workspace", false)
  .option("--fleet <id>", "use one registered named fleet")
  .option("--adapter-config <path>", "adapter JSON/JSONC file")
  .option("--adapter-module <path>", "local programmatic adapter module")
  .option("--allow-adapter-code", "allow loading local adapter code", false)
  .option("-t, --target-root <path>", "runtime/project root")
  .option("--agent <name>", "named agent from merged config")
  .option("--all", "run for every configured agent", false)
  .option("--profile <name>", "workspace runtime profile")
  .action(async (options) => {
    const normalizedOptions = normalizeRuntimeScopeOptions(options);
    const targets = await resolveCliTargets(normalizedOptions, { preferAllProfile: true });
    let aborted = 0;
    for (const target of targets) {
      const state = await journalStateForTarget(target, normalizedOptions);
      const result = await abortApplyJournal(state.installRoot, state.adapter.name, state.transport, state.state);
      if (!result) continue;
      aborted += 1;
      console.log(`Archived ${state.adapter.name}/${state.installationType} pending journal: ${result.archivePath}`);
    }
    if (aborted === 0) console.log("No pending apply journals.");
  });

const mutationCommand = program
  .command("mutation")
  .description("inspect and recover governed mutation receipts");

mutationCommand
  .command("check")
  .description("check the configured revision provider without mutating repository state")
  .option("--user", "use the user workspace", false)
  .option("--local", "use the nearest local workspace", false)
  .option("--fleet <id>", "use one registered named fleet")
  .option("-t, --target-root <path>", "explicit workspace root")
  .option("--json", "print the provider response as JSON", false)
  .action(async (options) => {
    const workspaceRoot = await workspaceContextRootFromOptions(normalizeRuntimeScopeOptions(options));
    const response = await checkMutationProvider(workspaceRoot);
    if (options.json) {
      console.log(JSON.stringify(response ?? null, null, 2));
      return;
    }
    console.log(response
      ? `Revision provider ${response.providerId}: ${response.status}`
      : "No commit-after-verify mutation provider is configured for this workspace.");
  });

mutationCommand
  .command("list")
  .description("list durable governed mutation receipts")
  .option("--json", "print receipts as JSON", false)
  .action(async (options) => {
    const receipts = await listMutationReceipts();
    if (options.json) {
      console.log(JSON.stringify(receipts, null, 2));
      return;
    }
    if (receipts.length === 0) return console.log("No governed mutation receipts.");
    for (const receipt of receipts) printMutationReceiptSummary(receipt);
  });

mutationCommand
  .command("show")
  .description("show one durable governed mutation receipt")
  .argument("<operation-id>", "mutation operation id")
  .option("--json", "print the receipt as JSON", false)
  .action(async (operationId, options) => {
    const receipt = await readMutationReceipt(operationId);
    if (options.json) return console.log(JSON.stringify(receipt, null, 2));
    printMutationReceipt(receipt);
  });

for (const action of ["finalize", "recover"] as const) {
  mutationCommand
    .command(action)
    .description(`${action} one verified successful governed mutation idempotently`)
    .argument("<operation-id>", "mutation operation id")
    .option("--fleet <id>", "registered fleet for verified native maintenance recovery")
    .option("--accept-concurrent-pin <commit-sha>", "confirm the exact pin commit for a pending profile graph lock")
    .option("--json", "print the updated receipt as JSON", false)
    .action(async (operationId, options) => {
      const receipt = await resumeMutation(operationId, action, { acceptConcurrentPin: options.acceptConcurrentPin });
      if (options.json) return console.log(JSON.stringify(receipt, null, 2));
      printMutationReceipt(receipt);
    });
}

mutationCommand
  .command("recover-runtime")
  .description("resume linked runtime apply journals, verify them, and finalize revisioning")
  .argument("<operation-id>", "mutation operation id")
  .option("--fleet <id>", "registered fleet for verified native maintenance recovery")
  .option("--json", "print the updated receipt as JSON", false)
  .action(async (operationId, options) => {
    const receipt = await recoverMutationRuntime(operationId);
    if (options.json) return console.log(JSON.stringify(receipt, null, 2));
    printMutationReceipt(receipt);
  });

program
  .command("doctor")
  .description("check agentwheel runtime setup and companion skill guidance")
  .option("--adapter <adapter>", "built-in adapter")
  .option("-i, --installation-type <type>", "installation type (for example local or user)")
  .option("--user", "use the user workspace", false)
  .option("--local", "use the nearest local workspace", false)
  .option("--fleet <id>", "use one registered named fleet")
  .option("-t, --target-root <path>", "runtime/project root")
  .option("--agent <name>", "named agent from merged config")
  .option("--adapter-config <path>", "adapter JSON/JSONC file")
  .option("--adapter-module <path>", "local programmatic adapter module")
  .option("--allow-adapter-code", "allow loading local adapter code", false)
  .option("--skill <name>", "check a specific skill by name (repeatable or comma-separated)", collectSkillOption, [] as string[])
  .option("--source <source>", "source to use in suggested install commands")
  .option("--quality-receipt <file>", "preview importing an external instruction assessment")
  .option("--remediate", "preview configured source instruction remediations", false)
  .option("--apply", "store quality evidence or dispatch eligible source PR remediations", false)
  .option("--json", "print machine-readable doctor report", false)
  .action(async (options) => {
    const normalizedOptions = normalizeRuntimeScopeOptions(options);
    const targets = await resolveCliTargets(normalizedOptions);
    if (targets.length !== 1) throw new Error(`Doctor requires exactly one runtime target, found ${targets.length}.`);
    await printDoctor(targets[0]!, normalizedOptions);
  });

async function runInstallCommand(
  nameOrSource: string | undefined,
  options: GraphCliOptions & {
    profile?: string;
    targetRoot?: string;
    agent?: string;
    all?: boolean;
    allDetected?: boolean;
    adapter?: string;
    installationType?: string;
    multiAdapterSource?: boolean;
  },
  behavior: { apply: boolean; quiet?: boolean },
): Promise<void> {
  if (options.artifact && (!nameOrSource || options.profile)) {
    throw new Error("--artifact requires a configured package and one agent or target; --profile is unsupported.");
  }
  if (options.artifact && ((options.select?.length ?? 0) > 0 || (options.skill?.length ?? 0) > 0)) {
    throw new Error("--artifact cannot be combined with --select or --skill.");
  }
  if (options.retireOwner && (!options.artifact?.startsWith("skills/") || !options.onlySource
    || !options.agent || options.all || options.allDetected)) {
    throw new Error("--retire-owner requires --artifact skills/NAME, --only-source, and one named --agent.");
  }
  const normalizedOptions = normalizeRuntimeScopeOptions({
    ...options,
    focusedArtifact: options.artifact ? parseFocusedArtifact(options.artifact) : options.focusedArtifact,
    forceConflict: options.forceConflict || options.adopt,
    replaceConflict: options.replaceConflict || options.adopt,
  }, { defaultUser: shouldDefaultUserInstall(nameOrSource, options) });
  const outputFormat = effectivePlanOutputFormat(normalizedOptions);
  const composite = await resolveSelectedCompositeProfile(normalizedOptions);
  if (composite) {
    if (outputFormat !== "human") {
      throw new Error("Composite profile plan/install currently requires human output; use status --json for the versioned member protocol.");
    }
    await runCompositeInstall(
      composite.workspaceRoot,
      composite.name,
      composite.profile,
      nameOrSource,
      normalizedOptions,
      behavior,
    );
    return;
  }
  if (outputFormat !== "human") {
    const report = await buildPlanReport(nameOrSource, normalizedOptions);
    if (report.targets.some((target) => target.hasBlockingChanges)) process.exitCode = 1;
    if (behavior.apply) {
      await runInstallCommand(
        nameOrSource,
        { ...normalizedOptions, format: "human", json: false },
        { apply: true, quiet: true },
      );
      report.applied = true;
    }
    process.stdout.write(`${renderReport(report, outputFormat)}\n`);
    return;
  }

  if (normalizedOptions.profile) {
    const profileScope = await resolveCliWorkspaceScope(normalizedOptions);
    const workspaceRoot = profileScope.root;
    const results = await syncProfile({
      workspaceRoot,
      fleetId: profileScope?.fleetId,
      profile: normalizedOptions.profile,
      source: nameOrSource,
      driver: normalizedOptions.driver,
      mode: normalizedOptions.mode,
      select: selectedArtifactsFromOptions(normalizedOptions),
      installationType: normalizedOptions.installationType,
      dryRun: !behavior.apply,
      executePlugins: normalizedOptions.executePlugins,
      reloadRuntimes: shouldReloadRuntimes(normalizedOptions),
      allowAdapterCode: normalizedOptions.allowAdapterCode,
      forceDrift: normalizedOptions.forceDrift,
      forceConflict: normalizedOptions.forceConflict,
      forceForeignState: normalizedOptions.forceForeignState,
      replaceConflict: normalizedOptions.replaceConflict,
      recoverLegacyState: normalizedOptions.recoverLegacyState,
      noDeps: noDepsFromOptions(normalizedOptions),
      includeSuggestions: normalizedOptions.withSuggestions,
      suggestionAliases: suggestionAliasesFromOptions(normalizedOptions),
      lockedResolution: true,
      frozenLock: normalizedOptions.frozenLock,
      offline: normalizedOptions.offline,
      yes: normalizedOptions.yes,
      trustPatterns: normalizedOptions.trust ?? [],
      readOnly: !behavior.apply,
      isTTY: process.stdin.isTTY === true,
      warn: (message) => console.warn(message),
    });
    for (const result of results) {
      if (!behavior.quiet) {
        console.log(`Profile ${normalizedOptions.profile} / ${result.runtime} / ${result.packageName} at ${result.targetRoot} (${result.transport}):`);
        if (result.transport === "local-run-as") console.log(`STATE   ${result.plan.stateKey}`);
        console.log(formatPlan(result.plan));
        if (result.reloaded) console.log(`Reloaded runtime via ${result.reloadCommandSummary}.`);
      }
      if (result.plan.hasBlockingChanges) process.exitCode = 1;
    }
    if (behavior.apply && !behavior.quiet) {
      console.log("Applied.");
    }
    return;
  }

  const targets = await resolveCliTargets(normalizedOptions);

  for (const target of targets) {
    if (target.transport === "local-run-as" && (target.reloadRuntimes || shouldReloadRuntimes(normalizedOptions))) {
      throw new Error("local-run-as refuses runtime reload before writes.");
    }
    const targetOptions = optionsForResolvedTarget(normalizedOptions, target);
    const config = await readMergedWorkspaceConfig(target.workspaceRoot);
    const configured = nameOrSource ? findConfiguredPackageForTarget(packagesForCliTarget(config.packages, target, targetOptions), nameOrSource, targetOptions, target) : undefined;
    let source: string | undefined;
    let scope = configured?.name;
    let extraPackage: WorkspacePackage | undefined;

    if (targetOptions.focusedArtifact && !configured) {
      throw new Error("--artifact requires an existing configured package for this target.");
    }

    if (nameOrSource && !configured) {
      try {
        let entry = await packageEntryFromSource(nameOrSource, target.workspaceRoot, {
          ...targetOptions,
          adapter: targetOptions.adapter ?? target.adapter,
          deferGraphRendering: true,
        });
        if (targetOptions.multiAdapterSource) {
          entry = packageEntryWithAdapterSuffix(entry);
        }
        scope = entry.name;
        source = nameOrSource;
        extraPackage = entry;
      } catch (error) {
        throw teachingInstallError(nameOrSource, error);
      }
    }

    const results = await buildGraphPlansForTarget(target, source, { ...targetOptions, scope, extraPackage, reportFormat: outputFormat }, { mode: "install" });
    try {
      for (const result of results) {
        if (!behavior.quiet) console.log(formatGraphPlan(result));
        if (behavior.apply) {
          declareMutationPath(result.graphLockPath);
          if (extraPackage && !targetOptions.onlySource) declareMutationPath(workspaceConfigPath(target.workspaceRoot));
          const transport = transportForTarget(target);
          const executePlugins = target.executePlugins ?? targetOptions.executePlugins;
          await applyCombinedInstallPlan(result.plan, {
            executePlugins,
            transport,
            graphLockDigest: result.graphLockDigest,
            graphLock: { path: result.graphLockPath, lock: result.bundle.graphLock },
          });
          const reloaded = await reloadRuntimeAfterPluginChanges(result.plan, target, transport, {
            enabled: target.reloadRuntimes ?? shouldReloadRuntimes(targetOptions),
            executePlugins,
          });
          if (!behavior.quiet) {
            console.log(`Applied ${result.plan.adapter} at ${result.plan.targetRoot}.`);
            if (reloaded) console.log(`Reloaded runtime via ${formatReloadCommands(target.reloadCommands)}.`);
          }
        }
        if (result.plan.hasBlockingChanges) process.exitCode = 1;
      }
    } finally {
      await Promise.all(results.map((result) => rm(result.bundle.root, { recursive: true, force: true })));
    }

    if (behavior.apply && extraPackage && !targetOptions.onlySource) {
      await writeWorkspaceConfig(target.workspaceRoot, upsertPackage(await readWorkspaceConfig(target.workspaceRoot), extraPackage));
    }
  }
}

async function buildPlanReport(
  nameOrSource: string | undefined,
  options: GraphCliOptions & {
    profile?: string;
    targetRoot?: string;
    agent?: string;
    all?: boolean;
    allDetected?: boolean;
    adapter?: string;
    installationType?: string;
    multiAdapterSource?: boolean;
  },
): Promise<PlanReport> {
  const normalizedOptions = normalizeRuntimeScopeOptions(options, { defaultUser: shouldDefaultUserInstall(nameOrSource, options) });
  const reportTargets: PlanReportTarget[] = [];
  const reportWarnings: string[] = [];
  const collectWarning = (message: string) => {
    reportWarnings.push(message);
  };

  if (normalizedOptions.profile) {
    const profileScope = await resolveCliWorkspaceScope(normalizedOptions);
    const workspaceRoot = profileScope.root;
    const results = await syncProfile({
      workspaceRoot,
      fleetId: profileScope?.fleetId,
      profile: normalizedOptions.profile,
      source: nameOrSource,
      driver: normalizedOptions.driver,
      mode: normalizedOptions.mode,
      select: selectedArtifactsFromOptions(normalizedOptions),
      installationType: normalizedOptions.installationType,
      dryRun: true,
      executePlugins: normalizedOptions.executePlugins,
      allowAdapterCode: normalizedOptions.allowAdapterCode,
      forceDrift: normalizedOptions.forceDrift,
      forceConflict: normalizedOptions.forceConflict,
      forceForeignState: normalizedOptions.forceForeignState,
      replaceConflict: normalizedOptions.replaceConflict,
      recoverLegacyState: normalizedOptions.recoverLegacyState,
      noDeps: noDepsFromOptions(normalizedOptions),
      includeSuggestions: normalizedOptions.withSuggestions,
      suggestionAliases: suggestionAliasesFromOptions(normalizedOptions),
      lockedResolution: true,
      frozenLock: normalizedOptions.frozenLock,
      offline: normalizedOptions.offline,
      yes: normalizedOptions.yes,
      trustPatterns: normalizedOptions.trust ?? [],
      readOnly: true,
      isTTY: false,
      warn: collectWarning,
    });
    for (const result of results) {
      reportTargets.push(installPlanReportTarget(result.plan, result.graphLockDigest));
    }
    return planReport(reportTargets, reportWarnings);
  }

  const targets = await resolveCliTargets(normalizedOptions);
  for (const target of targets) {
    const targetOptions = optionsForResolvedTarget(normalizedOptions, target);
    const config = await readMergedWorkspaceConfig(target.workspaceRoot);
    const configured = nameOrSource ? findConfiguredPackageForTarget(packagesForCliTarget(config.packages, target, targetOptions), nameOrSource, targetOptions, target) : undefined;
    let source: string | undefined;
    let scope = configured?.name;
    let extraPackage: WorkspacePackage | undefined;

    if (targetOptions.focusedArtifact && !configured) {
      throw new Error("--artifact requires an existing configured package for this target.");
    }

    if (nameOrSource && !configured) {
      try {
        let entry = await packageEntryFromSource(nameOrSource, target.workspaceRoot, {
          ...targetOptions,
          adapter: targetOptions.adapter ?? target.adapter,
          deferGraphRendering: true,
          warn: collectWarning,
        });
        if (targetOptions.multiAdapterSource) {
          entry = packageEntryWithAdapterSuffix(entry);
        }
        scope = entry.name;
        source = nameOrSource;
        extraPackage = entry;
      } catch (error) {
        throw teachingInstallError(nameOrSource, error);
      }
    }

    const results = await buildGraphPlansForTarget(
      target,
      source,
      {
        ...targetOptions,
        scope,
        extraPackage,
        dryRun: true,
        reportFormat: "json",
        suppressEmptyMessage: true,
        warn: collectWarning,
      },
      { mode: "install" },
    );
    for (const result of results) {
      reportTargets.push(installPlanReportTarget(result.plan, result.graphLockDigest));
      reportWarnings.push(...result.warnings);
      await rm(result.bundle.root, { recursive: true, force: true });
    }
  }
  return planReport(reportTargets, reportWarnings);
}

function effectivePlanOutputFormat(options: { json?: boolean; format?: string }): PlanOutputFormat {
  const format = options.format ?? "human";
  if (!isPlanOutputFormat(format)) {
    throw new Error(`Unknown --format value: ${format}. Valid formats: ${planOutputFormats.join(", ")}.`);
  }
  if (options.json && format !== "human" && format !== "json") {
    throw new Error(`--json conflicts with --format ${format}. Use --format json instead.`);
  }
  return format !== "human" ? format : options.json ? "json" : "human";
}

function isPlanOutputFormat(value: string): value is PlanOutputFormat {
  return (planOutputFormats as readonly string[]).includes(value);
}

async function packageEntryFromSource(
  source: string,
  targetRoot: string,
  options: {
    driver?: string;
    adapter?: string;
    runtimes?: string[];
    adapterConfig?: string;
    adapterModule?: string;
    allowAdapterCode?: boolean;
    mode?: "pinned" | "tracking";
    version?: string;
    name?: string;
    select?: string[];
    skill?: string[];
    skills?: string[];
    withSuggestions?: boolean;
    suggestion?: string[];
    suggestions?: string[];
    override?: string[];
    overrides?: string[];
    frozenLock?: boolean;
    offline?: boolean;
    installationType?: string;
    warn?: (message: string) => void;
    deferGraphRendering?: boolean;
  },
): Promise<WorkspacePackage> {
  const lockMode = options.frozenLock === true || options.offline === true;
  const resolvedInput = await resolvePackageSource(source, targetRoot, { offline: lockMode });
  const resolvedSource = resolvedInput.source;
  const selectedArtifacts = selectedArtifactsFromOptionsOrRegistry(options, resolvedInput.registryEntry);
  const driverName = (options.driver ?? inferSourceDriverName(resolvedSource)) as WorkspacePackage["driver"];
  const driver = getSourceDriver(driverName);
  const adapter = await resolveAdapter({
    adapter: options.adapter ?? "openclaw",
    adapterConfig: options.adapterConfig,
    adapterModule: options.adapterModule,
    allowAdapterCode: options.allowAdapterCode,
    baseDir: targetRoot,
    warn: options.warn ?? ((message) => console.warn(message)),
  });
  const provisionalName = options.name ?? resolvedInput.registryEntry?.name ?? source;
  const initialVersion = options.mode === "tracking" && options.version
    ? await effectiveTrackingRef({
      name: provisionalName,
      source: resolvedSource,
      driver: driverName,
      adapter: adapter.name,
      installationType: options.installationType,
      mode: "tracking",
      version: options.version,
    }, targetRoot, { offline: options.offline })
    : undefined;
  if (initialVersion?.availability?.error || initialVersion?.availability?.stale) {
    throw new Error(
      `Cannot select an initial version for ${provisionalName}: `
      + `${initialVersion.availability?.error ?? "version metadata is stale"}`,
    );
  }
  if (initialVersion?.availability && !initialVersion.availability.latestAllowedRef) {
    throw new Error(
      `No available version of ${provisionalName} satisfies ${options.version}; `
      + `latest overall is ${initialVersion.availability.latestOverall ?? "unknown"}.`,
    );
  }
  const bundle = options.deferGraphRendering
    ? await stageSourceRaw(driver, resolvedSource, {
      cacheRoot: join(targetRoot, ".agentwheel", "cache"),
      mode: options.mode,
      ref: initialVersion?.ref,
      frozenLock: lockMode,
    })
    : await stageSource(driver, resolvedSource, {
      workspaceRoot: targetRoot,
      adapter,
      cacheRoot: join(targetRoot, ".agentwheel", "cache"),
      mode: options.mode,
      ref: initialVersion?.ref,
      frozenLock: lockMode,
      select: selectedArtifacts,
    });
  const installationArtifacts = options.deferGraphRendering
    ? filterArtifactsBySelection(bundle.artifacts, selectedArtifacts)
      .filter((artifact) => !artifact.runtimes?.length || artifact.runtimes.includes(adapter.name))
    : bundle.artifacts;
  const installationType = resolveInstallationTypeForArtifacts(
    adapter,
    installationArtifacts.map((artifact) => artifact.type),
    options.installationType,
  );
  try {
    return {
      name: options.name ?? resolvedInput.registryEntry?.name ?? bundle.source.packageName ?? source,
      source: resolvedSource,
      driver: driverName,
      adapter: adapter.name,
      runtimes: options.runtimes?.length ? options.runtimes : undefined,
      installationType,
      adapterConfig: options.adapterConfig,
      adapterModule: options.adapterModule,
      adapterCodeHash: adapter.programmatic?.hash,
      mode: options.mode ?? "pinned",
      version: options.version,
      requestedRef: bundle.source.requestedRef,
      select: selectedArtifacts,
      withSuggestions: options.withSuggestions === true ? true : undefined,
      suggestions: suggestionAliasesFromOptions(options),
      overrides: overrideArtifactsFromOptions(options),
    };
  } finally {
    await rm(bundle.root, { recursive: true, force: true });
  }
}

function findConfiguredPackage(packages: WorkspacePackage[], value: string): WorkspacePackage | undefined {
  return packages.find((pkg) => pkg.name === value || pkg.source === value);
}

function findConfiguredPackageForTarget(
  packages: WorkspacePackage[],
  value: string,
  options: { multiAdapterSource?: boolean },
  target: RuntimeTarget,
): WorkspacePackage | undefined {
  const matches = packages.filter((pkg) => pkg.name === value || pkg.source === value);
  return options.multiAdapterSource ? matches.find((pkg) => pkg.adapter === target.adapter) : matches[0];
}

async function configuredPackageForSkill(
  target: RuntimeTarget,
  packages: WorkspacePackage[],
  skillName: string,
  options: GraphCliOptions,
  explicitPackageName?: string,
): Promise<WorkspacePackage> {
  const selector = `skills/${skillName}`;
  if (explicitPackageName) {
    const pkg = findConfiguredPackage(packages, explicitPackageName);
    if (!pkg) throw new Error(`Configured package not found: ${explicitPackageName}`);
    if (!(await packageSelectsSkillForTarget(target, pkg, selector, options))) {
      throw new Error(`Configured package '${pkg.name}' does not select ${selector}.`);
    }
    return pkg;
  }

  const adapterPackages = packages.filter((pkg) => pkg.adapter === target.adapter);
  const candidates = adapterPackages.length > 0 ? adapterPackages : packages;
  const matches: WorkspacePackage[] = [];
  for (const pkg of candidates) {
    if (await packageSelectsSkillForTarget(target, pkg, selector, options)) matches.push(pkg);
  }
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) {
    throw new Error(
      `Skill '${skillName}' has multiple configured owners: ${matches.map((pkg) => pkg.name).sort().join(", ")}. `
      + "Pass --package <name>.",
    );
  }
  throw new Error(
    `No configured owner found for skill '${skillName}'. `
    + `Add ${selector} to one package selection or pass --package <name>.`,
  );
}

async function packageSelectsSkillForTarget(
  target: RuntimeTarget,
  pkg: WorkspacePackage,
  selector: string,
  options: GraphCliOptions,
): Promise<boolean> {
  const explicitSelection = normalizeArtifactSelectors(pkg.select, pkg.skills);
  if (explicitSelection && !explicitSelection.some((candidate) => candidate === selector)) return false;

  const groups = new Map<string, PackageGraphGroup>();
  const group = graphGroupForPackage(groups, target, pkg, options);
  const state = await resolveCliTargetState(group.target, {
    ...options,
    installationType: group.installationType,
  });
  if (state.graphLock) {
    const lock = state.graphLock;
    const root = lock.canonical.roots.find((candidate) => candidate.rootId === pkg.name);
    if (root?.selected.includes(selector)) return true;
  }

  const results = await buildGraphPlansForTarget(target, undefined, {
    ...options,
    scope: pkg.name,
    onlySource: true,
    dryRun: true,
    suppressEmptyMessage: true,
    deferForeignStateCheck: true,
  }, { mode: "install" });
  try {
    return results.some((result) => result.bundle.graphLock.canonical.roots.some(
      (root) => root.rootId === pkg.name && root.selected.includes(selector),
    ));
  } finally {
    await Promise.all(results.map((result) => rm(result.bundle.root, { recursive: true, force: true })));
  }
}

function noDepsFromOptions(options: { noDeps?: boolean; deps?: boolean }): boolean {
  return options.noDeps === true || options.deps === false;
}

function shouldReloadRuntimes(options: { reloadRuntimes?: boolean; restartRuntimes?: boolean }): boolean {
  return options.reloadRuntimes === true || options.restartRuntimes === true;
}

function packageEntryWithAdapterSuffix(entry: WorkspacePackage): WorkspacePackage {
  const suffix = `-${entry.adapter}`;
  return entry.name.endsWith(suffix) ? entry : { ...entry, name: `${entry.name}${suffix}` };
}

function teachingInstallError(input: string, cause: unknown): Error {
  const message = cause instanceof Error ? cause.message : String(cause);
  return new Error(
    `'${input}' is not a configured package and could not be resolved as a source.\n`
    + "  To add and install a new package:   agentwheel install <source>   (e.g. github:org/pack)\n"
    + "  To see what's configured:   agentwheel status\n"
    + `\nResolver error: ${message}`,
  );
}

function nextInstallNudge(): string {
  return "Preview: agentwheel plan - Apply: agentwheel install";
}

async function resolveCliTargets(
  options: { targetRoot?: string; adapter?: string; installationType?: string; user?: boolean; local?: boolean; fleet?: string; agent?: string; profile?: string; all?: boolean; allDetected?: boolean },
  behavior: { preferAllProfile?: boolean } = {},
): Promise<RuntimeTarget[]> {
  const normalizedOptions = normalizeRuntimeScopeOptions(options);
  const scope = await resolveCliWorkspaceScope(normalizedOptions);
  const scopeRoot = scope.root;
  if (normalizedOptions.all && normalizedOptions.allDetected) {
    throw new Error("Choose either --all for configured agents or --all-detected for detected runtime directories.");
  }
  if (normalizedOptions.profile && (normalizedOptions.all || normalizedOptions.allDetected || normalizedOptions.agent)) {
    throw new Error("--profile cannot be combined with --all, --all-detected, or --agent.");
  }
  const adapters = adapterListFromOption(normalizedOptions.adapter);
  if (adapters.length > 1) {
    if (normalizedOptions.all || normalizedOptions.allDetected || normalizedOptions.agent || normalizedOptions.profile) {
      throw new Error("--adapter <a,b> cannot be combined with --all, --all-detected, --agent, or --profile. Use a profile for mixed configured targets.");
    }
    const targets = [];
    for (const adapter of adapters) {
      targets.push(await resolveRuntimeTarget({
        cwd: scopeRoot,
        targetRoot: normalizedOptions.targetRoot,
        adapter,
        installationType: normalizedOptions.installationType,
        fleetId: scope?.fleetId,
      }));
    }
    return targets;
  }
  if (normalizedOptions.profile) {
    return resolveProfileRuntimeTargets({
      cwd: scopeRoot ?? process.cwd(),
      targetRoot: normalizedOptions.targetRoot,
      installationType: normalizedOptions.installationType,
      fleetId: scope?.fleetId,
      profile: normalizedOptions.profile,
    });
  }
  if (normalizedOptions.all) {
    if (behavior.preferAllProfile && !normalizedOptions.agent) {
      const profileTargets = await tryResolveProfileAllRuntimeTargets(normalizedOptions, scopeRoot, scope?.fleetId);
      if (profileTargets) return profileTargets;
    }
    return resolveAllRuntimeTargets({
      cwd: scopeRoot,
      targetRoot: normalizedOptions.targetRoot,
      adapter: normalizedOptions.adapter,
      installationType: normalizedOptions.installationType,
      agent: normalizedOptions.agent,
      all: normalizedOptions.all,
      fleetId: scope?.fleetId,
    });
  }
  if (normalizedOptions.allDetected) {
    return resolveAllDetectedRuntimeTargets({
      cwd: scopeRoot,
      targetRoot: normalizedOptions.targetRoot,
      adapter: normalizedOptions.adapter,
      installationType: normalizedOptions.installationType,
      agent: normalizedOptions.agent,
      allDetected: normalizedOptions.allDetected,
      fleetId: scope?.fleetId,
    });
  }
  return [await resolveRuntimeTarget({
    cwd: scopeRoot,
    targetRoot: normalizedOptions.targetRoot,
    adapter: normalizedOptions.adapter,
    installationType: normalizedOptions.installationType,
    agent: normalizedOptions.agent,
    fleetId: scope?.fleetId,
  })];
}

async function tryResolveProfileAllRuntimeTargets(options: { targetRoot?: string; installationType?: string }, scopeRoot?: string, fleetId?: string): Promise<RuntimeTarget[] | undefined> {
  try {
    return await resolveProfileRuntimeTargets({
      cwd: scopeRoot ?? process.cwd(),
      targetRoot: options.targetRoot,
      installationType: options.installationType,
      fleetId,
      profile: "all",
    });
  } catch (error) {
    if (error instanceof Error && error.message === "Unknown profile: all") return undefined;
    throw error;
  }
}

function optionsForResolvedTarget<T extends { adapter?: string; multiAdapterSource?: boolean }>(options: T, target: RuntimeTarget): T {
  return adapterListFromOption(options.adapter).length > 1
    ? { ...options, adapter: target.adapter, multiAdapterSource: true }
    : options;
}

async function resolveAdapterForTarget(target: RuntimeTarget, options: { adapterConfig?: string; adapterModule?: string; allowAdapterCode?: boolean; reloadRuntimes?: boolean; restartRuntimes?: boolean; warn?: (message: string) => void }) {
  const adapterOptions = adapterOptionsForTarget(target, options);
  if (target.transport === "local-run-as" && (target.reloadRuntimes || shouldReloadRuntimes(options))) throw new Error("local-run-as refuses runtime reload before writes.");
  if (target.transport === "local-run-as" && adapterOptions.adapterModule) throw new Error("local-run-as refuses programmatic adapters before loading code.");
  return resolveAdapter({
    adapter: target.adapter,
    adapterConfig: adapterOptions.adapterConfig,
    adapterModule: adapterOptions.adapterModule,
    allowAdapterCode: adapterOptions.allowAdapterCode,
    baseDir: target.workspaceRoot,
    warn: options.warn ?? ((message) => console.warn(message)),
  });
}

function adapterOptionsForTarget(
  target: RuntimeTarget,
  options: { adapterConfig?: string; adapterModule?: string; allowAdapterCode?: boolean },
) {
  return {
    adapterConfig: options.adapterConfig ?? target.adapterConfig,
    adapterModule: options.adapterModule ?? target.adapterModule,
    allowAdapterCode: options.allowAdapterCode,
  };
}

function targetKeyForTarget(target: RuntimeTarget, adapterName?: string): string {
  return target.targetKey ?? target.agentName ?? adapterName ?? target.source;
}

interface GraphCliOptions {
  dryRun?: boolean;
  json?: boolean;
  executePlugins?: boolean;
  reloadRuntimes?: boolean;
  restartRuntimes?: boolean;
  allowAdapterCode?: boolean;
  adapterConfig?: string;
  adapterModule?: string;
  adapter?: string;
  installationType?: string;
  user?: boolean;
  local?: boolean;
  fleet?: string;
  targetRoot?: string;
  agent?: string;
  all?: boolean;
  allDetected?: boolean;
  profile?: string;
  driver?: string;
  mode?: "pinned" | "tracking";
  select?: string[];
  skill?: string[];
  skills?: string[];
  override?: string[];
  overrides?: string[];
  noDeps?: boolean;
  deps?: boolean;
  withSuggestions?: boolean;
  suggestion?: string[];
  suggestions?: string[];
  dependency?: string[];
  onlySource?: boolean;
  frozenLock?: boolean;
  offline?: boolean;
  refresh?: boolean;
  yes?: boolean;
  trust?: string[];
  scope?: string;
  keepFiles?: boolean;
  forceDrift?: boolean;
  forceConflict?: boolean;
  forceForeignState?: boolean;
  replaceConflict?: boolean;
  recoverLegacyState?: boolean;
  format?: string;
  reportFormat?: PlanOutputFormat;
  suppressEmptyMessage?: boolean;
  warn?: (message: string) => void;
  extraPackage?: WorkspacePackage;
  multiAdapterSource?: boolean;
  adopt?: boolean;
  retireExactMcp?: boolean;
  expectedFromWorkspaceOwner?: string;
  artifact?: string;
  focusedArtifact?: { type: string; name: string };
  retireOwner?: string;
  deferForeignStateCheck?: boolean;
}

async function runExactMcpRetirement(packageName: string, options: GraphCliOptions & { fromWorkspaceRoot?: string }): Promise<void> {
  const normalizedOptions = normalizeRuntimeScopeOptions(options);
  const targets = await resolveCliTargets(normalizedOptions);
  if (targets.length !== 1) {
    throw new Error(`Exact MCP retirement requires exactly one runtime target, found ${targets.length}.`);
  }
  const target = targets[0]!;
  const expectedFromWorkspaceOwner = options.fromWorkspaceRoot
    ? workspaceOwnerForRoot(normalizeCliPath(options.fromWorkspaceRoot))
    : undefined;
  const results = await buildGraphPlansForTarget(target, undefined, {
    ...normalizedOptions,
    scope: packageName,
    onlySource: true,
    retireExactMcp: true,
    expectedFromWorkspaceOwner,
    deferForeignStateCheck: true,
    dryRun: true,
  }, { mode: "install" });
  if (results.length !== 1) {
    await Promise.all(results.map((result) => rm(result.bundle.root, { recursive: true, force: true })));
    throw new Error(`Exact MCP retirement requires one package plan, found ${results.length}.`);
  }
  const result = results[0]!;
  try {
    const publicPlan = { ...result.plan, operations: result.plan.operations.map(({ keyOwnership, keyRelease, keyMigration, ...operation }) => ({
      ...operation,
      ...(keyMigration ? { migrationDigest: keyMigration.planDigest } : {}),
      ...(keyOwnership ? { ownedKeys: keyOwnership.map((claim) => claim.path) } : {}),
      ...(keyRelease?.length ? { releasedKeys: keyRelease.map((claim) => claim.path) } : {}),
    })) };
    console.log(options.json ? JSON.stringify(publicPlan, null, 2) : formatGraphPlan(result));
    if (result.plan.hasBlockingChanges) {
      process.exitCode = 1;
      return;
    }
    if (!options.dryRun) {
      await uninstall(result.plan, { transport: transportForTarget(target) });
      console.log(`Retired exact MCP contribution for ${result.plan.adapter} at ${result.plan.targetRoot}.`);
    }
  } finally {
    await rm(result.bundle.root, { recursive: true, force: true });
  }
}

interface PackageGraphGroup {
  target: RuntimeTarget;
  installationType: string;
  adapterOptions: {
    adapterConfig?: string;
    adapterModule?: string;
    allowAdapterCode?: boolean;
  };
  packages: WorkspacePackage[];
  extraRoots: GraphRootRequest[];
  extraPackages: WorkspacePackage[];
}

async function runSkillUpdateCommand(
  skillName: string,
  options: GraphCliOptions & { package?: string; adopt?: boolean },
): Promise<void> {
  const normalizedOptions = normalizeRuntimeScopeOptions(options);
  const composite = await resolveSelectedCompositeProfile(normalizedOptions);
  if (composite) {
    await runCompositeSkillUpdate(
      composite.workspaceRoot,
      composite.name,
      composite.profile,
      skillName,
      options.package,
      normalizedOptions,
    );
    return;
  }
  const targets = await resolveCliTargets(normalizedOptions, { preferAllProfile: true });
  for (const target of targets) {
    const config = await readMergedWorkspaceConfig(target.workspaceRoot);
    const owner = await configuredPackageForSkill(target, packagesForCliTarget(config.packages, target, normalizedOptions), skillName, normalizedOptions, options.package);
    const mode = owner.mode === "tracking" ? "update" : "install";
    console.log(`Skill ${skillName}: ${owner.name} (${mode}).`);
    await runConfiguredGraphPackages(target, {
      ...normalizedOptions,
      scope: owner.name,
      onlySource: true,
      focusedArtifact: { type: "skills", name: skillName },
      replaceConflict: options.adopt === true,
    }, { mode });
  }
}

async function runConfiguredGraphPackages(
  target: RuntimeTarget,
  options: GraphCliOptions,
  behavior: { mode: "install" | "update" },
): Promise<void> {
  const results = await buildGraphPlansForTarget(target, undefined, options, behavior);
  try {
    for (const result of results) {
      console.log(`${behavior.mode === "update" ? "Update" : "Install"} ${result.plan.adapter} at ${result.plan.targetRoot}:`);
      console.log(formatGraphPlan(result));
      if (!options.dryRun) {
        declareMutationPath(result.graphLockPath);
        const transport = transportForTarget(target);
        const executePlugins = target.executePlugins ?? options.executePlugins;
        await applyCombinedInstallPlan(result.plan, {
          executePlugins,
          transport,
          graphLockDigest: result.graphLockDigest,
          graphLock: { path: result.graphLockPath, lock: result.bundle.graphLock },
        });
        const reloaded = await reloadRuntimeAfterPluginChanges(result.plan, target, transport, {
          enabled: target.reloadRuntimes ?? shouldReloadRuntimes(options),
          executePlugins,
        });
        console.log(`Applied ${result.plan.adapter} at ${result.plan.targetRoot}.`);
        if (reloaded) console.log(`Reloaded runtime via ${formatReloadCommands(target.reloadCommands)}.`);
      }
      if (result.plan.hasBlockingChanges) process.exitCode = 1;
    }
  } finally {
    await Promise.all(results.map((result) => rm(result.bundle.root, { recursive: true, force: true })));
  }
}

async function buildGraphPlansForTarget(
  target: RuntimeTarget,
  source: string | undefined,
  options: GraphCliOptions,
  behavior: { mode: "install" | "update"; readOnly?: boolean },
) {
  const bundleRoots: string[] = [];
  try {
    const results = await collectGraphPlansForTarget(target, source, options, behavior, bundleRoots);
    for (const result of results) await refreshInstructionHealth(result.plan, transportForTarget(target));
    return results;
  } catch (error) {
    await Promise.all(bundleRoots.map((root) => rm(root, { recursive: true, force: true })));
    throw error;
  }
}

async function collectGraphPlansForTarget(
  target: RuntimeTarget,
  source: string | undefined,
  options: GraphCliOptions,
  behavior: { mode: "install" | "update"; readOnly?: boolean },
  bundleRoots: string[],
) {
  const targetOptions = optionsForResolvedTarget(options, target);
  const config = await readMergedWorkspaceConfig(target.workspaceRoot);
  if (targetOptions.retireOwner && config.packages.some(pkg => pkg.name === targetOptions.retireOwner)) {
    throw new Error("Cannot retire a package alias that is still configured.");
  }
  const targetPackages = packagesForCliTarget(config.packages, target, targetOptions);
  const groups = new Map<string, PackageGraphGroup>();
  const selectedArtifacts = selectedArtifactsFromOptions(targetOptions);
  const dependencyUpdateSelectors = sortedUniqueValues(targetOptions.dependency ?? []);
  const scopedDependencyUpdate = behavior.mode === "update" && dependencyUpdateSelectors.length > 0;
  const scopedPackage = targetOptions.scope ? findConfiguredPackage(targetPackages, targetOptions.scope) : undefined;
  const scopedRootId = scopedPackage?.name ?? (source ? targetOptions.scope : undefined);
  if (targetOptions.scope && !scopedPackage && !source) throw new Error(`Configured package not found: ${targetOptions.scope}`);

  if (scopedPackage && targetOptions.onlySource) {
    const group = graphGroupForPackage(groups, target, scopedPackage, targetOptions);
    group.packages.push(scopedPackage);
  } else if (!source || !targetOptions.onlySource) {
    for (const pkg of targetPackages) {
      const group = graphGroupForPackage(groups, target, pkg, targetOptions);
      group.packages.push(pkg);
    }
  }
  if (!source && !targetOptions.scope) {
    for (const pkg of config.packages.filter((candidate) => !targetPackages.includes(candidate))) {
      graphGroupForPackage(groups, target, pkg, targetOptions);
    }
  }

  if (source) {
    let entry = targetOptions.extraPackage ?? await packageEntryFromSource(source, target.workspaceRoot, {
      ...targetOptions,
      deferGraphRendering: true,
    });
    if (targetOptions.multiAdapterSource) {
      entry = packageEntryWithAdapterSuffix(entry);
    }
    const sourceTarget = target;
    const sourceInstallationType = targetOptions.installationType ?? entry.installationType ?? sourceTarget.installationType ?? "local";
    const sourceAdapterOptions = adapterOptionsForTarget(sourceTarget, targetOptions);
    const key = graphGroupKey(sourceTarget, {
      installationType: sourceInstallationType,
      ...sourceAdapterOptions,
    });
    const group = groups.get(key) ?? {
      target: sourceTarget,
      installationType: sourceInstallationType,
      adapterOptions: sourceAdapterOptions,
      packages: [],
      extraRoots: [],
      extraPackages: [],
    };
    group.extraPackages.push(entry);
    groups.set(key, group);
  }

  if (groups.size === 0) {
    const message = `No packages configured at ${target.workspaceRoot}.`;
    if (!targetOptions.suppressEmptyMessage) {
      if (targetOptions.reportFormat && targetOptions.reportFormat !== "human") console.warn(message);
      else console.log(message);
    }
    return [];
  }

  const results = [];
  for (const group of groups.values()) {
    const adapter = await resolveAdapterForTarget(group.target, { ...group.adapterOptions, warn: targetOptions.warn });
    const transport = transportForTarget(group.target);
    const allPackages = [...group.packages, ...group.extraPackages];
    const excludedRootIds = config.packages.filter((pkg) => !targetPackages.includes(pkg)
      && graphGroupKey(targetForPackage(target, pkg, targetOptions), {
        installationType: targetOptions.installationType ?? pkg.installationType ?? target.installationType ?? "local",
        adapterConfig: targetOptions.adapterConfig ?? target.adapterConfig ?? pkg.adapterConfig,
        adapterModule: targetOptions.adapterModule ?? target.adapterModule ?? pkg.adapterModule,
      }) === graphGroupKey(group.target, { ...group.adapterOptions, installationType: group.installationType }))
      .map((pkg) => pkg.name);
    const groupHasScope = !scopedRootId || allPackages.some((pkg) => pkg.name === scopedRootId || pkg.source === targetOptions.scope);
    if (behavior.mode === "install" && scopedRootId && !groupHasScope) continue;
    if (behavior.readOnly !== true && targetOptions.dryRun !== true) {
      const pendingState = await journalStateForTarget(group.target, {
        ...targetOptions,
        installationType: group.installationType,
      });
      if (await readApplyJournal(
        pendingState.installRoot,
        pendingState.adapter.name,
        pendingState.transport,
        pendingState.state,
      )) {
        await recoverPendingApply(
          pendingState.installRoot,
          pendingState.adapter.name,
          pendingState.transport,
          pendingState.state,
        );
      }
    }
    const priorGroupState = await resolveCliTargetState(group.target, {
      ...targetOptions,
      installationType: group.installationType,
      recoverLegacyState: targetOptions.recoverLegacyState,
    });
    const previousGroupLock = priorGroupState.graphLock;
    const dependencyUpdateRootNames = new Set<string>();
    if (scopedDependencyUpdate) {
      for (const pkg of group.packages) {
        const root = previousGroupLock?.canonical.roots.find((candidate) => candidate.rootId === pkg.name);
        if (root?.mode !== "tracking") continue;
        const node = previousGroupLock?.canonical.nodes.find((candidate) => candidate.id === root.graphNodeId);
        if (node && dependencyUpdateSelectors.some((selector) => dependencyUpdateSelectorMatchesRoot(root, node, selector))) {
          dependencyUpdateRootNames.add(pkg.name);
        }
      }
    }
    const updateScope = behavior.mode === "update" ? (scopedPackage ? new Set([scopedPackage.name]) : undefined) : undefined;
    const versionSelections = new Map<string, { ref?: string; availability?: VersionAvailability }>();
    const lockedVersionRefs = new Map<string, string>();
    const versionPolicyUpdateNames = new Set<string>();
    for (const pkg of allPackages) {
      if (pkg.mode !== "tracking" || !pkg.version) continue;
      const previousRoot = previousGroupLock?.canonical.roots.find((candidate) => candidate.rootId === pkg.name);
      const previousNode = previousRoot
        ? previousGroupLock?.canonical.nodes.find((candidate) => candidate.id === previousRoot.graphNodeId)
        : undefined;
      const policyRequiresResolution = !previousNode || !satisfiesVersionRange(previousNode.version, pkg.version);
      if (!policyRequiresResolution && previousNode?.requestedRef) {
        lockedVersionRefs.set(pkg.name, previousNode.requestedRef);
      }
      const packageUpdateSelected = !updateScope || updateScope.has(pkg.name);
      if ((behavior.mode === "update" && packageUpdateSelected)
        || (behavior.mode === "install" && policyRequiresResolution)) {
        const selection = await effectiveTrackingRef(pkg, group.target.workspaceRoot, {
          offline: targetOptions.offline,
          forceRefresh: targetOptions.refresh,
        });
        if (selection.availability?.error || selection.availability?.stale) {
          throw new Error(
            `Cannot resolve ${pkg.name} with stale version metadata: `
            + `${selection.availability?.error ?? "version index TTL expired"}`,
          );
        }
        versionSelections.set(pkg.name, selection);
        if (policyRequiresResolution) versionPolicyUpdateNames.add(pkg.name);
        if (!selection.availability?.latestAllowed) {
          targetOptions.warn?.(
            `No available version of ${pkg.name} satisfies ${pkg.version}; `
            + `latest overall is ${selection.availability?.latestOverall ?? "unknown"}.`,
          );
        }
      }
    }
    const roots: GraphRootRequest[] = [
      ...allPackages.map((pkg) => {
        const versionSelection = versionSelections.get(pkg.name);
        const versionAllowsUpdate = !pkg.version || Boolean(versionSelection?.availability?.latestAllowed);
        const updateThisPackage = behavior.mode === "update" && !scopedDependencyUpdate
          && pkg.mode === "tracking"
          && versionAllowsUpdate
          && (!updateScope || updateScope.has(pkg.name) || updateScope.has(pkg.source));
        const packageIsScoped = scopedRootId ? pkg.name === scopedRootId || pkg.source === targetOptions.scope : true;
        if (pkg.selection && selectedArtifacts && packageIsScoped) {
          throw new Error(`--select/--skill cannot override imported selection for configured package '${pkg.name}'.`);
        }
        return {
          rootId: pkg.name,
          source: pkg.source,
          mode: pkg.mode,
          version: pkg.version,
          ref: versionSelection?.ref ?? lockedVersionRefs.get(pkg.name) ?? pkg.requestedRef,
          select: pkg.selection ? undefined : selectedArtifacts && packageIsScoped ? selectedArtifacts : normalizeArtifactSelectors(pkg.select, pkg.skills),
          selection: pkg.selection,
          aliases: pkg.aliases,
          overrides: pkg.overrides,
          includeSuggestions: targetOptions.withSuggestions === true || pkg.withSuggestions === true,
          suggestionAliases: packageSuggestionAliases(pkg, targetOptions),
          useLock: behavior.mode === "install"
            ? !versionPolicyUpdateNames.has(pkg.name)
            : scopedDependencyUpdate
              ? !dependencyUpdateRootNames.has(pkg.name)
              : !updateThisPackage,
        };
      }),
      ...group.extraRoots,
    ];
    if (behavior.mode === "update") {
      const changed = roots.filter((root) => root.useLock === false);
      if (changed.length === 0 && !scopedDependencyUpdate && excludedRootIds.length === 0) {
        const label = targetOptions.scope ? ` ${targetOptions.scope}` : "";
        console.log(`No tracking packages to update${label}.`);
        continue;
      }
    }
    const result = await createGraphSourcePlan({
      roots,
      allowEmptyRoots: roots.length === 0,
      excludedRootIds,
      targetRoot: group.target.targetRoot,
      workspaceRoot: group.target.workspaceRoot,
      fleetId: group.target.fleetId,
      adapter,
      transport,
      targetKey: targetKeyForTarget(group.target, adapter.name),
      targetFingerprintParts: targetFingerprintParts(group.target, adapter, group.adapterOptions, group.installationType),
      installationType: group.installationType,
      stateKey: group.target.stateKey,
      noDeps: noDepsFromOptions(targetOptions),
      includeSuggestions: targetOptions.withSuggestions,
      suggestionAliases: suggestionAliasesFromOptions(targetOptions),
      lockedResolution: behavior.mode === "install" || scopedDependencyUpdate,
      dependencyUpdateSelectors,
      frozenLock: targetOptions.frozenLock,
      offline: targetOptions.offline,
      yes: targetOptions.yes,
      trustPatterns: targetOptions.trust ?? [],
      readOnly: behavior.readOnly === true || targetOptions.dryRun === true,
      isTTY: process.stdin.isTTY === true,
      forceDrift: targetOptions.forceDrift,
      forceConflict: targetOptions.forceConflict,
      forceForeignState: targetOptions.forceForeignState,
      deferForeignStateCheck: targetOptions.deferForeignStateCheck === true || targetOptions.focusedArtifact !== undefined,
      replaceConflict: targetOptions.replaceConflict,
      retireExactMcp: targetOptions.retireExactMcp,
      expectedFromWorkspaceOwner: targetOptions.expectedFromWorkspaceOwner,
      recoverLegacyState: targetOptions.recoverLegacyState,
    });
    bundleRoots.push(result.bundle.root);
    if ((behavior.mode === "install" || behavior.mode === "update") && scopedRootId) {
      const manifest = result.previousManifest;
      const previousLock = result.previousGraphLock;
      if (targetOptions.retireOwner && !previousLock) {
        throw new Error("--retire-owner requires an existing graph lock.");
      }
      const scopedResult = targetOptions.focusedArtifact
        ? previousLock
          ? scopeUpdatePlanToArtifact(result, scopedRootId, targetOptions.focusedArtifact, previousLock, manifest, targetOptions.retireOwner)
          : scopeInstallPlanToArtifact(result, scopedRootId, targetOptions.focusedArtifact, manifest)
        : previousLock
          ? scopeUpdatePlanToRoot(result, scopedRootId, previousLock, manifest)
          : scopeInstallPlanToRoot(result, scopedRootId, manifest);
      if (targetOptions.focusedArtifact && targetOptions.forceForeignState !== true) {
        const focusedPaths = scopedResult.plan.operations
          .filter((operation) => operationMatchesFocusedArtifact(
            operation,
            targetOptions.focusedArtifact!,
            focusedArtifactOwnerKeys(result.bundle.graphLock, previousLock, scopedRootId, targetOptions.focusedArtifact!),
          ))
          .map((operation) => operation.relativeDestPath);
        const ownership = await resolveWorkspaceOwnershipScope(group.target.workspaceRoot, {
          fleetId: group.target.fleetId,
        });
        await assertNoForeignWorkspaceStateForPlan(scopedResult.plan, {
          transport,
          workspaceRoot: group.target.workspaceRoot,
          workspaceOwner: workspaceOwnerForRoot(ownership.root, ownership.fleetId),
          plannedPaths: focusedPaths,
        });
      }
      results.push(scopedResult);
    } else if (scopedDependencyUpdate) {
      const manifest = result.previousManifest;
      const previousLock = result.previousGraphLock;
      if (!previousLock) {
        throw new Error(`Dependency update requires an existing graph lock for ${adapter.name} at ${group.target.targetRoot}.`);
      }
      results.push(scopeUpdatePlanToDependencies(result, dependencyUpdateSelectors, previousLock, manifest));
    } else {
      results.push(result);
    }
  }
  return results;
}

function scopeUpdatePlanToDependencies(
  result: GraphSourcePlanResult,
  selectors: string[],
  previousLock: Awaited<ReturnType<typeof readGraphLock>>,
  manifest: InstallManifest | undefined,
): GraphSourcePlanResult {
  const selectedNames = dependencyUpdatePackageNames(previousLock, selectors);
  const allowedNodeIds = new Set(result.graph.nodes
    .filter((node) => selectedNames.has(node.name))
    .map((node) => node.id));
  const queue = [...allowedNodeIds];
  while (queue.length > 0) {
    const parentId = queue.shift()!;
    for (const edge of result.graph.edges) {
      if (edge.from !== parentId || allowedNodeIds.has(edge.to)) continue;
      allowedNodeIds.add(edge.to);
      queue.push(edge.to);
    }
  }
  const selectedPreviousNodeIds = dependencyUpdateNodeIds(previousLock, selectors);
  const allowedNames = new Set(result.graph.nodes
    .filter((node) => allowedNodeIds.has(node.id))
    .map((node) => node.name));
  for (const name of selectedNames) allowedNames.add(name);

  const manifestByPath = new Map((manifest?.entries ?? []).map((entry) => [entry.path, entry]));
  const operations = result.plan.operations.flatMap((operation) => {
    if (operation.action === "skip" || operation.action === "keep" || operationBelongsToDependencyUpdate(operation, allowedNodeIds, allowedNames)) {
      return [operation];
    }
    return transformOutOfScopeOperation(
      operation,
      manifestByPath.get(operation.relativeDestPath),
      result.plan.targetRoot,
      `scoped dependency update ${selectors.join(", ")}`,
    );
  });
  const selectedRootIds = dependencyUpdateRootIds(previousLock, selectors);
  const graphLock = preserveUnrelatedGraphPackages(
    result.bundle.graphLock,
    previousLock,
    allowedNodeIds,
    selectedPreviousNodeIds,
    selectedRootIds,
  );
  const graphLockDigest = createHash("sha256").update(canonicalGraphLockJson(graphLock)).digest("hex");
  return {
    ...result,
    bundle: { ...result.bundle, graphLock },
    graphLockDigest,
    graphDiff: diffGraphLocks(previousLock, graphLock),
    plan: {
      ...result.plan,
      operations,
      graphLockDigest,
      hasBlockingChanges: operations.some((operation) => operation.action === "drift" || operation.action === "conflict"),
    },
  };
}

function preserveUnrelatedGraphPackages(
  current: GraphLock,
  previous: GraphLock,
  selectedCurrentNodeIds: Set<string>,
  selectedPreviousNodeIds: Set<string>,
  selectedRootIds: Set<string>,
): GraphLock {
  const selectedCurrentRoots = current.canonical.roots.filter((root) => selectedRootIds.has(root.rootId));
  const currentRootsById = new Map(selectedCurrentRoots.map((root) => [root.rootId, root]));
  const roots = previous.canonical.roots.map((root) => currentRootsById.get(root.rootId) ?? root);
  for (const root of selectedCurrentRoots) {
    if (!previous.canonical.roots.some((candidate) => candidate.rootId === root.rootId)) roots.push(root);
  }
  // A dependency can be shared by selected and unselected roots. Its old artifacts
  // and incoming edges remain evidence for the roots that were not resolved.
  const preservedNodeIds = new Set<string>();
  if (selectedRootIds.size > 0) {
    for (const root of previous.canonical.roots) {
      if (!selectedRootIds.has(root.rootId)) {
        for (const id of graphRootClosure(previous, root.rootId)) preservedNodeIds.add(id);
      }
    }
  }
  const replacedOwners = new Set([...selectedPreviousNodeIds].filter((id) => !preservedNodeIds.has(id)));
  for (const id of selectedRootIds) replacedOwners.add(`workspace:${id}`);
  const currentNodes = current.canonical.nodes.filter((node) => selectedCurrentNodeIds.has(node.id));
  const previousNodes = previous.canonical.nodes
    .filter((node) => !selectedPreviousNodeIds.has(node.id) || preservedNodeIds.has(node.id))
    .map((node) => ({ ...node, requiredBy: node.requiredBy.filter((owner) => !replacedOwners.has(owner)) }));
  const selectedCurrentArtifacts = current.canonical.artifacts.filter((artifact) => selectedCurrentNodeIds.has(artifact.graphNodeId));
  const previousArtifacts = previous.canonical.artifacts
    .filter((artifact) => !selectedPreviousNodeIds.has(artifact.graphNodeId) || preservedNodeIds.has(artifact.graphNodeId))
    .map((artifact) => ({ ...artifact, owners: artifact.owners.filter((owner) => !replacedOwners.has(owner)) }));
  const edgeTouchesSelected = (from: string, to: string) => selectedCurrentNodeIds.has(from)
    || selectedCurrentNodeIds.has(to);
  const previousEdge = (edge: { from: string; to: string }) => preservedNodeIds.has(edge.from)
    || (!selectedPreviousNodeIds.has(edge.from) && !selectedPreviousNodeIds.has(edge.to));
  const previousIncludeEdge = (edge: { fromNodeId: string; toNodeId: string }) => preservedNodeIds.has(edge.fromNodeId)
    || (!selectedPreviousNodeIds.has(edge.fromNodeId) && !selectedPreviousNodeIds.has(edge.toNodeId));
  const selectedCurrentRootIds = new Set(selectedCurrentRoots.map((root) => root.graphNodeId));
  const currentRootOrNode = (id: string) => selectedCurrentNodeIds.has(id) || selectedCurrentRootIds.has(id);
  const previousRootOrNode = (id: string) => selectedPreviousNodeIds.has(id)
    || previous.canonical.roots.some((root) => selectedRootIds.has(root.rootId) && root.graphNodeId === id);

  return canonicalizeGraphLock({
    ...current,
    canonical: {
      ...current.canonical,
      roots,
      nodes: uniqueBy([...currentNodes.map((node) => {
        const old = previousNodes.find((candidate) => candidate.id === node.id);
        return old ? { ...node, requiredBy: sortedUniqueValues([...node.requiredBy, ...old.requiredBy]),
          selected: sortedUniqueValues([...node.selected, ...old.selected]) } : node;
      }), ...previousNodes], (node) => node.id),
      edges: uniqueBy([
        ...current.canonical.edges.filter((edge) => edgeTouchesSelected(edge.from, edge.to)),
        ...previous.canonical.edges.filter(previousEdge),
      ], (edge) => `${edge.from}\0${edge.alias}\0${edge.to}`),
      includeEdges: uniqueBy([
        ...current.canonical.includeEdges.filter((edge) => edgeTouchesSelected(edge.fromNodeId, edge.toNodeId)),
        ...previous.canonical.includeEdges.filter(previousIncludeEdge),
      ], graphIncludeEdgeIdentity),
      artifacts: uniqueBy([...selectedCurrentArtifacts.map((artifact) => {
        const old = previousArtifacts.find((candidate) => graphArtifactIdentity(candidate) === graphArtifactIdentity(artifact));
        return old ? { ...artifact, owners: sortedUniqueValues([...artifact.owners, ...old.owners]) } : artifact;
      }), ...previousArtifacts], graphArtifactIdentity),
      namespacing: uniqueBy([
        ...current.canonical.namespacing.filter((entry) => currentRootOrNode(entry.graphNodeId)),
        ...previous.canonical.namespacing.filter((entry) => !previousRootOrNode(entry.graphNodeId) || preservedNodeIds.has(entry.graphNodeId)),
      ], (entry) => `${entry.graphNodeId}\0${entry.type}\0${entry.name}`),
      overrides: uniqueBy([
        ...current.canonical.overrides.filter((entry) => currentRootOrNode(entry.graphNodeId) || currentRootOrNode(entry.overriddenGraphNodeId)),
        ...previous.canonical.overrides.filter((entry) => !selectedRootIds.has(entry.rootId)
          && ((!previousRootOrNode(entry.graphNodeId) && !previousRootOrNode(entry.overriddenGraphNodeId)) || preservedNodeIds.has(entry.graphNodeId))),
      ], (entry) => `${entry.rootId}\0${entry.selector}`),
      plainNameIncumbents: uniqueBy([
        ...current.canonical.plainNameIncumbents.filter((entry) => currentRootOrNode(entry.graphNodeId)),
        ...previous.canonical.plainNameIncumbents.filter((entry) => !previousRootOrNode(entry.graphNodeId) || preservedNodeIds.has(entry.graphNodeId)),
      ], (entry) => `${entry.adapter}\0${entry.targetFingerprint}\0${entry.type}\0${entry.name}`),
    },
  });
}

function dependencyUpdateRootIds(lock: Awaited<ReturnType<typeof readGraphLock>>, selectors: string[]): Set<string> {
  const nodes = new Map(lock.canonical.nodes.map((node) => [node.id, node]));
  return new Set(lock.canonical.roots
    .filter((root) => {
      const node = nodes.get(root.graphNodeId);
      return root.mode === "tracking" && node
        && selectors.some((selector) => dependencyUpdateSelectorMatchesRoot(root, node, selector));
    })
    .map((root) => root.rootId));
}

function dependencyUpdateNodeIds(lock: Awaited<ReturnType<typeof readGraphLock>>, selectors: string[]): Set<string> {
  const nodes = new Map(lock.canonical.nodes.map((node) => [node.id, node]));
  const selected = new Set<string>();
  for (const root of lock.canonical.roots) {
    const node = nodes.get(root.graphNodeId);
    if (root.mode === "tracking" && node && selectors.some((selector) => dependencyUpdateSelectorMatchesRoot(root, node, selector))) {
      selected.add(root.graphNodeId);
    }
  }
  for (const selector of selectors) {
    for (const edge of lock.canonical.edges) {
      const node = nodes.get(edge.to);
      if (!node || edge.mode !== "tracking") continue;
      if (selector === edge.alias || selector === edge.source || selector === edge.normalizedSource
        || selector === node.id || selector === node.name || selector === node.source || selector === node.normalizedSource) {
        selected.add(edge.to);
      }
    }
  }
  const queue = [...selected];
  while (queue.length > 0) {
    const parentId = queue.shift()!;
    for (const edge of lock.canonical.edges) {
      if (edge.from !== parentId || selected.has(edge.to)) continue;
      selected.add(edge.to);
      queue.push(edge.to);
    }
  }
  return selected;
}

function dependencyUpdatePackageNames(lock: Awaited<ReturnType<typeof readGraphLock>>, selectors: string[]): Set<string> {
  const nodes = new Map(lock.canonical.nodes.map((node) => [node.id, node]));
  const names = new Set<string>();
  for (const selector of selectors) {
    for (const root of lock.canonical.roots) {
      const node = nodes.get(root.graphNodeId);
      if (root.mode !== "tracking" || !node) continue;
      if (dependencyUpdateSelectorMatchesRoot(root, node, selector)) {
        names.add(node.name);
      }
    }
    for (const edge of lock.canonical.edges) {
      const node = nodes.get(edge.to);
      if (!node || edge.mode !== "tracking") continue;
      if (selector === edge.alias || selector === edge.source || selector === edge.normalizedSource
        || selector === node.id || selector === node.name || selector === node.source || selector === node.normalizedSource) {
        names.add(node.name);
      }
    }
  }
  return names;
}

function operationBelongsToDependencyUpdate(
  operation: InstallOperation,
  allowedNodeIds: Set<string>,
  allowedNames: Set<string>,
): boolean {
  if (operation.graphNodeId && allowedNodeIds.has(operation.graphNodeId)) return true;
  if (operation.owners?.some((owner) => allowedNodeIds.has(owner))) return true;
  return operation.composedFrom?.some((entry) =>
    [...allowedNames].some((name) => entry.selector.startsWith(`${name}@`) || entry.selector.startsWith(`${name}:`))) === true;
}

type FocusedArtifact = NonNullable<GraphCliOptions["focusedArtifact"]>;

function parseFocusedArtifact(value: string): { type: string; name: string } {
  const selector = normalizeArtifactSelectors([value])?.[0];
  const separator = selector?.indexOf("/") ?? -1;
  if (!selector || separator <= 0 || separator === selector.length - 1) {
    throw new Error("--artifact requires TYPE/NAME.");
  }
  return { type: selector.slice(0, separator), name: selector.slice(separator + 1) };
}

function scopeInstallPlanToArtifact(
  result: GraphSourcePlanResult,
  rootId: string,
  focused: FocusedArtifact,
  manifest: InstallManifest | undefined,
): GraphSourcePlanResult {
  const scoped = scopePlanOperationsToArtifact(result, rootId, focused, manifest);
  const graphLock = focusedGraphLockForInstall(scoped.bundle.graphLock, rootId, focused);
  const graphLockDigest = createHash("sha256").update(canonicalGraphLockJson(graphLock)).digest("hex");
  return {
    ...scoped,
    bundle: { ...scoped.bundle, graphLock },
    graphLockDigest,
    plan: { ...scoped.plan, graphLockDigest },
  };
}

function scopeUpdatePlanToArtifact(
  result: GraphSourcePlanResult,
  rootId: string,
  focused: FocusedArtifact,
  previousLock: GraphLock,
  manifest: InstallManifest | undefined,
  retireAlias?: string,
): GraphSourcePlanResult {
  const retiredOwner = retireAlias && `workspace:${retireAlias}`;
  if (retiredOwner) {
    const matches = result.plan.operations.filter(op =>
      op.artifactType === focused.type && op.artifactName === focused.name
      && op.owners?.includes(`workspace:${rootId}`));
    const op = matches.length === 1 ? matches[0] : undefined;
    const entry = manifest?.entries.find(candidate => candidate.path === op?.relativeDestPath);
    if (!op || !entry || op.action !== "skip" || op.mode || op.mergeStrategy
      || !op.currentHash || op.currentHash !== op.desiredHash
      || !("workspaceOwner" in entry) || op.workspaceOwner !== entry.workspaceOwner
      || !("owners" in entry) || !Array.isArray(entry.owners) || !entry.owners.includes(retiredOwner)) {
      throw new Error("Alias retirement requires one unchanged skill with the obsolete claim and its configured replacement.");
    }
  }
  const scoped = scopePlanOperationsToArtifact(result, rootId, focused, manifest, previousLock, retiredOwner);
  const retirementBase = retireAlias && retiredOwner
    ? retireFocusedAliasFromLock(previousLock, focused, retireAlias, retiredOwner)
    : previousLock;
  const graphLock = mergeFocusedArtifactGraphLock(scoped.bundle.graphLock, retirementBase, rootId, focused);
  const graphLockDigest = createHash("sha256").update(canonicalGraphLockJson(graphLock)).digest("hex");
  return {
    ...scoped,
    bundle: { ...scoped.bundle, graphLock },
    graphLockDigest,
    graphDiff: diffGraphLocks(previousLock, graphLock),
    plan: { ...scoped.plan, graphLockDigest },
  };
}

function scopePlanOperationsToArtifact(
  result: GraphSourcePlanResult,
  rootId: string,
  focused: FocusedArtifact,
  manifest: InstallManifest | undefined,
  previousLock?: GraphLock,
  retiredOwner?: string,
): GraphSourcePlanResult {
  const currentArtifacts = focusedArtifactsForRoot(result.bundle.graphLock, rootId, focused);
  const previousArtifacts = previousLock ? focusedArtifactsForRoot(previousLock, rootId, focused) : [];
  const focusedOwnerKeys = focusedArtifactOwnerKeys(result.bundle.graphLock, previousLock, rootId, focused);
  const manifestByPath = new Map((manifest?.entries ?? []).map((entry) => [entry.path, entry]));
  const plannedPaths = new Set<string>();
  const preservedPaths = new Set<string>();
  const operations: InstallOperation[] = [];
  const retainedOwners = new Map<string, string[]>();

  for (const operation of result.plan.operations) {
    plannedPaths.add(operation.relativeDestPath);
    if (operationMatchesFocusedArtifact(operation, focused, focusedOwnerKeys)) {
      const entry = manifestByPath.get(operation.relativeDestPath);
      if (operation.action !== "remove" && entry && "owners" in entry && Array.isArray(entry.owners)
        && entry.owners.every(owner => typeof owner === "string") && "workspaceOwner" in entry && entry.workspaceOwner === operation.workspaceOwner) {
        // Preserve other package claims except the explicitly retired alias.
        const owners = sortedUniqueValues([...(operation.owners ?? []), ...entry.owners]
          .filter(owner => owner !== retiredOwner));
        operations.push({ ...operation, owners, reason: retiredOwner ? `retire obsolete package owner ${retiredOwner}` : operation.reason });
        if (operation.graphNodeId) retainedOwners.set(operation.graphNodeId,
          sortedUniqueValues([...(retainedOwners.get(operation.graphNodeId) ?? []), ...owners]));
      } else {
        operations.push(operation);
      }
      continue;
    }
    const entry = manifestByPath.get(operation.relativeDestPath);
    if (!entry || preservedPaths.has(entry.path)) continue;
    preservedPaths.add(entry.path);
    operations.push(keepManifestEntryOperation(
      entry,
      result.plan.targetRoot,
      `focused ${focused.type}/${focused.name} update`,
    ));
  }

  for (const entry of manifest?.entries ?? []) {
    if (plannedPaths.has(entry.path) || preservedPaths.has(entry.path)
      || manifestEntryMatchesFocusedArtifact(entry, focused, focusedOwnerKeys)) continue;
    preservedPaths.add(entry.path);
    operations.push(keepManifestEntryOperation(
      entry,
      result.plan.targetRoot,
      `focused ${focused.type}/${focused.name} update`,
    ));
  }

  return {
    ...result,
    bundle: { ...result.bundle, graphLock: canonicalizeGraphLock({
      ...result.bundle.graphLock,
      canonical: { ...result.bundle.graphLock.canonical, artifacts: result.bundle.graphLock.canonical.artifacts.map(artifact =>
        graphArtifactMatchesFocus(artifact, focused) && retainedOwners.has(artifact.graphNodeId)
          ? { ...artifact, owners: retainedOwners.get(artifact.graphNodeId)! }
          : artifact) },
    }) },
    plan: {
      ...result.plan,
      operations,
      hasBlockingChanges: operations.some((operation) => operation.action === "drift" || operation.action === "conflict"),
    },
  };
}

function retireFocusedAliasFromLock(
  lock: GraphLock, focused: FocusedArtifact, alias: string, owner: string,
): GraphLock {
  const artifacts = lock.canonical.artifacts.flatMap(artifact => {
    if (!graphArtifactMatchesFocus(artifact, focused) || !artifact.owners.includes(owner)) return [artifact];
    const owners = artifact.owners.filter(candidate => candidate !== owner);
    return owners.length > 0 ? [{ ...artifact, owners }] : [];
  });
  const otherNodes = new Set(lock.canonical.roots
    .filter(root => root.rootId !== alias)
    .flatMap(root => [...graphRootClosure(lock, root.rootId)]));
  const aliasNodes = graphRootClosure(lock, alias);
  const retained = artifacts.some(artifact => artifact.owners.includes(owner)
    || (aliasNodes.has(artifact.graphNodeId) && !otherNodes.has(artifact.graphNodeId)));
  const roots = retained ? lock.canonical.roots : lock.canonical.roots.filter(root => root.rootId !== alias);
  return { ...lock, canonical: { ...lock.canonical, artifacts, roots } };
}

function focusedArtifactOwnerKeys(
  currentLock: GraphLock,
  previousLock: GraphLock | undefined,
  rootId: string,
  focused: FocusedArtifact,
): Set<string> {
  const currentArtifacts = focusedArtifactsForRoot(currentLock, rootId, focused);
  const previousArtifacts = previousLock ? focusedArtifactsForRoot(previousLock, rootId, focused) : [];
  return new Set([
    `workspace:${rootId}`,
    ...currentArtifacts.map((artifact) => artifact.graphNodeId),
    ...previousArtifacts.map((artifact) => artifact.graphNodeId),
  ]);
}

function operationMatchesFocusedArtifact(
  operation: InstallOperation,
  focused: FocusedArtifact,
  ownerKeys: Set<string>,
): boolean {
  if (!matchesCanonicalFocusedArtifact(operation.artifactType, operation.artifactName, focused)) {
    return false;
  }
  if (operation.graphNodeId && ownerKeys.has(operation.graphNodeId)) return true;
  return operation.owners?.some((owner) => ownerKeys.has(owner)) === true;
}

function manifestEntryMatchesFocusedArtifact(
  entry: NonNullable<InstallManifest>["entries"][number],
  focused: FocusedArtifact,
  ownerKeys: Set<string>,
): boolean {
  if (!matchesCanonicalFocusedArtifact(entry.artifactType, entry.artifactName, focused)) {
    return false;
  }
  if ("graphNodeId" in entry && entry.graphNodeId && ownerKeys.has(entry.graphNodeId)) return true;
  const owners = "owners" in entry ? entry.owners : [entry.packageName ?? "legacy"];
  return owners.some((owner) => ownerKeys.has(owner));
}

function graphArtifactMatchesFocus(
  artifact: GraphLock["canonical"]["artifacts"][number],
  focused: FocusedArtifact,
): boolean {
  return matchesCanonicalFocusedArtifact(artifact.type, artifact.name, focused);
}

function matchesCanonicalFocusedArtifact(
  artifactType: string | undefined,
  artifactName: string | undefined,
  focused: FocusedArtifact,
): boolean {
  return artifactType === focused.type && artifactName === focused.name;
}

function focusedArtifactsForRoot(
  lock: GraphLock,
  rootId: string,
  focused: FocusedArtifact,
): GraphLock["canonical"]["artifacts"] {
  const rootNodeIds = graphRootClosure(lock, rootId);
  return lock.canonical.artifacts.filter(
    (artifact) => rootNodeIds.has(artifact.graphNodeId) && graphArtifactMatchesFocus(artifact, focused),
  );
}

function focusedGraphLockForInstall(current: GraphLock, rootId: string, focused: FocusedArtifact): GraphLock {
  const artifacts = focusedArtifactsForRoot(current, rootId, focused);
  if (artifacts.length === 0) {
    throw new Error(`Resolved graph does not contain focused artifact ${focused.type}/${focused.name} for ${rootId}.`);
  }
  const nodeIds = focusedGraphNodeIds(current, rootId, artifacts);
  return canonicalizeGraphLock({
    ...current,
    canonical: {
      ...current.canonical,
      nodes: current.canonical.nodes.filter((node) => nodeIds.has(node.id)),
      edges: current.canonical.edges.filter((edge) => nodeIds.has(edge.from) && nodeIds.has(edge.to)),
      includeEdges: usedIncludeEdges(current, artifacts).filter(
        (edge) => nodeIds.has(edge.fromNodeId) && nodeIds.has(edge.toNodeId),
      ),
      artifacts,
      namespacing: current.canonical.namespacing.filter((entry) => decisionMatchesFocusedArtifacts(entry, artifacts)),
      overrides: current.canonical.overrides.filter((entry) => decisionMatchesFocusedArtifacts(entry, artifacts)),
      plainNameIncumbents: current.canonical.plainNameIncumbents.filter((entry) => decisionMatchesFocusedArtifacts(entry, artifacts)),
    },
  });
}

function mergeFocusedArtifactGraphLock(
  current: GraphLock,
  previous: GraphLock,
  rootId: string,
  focused: FocusedArtifact,
): GraphLock {
  const currentFocused = focusedArtifactsForRoot(current, rootId, focused);
  if (currentFocused.length === 0) {
    throw new Error(`Resolved graph does not contain focused artifact ${focused.type}/${focused.name} for ${rootId}.`);
  }
  const previousFocused = focusedArtifactsForRoot(previous, rootId, focused);
  const previousFocusedKeys = new Set(previousFocused.map(graphArtifactIdentity));
  const previousPreserved = previous.canonical.artifacts.filter(
    (artifact) => !previousFocusedKeys.has(graphArtifactIdentity(artifact)),
  );
  const currentNodeIds = focusedGraphNodeIds(current, rootId, currentFocused);
  const previousNodeIds = preservedGraphNodeIds(previous, rootId, previousPreserved);
  const currentRoot = current.canonical.roots.find((root) => root.rootId === rootId);
  if (!currentRoot) throw new Error(`Resolved graph root not found for focused update: ${rootId}`);
  const roots = previous.canonical.roots.map((root) => root.rootId === rootId ? currentRoot : root);
  if (!roots.some((root) => root.rootId === rootId)) roots.push(currentRoot);
  const currentIncludes = usedIncludeEdges(current, currentFocused);
  const previousFocusedIncludes = new Set(usedIncludeEdges(previous, previousFocused).map(graphIncludeEdgeIdentity));
  const previousPreservedIncludes = new Set(usedIncludeEdges(previous, previousPreserved).map(graphIncludeEdgeIdentity));
  const previousIncludes = previous.canonical.includeEdges.filter(
    (edge) => previousNodeIds.has(edge.fromNodeId)
      && previousNodeIds.has(edge.toNodeId)
      && (!previousFocusedIncludes.has(graphIncludeEdgeIdentity(edge))
        || previousPreservedIncludes.has(graphIncludeEdgeIdentity(edge))),
  );
  const edges = uniqueBy([
    ...current.canonical.edges.filter((edge) => currentNodeIds.has(edge.from) && currentNodeIds.has(edge.to)),
    ...previous.canonical.edges.filter((edge) => previousNodeIds.has(edge.from) && previousNodeIds.has(edge.to)),
  ], (edge) => `${edge.from}\0${edge.alias}\0${edge.to}`);
  const nodes = mergeFocusedGraphNodes(current, previous, currentNodeIds, previousNodeIds, roots, edges);

  return canonicalizeGraphLock({
    ...current,
    canonical: {
      ...current.canonical,
      roots,
      nodes,
      edges,
      includeEdges: uniqueBy(
        [...currentIncludes, ...previousIncludes],
        graphIncludeEdgeIdentity,
      ),
      artifacts: [...currentFocused, ...previousPreserved],
      namespacing: [
        ...current.canonical.namespacing.filter((entry) => decisionMatchesFocusedArtifacts(entry, currentFocused)),
        ...previous.canonical.namespacing.filter((entry) => !decisionMatchesFocusedArtifacts(entry, previousFocused)),
      ],
      overrides: [
        ...current.canonical.overrides.filter((entry) => decisionMatchesFocusedArtifacts(entry, currentFocused)),
        ...previous.canonical.overrides.filter((entry) => !decisionMatchesFocusedArtifacts(entry, previousFocused)),
      ],
      plainNameIncumbents: [
        ...current.canonical.plainNameIncumbents.filter((entry) => decisionMatchesFocusedArtifacts(entry, currentFocused)),
        ...previous.canonical.plainNameIncumbents.filter((entry) => !decisionMatchesFocusedArtifacts(entry, previousFocused)),
      ],
    },
  });
}

function mergeFocusedGraphNodes(
  current: GraphLock,
  previous: GraphLock,
  currentNodeIds: Set<string>,
  previousNodeIds: Set<string>,
  roots: GraphLock["canonical"]["roots"],
  edges: GraphLock["canonical"]["edges"],
): GraphLock["canonical"]["nodes"] {
  const workspaceOwners = new Set(roots.map((root) => `workspace:${root.rootId}`));
  const previousById = new Map(previous.canonical.nodes.map((node) => [node.id, node]));
  const incoming = new Map<string, Set<string>>();
  for (const edge of edges) {
    const parents = incoming.get(edge.to) ?? new Set<string>();
    parents.add(edge.from);
    incoming.set(edge.to, parents);
  }
  return uniqueBy([
    ...current.canonical.nodes.filter((node) => currentNodeIds.has(node.id)),
    ...previous.canonical.nodes.filter((node) => previousNodeIds.has(node.id)),
  ], (node) => node.id).map((node) => {
    const old = previousNodeIds.has(node.id) ? previousById.get(node.id) : undefined;
    const parents = incoming.get(node.id) ?? new Set<string>();
    const declaredOwners = [...node.requiredBy, ...(old?.requiredBy ?? [])].filter((owner) =>
      workspaceOwners.has(owner));
    // Keep pre-existing foreign references this operation cannot resolve, without
    // creating new dangling references to nodes pruned by the focused update.
    const historicalOwners = old?.requiredBy.filter((owner) =>
      !owner.startsWith("workspace:") && !previousById.has(owner)) ?? [];
    return {
      ...node,
      requiredBy: sortedUniqueValues([...declaredOwners, ...parents, ...historicalOwners]),
      selected: sortedUniqueValues([...node.selected, ...(old?.selected ?? [])]),
    };
  });
}

function focusedGraphNodeIds(
  lock: GraphLock,
  rootId: string,
  artifacts: GraphLock["canonical"]["artifacts"],
): Set<string> {
  const root = lock.canonical.roots.find((candidate) => candidate.rootId === rootId);
  if (!root) throw new Error(`Resolved graph root not found for focused update: ${rootId}`);
  const targets = artifactReferencedNodeIds(lock, artifacts);
  targets.add(root.graphNodeId);
  return graphAncestorPaths(lock, root.graphNodeId, targets);
}

function preservedGraphNodeIds(
  lock: GraphLock,
  replacedRootId: string,
  artifacts: GraphLock["canonical"]["artifacts"],
): Set<string> {
  const selected = artifactReferencedNodeIds(lock, artifacts);
  const replacedRoot = lock.canonical.roots.find((root) => root.rootId === replacedRootId);
  if (replacedRoot) {
    const replacedRootClosure = graphRootClosure(lock, replacedRootId);
    const dependencyQueue = artifacts
      .map((artifact) => artifact.graphNodeId)
      .filter((nodeId) => nodeId !== replacedRoot.graphNodeId);
    while (dependencyQueue.length > 0) {
      const nodeId = dependencyQueue.shift()!;
      if (!selected.has(nodeId)) selected.add(nodeId);
      for (const edge of lock.canonical.edges) {
        if (edge.from !== nodeId || selected.has(edge.to)) continue;
        selected.add(edge.to);
        dependencyQueue.push(edge.to);
      }
    }
    for (const artifact of artifacts) {
      if (!replacedRootClosure.has(artifact.graphNodeId)) continue;
      for (const nodeId of graphAncestorPaths(lock, replacedRoot.graphNodeId, new Set([artifact.graphNodeId]))) {
        selected.add(nodeId);
      }
    }
  }
  const unrelatedOwners = new Set<string>();
  for (const root of lock.canonical.roots) {
    if (root.rootId === replacedRootId) continue;
    unrelatedOwners.add(`workspace:${root.rootId}`);
    for (const nodeId of graphRootClosure(lock, root.rootId)) selected.add(nodeId);
  }
  // Focused updates can leave sibling artifacts bound to a previous revision of
  // another root. Preserve the workspace-owned nodes and their dependencies.
  const historicalRoots = lock.canonical.nodes
    .filter((node) => !selected.has(node.id) && node.requiredBy.some((owner) => unrelatedOwners.has(owner)))
    .map((node) => node.id);
  for (const nodeId of graphNodeClosure(lock, historicalRoots)) selected.add(nodeId);
  return selected;
}

function artifactReferencedNodeIds(
  lock: GraphLock,
  artifacts: GraphLock["canonical"]["artifacts"],
): Set<string> {
  const selected = new Set(artifacts.map((artifact) => artifact.graphNodeId));
  const includes = usedIncludeEdges(lock, artifacts);
  for (const edge of includes) {
    selected.add(edge.fromNodeId);
    selected.add(edge.toNodeId);
  }
  return selected;
}

function usedIncludeEdges(
  lock: GraphLock,
  artifacts: GraphLock["canonical"]["artifacts"],
): GraphLock["canonical"]["includeEdges"] {
  const selectors = new Set(artifacts.flatMap((artifact) => artifact.composedFrom?.map((entry) => entry.selector) ?? []));
  return lock.canonical.includeEdges.filter((edge) => selectors.has(`${edge.toNodeId}:${edge.selector}`));
}

function graphIncludeEdgeIdentity(edge: GraphLock["canonical"]["includeEdges"][number]): string {
  return `${edge.fromNodeId}\0${edge.alias}\0${edge.toNodeId}\0${edge.selector}\0${edge.sourceHash}`;
}

function graphAncestorPaths(lock: GraphLock, rootNodeId: string, targets: Set<string>): Set<string> {
  const selected = new Set<string>(targets);
  selected.add(rootNodeId);
  const queue = [...targets];
  while (queue.length > 0) {
    const nodeId = queue.shift()!;
    if (nodeId === rootNodeId) continue;
    for (const edge of lock.canonical.edges) {
      if (edge.to !== nodeId || selected.has(edge.from)) continue;
      selected.add(edge.from);
      queue.push(edge.from);
    }
  }
  return selected;
}

function graphArtifactIdentity(artifact: GraphLock["canonical"]["artifacts"][number]): string {
  return `${artifact.graphNodeId}\0${artifact.type}\0${artifact.name}\0${artifact.installName}`;
}

function decisionMatchesFocusedArtifacts(
  entry: { graphNodeId: string; type: string; name: string; installName?: string; selector?: string },
  artifacts: GraphLock["canonical"]["artifacts"],
): boolean {
  return artifacts.some((artifact) => entry.graphNodeId === artifact.graphNodeId
    && entry.type === artifact.type
    && (entry.name === artifact.name
      || entry.installName === artifact.installName
      || entry.selector === artifact.logicalSelector));
}

function uniqueBy<T>(values: T[], key: (value: T) => string): T[] {
  const seen = new Set<string>();
  return values.filter((value) => {
    const id = key(value);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

function scopeInstallPlanToRoot(
  result: GraphSourcePlanResult,
  rootId: string,
  manifest: InstallManifest | undefined,
  previousLock?: GraphLock,
): GraphSourcePlanResult {
  const scopedOwners = scopedGraphOwnerKeys(result, rootId);
  const exclusiveOwners = new Set(scopedOwners);
  if (previousLock) {
    for (const id of graphRootClosure(previousLock, rootId)) exclusiveOwners.add(id);
    for (const root of previousLock.canonical.roots) {
      if (root.rootId === rootId) continue;
      for (const id of graphRootClosure(previousLock, root.rootId)) exclusiveOwners.delete(id);
    }
  }
  const manifestByPath = new Map((manifest?.entries ?? []).map((entry) => [entry.path, entry]));
  const preservedPaths = new Set<string>();
  const plannedPaths = new Set<string>();
  const operations: InstallOperation[] = [];

  for (const operation of result.plan.operations) {
    plannedPaths.add(operation.relativeDestPath);
    const stale = operation.action === "remove" || (operation.action === "drift" && !operation.desiredHash);
    const exclusivelyOwned = operation.owners?.length
      && operation.owners.every((owner) => exclusiveOwners.has(owner));
    if (stale ? exclusivelyOwned : operationBelongsToScopedRoot(operation, scopedOwners)) {
      const entry = manifestByPath.get(operation.relativeDestPath);
      const foreignOwners = entry && "owners" in entry && Array.isArray(entry.owners)
        ? entry.owners.filter((owner): owner is string => typeof owner === "string" && !exclusiveOwners.has(owner)) : [];
      operations.push(stale || !operation.owners ? operation : {
        ...operation, owners: sortedUniqueValues([...operation.owners, ...foreignOwners]),
      });
      continue;
    }

    const entry = manifestByPath.get(operation.relativeDestPath);
    const transformed = transformOutOfScopeOperation(operation, entry, result.plan.targetRoot, `scoped install ${rootId}`);
    for (const scopedOperation of transformed) {
      if (preservedPaths.has(scopedOperation.relativeDestPath)) continue;
      preservedPaths.add(scopedOperation.relativeDestPath);
      operations.push(scopedOperation);
    }
  }

  for (const entry of manifest?.entries ?? []) {
    if (plannedPaths.has(entry.path) || preservedPaths.has(entry.path) || entryBelongsToScopedRoot(entry, scopedOwners)) continue;
    preservedPaths.add(entry.path);
    operations.push(keepManifestEntryOperation(entry, result.plan.targetRoot, `scoped install ${rootId}`));
  }

  return {
    ...result,
    plan: {
      ...result.plan,
      operations,
      hasBlockingChanges: operations.some((operation) => operation.action === "drift" || operation.action === "conflict"),
    },
  };
}

function scopeUpdatePlanToRoot(
  result: GraphSourcePlanResult,
  rootId: string,
  previousLock: GraphLock,
  manifest: InstallManifest | undefined,
): GraphSourcePlanResult {
  const scoped = scopeInstallPlanToRoot(result, rootId, manifest, previousLock);
  const selectedCurrentNodeIds = graphRootClosure(scoped.bundle.graphLock, rootId);
  const selectedPreviousNodeIds = graphRootClosure(previousLock, rootId);
  const graphLock = preserveUnrelatedGraphPackages(
    scoped.bundle.graphLock,
    previousLock,
    selectedCurrentNodeIds,
    selectedPreviousNodeIds,
    new Set([rootId]),
  );
  const graphLockDigest = createHash("sha256").update(canonicalGraphLockJson(graphLock)).digest("hex");
  return {
    ...scoped,
    bundle: { ...scoped.bundle, graphLock },
    graphLockDigest,
    graphDiff: diffGraphLocks(previousLock, graphLock),
    plan: {
      ...scoped.plan,
      graphLockDigest,
    },
  };
}

function graphRootClosure(lock: GraphLock, rootId: string): Set<string> {
  const root = lock.canonical.roots.find((candidate) => candidate.rootId === rootId);
  return graphNodeClosure(lock, root ? [root.graphNodeId] : []);
}

function graphNodeClosure(lock: GraphLock, roots: string[]): Set<string> {
  const selected = new Set<string>();
  const queue = [...roots];
  while (queue.length > 0) {
    const nodeId = queue.shift()!;
    if (selected.has(nodeId)) continue;
    selected.add(nodeId);
    for (const edge of lock.canonical.edges) {
      if (edge.from === nodeId) queue.push(edge.to);
    }
  }
  return selected;
}

function transformOutOfScopeOperation(
  operation: InstallOperation,
  entry: NonNullable<InstallManifest>["entries"][number] | undefined,
  targetRoot: string,
  scopeDescription: string,
): InstallOperation[] {
  if (operation.action === "skip") return [operation];
  if (operation.action === "update" || operation.action === "drift") {
    return entry ? [keepManifestEntryOperation(entry, targetRoot, scopeDescription, operation, { freshMetadata: true })] : [];
  }
  if (operation.action === "remove") {
    return entry ? [keepManifestEntryOperation(entry, targetRoot, scopeDescription)] : [];
  }
  if (operation.action === "plugin" || operation.action === "program") {
    return entry ? [keepManifestEntryOperation(entry, targetRoot, scopeDescription)] : [];
  }
  // Out-of-scope create/conflict operations have no managed entry to preserve.
  return [];
}

function scopedGraphOwnerKeys(result: GraphSourcePlanResult, rootId: string): Set<string> {
  const root = result.graph.roots.find((candidate) => candidate.rootId === rootId);
  if (!root) throw new Error(`Resolved graph root not found for scoped install: ${rootId}`);
  const keys = new Set<string>([`workspace:${rootId}`]);
  const queue = [root.graphNodeId];
  while (queue.length > 0) {
    const nodeId = queue.shift()!;
    if (keys.has(nodeId)) continue;
    keys.add(nodeId);
    for (const edge of result.graph.edges) {
      if (edge.from === nodeId) queue.push(edge.to);
    }
  }
  return keys;
}

function operationBelongsToScopedRoot(operation: InstallOperation, scopedOwners: Set<string>): boolean {
  if (operation.graphNodeId && scopedOwners.has(operation.graphNodeId)) return true;
  return operation.owners?.some((owner) => scopedOwners.has(owner)) === true;
}

function entryBelongsToScopedRoot(entry: NonNullable<InstallManifest>["entries"][number], scopedOwners: Set<string>): boolean {
  if ("graphNodeId" in entry && entry.graphNodeId && scopedOwners.has(entry.graphNodeId)) return true;
  const owners = "owners" in entry ? entry.owners : [entry.packageName ?? "legacy"];
  return owners.some((owner) => scopedOwners.has(owner));
}

function keepManifestEntryOperation(
  entry: NonNullable<InstallManifest>["entries"][number],
  targetRoot: string,
  scopeDescription: string,
  operation?: InstallOperation,
  options: { freshMetadata?: boolean } = {},
): InstallOperation {
  const owners = "owners" in entry ? entry.owners : [entry.packageName ?? "legacy"];
  const fresh = options.freshMetadata ? operation : undefined;
  return {
    action: "keep",
    artifactType: entry.artifactType,
    artifactName: entry.artifactName,
    kind: entry.kind,
    destPath: operation?.destPath ?? join(targetRoot, entry.path),
    relativeDestPath: entry.path,
    desiredHash: entry.sourceHash,
    currentHash: operation?.currentHash ?? entry.hash,
    manifestHash: entry.hash,
    reason: `preserved outside ${scopeDescription}`,
    channel: entry.channel,
    packageName: entry.packageName,
    semanticCommand: entry.semanticCommand,
    semanticPlugin: entry.semanticPlugin,
    execute: entry.executed,
    mergeStrategy: entry.mergeStrategy,
    mergeRemoval: "mergeRemoval" in entry ? entry.mergeRemoval : undefined,
    mergeCreatedDestination: "mergeCreatedDestination" in entry ? entry.mergeCreatedDestination : undefined,
    composedFrom: entry.composedFrom,
    installName: fresh?.installName ?? ("installName" in entry ? entry.installName : entry.artifactName),
    logicalSelector: fresh?.logicalSelector ?? ("logicalSelector" in entry ? entry.logicalSelector : `${entry.artifactType}/${entry.artifactName}`),
    graphNodeId: fresh?.graphNodeId ?? ("graphNodeId" in entry ? entry.graphNodeId : undefined),
    dependencyRole: fresh?.dependencyRole ?? ("dependencyRole" in entry ? entry.dependencyRole : "root"),
    owners: fresh?.owners ?? owners,
    workspaceOwner: fresh?.workspaceOwner ?? ("workspaceOwner" in entry ? entry.workspaceOwner : "legacy:unowned"),
    graphLockDigest: fresh ? undefined : "graphLockDigest" in entry ? entry.graphLockDigest : undefined,
  };
}

async function uninstallConfiguredPackage(target: RuntimeTarget, packageName: string, options: GraphCliOptions & { force?: boolean }): Promise<void> {
  const config = await readMergedWorkspaceConfig(target.workspaceRoot);
  const removed = config.packages.filter((pkg) => pkg.name === packageName || pkg.source === packageName);
  if (removed.length === 0) {
    throw new Error(`Configured package not found: ${packageName}`);
  }
  const remaining = packagesForCliTarget(config.packages.filter((pkg) => !removed.includes(pkg)), target, options);
  const groups = new Map<string, PackageGraphGroup>();
  for (const pkg of remaining) {
    const group = graphGroupForPackage(groups, target, pkg, options);
    group.packages.push(pkg);
  }

  for (const pkg of removed) {
    const removedTarget = targetForPackage(target, pkg, options);
    const removedAdapterOptions = {
      adapterConfig: options.adapterConfig ?? removedTarget.adapterConfig ?? pkg.adapterConfig,
      adapterModule: options.adapterModule ?? removedTarget.adapterModule ?? pkg.adapterModule,
      allowAdapterCode: options.allowAdapterCode,
    };
    const removedInstallationType = options.installationType ?? pkg.installationType ?? removedTarget.installationType ?? "local";
    const adapter = await resolveAdapterForTarget(removedTarget, removedAdapterOptions);
    const transport = transportForTarget(removedTarget);
    const removedState = await resolveCliTargetState(removedTarget, {
      ...options,
      ...removedAdapterOptions,
      installationType: removedInstallationType,
    });
    const manifest = removedState.manifest;
    if (!manifest) {
      console.log(`No install manifest for ${adapter.name} at ${removedTarget.targetRoot}`);
      continue;
    }

    const key = graphGroupKey(removedTarget, removedAdapterOptions);
    const remainingGroup = groups.get(key);
    let remainingDesired: ReturnType<typeof desiredArtifactsFromGraphBundle> = [];
    let remainingGraphPlan: Awaited<ReturnType<typeof createGraphSourcePlan>> | undefined;
    let renderedRoot: string | undefined;
    if (remainingGroup && remainingGroup.packages.length > 0) {
      const remainingAdapter = await resolveAdapterForTarget(remainingGroup.target, remainingGroup.adapterOptions);
      const result = await createGraphSourcePlan({
        roots: remainingGroup.packages.map((pkg) => ({
          rootId: pkg.name,
          source: pkg.source,
          mode: pkg.mode,
          version: pkg.version,
          ref: pkg.requestedRef,
          select: pkg.selection ? undefined : normalizeArtifactSelectors(pkg.select, pkg.skills),
          selection: pkg.selection,
          aliases: pkg.aliases,
          overrides: pkg.overrides,
          includeSuggestions: options.withSuggestions === true || pkg.withSuggestions === true,
          suggestionAliases: packageSuggestionAliases(pkg, options),
        })),
        targetRoot: remainingGroup.target.targetRoot,
        workspaceRoot: remainingGroup.target.workspaceRoot,
        fleetId: remainingGroup.target.fleetId,
        adapter: remainingAdapter,
        transport,
        targetKey: targetKeyForTarget(remainingGroup.target, remainingAdapter.name),
        targetFingerprintParts: targetFingerprintParts(remainingGroup.target, remainingAdapter, remainingGroup.adapterOptions, remainingGroup.installationType),
        installationType: remainingGroup.installationType,
        includeSuggestions: options.withSuggestions,
        suggestionAliases: suggestionAliasesFromOptions(options),
        lockedResolution: true,
        frozenLock: options.frozenLock,
        offline: options.offline,
        yes: options.yes,
        trustPatterns: options.trust ?? [],
        readOnly: options.dryRun === true,
        isTTY: process.stdin.isTTY === true,
      });
      remainingGraphPlan = result;
      remainingDesired = desiredArtifactsFromGraphBundle(result.bundle);
      renderedRoot = result.bundle.root;
    }
    try {
      const uninstallPlan = await createOwnershipUninstallPlan(manifest, remainingDesired, adapter, transport, {
        graphLockDigest: remainingGraphPlan?.graphLockDigest,
        workspaceOwner: removedState.workspaceOwner,
      });
      const transitionPlan = remainingGraphPlan?.plan;
      const plan: InstallPlan = {
        ...uninstallPlan,
        stateKey: transitionPlan?.stateKey ?? removedState.stableStateKey,
        stateMigration: transitionPlan?.stateMigration ?? removedState.migration,
        targetStateFilePreconditions: transitionPlan?.targetStateFilePreconditions
          ?? removedState.targetStateFilePreconditions,
      };
      console.log(`Uninstall ${pkg.name} (${adapter.name} at ${removedTarget.targetRoot}):`);
      console.log(formatPlan(plan));
      const graphLockFinalState = remainingGraphPlan
        ? { graphLock: { path: remainingGraphPlan.graphLockPath, lock: remainingGraphPlan.bundle.graphLock } }
        : {
            removeGraphLockPath: removedState.graphLockPath ?? removedState.stableGraphLockPath,
          };
      if (!options.dryRun) {
        declareMutationPath(workspaceConfigPath(target.workspaceRoot));
        const declarativeGraphPath = remainingGraphPlan
          ? remainingGraphPlan.graphLockPath
          : removedState.graphLockPath ?? removedState.stableGraphLockPath;
        declareMutationPath(declarativeGraphPath);
      }
      const result = await uninstall(plan, {
        dryRun: options.dryRun,
        force: options.force,
        keepFiles: options.keepFiles,
        transport,
        ...graphLockFinalState,
        workspaceConfig: {
          path: workspaceConfigPath(target.workspaceRoot),
          data: { ...config, packages: remaining },
        },
      });
      if (!options.dryRun) {
        console.log(formatUninstallResult(result));
      }
      if (plan.hasBlockingChanges) process.exitCode = 1;
    } finally {
      if (renderedRoot) await rm(renderedRoot, { recursive: true, force: true });
    }
  }
}

function graphGroupForPackage(
  groups: Map<string, PackageGraphGroup>,
  target: RuntimeTarget,
  pkg: WorkspacePackage,
  options: GraphCliOptions,
): PackageGraphGroup {
  const packageTarget = targetForPackage(target, pkg, options);
  const installationType = options.installationType ?? pkg.installationType ?? packageTarget.installationType ?? "local";
  const adapterOptions = {
    adapterConfig: options.adapterConfig ?? packageTarget.adapterConfig ?? pkg.adapterConfig,
    adapterModule: options.adapterModule ?? packageTarget.adapterModule ?? pkg.adapterModule,
    allowAdapterCode: options.allowAdapterCode,
  };
  const key = graphGroupKey(packageTarget, { ...adapterOptions, installationType });
  const existing = groups.get(key);
  if (existing) return existing;
  const created = {
    target: packageTarget,
    installationType,
    adapterOptions,
    packages: [],
    extraRoots: [],
    extraPackages: [],
  };
  groups.set(key, created);
  return created;
}

function targetForPackage(target: RuntimeTarget, pkg: WorkspacePackage, options: GraphCliOptions): RuntimeTarget {
  const installationType = options.installationType ?? pkg.installationType ?? target.installationType;
  return options.adapter || target.source !== "cwd"
    ? { ...target, installationType }
    : { ...target, adapter: pkg.adapter, installationType };
}

function packagesForCliTarget(packages: WorkspacePackage[], target: RuntimeTarget, options: GraphCliOptions): WorkspacePackage[] {
  return packagesForTarget(packages, target, (pkg) => targetForPackage(target, pkg, options));
}

function graphGroupKey(target: RuntimeTarget, options: { installationType?: string; adapterConfig?: string; adapterModule?: string; allowAdapterCode?: boolean }): string {
  return JSON.stringify({
    adapter: target.adapter,
    fleetId: target.fleetId,
    installationType: options.installationType ?? target.installationType ?? "local",
    targetRoot: target.targetRoot,
    transport: target.transport,
    agentName: target.agentName,
    adapterConfig: options.adapterConfig,
    adapterModule: options.adapterModule,
  });
}

function targetFingerprintParts(target: RuntimeTarget, adapter: AdapterConfig, options: { adapterConfig?: string; adapterModule?: string }, installationType?: string): unknown {
  return {
    adapter: adapter.name,
    fleetId: target.fleetId,
    installationType: installationType ?? target.installationType ?? "local",
    adapterConfig: options.adapterConfig,
    adapterModule: options.adapterModule,
    adapterCodeHash: adapter.programmatic?.hash,
    agentName: target.agentName,
    targetRoot: target.targetRoot,
    transport: target.transport,
    ssh: target.ssh,
    runAs: target.runAs,
    stateKey: target.stateKey,
  };
}

function installRootContextForTarget(target: RuntimeTarget): { kind: RuntimeTarget["transport"]; homeRoot?: string } {
  return { kind: target.transport, homeRoot: target.runAs?.home };
}

// skips prior target state on purpose, so it still works while that state is broken.
// staged sources are removed after the callback returns
async function withFreshReadOnlyGraphPlan<T>(
  target: RuntimeTarget,
  adapter: AdapterConfig,
  adapterOptions: { adapterConfig?: string; adapterModule?: string },
  installationType: string,
  packages: WorkspacePackage[],
  use: (graphPlan: GraphSourcePlanResult) => Promise<T>,
): Promise<T> {
  return withFreshSourceOptions(target, adapter, adapterOptions, installationType, packages,
    async (options) => use(await createGraphSourcePlan(options)));
}

async function withFreshSourceOptions<T>(
  target: RuntimeTarget,
  adapter: AdapterConfig,
  adapterOptions: { adapterConfig?: string; adapterModule?: string },
  installationType: string,
  packages: WorkspacePackage[],
  use: (options: GraphSourcePlanOptions) => Promise<T>,
): Promise<T> {
  const stage = await mkdtemp(join(tmpdir(), "agentwheel-recovery-"));
  const priorTmpdir = process.env.TMPDIR;
  try {
    process.env.TMPDIR = stage;
    return await use({
      roots: packages.map((pkg) => ({
        rootId: pkg.name, source: pkg.source, mode: pkg.mode, version: pkg.version,
        ref: pkg.requestedRef, select: pkg.selection ? undefined : normalizeArtifactSelectors(pkg.select, pkg.skills),
        selection: pkg.selection, aliases: pkg.aliases, overrides: pkg.overrides,
        includeSuggestions: pkg.withSuggestions, suggestionAliases: pkg.suggestions,
        useLock: false,
      })),
      targetRoot: target.targetRoot, workspaceRoot: target.workspaceRoot, fleetId: target.fleetId,
      adapter, transport: transportForTarget(target), targetKey: targetKeyForTarget(target, adapter.name),
      targetFingerprintParts: targetFingerprintParts(target, adapter, adapterOptions, installationType),
      installationType, stateKey: target.stateKey, readOnly: true, yes: true, freshGraphOnly: true,
      deferForeignStateCheck: true, cacheRoot: join(stage, "source-cache"),
      registryCachePath: join(stage, "registry.json"),
    });
  } finally {
    if (priorTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = priorTmpdir;
    await rm(stage, { recursive: true, force: true });
  }
}

async function readOwnershipInput(input: string): Promise<unknown> {
  const file = normalizeCliPath(input);
  await assertNoSymlinkPath(file);
  if (!(await lstat(file)).isFile()) throw new Error("Ownership input must be a regular file.");
  return JSON.parse(await readFile(file, "utf8"));
}

async function describeOpenClawKeyRecipient(source: RuntimeTarget, workspace: string, agent: string) {
  const cwd = await realpath(normalizeCliPath(workspace));
  const recipient = await resolveRuntimeTarget({ cwd, agent });
  if (await realpath(recipient.workspaceRoot) !== cwd || recipient.adapter !== "openclaw"
    || recipient.installationType !== "user" || !recipient.stateKey || recipient.transport !== source.transport
    || !["local", "local-run-as"].includes(recipient.transport)
    || resolve(recipient.targetRoot) !== resolve(source.targetRoot)) {
    throw new Error("Recipient must be a named OpenClaw user target with an explicit state on the donor runtime.");
  }
  const endpoint = (target: RuntimeTarget) => ownershipRunAsEndpoint(transportForTarget(target), target.targetRoot)?.identity;
  if (!isDeepStrictEqual(endpoint(recipient), endpoint(source))) {
    throw new Error("Recipient and donor must use the same service account and runtime endpoint.");
  }
  const adapterOptions = adapterOptionsForTarget(recipient, {});
  const adapter = await resolveAdapterForTarget(recipient, {});
  const mapping = targetMappingForArtifact(adapter, "settings", "user");
  const state = installStateForTarget(recipient, adapter, adapterOptions, "user");
  if (adapter.programmatic || mapping?.dest !== ".openclaw/openclaw.json"
    || mapping.merge !== "openclaw-json-keys" || state.installRoot !== resolve(source.targetRoot)) {
    throw new Error("Recipient must have a declarative keyed mapping to the donor OpenClaw configuration.");
  }
  const ownership = await resolveWorkspaceOwnershipScope(recipient.workspaceRoot, { fleetId: recipient.fleetId });
  return { stateKey: state.stateKey, workspaceOwner: workspaceOwnerForRoot(ownership.root, ownership.fleetId) };
}

async function describeOpenClawRehome(target: RuntimeTarget, stateKey: string, artifactFile: string) {
  const agentName = target.agentName;
  if (!agentName) throw new Error("Rehome requires one named OpenClaw user target.");
  const userTarget = { ...target, installationType: "user" };
  const config = await readMergedWorkspaceConfig(target.workspaceRoot);
  const groups = new Map<string, PackageGraphGroup>();
  for (const pkg of packagesForCliTarget(config.packages, userTarget, {})) {
    const group = graphGroupForPackage(groups, userTarget, pkg, {});
    group.packages.push(pkg);
  }
  const userGroups = [...groups.values()].filter((group) => group.installationType === "user");
  const [group] = userGroups;
  if (userGroups.length !== 1 || !group) {
    throw new Error("Rehome requires an unambiguous configured source graph for the named user target.");
  }
  const adapter = await resolveAdapterForTarget(group.target, group.adapterOptions);
  if (adapter.programmatic) throw new Error("Rehome requires a declarative OpenClaw adapter.");
  const ownership = await resolveWorkspaceOwnershipScope(target.workspaceRoot, { fleetId: target.fleetId });
  const workspaceOwner = workspaceOwnerForRoot(ownership.root, ownership.fleetId);
  return withFreshSourceOptions(group.target, adapter, group.adapterOptions, "user", group.packages,
    (options) => inspectFreshGraphSources({ ...options, yes: false }, async (evidence) => {
      if (evidence.stateKey !== stateKey || evidence.installRoot !== target.targetRoot) {
        throw new Error("Rehome target must resolve to the exact existing state at the same runtime root.");
      }
      const configuredArtifacts: OpenClawRehomeSource[] = [];
      for (const artifact of evidence.desiredArtifacts) {
        const mapping = targetMappingForArtifact(adapter, artifact.type, "user");
        if (mapping?.dest !== ".openclaw/openclaw.json" || mapping.root !== "target") continue;
        if (mapping.merge !== "openclaw-json-keys" || artifact.kind !== "file"
          || (artifact.type !== "settings" && artifact.type !== "mcp") || !artifact.meta.graphNodeId || !artifact.meta.logicalSelector) {
          throw new Error("Rehome requires a keyed mapping for every selected artifact at the OpenClaw config path.");
        }
        configuredArtifacts.push({
          artifactType: artifact.type, artifactName: artifact.name, packageName: artifact.packageName,
          owners: artifact.meta.owners, graphNodeId: artifact.meta.graphNodeId, logicalSelector: artifact.meta.logicalSelector,
          sourceHash: artifact.hash,
        });
      }
      return { stateKey, agentName, workspaceOwner, artifactFile, graphDigest: evidence.graphLockDigest, configuredArtifacts };
    }));
}

function installStateForTarget(
  target: RuntimeTarget,
  adapter: AdapterConfig,
  options: { adapterConfig?: string; adapterModule?: string },
  installationType: string,
): { installationType: string; stateKey: string; installRoot: string; targetFingerprint: string } {
  const installRoot = installRootForAdapterInstallationType(adapter, target.targetRoot, installationType, installRootContextForTarget(target));
  const targetIdentity = resolveTargetStateIdentity({
    targetFingerprintParts: targetFingerprintParts(target, adapter, options, installationType),
    workspaceRoot: target.workspaceRoot,
    targetKey: targetKeyForTarget(target, adapter.name),
    resolvedInstallRoot: installRoot,
    transportKind: target.transport,
  });
  return {
    installationType,
    targetFingerprint: targetIdentity.targetFingerprint,
    stateKey: stateKeyFor(adapter.name, {
      installationType,
      stateKey: target.stateKey,
      targetFingerprint: targetIdentity.stateFingerprint,
      fleetId: target.fleetId,
    }),
    installRoot,
  };
}

function targetIdentityContext(
  target: RuntimeTarget,
  adapter: AdapterConfig,
  installationType: string,
): { resolvedInstallRoot: string; transportKind: RuntimeTarget["transport"] } {
  return {
    resolvedInstallRoot: installRootForAdapterInstallationType(
      adapter,
      target.targetRoot,
      installationType,
      installRootContextForTarget(target),
    ),
    transportKind: target.transport,
  };
}

interface ResolvedCliTargetState {
  targetFingerprint: string;
  adapter: AdapterConfig;
  installationType: string;
  installRoot: string;
  stateKey: string;
  stableStateKey: string;
  workspaceOwner: string;
  stableGraphLockPath: string;
  manifest?: InstallManifest;
  graphLock?: GraphLock;
  graphLockPath: string | null;
  migration?: InstallPlan["stateMigration"];
  targetStateFilePreconditions: NonNullable<InstallPlan["targetStateFilePreconditions"]>;
}

class CliTargetStateObservationError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "CliTargetStateObservationError";
  }
}

async function resolveCliTargetState(
  target: RuntimeTarget,
  options: { installationType?: string; adapterConfig?: string; adapterModule?: string; allowAdapterCode?: boolean; recoverLegacyState?: boolean; warn?: (message: string) => void },
): Promise<ResolvedCliTargetState> {
  const adapterOptions = adapterOptionsForTarget(target, options);
  const adapter = await resolveAdapterForTarget(target, adapterOptions);
  const transport = transportForTarget(target);
  const installationType = options.installationType ?? target.installationType ?? resolveInstallationTypeForAdapter(adapter, undefined);
  const stable = installStateForTarget(target, adapter, adapterOptions, installationType);
  const stableGraphLockPath = graphLockPathForTarget(
    target.workspaceRoot,
    targetKeyForTarget(target, adapter.name),
    adapter.name,
    targetFingerprintParts(target, adapter, adapterOptions, installationType),
    targetIdentityContext(target, adapter, installationType),
  );
  const ownership = await resolveWorkspaceOwnershipScope(target.workspaceRoot, { fleetId: target.fleetId });
  const workspaceOwner = workspaceOwnerForRoot(ownership.root, ownership.fleetId);
  let stableManifest: Awaited<ReturnType<typeof readInstallManifest>>;
  let stableLock: Awaited<ReturnType<typeof readGraphLock>> | undefined;
  let stableSourceLock: Awaited<ReturnType<typeof readSourceLock>>;
  let prior: Awaited<ReturnType<typeof resolvePriorTargetState>>;
  try {
    [stableManifest, stableLock, stableSourceLock] = await Promise.all([
      readInstallManifest(stable.installRoot, adapter.name, transport, stable),
      pathExists(stableGraphLockPath).then((exists) => exists ? readGraphLock(stableGraphLockPath) : undefined),
      readSourceLock(stable.installRoot, adapter.name, transport, stable),
    ]);
    prior = await resolvePriorTargetState({
      adapter: adapter.name,
      installationType,
      stateKey: stable.stateKey,
      explicitStateKey: target.stateKey,
      fleetId: target.fleetId,
      installRoot: stable.installRoot,
      workspaceOwner,
      graphLockPath: stableGraphLockPath,
      stableManifest,
      stableLock,
      transport,
      recoverLegacyState: options.recoverLegacyState,
      warn: options.warn,
    });
  } catch (error) { throw new CliTargetStateObservationError(error); }
  return {
    targetFingerprint: stable.targetFingerprint,
    adapter,
    installationType,
    installRoot: stable.installRoot,
    stateKey: prior.migration?.fromStateKey ?? stable.stateKey,
    stableStateKey: stable.stateKey,
    workspaceOwner,
    stableGraphLockPath,
    manifest: prior.manifest,
    graphLock: prior.graphLock,
    graphLockPath: prior.graphLock
      ? prior.migration?.fromGraphLockPath ?? stableGraphLockPath
      : null,
    migration: prior.migration,
    targetStateFilePreconditions: {
      graphLockPath: stableGraphLockPath,
      graphLockRevision: stableLock
        ? createHash("sha256").update(canonicalGraphLockJson(stableLock)).digest("hex")
        : null,
      sourceLockRevision: computeSourceLockRevision(stableSourceLock),
    },
  };
}

async function readTargetGraphLock(
  target: RuntimeTarget,
  options: { installationType?: string; adapterConfig?: string; adapterModule?: string; allowAdapterCode?: boolean },
) {
  const state = await resolveCliTargetState(target, options);
  if (!state.graphLock || !state.graphLockPath) {
    throw new Error(`No graph lock for ${state.adapter.name} at ${target.targetRoot}: ${state.stableGraphLockPath}`);
  }
  return { adapter: state.adapter, path: state.graphLockPath, lock: state.graphLock };
}

async function printStatus(
  target: RuntimeTarget,
  options: GraphCliOptions,
): Promise<void> {
  const report = await collectTargetStatus(target, options);
  printTargetStatus(report);
  if (report.instructionHealth?.budget.blocking) process.exitCode = 1;
}

async function collectTargetStatus(target: RuntimeTarget, options: GraphCliOptions): Promise<StatusTarget> {
  const config = await readMergedWorkspaceConfig(target.workspaceRoot);
  const state = await resolveCliTargetState(target, { ...options, warn: () => undefined });
  const { adapter, installationType, manifest, graphLock, graphLockPath } = state;
  const pending = await collectPendingInstallWork(target, options);
  const foreignObservations = pending.foreignStateObservations;
  const effectiveGraphLock = graphLock ?? pending.observedGraphLock;
  const observedManifestRevision = foreignObservations.length > 0
    ? createHash("sha256").update(JSON.stringify(foreignObservations.map((observation) => [
        observation.fileName,
        observation.manifestRevision,
      ]).sort())).digest("hex")
    : null;

  const packages: StatusPackage[] = [];
  for (const pkg of packagesForCliTarget(config.packages, target, options)) {
    const root = effectiveGraphLock?.canonical.roots.find((candidate) => candidate.rootId === pkg.name);
    const node = root ? effectiveGraphLock?.canonical.nodes.find((candidate) => candidate.id === root.graphNodeId) : undefined;
    const availability = await discoverPackageVersions(pkg, target.workspaceRoot, {
      forceRefresh: options.refresh,
      offline: options.offline,
    });
    const installed = node && (manifest?.entries.some((entry) => "graphNodeId" in entry && entry.graphNodeId === node.id)
      || foreignObservations.some((observation) => observation.graphNodeId === node.id))
      ? node.version
      : null;
    const locked = node?.version ?? null;
    const baseline = installed ?? locked;
    packages.push({
      name: pkg.name,
      source: pkg.source,
      mode: pkg.mode,
      policy: pkg.version ?? "*",
      installed,
      locked,
      latestAllowed: availability.latestAllowed,
      latestOverall: availability.latestOverall,
      availability: availability.stale ? "STALE" : availability.checkedAt ? "FRESH" : "UNKNOWN",
      checkedAt: availability.checkedAt,
      ...(availability.error ? { error: availability.error } : {}),
      updateAvailableAllowed: Boolean(
        baseline
        && availability.latestAllowed
        && compareSemverStrings(availability.latestAllowed, baseline) > 0,
      ),
      updateAvailableOverall: Boolean(
        baseline
        && availability.latestOverall
        && compareSemverStrings(availability.latestOverall, baseline) > 0,
      ),
    });
  }

  const artifacts = (effectiveGraphLock?.canonical.artifacts ?? []).map((artifact) => {
    const node = effectiveGraphLock?.canonical.nodes.find((candidate) => candidate.id === artifact.graphNodeId);
    const installed = (manifest?.entries.some((entry) => {
      if (!("graphNodeId" in entry) || entry.graphNodeId !== artifact.graphNodeId) return false;
      if ("logicalSelector" in entry && entry.logicalSelector) return entry.logicalSelector === artifact.logicalSelector;
      return entry.artifactType === artifact.type && entry.artifactName === artifact.name;
    }) ?? false) || foreignObservations.some((observation) =>
      observation.graphNodeId === artifact.graphNodeId
      && (!observation.logicalSelector || observation.logicalSelector === artifact.logicalSelector));
    return {
      selector: artifact.logicalSelector,
      type: artifact.type,
      name: artifact.name,
      installName: artifact.installName,
      packageName: node?.name ?? null,
      packageVersion: node?.version ?? null,
      hash: artifact.hash,
      installed,
    };
  });
  const instructionHealth = await measureInstructionHealth({ adapter, installationType,
    targetRoot: state.installRoot, transport: transportForTarget(target),
    workspaceRoot: target.workspaceRoot, targetFingerprint: state.targetFingerprint, quality: config.schemaVersion === 4 ? config.instructionHealth?.quality : undefined,
    remoteLinks: config.schemaVersion === 4 ? config.instructionHealth?.diagnostics?.remoteLinks : undefined,
    policy: config.schemaVersion === 4 ? config.instructionHealth?.runtimes[adapter.name] : undefined });
  const health: StatusHealth[] = [];
  if (instructionHealth.budget.blocking) health.push("FAIL");
  else if (instructionHealth.budget.exceeded
    || (instructionHealth.budget.mode !== "off" && instructionHealth.coverage === "uncertain")
    || instructionHealth.diagnostics.findings.length || instructionHealth.quality?.warning) health.push("WARN");
  if ((!manifest && foreignObservations.length === 0) || !effectiveGraphLock) health.push("FAIL");
  if (pending.error) health.push("DEGRADED");
  if (pending.driftCount > 0 || pending.conflictCount > 0) health.push("FAIL");
  else if (pending.pendingCount > 0) health.push("WARN");
  if (packages.some((pkg) => pkg.availability === "STALE" || pkg.error)) health.push("DEGRADED");
  else if (packages.some((pkg) => pkg.updateAvailableAllowed || pkg.updateAvailableOverall)) health.push("WARN");

  return {
    instructionHealth,
    adapter: adapter.name,
    installationType,
    targetRoot: state.installRoot,
    health: worstStatusHealth(health),
    manifestRevision: manifest?.revision ?? observedManifestRevision,
    manifestEntryCount: (manifest?.entries.length ?? 0) + foreignObservations.length,
    graphLockPath,
    packageCount: packages.length,
    artifactCount: effectiveGraphLock?.canonical.artifacts.length ?? 0,
    pendingCount: pending.pendingCount,
    driftCount: pending.driftCount,
    conflictCount: pending.conflictCount,
    ...(pending.error ? { error: pending.error } : {}),
    packages,
    artifacts,
  };
}

async function resolveSelectedCompositeProfile(options: GraphCliOptions): Promise<{
  workspaceRoot: string;
  name: string;
  profile: Extract<WorkspaceProfile, { members: unknown[] }>;
} | undefined> {
  const workspaceRoot = (await resolveCliWorkspaceScope(options)).root;
  const config = await readMergedWorkspaceConfig(workspaceRoot);
  const name = options.profile ?? (options.all && config.profiles.all ? "all" : undefined);
  if (!name) return undefined;
  const profile = config.profiles[name];
  if (!profile) throw new Error(`Unknown profile: ${name}`);
  if (!isCompositeWorkspaceProfile(profile)) return undefined;
  const chain = parseCompositeChain();
  assertNoCompositeCycle(workspaceRoot, name, chain);
  return { workspaceRoot, name, profile };
}

async function collectCompositeStatus(
  workspaceRoot: string,
  profileName: string,
  profile: Extract<WorkspaceProfile, { members: unknown[] }>,
  options: GraphCliOptions,
): Promise<StatusReport> {
  const chain = parseCompositeChain();
  const members = await collectCompositeMembers({
    cliVersion: CLI_VERSION,
    workspaceRoot,
    profileName,
    profileTtlSeconds: profile.refreshTtlSeconds,
    members: profile.members,
    refresh: options.refresh,
    offline: options.offline,
    chain,
  });
  const repository = await collectRepositoryStatus(workspaceRoot);
  const repositoryHealth: StatusHealth = repository.available
    && repository.ahead === 0
    && repository.behind === 0
    && repository.dirtyCount === 0
    ? "PASS"
    : "WARN";
  return {
    schemaVersion: 1,
    command: "status",
    agentwheelVersion: CLI_VERSION,
    generatedAt: new Date().toISOString(),
    workspace: workspaceRoot,
    profile: profileName,
    health: worstStatusHealth([...members.map((member) => member.health), repositoryHealth]),
    repository,
    targets: [],
    members,
  };
}

async function runCompositeUpdate(
  workspaceRoot: string,
  profileName: string,
  profile: Extract<WorkspaceProfile, { members: unknown[] }>,
  packageName: string | undefined,
  options: GraphCliOptions,
): Promise<void> {
  await assertCompositeMutationSupported(workspaceRoot, profile, options.dryRun === true);
  const preflight = await collectCompositeStatus(workspaceRoot, profileName, profile, options);
  printStatusReport(preflight);
  const blockers = preflight.members.filter((member) => blocksCompositeApply(member.health));
  if (blockers.length > 0) {
    throw new Error(
      `Composite update blocked before member execution: `
      + blockers.map((member) => `${member.id}=${member.health}`).join(", "),
    );
  }

  const incomingChain = parseCompositeChain();
  const memberChain = [...incomingChain, compositeKey(workspaceRoot, profileName)];
  for (const member of profile.members) {
    if (!options.dryRun) {
      const before = preflight.members.find((candidate) => candidate.id === member.id);
      const revalidated = await collectCompositeMembers({
        cliVersion: CLI_VERSION,
        workspaceRoot,
        profileName,
        profileTtlSeconds: profile.refreshTtlSeconds,
        members: [member],
        refresh: true,
        chain: incomingChain,
      });
      const current = revalidated[0]!;
      if (blocksCompositeApply(current.health)) {
        throw new Error(`Composite update stopped before ${member.id}: revalidation is ${current.health}.`);
      }
      if (statusRevisionSignature(before?.report) !== statusRevisionSignature(current.report)) {
        throw new Error(`Composite update stopped before ${member.id}: member revision changed after preflight.`);
      }
    }

    const args = compositeUpdateArguments(member.profile, packageName, options);
    console.log(`${options.dryRun ? "Plan" : "Update"} member ${member.id}:`);
    const result = await runMemberAgentwheel(member, workspaceRoot, args, memberChain);
    if (result.stdout.trim()) console.log(result.stdout.trimEnd());
    if (result.stderr.trim()) console.error(result.stderr.trimEnd());
  }
}

async function runCompositeSkillUpdate(
  workspaceRoot: string,
  profileName: string,
  profile: Extract<WorkspaceProfile, { members: unknown[] }>,
  skillName: string,
  packageName: string | undefined,
  options: GraphCliOptions,
): Promise<void> {
  await assertCompositeMutationSupported(workspaceRoot, profile, options.dryRun === true);
  const preflight = await collectCompositeStatus(workspaceRoot, profileName, profile, options);
  printStatusReport(preflight);
  const blockers = preflight.members.filter((member) => blocksCompositeApply(member.health));
  if (blockers.length > 0) {
    throw new Error(
      "Composite skill update blocked before member execution: "
      + blockers.map((member) => `${member.id}=${member.health}`).join(", "),
    );
  }

  const incomingChain = parseCompositeChain();
  const memberChain = [...incomingChain, compositeKey(workspaceRoot, profileName)];
  for (const member of profile.members) {
    if (!options.dryRun) {
      const before = preflight.members.find((candidate) => candidate.id === member.id);
      const revalidated = await collectCompositeMembers({
        cliVersion: CLI_VERSION,
        workspaceRoot,
        profileName,
        profileTtlSeconds: profile.refreshTtlSeconds,
        members: [member],
        refresh: true,
        chain: incomingChain,
      });
      const current = revalidated[0]!;
      if (blocksCompositeApply(current.health)) {
        throw new Error(`Composite skill update stopped before ${member.id}: revalidation is ${current.health}.`);
      }
      if (statusRevisionSignature(before?.report) !== statusRevisionSignature(current.report)) {
        throw new Error(`Composite skill update stopped before ${member.id}: member revision changed after preflight.`);
      }
    }

    const args = compositeSkillUpdateArguments(member.profile, skillName, packageName, options);
    console.log(`${options.dryRun ? "Plan" : "Update"} member ${member.id}:`);
    const result = await runMemberAgentwheel(member, workspaceRoot, args, memberChain);
    if (result.stdout.trim()) console.log(result.stdout.trimEnd());
    if (result.stderr.trim()) console.error(result.stderr.trimEnd());
  }
}

async function runCompositeInstall(
  workspaceRoot: string,
  profileName: string,
  profile: Extract<WorkspaceProfile, { members: unknown[] }>,
  nameOrSource: string | undefined,
  options: GraphCliOptions,
  behavior: { apply: boolean },
): Promise<void> {
  await assertCompositeMutationSupported(workspaceRoot, profile, !behavior.apply);
  const preflight = await collectCompositeStatus(workspaceRoot, profileName, profile, options);
  printStatusReport(preflight);
  const blockers = preflight.members.filter((member) => blocksCompositeApply(member.health));
  if (blockers.length > 0) {
    throw new Error(
      `Composite ${behavior.apply ? "install" : "plan"} blocked before member execution: `
      + blockers.map((member) => `${member.id}=${member.health}`).join(", "),
    );
  }

  const incomingChain = parseCompositeChain();
  const memberChain = [...incomingChain, compositeKey(workspaceRoot, profileName)];
  for (const member of profile.members) {
    if (behavior.apply) {
      const before = preflight.members.find((candidate) => candidate.id === member.id);
      const revalidated = await collectCompositeMembers({
        cliVersion: CLI_VERSION,
        workspaceRoot,
        profileName,
        profileTtlSeconds: profile.refreshTtlSeconds,
        members: [member],
        refresh: true,
        chain: incomingChain,
      });
      const current = revalidated[0]!;
      if (blocksCompositeApply(current.health)) {
        throw new Error(`Composite install stopped before ${member.id}: revalidation is ${current.health}.`);
      }
      if (statusRevisionSignature(before?.report) !== statusRevisionSignature(current.report)) {
        throw new Error(`Composite install stopped before ${member.id}: member revision changed after preflight.`);
      }
    }

    const args = compositeInstallArguments(member.profile, nameOrSource, options, behavior.apply);
    console.log(`${behavior.apply ? "Install" : "Plan"} member ${member.id}:`);
    const result = await runMemberAgentwheel(member, workspaceRoot, args, memberChain);
    if (result.stdout.trim()) console.log(result.stdout.trimEnd());
    if (result.stderr.trim()) console.error(result.stderr.trimEnd());
  }
}

async function assertCompositeMutationSupported(
  workspaceRoot: string,
  profile: Extract<WorkspaceProfile, { members: unknown[] }>,
  readOnly: boolean,
): Promise<void> {
  if (readOnly) return;
  if (activeMutation) {
    throw new Error(
      "Governed composite-profile mutations are refused because distributed child receipts and atomic cross-member revisioning are not yet supported.",
    );
  }
  for (const member of profile.members) {
    if (member.transport !== "local") {
      throw new Error(
        `Composite-profile mutation is refused before member execution because ${member.id} uses ${member.transport}; durable remote policy and recovery preflight is not implemented.`,
      );
    }
    const memberRoot = resolve(workspaceRoot, member.workspace);
    const memberPolicy = await mutationPolicyForWorkspace(memberRoot);
    if (memberPolicy?.revisioning.mode === "commit-after-verify") {
      throw new Error(
        `Composite-profile mutation is refused before member execution because ${member.id} uses commit-after-verify; distributed child receipts are not implemented.`,
      );
    }
  }
}

function compositeInstallArguments(
  profile: string,
  nameOrSource: string | undefined,
  options: GraphCliOptions,
  apply: boolean,
): string[] {
  const args = [apply ? "install" : "plan"];
  if (nameOrSource) args.push(nameOrSource);
  args.push("--profile", profile);
  if (options.refresh) args.push("--refresh");
  if (options.forceDrift) args.push("--force-drift");
  if (options.forceForeignState) args.push("--force-foreign-state");
  if (options.forceConflict) args.push("--force-conflict");
  if (options.replaceConflict) args.push("--replace-conflict");
  if (options.executePlugins) args.push("--execute-plugins");
  if (shouldReloadRuntimes(options)) args.push("--reload-runtimes");
  if (options.noDeps) args.push("--no-deps");
  if (options.frozenLock) args.push("--frozen-lock");
  if (options.onlySource) args.push("--only-source");
  for (const selection of options.select ?? []) args.push("--select", selection);
  for (const skill of options.skill ?? []) args.push("--skill", skill);
  for (const trust of options.trust ?? []) args.push("--trust", trust);
  if (options.yes) args.push("--yes");
  return args;
}

function compositeUpdateArguments(profile: string, packageName: string | undefined, options: GraphCliOptions): string[] {
  const args = ["update"];
  if (packageName) args.push(packageName);
  args.push("--profile", profile);
  if (options.dryRun) args.push("--dry-run");
  if (options.refresh) args.push("--refresh");
  if (options.recoverLegacyState) args.push("--recover-legacy-state");
  if (options.forceDrift) args.push("--force-drift");
  if (options.forceForeignState) args.push("--force-foreign-state");
  if (options.forceConflict) args.push("--force-conflict");
  if (options.replaceConflict) args.push("--replace-conflict");
  if (options.executePlugins) args.push("--execute-plugins");
  if (shouldReloadRuntimes(options)) args.push("--reload-runtimes");
  if (options.noDeps) args.push("--no-deps");
  if (options.frozenLock) args.push("--frozen-lock");
  for (const dependency of options.dependency ?? []) args.push("--dependency", dependency);
  for (const trust of options.trust ?? []) args.push("--trust", trust);
  if (options.yes) args.push("--yes");
  return args;
}

function compositeSkillUpdateArguments(
  profile: string,
  skillName: string,
  packageName: string | undefined,
  options: GraphCliOptions,
): string[] {
  const args = ["skill", "update", skillName, "--profile", profile];
  if (packageName) args.push("--package", packageName);
  if (options.dryRun) args.push("--dry-run");
  if (options.adopt) args.push("--adopt");
  if (options.refresh) args.push("--refresh");
  if (options.forceDrift) args.push("--force-drift");
  if (options.forceForeignState) args.push("--force-foreign-state");
  if (options.allowAdapterCode) args.push("--allow-adapter-code");
  if (options.noDeps) args.push("--no-deps");
  if (options.frozenLock) args.push("--frozen-lock");
  if (options.offline) args.push("--offline");
  for (const trust of options.trust ?? []) args.push("--trust", trust);
  if (options.yes) args.push("--yes");
  return args;
}

function statusRevisionSignature(report: StatusReport | undefined): string {
  if (!report) return "missing";
  return JSON.stringify({
    profile: report.profile,
    repository: {
      head: report.repository.head,
      ahead: report.repository.ahead,
      behind: report.repository.behind,
      dirtyCount: report.repository.dirtyCount,
    },
    targets: report.targets.map((target) => ({
      adapter: target.adapter,
      installationType: target.installationType,
      targetRoot: target.targetRoot,
      manifestRevision: target.manifestRevision,
      graphLockPath: target.graphLockPath,
      packages: target.packages.map((pkg) => ({
        name: pkg.name,
        installed: pkg.installed,
        locked: pkg.locked,
        latestAllowed: pkg.latestAllowed,
        latestOverall: pkg.latestOverall,
      })),
    })),
    members: report.members.map((member) => ({
      id: member.id,
      report: statusRevisionSignature(member.report),
    })),
  });
}

async function statusReport(workspace: string, profile: string | null, targets: StatusTarget[]): Promise<StatusReport> {
  const repository = await collectRepositoryStatus(workspace);
  const repositoryHealth: StatusHealth = repository.available
    && repository.ahead === 0
    && repository.behind === 0
    && repository.dirtyCount === 0
    ? "PASS"
    : "WARN";
  return {
    schemaVersion: 1,
    command: "status",
    agentwheelVersion: CLI_VERSION,
    generatedAt: new Date().toISOString(),
    workspace,
    profile,
    health: worstStatusHealth([...targets.map((target) => target.health), repositoryHealth]),
    repository,
    targets,
    members: [],
  };
}

function printStatusReport(report: StatusReport): void {
  console.log(`Status ${report.health} for profile ${report.profile ?? "(direct)"} at ${report.workspace}`);
  console.log(
    `Repository: ${report.repository.available ? report.repository.branch ?? "detached" : "unavailable"}`
    + `; ahead=${report.repository.ahead}; behind=${report.repository.behind}; dirty=${report.repository.dirtyCount}`,
  );
  if (report.members.length > 0) {
    console.log("MEMBER\tTRANSPORT\tPROFILE\tVERSION\tHEALTH\tCACHE");
    for (const member of report.members) {
      console.log([
        member.id,
        member.transport,
        member.profile,
        member.agentwheelVersion ?? "unknown",
        member.health,
        member.stale ? "stale" : "fresh",
      ].join("\t"));
      if (member.error) console.log(`  ${member.error}`);
    }
  }
  for (const target of report.targets) printTargetStatus(target);
}

function printTargetStatus(target: StatusTarget): void {
  console.log(`Status for ${target.adapter}/${target.installationType} at ${target.targetRoot} (health: ${target.health})`);
  if (target.instructionHealth) console.log(formatInstructionHealth(target.instructionHealth));
  console.log(target.manifestRevision
    ? `Install manifest: ${target.manifestEntryCount} entries, revision ${target.manifestRevision}`
    : "Install manifest: missing");
  console.log(target.graphLockPath
    ? `Graph lock: ${target.graphLockPath} (${target.artifactCount} artifacts)`
    : "Graph lock: missing");
  console.log("PACKAGE\tMODE\tPOLICY\tINSTALLED\tLOCKED\tLATEST ALLOWED\tLATEST OVERALL\tSTATUS");
  for (const pkg of target.packages) {
    console.log([
      pkg.name,
      pkg.mode,
      pkg.policy,
      pkg.installed ?? "-",
      pkg.locked ?? "-",
      pkg.latestAllowed ?? "-",
      pkg.latestOverall ?? "-",
      pkg.availability,
    ].join("\t"));
  }
  console.log(`Artifacts: ${target.artifactCount} locked, ${target.artifacts.filter((artifact) => artifact.installed).length} installed`);
  if (target.error) console.log(`Pending install work: unavailable (${target.error})`);
  else if (target.pendingCount === 0) console.log("Pending install work: none");
  else console.log(`Pending install work: ${target.pendingCount} (drift=${target.driftCount}, conflict=${target.conflictCount})`);
}

async function journalStateForTarget(target: RuntimeTarget, options: GraphCliOptions) {
  const adapterOptions = adapterOptionsForTarget(target, options);
  const adapter = await resolveAdapterForTarget(target, adapterOptions);
  const transport = transportForTarget(target);
  const installationType = options.installationType ?? target.installationType ?? resolveInstallationTypeForAdapter(adapter, undefined);
  const stable = installStateForTarget(target, adapter, adapterOptions, installationType);
  const graphLockPath = graphLockPathForTarget(
    target.workspaceRoot,
    targetKeyForTarget(target, adapter.name),
    adapter.name,
    targetFingerprintParts(target, adapter, adapterOptions, installationType),
    targetIdentityContext(target, adapter, installationType),
  );
  const ownership = await resolveWorkspaceOwnershipScope(target.workspaceRoot, { fleetId: target.fleetId });
  const pending = await discoverTargetApplyJournal({
    adapter: adapter.name,
    installationType,
    stateKey: stable.stateKey,
    explicitStateKey: target.stateKey,
    fleetId: target.fleetId,
    installRoot: stable.installRoot,
    workspaceOwner: workspaceOwnerForRoot(ownership.root, ownership.fleetId),
    graphLockPath,
    transport,
  });
  return {
    adapter,
    transport,
    installationType,
    installRoot: stable.installRoot,
    state: { installationType, stateKey: pending?.stateKey ?? stable.stateKey },
  };
}

async function printPendingInstallWork(target: RuntimeTarget, options: GraphCliOptions): Promise<void> {
  const pending = await collectPendingInstallWork(target, options);
  if (pending.error) {
    console.log(`Pending install work: unavailable (${pending.error})`);
    return;
  }
  if (pending.pendingCount === 0) {
    console.log("Pending install work: none");
    return;
  }
  const counts = Object.entries(pending.counts).map(([action, count]) => `${action}=${count}`).join(", ");
  const blocking = pending.driftCount + pending.conflictCount;
  console.log(`Pending install work: ${pending.pendingCount} operations (${counts}${blocking ? `; blocking=${blocking}` : ""})`);
}

async function collectPendingInstallWork(target: RuntimeTarget, options: GraphCliOptions): Promise<{
  pendingCount: number;
  driftCount: number;
  conflictCount: number;
  counts: Record<string, number>;
  foreignStateObservations: GraphSourcePlanResult["foreignStateObservations"];
  observedGraphLock?: GraphLock;
  error?: string;
}> {
  let results: GraphSourcePlanResult[] = [];
  try {
    results = await buildGraphPlansForTarget(
      target,
      undefined,
      { ...options, dryRun: true, suppressEmptyMessage: true, warn: options.warn ?? (() => undefined) },
      { mode: "install" },
    );
    const operations = results.flatMap((result) => result.plan.operations);
    const pending = operations.filter(isPendingInstallOperation);
    const counts = Object.fromEntries([...pending.reduce((map, operation) => {
      map.set(operation.action, (map.get(operation.action) ?? 0) + 1);
      return map;
    }, new Map<string, number>())]);
    return {
      pendingCount: pending.length,
      driftCount: counts.drift ?? 0,
      conflictCount: counts.conflict ?? 0,
      counts,
      foreignStateObservations: results.flatMap((result) => result.foreignStateObservations),
      observedGraphLock: results.length === 1 ? results[0]!.bundle.graphLock : undefined,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      pendingCount: 0,
      driftCount: 0,
      conflictCount: 0,
      counts: {},
      foreignStateObservations: [],
      error: message,
    };
  } finally {
    await Promise.all(results.map((result) => rm(result.bundle.root, { recursive: true, force: true })));
  }
}

async function printDoctor(
  target: RuntimeTarget,
  options: RuntimeScopeOptions & { adapterConfig?: string; adapterModule?: string; allowAdapterCode?: boolean; skill?: string[]; source?: string; json?: boolean; qualityReceipt?: string; remediate?: boolean; apply?: boolean },
): Promise<void> {
  const adapterOptions = adapterOptionsForTarget(target, options);
  const adapter = await resolveAdapterForTarget(target, adapterOptions);
  const installationType = options.installationType ?? target.installationType ?? resolveInstallationTypeForArtifacts(adapter, adapter.targets.skills ? ["skills"] : ["instructions"]);
  const targetMapping = targetMappingForArtifact(adapter, "skills", installationType);
  const stateWarnings: string[] = [];
  let state: Pick<ResolvedCliTargetState, "installRoot" | "targetFingerprint" | "manifest">;
  try { state = await resolveCliTargetState(target, { ...options, installationType }); }
  catch (error) {
    if (!(error instanceof CliTargetStateObservationError) || options.apply || options.qualityReceipt || options.remediate) throw error;
    const stable = installStateForTarget(target, adapter, adapterOptions, installationType);
    state = { installRoot: stable.installRoot, targetFingerprint: stable.targetFingerprint };
    stateWarnings.push(`Runtime management state is unverified: ${error instanceof Error ? error.message : String(error)}. No ownership assertions or state repairs were made.`);
  }
  const manifest = state.manifest;
  const transport = transportForTarget(target);
  const requestedSkills = doctorSkillRequests(target, options);
  const skills = [];
  for (const request of targetMapping?.enabled ? requestedSkills : []) {
    const skillPath = join(state.installRoot, targetMapping!.dest, request.name);
    const exists = await transport.pathExists(skillPath);
    const manifestEntry = manifest?.entries.find((entry) => {
      if (entry.artifactType !== "skills") return false;
      const legacyInstallName = "installName" in entry && typeof entry.installName === "string" ? entry.installName : undefined;
      return entry.artifactName === request.name
        || legacyInstallName === request.name
        || entry.path === join(targetMapping!.dest, request.name);
    });
    const status = manifestEntry ? "managed" : exists ? "present-unmanaged" : "missing";
    skills.push({
      name: request.name,
      source: request.source,
      label: request.label,
      status,
      path: skillPath,
      managed: Boolean(manifestEntry),
      present: exists,
      suggestedCommands: status === "missing"
        ? {
            dryRun: skillInstallCommand(adapter.name, installationType, options, request, { dryRun: true }),
            apply: skillInstallCommand(adapter.name, installationType, options, request),
          }
        : undefined,
    });
  }

  const healthConfig = await readMergedWorkspaceConfig(target.workspaceRoot);
  const instructionHealth = await measureInstructionHealth({ adapter, installationType,
    targetRoot: state.installRoot, transport, stateUncertainties: stateWarnings,
    workspaceRoot: target.workspaceRoot, targetFingerprint: state.targetFingerprint, quality: healthConfig.schemaVersion === 4 ? healthConfig.instructionHealth?.quality : undefined,
    remoteLinks: healthConfig.schemaVersion === 4 ? healthConfig.instructionHealth?.diagnostics?.remoteLinks : undefined,
    policy: healthConfig.schemaVersion === 4 ? healthConfig.instructionHealth?.runtimes[adapter.name] : undefined });
  const qualityContext = instructionQualityContext(instructionHealth, state.targetFingerprint);
  const stateRoot = join(state.installRoot, ".agentwheel");
  const policy = healthConfig.schemaVersion === 4 ? healthConfig.instructionHealth : undefined;
  let importedQuality;
  if (options.qualityReceipt) {
    const input = JSON.parse(await readFile(resolve(options.qualityReceipt), "utf8"));
    importedQuality = evaluateInstructionQuality(input, qualityContext, policy?.quality?.maxAgeDays ?? 30);
    if (options.apply && !instructionHealth.budget.blocking) {
      const storage = resolveInstructionQualityStorage(transport, state.installRoot, policy?.quality, target.workspaceRoot);
      const stored = await storeInstructionQuality(storage.transport, storage.stateRoot, qualityContext, input, policy?.quality?.maxAgeDays ?? 30);
      importedQuality = stored.report;
      instructionHealth.quality = stored.report;
    }
  }
  const remediations = [];
  if (options.remediate) {
    if (!policy?.remediation) remediations.push({ status: "pending", reason: "No source remediation policy is configured." });
    else for (const source of policy.remediation.sources) {
      try {
        const installedPaths = [...instructionHealth.protectedPaths];
        for (const type of ["instructions", "rules"] as const) {
          const mapping = adapter.targets[type]?.[installationType];
          if (mapping?.enabled) installedPaths.push(join(state.installRoot, mapping.dest));
        }
        await assertInstructionSourceMapping(source, installedPaths, transport);
        const proposal = await proposeInstructionRemediation(policy.remediation, source);
        if (options.apply && proposal.disposition === "automatic" && !instructionHealth.budget.blocking) {
          if (transport.kind === "local-run-as" || !transport.instructionHealthState) remediations.push({ proposal, status: "pending", reason: "Target transport cannot persist private remediation intent; proposal only." });
          else remediations.push(await executeInstructionRemediation(policy.remediation, source,
            instructionRemediationJournal(transport, stateRoot, state.targetFingerprint),
            { beforeDispatch: () => assertInstructionSourceMapping(source, installedPaths, transport) }));
        } else remediations.push(await readInstructionRemediationRecord(transport, stateRoot, state.targetFingerprint, source, proposal) ?? { proposal, status: "proposed" });
      } catch (error) {
        remediations.push({ sourceId: source.id, status: "pending", reason: error instanceof Error ? error.message : String(error) });
      }
    }
  }
  const report = {
    instructionHealth,
    stateWarnings,
    qualityContext,
    receiptTemplate: { schemaVersion: 1, adapter: qualityContext.adapter, installationType,
      targetFingerprint: state.targetFingerprint, contentHash: instructionHealth.contentHash,
      reviewer: "External reviewer", assessedAt: new Date().toISOString(), verdict: "pass", compactness: "pass", systemAccuracy: "pass" },
    importedQuality, remediations,
    adapter: adapter.name,
    installationType,
    targetRoot: target.targetRoot,
    installRoot: state.installRoot,
    manifest: manifest ? { entries: manifest.entries.length, revision: manifest.revision } : null,
    skills,
  };

  if (instructionHealth.budget.blocking) process.exitCode = 1;

  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log(`Doctor for ${adapter.name}/${installationType} at ${state.installRoot}`);
  console.log(formatInstructionHealth(instructionHealth));
  if (importedQuality) console.log(`External receipt import: ${importedQuality.status}${options.apply ? " (apply requested)" : " (preview)"}`);
  for (const remediation of remediations) console.log(`Source remediation: ${JSON.stringify(remediation)}`);
  for (const skill of skills) {
    const statusLabel = skill.status === "managed" ? "installed" : skill.status === "present-unmanaged" ? "installed (unmanaged)" : "missing";
    console.log(`${skill.label}: ${statusLabel} at ${skill.path}`);
  }
  const missing = skills.filter((skill) => skill.status === "missing");
  if (missing.length > 0) {
    console.log("Suggested commands:");
    for (const skill of missing) {
      console.log(`  ${skill.suggestedCommands?.dryRun}`);
      console.log(`  ${skill.suggestedCommands?.apply}`);
    }
  }
}

interface DoctorSkillRequest {
  name: string;
  source: string;
  label: string;
}

function doctorSkillRequests(target: RuntimeTarget, options: { skill?: string[]; source?: string }): DoctorSkillRequest[] {
  const explicitSkills = normalizeDoctorSkillNames(options.skill ?? []);
  if (explicitSkills.length > 0) {
    return explicitSkills.map((name) => ({
      name,
      source: options.source ?? defaultSourceForSkill(name),
      label: doctorSkillLabel(name),
    }));
  }

  const requests: DoctorSkillRequest[] = [{
    name: COMPANION_SKILL_NAME,
    source: COMPANION_SKILL_SOURCE,
    label: "Agentwheel companion skill",
  }];
  if (isSyncwheelWorkspace(target.targetRoot)) {
    requests.push({
      name: "syncwheel",
      source: "github:NestDevLab/syncwheel",
      label: "Syncwheel skill",
    });
  }
  return requests;
}

function normalizeDoctorSkillNames(skills: string[]): string[] {
  return [...new Set(skills.flatMap(splitSelectorList).map((item) => item.trim()).filter(Boolean))];
}

function defaultSourceForSkill(name: string): string {
  if (name === COMPANION_SKILL_NAME) return COMPANION_SKILL_SOURCE;
  if (name === "syncwheel") return "github:NestDevLab/syncwheel";
  return `github:NestDevLab/${name}`;
}

function doctorSkillLabel(name: string): string {
  if (name === COMPANION_SKILL_NAME) return "Agentwheel companion skill";
  if (name === "syncwheel") return "Syncwheel skill";
  return `${name} skill`;
}

function isSyncwheelWorkspace(targetRoot: string): boolean {
  return existsSync(join(targetRoot, ".syncwheel", "manifest.json"));
}

function skillInstallCommand(
  adapter: string,
  installationType: string,
  options: RuntimeScopeOptions,
  skill: DoctorSkillRequest,
  behavior: { dryRun?: boolean } = {},
): string {
  const args = [
    "agentwheel",
    "install",
    skill.source,
    "--adapter",
    adapter,
    ...(options.targetRoot && installationType === "local" ? [] : installationTypeCommandArgs(installationType)),
    ...targetRootCommandArgs(options),
    "--skill",
    skill.name,
  ];
  if (behavior.dryRun) args.push("--dry-run");
  return args.map(shellQuoteArg).join(" ");
}

function installationTypeCommandArgs(installationType: string): string[] {
  if (installationType === "user") return ["--user"];
  if (installationType === "local") return ["--local"];
  return ["--installation-type", installationType];
}

function targetRootCommandArgs(options: RuntimeScopeOptions): string[] {
  return options.targetRoot && options.installationType !== "user" ? ["--target-root", options.targetRoot] : [];
}

function shellQuoteArg(value: string): string {
  if (/^[A-Za-z0-9_./:@=-]+$/.test(value)) return value;
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function collectSelectOption(value: string, previous: string[] = []): string[] {
  return [...previous, ...splitSelectorList(value)];
}

function parsePositiveInteger(value: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) throw new Error(`Expected a positive integer, got: ${value}`);
  return parsed;
}

function collectSkillOption(value: string, previous: string[]): string[] {
  return [...previous, ...splitSelectorList(value)];
}

function collectSuggestionOption(value: string, previous: string[]): string[] {
  return [...previous, ...splitSelectorList(value)];
}

function collectTrustOption(value: string, previous: string[]): string[] {
  return [...previous, value];
}

function collectValueOption(value: string, previous: string[]): string[] {
  return [...previous, value];
}

function collectDependencyOption(value: string, previous: string[]): string[] {
  return [...previous, ...splitSelectorList(value)];
}

function sortedUniqueValues(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));
}

function collectOverrideOption(value: string, previous: string[]): string[] {
  return [...previous, ...splitSelectorList(value)];
}

function collectTagOption(value: string, previous: string[]): string[] {
  return [...previous, ...splitSelectorList(value)];
}

interface RuntimeScopeOptions {
  installationType?: string;
  targetRoot?: string;
  user?: boolean;
  local?: boolean;
  fleet?: string;
  agent?: string;
  all?: boolean;
  allDetected?: boolean;
  profile?: string;
  workspaceTargetDerived?: boolean;
}

function normalizeRuntimeScopeOptions<T extends RuntimeScopeOptions>(options: T, behavior: { defaultUser?: boolean } = {}): T {
  if ([options.user === true, options.local === true, options.fleet !== undefined].filter(Boolean).length > 1) {
    throw new Error("Choose exactly one workspace selector: --user, --local, or --fleet <id>.");
  }
  if (options.targetRoot && !options.workspaceTargetDerived && (options.user || options.local || options.fleet)) {
    throw new Error("--target-root conflicts with --user, --local, and --fleet because each selects a workspace root.");
  }

  const canDefaultTargetRoot = !options.agent && !options.all && !options.allDetected && !options.profile;
  const shortcutType = canDefaultTargetRoot
    ? options.user ? "user" : options.local ? "local" : undefined
    : undefined;
  if (shortcutType && options.installationType && options.installationType !== shortcutType) {
    throw new Error(`--${shortcutType} conflicts with --installation-type ${options.installationType}.`);
  }

  let targetRoot = options.targetRoot ? normalizeCliPath(options.targetRoot) : undefined;
  let workspaceTargetDerived = options.workspaceTargetDerived;
  let installationType = options.installationType ?? shortcutType;

  if (!installationType && targetRoot && canDefaultTargetRoot) {
    installationType = isHomePath(targetRoot) ? "user" : "local";
  }

  if (!targetRoot && canDefaultTargetRoot && (options.user || installationType === "user" || behavior.defaultUser)) {
    targetRoot = homedir();
    workspaceTargetDerived = true;
  }

  if (!installationType && behavior.defaultUser) {
    installationType = "user";
  }

  return {
    ...options,
    installationType,
    targetRoot,
    workspaceTargetDerived,
  };
}

async function workspaceRootFromOptions(options: RuntimeScopeOptions): Promise<string> {
  return (await resolveCliWorkspaceScope(options)).root;
}

async function workspaceContextRootFromOptions(options: RuntimeScopeOptions): Promise<string> {
  if (maintenanceStorage()?.member) return (await resolveCliWorkspaceScope(options)).root;
  if (options.targetRoot && !hasWorkspaceSelector(options)) {
    return (await resolveCliWorkspaceScope(options)).root;
  }
  if (options.user || options.local || options.fleet) {
    return (await resolveWorkspaceScope({
      cwd: process.cwd(),
      user: options.user,
      local: options.local,
      fleet: options.fleet,
    })).root;
  }
  return normalizeTargetRoot(process.cwd());
}

async function resolveCliWorkspaceScope(options: RuntimeScopeOptions): Promise<{ root: string; fleetId?: string }> {
  const binding = maintenanceStorage();
  if (binding?.member) {
    if (options.fleet !== binding.fleetId || options.local || options.user || (options.targetRoot && !options.workspaceTargetDerived)) {
      throw new Error("Native maintenance member requires its registered fleet scope.");
    }
    // Preserve the member's original target-state namespace; Fleet ownership is resolved by containment.
    return { root: join(binding.workspaceRoot, binding.member) };
  }
  const derivedUserScope = isDerivedUserWorkspaceScope(options);
  if (options.targetRoot && !hasWorkspaceSelector(options) && !derivedUserScope) {
    const root = normalizeTargetRoot(options.targetRoot);
    const config = await readWorkspaceConfig(root);
    if (supportsFleetConfig(config) && config.fleetId) {
      const kind = isHomePath(root) ? "user" : "local";
      throw new Error(
        `The ${kind} config declares fleetId '${config.fleetId}'. Select it through the registered --fleet <id> scope.`,
      );
    }
    return { root };
  }
  return resolveWorkspaceScope({
    cwd: process.cwd(),
    user: options.user || derivedUserScope,
    local: options.local,
    fleet: options.fleet,
  });
}

function formatFleetNormalization(
  result: Awaited<ReturnType<typeof planFleetNormalization>>
    | Awaited<ReturnType<typeof applyFleetNormalization>>
    | Awaited<ReturnType<typeof recoverFleetNormalization>>,
): string {
  if ("recovered" in result) return `Recovered fleet normalization source state and removed journal: ${result.journalPath}`;
  if ("applied" in result) return `Applied fleet normalization ${result.planDigest}: ${result.packages.join(", ")}`;
  const packageArgs = result.packages.map((pkg) => `--package ${shellQuoteArg(pkg.name)}`).join(" ");
  const artifactArgs = result.request.artifacts?.map((artifact) => ` --artifact ${shellQuoteArg(artifact)}`).join("") ?? "";
  const profileArg = result.request.profile ? ` --profile ${shellQuoteArg(result.request.profile)}` : "";
  const agentArg = result.request.agent ? ` --agent ${shellQuoteArg(result.request.agent)}` : "";
  const orphanedOwnerArgs = result.request.orphanedOwnerRoots?.map((root) => ` --orphaned-owner ${shellQuoteArg(root)}`).join("") ?? "";
  const orphanedUnmanaged = result.installedState.orphanedUnmanagedPaths;
  return [
    `Fleet normalization plan: ${result.source.root} -> ${result.destination.root}`,
    `Packages: ${result.packages.map((pkg) => pkg.name).join(", ")}`,
    ...(orphanedUnmanaged.length > 0
      ? [`Retired orphan ownership (files retained unmanaged): ${orphanedUnmanaged.join(", ")}`]
      : []),
    `Plan digest: ${result.planDigest}`,
    `Apply: agentwheel fleet normalize ${result.destination.fleetId} --from ${result.request.from} ${packageArgs}${artifactArgs}${profileArg}${agentArg}${orphanedOwnerArgs} --apply --plan-digest ${result.planDigest}`,
  ].join("\n");
}

function shouldDefaultUserInstall(nameOrSource: string | undefined, options: RuntimeScopeOptions & { adapter?: string }): boolean {
  return Boolean(
    nameOrSource
      && options.adapter
      && !options.installationType
      && !options.user
      && !options.local
      && !options.fleet
      && !options.targetRoot
      && !options.agent
      && !options.all
      && !options.allDetected
      && !options.profile
      && looksLikeSourceSpecifier(nameOrSource),
  );
}

function hasWorkspaceSelector(options: RuntimeScopeOptions): boolean {
  return options.user === true || options.local === true || options.fleet !== undefined;
}

function isDerivedUserWorkspaceScope(options: RuntimeScopeOptions): boolean {
  return options.workspaceTargetDerived === true && options.installationType === "user";
}

function looksLikeSourceSpecifier(value: string): boolean {
  return value.includes(":")
    || value.startsWith("/")
    || value.startsWith("./")
    || value.startsWith("../")
    || value === "~"
    || value.startsWith("~/");
}

function normalizeCliPath(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/")) return resolve(homedir(), value.slice(2));
  return resolve(value);
}

function shellQuoteArgument(value: string): string {
  return /^[a-z0-9_./:@%+=,-]+$/i.test(value) ? value : `'${value.replace(/'/g, `'"'"'`)}'`;
}

function isHomePath(path: string): boolean {
  return resolve(path) === resolve(homedir());
}

function adapterListFromOption(adapter?: string): string[] {
  if (!adapter) return [];
  const adapters = splitSelectorList(adapter);
  const unique = [...new Set(adapters)];
  if (unique.length !== adapters.length) {
    throw new Error(`Duplicate adapter in --adapter: ${adapter}`);
  }
  return unique;
}

function selectedArtifactsFromOptions(options: { select?: string[]; skill?: string[]; skills?: string[] }): string[] | undefined {
  return normalizeArtifactSelectors(options.select, options.skills ?? options.skill);
}

function selectedArtifactsFromOptionsOrRegistry(
  options: { select?: string[]; skill?: string[]; skills?: string[] },
  registryEntry?: Parameters<typeof selectorsFromRegistryEntry>[0],
): string[] | undefined {
  return selectedArtifactsFromOptions(options) ?? selectorsFromRegistryEntry(registryEntry);
}

function suggestionAliasesFromOptions(options: { suggestion?: string[]; suggestions?: string[] }): string[] | undefined {
  const values = options.suggestions ?? options.suggestion;
  if (!values?.length) return undefined;
  return [...new Set(values.flatMap(splitSelectorList).map((item) => item.trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));
}

function packageSuggestionAliases(pkg: WorkspacePackage, options: { suggestion?: string[]; suggestions?: string[] }): string[] | undefined {
  const aliases = [...(pkg.suggestions ?? []), ...(suggestionAliasesFromOptions(options) ?? [])]
    .map((item) => item.trim())
    .filter(Boolean);
  return aliases.length > 0 ? [...new Set(aliases)].sort((a, b) => a.localeCompare(b)) : undefined;
}

function overrideArtifactsFromOptions(options: { override?: string[]; overrides?: string[] }): string[] | undefined {
  const values = options.overrides ?? options.override;
  return values && values.length > 0 ? values : undefined;
}

function filterUninstallPlanBySelection(plan: InstallPlan, selected?: string[]): InstallPlan {
  if (!selected?.length) return plan;
  const requested = normalizeArtifactSelectors(selected) ?? [];
  const available = new Set(plan.operations.map((operation) => `${operation.artifactType}/${operation.artifactName}`));
  const missing = requested.filter((selector) => !available.has(selector));
  if (missing.length > 0) {
    throw new Error(`Selected artifact not found in install manifest: ${missing.join(", ")}`);
  }
  const selectedSet = new Set(requested);
  const operations = plan.operations.map((operation) => {
    if (selectedSet.has(`${operation.artifactType}/${operation.artifactName}`)) return operation;
    return {
      ...operation,
      action: "skip" as const,
      desiredHash: operation.desiredHash ?? operation.manifestHash,
      reason: "not selected for uninstall",
    };
  });
  return {
    ...plan,
    operations,
    hasBlockingChanges: operations.some((operation) => operation.action === "conflict"),
  };
}

async function initPackage(root: string): Promise<void> {
  await mkdir(join(root, "instructions"), { recursive: true });
  await mkdir(join(root, "rules"), { recursive: true });
  await mkdir(join(root, "skills"), { recursive: true });
  const manifestPath = join(root, "openpack.json");
  const instructionsPath = join(root, "instructions", "AGENTS.md");
  const manifest = {
    schemaVersion: CURRENT_OPENPACK_SCHEMA_VERSION,
    name: "example/agentwheel-package",
    version: "0.1.0",
    provides: [
      { type: "instructions", path: "instructions/AGENTS.md" },
      { type: "rules", path: "rules" },
      { type: "skills", path: "skills" },
    ],
  };
  declareMutationPath(manifestPath);
  declareMutationPath(instructionsPath);
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  await writeFile(instructionsPath, "# Agent Instructions\n", "utf8");
}

async function defaultBootstrapPackage(_root: string): Promise<WorkspacePackage | undefined> {
  const packageRoot = await findAgentwheelPackageRoot(dirname(fileURLToPath(import.meta.url)));
  if (!packageRoot) return undefined;
  return {
    name: "agentwheel",
    source: packageRoot,
    driver: "local",
    adapter: "openclaw",
    installationType: "local",
    mode: "tracking",
    select: ["skills/agentwheel"],
  };
}

function withFleetExample(config: Awaited<ReturnType<typeof readWorkspaceConfig>>) {
  return {
    ...config,
    agents: {
      ...config.agents,
      "local-codex": config.agents["local-codex"] ?? {
        adapter: "codex",
        root: ".",
        transport: "local" as const,
      },
      "remote-codex": config.agents["remote-codex"] ?? {
        adapter: "codex",
        root: "/workspace/agent-runtime",
        transport: "ssh" as const,
        host: "remote-host.example",
        user: "administrator",
        port: 22,
        identityFile: "~/.ssh/id_ed25519",
      },
    },
    profiles: {
      ...config.profiles,
      fleet: config.profiles.fleet ?? {
        runtimes: [
          { agent: "local-codex" },
          { agent: "remote-codex" },
        ],
      },
    },
  };
}

async function findAgentwheelPackageRoot(start: string): Promise<string | undefined> {
  let current = resolve(start);
  while (true) {
    if (await findPackageManifestPath(current, { warnLegacy: false })) return current;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

function formatUninstallResult(result: { removed: number; kept: number; removedDrifted: number }): string {
  const removedLabel = result.removed === 1 ? "managed file" : "managed files";
  if (result.removedDrifted > 0) {
    const driftedLabel = result.removedDrifted === 1 ? "drifted file" : "drifted files";
    return `Removed ${result.removed} ${removedLabel}, including ${result.removedDrifted} ${driftedLabel}.`;
  }
  if (result.kept === 0) return `Removed ${result.removed} ${removedLabel}.`;
  const keptLabel = result.kept === 1 ? "drifted file" : "drifted files";
  return `Removed ${result.removed} ${removedLabel}; kept ${result.kept} ${keptLabel} (use --force to remove).`;
}

function printRegistryEntries(entries: Array<{ name: string; type: string; source: string; description: string; tags?: string[] }>): void {
  for (const entry of entries) {
    const tags = entry.tags?.length ? ` [${entry.tags.join(",")}]` : "";
    console.log(`${entry.name}\t${entry.type}\t${entry.source}\t${entry.description}${tags}`);
  }
}

interface SearchCliOptions extends RuntimeScopeOptions {
  json: boolean;
  scope: string;
  type?: string;
  ecosystem?: string;
  limit: string;
  includeArchived: boolean;
  refresh: boolean;
  offline: boolean;
  semantic: boolean;
}

interface SkillTrialCliOptions extends RuntimeScopeOptions {
  driver?: string;
  json: boolean;
  select: string[];
  skill: string[];
}

function parseSearchScope(value: string): SearchScope {
  const parsed = searchScopeSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  throw new Error(`Invalid search scope: ${value}. Expected one of: ${searchScopeSchema.options.join(", ")}.`);
}

function parseSearchType(value: string): SearchType {
  const parsed = searchTypeSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  throw new Error(`Invalid artifact type: ${value}. Expected one of: ${searchTypeSchema.options.join(", ")}.`);
}

function parseSearchEcosystem(value: string): SearchEcosystem {
  const parsed = searchEcosystemSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  throw new Error(`Invalid ecosystem: ${value}. Expected one of: ${searchEcosystemSchema.options.join(", ")}.`);
}

function parseSearchLimit(value: string): number {
  const limit = Number(value);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new Error(`Invalid search limit: ${value}. Expected an integer from 1 to 100.`);
  }
  return limit;
}

function printSearchResults(query: string, results: SearchResult[]): void {
  if (results.length === 0) {
    console.log(`No artifacts found for ${JSON.stringify(query)}.`);
    return;
  }
  for (const [index, result] of results.entries()) {
    const ecosystem = result.ecosystem ?? "unknown";
    const provenances = result.provenances.join("+");
    console.log(
      `${index + 1}. ${result.name} `
      + `[type=${result.type}; ecosystem=${ecosystem}; installability=${result.installability}; provenance=${provenances}]`,
    );
    console.log(`   ${result.description || "(no description)"}`);
    if (result.semanticScore !== undefined) console.log(`   Semantic score: ${result.semanticScore}`);
    if (result.installCommand) {
      console.log(`   Install: ${result.installCommand}`);
    } else if (result.source) {
      console.log(`   Source: ${result.source}`);
    } else {
      console.log("   Install: unavailable");
    }
  }
}

interface GovernedCommandContext {
  workspaceRoot: string;
  anticipatedPaths: string[];
  additionalWorkspaceRoots?: string[];
  requireCleanWorkingTree?: boolean;
  requiresDeclarativeRepositoryDelta?: boolean;
}

interface GlobalMutationOptions extends RuntimeScopeOptions {
  maintenanceSource?: string;
  maintenanceRevision?: string;
  maintenanceMember?: string;
  reason?: string;
  operationId?: string;
  commit?: boolean;
  dryRun?: boolean;
  apply?: boolean;
  recover?: boolean;
  runtime?: string;
  from?: string;
}

let activeMutation: GovernedMutation | undefined;

program.hook("preAction", async (_command, actionCommand) => {
  const options = actionCommand.optsWithGlobals() as GlobalMutationOptions;
  if (options.maintenanceSource || options.maintenanceRevision || options.maintenanceMember) {
    if (!options.maintenanceSource || !options.maintenanceRevision || !options.fleet
        || !new Set(["install", "pin", "plan", "status", "codex-subagents", "mutation recover", "mutation finalize", "mutation recover-runtime"]).has(commandPath(actionCommand))) {
      throw new Error("Native maintenance requires --fleet, --maintenance-source and --maintenance-revision on a supported maintenance command.");
    }
    await activateMaintenanceStorage({ fleet: options.fleet, source: options.maintenanceSource, revision: options.maintenanceRevision,
      member: options.maintenanceMember,
      recoveryOperation: commandPath(actionCommand).startsWith("mutation ") ? actionCommand.args[0] : undefined });
    const binding = maintenanceStorage()!;
    const maintenanceConfig = await readWorkspaceConfig(join(binding.workspaceRoot, binding.member ?? ""));
    const profile = options.profile && maintenanceConfig.profiles?.[options.profile];
    if (profile && isCompositeWorkspaceProfile(profile)) {
      throw new Error("Native maintenance requires one owning workspace; qualify composite members separately.");
    }
  }
  if (!isGovernedMutationCommand(actionCommand)) return;
  const context = await governedCommandContext(actionCommand, options);
  activeMutation = await GovernedMutation.begin({
    workspaceRoot: context.workspaceRoot,
    commandName: `agentwheel ${commandPath(actionCommand)}`,
    reason: options.reason,
    operationId: options.operationId,
    noCommit: options.commit === false,
    anticipatedPaths: context.anticipatedPaths,
    additionalWorkspaceRoots: context.additionalWorkspaceRoots,
    requireCleanWorkingTree: context.requireCleanWorkingTree,
    requiresDeclarativeRepositoryDelta: context.requiresDeclarativeRepositoryDelta,
  });
  if (activeMutation) console.error(`Agentwheel mutation operation: ${activeMutation.operationId}`);
});

program.hook("postAction", async (_command, actionCommand) => {
  if (!activeMutation || !isGovernedMutationCommand(actionCommand)) return;
  const mutation = activeMutation;
  if (typeof process.exitCode === "number" && process.exitCode !== 0) {
    const error = new Error(`agentwheel ${commandPath(actionCommand)} completed with exit code ${process.exitCode}`);
    await mutation.fail(error);
    activeMutation = undefined;
    throw error;
  }
  await assertMaintenanceLease();
  const receipt = await mutation.complete();
  activeMutation = undefined;
  console.error(`Agentwheel mutation ${receipt.operationId}: ${receipt.status}`);
  for (const line of mutationHandoffLines(receipt)) console.error(line);
});

function isGovernedMutationCommand(command: Command): boolean {
  const path = commandPath(command);
  const options = command.optsWithGlobals() as GlobalMutationOptions;
  return isGovernedCommand(path, options);
}

async function governedCommandContext(command: Command, options: GlobalMutationOptions): Promise<GovernedCommandContext> {
  const path = commandPath(command);
  if (path === "doctor") {
    const doctorOptions = command.optsWithGlobals();
    if (!doctorOptions.qualityReceipt && !doctorOptions.remediate) throw new Error("Doctor --apply requires --quality-receipt or --remediate.");
    const normalized = normalizeRuntimeScopeOptions(doctorOptions);
    const targets = await resolveCliTargets(normalized);
    if (targets.length !== 1) throw new Error("Doctor --apply requires exactly one runtime target.");
    const target = targets[0]!;
    const state = await resolveCliTargetState(target, normalized);
    const config = await readMergedWorkspaceConfig(target.workspaceRoot);
    const policy = config.schemaVersion === 4 ? config.instructionHealth : undefined;
    const qualityStorage = resolveInstructionQualityStorage(transportForTarget(target), state.installRoot, policy?.quality, target.workspaceRoot);
    const mutationPolicy = await mutationPolicyForWorkspace(target.workspaceRoot);
    if (doctorOptions.qualityReceipt) await assertInstructionHealthStateAuditScope(target.workspaceRoot, qualityStorage.stateRoot,
      qualityStorage.transport, mutationPolicy);
    if (doctorOptions.remediate) await assertInstructionHealthStateAuditScope(target.workspaceRoot, join(state.installRoot, ".agentwheel"),
      transportForTarget(target), mutationPolicy);
    const health = await measureInstructionHealth({ adapter: state.adapter, installationType: state.installationType,
      targetRoot: state.installRoot, transport: transportForTarget(target), policy: policy?.runtimes[state.adapter.name] });
    if (doctorOptions.qualityReceipt) {
      const receiptTransport = qualityStorage.transport;
      if (receiptTransport.kind === "local-run-as" || !receiptTransport.instructionHealthState) throw new Error("Private instruction state writes are unsupported by this target transport.");
      const input = JSON.parse(await readFile(resolve(doctorOptions.qualityReceipt), "utf8"));
      const assessment = evaluateInstructionQuality(input, instructionQualityContext(health, state.targetFingerprint), policy?.quality?.maxAgeDays ?? 30);
      if (!assessment.receipt || ["invalid", "wrong-target", "changed"].includes(assessment.status)) throw new Error(assessment.warning ?? "Invalid external instruction assessment.");
    }
    const anticipatedPaths = [];
    const root = join(state.installRoot, ".agentwheel");
    if (doctorOptions.qualityReceipt) anticipatedPaths.push(instructionQualityReceiptPath(qualityStorage.stateRoot, instructionQualityContext(health, state.targetFingerprint)));
    if (doctorOptions.remediate && policy?.remediation) for (const source of policy.remediation.sources) {
      try {
        const proposal = await proposeInstructionRemediation(policy.remediation, source);
        anticipatedPaths.push(instructionRemediationIntentPath(root, state.targetFingerprint, source, proposal.afterHash));
      } catch { /* Missing sources remain visible proposals in the action report. */ }
    }
    return { workspaceRoot: target.workspaceRoot, anticipatedPaths, requiresDeclarativeRepositoryDelta: false };
  }
  if (path === "fleet register") {
    return { workspaceRoot: homedir(), anticipatedPaths: [globalWorkspaceConfigPath()] };
  }
  if (path === "codex-subagents") {
    const scope = await resolveWorkspaceScope({ fleet: options.fleet });
    return { workspaceRoot: scope.root, anticipatedPaths: [], requireCleanWorkingTree: true };
  }
  if (path === "fleet normalize") {
    const destinationFleet = String(command.args[0] ?? "");
    const scope = await resolveWorkspaceScope({ fleet: destinationFleet });
    const sourceRoot = options.from === "user"
      ? homedir()
      : options.from?.startsWith("fleet:")
        ? (await resolveWorkspaceScope({ fleet: options.from.slice("fleet:".length) })).root
        : undefined;
    if (!sourceRoot) throw new Error("Fleet normalization requires --from user or --from fleet:<id>.");
    return {
      workspaceRoot: scope.root,
      anticipatedPaths: [workspaceConfigPath(scope.root), workspaceConfigPath(sourceRoot)],
      additionalWorkspaceRoots: [sourceRoot],
      requireCleanWorkingTree: true,
    };
  }
  if (path === "init") {
    const targetRoot = normalizeTargetRoot(options.targetRoot ?? process.cwd());
    const workspaceRoot = await findExistingWorkspaceRoot(targetRoot) ?? targetRoot;
    const kind = String(command.args[0] ?? "workspace");
    return {
      workspaceRoot,
      anticipatedPaths: kind === "package"
        ? [join(targetRoot, "openpack.json"), join(targetRoot, "instructions", "AGENTS.md")]
        : [workspaceConfigPath(targetRoot)],
    };
  }
  if (path === "package migrate") {
    const packageRoot = normalizeTargetRoot(String(command.args[0] ?? "."));
    return {
      workspaceRoot: await findExistingWorkspaceRoot(packageRoot) ?? packageRoot,
      anticipatedPaths: ["agentwheel.json", "agentwheel.jsonc", "openpack.json", "openpack.jsonc"]
        .map((name) => join(packageRoot, name)),
    };
  }

  const source = typeof command.args[0] === "string" ? command.args[0] : undefined;
  const normalized = normalizeRuntimeScopeOptions(options, {
    defaultUser: (path === "install" || path === "sync") && shouldDefaultUserInstall(source, options),
  });
  const contextOnly = path === "cache prune";
  const workspaceRoot = contextOnly
    ? await workspaceContextRootFromOptions(normalized)
    : await workspaceRootFromOptions(normalized);
  const anticipatedPaths: string[] = [];
  if (path === "add" || path === "pin") anticipatedPaths.push(workspaceConfigPath(workspaceRoot));
  if (path === "remember" && options.runtime) {
    anticipatedPaths.push(join(workspaceRoot, ".agentwheel", "overlays", options.runtime, "instructions.local.md"));
  }
  if (path === "uninstall" && source) anticipatedPaths.push(workspaceConfigPath(workspaceRoot));
  return {
    workspaceRoot,
    anticipatedPaths,
    requireCleanWorkingTree: requiresCleanMutationPreflight(path),

  };
}

function commandPath(command: Command): string {
  const names: string[] = [];
  let current: Command | null = command;
  while (current && current !== program) {
    names.unshift(current.name());
    current = current.parent;
  }
  return names.join(" ");
}

function printMutationReceiptSummary(receipt: MutationReceipt): void {
  console.log(`${receipt.operationId}\t${receipt.status}\t${receipt.commandName}\t${receipt.updatedAt}`);
}

function printMutationReceipt(receipt: MutationReceipt): void {
  printMutationReceiptSummary(receipt);
  console.log(`Reason: ${receipt.reason}`);
  console.log(`Repository: ${receipt.repositoryRoot ?? "none"}`);
  console.log(`Expected HEAD: ${receipt.expectedHead ?? "none"}`);
  console.log(`Paths: ${receipt.paths.length === 0 ? "none" : receipt.paths.map((entry) => entry.path).join(", ")}`);
  if (receipt.providerResponse && "productCommitSha" in receipt.providerResponse && receipt.providerResponse.productCommitSha) {
    console.log(`Product commit: ${receipt.providerResponse.productCommitSha}`);
  }
  for (const pin of receipt.concurrentPinAcceptances ?? []) {
    console.log(`Concurrent pin accepted: ${pin.commitSha} ${pin.path} (${pin.acceptedAt})`);
  }
  for (const line of mutationHandoffLines(receipt)) console.log(line);
  if (receipt.error) console.log(`Error: ${receipt.error}`);
}

function mutationHandoffLines(receipt: MutationReceipt): string[] {
  const response = receipt.providerResponse;
  if (!response || !("published" in response) || response.published !== false
    || !(response.draftStackId || response.draftBranch || response.draftTipSha || response.controlCommitSha)) return [];
  return [
    `Ownership record: owned-but-unpublished (provider=${response.providerId}, published=false).`,
    `Draft stack: ${response.draftStackId ?? "none"}`,
    `Draft branch: ${response.draftBranch ?? "none"}`,
    `Draft tip: ${response.draftTipSha ?? "none"}`,
    `Control commit: ${response.controlCommitSha ?? "none"}`,
    `Read-only inspection: agentwheel mutation show ${receipt.operationId}`,
    `Publication: not performed. Agentwheel exposes no publication command; use provider '${response.providerId}' documentation only after separate authorization.`,
    "Active-active note: a fresh provider check may intentionally block while this ownership remains unresolved.",
  ];
}

async function main(): Promise<void> {
  await maybeCheckForUpdate({
    currentVersion: CLI_VERSION,
    argv: process.argv,
    env: process.env,
    isTTY: process.stderr.isTTY === true,
  });
  await withMaintenanceStorageContext(() => program.parseAsync());
}

try {
  await main();
} catch (error: unknown) {
  if (activeMutation) {
    await activeMutation.fail(error).catch(() => undefined);
    activeMutation = undefined;
  }
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
