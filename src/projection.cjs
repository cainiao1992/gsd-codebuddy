'use strict';

/**
 * gsd-codebuddy — artifact projection module.
 *
 * Reads GSD's source commands (<coreRoot>/commands/gsd/*.md), agents
 * (<coreRoot>/agents/gsd-*.md), hooks and engine from the installed
 * @opengsd/gsd-core, applies CodeBuddy's conversions, and returns an array of
 * { relativePath, content } artifacts ready for bin/ to write under ~/.codebuddy/.
 *
 * Design rule: gsd-core already ships first-party CodeBuddy support (runtime
 * descriptor + converters + hooks tables). This module therefore OWNS NO
 * CONVERSION LOGIC — every text transform below is an upstream exported function,
 * called in the same order the official `--codebuddy` installer calls it, so an
 * upstream fix reaches this package without an edit here. The only local
 * post-processing is `restoreCommandArguments` (see its comment).
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/** Canonical runtime id, as declared in gsd-core's capability registry. */
const RUNTIME = 'codebuddy';
/** The runtime's config directory name (descriptor: runtime.localConfigDir). */
const DIR_NAME = '.codebuddy';
/** Runtime marker consumed by gsd-core's resolveActiveRuntime(). */
const RUNTIME_MARKER_RELATIVE_PATH = 'gsd-core/.gsd-runtime';
const RUNTIME_MARKER_VALUE = 'codebuddy';
/** The plugin-mode path prefix (CodeBuddy substitutes ${CODEBUDDY_PLUGIN_ROOT}). */
const PLUGIN_PATH_PREFIX = '${CODEBUDDY_PLUGIN_ROOT}/';

/**
 * Hooks that ship in gsd-core but are not meaningful inside a CodeBuddy EoS
 * install. This is a product decision, not a portability one: GSD's npm
 * self-update hints are dead weight here — users update `gsd-codebuddy` through
 * npm, and the check would fire an extra network call on every session start.
 * Everything else is discovered from the engine's hook tables; no filename list
 * is maintained for the rest.
 */
const UNSUPPORTED_HOOKS = Object.freeze([
  'gsd-check-update.js',
  'gsd-check-update-worker.js',
]);

/**
 * Hooks the engine ships as a settings *setting* rather than a hook-table row.
 *
 * `gsd-statusline.js` is what `settings.json → statusLine` runs; it is also the
 * only writer of the bridge file `gsd-context-monitor.js` reads. No hook table
 * names it, so it must be seeded explicitly or the statusline command would
 * point at a file the projection never wrote.
 */
const STANDALONE_HOOKS = Object.freeze(['gsd-statusline.js']);

/**
 * Hook rows whose command comes from an installer-supplied `opts` key gated by
 * the capability registry's `runtimeCompat.supported`. Both autopause rows are
 * Claude-only: the official installer passes them as undefined elsewhere, so
 * CodeBuddy omits them even though it supports Stop and SessionStart.
 */
const CAPABILITY_HOOK_COMMANDS = Object.freeze({
  pauseHookCommand: 'autopause',
  resumeHookCommand: 'autopause',
});

// ── Engine module loading ───────────────────────────────────────────────────

const engineCache = new Map();

/**
 * Load the upstream modules this projection reuses, from the installed gsd-core.
 *
 * Reading the dependency's source is the whole point of an EoS projection; this
 * module never writes. The `descriptor` is null on a gsd-core that predates
 * CodeBuddy support — callers must fail loudly in that case.
 */
function loadEngine(coreRoot) {
  if (engineCache.has(coreRoot)) return engineCache.get(coreRoot);
  const lib = path.join(coreRoot, 'gsd-core', 'bin', 'lib');
  const registry = require(path.join(lib, 'capability-registry.cjs'));
  const entry = registry.runtimes && registry.runtimes[RUNTIME];
  const engine = Object.freeze({
    conversion: require(path.join(lib, 'runtime-artifact-conversion.cjs')),
    hooksSurface: require(path.join(lib, 'runtime-hooks-surface.cjs')),
    hostIntegration: require(path.join(lib, 'host-integration.cjs')),
    fragments: require(path.join(lib, 'workflow-fragments.cjs')),
    catalog: require(path.join(lib, 'mcp-catalog.cjs')),
    roster: require(path.join(lib, 'command-roster.cjs')),
    argsTerminator: require(path.join(lib, 'args-terminator.cjs')),
    capabilities: registry.capabilities || {},
    descriptor: (entry && entry.runtime) || null,
  });
  engineCache.set(coreRoot, engine);
  return engine;
}

/** Whether the capability registry lists this runtime as supported. */
function supportsCapability(engine, capabilityId) {
  const capability = engine.capabilities && engine.capabilities[capabilityId];
  const supported = capability && capability.runtimeCompat && capability.runtimeCompat.supported;
  return Array.isArray(supported) && supported.includes(RUNTIME);
}

/** Throw a clear error when the installed gsd-core predates CodeBuddy support. */
function assertEngineSupportsCodebuddy(coreRoot) {
  const engine = loadEngine(coreRoot);
  if (!engine.descriptor) {
    const pkg = JSON.parse(fs.readFileSync(path.join(coreRoot, 'package.json'), 'utf8'));
    throw new Error(
      `gsd-core ${pkg.version} has no "codebuddy" runtime descriptor — upgrade @opengsd/gsd-core.`,
    );
  }
  return engine;
}

