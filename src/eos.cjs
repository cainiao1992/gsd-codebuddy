'use strict';

/**
 * gsd-codebuddy — EoS core module.
 *
 * Declares CodeBuddy's host-integration axes (sourced from www.codebuddy.cn/docs/cli/*
 * and from the installed CLI's own `codebuddy --help` output), runs the GSD
 * host-integration handshake against the installed @opengsd/gsd-core, and exposes the
 * declarative adapter that install/uninstall consume.
 *
 * Every axis value traces to a cited CodeBuddy CLI source — see README § Axis provenance.
 */

const path = require('node:path');

// CodeBuddy's nine negotiated axes. Values are the HOST's documented capability, not
// gsd-core's shipped registry entry (which still records the pre-v2.1xx sub-agent
// model — see README § Declared vs. applied and AGENTS.md § Known deferred work).
const CODEBUDDY_AXES = Object.freeze({
  // Commands, skills and agents are Markdown files the host reads from its config dir;
  // there is no in-process plugin API (the SDK is explicitly "not for building plugins
  // that run inside CodeBuddy"). docs/cli/plugins-reference, docs/cli/sdk.
  embeddingMode: 'declarative',
  // A command is "plain Markdown file[s]" under commands/, invoked as /gsd-<name>.
  // docs/cli/plugins-reference, docs/cli/slash-commands.
  commandSurface: 'slash-file',
  dispatch: Object.freeze({
    // Agents are .md files under agents/ with a frontmatter `name`; the Task tool
    // takes subagent_type. docs/cli/sub-agents.
    namedDispatch: true,
    // "子代理嵌套深度封顶 5 层（主会话为第 0 层，不可配置）" and "子代理默认不持有
    // Agent 工具，定义中显式列出 `tools: Agent` 的 agent 才能继续嵌套" — nesting is
    // real but must be opted into by the agent definition. docs/cli/sub-agents.
    nested: true,
    maxDepth: 5,
    // Foreground blocking subagents and `background: true` agent definitions.
    // docs/cli/sub-agents, docs/cli/plugins-reference (agent frontmatter table).
    background: true,
    // "省略则继承主线程中的所有工具" / "By default, sub-agents inherit all tools".
    // docs/cli/sub-agents.
    subagentToolkit: 'full',
    // ADR-1239 defines backgroundDispatch as "can a BACKGROUND subagent itself
    // dispatch?". The CodeBuddy sub-agents page states background execution and a
    // general 5-layer nesting cap but never states whether a background subagent may
    // itself spawn; the oracle therefore fails closed (negotiated false), which is also
    // what the shipped engine registry records.
    backgroundDispatch: 'undocumented',
    // ADR-1239 #2584 open vocabulary, same shape as the ADR's cursor row: the host's own
    // CLI creates and binds the worktree — `-w, --worktree [name]` "Create a git worktree
    // and start the session in it" (codebuddy --help, v2.189.0) — and plugin agent
    // definitions accept `isolation: "worktree"` (its only valid value), surfaced by the
    // WorktreeCreate / WorktreeRemove hook events. GSD passes the host's flag and never
    // runs git itself. docs/cli/plugins-reference; `codebuddy --help`.
    //
    // Declared but not yet applied: the engine resolves the isolation it applies from
    // its OWN registry entry (`registry.runtimes.codebuddy`), which still records
    // `isolation: 'undocumented'` → `query dispatch-isolation` answers `none` → waves
    // run sequentially. The install marker keeps that lookup failing closed instead of
    // falling through to `claude`/`harness-worktree`. See README § Declared vs. applied.
    isolation: 'harness-worktree',
    // "同时执行子代理数 | 20 个（每根会话树）| CODEBUDDY_CODE_MAX_CONCURRENT_SUBAGENTS"
    // (positive integer, cannot be disabled). docs/cli/sub-agents.
    maxConcurrency: 20,
  }),
  // Per-agent `model` frontmatter (and the SDK) only; GSD never drives model selection
  // at dispatch time. docs/cli/plugins-reference.
  modelMode: 'passive',
  // settings.json `hooks` with the Claude event dialect, 27+ events.
  // docs/cli/hooks-guide, docs/cli/plugins-reference (event table).
  hookBus: 'host',
  stateIO: 'filesystem',
  // Built-in MCP client (`codebuddy mcp`), plugin `mcp.json`. docs/cli/cli-reference.
  transport: 'mcp',
  // npm package @tencent-ai/codebuddy-code on Node >= 18.20; hooks are `node ...`.
  runtime: 'node',
  // `--effort <level>` (minimal|low|medium|high|xhigh|max) on the host's own
  // invocation; also a settings.json `reasoningEffort` key and an agent `effort`
  // frontmatter field. `codebuddy --help` (v2.189.0).
  effortSurface: 'argv',
});

let cached;

/** Resolve the installed @opengsd/gsd-core root directory. */
function resolveCoreRoot() {
  return path.dirname(require.resolve('@opengsd/gsd-core/package.json'));
}

/** Load the Host-Integration SDK from gsd-core's compiled lib. */
function loadSdk(coreRoot = resolveCoreRoot()) {
  return require(path.join(coreRoot, 'gsd-core', 'bin', 'lib', 'host-integration-sdk.cjs'));
}

/** The engine's own CodeBuddy descriptor, or null when this gsd-core predates it. */
function loadEngineDescriptor(coreRoot = resolveCoreRoot()) {
  const registry = require(path.join(coreRoot, 'gsd-core', 'bin', 'lib', 'capability-registry.cjs'));
  const entry = registry.runtimes && registry.runtimes.codebuddy;
  return (entry && entry.runtime) || null;
}

/** Initialise the EoS: handshake, negotiate, freeze adapters. Cached. */
function initialize() {
  if (cached) return cached;
  const coreRoot = resolveCoreRoot();
  const SDK = loadSdk(coreRoot);
  const request = SDK.buildHandshakeRequest({
    protocolVersion: SDK.PROTOCOL_VERSION,
    axes: CODEBUDDY_AXES,
  });
  const negotiation = SDK.handleHandshakeRequest(request);
  const profile = SDK.profileOf(negotiation.effective);
  if (profile !== 'declarative-cli') {
    throw new Error(`gsd-codebuddy: expected declarative-cli profile, got ${JSON.stringify(profile)}`);
  }
  if (negotiation.protocolVersion < 1) {
    throw new Error(`gsd-codebuddy: unsupported protocol version ${JSON.stringify(negotiation.protocolVersion)}`);
  }

  cached = Object.freeze({
    SDK,
    coreRoot,
    cliPath: path.join(coreRoot, 'gsd-core', 'bin', 'gsd-tools.cjs'),
    axes: CODEBUDDY_AXES,
    request,
    negotiation,
    profile,
    engineDescriptor: loadEngineDescriptor(coreRoot),
    adapter: SDK.createDeclarativeAdapter({ runtime: 'codebuddy' }),
  });
  return cached;
}

module.exports = Object.freeze({
  CODEBUDDY_AXES,
  resolveCoreRoot,
  loadSdk,
  loadEngineDescriptor,
  initialize,
});
