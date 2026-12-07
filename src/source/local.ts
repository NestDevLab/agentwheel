import { createHash } from "node:crypto";
import { readdir, stat } from "node:fs/promises";
import { basename, join, relative, resolve } from "node:path";
import type { Artifact, ArtifactType, PackageComposeEntry, PackageItemRequire, PackageItemSuggest, PackageSupersedesEntry } from "../model/artifact.js";
import { findPackageManifestPath, readPackageManifest, type PackageManifest, type PackageProvide } from "../model/package.js";
import { hashPath, pathExists } from "../utils/fs.js";
import type { ResolvedSource, ScanFinding, ScanResult, SourceDriver } from "./types.js";

export class LocalSourceDriver implements SourceDriver {
  readonly name = "local";

  async resolve(source: string): Promise<ResolvedSource> {
    const resolvedPath = resolve(source);
    if (!(await pathExists(resolvedPath))) {
      throw new Error(`Local source not found: ${resolvedPath}`);
    }
    const stats = await stat(resolvedPath);
    if (!stats.isDirectory()) {
      throw new Error(`Local source must be a directory: ${resolvedPath}`);
    }
    const manifest = await readPackageManifest(resolvedPath);
    return {
      driver: this.name,
      source,
      resolvedPath,
      packageName: manifest?.name,
      packageVersion: manifest?.version,
      mode: "pinned",
      sourceHash: await hashLocalSource(resolvedPath, manifest),
    };
  }

  async list(resolved: ResolvedSource): Promise<Artifact[]> {
    const manifest = await readPackageManifest(resolved.resolvedPath);
    if (manifest) {
      return listFromManifest(resolved.resolvedPath, manifest.name);
    }

    const artifacts: Artifact[] = [];
    const root = resolved.resolvedPath;
    const instructions = await firstExisting([join(root, "instructions.md"), join(root, "AGENTS.md")]);
    if (instructions) {
      artifacts.push({
        type: "instructions",
        name: basename(instructions),
        sourcePath: instructions,
        relativePath: basename(instructions),
        kind: "file",
        hash: await hashPath(instructions),
        packageName: resolved.packageName,
        channel: "managed",
      });
    }

    const rulesDir = join(root, "rules");
    if (await pathExists(rulesDir)) {
      for (const entry of await sortedDirEntries(rulesDir)) {
        const full = join(rulesDir, entry.name);
        if (entry.isFile()) {
          artifacts.push({
            type: "rules",
            name: entry.name,
            sourcePath: full,
            relativePath: join("rules", entry.name),
            kind: "file",
            hash: await hashPath(full),
            packageName: resolved.packageName,
            channel: "managed",
          });
        }
      }
    }

    const fragmentsDir = join(root, "fragments");
    if (await pathExists(fragmentsDir)) {
      for (const entry of await sortedDirEntries(fragmentsDir)) {
        const full = join(fragmentsDir, entry.name);
        if (entry.isFile()) {
          artifacts.push({
            type: "fragments",
            name: entry.name,
            sourcePath: full,
            relativePath: join("fragments", entry.name),
            kind: "file",
            hash: await hashPath(full),
            packageName: resolved.packageName,
            channel: "managed",
          });
        }
      }
    }

    const skillsDir = join(root, "skills");
    if (await pathExists(skillsDir)) {
      for (const entry of await sortedDirEntries(skillsDir)) {
        const full = join(skillsDir, entry.name);
        if (entry.isDirectory()) {
          artifacts.push({
            type: "skills",
            name: entry.name,
            sourcePath: full,
            relativePath: join("skills", entry.name),
            kind: "dir",
            hash: await hashPath(full),
            packageName: resolved.packageName,
            channel: "managed",
          });
        } else if (entry.isFile() && entry.name.endsWith(".md")) {
          artifacts.push({
            type: "skills",
            name: entry.name.replace(/\.md$/, ""),
            sourcePath: full,
            relativePath: join("skills", entry.name),
            kind: "file",
            hash: await hashPath(full),
            packageName: resolved.packageName,
            channel: "managed",
          });
        }
      }
    }

    for (const type of ["commands", "subagents", "mcp", "hooks", "settings", "plugins"] as ArtifactType[]) {
      const dir = join(root, type);
      if (!(await pathExists(dir))) continue;
      artifacts.push(...await listGenericArtifacts(type, dir, type, resolved.packageName));
    }

    return artifacts;
  }