// ── Path prefix ─────────────────────────────────────────────────────────────

/**
 * Compute the path prefix that replaces `~/.claude/`-style references in every
 * emitted body, through the engine's own `computePathPrefix` (single owner).
 *
 * Global semantics only: this EoS always installs into a runtime config
 * directory (`~/.codebuddy`, `CODEBUDDY_CONFIG_DIR`, or `--root`), never into a
 * project tree, so `isGlobal` is always true. A root under $HOME yields the
 * `$HOME/.codebuddy/` form the official installer emits; any other root yields
 * its absolute posix path.
 */
function computePathPrefix({ coreRoot, root, platform = process.platform, homedir = os.homedir }) {
  const { conversion } = loadEngine(coreRoot);
  // 1.26.0 promoted computePathPrefix to a public export (ADR-4909) and dropped the old name.
  const compute = conversion.computePathPrefix || conversion._computePathPrefix;
  return compute({
    isGlobal: true,
    isOpencode: false,
    isWindowsHost: platform === 'win32',
    resolvedTarget: path.resolve(root).replace(/\\/g, '/'),
    homeDir: homedir().replace(/\\/g, '/'),
    localDirName: DIR_NAME,
  });
}

// ── Conversion helpers ──────────────────────────────────────────────────────

/**
 * Restore the host-substituted `$ARGUMENTS` placeholder in COMMAND bodies.
 *
 * gsd-core's `convertClaudeToCodebuddyMarkdown` rewrites `$ARGUMENTS` to the
 * prose placeholder `{{GSD_ARGS}}` for every CodeBuddy artifact. That is right
 * for model-invoked skills (the model is told to treat the mention text as
 * `{{GSD_ARGS}}`), but wrong for the `/gsd-*` command surface: CodeBuddy
 * substitutes `$ARGUMENTS` in a command template, and blanks an unknown
 * `{{...}}` token.
 *
 * Verified on CodeBuddy CLI v2.189.0 by invoking a probe command with a blocked
 * network and reading the persisted session transcript (no model call):
 *   `$ARGUMENTS`        → "<arguments>alpha beta</arguments>"
 *   `{{GSD_ARGS}}`      → "<arguments></arguments>"  (+ "ARGUMENTS: alpha beta")
 * Command bodies therefore keep `$ARGUMENTS`; skill bodies keep upstream output.
 */
function restoreCommandArguments(content) {
  return content.replace(/\{\{GSD_ARGS\}\}/g, '$ARGUMENTS');
}

// ── Commands ────────────────────────────────────────────────────────────────

/** Project one gsd-core slash command into `commands/gsd-<stem>.md`. */
function projectCommand(stem, content, ctx) {
  const { conversion } = ctx.engine;
  const name = `gsd-${stem}`;
  let converted = conversion.convertClaudeCommandToCodebuddyCommand(content, name);
  converted = restoreCommandArguments(converted);
  converted = conversion._applyRuntimeRewrites(converted, RUNTIME, ctx.pathPrefix, ctx.isGlobal);
  return { relativePath: `commands/${name}.md`, content: converted };
}

/** Iterate <coreRoot>/commands/gsd and project every .md into a flat command. */
function buildCommandArtifacts({ coreRoot, pathPrefix, isGlobal = true }) {
  return eachCommandSource(coreRoot, (stem, content, ctx) => projectCommand(stem, content, ctx), {
    coreRoot, pathPrefix, isGlobal,
  });
}

// ── Skills ──────────────────────────────────────────────────────────────────

/**
 * Project one command source into `skills/gsd-<stem>/SKILL.md`.
 *
 * Skills are derived from the COMMAND sources, exactly as the official installer
 * does (`stageSkillsForRuntimeAsSkills` reads commands/gsd). Upstream marks them
 * `user-invocable: false` so the flat `commands/` surface stays the single `/`
 * entry point while skills remain model-invocable background knowledge.
 */
function projectSkill(stem, content, ctx) {
  const { conversion } = ctx.engine;
  const name = `gsd-${stem}`;
  let converted = conversion.convertClaudeCommandToCodebuddySkill(content, name);
  converted = conversion._applyRuntimeRewrites(converted, RUNTIME, ctx.pathPrefix, ctx.isGlobal);
  return { relativePath: `skills/${name}/SKILL.md`, content: converted };
}

/** Iterate <coreRoot>/commands/gsd and project every .md into a skill. */
function buildSkillArtifacts({ coreRoot, pathPrefix, isGlobal = true }) {
  return eachCommandSource(coreRoot, (stem, content, ctx) => projectSkill(stem, content, ctx), {
    coreRoot, pathPrefix, isGlobal,
  });
}

/** Shared command-source iteration for commands and skills. */
function eachCommandSource(coreRoot, project, ctx) {
  const commandsDir = path.join(coreRoot, 'commands', 'gsd');
  if (!fs.existsSync(commandsDir)) return [];
  const engine = assertEngineSupportsCodebuddy(coreRoot);
  const artifacts = [];
  for (const entry of fs.readdirSync(commandsDir).sort()) {
    if (!entry.endsWith('.md') || entry.endsWith('.compact.md')) continue;
    const stem = entry.slice(0, -'.md'.length);
    const content = fs.readFileSync(path.join(commandsDir, entry), 'utf8');
    artifacts.push(project(stem, content, { ...ctx, engine }));
  }
  return artifacts;
}

