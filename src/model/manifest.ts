import { z } from "zod";
import { immutableCacheIdentitySchema } from "./cache-identity.js";
import { artifactFormatSchema, artifactTypeSchema, composedFromEntrySchema, fileKindSchema } from "./artifact.js";
import { defaultInstallationType, installationTypeSchema } from "./adapter.js";

type MergeValue = null | boolean | number | string | MergeValue[] | { [key: string]: MergeValue };
const mergeValueSchema: z.ZodType<MergeValue> = z.lazy(() => z.union([
  z.null(), z.boolean(), z.number(), z.string(), z.array(mergeValueSchema), z.record(z.string(), mergeValueSchema),
]));
const mergeRemovalSchema: z.ZodType<Record<string, MergeValue>> = z.record(z.string(), mergeValueSchema);

export const dependencyRoleSchema = z.enum(["root", "direct", "transitive", "fragment"]);
export type DependencyRole = z.infer<typeof dependencyRoleSchema>;
export const legacyUnownedWorkspaceOwner = "legacy:unowned";
export const CURRENT_INSTALL_MANIFEST_VERSION = 2 as const;
export const CURRENT_SOURCE_LOCK_VERSION = 1 as const;

export const semanticPluginSpecSchema = z.object({
  runtime: z.enum(["openclaw", "claude", "codex", "copilot", "hermes"]),
  pluginName: z.string().min(1),
  marketplaceName: z.string().min(1).optional(),
  stateRoot: z.string().min(1).optional(),
  installCommands: z.array(z.array(z.string()).min(1)).min(1),
  uninstallCommands: z.array(z.array(z.string()).min(1)).min(1),
  enableCommands: z.array(z.array(z.string()).min(1)).optional(),
  disableCommands: z.array(z.array(z.string()).min(1)).optional(),
});

export const manifestEntryV1Schema = z.object({
  path: z.string().min(1),
  artifactType: artifactTypeSchema,
  artifactName: z.string().min(1),
  kind: fileKindSchema,
  hash: z.string().min(16),
  sourceHash: z.string().min(16),
  updatedAt: z.string().datetime(),
  channel: z.enum(["managed", "overlay", "addition", "override", "ejected"]).default("managed"),
  packageName: z.string().min(1).optional(),
  semanticCommand: z.array(z.string()).optional(),
  semanticPlugin: semanticPluginSpecSchema.optional(),
  executed: z.boolean().optional(),
  mergeStrategy: z.enum(["json-deep", "openclaw-json-deep", "openclaw-json-keys", "yaml-deep", "codex-toml-mcp"]).optional(),
  mergeRemoval: mergeRemovalSchema.optional(),
  mergeCreatedDestination: z.boolean().optional(),
  jsonSettings: z.object({
    written: mergeRemovalSchema,
    createdParents: z.array(z.array(z.string().min(1)).min(1)),
  }).optional(),
  keyOwnership: z.array(z.object({
    path: z.array(z.string().min(1)).min(1),
    value: mergeValueSchema,
    previous: mergeValueSchema.optional(),
    createdParents: z.array(z.number().int().positive()),
  })).optional(),
  keyMigration: z.object({
    legacyEntryDigest: z.string().regex(/^[a-f0-9]{64}$/),
    historicalSourceHash: z.string().regex(/^[a-f0-9]{64}$/),
    planDigest: z.string().regex(/^[a-f0-9]{64}$/),
    legacyRemoval: mergeRemovalSchema.optional(),
    releasedPaths: z.array(z.array(z.string().min(1)).min(1)),
    handoffs: z.array(z.object({
      path: z.array(z.string().min(1)).min(1),
      stateKey: z.string().min(1),
      workspaceOwner: z.string().min(1),
    })).optional(),
    rehome: z.object({
      previousWorkspaceOwner: z.string().min(1),
      workspaceOwner: z.string().min(1),
      agentName: z.string().min(1),
      sourceHash: z.string().regex(/^[a-f0-9]{64}$/),
      graphDigest: z.string().regex(/^[a-f0-9]{64}$/),
      graphNodeId: z.string().min(1),
      logicalSelector: z.string().min(1),
    }).optional(),
  }).optional(),
  mode: z.enum(["managed-block"]).optional(),
  composedFrom: z.array(composedFromEntrySchema).optional(),
});

