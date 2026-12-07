# OpenPack 1.0-draft

OpenPack is a vendor-neutral package format for agent resources such as instructions, rules,
skills, commands, settings, MCP snippets, hooks, plugins, and reusable fragments. agentwheel is
the reference implementation, but the manifest and composition rules are intended for any
installer.

## Manifest

An OpenPack package declares its resources in `openpack.json` or `openpack.jsonc`. Tools may read
the legacy aliases `agentwheel.json` and `agentwheel.jsonc` for compatibility, but new packages
should use the OpenPack names.

`schemaVersion: 1` is the frozen legacy shape: `name`, `version`, and `provides[]` with
`type`, `path`, optional `assets`, and optional `required`. It does not support dependencies,
composition metadata, runtime targeting, or fragments.

`schemaVersion: 2` adds the OpenPack fields:

```jsonc
{
  "schemaVersion": 2,
  "name": "example/agent-pack",
  "version": "1.0.0",
  "runtimes": ["claude", "copilot"],
  "requires": {
    "core": {
      "source": "registry:core-rules",
      "ref": "main",
      "version": "^1.2.0",
      "select": ["rules/safe-actions.md", "fragments/risk.md"],
      "mode": "pinned",
      "optional": false,
      "integrity": "sha256-...",
      "runtimes": ["claude"]
    }
  },
  "suggests": {
    "brainstorming": {
      "source": "vercel:skills.sh/example/agent-skills",
      "select": ["skills/brainstorming"],
      "reason": "Generate candidate approaches before converging.",
      "when": "Use when the selected skill needs divergent ideation first."
    }
  },
  "provides": [
    { "type": "fragments", "path": "fragments" },
    { "type": "rules", "path": "rules/safe-actions.md", "format": "markdown-rule", "runtimes": ["claude", "copilot"] },
    {
      "type": "skills",
      "path": "skills",
      "runtimes": ["claude", "copilot"],
      "items": {
        "triage": {
          "requires": ["rules/safe-actions.md"],
          "suggests": ["brainstorming"],
          "compose": [
            { "include": "fragments/review-style.md" },
            { "include": "fragments/local-note.md", "optional": true, "markers": false }
          ],
          "runtimes": ["copilot"]
        }
      }
    }
  ]
}
```

`schemaVersion: 3` adds source-wide skill composition rules and explicit derivative ownership:

```jsonc
{
  "schemaVersion": 3,
  "name": "example/evolution-policy",
  "version": "1.0.0",
  "compositionRules": [
    {
      "target": "skills/*",
      "include": "fragments/evolution.md",
      "exclude": ["example/private:skills/legacy"],
      "runtimes": ["claude", "codex", "copilot"]
    }
  ],
  "provides": [
    { "type": "fragments", "path": "fragments" },
    {
      "type": "skills",
      "path": "skills",
      "items": {
        "review": {
          "supersedes": [
            {
              "package": "vendor/upstream",
              "selector": "skills/review",
              "reason": "Governed redistributable derivative"
            }
          ]
        }
      }
    }
  ]
}
```

Composition rules are render-time transclusion, not source mutation. Rules may target only
`skills/*`; `target` and `exclude` accept `*` globs against plain `type/name` or qualified
`package:type/name` selectors. The declaring package supplies the fragment and the graph lock
records its hash in `composedFrom`. Installers apply global rules only from configured graph roots;
a transitive dependency cannot inject a rule into sibling artifacts.

`supersedes` resolves only the declared package and selector. It does not act as a wildcard or
license grant. A direct collision is bypassed only when exactly one candidate explicitly
supersedes every other colliding package. The declared selector must equal the replacement
artifact's own selector; ambiguous or unrelated removal remains fatal.

Dependency declarations in `requires` are part of the schema in this draft. Tools implementing
L4 resolve the dependency graph recursively, apply parseable semver ranges, and lock the selected
source identities. Tools below L4 may still validate and record these fields without resolving
them.

Suggestion declarations in `suggests` share the dependency source shape, plus optional `reason`
and `when` text for humans and catalogues. Suggestions are not dependency requirements: an L4
installer MUST ignore them unless the user or workspace explicitly requests them. When requested
as a set, suggestions SHOULD be treated as non-blocking optional edges; when a specific alias is
requested, failure SHOULD be reported unless the suggestion declares `optional: true`.

### Unsetting merged JSON settings

OpenPack v2 and v3 packages can put an `unset` list on a `provides` entry for an individual
settings file:

```json
{
  "type": "settings",
  "path": "settings/settings.json",
  "unset": ["obsoleteFlag", "env.OLD_OPTION"]
}
```

Each dotted path follows JSON object keys through merged settings. Remove those paths from the
settings file in the same revision. A value of `null` in the settings file remains a JSON value.
Paths must be unique and cannot contain one another. Paths address object properties, including
an entire array value, and cannot index array elements or address keys containing dots.

Agentwheel reports the installed value for every path in its plan. A present key is removed when
its value matches the last recorded write by that settings artifact. A different or unverified
value blocks the install. Resolve that conflict by reviewing the destination and either removing
the key there or restoring its recorded value before retrying. An absent key is a no-op. Empty
parent objects are removed only when Agentwheel has a record of creating them during a merge.
Older manifests can use their recorded contributions for compatible removals when the recorded
destination hash still matches. They may lack evidence to clean up an empty parent.

