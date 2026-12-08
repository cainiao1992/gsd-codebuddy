# GSD for CodeBuddy

![Release](https://img.shields.io/github/v/release/cainiao1992/gsd-codebuddy)

`gsd-codebuddy` is an Embeddable Orchestration System (EoS) that projects [GSD](https://github.com/open-gsd/gsd-core) — the spec-driven development system — into [CodeBuddy CLI](https://www.codebuddy.ai/docs/cli/overview) (Tencent). It is built against the GSD Host-Integration Interface (ADR-1239). Running `gsd-codebuddy install` takes GSD's source commands, agents, skills, hooks and engine and projects them into the CodeBuddy config directory (`~/.codebuddy/`, or `CODEBUDDY_CONFIG_DIR`), wiring GSD's lifecycle hooks into `settings.json` along the way — so GSD's spec-driven workflows (spec authoring, planning, task decomposition, code review) are available in CodeBuddy as `/gsd-*` slash commands, `gsd-*` subagents, skills, and hooks.

## Quick start (no install)

Run directly via `npx` without a global install:

```bash
npx -y github:cainiao1992/gsd-codebuddy install
```

This fetches the package on-the-fly, projects GSD into your CodeBuddy config directory, and writes the install manifest. All commands work the same way:

```bash
npx -y github:cainiao1992/gsd-codebuddy uninstall
npx -y github:cainiao1992/gsd-codebuddy doctor
```

## Install

```bash
npm install --global github:cainiao1992/gsd-codebuddy
gsd-codebuddy install
```

The default target is `~/.codebuddy`. Override it with `--root` or `CODEBUDDY_CONFIG_DIR`:

```bash
gsd-codebuddy install --root /custom/codebuddy-config
CODEBUDDY_CONFIG_DIR=/custom/codebuddy-config gsd-codebuddy install
```

On a TTY the installer prompts for the config directory with `~/.codebuddy` as the default; in non-interactive environments (CI, pipes) that default is used directly. The same priority applies to `uninstall` and to plugin mode: `--root` → `CODEBUDDY_CONFIG_DIR` → prompt → `~/.codebuddy`.

To remove every file this package projected (tracked via the install manifest) and drop GSD's hook entries from `settings.json`:

```bash
gsd-codebuddy uninstall
```

## Plugin mode

As an alternative to the traditional file projection, `gsd-codebuddy` can package GSD as a [CodeBuddy plugin](https://www.codebuddy.ai/docs/cli/plugins) and install it through the standard plugin lifecycle. The manifest lives at `.codebuddy-plugin/plugin.json` (the [plugin reference](https://www.codebuddy.ai/docs/cli/plugins-reference) documents `.codebuddy-plugin/` as the preferred metadata directory, with `.workbuddy-plugin/` and `.claude-plugin/` accepted for compatibility), and the generated tree carries commands, agents, skills, hooks, the `scripts/` closure and the bundled `gsd-core/` engine so every reference resolves inside the plugin root.

```bash
# Generate + install as a user-scope plugin
gsd-codebuddy install --plugin

# Uninstall the plugin, its marketplace registration and staged files
gsd-codebuddy uninstall --plugin
```

Under the hood the CLI stages a one-plugin local marketplace in `<config>/gsd-codebuddy-plugin/` and runs the host's own commands:

```bash
codebuddy plugin marketplace add <config>/gsd-codebuddy-plugin --name gsd-codebuddy-local
codebuddy plugin install gsd-codebuddy@gsd-codebuddy-local --scope user
```

CodeBuddy does not use the marketplace source in place: it copies the plugin into its versioned cache at `~/.codebuddy/plugins/cache/<marketplace>/<plugin>/<version>`. Because a same-version reinstall is a no-op for that cache, `install --plugin` removes the marketplace first (which uninstalls the plugin) and then re-installs. Both manifests are checked with `codebuddy plugin validate` before install; a rejection aborts without touching the host state.

Two differences from the traditional install are worth knowing before choosing:

- **Names are plugin-namespaced, and the projection rewrites the mentions.** The plugin reference states the manifest name "is used for component namespacing … the agent `agent-creator` from plugin `plugin-dev` will appear as `plugin-dev:agent-creator`." CodeBuddy therefore registers plugin commands and agents as `/gsd-codebuddy:gsd-plan-phase` and `gsd-codebuddy:gsd-executor`, while skills keep their bare names. Because GSD's prose and handoffs say `/gsd-<stem>`, the plugin projection rewrites every mention of a **known** command (name list from the engine's command roster, Markdown only, paths and filenames excluded) to the namespaced form, and appends a `<runtime_note>` to all 144 entry points telling the model to translate engine output (`next_action.command`, `handoff_commands`) the same way. Use traditional mode when you want the flat `/gsd-*` surface.
- **The CLI owns the lifecycle.** No manifest and no `settings.json` merge for the projection itself: `codebuddy plugin install` materializes the cache and writes `enabledPlugins`, and `uninstall --plugin` removes the marketplace (which uninstalls its plugins), the cache and the staged directory.

Making the bundled engine reachable from inside the workflows is not automatic: every projected workflow — and 18 agent definitions — open with a `gsd_run` shim that resolves `<root>/gsd-core/bin/gsd-tools.cjs` from the project root, then each runtime's config dir, then a `gsd_run` on `PATH`. A plugin lives in the versioned cache, which is none of those.

Three facts from a live v2.189.0 session, all verified rather than assumed:

- a plugin's `bin/` is **not** on the Bash PATH (`command -v gsd_run` → empty);
- `${CODEBUDDY_PLUGIN_ROOT}` is **not** exported to Bash **and not substituted in skill/command/agent content** — a transcript showed zero substituted paths and the literal token, leaving the model to hunt for the engine;
- hook configurations **are** substituted (the hook log shows the absolute cache path).

The projection therefore:

1. **bakes the cache root** (`<config>/plugins/cache/<marketplace>/<plugin>/<version>`) into every content path, the same way a traditional install bakes its config dir;
2. **injects `_GSD_ENGINE_ROOT="<cache>"`** into the `gsd_run` shim and makes it the first resolution candidate — **without** touching `_GSD_RUNTIME_ROOT`, which workflows use as the project root (`--cwd`, `ONBOARDING_ROOT`). Repointing that variable (an earlier attempt) made onboarding offer to create `.planning/` inside the plugin cache;
3. keeps `${CODEBUDDY_PLUGIN_ROOT}` only in `hooks/hooks.json`, and ships `bin/gsd_run` as a PATH fallback for hosts that do honour the documented behaviour.

Verified end to end: the host loads the plugin (`65 agent(s), 72 command(s), 72 skill(s), 13 hook(s)`), fires its `SessionStart` hooks, and `/gsd-codebuddy:gsd-onboard` in an empty directory read `next_action.kind = new-project` from the engine — 2 tool calls, all exiting 0, nothing written to the workspace.

## Commands

| Command | Description |
|---|---|
| `gsd-codebuddy install` | Project GSD commands + agents + skills + hooks into the CodeBuddy config directory, bundle the `gsd-core/` engine with its `codebuddy` runtime marker, wire hooks into `settings.json`, and write the install manifest. |
| `gsd-codebuddy install --plugin` | Stage a local marketplace and install the same tree as a CodeBuddy plugin (user scope). |
| `gsd-codebuddy uninstall` | Remove every file recorded in the manifest and drop GSD hook entries from `settings.json`; leaves anything GSD didn't project untouched. |
| `gsd-codebuddy uninstall --plugin` | Uninstall the plugin, remove its marketplace registration, cache and staged directory. |
| `gsd-codebuddy descriptor` | Print the EoS descriptor (the 9 host-integration axis values) as JSON. `axes.dispatch` is the structured ADR-1239 object here; the EoS Registry entry carries a human summary string in that field instead. |
| `gsd-codebuddy doctor` | Diagnose the local install: verify gsd-core is present, run the handshake, print the declared **and** engine-applied dispatch values, report projection counts, and fail if a registered hook points at a script the projection does not ship. |

`install` refuses to write **anything** when a tracked file was modified since the last install (hash-protected manifest). Revert the file or re-run with `--force`.

## Projection layout

```
~/.codebuddy/
├── commands/gsd-<name>.md        # /gsd-<name> slash commands (flat — see below)
├── agents/gsd-<name>.md          # gsd-* subagents, full + .compact variants
├── skills/gsd-<name>/SKILL.md    # model-invocable skills (user-invocable: false)
├── hooks/                        # GSD hook scripts + hooks/lib helpers + package.json
├── scripts/                      # package-root scripts the engine requires at runtime
├── gsd-core/                     # engine (bin/gsd-tools.cjs, workflows, references, ...)
│   ├── VERSION                   # installer-written, read by every version gate
│   └── .gsd-runtime              # runtime marker: "codebuddy"
├── settings.json                 # GSD hook registrations merged into your hooks
└── .gsd-codebuddy-manifest.json  # installed paths + SHA-256
```

Commands are emitted **flat** as `commands/gsd-<stem>.md`. The slash-commands reference documents that subdirectories register as colon namespaces (`commands/frontend/build.md` → `/frontend:build`), so a nested `commands/gsd/<stem>.md` would register as `/gsd:<stem>` — not the flat form GSD's prose and this integration use.

Hook registrations, descriptor-gated from gsd-core's own tables (see § Axis provenance for the gating rules):

| Event | Matcher | Hook | Timeout |
|---|---|---|---|
| `SessionStart` | — | `gsd-path-export.js` | 5 s |
| `SessionStart` | — | `gsd-session-state.sh` (opt-in via config) | — |
| `PreToolUse` | `Write\|Edit` | `gsd-prompt-guard.js` | 120 s |
| `PreToolUse` | `Write\|Edit` | `gsd-read-guard.js` | 5 s |
| `PreToolUse` | `Bash\|Edit\|Write\|MultiEdit` | `gsd-workflow-guard.js` (opt-in) | 120 s |
| `PreToolUse` | `Write\|Edit\|MultiEdit` | `gsd-worktree-path-guard.js` | 120 s |
| `PreToolUse` | `Agent\|Task` | `gsd-agent-isolation-guard.js` | 120 s |
| `PreToolUse` | `Write` | `gsd-write-guard.js` | 120 s |
| `PreToolUse` | `Read\|Grep\|Bash` | `gsd-secret-read-guard.js` | 120 s |
| `PreToolUse` | `Bash` | `gsd-validate-commit.sh` (opt-in) | 120 s |
| `PostToolUse` | `Read` | `gsd-read-injection-scanner.js` | 5 s |
| `PostToolUse` | `Bash` | `gsd-graphify-update.sh` (opt-in) | 5 s |
| `PostToolUse` | `Write\|Edit` | `gsd-phase-boundary.sh` (opt-in) | 5 s |

Each command is built by gsd-core's own `buildHookCommand`: a node runner chain resolved **at hook-fire time** (baked absolute path → `command -v node` → well-known locations) rather than at install time, which matters because the hooks guide documents that commands run under the user's `$SHELL` on macOS/Linux with Git Bash enforced on Windows. The `timeout` field comes from the same hook schema family — the guide's `settings.json` example shows only `type`/`command`, while its frontmatter example documents `timeout: 5` — and gsd-core's blocking guards use 120 s.

Reinstalling strips GSD's own entries under this root before merging, so nothing double-registers, and hooks you authored — even in the same matcher group — survive both install and uninstall. `gsd-check-update*` is not shipped: GSD's npm self-update is meaningless here and would add a network call per session start.

## Axis provenance

Each GSD host-integration axis, the negotiated value, and the source it was derived from. ADR-1239 defines **eight required axes** under `interactions.axes` plus the optional ninth, `effortSurface` (added by amendment #2481); this integration declares all nine, and the `dispatch` sub-fields individually.

| Axis | Value | Source | Evidence |
|---|---|---|---|
| embeddingMode | declarative | https://www.codebuddy.ai/docs/cli/plugins-reference + https://www.codebuddy.ai/docs/cli/sdk | Commands, skills and agents are Markdown files — the plugin reference requires `commands/`, `agents/`, `skills/` and `hooks/` to live at the plugin root, outside `.codebuddy-plugin/`. There is no in-process plugin API: the SDK "is not for building plugins that run inside CodeBuddy. It's an external SDK for standalone applications" |
| commandSurface | slash-file | https://www.codebuddy.ai/docs/cli/slash-commands | "Create a `~/.codebuddy/commands/` folder in your user home directory. Commands here are available across all your projects … a `test.md` file will automatically be registered as the `/test` command" |
| dispatch.namedDispatch | true | https://www.codebuddy.ai/docs/cli/sub-agents | "Request a specific sub-agent by mentioning it in your command"; user-level agents live in `~/.codebuddy/agents/`, project-level in `.codebuddy/agents/` and take priority on name conflicts |
| dispatch.nested | true | https://www.codebuddy.ai/docs/cli/sub-agents | "Sub-agent nesting depth is capped at 5 levels (main session is level 0, not configurable)" — nesting is available when the definition opts in |
| dispatch.maxDepth | 5 | https://www.codebuddy.ai/docs/cli/sub-agents | Same statement; "only agents with `tools: Agent` explicitly listed in their definition can continue nesting" |
| dispatch.background | true | https://www.codebuddy.ai/docs/cli/sub-agents | "Launch a background agent using the `run_in_background: true` parameter"; "The task immediately returns a task ID without blocking the main conversation"; the `background` frontmatter field makes a sub-agent always run detached |
| dispatch.subagentToolkit | full | https://www.codebuddy.ai/docs/cli/sub-agents | "`tools` … Comma-separated list of specific tools. If omitted, inherits all tools from the main thread" — including MCP tools |
| dispatch.backgroundDispatch | undocumented | https://www.codebuddy.ai/docs/cli/sub-agents | The pages document background execution and a general nesting cap, but never state whether a **background** sub-agent may itself dispatch. ADR-1239 fail-closes the sentinel to `false` |
| dispatch.isolation | harness-worktree | https://www.codebuddy.ai/docs/cli/plugins-reference + `codebuddy --help` (v2.189.0) | Plugin agents declare `isolation` — "The only valid value for `isolation` is \"worktree\"" — and the `WorktreeCreate` event fires "when a worktree is created via `--worktree` or `isolation: \"worktree\"`". The session-level primitive is `-w, --worktree [name]` ("Create a git worktree and start the session in it"). GSD passes the host's flag and calls no git itself |
| dispatch.maxConcurrency | 20 | https://www.codebuddy.ai/docs/cli/sub-agents | "Each root session tree runs at most 20 sub-agents concurrently by default; adjustable via `CODEBUDDY_CODE_MAX_CONCURRENT_SUBAGENTS` (positive integer, cannot be disabled)" |
| modelMode | passive | https://www.codebuddy.ai/docs/cli/sub-agents | `model` is a per-agent frontmatter field ("Model ID, name or alias … or `inherit`/`default`"); GSD never drives model selection at dispatch time |
| hookBus | host | https://www.codebuddy.ai/docs/cli/hooks-guide | Hooks are declared in `settings.json` as `hooks → <event> → [{ matcher, hooks: [{ type: "command", command }] }]`; "Hook commands are executed using the user's default shell (`$SHELL`) on macOS/Linux, and Git Bash is enforced on Windows" |
| stateIO | filesystem | https://www.codebuddy.ai/docs/cli/settings | "Storage operates in non-sandboxed mode by default … Default: Full filesystem access governed by permission rules"; GSD state lives in `.planning/` |
| transport | mcp | https://www.codebuddy.ai/docs/cli/cli-reference | "MCP (Model Context Protocol) is built-in as a core feature"; `codebuddy mcp` configures servers, plugins can bundle `mcp.json`/`mcpServers` |
| runtime | node | https://www.codebuddy.ai/docs/cli/sdk | "TypeScript/JavaScript: Node.js >= 18.20"; hooks run as `node …` and the runner chain resolves the interpreter at fire time |
| effortSurface | argv | `codebuddy --help` (v2.189.0) + https://www.codebuddy.ai/docs/cli/sub-agents | `--effort <level>` — "Reasoning effort level (minimal, low, medium, high, xhigh, max)" — plus the per-agent `effort` frontmatter ("Reasoning intensity: minimal / low / medium / high / xhigh / max; inherits session intensity if omitted") |

Negotiated profile: **declarative-cli** (declarative + slash-file).

### Declared vs. applied

The table above is the **host's documented capability**. What the engine actually applies comes from *its own* registry entry for `codebuddy`, which gsd-core still ships from the pre-v2.1xx sub-agent model:

| Sub-axis | Declared here | Engine registry | Applied |
|---|---|---|---|
| `nested` / `maxDepth` | `true` / `5` | `false` / `1` | flattened — waves run inline |
| `backgroundDispatch` | `undocumented` → `false` | `false` | `false` |
| `isolation` | `harness-worktree` | `undocumented` | `none` — sequential |
| `maxConcurrency` | `20` | `undocumented` | `1` |

`gsd-codebuddy doctor` prints both sides and the resulting flatten verdict. Declaring less would not change the runtime: the engine reads its registry, not this package's descriptor. The one runtime knob is `GSD_DISPATCH_MAX_CONCURRENCY`, which the engine consults before its registry.

## Sources consulted

- https://www.codebuddy.ai/docs/cli/sub-agents — sub-agents, nesting, background execution, concurrency
- https://www.codebuddy.ai/docs/cli/skills — skills and `SKILL.md`
- https://www.codebuddy.ai/docs/cli/slash-commands — custom commands, frontmatter, `$ARGUMENTS`, subdirectory namespacing
- https://www.codebuddy.ai/docs/cli/hooks-guide — `settings.json` hooks, events, execution environment
- https://www.codebuddy.ai/docs/cli/hooks — the hook reference the guide points at
- https://www.codebuddy.ai/docs/cli/plugins — plugin system overview
- https://www.codebuddy.ai/docs/cli/plugins-reference — plugin manifest, component namespacing, plugin agents, hook events, env vars
- https://www.codebuddy.ai/docs/cli/plugin-marketplaces — marketplace manifest, local-directory sources, versioned cache
- https://www.codebuddy.ai/docs/cli/settings — settings scopes and filesystem access
- https://www.codebuddy.ai/docs/cli/cli-reference — CLI commands, MCP
- https://www.codebuddy.ai/docs/cli/sdk — SDK, runtime requirements
- https://www.codebuddy.ai/docs/cli/memory — `CODEBUDDY.md`, `AGENTS.md` fallback
- `codebuddy --help` / `codebuddy plugin --help` (CLI v2.189.0) — `--worktree`, `--effort`, `--plugin-dir`, plugin subcommands
- https://github.com/open-gsd/gsd-core/blob/next/docs/adr/1239-gsd-embeddable-orchestration-engine.md — the host-integration contract (axes, sub-field negotiate/fail-closed rules, amendments #2481 / #2584 / #3672)
- https://github.com/open-gsd/gsd-core/blob/next/docs/registries/README.md — EoS entry schema

## Known limitations

- **GSD runs flattened on CodeBuddy** — the engine's shipped registry entry declares `nested: false` / `maxDepth: 1`, so `query dispatch-should-flatten` returns `true` and plan/execute waves run inline instead of being dispatched to background agents. The declared `5` comes from the host docs, not from the registry. A registry refresh would not be sufficient on its own: CodeBuddy requires an agent definition to list `tools: Agent` before it may spawn, and GSD agents are projected with `name` + `description` only.
- **`dispatch.isolation` is declared but not applied** — the engine resolves isolation from its own registry, whose `codebuddy` entry still records `undocumented`, so `query dispatch-isolation` answers `none` and waves run sequentially. The install writes the `codebuddy` runtime marker so that lookup fails closed instead of falling through to `claude`/`harness-worktree` with a dispatch flag CodeBuddy's Agent tool does not take. Closing the gap needs an upstream entry carrying CodeBuddy's `--worktree` flag.
- **`maxConcurrency` is declared at 20 but applied at 1** — the registry carries the `undocumented` sentinel, which fail-closes to `1`. Set `GSD_DISPATCH_MAX_CONCURRENCY=20` if you want the engine to use the documented host ceiling.
- **Command bodies keep `$ARGUMENTS`, unlike gsd-core's converter** — the upstream CodeBuddy converter rewrites `$ARGUMENTS` to the prose placeholder `{{GSD_ARGS}}` for every artifact, which is right for model-invoked skills but wrong for the `/gsd-*` command surface: CodeBuddy substitutes `$ARGUMENTS` in a command template and renders an unknown `{{…}}` token as empty. Verified on CodeBuddy CLI v2.189.0 with inference blocked, by reading the persisted session transcript: `$ARGUMENTS` produced `<arguments>alpha beta</arguments>`; `{{GSD_ARGS}}` produced `<arguments></arguments>` (plus a trailing `ARGUMENTS: alpha beta`).
- **The context monitor is not registered on any event** — CodeBuddy's descriptor declares `context-warnings` unsupported because no statusline writes the metrics file `gsd-context-monitor.js` reads. gsd-core's own installer strips only the `PostToolUse` row and still registers four lifecycle rows; this integration drops all of them.
- **`gsd-check-update` is skipped by design** — GSD's npm self-update is meaningless inside an EoS install and would add a network call per session start. The two scripts are not shipped or registered.
- **No refresh corpus** — gsd-core's official install also copies the raw command/agent sources into `gsd-core/commands|agents/` so an in-place refresh can re-convert them after the npm tree is gone. This package re-projects from its pinned dependency instead, so those 137 duplicate files are not shipped.
- **Plugin mode needs the CLI on `PATH`** — `install --plugin` shells out to `codebuddy` (or `cbc`) for `plugin validate`, `plugin marketplace add` and `plugin install`. A failing plugin command can leave CodeBuddy's settings lock behind for a moment; the CLI retries the lock message and, if the host skips its `enabledPlugins` write, falls back to `codebuddy plugin enable`.
- **Headless `-p` needs `-y`, or every tool call is denied** — without it CodeBuddy refuses Bash/Read/Write in non-interactive mode ("该工具需要审批，但当前是非交互模式"), which looks like a broken install. The command body is still delivered; only tool execution is blocked.
- **Engine JSON still prints flat command names** — the projection rewrites prose and adds a `<runtime_note>` to every entry point, but `gsd_run` output such as `next_action.command` / `handoff_commands` is generated at runtime as `/gsd-<stem>`. The model translates it (verified: the handoff printed `/gsd-codebuddy:gsd-onboard`), yet raw engine output read by a human still shows the flat form.
- **Plugin content is not relocatable** — paths are baked to the versioned cache, so moving the plugin directory by hand breaks it. Reinstalling (or a version bump) re-bakes the new path; `install --plugin` warns when the cache is not where the content points.
- **One host-side duplicate is possible** — the official `gsd-core` plugin (a `.claude-plugin` marketplace install) registers the same `/gsd-*` surface under its own namespace. `doctor` warns when it finds one; uninstall it before relying on this package.
- **gsd-core is pinned** to `1.24.0` — the version whose converters, hook tables and registry entry this projection was diffed against.

## How it works

1. Depends on `@opengsd/gsd-core` (installed automatically as a regular npm dependency).
2. Reads GSD's source commands (`commands/gsd/*.md`), agents (`agents/gsd-*.md`), hook scripts and the `gsd-core/` engine from the package.
3. Reuses gsd-core's own CodeBuddy converters and path-prefix rewriter — commands through `convertClaudeCommandToCodebuddyCommand`, skills through `convertClaudeCommandToCodebuddySkill` (derived from the command sources, exactly as the official installer does), agents through `convertClaudeAgentToCodebuddyAgent` plus the descriptor's agent pipeline. There is no second conversion implementation in this repo.
4. Writes projected files to `~/.codebuddy/commands/` (flat `gsd-<name>.md` → `/gsd-<name>`), `agents/`, `skills/`, and `hooks/` (the scripts the engine's hook tables reference, plus the `hooks/lib/` helpers they require — discovered, not listed).
5. Restores `$ARGUMENTS` in command bodies only (see § Known limitations for the verification), leaving skills on the upstream `{{GSD_ARGS}}` convention.
6. Bundles the `gsd-core/` engine plus the package-root `scripts/` files the engine requires at runtime. The projected workflows — and the 18 agent definitions that carry one — open with a `gsd_run` shim that resolves `<configDir>/gsd-core/bin/gsd-tools.cjs` first, so shipping commands, agents and skills without the engine would leave every workflow unable to reach it.
7. Writes `gsd-core/.gsd-runtime` containing `codebuddy` and `gsd-core/VERSION`. The marker stops the engine's runtime chain (`GSD_RUNTIME` → `config.runtime` → marker → `claude`) from falling through to `claude`; `VERSION` is the engine's primary version source.
8. Merges descriptor-gated hook events into `settings.json` (preserves existing user hooks, deduplicates, strips stale GSD entries under this root first).
9. Tracks installed files in `.gsd-codebuddy-manifest.json` for clean uninstall. Engine runtime state under `~/.codebuddy/.gsd/` (e.g. the dispatch-isolation sentinel) is written by the engine during use and is deliberately left alone.

## License

Apache-2.0