// ── Agents ──────────────────────────────────────────────────────────────────

/**
 * Project one agent source into `agents/gsd-<name>.md`.
 *
 * Mirrors `stageAgentsForRuntimeWithConverter`'s descriptor path for a runtime
 * with no agent frontmatter extensions and no user agent-tool grants:
 *   composeWorkflow → applyAgentPathRewrites → processAttribution
 *   → shielded converter → normalizeAgentBodyForRuntime
 */
function projectAgent(fileName, content, ctx) {
  const { conversion, fragments, roster } = ctx.engine;
  const sourcePath = path.join(ctx.coreRoot, 'agents', fileName);
  let body = fragments.composeWorkflow(content, { sourcePath });
  body = conversion.applyAgentPathRewrites(body, RUNTIME, ctx.pathPrefix);
  body = conversion.processAttribution(body, undefined);
  body = conversion._shieldAgentConverterPrefix(body, RUNTIME, ctx.pathPrefix, (shielded) =>
    conversion.convertClaudeAgentToCodebuddyAgent(shielded, ctx.isGlobal));
  body = conversion.normalizeAgentBodyForRuntime(body, RUNTIME, roster.readGsdCommandNames());
  return { relativePath: `agents/${fileName}`, content: body };
}

/**
 * Iterate <coreRoot>/agents and project every definition.
 *
 * `.compact.md` variants are included: gsd-core's CodeBuddy agents kind
 * preserves source filenames (`convertedAgentsKind`: "Agent filenames are
 * preserved verbatim"), so each variant lands at its own path and the official
 * `--codebuddy` install ships all 65 of them.
 */
function buildAgentArtifacts({ coreRoot, pathPrefix, isGlobal = true }) {
  const agentsDir = path.join(coreRoot, 'agents');
  if (!fs.existsSync(agentsDir)) return [];
  const engine = assertEngineSupportsCodebuddy(coreRoot);
  const artifacts = [];
  for (const entry of fs.readdirSync(agentsDir).sort()) {
    if (!entry.startsWith('gsd-') || !entry.endsWith('.md')) continue;
    const content = fs.readFileSync(path.join(agentsDir, entry), 'utf8');
    artifacts.push(projectAgent(entry, content, { coreRoot, pathPrefix, isGlobal, engine }));
  }
  return artifacts;
}

// ── Engine bundle ───────────────────────────────────────────────────────────

/** Extensions treated as text when bundling the engine; binaries are skipped. */
const GSD_CORE_TEXT_EXTENSIONS = new Set(['.md', '.cjs', '.js', '.json', '.sh', '.txt', '.yaml', '.yml']);

/** Extensionless engine files that are text and belong in the bundle. */
const GSD_CORE_BARE_TEXT_FILES = new Set(['bin/gsd_run']);

/**
 * The official installer's transform for ONE engine `.md` file, in its order:
 *   composeWorkflow (gsd:section markers) → args nonce → runtime-note filter
 *   → spec-tree path rewrite → attribution → non-Claude runtime defaults
 *   → /gsd:<cmd> → /gsd-<cmd> normalization.
 * `.cjs`/`.js` files are copied verbatim: the engine natively knows the
 * `codebuddy` runtime, so rewriting its code would corrupt it.
 */
/**
 * Point the engine's instruction-file prose at what CodeBuddy actually loads.
 *
 * `getProjectInstructionFile('codebuddy')` already answers `AGENTS.md` (a file
 * CodeBuddy reads when `CODEBUDDY.md` is absent), but the new-project workflow
 * enumerates the runtimes and omits codebuddy — a model reading that list can
 * conclude the install is Claude-shaped. Only the enumeration is rewritten;
 * documents that merely mention CLAUDE.md on the read side are left as the
 * engine wrote them.
 */
function rewriteInstructionFileReferences(content, relativePath) {
  if (relativePath !== 'workflows/new-project.md') return content;
  return content.replace(/`AGENTS\.md` for codex\/opencode\/kilo\/kimi/g, '`AGENTS.md` for codex/opencode/kilo/kimi/codebuddy');
}

function transformEngineMarkdown(content, absolutePath, ctx) {
  const { conversion, fragments, catalog, argsTerminator, roster } = ctx.engine;
  let out = content;
  if (catalog.shouldCompose(absolutePath)) {
    out = fragments.composeWorkflow(out, { sourcePath: absolutePath });
  }
  out = argsTerminator.stampInstalledContent(out);
  out = conversion.filterRuntimeNotesForTarget(out, RUNTIME);
  const rewritePaths = (body) => {
    let rewritten = conversion._rewriteSpecTreeConfigDirForms(body, ctx.pathPrefix, DIR_NAME);
    return rewritten;
  };
  out = conversion._isRelativePathPrefix(ctx.pathPrefix)
    ? conversion._withShellDefaultsPreserved(out, rewritePaths)
    : rewritePaths(out);
  out = conversion.processAttribution(out, undefined);
  out = conversion._stampNonClaudeRuntimeDefaults(out, RUNTIME);
  out = conversion.normalizeAgentBodyForRuntime(out, RUNTIME, roster.readGsdCommandNames());
  out = rewriteInstructionFileReferences(
    out,
    path.relative(path.join(ctx.coreRoot, 'gsd-core'), absolutePath).split(path.sep).join('/'),
  );
  if (typeof ctx.transform === 'function') out = ctx.transform(out);
  return out;
}

