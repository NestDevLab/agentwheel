import { instructionQualityPolicySchema } from "../instruction-health/quality.js";
import { remoteLinkPolicySchema } from "../instruction-health/diagnostics.js";
import { instructionRemediationPolicySchema } from "../instruction-health/remediation.js";
import { workspaceStorageRoot } from "./maintenance-storage.js";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { artifactTypeSchema } from "./artifact.js";
import { installationTypeSchema } from "./adapter.js";
import { pathExists, writeJsonAtomic } from "../utils/fs.js";
import { isSupportedVersionRange } from "../resolve/semver.js";
import { mutationPolicySchema } from "./mutation.js";
import { declareMutationPath } from "../mutation/declarations.js";
import { listAdapters } from "../adapters/index.js";
import { normalizeArtifactSelectors } from "./selection.js";

const artifactSelectorListSchema = z.array(z.string().min(1));
export const CURRENT_WORKSPACE_SCHEMA_VERSION = 4 as const;

export const workspaceSelectionImportSchema = z.object({
  export: z.string().min(1),
  add: artifactSelectorListSchema.optional(),
  exclude: artifactSelectorListSchema.optional(),
}).strict();

export const workspaceSelectionExportSchema = z.object({
  extends: z.string().min(1).optional(),
  select: artifactSelectorListSchema.optional(),
  add: artifactSelectorListSchema.optional(),
  exclude: artifactSelectorListSchema.optional(),
}).strict().superRefine((selection, ctx) => {
  if (selection.extends && selection.select) {
    ctx.addIssue({
      code: "custom",
      path: ["select"],
      message: "Selection exports may use either select or extends, not both.",
    });
  }
  if (!selection.extends && !selection.select) {
    ctx.addIssue({
      code: "custom",
      path: ["select"],
      message: "Selection exports without extends require select.",
    });
  }
});

export const workspaceExportsSchema = z.object({
  selections: z.record(z.string().min(1), workspaceSelectionExportSchema).default({}),
}).strict();

const workspacePackageBaseSchema = z.object({
  name: z.string().min(1),
  source: z.string().min(1),
  driver: z.enum(["local", "git", "skillkit", "vercel-skills", "mcp-registry", "clawhub"]).default("local"),
  adapter: z.string().min(1).default("openclaw"),
  runtimes: z.array(z.string().min(1)).min(1).refine((runtimes) => new Set(runtimes).size === runtimes.length, {
    message: "Package runtimes must be unique.",
  }).transform((runtimes) => [...runtimes].sort()).optional(),
  adapterConfig: z.string().min(1).optional(),
  adapterModule: z.string().min(1).optional(),
  adapterCodeHash: z.string().min(16).optional(),
  installationType: installationTypeSchema.optional(),
  mode: z.enum(["pinned", "tracking"]).default("pinned"),
  version: z.string().min(1).refine(isSupportedVersionRange, {
    message: "Version policy must be an exact semver, ~range, ^range, comparator range, or *",
  }).optional(),
  requestedRef: z.string().min(1).optional(),
  select: z.array(z.string().min(1)).optional(),
  skills: z.array(z.string().min(1)).optional(),
  withSuggestions: z.boolean().optional(),
  suggestions: z.array(z.string().min(1)).optional(),
  aliases: z.record(z.string(), z.string().min(1)).optional(),
  overrides: z.array(z.string().min(1)).optional(),
});

export const workspacePackageSchema = workspacePackageBaseSchema.extend({
  selection: workspaceSelectionImportSchema.optional(),
}).superRefine((pkg, ctx) => {
  if (pkg.selection && (pkg.select !== undefined || pkg.skills !== undefined)) {
    ctx.addIssue({
      code: "custom",
      path: ["selection"],
      message: "Packages may use either selection or select/skills, not both.",
    });
  }
});

const workspacePackageV1Schema = workspacePackageBaseSchema.extend({
  selection: z.never().optional(),
});

