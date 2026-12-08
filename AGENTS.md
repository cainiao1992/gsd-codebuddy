# AGENTS.md — gsd-codebuddy

Guidance for any AI coding agent working in this repo. Read this before editing.

## What this is

`gsd-codebuddy` is a GSD **Embeddable Orchestration System (EoS)** package. It is *not* an application — it is a thin CLI that projects GSD's source commands + agents + skills + hooks + engine (from the `@opengsd/gsd-core` npm dependency) into a CodeBuddy config directory (`~/.codebuddy`, or `CODEBUDDY_CONFIG_DIR`), and can additionally install the same tree as a CodeBuddy plugin through a local marketplace. Conversions are applied along the way.

CodeBuddy is a Claude-Code-shaped host: `~/.codebuddy/{commands,agents,skills}`, `settings.json` hook events with the Claude dialect, `.codebuddy-plugin/` manifests (with `.claude-plugin/` compatibility), and `${CLAUDE_*}` aliases for `${CODEBUDDY_*}` path variables. It ships first-party GSD support — a `codebuddy` runtime descriptor plus converters and hook tables — which this package consumes rather than reimplements.

Four source files, all CommonJS (`.cjs`), zero runtime dependencies beyond `@opengsd/gsd-core`, Node 18+.

## Layout

```
bin/gsd-codebuddy.cjs  — CLI entry point: install / uninstall / descriptor / doctor, manifest, settings.json surgery, plugin mode
src/eos.cjs            — host-integration handshake; declares CodeBuddy's 9 axes, loads gsd-core SDK
src/projection.cjs     — reads gsd-core commands/agents/hooks/engine, calls upstream transforms, emits { relativePath, content } artifacts
src/plugin.cjs         — CodeBuddy plugin + local-marketplace manifests; reuses projection for everything else
tests/                 — node --test: projection, cli, install (incl. a real plugin-mode round trip)
README.md              — user docs + authoritative § Axis provenance (cites codebuddy.ai/docs/cli/*)
node_modules/@opengsd/gsd-core/ — source read by projection (commands/, agents/, hooks/, gsd-core/); never edit, it's a dependency
```

## Commands

```bash
npm run lint      # node --check on all 4 source files — run before every commit
npm test          # node --test (tests/projection.test.cjs + tests/cli.test.cjs + tests/install.test.cjs)
npm run prepack   # lint + test
./bin/gsd-codebuddy.cjs doctor                            # handshake + declared-vs-applied + projection integrity
./bin/gsd-codebuddy.cjs install --root /tmp/cbtest        # traditional install into a throwaway dir
./bin/gsd-codebuddy.cjs install --plugin --root /tmp/cbp  # plugin mode (child CLI gets CODEBUDDY_CONFIG_DIR=<root>)
./bin/gsd-codebuddy.cjs uninstall --root /tmp/cbtest
```

No build step. Always `npm run lint` after touching a `.cjs` file.

## Architecture boundaries (do not cross)

- **`bin/` is the only layer that touches the filesystem and the user.** It writes files, prints, parses argv, reads stdin, owns the manifest, mutates `settings.json` and shells out to the CodeBuddy CLI. `src/` must stay pure and side-effect-free so it stays unit-testable. The one documented exception is `projection.withArgsNonce`, which arms/disarms the ENGINE's module-level nonce state around a build (see § Nonce below).
- **`src/eos.cjs`** owns the handshake and the 9 `CODEBUDDY_AXES`. Axis values are negotiated against `@opengsd/gsd-core`'s compiled SDK; every value must trace to a cited source — ADR-1239 for the contract, CodeBuddy CLI docs for the host's behaviour (see README § Axis provenance). Do not invent axis values. `initialize()` hard-asserts the negotiated profile is `declarative-cli`, and exposes `engineDescriptor` — the engine's own `codebuddy` registry entry, used by `doctor` to show what the engine will actually apply.
- **`dispatch` sub-fields negotiate independently and fail closed.** ADR-1239 resolves each one with its own floor, so an `undocumented` value degrades only itself:
  - `backgroundDispatch: 'undocumented'` → `false`, with an engine warning; `nested`/`maxDepth` still negotiate to `true`/`5`, so the flatten verdict stays `true`.
  - `isolation: 'harness-worktree'` is declared from the host docs; the applied value comes from the engine registry (see below). The `.gsd-runtime` marker exists so that lookup fails closed to `none` rather than falling through to `claude`/`harness-worktree`.
  - Verify any edit by printing `doctor`'s declared **and** applied lines; do not "fix" a declared-vs-applied gap by downgrading the declaration.