/**
 * Recursively bundle the gsd-core/ runtime directory (bin, references,
 * workflows, contexts, templates) into artifacts.
 *
 * The engine has to travel with the projection: every projected skill's body
 * opens with a `gsd_run` shim that resolves `<configDir>/gsd-core/bin/gsd-tools.cjs`
 * first, so shipping commands and agents without the engine leaves every
 * workflow unable to reach it.
 *
 * @param {{ coreRoot: string, pathPrefix: string, isGlobal?: boolean, transform?: (content: string) => string }} opts
 */
function buildEngineArtifacts({ coreRoot, pathPrefix, isGlobal = true, transform }) {
  const gsdCoreDir = path.join(coreRoot, 'gsd-core');
  if (!fs.existsSync(gsdCoreDir)) return [];
  const engine = assertEngineSupportsCodebuddy(coreRoot);
  const artifacts = [];
  const walk = (dir) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      const rel = path.relative(gsdCoreDir, full).split(path.sep).join('/');
      if (!GSD_CORE_TEXT_EXTENSIONS.has(path.extname(entry.name).toLowerCase())
        && !GSD_CORE_BARE_TEXT_FILES.has(rel)) continue;
      let content = fs.readFileSync(full, 'utf8');
      if (entry.name.endsWith('.md')) {
        content = transformEngineMarkdown(content, full, { coreRoot, engine, pathPrefix, isGlobal, transform });
      } else {
        if (typeof transform === 'function') content = transform(content);
      }
      artifacts.push({
        relativePath: path.join('gsd-core', rel).split(path.sep).join('/'),
        content,
      });
    }
  };
  walk(gsdCoreDir);

  const version = buildVersionArtifact({ coreRoot });
  if (version) artifacts.push(version);
  return artifacts;
}

/** The installed gsd-core package version ('' when absent). */
function readPackageVersion({ coreRoot }) {
  const pkgPath = path.join(coreRoot, 'package.json');
  if (!fs.existsSync(pkgPath)) return '';
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  return typeof pkg.version === 'string' ? pkg.version : '';
}

/**
 * `gsd-core/VERSION`, written the way the official installer writes it (no
 * trailing newline). The engine reads it first for every version gate; without
 * it update-context reports 0.0.0 and /gsd-update treats the install as missing.
 */
function buildVersionArtifact({ coreRoot }) {
  const version = readPackageVersion({ coreRoot });
  if (!version) return null;
  return { relativePath: 'gsd-core/VERSION', content: version };
}

/**
 * The runtime marker as a single artifact, for both install modes.
 *
 * Declaring `codebuddy` keeps the engine's self-identification honest: the chain
 * (`GSD_RUNTIME` → `config.runtime` → marker → `claude`) resolves the runtime
 * whose registry entry carries CodeBuddy's dispatch capability. Without it the
 * engine would fall through to `claude` and answer `harness-worktree` with
 * claude's dispatch flag — a flag CodeBuddy's Task tool does not take.
 */
function buildRuntimeMarkerArtifact() {
  return {
    relativePath: RUNTIME_MARKER_RELATIVE_PATH,
    content: `${RUNTIME_MARKER_VALUE}\n`,
  };
}

// ── Package-root scripts closure ────────────────────────────────────────────

/**
 * Locate the `require(...)` calls in a source file. Each hit records whether the
 * call sits at module top level (no leading whitespace) or inside a block —
 * gsd-core's convention is that dependencies reachable outside hooks/ are
 * wrapped in try/catch, so an indented external require degrades instead of
 * crashing. Commented-out requires are ignored.
 */
function relativeRequires(source) {
  const lines = source.split('\n');
  const calls = [];
  const re = /require\(\s*['"]([^'"]+)['"]\s*\)/g;
  let match;
  while ((match = re.exec(source)) !== null) {
    const request = match[1];
    if (!request.startsWith('.')) continue;
    const lineNo = source.slice(0, match.index).split('\n').length;
    const line = lines[lineNo - 1] || '';
    if (/^\s*(\/\/|\*|\/\*)/.test(line)) continue;
    calls.push({ request, topLevel: !/^\s/.test(line) });
  }
  return calls;
}

/** Resolve a relative require against `fromFile`, tolerating a missing extension. */
function resolveRequire(fromFile, request) {
  const base = path.resolve(path.dirname(fromFile), request);
  const candidates = [base, `${base}.js`, `${base}.cjs`, `${base}.mjs`, path.join(base, 'index.js')];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  return null;
}