const commandSchema = z.array(z.string().min(1)).min(1);
const commandListSchema = z.array(commandSchema).min(1).optional();
const installStateKeySchema = z.string().min(1).regex(/^[a-z0-9][a-z0-9._-]*$/i);
export const fleetIdSchema = z.string().min(1).regex(/^[a-z0-9][a-z0-9._-]*$/i);

export const registeredFleetSchema = z.object({
  root: z.string().min(1),
  requiredPackages: z.array(z.string().min(1)).min(1),
}).strict().superRefine((fleet, ctx) => {
  if (new Set(fleet.requiredPackages).size !== fleet.requiredPackages.length) {
    ctx.addIssue({ code: "custom", path: ["requiredPackages"], message: "Required fleet packages must be unique." });
  }
});

export const workspaceProfileRuntimeSchema = z.object({
  agent: z.string().min(1).optional(),
  adapter: z.string().min(1).default("openclaw"),
  adapterConfig: z.string().min(1).optional(),
  adapterModule: z.string().min(1).optional(),
  installationType: installationTypeSchema.optional(),
  stateKey: installStateKeySchema.optional(),
  targetRoot: z.string().min(1).optional(),
  executePlugins: z.boolean().optional(),
  reloadRuntimes: z.boolean().optional(),
  reloadCommands: commandListSchema,
});

export const workspaceProfileMemberSchema = z.object({
  id: z.string().min(1).regex(/^[a-z0-9][a-z0-9._-]*$/i),
  workspace: z.string().min(1),
  profile: z.string().min(1),
  fleet: fleetIdSchema.optional(),
  transport: z.enum(["local", "ssh"]).default("local"),
  host: z.string().min(1).optional(),
  user: z.string().min(1).optional(),
  port: z.number().int().positive().optional(),
  identityFile: z.string().min(1).optional(),
  refreshTtlSeconds: z.number().int().positive().optional(),
}).strict().superRefine((member, ctx) => {
  if (member.transport === "ssh" && !member.host) {
    ctx.addIssue({ code: "custom", path: ["host"], message: "SSH profile members require host" });
  }
  if (member.transport === "ssh" && !member.workspace.startsWith("/")) {
    ctx.addIssue({ code: "custom", path: ["workspace"], message: "SSH profile member workspaces must be absolute" });
  }
});

const workspaceLeafProfileSchema = z.object({
  runtimes: z.array(workspaceProfileRuntimeSchema).min(1),
  members: z.never().optional(),
}).strict();

const workspaceCompositeProfileSchema = z.object({
  members: z.array(workspaceProfileMemberSchema).min(1),
  runtimes: z.never().optional(),
  refreshTtlSeconds: z.number().int().positive().default(86_400),
}).strict().superRefine((profile, ctx) => {
  const seen = new Set<string>();
  for (const [index, member] of profile.members.entries()) {
    if (seen.has(member.id)) {
      ctx.addIssue({ code: "custom", path: ["members", index, "id"], message: "Composite profile member ids must be unique" });
    }
    seen.add(member.id);
  }
});

export const workspaceProfileSchema = z.union([
  workspaceLeafProfileSchema,
  workspaceCompositeProfileSchema,
]);

export const workspaceRegistrySchema = z.object({
  sources: z.array(z.string().min(1)).optional(),
  ttlSeconds: z.number().int().positive().optional(),
}).default({});

export const workspaceTrustSchema = z.object({
  allow: z.array(z.string().min(1)).optional(),
  acceptedSources: z.array(z.string().min(1)).optional(),
  denyArtifactTypes: z.array(artifactTypeSchema).optional(),
  requireReviewForTransitive: z.boolean().optional(),
}).default({});