You can drop the list after all destinations have converged. Uninstall does not restore a key
that was unset.

### Meta-packages

An OpenPack v2 manifest MAY omit `provides` or declare it empty when it declares at least one
`requires` dependency. Such a package installs nothing of its own and exists to aggregate or select
resources from other packages. Uninstalling it removes the dependencies it pulled in unless those
dependencies are still owned by other packages.

```json
{
  "schemaVersion": 2,
  "name": "test/meta-pack",
  "version": "0.1.0",
  "requires": {
    "dep": { "source": "../dep-a", "select": ["rules/a.md"] }
  }
}
```

## Layout And Types

Canonical package directories are:

```text
instructions/ or instructions.md or AGENTS.md
rules/
skills/<name>/SKILL.md
commands/
subagents/
mcp/
hooks/
settings/
plugins/
fragments/
```

The artifact type vocabulary is `instructions`, `rules`, `skills`, `commands`, `subagents`,
`mcp`, `hooks`, `settings`, `plugins`, and `fragments`. Fragments are source artifacts for
composition and are not installed into runtime directories unless a future runtime explicitly
defines a fragment target.

`provides[].format` and `provides[].items.<name>.format` optionally describe the concrete artifact
format inside a broad type. Installers may infer obvious formats from file names and structure, but
runtime adapters can reject artifacts whose format is unknown or incompatible with the target. Common
formats include `markdown-rule` or `claude-markdown-rule` for Markdown behavioral rules,
`copilot-instruction-rule` for Copilot rule artifacts that render as instructions, and
`openclaw-plugin`, `claude-plugin`, `codex-plugin`, `copilot-plugin`, or `hermes-plugin` for
runtime plugin directories. Codex `.codex/rules` command policy is intentionally not the built-in
OpenPack behavioral `rules` target.

## Selectors

Selectors use `type/name` for local artifacts and `alias:type/name` for artifacts from a declared
dependency. `alias:` has lexical meaning only inside the declaring package. Dependency aliases do
not fall back to package names.

## Composition

Markdown files can include fragments with:

```md
<!-- openpack:include fragments/review-style.md -->
<!-- openpack:include? fragments/local-note.md -->
```

The `?` form is optional and is omitted when the target file does not exist. To show a literal
include marker in documentation, escape the colon:

```md
<!-- openpack\:include fragments/example.md -->
```

Installers expand from raw package source only. Generated output is never used as expansion input;
raw files containing generated `BEGIN` or `END` OpenPack include blocks are invalid unless the
example markers are escaped.

Generated output is wrapped by default:

```md
<!-- BEGIN openpack:include fragments/review-style.md sha256:0123456789abcdef -->
included content
<!-- END openpack:include fragments/review-style.md -->
```

The hash is the first 16 hex characters of the SHA-256 of the expanded included content. Manifest
`items.<name>.compose[]` entries append included content, in order, after inline marker expansion
for that item. `markers: false` suppresses the wrapper for that manifest-declared include only.

Nested includes are allowed. Composition cycles are fatal and must report the include chain.
Includes must stay inside the package root. Cross-package `alias:` includes require L4 dependency
support; dependency aliases are locked as include edges with source hashes.

## Registry Metadata

Registry entries may include optional compatibility metadata:

```jsonc
{
  "name": "example/agent-pack",
  "source": "github:Example/agent-pack",
  "openpack": {
    "schemaVersion": 2,
    "specVersion": "1.0-draft"
  }
}
```

Installers should parse this metadata permissively. An installer that sees a registry entry with
an OpenPack `schemaVersion` newer than it supports should warn before resolution.

## Runtimes

Runtime identifiers are well-known lowercase names, open to extension. The initial list is
`claude`, `codex`, `copilot`, `openclaw`, `hermes`, and `gemini`. Runtime filtering is an author
compatibility declaration; installers may also apply their own capability filters.

## Conformance

OpenPack tools can implement partial conformance:

- L1: read manifests and the source layout.
- L2: selective install by artifact selector.
- L3: Markdown composition with fragments.
- L4: dependency graph resolution.
- L5: schema v3 global skill composition and explicit derivative supersession.

### Composition equivalence across revisions

Injected composition rules share one rendering when the resolved package name,
fragment selector, marker mode and recursively expanded text agree. Source node
revisions remain distinct in `composedFrom`, including nested provenance. Revision
markers are excluded from the text comparison; authored text and include order
remain significant. Different packages, selectors and marker modes remain separate.
Conflicting text for the same logical fragment and marker mode fails with an
explicit revision conflict; select one revision rather than relying on rule order.

Explicit item-level repetitions and authored nested/diamond include paths remain
meaningful. An injected rule can share an equivalent explicit item rendering.
Generated `BEGIN`/`END` blocks remain invalid raw source; recomposition starts from
immutable authored inputs, and repeated rendering of those inputs is deterministic.
Composition entries and rules reject unknown keys. Parameters and domain scope are
not supported and cannot silently participate in equivalence.