/** True when `child` lives under `parent` (strictly, not equal). */
function isInside(child, parent) {
  const rel = path.relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Extract relative require() specifiers from a CommonJS source file, including
 * the `require(path.join(__dirname, '..', ...))` form the engine uses to reach
 * the package root.
 * @returns {string[]} specifiers that start with `./` or `../`
 */
function extractRelativeRequires(file) {
  const source = fs.readFileSync(file, 'utf8');
  const refs = relativeRequires(source).map((call) => call.request);
  const stripped = source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
  for (const m of stripped.matchAll(/require\(([^;\n]*?__dirname[^;\n]*?)\)/g)) {
    const parts = [...m[1].matchAll(/['"]([^'"]+)['"]/g)].map((part) => part[1]);
    if (parts.length > 0) refs.push(path.join(...parts));
  }
  return refs;
}

/**
 * Discover package-root scripts/ files the engine reaches at runtime.
 *
 * gsd-core/ is not self-contained: several engine modules require() files at the
 * package root — e.g. command-roster.cjs → scripts/fix-slash-commands.cjs (the
 * lazy paths behind /gsd-surface) and undo-commit-selection.cjs →
 * scripts/release-notes/conventional-title.cjs. Seeds are every require() call
 * site inside gsd-core/ that resolves under <coreRoot>/scripts/, plus
 * scripts/changeset/cli.cjs (referenced by workflows/update.md as
 * $GSD_DIR/scripts/changeset/cli.cjs); seeds expand through their relative
 * require closure.
 *
 * @returns {string[]} scripts/-relative paths, sorted
 */
function discoverPackageScripts({ coreRoot }) {
  const coreDir = path.join(coreRoot, 'gsd-core');
  const scriptsDir = path.join(coreRoot, 'scripts');
  if (!fs.existsSync(coreDir) || !fs.existsSync(scriptsDir)) return [];

  const seen = new Set();
  const result = new Set();
  const queue = [];
  const enqueue = (abs) => {
    if (!isInside(abs, scriptsDir) || seen.has(abs)) return;
    seen.add(abs);
    queue.push(abs);
    result.add(path.relative(scriptsDir, abs).split(path.sep).join('/'));
  };

  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!/\.(c?js|mjs)$/.test(entry.name)) continue;
      for (const ref of extractRelativeRequires(full)) {
        const target = resolveRequire(full, ref);
        if (target) enqueue(target);
      }
    }
  };
  walk(coreDir);

  const changesetCli = path.join(scriptsDir, 'changeset', 'cli.cjs');
  if (fs.existsSync(changesetCli)) enqueue(changesetCli);

  while (queue.length > 0) {
    const file = queue.shift();
    for (const ref of extractRelativeRequires(file)) {
      const target = resolveRequire(file, ref);
      if (target) enqueue(target);
    }
  }
  return [...result].sort();
}

/** Ship the package-root scripts/ closure verbatim (the engine knows codebuddy). */
function buildScriptsArtifacts({ coreRoot, transform }) {
  const scriptsDir = path.join(coreRoot, 'scripts');
  return discoverPackageScripts({ coreRoot }).map((rel) => {
    let content = fs.readFileSync(path.join(scriptsDir, rel), 'utf8');
    if (typeof transform === 'function') content = transform(content);
    return { relativePath: `scripts/${rel}`, content };
  });
}

// ── Hooks ───────────────────────────────────────────────────────────────────

/**
 * Discover which hook scripts to ship, derived from the engine's own hook
 * tables (the same frozen data tables the official settings.json installer
 * consumes) plus every hooks/ file the engine requires directly.
 *
 * A seed is shipped when it is portable: no module-top-level require() that
 * resolves outside the projection's own bundle (hooks/ or the bundled
 * gsd-core/). Such a require could not be satisfied from the installed tree and
 * would throw while loading.
 *
 * @returns {{ scripts: string[], skipped: Array<{file: string, reason: string}> }}
 *   `scripts` are hooks/-relative paths, including lib helpers, sorted.
 */