export const workspaceAgentSchema = z.object({
  adapter: z.string().min(1),
  adapterConfig: z.string().min(1).optional(),
  adapterModule: z.string().min(1).optional(),
  root: z.string().min(1),
  installationType: installationTypeSchema.optional(),
  stateKey: installStateKeySchema.optional(),
  transport: z.enum(["local", "ssh", "local-run-as"]).default("local"),
  runAs: z.string().regex(/^[a-z_][a-z0-9_-]*[$]?$/i).optional(),
  host: z.string().min(1).optional(),
  user: z.string().min(1).optional(),
  port: z.number().int().positive().optional(),
  identityFile: z.string().min(1).optional(),
  reloadCommands: commandListSchema,
}).superRefine((agent, ctx) => {
  if (agent.transport === "local-run-as") {
    if (!agent.runAs) ctx.addIssue({ code: "custom", path: ["runAs"], message: "Local run-as agents require runAs" });
    if (agent.runAs === "root") ctx.addIssue({ code: "custom", path: ["runAs"], message: "Local run-as cannot target root" });
    for (const key of ["host", "user", "port", "identityFile"] as const) {
      if (agent[key] !== undefined) ctx.addIssue({ code: "custom", path: [key], message: `Local run-as agents cannot set ${key}` });
    }
    if (!agent.root.startsWith("/") || resolve(agent.root) !== agent.root) {
      ctx.addIssue({ code: "custom", path: ["root"], message: "Local run-as root must be an absolute normalized path" });
    }
  } else if (agent.runAs !== undefined) {
    ctx.addIssue({ code: "custom", path: ["runAs"], message: "runAs requires local-run-as transport" });
  }
  if (agent.transport === "ssh" && !agent.host) {
    ctx.addIssue({
      code: "custom",
      path: ["host"],
      message: "SSH agents require host",
    });
  }
});

export function instructionBudgetLimits(policy: { maxBytes?: number; warningBytes?: number; blockingBytes?: number } | undefined) {
  return {
    warningBytes: policy?.warningBytes ?? policy?.maxBytes,
    blockingBytes: policy?.blockingBytes ?? policy?.maxBytes,
  };
}

export const instructionBudgetSchema = z.object({
  mode: z.enum(["off", "warn", "block"]).default("warn"),
  maxBytes: z.number().int().positive().optional(),
  warningBytes: z.number().int().positive().optional(),
  blockingBytes: z.number().int().positive().optional(),
}).strict().superRefine((policy, ctx) => {
  const limits = instructionBudgetLimits(policy);
  if (policy.mode === "warn" && limits.warningBytes === undefined) {
    ctx.addIssue({ code: "custom", path: ["warningBytes"], message: "Warn mode requires warningBytes or maxBytes." });
  }
  if (policy.mode === "block" && limits.blockingBytes === undefined) {
    ctx.addIssue({ code: "custom", path: ["blockingBytes"], message: "Block mode requires blockingBytes or maxBytes." });
  }
  if (limits.warningBytes !== undefined && limits.blockingBytes !== undefined && limits.warningBytes > limits.blockingBytes) {
    ctx.addIssue({ code: "custom", path: ["warningBytes"], message: "The warning threshold must not exceed the blocking threshold." });
  }
});
export const instructionHealthPolicySchema = z.object({
  runtimes: z.record(z.string().min(1), instructionBudgetSchema).default({}),
  diagnostics: z.object({ remoteLinks: remoteLinkPolicySchema.optional() }).strict().optional(),
  quality: instructionQualityPolicySchema.optional(),
  remediation: instructionRemediationPolicySchema.optional(),
}).strict();
export type InstructionHealthPolicy = z.infer<typeof instructionHealthPolicySchema>;
export type InstructionBudget = z.infer<typeof instructionBudgetSchema>;

const workspaceConfigBaseSchema = z.object({
  bootstrapSkills: z.boolean().optional(),
  registry: workspaceRegistrySchema,
  trust: workspaceTrustSchema,
  profiles: z.record(z.string(), workspaceProfileSchema).default({}),
  agents: z.record(z.string(), workspaceAgentSchema).default({}),
});

const workspaceConfigV1Schema = workspaceConfigBaseSchema.extend({
  schemaVersion: z.literal(1),
  packages: z.array(workspacePackageV1Schema).default([]),
  exports: z.never().optional(),
}).strict();

const workspaceConfigV2Schema = workspaceConfigBaseSchema.extend({
  schemaVersion: z.literal(2),
  packages: z.array(workspacePackageSchema).default([]),
  exports: workspaceExportsSchema.default({ selections: {} }),
}).strict();