  async fetch(resolved: ResolvedSource): Promise<ResolvedSource> {
    return resolved;
  }

  async scan(resolved: ResolvedSource): Promise<ScanResult> {
    const artifacts = await this.list(resolved);
    const findings: ScanFinding[] = [];
    if (!resolved.packageName && !artifacts.some((artifact) => artifact.type === "instructions")) {
      findings.push({ level: "warning" as const, message: "No instructions.md or AGENTS.md found", path: resolved.resolvedPath });
    }
    for (const artifact of artifacts.filter((item) => item.type === "skills" && item.kind === "dir")) {
      if (!(await pathExists(join(artifact.sourcePath, "SKILL.md")))) {
        findings.push({ level: "warning" as const, message: `Skill directory has no SKILL.md: ${artifact.name}`, path: artifact.sourcePath });
      }
    }
    return { ok: !findings.some((finding) => finding.level === "error"), findings };
  }

  async translate(resolved: ResolvedSource): Promise<ResolvedSource> {
    return resolved;
  }

  async export(resolved: ResolvedSource): Promise<ResolvedSource> {
    return resolved;
  }
}

async function hashLocalSource(root: string, manifest: PackageManifest | undefined): Promise<string> {
  if (!manifest) return hashPath(root);

  const hash = createHash("sha256").update("local-openpack\0");
  const manifestPath = await findPackageManifestPath(root, { warnLegacy: false });
  if (manifestPath) {
    hash.update("manifest\0");
    hash.update(relative(root, manifestPath).replaceAll("\\", "/")).update("\0");
    hash.update(await hashPath(manifestPath)).update("\0");
  }

  const provides = [...manifest.provides].sort((a, b) => `${a.type}\0${a.path}`.localeCompare(`${b.type}\0${b.path}`));
  for (const provide of provides) {
    const full = join(root, provide.path);
    if (!(await pathExists(full))) continue;
    hash.update("provide\0");
    hash.update(provide.type).update("\0");
    hash.update(provide.path.replaceAll("\\", "/")).update("\0");
    hash.update(await hashPath(full)).update("\0");
  }

  return hash.digest("hex");
}

async function firstExisting(paths: string[]): Promise<string | undefined> {
  for (const path of paths) {
    if (await pathExists(path)) return path;
  }
  return undefined;
}