- **`src/projection.cjs` owns NO conversion logic.** gsd-core ships first-party CodeBuddy support, so every text transform is an upstream exported function called in the same order the official `--codebuddy` installer calls it. **Do not fork a converter into this repo.** The reused pipelines:
  - commands: `convertClaudeCommandToCodebuddyCommand` → local `$ARGUMENTS` restore → `_applyRuntimeRewrites`
  - skills: `convertClaudeCommandToCodebuddySkill` (from the COMMAND sources, not `skills/`) → `_applyRuntimeRewrites`
  - agents: `composeWorkflow` → `applyAgentPathRewrites` → `processAttribution` → `_shieldAgentConverterPrefix(convertClaudeAgentToCodebuddyAgent)` → `normalizeAgentBodyForRuntime`
  - engine `.md`: `shouldCompose`/`composeWorkflow` → `stampInstalledContent` → `filterRuntimeNotesForTarget` → `_rewriteSpecTreeConfigDirForms` → `processAttribution` → `_stampNonClaudeRuntimeDefaults` → `normalizeAgentBodyForRuntime`
  - engine `.cjs`/`.js`/`.json`/`.sh`: **verbatim**. The engine natively knows the `codebuddy` runtime (`runtime-name-policy`, `runtime-homes`, the registry), so rewriting its code would corrupt the `claude`-style fallbacks inside it. This is the one intentional difference from gsd-qoder, whose engine did not know its host.
  - hooks: `transformHookScript` mirrors the installer's per-file pass (`{{GSD_VERSION}}` stamp, `'.claude'`→`'.codebuddy'`, `gsd:`→`gsd-` only when the descriptor sets `hostBehaviors.hyphenNameAgentBody`), then `buildHookCommand` builds the runner chain.