const workspaceConfigV3Schema = workspaceConfigBaseSchema.extend({
  schemaVersion: z.literal(3),
  packages: z.array(workspacePackageSchema).default([]),
  exports: workspaceExportsSchema.default({ selections: {} }),
  fleetId: fleetIdSchema.optional(),
  fleets: z.record(fleetIdSchema, registeredFleetSchema).default({}),
}).strict();

const workspaceConfigV4Schema = workspaceConfigBaseSchema.extend({
  schemaVersion: z.literal(CURRENT_WORKSPACE_SCHEMA_VERSION),
  packages: z.array(workspacePackageSchema).default([]),
  exports: workspaceExportsSchema.default({ selections: {} }),
  fleetId: fleetIdSchema.optional(),
  fleets: z.record(fleetIdSchema, registeredFleetSchema).default({}),
  mutationPolicy: mutationPolicySchema.optional(),
  instructionHealth: instructionHealthPolicySchema.optional(),
}).strict();

export const workspaceConfigSchema = z.discriminatedUnion("schemaVersion", [
  workspaceConfigV1Schema,
  workspaceConfigV2Schema,
  workspaceConfigV3Schema,
  workspaceConfigV4Schema,
]).superRefine((config, ctx) => {
  const known = new Set([
    ...listAdapters().map((adapter) => adapter.name),
    ...Object.values(config.agents).map((agent) => agent.adapter),
    ...Object.values(config.profiles).flatMap((profile) => "runtimes" in profile && profile.runtimes
      ? profile.runtimes.map((runtime) => runtime.agent
        ? config.agents[runtime.agent]?.adapter ?? runtime.adapter
        : runtime.adapter)
      : []),
  ]);
  for (const [index, pkg] of config.packages.entries()) {
    for (const [runtimeIndex, runtime] of (pkg.runtimes ?? []).entries()) {
      if (!known.has(runtime)) ctx.addIssue({
        code: "custom", path: ["packages", index, "runtimes", runtimeIndex],
        message: `Unknown package runtime adapter '${runtime}'. Use a built-in adapter or an adapter declared by an agent/profile runtime.`,
      });
    }
  }
});

export type WorkspacePackage = z.infer<typeof workspacePackageSchema>;
export type WorkspaceSelectionImport = z.infer<typeof workspaceSelectionImportSchema>;
export type WorkspaceSelectionExport = z.infer<typeof workspaceSelectionExportSchema>;
export type WorkspaceExports = z.infer<typeof workspaceExportsSchema>;
export type WorkspaceTrust = z.infer<typeof workspaceTrustSchema>;
export type WorkspaceConfigInput = z.input<typeof workspaceConfigSchema>;
export type WorkspaceProfileRuntime = z.infer<typeof workspaceProfileRuntimeSchema>;
export type WorkspaceProfileMember = z.infer<typeof workspaceProfileMemberSchema>;
export type WorkspaceProfile = z.infer<typeof workspaceProfileSchema>;
export type WorkspaceAgent = z.infer<typeof workspaceAgentSchema>;
export type RegisteredFleet = z.infer<typeof registeredFleetSchema>;
export type WorkspaceConfig = z.infer<typeof workspaceConfigSchema>;

export function packagesForTarget<T extends Pick<WorkspacePackage, "runtimes">>(
  packages: T[],
  target: { adapter: string },
  targetForPackage?: (pkg: T) => { adapter: string },
): T[] {
  return packages.filter((pkg) => !pkg.runtimes || pkg.runtimes.includes((targetForPackage?.(pkg) ?? target).adapter));
}
export type FleetWorkspaceConfig = Extract<WorkspaceConfig, { schemaVersion: 3 | 4 }>;

export function supportsFleetConfig(config: WorkspaceConfig): config is FleetWorkspaceConfig {
  return config.schemaVersion === 3 || config.schemaVersion === 4;
}

export function workspaceConfigPath(workspaceRoot: string): string {
  return join(workspaceStorageRoot(workspaceRoot), ".agentwheel", "config.json");
}