async function sortedDirEntries(path: string) {
  return (await readdir(path, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
}

async function listFromManifest(root: string, packageName: string): Promise<Artifact[]> {
  const manifest = await readPackageManifest(root);
  if (!manifest) return [];

  const artifacts: Artifact[] = [];
  for (const provide of manifest.provides) {
    const full = join(root, provide.path);
    if (!(await pathExists(full))) continue;
    const stats = await stat(full);
    if (provide.type === "instructions") {
      if (stats.isFile()) {
        artifacts.push(await artifactForFile(provide.type, basename(full), full, provide.path, packageName, provide, manifest, basename(full)));
      }
      continue;
    }
    if ("unset" in provide && provide.unset && !stats.isFile()) {
      throw new Error("Unset requires an individual settings file: " + provide.path);
    }
    if (stats.isDirectory()) {
      for (const entry of await sortedDirEntries(full)) {
        const child = join(full, entry.name);
        if ((provide.type === "skills" || provide.type === "plugins" || provide.type === "subagents") && entry.isDirectory()) {
          artifacts.push(await artifactForDir(provide.type, entry.name, child, join(provide.path, entry.name), packageName, provide, manifest, entry.name));
        } else if (entry.isFile()) {
          if (provide.type === "skills" && entry.name.toLowerCase() === "readme.md") continue;
          const name = provide.type === "rules" && entry.name.endsWith(".md") ? entry.name : entry.name;
          artifacts.push(await artifactForFile(provide.type, name, child, join(provide.path, entry.name), packageName, provide, manifest, name));
        }
      }
    } else if (stats.isFile()) {
      artifacts.push(await artifactForFile(provide.type, basename(full), full, provide.path, packageName, provide, manifest, basename(full)));
    }
  }
  return artifacts;
}

async function listGenericArtifacts(type: ArtifactType, dir: string, relativeRoot: string, packageName?: string): Promise<Artifact[]> {
  const artifacts: Artifact[] = [];
  for (const entry of await sortedDirEntries(dir)) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      artifacts.push(await artifactForDir(type, entry.name, full, join(relativeRoot, entry.name), packageName));
    } else if (entry.isFile()) {
      artifacts.push(await artifactForFile(type, entry.name, full, join(relativeRoot, entry.name), packageName));
    }
  }
  return artifacts;
}

async function artifactForFile(
  type: ArtifactType,
  name: string,
  sourcePath: string,
  relativePath: string,
  packageName?: string,
  provide?: PackageProvide,
  manifest?: PackageManifest,
  itemName?: string,
): Promise<Artifact> {
  const item = itemMetadata(provide, itemName);
  return {
    type,
    name,
    sourcePath,
    relativePath,
    kind: "file",
    hash: await hashPath(sourcePath),
    format: item.format ?? provide?.format,
    packageName,
    channel: "managed",
    assets: provide?.assets,
    required: provide?.required,
    unset: provide && "unset" in provide ? provide.unset : undefined,
    requires: item.requires,
    suggests: item.suggests,
    compose: item.compose,
    supersedes: item.supersedes,
    runtimes: item.runtimes ?? provideRuntimes(provide) ?? manifestRuntimes(manifest),
  };
}

async function artifactForDir(
  type: ArtifactType,
  name: string,
  sourcePath: string,
  relativePath: string,
  packageName?: string,
  provide?: PackageProvide,
  manifest?: PackageManifest,
  itemName?: string,
): Promise<Artifact> {
  const item = itemMetadata(provide, itemName);
  return {
    type,
    name,
    sourcePath,
    relativePath,
    kind: "dir",
    hash: await hashPath(sourcePath),
    format: item.format ?? provide?.format,
    packageName,
    channel: "managed",
    assets: provide?.assets,
    required: provide?.required,
    requires: item.requires,
    suggests: item.suggests,
    compose: item.compose,
    supersedes: item.supersedes,
    runtimes: item.runtimes ?? provideRuntimes(provide) ?? manifestRuntimes(manifest),
  };
}

function itemMetadata(provide: PackageProvide | undefined, itemName: string | undefined): { format?: string; requires?: PackageItemRequire[]; suggests?: PackageItemSuggest[]; compose?: PackageComposeEntry[]; supersedes?: PackageSupersedesEntry[]; runtimes?: string[] } {
  if (!provide || !("items" in provide) || !provide.items || !itemName) return {};
  const item = provide.items[itemName];
  if (!item) return {};
  return { format: item.format, requires: item.requires, suggests: item.suggests, compose: item.compose, supersedes: item.supersedes, runtimes: item.runtimes };
}

function provideRuntimes(provide: PackageProvide | undefined): string[] | undefined {
  return provide && "runtimes" in provide ? provide.runtimes : undefined;
}

function manifestRuntimes(manifest: PackageManifest | undefined): string[] | undefined {
  return manifest && manifest.schemaVersion !== 1 ? manifest.runtimes : undefined;
}