function discoverHookScripts({ coreRoot }) {
  const engine = assertEngineSupportsCodebuddy(coreRoot);
  const hooksDir = path.join(coreRoot, 'hooks');
  const gsdCoreDir = path.join(coreRoot, 'gsd-core');
  const scripts = [];
  const skipped = [];
  if (!fs.existsSync(hooksDir)) return { scripts, skipped };

  const seeds = new Set();
  for (const row of [...engine.hooksSurface.SETTINGS_JSON_HOOK_ROWS, ...engine.hooksSurface.SETTINGS_JSON_EXTENDED_ROWS]) {
    if (row && typeof row.file === 'string') seeds.add(row.file);
  }
  for (const file of STANDALONE_HOOKS) seeds.add(file);

  // Engine modules read hooks/lib helpers directly even though no hooks config
  // mentions them — gsd-tools.cjs requires hooks/lib/isolation-sentinel.js for
  // dispatch-isolation records. Seed those files too.
  const seedEngineHookRefs = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        seedEngineHookRefs(full);
        continue;
      }
      if (!/\.(c?js|mjs)$/.test(entry.name)) continue;
      for (const ref of extractRelativeRequires(full)) {
        const target = resolveRequire(full, ref);
        if (target && isInside(target, hooksDir)) {
          seeds.add(path.relative(hooksDir, target).split(path.sep).join('/'));
        }
      }
    }
  };
  if (fs.existsSync(gsdCoreDir)) seedEngineHookRefs(gsdCoreDir);

  const accepted = new Set();
  const rejected = new Set();
  const queue = [...seeds].sort();
  while (queue.length > 0) {
    const file = queue.shift();
    if (accepted.has(file) || rejected.has(file)) continue;
    if (UNSUPPORTED_HOOKS.includes(file)) {
      rejected.add(file);
      skipped.push({ file, reason: 'not applicable to a gsd-codebuddy install (npm self-update)' });
      continue;
    }

    const abs = path.join(hooksDir, file);
    if (!fs.existsSync(abs)) {
      rejected.add(file);
      skipped.push({
        file,
        reason: `${STANDALONE_HOOKS.includes(file) ? 'declared as a standalone hook' : 'declared by the engine hook tables'} but absent from gsd-core`,
      });
      continue;
    }

    const source = fs.readFileSync(abs, 'utf8');
    const calls = relativeRequires(source);
    const blocker = calls.find((call) => {
      if (!call.topLevel) return false;
      const target = resolveRequire(abs, call.request);
      if (!target) return true;
      // The projection ships the whole engine, so a top-level require into
      // gsd-core/ (e.g. ensure-runtime-build.cjs) is satisfiable.
      return !isInside(target, hooksDir) && !isInside(target, gsdCoreDir);
    });
    if (blocker) {
      rejected.add(file);
      skipped.push({
        file,
        reason: `top-level require('${blocker.request}') resolves outside the bundled tree`,
      });
      continue;
    }

    accepted.add(file);
    for (const call of calls) {
      const target = resolveRequire(abs, call.request);
      if (target && isInside(target, hooksDir)) {
        queue.push(path.relative(hooksDir, target).split(path.sep).join('/'));
      }
    }
    // Sibling scripts loaded at runtime, e.g.
    // `path.join(__dirname, 'gsd-check-update-worker.js')`. Only path-building
    // sites count: bare filenames in comments or messages are not dependencies.
    const siblingRe =
      /(?:path\.(?:join|resolve)\(\s*__dirname\s*,|__dirname\s*\+)\s*['"]([^'"]+\.(?:c?js|mjs|sh))['"]/g;
    let sibling;
    while ((sibling = siblingRe.exec(source)) !== null) {
      if (fs.existsSync(path.join(hooksDir, sibling[1]))) queue.push(sibling[1]);
    }
    // Shell hooks locate helpers through quoted paths such as
    // REBUILD_SCRIPT="$HOOK_DIR/lib/gsd-graphify-rebuild.sh" — invisible to
    // require() analysis, and the hook degrades to a silent no-op when absent.
    const shellLibRe = /["'][^"']*\/lib\/([A-Za-z0-9._-]+\.sh)["']/g;
    let lib;
    while ((lib = shellLibRe.exec(source)) !== null) {
      if (fs.existsSync(path.join(hooksDir, 'lib', lib[1]))) queue.push(`lib/${lib[1]}`);
    }
  }

  return { scripts: [...accepted].sort(), skipped };
}

/**
 * The official installer's per-file transform for a staged hook script.
 *
 * Top-level `.js`/`.cjs` hooks carry Claude-flavoured literals and the
 * `{{GSD_VERSION}}` header placeholder; `.sh` hooks carry the placeholder only;
 * nested files (hooks/lib/*) are copied verbatim, exactly as the installer's
 * recursive branch does. `configDirReplacement` is the descriptor's
 * `getConfigDirFromHome(runtime, global)` literal — `'.codebuddy'`.
 */
