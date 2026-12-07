import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { applyEdits, modify, parseTree } from "jsonc-parser";
import type { InstallManifestV1Entry } from "../model/manifest.js";
import { deepMerge, isRecord } from "./json-merge.js";
import type { MergeRemoval, MergeValue } from "./merge-removal.js";
import { isMcpServerCodexAgentsPath, mergeOpenClawJson, renderOpenClawJsonMergeSource } from "./openclaw-json-merge.js";

export type JsonSettingsStrategy = "json-deep" | "openclaw-json-deep";
export type JsonSettingsState = NonNullable<InstallManifestV1Entry["jsonSettings"]>;

export interface JsonSettingsUnset {
  path: string;
  current?: MergeValue;
  action: "remove" | "missing" | "conflict";
  reason?: string;
}

export function isJsonSettingsStrategy(strategy: string | undefined): strategy is JsonSettingsStrategy {
  return strategy === "json-deep" || strategy === "openclaw-json-deep";
}

export async function readJsonSettingsSource(path: string, strategy: JsonSettingsStrategy): Promise<MergeRemoval> {
  const value = strategy === "openclaw-json-deep"
    ? await renderOpenClawJsonMergeSource(path)
    : JSON.parse(await readFile(path, "utf8")) as MergeValue;
  if (!isRecord(value)) throw new Error("JSON settings source must be an object.");
  return value;
}

export function parseJsonSettings(content: string | undefined): MergeRemoval {
  const value = content === undefined ? {} : JSON.parse(content) as MergeValue;
  if (!isRecord(value)) throw new Error("JSON settings destination must be an object.");
  return value;
}

function readPath(root: MergeRemoval, path: readonly string[]): { value?: MergeValue; blocked?: boolean } {
  let value: MergeValue | undefined = root;
  for (const key of path) {
    if (value === undefined) return {};
    if (!isRecord(value)) return { value, blocked: true };
    value = Object.hasOwn(value, key) ? value[key] : undefined;
  }
  return { value };
}

export function planSettingsUnset(
  paths: string[],
  current: MergeRemoval,
  source: MergeRemoval,
  written: MergeRemoval,
  createdParents: string[][],
  otherOwner: boolean,
): JsonSettingsUnset[] {
  return paths.map((path) => {
    const keys = path.split(".");
    const incoming = readPath(source, keys);
    const { value, blocked } = readPath(current, keys);
    if (incoming.value !== undefined) {
      return { path, current: value, action: "conflict", reason: "the settings source still declares this path or replaces an ancestor" };
    }
    if (blocked) {
      return { path, current: value, action: "conflict", reason: "an installed ancestor is no longer an object" };
    }
    if (value === undefined) return { path, action: "missing" };
    if (otherOwner) {
      return { path, current: value, action: "conflict", reason: "another install state also claims the destination" };
    }
    const expected = readPath(written, keys);
    if (expected.blocked || expected.value === undefined || !isDeepStrictEqual(value, expected.value)
      || (isRecord(value) && !createdParents.some((parent) => isDeepStrictEqual(parent, keys)))) {
      return { path, current: value, action: "conflict", reason: "the installed value does not match a recorded write by this settings artifact" };
    }
    return { path, current: value, action: "remove" };
  });
}

export function forgetSettingsPaths(record: MergeRemoval, paths: readonly string[][]): MergeRemoval {
  const copy = { ...record };
  for (const [key, ...rest] of paths) {
    if (key === undefined || !Object.hasOwn(copy, key)) continue;
    if (!rest.length) {
      delete copy[key];
      continue;
    }
    const child = copy[key]!;
    if (!isRecord(child)) continue;
    const retained = forgetSettingsPaths(child, [rest]);
    if (Object.keys(retained).length) copy[key] = retained;
    else delete copy[key];
  }
  return copy;
}

export function renderJsonSettings(
  content: string | undefined,
  source: MergeRemoval,
  strategy: JsonSettingsStrategy,
  removals: readonly string[][],
  createdParents: readonly string[][],
  preserveFormatting = false,
): { content: string; settings: MergeRemoval; pruned: string[][] } {
  let text = content;
  for (const path of removals) text = removeProperty(text!, path);
  const pruned: string[][] = [];
  if (text !== undefined) {
    for (const path of [...createdParents].sort((a, b) => b.length - a.length)) {
      if (!removals.some((removed) => isPrefix(path, removed))
        || readPath(source, path).value !== undefined) continue;
      const { value } = readPath(parseJsonSettings(text), path);
      if (value !== undefined && isRecord(value) && !Object.keys(value).length) {
        text = removeProperty(text, path);
        pruned.push(path);
      }
    }
  }
  const base = parseJsonSettings(text);
  const merged = (strategy === "openclaw-json-deep" ? mergeOpenClawJson(base, source) : deepMerge(base, source)) as MergeRemoval;
  const rendered = text === undefined || !preserveFormatting
    ? JSON.stringify(merged, null, 2) + "\n"
    : patchSettings(text, base, merged);
  return { content: rendered, settings: merged, pruned };
}