- **`restoreCommandArguments` is the only local text transform, and it is evidence-based.** The upstream converter rewrites `$ARGUMENTS` → `{{GSD_ARGS}}` everywhere. On CodeBuddy the `/gsd-*` command template is host-substituted, so commands must keep `$ARGUMENTS`; skills (model-invoked) keep the upstream prose placeholder. Verified on CodeBuddy CLI v2.189.0 with the network blocked, by reading the persisted session transcript (`<config>/projects/…/*.jsonl`) — zero model tokens: `$ARGUMENTS` → `<arguments>alpha beta</arguments>`; `{{GSD_ARGS}}` → `<arguments></arguments>` plus a trailing `ARGUMENTS: alpha beta`. **Do not "match upstream" here, and do not apply the restore to skills.**
- **Hooks are descriptor-driven; there is no filename list.** `discoverHookScripts` seeds on the engine's `SETTINGS_JSON_HOOK_ROWS` + `SETTINGS_JSON_EXTENDED_ROWS` (frozen data tables — the same ones the official `settings.json` writer consumes) plus every `hooks/` file the engine `require()`s directly. A seed ships when it is *portable*: no module-top-level `require()` resolving outside the bundled tree (`hooks/` **or** the bundled `gsd-core/` — the whole engine travels, so `ensure-runtime-build.cjs` is satisfiable). Accepted seeds expand through their `require` closure, `path.join(__dirname, …)` siblings, **and** quoted `lib/<file>.sh` paths (shell hooks locate helpers that way and degrade to a silent no-op without them). Only `UNSUPPORTED_HOOKS` is a manual list, and it is a *product* decision (GSD's npm self-update). `buildHooksConfig` gates the same tables by the descriptor: event surface = `HOOK_EVENT_SURFACES[hookEvents]` ∪ `extendedHookEvents`; `hostBehaviors.unsupportedFeatures` containing `context-warnings` drops `gsd-context-monitor.js` on **every** event; scripts the projection did not emit are never registered. `doctor` fails on a dangling registration and prints every skip with its reason.
- **Hook commands take the install root, not a trailing-slash prefix.** `buildHookCommand` joins `<root> + '/hooks/' + file` itself, so strip the trailing slash first (a doubled `//hooks/` otherwise). Timeouts come from the engine row (`'blocking'` → `BLOCKING_GUARD_TIMEOUT_S` = 120).
- **The runtime marker is load-bearing, not decoration.** `gsd-core/.gsd-runtime` containing `codebuddy` keeps the engine's `resolveActiveRuntime()` chain (`GSD_RUNTIME` → `config.runtime` → marker → `claude`) from falling through to `claude`. **Never drop this artifact**, and never point it at a runtime the shipped registry does not know unless you intend the fail-closed path.
- **Path prefixes come from the engine.** `computePathPrefix` delegates to `_computePathPrefix({ isGlobal: true, … })`: a root under `$HOME` yields `$HOME/.codebuddy/`, any other root its absolute posix path. Plugin mode passes the literal `${CODEBUDDY_PLUGIN_ROOT}/` and relies on the same rewrites. Do not add a second replacer.
- **The engine ships with the projection, in both modes.** `buildEngineArtifacts` bundles `gsd-core/` plus `gsd-core/VERSION` (written without a trailing newline — the engine's version gates read it) and the marker; `buildScriptsArtifacts` adds the package-root `scripts/` closure derived from require() call sites (`command-roster.cjs` → `scripts/fix-slash-commands.cjs`; `workflows/update.md` → `scripts/changeset/cli.cjs`). The projected workflows — and the 18 agent definitions that carry one — resolve `gsd_run` into `<configDir>/gsd-core/` first, so commands, agents and skills without the engine reach no workflow.
- **`src/plugin.cjs` owns only the manifests.** `.codebuddy-plugin/plugin.json` (the CodeBuddy-native preferred directory) and a one-plugin `.codebuddy-plugin/marketplace.json` whose `source` is `./plugins/gsd-codebuddy`. The plugin tree is the projection under `${CODEBUDDY_PLUGIN_ROOT}/` plus `hooks/hooks.json` (the same gated rows), `hooks/package.json`, the engine and the marker. Plugin-provided commands and agents are namespaced by the host (`gsd-codebuddy:gsd-*`); skills stay bare.
- **Plugin mode makes the engine reachable with baked paths plus an injected engine root.** Three facts, all observed on v2.189.0 (do not re-derive them from the docs): a plugin's `bin/` is **not** on the Bash PATH; `${CODEBUDDY_PLUGIN_ROOT}` is **not** exported to Bash **and not substituted in skill/command/agent content** (a transcript had zero substituted paths and the literal token — the model went hunting); hook configs **are** substituted (hook log shows the absolute cache path). Hence:
  1. **Bake the cache root.** `pluginCacheRoot(root, version)` is `<config>/plugins/cache/<marketplace>/<plugin>/<version>`; `buildPluginArtifacts({ cacheRoot })` uses it as the path prefix so every `@`-include and `gsd_run` path is absolute — the same shape a traditional install uses.
  2. **Inject `_GSD_ENGINE_ROOT`, never repoint `_GSD_RUNTIME_ROOT`.** `retargetShimRuntimeRoot` adds `_GSD_ENGINE_ROOT="<cache>"` right after the project-root assignment and prepends it to the first `_gsd_at` candidate list; it also patches `gsd-core/workflows/_runtime-launcher.snippet.sh` (extension-agnostic), and skips artifacts that quote a trimmed shim without the `_gsd_at` chain. `_GSD_RUNTIME_ROOT` is the **project root** (`--cwd "$_GSD_RUNTIME_ROOT"`, `ONBOARDING_ROOT`); repointing it at the cache once made onboarding offer to create `.planning/` inside the plugin cache.
  3. **`hooks/hooks.json` keeps `${CODEBUDDY_PLUGIN_ROOT}`** (the one place substitution works) and `bin/gsd_run` remains a PATH fallback; `isExecutableArtifact` matches `*/bin/gsd_run` because marketplace paths are prefixed and a lost exec bit makes the fallback useless.
  Breaking any of these leaves the first `gsd_run` failing while `plugin validate` and `doctor` still pass. Verify with the procedure below.
- **Plugin-mode command names are translated in two layers.** `buildCommandNamespaceRewriter` rewrites `/gsd-<stem>` and `/gsd:<stem>` to `/gsd-codebuddy:gsd-<stem>` for stems the engine's roster actually ships (Markdown only — engine `.cjs` contains `/gsd-` regexes that must stay verbatim), with guards for paths, filenames and already-namespaced text. `appendPluginRuntimeNote` then appends a `<runtime_note>` to the 144 entry points (commands + `SKILL.md`), because engine *output* (`next_action.command`, `handoff_commands`) is generated at runtime and cannot be rewritten statically. Note: `<runtime_note>` is an upstream GSD convention (runtime-specific guidance), so dedupe on `PLUGIN_RUNTIME_NOTE_MARKER`, not on the tag. Upstream commands that no longer exist (`/gsd-add-todo`, `/gsd-context`, …) are deliberately left alone: there is no namespaced target for them either.
- **Manifest and settings policy:**
  - Two-pass install: detect every user-modified tracked file FIRST and refuse with "Nothing was written" unless `--force`; then write; then prune tracked files this version no longer ships (only when their on-disk hash still matches).
  - `settings.json` is merged, never replaced: `stripGsdHookEntries` removes only commands referencing `<root>/hooks/gsd-*` (posix- and backslash-safe), so user hooks under other roots — and unrelated keys such as `model` — survive install *and* uninstall. A settings file that cannot be parsed is never clobbered.
  - Atomic writes via `atomicWrite` (temp sibling + rename) — never raw `fs.writeFileSync` to a final path. `.sh` artifacts and `gsd-core/bin/gsd_run` get `0755` (`isExecutableArtifact`).
- **Nonce:** upstream #5637 stamps the typed-text heredoc terminator with a per-install nonce. `withArgsNonce` arms the engine's stamper before building and disarms after; `reuse` is true only for roots under `$HOME` (a cloned/committed tree must never seed a nonce), which keeps a reinstall byte-stable. A custom root outside home mints a fresh nonce per install — expected, and the manifest still protects files because it compares on-disk bytes to the *previous* manifest.
- **Plugin-mode CLI quirks (observed, all handled):**
  - `plugin uninstall <bare-name>` fails with "Marketplace undefined is not found" — the id must be `plugin@marketplace`.
  - Removing the marketplace already uninstalls its plugins, so install does `marketplace remove` (skipped entirely when nothing is registered — a failing mutation leaves CodeBuddy's settings lock behind) + cache prune, then `marketplace add` + `plugin install`; a same-version reinstall is otherwise a no-op for the versioned cache.
  - A failing plugin command can leave `<config>/.settings.json.workbuddy.lock` in place; the next command then reports "Lock file is already being held" or silently skips its settings write. `runCodebuddyWithRetry` retries the lock message; after install the observable `enabledPlugins` state is asserted and `plugin enable` fills it in.
  - Child processes always get `CODEBUDDY_CONFIG_DIR=<resolved root>` so `--root` and the host agree.

## Conventions

- **CommonJS only.** Use `require` / `module.exports`; `.cjs` extensions are mandatory (no `"type": "module"`).
- **No runtime deps.** Node built-ins only (`node:fs`, `node:path`, `node:os`, `node:crypto`, `node:readline/promises`, `node:child_process`). Adding a dependency is a design change — raise it first.
- **Freeze exports:** `module.exports = Object.freeze({ ... })` for `src/*.cjs`; top-level axis objects are `Object.freeze`-d. `bin/gsd-codebuddy.cjs` exports pure helpers for tests, not frozen.
- Every source file starts with `'use strict';` and a header comment describing purpose + any provenance constraint.
- Changing an axis, a conversion, the manifest format or the settings surgery: read README.md fully first, and re-run `doctor` plus the byte-diff procedure described below.

## Install / mode behavior

`install` / `uninstall` resolve the target dir in priority order: `--root` flag → `CODEBUDDY_CONFIG_DIR` env → interactive prompt (TTY only, default `~/.codebuddy`) → `~/.codebuddy`. `resolveRoot` stays synchronous and pure (flag/env/default); the prompt lives in `promptRoot` and is invoked only when neither a flag nor the env is set and stdin is a TTY. Keep that split when editing.

Mode resolution: `--plugin` → interactive prompt (TTY) → `traditional`. Plugin mode stages into `<root>/gsd-codebuddy-plugin/` and registers the marketplace as `gsd-codebuddy-local`.

## Known deferred work

- **The engine's registry entry is stale** — `registry.runtimes.codebuddy.hostIntegration.dispatch` still records `nested:false`, `maxDepth:1`, `backgroundDispatch:false`, `isolation:'undocumented'`, `maxConcurrency:'undocumented'`. The declared axes describe the current host docs; the applied values are the registry's, and `doctor` prints both. Closing the gap is an upstream change (the registry form is generated from `capabilities/codebuddy/capability.json`).
- **Nesting needs `tools: Agent`** — CodeBuddy requires the agent definition to opt in, and GSD agents are projected with `name` + `description` only. Nested dispatch would therefore stay unavailable even after a registry refresh unless that policy changes.
- **EoS registry entry** — `gsd-codebuddy` is not yet listed in gsd-core's `docs/registries/eos.json`. Adding it is a separate PR in the gsd-core repo with the schema from `docs/registries/README.md` (an entry Discussion thread must exist before the PR; `interactions.axes.dispatch` is a human summary string, not the structured object).
- **Duplicate surface** — the official `gsd-core` plugin (`.claude-plugin` marketplace layout) registers the same `/gsd-*` commands under its own namespace. `doctor` warns; it does not uninstall it for you.
- **gsd-core is pinned** to `1.24.0` — the version this projection was byte-diffed against. Widening the range without re-running the diff risks silent converter/registry drift.
- **Hook `timeout` provenance** — CodeBuddy's hooks guide shows `timeout` in the skill-frontmatter hook example and only `type`/`command` in the `settings.json` example; the field is carried from the same hook schema family and is ignored harmlessly if a host version stops reading it.
- **Plugin namespacing** — `gsd-codebuddy:gsd-*` is the host's naming rule, not something this package can strip.
- **Plugin command invocation spelling is unverified in a live session** — the host's loader logs `72 command(s), 72 skill(s)` for the plugin, but a pre-auth headless `-p` run does not expand plugin-sourced commands, so `/gsd-codebuddy:gsd-<stem>` versus another form could not be observed without a logged-in session. Confirm from the `/` menu after `/reload-plugins`; traditional mode is unaffected.

## Verification procedure (run after touching projection code)

The strongest check is a byte-diff against a real installer run:

1. From the pinned gsd-core, run `node bin/install.js --codebuddy --global --config-dir <tmp>` (pipe newlines to answer its prompts), then move the tree aside.
2. Build this projection for the *same* root path (paths are baked into content), seeding the prior nonce by copying the official `gsd-core/workflows/` into the empty target first.
3. Diff the trees after normalizing `GSD_ARGS_END_{32 hex}`. Expected and intended deltas only: the commands that carry `$ARGUMENTS`, and `settings.json` (context-monitor gating). Skills, agents, hook scripts and the engine tree must match; the official install additionally contains the refresh corpus and the hook/script files this package deliberately does not ship.

For plugin mode (no auth needed):

1. Install into an isolated `CODEBUDDY_CONFIG_DIR` (`install --plugin --root <tmp>`), then run one `codebuddy -p "hi"` against it with the network blocked — the run stops at auth, which is fine.
2. Grep `<tmp>/logs/*/*.log` for `PluginLoaderManager`: it must report `65 agent(s), 72 command(s), 72 skill(s), 13 hook(s)` with `PluginRuntime … active=1`, and `HookManager`/`HookExecutor` lines prove the `SessionStart` hooks actually spawned.
3. Proving engine reachability: extract the `_GSD_SHIM_NAME` line from the cached `gsd-core/workflows/plan-phase.md` and run it with `HOME` pointed at an empty dir and **without** the plugin `bin/` on PATH (node must be on PATH). `GSD_TOOLS` must land on `<cache>/gsd-core/bin/gsd-tools.cjs` and `GSD_IDENTITY_STATUS` must be `ok`. Removing `_GSD_ENGINE_ROOT` from the line must fail closed — that is the negative control.
4. Live check (costs model tokens): `codebuddy -y -p "/gsd-codebuddy:gsd-onboard"` in an empty directory. It must reach `next_action.kind = new-project` with every tool call exiting 0, and the printed worktree root must be the **workspace**, not the plugin cache — a cache root there means `_GSD_RUNTIME_ROOT` was repointed. A `gsd-tools.cjs not found at <absolute path>` inside a tool *result* means the injection regressed (the same text inside the workflow body is just the shim source).
