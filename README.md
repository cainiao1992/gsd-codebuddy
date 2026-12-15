# GSD for CodeBuddy

![Release](https://img.shields.io/github/v/release/cainiao1992/gsd-codebuddy)

`gsd-codebuddy` is an Embeddable Orchestration System (EoS) that projects [GSD](https://github.com/open-gsd/gsd-core) — the spec-driven development system — into [CodeBuddy CLI](https://www.codebuddy.ai/docs/cli/overview) (Tencent). It is built against the GSD Host-Integration Interface (ADR-1239). Running `gsd-codebuddy install` takes GSD's source commands, agents, skills, hooks and engine and projects them into the CodeBuddy config directory (`~/.codebuddy/`, or `CODEBUDDY_CONFIG_DIR`), wiring GSD's lifecycle hooks into `settings.json` along the way — so GSD's spec-driven workflows (spec authoring, planning, task decomposition, code review) are available in CodeBuddy as `/gsd-*` slash commands, `gsd-*` subagents, skills, and hooks.

**Languages:** English · [简体中文](#chinese)

## Quick start (no install)

Requires Node 24+ — the version `@opengsd/gsd-core` itself requires. Run directly via `npx` without a global install:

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

`install` also sets GSD's machine-wide defaults — `~/.gsd/defaults.json` (or `$GSD_HOME/.gsd/defaults.json`), shared by every runtime — to `resolve_model_ids: "omit"` and `runtime: "codebuddy"`, exactly as gsd-core's own installer does. Without `omit`, the engine hands CodeBuddy subagents Claude's `opus`/`sonnet` aliases, which the host cannot resolve. A sidecar records what this install set; `uninstall` reverts a key only when no other install needs it and you have not changed it. An install made by an older version of this package lacks the defaults — run `install` again; `doctor` reports it until you do.

When `settings.json` has no `statusLine`, `install` points it at GSD's statusline (`hooks/gsd-statusline.js`). CodeBuddy passes the statusline a `context_window` block, and the script writes the metrics bridge `gsd-context-monitor.js` reads — so the agent is warned before the window runs out. An existing statusline is **never overwritten** (context warnings then stay off), and `--no-statusline` skips both. See § Statusline and context warnings.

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

- **Names are plugin-namespaced, and the projection rewrites the mentions.** The plugin reference states the manifest name "is used for component namespacing … the agent `agent-creator` from plugin `plugin-dev` will appear as `plugin-dev:agent-creator`." CodeBuddy therefore registers plugin commands and agents as `/gsd-codebuddy:gsd-plan-phase` and `gsd-codebuddy:gsd-executor`, while skills keep their bare names. Because GSD's prose says `/gsd-<stem>`, the plugin projection rewrites every mention of a **known** command (name list from the engine's command roster, Markdown only, paths and filenames excluded) to the namespaced form. Nothing else is added to the shipped content. Use traditional mode when you want the flat `/gsd-*` surface.
- **The CLI owns the lifecycle.** No manifest and no `settings.json` merge for the projection itself: `codebuddy plugin install` materializes the cache and writes `enabledPlugins`, and `uninstall --plugin` removes the marketplace (which uninstalls its plugins), the cache and the staged directory.

Making the bundled engine reachable from inside the workflows is not automatic: every projected workflow — and 18 agent definitions — open with a `gsd_run` shim that resolves `<root>/gsd-core/bin/gsd-tools.cjs` from the project root, then each runtime's config dir, then a `gsd_run` on `PATH`. A plugin lives in the versioned cache, which is none of those.

Three facts from a live v2.189.0 session, all verified rather than assumed:

- a plugin's `bin/` is **not** on the Bash PATH (`command -v gsd_run` → empty);
- `${CODEBUDDY_PLUGIN_ROOT}` is **not** exported to Bash **and not substituted in skill/command/agent content** — a transcript showed zero substituted paths and the literal token, leaving the model to hunt for the engine;
- hook configurations **are** substituted (the hook log shows the absolute cache path).

The current docs say a plugin's `bin/` joins the Bash PATH and that the root variable is substituted in content ([plugins-reference](https://www.codebuddy.cn/docs/cli/plugins-reference)); the projection does not depend on either claim. Baking absolute paths is correct on both behaviours.

The projection therefore:

1. **bakes the cache root** (`<config>/plugins/cache/<marketplace>/<plugin>/<version>`) into every content path, the same way a traditional install bakes its config dir;
2. **injects `_GSD_ENGINE_ROOT="<cache>"`** into the `gsd_run` shim and makes it the first resolution candidate — **without** touching `_GSD_RUNTIME_ROOT`, which workflows use as the project root (`--cwd`, `ONBOARDING_ROOT`). Repointing that variable (an earlier attempt) made onboarding offer to create `.planning/` inside the plugin cache;
3. keeps `${CODEBUDDY_PLUGIN_ROOT}` only in `hooks/hooks.json`, and ships `bin/gsd_run` as a PATH fallback for hosts that do honour the documented behaviour.

Verified end to end: the host loads the plugin (`65 agent(s), 73 command(s), 73 skill(s), 13 hook(s)`), fires its `SessionStart` hooks, and `/gsd-codebuddy:gsd-onboard` in an empty directory read `next_action.kind = new-project` from the engine — 2 tool calls, all exiting 0, nothing written to the workspace.

## Commands

| Command | Description |
|---|---|
| `gsd-codebuddy install [--no-statusline]` | Project GSD commands + agents + skills + hooks into the CodeBuddy config directory, bundle the `gsd-core/` engine with its `codebuddy` runtime marker, set GSD's machine-wide defaults, wire hooks and (when the slot is free) GSD's statusline into `settings.json`, and write the install manifest. |
| `gsd-codebuddy install --plugin` | Stage a local marketplace and install the same tree as a CodeBuddy plugin (user scope). |
| `gsd-codebuddy uninstall` | Remove every file recorded in the manifest, drop GSD hook entries and the GSD statusline from `settings.json`, revert the defaults this install set, and leave anything GSD didn't project untouched. |
| `gsd-codebuddy uninstall --plugin` | Uninstall the plugin, remove its marketplace registration, cache and staged directory, and revert the defaults. |
| `gsd-codebuddy descriptor` | Print the EoS descriptor (the 9 host-integration axis values) as JSON. `axes.dispatch` is the structured ADR-1239 object here; the EoS Registry entry carries a human summary string in that field instead. |
| `gsd-codebuddy doctor [--root <dir>]` | Diagnose the package and, when installed, the tree in `<root>`: gsd-core presence, the handshake, declared **and** engine-applied dispatch values, projection integrity, every tracked file, every registered hook, the statusline/monitor pair, the plugin cache, and the machine-wide defaults. Exit 1 on any broken install. |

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

One file outside the config dir is written too: `~/.gsd/defaults.json` (see § Install). A `settings.json` this install created is removed again on uninstall once nothing else lives in it; one that was already there always survives.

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
| `PostToolUse` | `Bash\|Edit\|Write\|MultiEdit\|Agent\|Task` | `gsd-context-monitor.js` (with GSD's statusline) | 10 s |

The context monitor is also registered on `SubagentStop`, `Stop`, `PreCompact` and `SubagentStart` for its debounce and compaction-watermark bookkeeping; only `PostToolUse` can inject `additionalContext` on CodeBuddy. Those five rows exist only when the install owns the statusline that feeds them (§ Statusline and context warnings).

User-facing command names inside the shipped hook messages are rewritten to the flat form this install registers (`/gsd-update`, `/gsd-pause-work`), not the `/gsd:` spelling the engine uses elsewhere.

Each command is built by gsd-core's own `buildHookCommand`: a node runner chain resolved **at hook-fire time** (baked absolute path → `command -v node` → well-known locations) rather than at install time, which matters because the hooks guide documents that commands run under the user's `$SHELL` on macOS/Linux with Git Bash enforced on Windows. The `timeout` field comes from the same hook schema family — the guide's `settings.json` example shows only `type`/`command`, while its frontmatter example documents `timeout: 5` — and gsd-core's blocking guards use 120 s.

Reinstalling strips GSD's own entries under this root before merging, so nothing double-registers, and hooks you authored — even in the same matcher group — survive both install and uninstall. `gsd-check-update*` is not shipped: GSD's npm self-update is meaningless here and would add a network call per session start.

## Statusline and context warnings

CodeBuddy passes a `statusLine` command a JSON payload that includes `context_window.current_usage`, `context_window_size` and `remaining_percentage` ([statusline reference](https://www.codebuddy.cn/docs/cli/statusline)). GSD already ships the two halves that consume it:

1. `gsd-statusline.js` renders the line and writes `<tmp>/claude-ctx-<session_id>.json`.
2. `gsd-context-monitor.js` reads that bridge on `PostToolUse` and returns `hookSpecificOutput.additionalContext` — a `CONTEXT WARNING` below 35% remaining, `CONTEXT CRITICAL` below 25%.

`install` wires both: it writes `settings.json → statusLine` only when the slot is empty, and registers the monitor only when it wrote that statusline. An existing statusline is left untouched and the monitor stays unregistered — it would read a bridge nobody writes. `--no-statusline` opts out, and `uninstall` removes the statusline only when it still points at this install's `gsd-statusline.js`.

Constraints: CodeBuddy runs a statusLine command through cmd.exe on Windows and GSD's command is POSIX shell, so the statusline (and with it context warnings) is skipped there. Plugin mode does not own `settings.json`, so it installs no statusline and no monitor.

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
- https://www.codebuddy.cn/docs/cli/statusline — `statusLine`, the `context_window` stdin payload, and the metrics GSD's context monitor reads
- https://www.codebuddy.cn/docs/cli/hooks-guide and https://www.codebuddy.cn/docs/cli/hooks — the current event reference (`PreToolUse`/`PostToolUse`/`Stop`/`SubagentStop`/`PreCompact`/`SessionStart`/…)
- https://www.codebuddy.cn/docs/cli/memory — memory file precedence (`CODEBUDDY.md` first, `AGENTS.md` fallback)
- https://www.codebuddy.cn/docs/cli/plugins-reference — component discovery, `${CODEBUDDY_PLUGIN_ROOT}` / `${CODEBUDDY_PLUGIN_DATA}`, `bin/` on the plugin PATH
- `codebuddy --version` (v2.191.0) — the build the statusline payload was exercised against; the live plugin transcript facts remain v2.189.0
- `codebuddy --help` / `codebuddy plugin --help` (CLI v2.189.0) — `--worktree`, `--effort`, `--plugin-dir`, plugin subcommands
- https://github.com/open-gsd/gsd-core/blob/next/docs/adr/1239-gsd-embeddable-orchestration-engine.md — the host-integration contract (axes, sub-field negotiate/fail-closed rules, amendments #2481 / #2584 / #3672)
- https://github.com/open-gsd/gsd-core/blob/next/docs/registries/README.md — EoS entry schema

## Known limitations

- **GSD runs flattened on CodeBuddy** — the engine's shipped registry entry declares `nested: false` / `maxDepth: 1`, so `query dispatch-should-flatten` returns `true` and plan/execute waves run inline instead of being dispatched to background agents. The declared `5` comes from the host docs, not from the registry. A registry refresh would not be sufficient on its own: CodeBuddy requires an agent definition to list `tools: Agent` before it may spawn, and GSD agents are projected with `name` + `description` only.
- **`dispatch.isolation` is declared but not applied** — the engine resolves isolation from its own registry, whose `codebuddy` entry still records `undocumented`, so `query dispatch-isolation` answers `none` and waves run sequentially. The install writes the `codebuddy` runtime marker so that lookup fails closed instead of falling through to `claude`/`harness-worktree` with a dispatch flag CodeBuddy's Agent tool does not take. Closing the gap needs an upstream entry carrying CodeBuddy's `--worktree` flag.
- **`maxConcurrency` is declared at 20 but applied at 1** — the registry carries the `undocumented` sentinel, which fail-closes to `1`. Set `GSD_DISPATCH_MAX_CONCURRENCY=20` if you want the engine to use the documented host ceiling.
- **Command bodies keep `$ARGUMENTS`, unlike gsd-core's converter** — the upstream CodeBuddy converter rewrites `$ARGUMENTS` to the prose placeholder `{{GSD_ARGS}}` for every artifact, which is right for model-invoked skills but wrong for the `/gsd-*` command surface: CodeBuddy substitutes `$ARGUMENTS` in a command template and renders an unknown `{{…}}` token as empty. Verified on CodeBuddy CLI v2.189.0 with inference blocked, by reading the persisted session transcript: `$ARGUMENTS` produced `<arguments>alpha beta</arguments>`; `{{GSD_ARGS}}` produced `<arguments></arguments>` (plus a trailing `ARGUMENTS: alpha beta`).
- **Context warnings need GSD's statusline** — they fire only when `install` wrote `settings.json → statusLine`. A statusline you configured yourself, `--no-statusline`, Windows (cmd.exe cannot run the POSIX command), or plugin mode leaves the monitor unregistered. `doctor` reports a statusline that was replaced after the install.
- **The global profile artifact is `~/.codebuddy/AGENTS.md`** — the engine's runtime policy names the instruction file `AGENTS.md`, which CodeBuddy loads at project level (and `CODEBUDDY.md` takes precedence when present). CodeBuddy's documented *user* memory is `~/.codebuddy/CODEBUDDY.md`, so a `/gsd-profile-user` global section may need renaming to be picked up. The workflow's display text still says `CLAUDE.md`; the engine writes `AGENTS.md`.
- **`gsd-check-update` is skipped by design** — GSD's npm self-update is meaningless inside an EoS install and would add a network call per session start. The two scripts are not shipped or registered.
- **No refresh corpus** — gsd-core's official install also copies the raw command/agent sources into `gsd-core/commands|agents/` so an in-place refresh can re-convert them after the npm tree is gone. This package re-projects from its pinned dependency instead, so those 137 duplicate files are not shipped.
- **Plugin mode needs the CLI on `PATH`** — `install --plugin` shells out to `codebuddy` (or `cbc`) for `plugin validate`, `plugin marketplace add` and `plugin install`. A failing plugin command can leave CodeBuddy's settings lock behind for a moment; the CLI retries the lock message and, if the host skips its `enabledPlugins` write, falls back to `codebuddy plugin enable`.
- **Headless `-p` needs `-y`, or every tool call is denied** — without it CodeBuddy refuses Bash/Read/Write in non-interactive mode ("该工具需要审批，但当前是非交互模式"), which looks like a broken install. The command body is still delivered; only tool execution is blocked.
- **Engine JSON still prints flat command names** — the projection rewrites prose, but `gsd_run` output such as `next_action.command` / `handoff_commands` is generated at runtime as `/gsd-<stem>`, which does not resolve in plugin mode. No instruction is injected to hide that, so a model that echoes the JSON verbatim hands the user the flat form; in practice it maps it to the namespaced command (observed printing `/gsd-codebuddy:gsd-onboard`). Traditional mode has no such gap.
- **Plugin content is not relocatable** — paths are baked to the versioned cache, so moving the plugin directory by hand breaks it. Reinstalling (or a version bump) re-bakes the new path; `install --plugin` warns when the cache is not where the content points.
- **One host-side duplicate is possible** — the official `gsd-core` plugin (a `.claude-plugin` marketplace install) registers the same `/gsd-*` surface under its own namespace. `doctor` warns when it finds one; uninstall it before relying on this package.
- **gsd-core is pinned** to `1.25.0` — the version whose converters, hook tables and registry entry this projection was diffed against. `.github/workflows/upgrade-gsd-core.yml` re-runs the parity test against each new release before it commits a bump.

## How it works

1. Depends on `@opengsd/gsd-core` (installed automatically as a regular npm dependency).
2. Reads GSD's source commands (`commands/gsd/*.md`), agents (`agents/gsd-*.md`), hook scripts and the `gsd-core/` engine from the package.
3. Reuses gsd-core's own CodeBuddy converters and path-prefix rewriter — commands through `convertClaudeCommandToCodebuddyCommand`, skills through `convertClaudeCommandToCodebuddySkill` (derived from the command sources, exactly as the official installer does), agents through `convertClaudeAgentToCodebuddyAgent` plus the descriptor's agent pipeline. There is no second conversion implementation in this repo.
4. Writes projected files to `~/.codebuddy/commands/` (flat `gsd-<name>.md` → `/gsd-<name>`), `agents/`, `skills/`, and `hooks/` (the scripts the engine's hook tables reference, `gsd-statusline.js`, plus the `hooks/lib/` helpers they require — discovered, not listed).
5. Restores `$ARGUMENTS` in command bodies only (see § Known limitations for the verification), leaving skills on the upstream `{{GSD_ARGS}}` convention.
6. Bundles the `gsd-core/` engine plus the package-root `scripts/` files the engine requires at runtime. The projected workflows — and the 18 agent definitions that carry one — open with a `gsd_run` shim that resolves `<configDir>/gsd-core/bin/gsd-tools.cjs` first, so shipping commands, agents and skills without the engine would leave every workflow unable to reach it.
7. Writes `gsd-core/.gsd-runtime` containing `codebuddy` and `gsd-core/VERSION`. The marker stops the engine's runtime chain (`GSD_RUNTIME` → `config.runtime` → marker → `claude`) from falling through to `claude`; `VERSION` is the engine's primary version source.
8. Sets `resolve_model_ids: "omit"` and `runtime: "codebuddy"` in GSD's machine-wide `~/.gsd/defaults.json`, with the same rules and provenance sidecar as gsd-core's own installer, so subagents never resolve to Claude's model aliases.
9. Merges descriptor-gated hook events into `settings.json` (preserves existing user hooks, deduplicates, strips stale GSD entries under this root first). When the statusline slot is free, it points `statusLine` at `hooks/gsd-statusline.js` and registers `gsd-context-monitor.js`.
10. Tracks installed files in `.gsd-codebuddy-manifest.json` for clean uninstall, including whether the install created `settings.json` and whether it wrote the statusline. Engine runtime state under `~/.codebuddy/.gsd/` (e.g. the dispatch-isolation sentinel) is written by the engine during use and is deliberately left alone.

## Development

```bash
npm install
npm run lint        # node --check on every source file
npm test            # node --test
```

No build step. Zero runtime dependencies besides `@opengsd/gsd-core`.

`npm test` includes a golden-master parity test: it runs gsd-core's official `--codebuddy` installer into a throwaway HOME and compares the trees file for file, so an upstream pipeline change fails in CI instead of drifting silently. The plugin lifecycle runs against a stub CLI on `PATH`; `GSD_CODEBUDDY_REAL_CLI=1 npm test` adds a round-trip through a real CodeBuddy install. One end-to-end case runs the installed statusline with a CodeBuddy-shaped `context_window` payload and then the installed monitor against the bridge it wrote, so the context-warning chain is exercised, not assumed.

Every test gets a throwaway HOME: nothing touches the real `~/.codebuddy` or `~/.gsd`. CI runs lint, tests and `doctor` on Node 24, and the daily upgrade workflow re-runs them before committing a new gsd-core pin.

## License

Apache-2.0

---

<a id="chinese"></a>

## 中文说明

**Languages:** [English](#gsd-for-codebuddy) · 简体中文

`gsd-codebuddy` 是 [GSD](https://github.com/open-gsd/gsd-core)（一套 spec-driven development 工作流）的 **CodeBuddy EoS 适配器**。它不实现自己的规划逻辑，而是把 `@opengsd/gsd-core` 中的命令、Agent、技能、hooks 和引擎投影到 CodeBuddy，让 GSD 的流程以 `/gsd-*` 命令、`gsd-*` 子代理和 hooks 的形式可用。实现基于 GSD 的 Host-Integration Interface（ADR-1239）。

### 两种安装方式

| | 传统模式（文件投影） | 插件模式 |
|---|---|---|
| 命令 | `gsd-codebuddy install` | `gsd-codebuddy install --plugin` |
| 文件位置 | `~/.codebuddy/{commands,agents,skills,hooks,gsd-core}` | `~/.codebuddy/plugins/cache/<marketplace>/<plugin>/<version>` |
| 命令名 | 扁平 `/gsd-*` | 命名空间 `/gsd-codebuddy:gsd-*` |
| 管理方式 | 本包 manifest + SHA-256 哈希保护 | CodeBuddy 插件系统 |
| statusline / 上下文告警 | 支持 | 不支持（插件不拥有 `settings.json`） |

### 快速开始

需要 Node 24+（`@opengsd/gsd-core` 本身的要求）。

```bash
# 传统模式：文件写入 ~/.codebuddy
npx -y github:cainiao1992/gsd-codebuddy install

# 插件模式：构建本地 marketplace，再通过 CodeBuddy CLI 安装
npx -y github:cainiao1992/gsd-codebuddy install --plugin

# 检查 / 卸载
npx -y github:cainiao1992/gsd-codebuddy doctor
npx -y github:cainiao1992/gsd-codebuddy uninstall [--plugin]
```

默认目标是 `~/.codebuddy`，可用 `--root <dir>` 或 `CODEBUDDY_CONFIG_DIR` 覆盖。安装完成后在 CodeBuddy 中执行 `/reload-plugins` 或新开会话。

### 安装做了什么

- 投影 73 个命令、73 个 skills、65 个 agents、hooks 脚本和完整 `gsd-core` 引擎；
- 将 GSD 的 hooks 合并进 `settings.json`，保留你已有的 hooks，不重复注册；
- 设置 `~/.gsd/defaults.json` 的 `resolve_model_ids: "omit"` 和 `runtime: "codebuddy"`，避免 CodeBuddy 子代理解析到 Claude 的 `opus`/`sonnet` 别名，并记录 provenance，卸载时按需回滚；
- 若 `settings.json` 中没有 `statusLine`，写入 GSD 的 statusline 并注册 `gsd-context-monitor`：CodeBuddy 会把 `context_window` 传给 statusline，上下文不足时向 Agent 注入 `CONTEXT WARNING` / `CONTEXT CRITICAL`；
- 写入 `.gsd-codebuddy-manifest.json`，卸载时按清单和哈希精确删除。

已有 `statusLine` 不会被覆盖（此时上下文告警不启用）；`--no-statusline` 可跳过 statusline 与告警。

### 常用命令

```bash
gsd-codebuddy install [--plugin] [--root <dir>] [--force] [--no-statusline]
gsd-codebuddy uninstall [--plugin] [--root <dir>]
gsd-codebuddy doctor [--root <dir>]
gsd-codebuddy descriptor
```

- `--force`：仅传统模式，覆盖你手动改过的投影文件；
- `doctor`：检查 gsd-core、handshake、实际安装文件、hooks、statusline/monitor 配对、插件缓存和机器级 defaults，任一损坏以退出码 1 结束；
- `uninstall`：删除清单内文件、GSD hooks 和本安装写入的 statusline；你原有的配置和 hooks 不受影响。

### 主要限制

- **CodeBuddy 上 GSD 的嵌套派发被压平**：gsd-core 的注册表仍记录 `nested: false` / `maxDepth: 1`，plan/execute 的 wave 会内联执行。需要更高并发可设置 `GSD_DISPATCH_MAX_CONCURRENCY`。
- **插件模式命令带命名空间**：使用 `/gsd-codebuddy:gsd-plan-phase` 等形式；插件模式没有 statusline，因此没有上下文告警。
- **Windows 不支持 statusline / 上下文告警**：CodeBuddy 在 Windows 用 cmd.exe 执行 statusLine，而 GSD 的命令是 POSIX shell。
- **插件内容路径是烘焙的**：不要手动移动插件缓存目录，升级或重装会重新烘焙路径。
- **gsd-core 固定为 1.25.0**：升级由 CI 的 parity 测试（与官方 `--codebuddy` 安装器逐文件对比）把关。

### 开发

```bash
npm install
npm run lint
npm test
```

测试全部使用临时 HOME，不会写入真实的 `~/.codebuddy` 或 `~/.gsd`。`npm test` 包含与官方安装器的 parity 对比和 statusline → bridge → context-monitor 的端到端验证；`GSD_CODEBUDDY_REAL_CLI=1 npm test` 会额外跑一次真实 CodeBuddy CLI 的插件回环。

### 相关链接

- 仓库：https://github.com/cainiao1992/gsd-codebuddy
- 发布：https://github.com/cainiao1992/gsd-codebuddy/releases
- GSD 引擎：https://github.com/open-gsd/gsd-core
- CodeBuddy CLI 文档：https://www.codebuddy.cn/docs/