export function retainSettingsParents(parents: string[][], settings: MergeRemoval): string[][] {
  return parents.filter((path) => {
    const { value } = readPath(settings, path);
    return value !== undefined && isRecord(value);
  });
}

export function recordJsonSettingsWrite(
  previous: JsonSettingsState,
  before: MergeRemoval,
  source: MergeRemoval,
  merged: MergeRemoval,
  strategy: JsonSettingsStrategy,
): JsonSettingsState {
  const createdParents = retainSettingsParents(previous.createdParents, merged);
  const written = recordWrites(previous.written, before, source, merged, [], createdParents, strategy);
  return { written, createdParents };
}

function recordWrites(
  previous: MergeRemoval,
  before: MergeRemoval,
  source: MergeRemoval,
  merged: MergeRemoval,
  prefix: string[],
  createdParents: string[][],
  strategy: JsonSettingsStrategy,
): MergeRemoval {
  const written = new Map(Object.entries(previous));
  for (const [key, incoming] of Object.entries(source)) {
    const path = [...prefix, key];
    const current = Object.hasOwn(before, key) ? before[key] : undefined;
    const old = Object.hasOwn(previous, key) ? previous[key] : undefined;
    const result = merged[key]!;
    if (isRecord(incoming) && isRecord(result)) {
      const wasCreated = current === undefined || !isRecord(current);
      if (wasCreated && !createdParents.some((parent) => isDeepStrictEqual(parent, path))) createdParents.push(path);
      const children = recordWrites(asRecord(old), asRecord(current), incoming, result, path, createdParents, strategy);
      if (wasCreated || Object.keys(children).length) written.set(key, children);
    } else {
      const combinesArrays = Array.isArray(current) && Array.isArray(result)
        && (strategy !== "openclaw-json-deep" || !isMcpServerCodexAgentsPath(path));
      if (combinesArrays && !isDeepStrictEqual(old, current)) written.delete(key);
      else if (old !== undefined || !isDeepStrictEqual(current, result)) written.set(key, result);
    }
  }
  return Object.fromEntries(written);
}

function asRecord(value: MergeValue | undefined): MergeRemoval {
  return value !== undefined && isRecord(value) ? value : {};
}

export function isPrefix(parent: readonly string[], path: readonly string[]): boolean {
  return parent.length <= path.length && parent.every((key, index) => key === path[index]);
}

function patchSettings(text: string, before: MergeRemoval, after: MergeRemoval, path: string[] = []): string {
  for (const [key, value] of Object.entries(after)) {
    const previous = Object.hasOwn(before, key) ? before[key] : undefined;
    if (isDeepStrictEqual(previous, value)) continue;
    const nested = [...path, key];
    text = previous !== undefined && isRecord(previous) && isRecord(value)
      ? patchSettings(text, previous, value, nested)
      : applyEdits(text, modify(text, nested, value, {}));
  }
  return text;
}

function removeProperty(text: string, path: readonly string[]): string {
  let parent = parseTree(text);
  for (const key of path.slice(0, -1)) {
    const matches = parent?.children?.filter((node) => node.children?.[0]?.value === key) ?? [];
    if (matches.length !== 1) throw new Error("Cannot unset an ambiguous JSON settings path.");
    parent = matches[0]?.children?.[1];
  }
  const properties = parent?.children ?? [];
  const matching = properties.filter((node) => node.children?.[0]?.value === path.at(-1));
  if (matching.length !== 1) throw new Error("Cannot unset an ambiguous JSON settings path.");
  const node = matching[0]!;
  const end = node.offset + node.length;
  const index = properties.indexOf(node);
  const next = properties[index + 1];
  if (next) {
    const lineStart = text.lastIndexOf("\n", node.offset - 1) + 1;
    const nextLineStart = text.lastIndexOf("\n", next.offset - 1) + 1;
    if (nextLineStart > lineStart && /^\s*$/u.test(text.slice(lineStart, node.offset))) {
      return text.slice(0, lineStart) + text.slice(nextLineStart);
    }
    return text.slice(0, node.offset) + text.slice(next.offset);
  }
  const previous = properties[index - 1];
  if (previous) return text.slice(0, previous.offset + previous.length) + text.slice(end);
  return text.slice(0, node.offset) + text.slice(end);
}