export const manifestEntrySchema = manifestEntryV1Schema.extend({
  installName: z.string().min(1),
  logicalSelector: z.string().min(1).optional(),
  graphNodeId: z.string().min(1).optional(),
  dependencyRole: dependencyRoleSchema.default("root"),
  owners: z.array(z.string().min(1)).min(1),
  refCount: z.number().int().positive(),
  workspaceOwner: z.string().min(1).default(legacyUnownedWorkspaceOwner),
  graphLockDigest: z.string().min(1).optional(),
}).refine((entry) => (entry.keyOwnership !== undefined) === (entry.mergeStrategy === "openclaw-json-keys")
  && (!entry.keyMigration || entry.keyOwnership !== undefined)
  && (!entry.keyOwnership || (entry.kind === "file"
    && (entry.artifactType === "settings" || (entry.artifactType === "mcp" && entry.keyMigration !== undefined))
    && (entry.keyOwnership.length > 0 || entry.keyMigration !== undefined)
    && entry.path === ".openclaw/openclaw.json" && !entry.mergeRemoval && !entry.mergeCreatedDestination)),
{ message: "Invalid OpenClaw key ownership entry" }).transform((entry) => {
  const owners = [...new Set(entry.owners)].sort();
  return {
    ...entry,
    owners,
    refCount: owners.length,
  };
});

export const installManifestV1Schema = z.object({
  version: z.literal(1),
  adapter: z.string().min(1),
  targetRoot: z.string().min(1),
  generatedAt: z.string().datetime(),
  adapterCode: z.object({
    modulePath: z.string().min(1),
    hash: z.string().min(16),
  }).optional(),
  entries: z.array(manifestEntryV1Schema),
}).transform((manifest) => ({
  ...manifest,
  legacy: true as const,
}));

export const installManifestV2Schema = z.object({
  version: z.literal(CURRENT_INSTALL_MANIFEST_VERSION),
  adapter: z.string().min(1),
  installationType: installationTypeSchema.default(defaultInstallationType),
  stateKey: z.string().min(1).optional(),
  targetRoot: z.string().min(1),
  generatedAt: z.string().datetime(),
  revision: z.string().min(16),
  adapterCode: z.object({
    modulePath: z.string().min(1),
    hash: z.string().min(16),
  }).optional(),
  entries: z.array(manifestEntrySchema),
}).transform((manifest) => ({
  ...manifest,
  legacy: false as const,
}));

export const installManifestSchema = z.union([installManifestV2Schema, installManifestV1Schema]);

export const sourceLockSchema = z.object({
  version: z.literal(CURRENT_SOURCE_LOCK_VERSION),
  driver: z.string().min(1),
  source: z.string().min(1),
  resolvedPath: z.string().min(1),
  packageName: z.string().min(1).optional(),
  packageVersion: z.string().min(1).optional(),
  mode: z.enum(["pinned", "tracking"]).default("pinned"),
  requestedRef: z.string().min(1).optional(),
  resolvedCommit: z.string().min(1).optional(),
  cacheIdentity: immutableCacheIdentitySchema.optional(),
  sourceHash: z.string().min(16).optional(),
  generatedAt: z.string().datetime(),
  artifacts: z.array(
    z.object({
      type: artifactTypeSchema,
      name: z.string().min(1),
      relativePath: z.string().min(1),
      kind: fileKindSchema,
      hash: z.string().min(16),
      format: artifactFormatSchema.optional(),
      composedFrom: z.array(composedFromEntrySchema).optional(),
    }),
  ),
});

export type InstallManifestEntry = z.infer<typeof manifestEntrySchema>;
export type InstallManifestV1Entry = z.infer<typeof manifestEntryV1Schema>;
export type InstallManifestV2 = z.infer<typeof installManifestV2Schema>;
export type InstallManifestV1 = z.infer<typeof installManifestV1Schema> & { revision: string };
export type InstallManifest = InstallManifestV2 | InstallManifestV1;
export type SourceLock = z.infer<typeof sourceLockSchema>;
