import { z } from "zod";

export const artifactTypeSchema = z.enum([
  "instructions",
  "rules",
  "skills",
  "commands",
  "subagents",
  "mcp",
  "hooks",
  "settings",
  "plugins",
  "fragments",
]);

export type ArtifactType = z.infer<typeof artifactTypeSchema>;

export const fileKindSchema = z.enum(["file", "dir"]);
export type FileKind = z.infer<typeof fileKindSchema>;

export const artifactFormatSchema = z
  .string()
  .min(1)
  .regex(/^[a-z0-9][a-z0-9._-]*$/i, "artifact format must be a stable identifier");
export type ArtifactFormat = z.infer<typeof artifactFormatSchema>;

export const packageAssetSchema = z.object({
  from: z.string().min(1),
  into: z.string().min(1),
  include: z.array(z.string().min(1)).optional(),
  mode: z.enum(["preserve", "copy"]).default("preserve"),
});
export type PackageAsset = z.infer<typeof packageAssetSchema>;

export const packageComposeEntrySchema = z.object({
  include: z.string().min(1),
  markers: z.boolean().optional(),
  optional: z.boolean().optional(),
}).strict();
export type PackageComposeEntry = z.infer<typeof packageComposeEntrySchema>;

export const packageCompositionRuleSchema = z.object({
  target: z.string().min(1),
  include: z.string().min(1),
  exclude: z.array(z.string().min(1)).optional(),
  runtimes: z.array(z.string().min(1)).optional(),
  markers: z.boolean().optional(),
}).strict();
export type PackageCompositionRule = z.infer<typeof packageCompositionRuleSchema>;

export const packageSupersedesEntrySchema = z.object({
  package: z.string().min(1),
  selector: z.string().min(1),
  reason: z.string().min(1),
});
export type PackageSupersedesEntry = z.infer<typeof packageSupersedesEntrySchema>;

export const packageItemRequireObjectSchema = z.object({
  selector: z.string().min(1),
  optional: z.boolean().optional(),
  runtimes: z.array(z.string().min(1)).optional(),
}).passthrough();

export const packageItemRequireSchema = z.union([
  z.string().min(1),
  packageItemRequireObjectSchema,
]);
export type PackageItemRequire = z.infer<typeof packageItemRequireSchema>;

export const packageItemSuggestObjectSchema = z.object({
  alias: z.string().min(1),
  select: z.array(z.string().min(1)).optional(),
  optional: z.boolean().optional(),
  runtimes: z.array(z.string().min(1)).optional(),
  reason: z.string().min(1).optional(),
  when: z.string().min(1).optional(),
}).passthrough();

export const packageItemSuggestSchema = z.union([
  z.string().min(1),
  packageItemSuggestObjectSchema,
]);
export type PackageItemSuggest = z.infer<typeof packageItemSuggestSchema>;

export const composedFromEntrySchema = z.object({
  selector: z.string().min(1),
  hash: z.string().min(16),
});
export type ComposedFromEntry = z.infer<typeof composedFromEntrySchema>;

export const jsonSettingsUnsetSchema = z.array(z.string().regex(/^[^.\s]+(?:\.[^.\s]+)*$/u)
  .refine((path) => path.split(".").every((key) => !["__proto__", "prototype", "constructor", "$include"].includes(key)),
    "Unset paths must use safe JSON object keys"))
  .refine((paths) => {
    const ordered = [...paths].sort();
    const seen = new Set<string>();
    for (const path of ordered) {
      if (seen.has(path) || path.split(".").some((_, index, keys) => seen.has(keys.slice(0, index).join(".")))) return false;
      seen.add(path);
    }
    return true;
  }, "Unset paths must be unique and cannot overlap");

export const artifactSchema = z.object({
  type: artifactTypeSchema,
  name: z.string().min(1),
  sourcePath: z.string().min(1),
  stagedPath: z.string().min(1).optional(),
  relativePath: z.string().min(1),
  kind: fileKindSchema,
  hash: z.string().min(16),
  format: artifactFormatSchema.optional(),
  packageName: z.string().min(1).optional(),
  channel: z.enum(["managed", "overlay", "addition", "override", "ejected"]).default("managed"),
  assets: z.array(packageAssetSchema).optional(),
  required: z.boolean().optional(),
  requires: z.array(packageItemRequireSchema).optional(),
  suggests: z.array(packageItemSuggestSchema).optional(),
  compose: z.array(packageComposeEntrySchema).optional(),
  supersedes: z.array(packageSupersedesEntrySchema).optional(),
  runtimes: z.array(z.string().min(1)).optional(),
  composedFrom: z.array(composedFromEntrySchema).optional(),
  unset: jsonSettingsUnsetSchema.optional(),
});

export type Artifact = z.infer<typeof artifactSchema>;