export async function readWorkspaceConfig(workspaceRoot: string): Promise<WorkspaceConfig> {
  const path = workspaceConfigPath(workspaceRoot);
  if (!(await pathExists(path))) return emptyWorkspaceConfig();
  return workspaceConfigSchema.parse(JSON.parse(await readFile(path, "utf8")));
}

export async function writeWorkspaceConfig(workspaceRoot: string, config: WorkspaceConfigInput): Promise<void> {
  const path = workspaceConfigPath(workspaceRoot);
  declareMutationPath(path);
  await writeJsonAtomic(path, workspaceConfigSchema.parse(config));
}

export async function pinConfiguredPackages(
  workspaceRoot: string,
  input: unknown,
  options: { dryRun?: boolean; replacePackages?: boolean; beforeWrite?: (proposed: WorkspaceConfigInput) => Promise<void> } = {},
): Promise<WorkspaceConfigInput> {
  if (options.replacePackages) {
    const packages = z.array(workspacePackageSchema).parse(input);
    if (new Set(packages.map((pkg) => pkg.name)).size !== packages.length) {
      throw new Error("Package declarations require unique aliases.");
    }
    const path = workspaceConfigPath(workspaceRoot);
    const config = JSON.parse(await readFile(path, "utf8")) as WorkspaceConfigInput;
    workspaceConfigSchema.parse(config);
    // Preserve the authored entries, including absent defaults and extension fields.
    config.packages = input as WorkspaceConfigInput["packages"];
    workspaceConfigSchema.parse(config);
    await options.beforeWrite?.(config);
    if (!options.dryRun) {
      declareMutationPath(path);
      await writeJsonAtomic(path, config);
    }
    return config;
  }
  const pins = z.array(z.object({
    alias: z.string().min(1),
    commit: z.string().regex(/^[a-f0-9]{40}$/i, "Pin requires an exact 40-hex commit SHA."),
    select: z.array(z.string().min(1)).min(1).optional(),
  }).strict()).min(1).parse(input).map((pin) => {
    const select = pin.select === undefined ? undefined : normalizeArtifactSelectors(pin.select);
    if (pin.select !== undefined && !select?.length) throw new Error("Explicit pin selection must not be empty.");
    return { ...pin, select };
  });
  if (new Set(pins.map((pin) => pin.alias)).size !== pins.length) {
    throw new Error("Pin requires unique configured aliases.");
  }
  const path = workspaceConfigPath(workspaceRoot);
  const config = JSON.parse(await readFile(path, "utf8")) as WorkspaceConfigInput;
  workspaceConfigSchema.parse(config);
  const updates = pins.map(({ alias, commit, select }) => {
    const matches = (config.packages ?? []).filter((pkg) => pkg.name === alias);
    if (matches.length !== 1) {
      throw new Error(matches.length === 0 ? `Configured package alias not found: ${alias}` : `Ambiguous configured package alias: ${alias}`);
    }
    const pkg = matches[0];
    if (pkg.mode === "tracking") throw new Error(`Configured package ${alias} is tracking; pin requires pinned mode.`);
    return { pkg, requestedRef: commit, select };
  });
  for (const { pkg, requestedRef, select } of updates) {
    pkg.requestedRef = requestedRef;
    if (select !== undefined) {
      pkg.select = select;
      delete pkg.skills;
      delete pkg.selection;
    }
  }
  // Validate without serializing the parsed result: defaults, package extension
  // fields and unrelated entries must survive this field-only source mutation.
  workspaceConfigSchema.parse(config);
  await options.beforeWrite?.(config);
  if (!options.dryRun) {
    declareMutationPath(path);
    await writeJsonAtomic(path, config);
  }
  return config;
}

export function upsertPackage(config: WorkspaceConfigInput, entry: WorkspacePackage): WorkspaceConfig {
  const parsed = workspaceConfigSchema.parse(config);
  const packages = parsed.packages.filter((candidate) => candidate.name !== entry.name);
  packages.push(entry);
  packages.sort((a, b) => a.name.localeCompare(b.name));
  return workspaceConfigSchema.parse({ ...parsed, packages });
}

export interface WorkspaceMergeOptions {
  globalRoot?: string;
}