function transformHookScript(content, { relativePath, version, gsdHyphenNamespace }) {
  const isTopLevelJs = !relativePath.includes('/') && /\.c?js$/.test(relativePath);
  if (isTopLevelJs) {
    let out = content
      .replace(/'\.claude'/g, "'.codebuddy'")
      .replace(/\/\.claude\//g, '/.codebuddy/')
      .replace(/\.claude\//g, '.codebuddy/');
    if (gsdHyphenNamespace) out = out.replace(/gsd:/gi, 'gsd-');
    // User-facing command suggestions inside hook messages ("run /gsd:update")
    // must name the flat command this install actually registers. Only the
    // slash-prefixed form is rewritten; hook code itself is untouched.
    out = out.replace(/\/gsd:/g, '/gsd-');
    return out.replace(/\{\{GSD_VERSION\}\}/g, version);
  }
  if (relativePath.endsWith('.sh')) return content.replace(/\{\{GSD_VERSION\}\}/g, version);
  return content;
}

/**
 * Return the discovered hook scripts and their helpers as artifacts.
 * Shipping an entry script without its hooks/lib/ closure produces
 * MODULE_NOT_FOUND the first time a hook fires. The `{{GSD_VERSION}}` stamp keeps
 * stale-hook detection working across upgrades.
 */
function buildHookArtifacts({ coreRoot, transform }) {
  const hooksDir = path.join(coreRoot, 'hooks');
  const engine = assertEngineSupportsCodebuddy(coreRoot);
  const { scripts } = discoverHookScripts({ coreRoot });
  const version = readPackageVersion({ coreRoot });
  // #3677 predicate, descriptor-driven: only runtimes that declare
  // `hostBehaviors.hyphenNameAgentBody` get `gsd:` → `gsd-` in hook scripts.
  // CodeBuddy does not declare it (its converter handles the slash namespace).
  const gsdHyphenNamespace = Boolean(engine.descriptor.hostBehaviors
    && engine.descriptor.hostBehaviors.hyphenNameAgentBody === true);
  return scripts.map((rel) => {
    let content = transformHookScript(fs.readFileSync(path.join(hooksDir, rel), 'utf8'), {
      relativePath: rel,
      version,
      gsdHyphenNamespace,
    });
    if (typeof transform === 'function') content = transform(content);
    return { relativePath: `hooks/${rel}`, content };
  });
}

/** `hooks/package.json` in CommonJS mode (upstream ships the same file). */
function buildHooksPackageJsonArtifact() {
  return { relativePath: 'hooks/package.json', content: '{"type":"commonjs"}\n' };
}

/**
 * The event keys a CodeBuddy install is allowed to register: the descriptor's
 * `hookEvents` dialect plus its `extendedHookEvents`, exactly as the official
 * settings.json writer gates them (ADR-857 phase 5f-3).
 */
function allowedHookEvents(engine) {
  const d = engine.descriptor;
  const surface = engine.hostIntegration.HOOK_EVENT_SURFACES[d.hookEvents];
  if (!Array.isArray(surface)) {
    throw new Error(`gsd-codebuddy: unknown hookEvents dialect ${JSON.stringify(d.hookEvents)}`);
  }
  return new Set([...surface, ...(d.extendedHookEvents || [])]);
}

/** True when the descriptor declares agent-facing context warnings unsupported (#4840). */
function suppressesContextWarnings(engine) {
  const features = engine.descriptor.hostBehaviors && engine.descriptor.hostBehaviors.unsupportedFeatures;
  return Array.isArray(features) && features.includes('context-warnings');
}

/**
 * Build the GSD hook registrations for a CodeBuddy install, descriptor-driven.
 *
 * Source of truth is the engine's frozen hook tables — the same data the official
 * `--codebuddy` installer registers — gated by:
 *   - the descriptor's event surface (`hookEvents` ∪ `extendedHookEvents`);
 *   - the descriptor's `unsupportedFeatures`: gsd-core declares
 *     `context-warnings` unsupported because no statusline writes the metrics
 *     file `gsd-context-monitor.js` reads. CodeBuddy *does* support a statusline
 *     and passes it `context_window` (docs: cli/statusline), so an install that
 *     registers GSD's statusline passes `contextWarnings: true` and the monitor
 *     is registered; without that writer the hook stays off;
 *   - the set of scripts the projection actually ships, so the config can never
 *     point at a file that was not written.
 *
 * @param {{ coreRoot: string, pathPrefix: string, contextWarnings?: boolean }} opts
 *   `pathPrefix` is the install root (traditional) or `${CODEBUDDY_PLUGIN_ROOT}/`
 *   (plugin); the engine's `buildHookCommand` bakes it into the command.
 *   `contextWarnings` is true only when this install writes the statusline
 *   bridge the monitor reads.
 * @returns {object} e.g. { SessionStart: [...], PreToolUse: [...], ... }
 */
function buildHooksConfig({ coreRoot, pathPrefix, contextWarnings = false }) {
  const engine = assertEngineSupportsCodebuddy(coreRoot);
  const shipped = new Set(discoverHookScripts({ coreRoot }).scripts);
  const allowed = allowedHookEvents(engine);
  const dropContextMonitor = !contextWarnings && suppressesContextWarnings(engine);
  const postToolEvent = engine.descriptor.hookEvents === 'gemini' ? 'AfterTool' : 'PostToolUse';
  const preToolEvent = engine.descriptor.hookEvents === 'gemini' ? 'BeforeTool' : 'PreToolUse';
  const contextual = { SessionStart: 'SessionStart', post: postToolEvent, pre: preToolEvent };

  const config = {};
  const rows = [...engine.hooksSurface.SETTINGS_JSON_HOOK_ROWS, ...engine.hooksSurface.SETTINGS_JSON_EXTENDED_ROWS];
  for (const row of rows) {
    if (!row || typeof row.file !== 'string') continue;
    const event = contextual[row.event] || row.event;
    if (!allowed.has(event)) continue;
    if (dropContextMonitor && row.file === 'gsd-context-monitor.js') continue;
    if (!shipped.has(row.file)) continue;
    const requiredCapability = row.command && CAPABILITY_HOOK_COMMANDS[row.command.opts];
    if (requiredCapability && !supportsCapability(engine, requiredCapability)) continue;
    // buildHookCommand joins `<root> + '/hooks/' + file` itself, so a trailing
    // slash on the prefix would emit `//hooks/`.
    const command = engine.hooksSurface.buildHookCommand(pathPrefix.replace(/\/$/, ''), row.file, { runtime: RUNTIME });
    if (!command) continue;
    const hook = { type: 'command', command };
    const timeout = row.timeout === 'blocking' ? engine.hooksSurface.BLOCKING_GUARD_TIMEOUT_S : row.timeout;
    if (timeout !== undefined) hook.timeout = timeout;
    const group = row.matcher === undefined ? { hooks: [hook] } : { matcher: row.matcher, hooks: [hook] };
    (config[event] || (config[event] = [])).push(group);
  }
  return config;
}

/**
 * The `settings.json → statusLine` command for GSD's statusline, or null.
 *
 * The statusline is what feeds `gsd-context-monitor.js`: it renders the line and
 * writes `<tmp>/claude-ctx-<session_id>.json` from the `context_window` block
 * CodeBuddy passes on stdin. CodeBuddy runs a statusLine command through the
 * system shell — cmd.exe on Windows — and the engine's runner chain is POSIX
 * shell, so a Windows install gets null (and keeps context warnings off) rather
 * than a command that cannot start.
 */
function buildStatusLineCommand({ coreRoot, root, platform = process.platform }) {
  if (platform === 'win32') return null;
  const engine = assertEngineSupportsCodebuddy(coreRoot);
  return engine.hooksSurface.buildHookCommand(root.replace(/\/$/, ''), 'gsd-statusline.js', {
    runtime: RUNTIME,
    statusLine: true,
  });
}

// ── Nonce handling ──────────────────────────────────────────────────────────

/**
 * Arm the per-install typed-text terminator nonce before building artifacts
 * (upstream #5637 hardening: a shipped literal terminator can be forged by the
 * typed text; each install stamps `<TERMINATOR>_<nonce>`).
 *
 * `reuse` is true only for a root under the user's home: a clone/committed tree
 * must never seed a nonce that would be adopted. Reuse keeps a reinstall's bytes
 * identical, so the hash-protected manifest stays quiet.
 */
function withArgsNonce({ coreRoot, root, reuse }, fn) {
  const engine = loadEngine(coreRoot);
  engine.argsTerminator.armArgsNonce(reuse ? root : undefined, reuse === true);
  try {
    return fn();
  } finally {
    engine.argsTerminator.disarmArgsNonce();
  }
}

/** True when `root` is the user's home directory or below it. */
function isUnderHome(root, homedir = os.homedir()) {
  const rel = path.relative(path.resolve(homedir), path.resolve(root));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Should a reinstall reuse the installed args nonce for this root? */
function shouldReuseArgsNonce(root, homedir = os.homedir()) {
  return isUnderHome(root, homedir);
}

// ── Executable bits ─────────────────────────────────────────────────────────

/**
 * Artifacts the host may exec directly: shell hooks, the engine launcher, and
 * the plugin-root `bin/gsd_run` launcher (a plugin's `bin/` is added to PATH by
 * the host, which is how the installed shim finds the engine in plugin mode).
 */
function isExecutableArtifact(relativePath) {
  // Match `<something>/bin/gsd_run` too: marketplace artifacts carry the
  // `plugins/gsd-codebuddy/` prefix, and PATH lookup needs the exec bit on the
  // file the host later copies into its cache.
  return /(^|\/)bin\/gsd_run$/.test(relativePath) || relativePath.endsWith('.sh');
}

// ── Full install artifact set ───────────────────────────────────────────────

/**
 * Build every artifact an install writes.
 *
 * @param {{
 *   coreRoot: string,
 *   root: string,
 *   mode?: 'traditional' | 'plugin',
 *   pathPrefix?: string,
 * }} opts `pathPrefix` overrides the computed prefix; parity tests use it to
 *   spell the root the way a throwaway HOME's installer did.
 * @returns {Array<{ relativePath: string, content: string }>}
 */
function buildInstallArtifacts({ coreRoot, root, mode = 'traditional', pathPrefix: prefixOverride }) {
  const pathPrefix = prefixOverride
    ?? (mode === 'plugin' ? PLUGIN_PATH_PREFIX : computePathPrefix({ coreRoot, root }));
  const ctx = { coreRoot, pathPrefix, isGlobal: true };
  const artifacts = [
    ...eachCommandSource(coreRoot, (stem, content, c) => projectCommand(stem, content, c), ctx),
    ...eachCommandSource(coreRoot, (stem, content, c) => projectSkill(stem, content, c), ctx),
    ...buildAgentArtifacts({ coreRoot, pathPrefix }),
    ...buildHookArtifacts({ coreRoot }),
    buildHooksPackageJsonArtifact(),
    ...buildEngineArtifacts({ coreRoot, pathPrefix }),
    ...buildScriptsArtifacts({ coreRoot }),
    // Last so it wins any collision: the install must self-identify as
    // `codebuddy`, otherwise the bundled engine misresolves its runtime.
    buildRuntimeMarkerArtifact(),
  ];
  // Last writer wins on any residual path collision so the manifest never
  // records the same file twice; insertion order is preserved.
  const byPath = new Map();
  for (const artifact of artifacts) byPath.set(artifact.relativePath, artifact);
  return [...byPath.values()];
}

module.exports = Object.freeze({
  RUNTIME,
  DIR_NAME,
  RUNTIME_MARKER_RELATIVE_PATH,
  RUNTIME_MARKER_VALUE,
  PLUGIN_PATH_PREFIX,
  UNSUPPORTED_HOOKS,
  loadEngine,
  assertEngineSupportsCodebuddy,
  computePathPrefix,
  restoreCommandArguments,
  projectCommand,
  projectSkill,
  projectAgent,
  buildCommandArtifacts,
  buildSkillArtifacts,
  buildAgentArtifacts,
  buildEngineArtifacts,
  readPackageVersion,
  buildVersionArtifact,
  buildRuntimeMarkerArtifact,
  buildScriptsArtifacts,
  discoverPackageScripts,
  discoverHookScripts,
  transformHookScript,
  buildHookArtifacts,
  buildHooksPackageJsonArtifact,
  buildHooksConfig,
  buildStatusLineCommand,
  rewriteInstructionFileReferences,
  allowedHookEvents,
  suppressesContextWarnings,
  withArgsNonce,
  isUnderHome,
  shouldReuseArgsNonce,
  isExecutableArtifact,
  buildInstallArtifacts,
  relativeRequires,
  resolveRequire,
  isInside,
  extractRelativeRequires,
});