export function globalWorkspaceConfigPath(globalRoot = homedir()): string {
  return join(globalRoot, ".agentwheel", "config.json");
}

export async function findWorkspaceRoot(start = process.cwd()): Promise<string> {
  let current = resolve(start);
  while (true) {
    if (await pathExists(workspaceConfigPath(current))) return current;
    const parent = dirname(current);
    if (parent === current) return resolve(start);
    current = parent;
  }
}

export async function findExistingWorkspaceRoot(start = process.cwd()): Promise<string | undefined> {
  let current = resolve(start);
  while (true) {
    if (await pathExists(workspaceConfigPath(current))) return current;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

export async function readMergedWorkspaceConfig(projectRoot: string, options: WorkspaceMergeOptions = {}): Promise<WorkspaceConfig> {
  const global = await readConfigPath(globalWorkspaceConfigPath(options.globalRoot));
  const project = await readWorkspaceConfig(projectRoot);
  return mergeWorkspaceConfig(global, project);
}

export function mergeWorkspaceConfig(global: WorkspaceConfig, project: WorkspaceConfig): WorkspaceConfig {
  const schemaVersion = project.schemaVersion;
  const exports = project.schemaVersion >= 2 ? project.exports : undefined;
  return workspaceConfigSchema.parse({
    schemaVersion,
    packages: project.packages,
    bootstrapSkills: project.bootstrapSkills,
    registry: {
      ...global.registry,
      ...project.registry,
      sources: project.registry.sources ?? global.registry.sources,
      ttlSeconds: project.registry.ttlSeconds ?? global.registry.ttlSeconds,
    },
    trust: mergeWorkspaceTrust(global.trust, project.trust),
    profiles: project.profiles,
    agents: project.agents,
    ...(exports ? { exports } : {}),
    ...(supportsFleetConfig(project) ? { fleetId: project.fleetId, fleets: project.fleets } : {}),
    ...(project.schemaVersion === 4 ? { mutationPolicy: project.mutationPolicy, instructionHealth: { ...(global.schemaVersion === 4 ? global.instructionHealth : {}), ...project.instructionHealth, runtimes: { ...(global.schemaVersion === 4 ? global.instructionHealth?.runtimes : {}), ...project.instructionHealth?.runtimes } } } : {}),
  });
}

export function resolveConfigPath(path: string, baseRoot: string): string {
  if (path.startsWith("~/")) return resolve(homedir(), path.slice(2));
  if (path === "~") return homedir();
  return path.startsWith("/") ? resolve(path) : resolve(baseRoot, path);
}

function emptyWorkspaceConfig(): WorkspaceConfig {
  return { schemaVersion: 1, packages: [], registry: {}, trust: {}, profiles: {}, agents: {} };
}

export function isCompositeWorkspaceProfile(profile: WorkspaceProfile): profile is Extract<WorkspaceProfile, { members: WorkspaceProfileMember[] }> {
  return "members" in profile && Array.isArray(profile.members);
}

async function readConfigPath(path: string): Promise<WorkspaceConfig> {
  if (!(await pathExists(path))) return emptyWorkspaceConfig();
  return workspaceConfigSchema.parse(JSON.parse(await readFile(path, "utf8")));
}

function mergeWorkspaceTrust(global: WorkspaceTrust | undefined, project: WorkspaceTrust | undefined): WorkspaceTrust {
  return {
    allow: sortedUnique([...(global?.allow ?? []), ...(project?.allow ?? [])]),
    acceptedSources: sortedUnique([...(global?.acceptedSources ?? []), ...(project?.acceptedSources ?? [])]),
    denyArtifactTypes: sortedUnique([...(global?.denyArtifactTypes ?? []), ...(project?.denyArtifactTypes ?? [])]) as WorkspaceTrust["denyArtifactTypes"],
    requireReviewForTransitive: project?.requireReviewForTransitive ?? global?.requireReviewForTransitive,
  };
}

function sortedUnique(values: string[]): string[] {
  return [...new Set(values)].sort((a, b) => a.localeCompare(b));
}
