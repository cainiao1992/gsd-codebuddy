'use strict';

/**
 * plugin.cjs — CodeBuddy plugin artifact builder.
 *
 * Produces a self-contained plugin directory (`.codebuddy-plugin/plugin.json`,
 * commands/, agents/, skills/, hooks/, gsd-core/, scripts/) plus a one-plugin
 * local marketplace manifest, so `codebuddy plugin marketplace add <dir>` +
 * `codebuddy plugin install gsd-codebuddy@<marketplace>` can materialize it into
 * CodeBuddy's versioned plugin cache.
 *
 * Everything else is projection.cjs: the only differences from a traditional
 * install are the path prefix — the host substitutes `${CODEBUDDY_PLUGIN_ROOT}`
 * in skill/command/agent content and hook config, so the engine must live inside
 * the plugin root — and the two manifest files.
 */
const path = require('node:path');

const projection = require('./projection.cjs');

/** Plugin id (also the directory name under a marketplace). */
const PLUGIN_NAME = 'gsd-codebuddy';
/** Local marketplace id; kept distinct so it never collides with a remote one. */
const MARKETPLACE_NAME = 'gsd-codebuddy-local';
/** Plugin source path, relative to the marketplace root. */
const PLUGIN_SOURCE_SUBDIR = `plugins/${PLUGIN_NAME}`;

const REPO_URL = 'https://github.com/cainiao1992/gsd-codebuddy';
const PLUGIN_DESCRIPTION =
  'GSD spec-driven development system for CodeBuddy — commands, agents, skills, and hooks.';

/** `.codebuddy-plugin/plugin.json` — the CodeBuddy-native manifest (preferred dir). */
function buildPluginJson({ version }) {
  const manifest = {
    name: PLUGIN_NAME,
    version,
    description: PLUGIN_DESCRIPTION,
    author: { name: 'Xiangfang Chen', email: '565499699@qq.com' },
    homepage: REPO_URL,
    repository: REPO_URL,
    license: 'Apache-2.0',
    keywords: ['gsd', 'spec-driven-development', 'planning', 'workflow'],
  };
  return {
    relativePath: '.codebuddy-plugin/plugin.json',
    content: JSON.stringify(manifest, null, 2) + '\n',
  };
}

/**
 * `.codebuddy-plugin/marketplace.json` — a single-plugin local marketplace.
 *
 * CodeBuddy resolves a relative `source` against the marketplace root and
 * materializes the plugin into `cache/<marketplace>/<plugin>/<version>`; it never
 * uses a mutable source directory as the installed plugin.
 */
function buildMarketplaceJson({ version }) {
  const manifest = {
    name: MARKETPLACE_NAME,
    owner: { name: 'Xiangfang Chen', email: '565499699@qq.com' },
    description: 'Local marketplace hosting the gsd-codebuddy plugin.',
    plugins: [
      {
        name: PLUGIN_NAME,
        source: `./${PLUGIN_SOURCE_SUBDIR}`,
        description: PLUGIN_DESCRIPTION,
        version,
      },
    ],
  };
  return {
    relativePath: '.codebuddy-plugin/marketplace.json',
    content: JSON.stringify(manifest, null, 2) + '\n',
  };
}

/**
 * `hooks/hooks.json` for the plugin.
 *
 * Single source of truth with the traditional install: the same descriptor-gated
 * rows, with `${CODEBUDDY_PLUGIN_ROOT}` as the path prefix so the versioned
 * plugin cache can move without rewriting the file.
 */
function buildPluginHooksJson({ coreRoot }) {
  const hooks = projection.buildHooksConfig({ coreRoot, pathPrefix: projection.PLUGIN_PATH_PREFIX });
  return {
    relativePath: 'hooks/hooks.json',
    content: JSON.stringify({ hooks }, null, 2) + '\n',
  };
}

/**
 * `bin/gsd_run` — the launcher that makes the bundled engine reachable in
 * plugin mode.
 *
 * Every projected workflow and 18 agent definitions open with a `gsd_run` shim
 * whose resolution order is: project-root `gsd-core/` → each runtime's config
 * dir (`$HOME/.codebuddy/gsd-core/`, …) → a `gsd_run` on PATH that proves its
 * identity. A plugin lives in the versioned cache, which is none of those, so the
 * first two branches always miss; the PATH branch is the one the engine was
 * built for. The plugin reference documents that a plugin's `bin/` "is added to
 * PATH" and its files "can be invoked as bare commands in any Bash tool call",
 * so shipping this launcher is what closes the loop.
 *
 * It resolves the engine from its OWN location rather than
 * `${CODEBUDDY_PLUGIN_ROOT}`: the variable is substituted by the host, but a bare
 * `gsd_run` may also be executed by a shell that only inherited PATH.
 */
function buildPluginBinArtifact() {
  const script = [
    '#!/usr/bin/env sh',
    '# gsd_run — delegate to the GSD engine bundled with this plugin.',
    '# Added to PATH by the host from the plugin root bin/ directory.',
    'set -e',
    'src="$0"',
    'while [ -h "$src" ]; do',
    '  dir="$(cd -P "$(dirname "$src")" && pwd)"',
    '  src="$(readlink "$src")"',
    '  case "$src" in',
    '    /*) ;;',
    '    *) src="$dir/$src" ;;',
    '  esac',
    'done',
    'dir="$(cd -P "$(dirname "$src")" && pwd)"',
    'exec node "$dir/../gsd-core/bin/gsd-tools.cjs" "$@"',
    '',
  ].join('\n');
  return { relativePath: 'bin/gsd_run', content: script };
}

/**
 * The engine shim's project-root line, exactly as gsd-core ships it.
 *
 * WORKFLOWS DEPEND ON THIS MEANING: `_GSD_RUNTIME_ROOT` is the project root
 * (`--cwd "$_GSD_RUNTIME_ROOT"`, `ONBOARDING_ROOT`, …). It must never be
 * repointed at the plugin cache — an experiment that did exactly that made
 * onboarding offer to create `.planning/` inside the cache directory.
 */
const SHIM_RUNTIME_ROOT_SOURCE =
  '_GSD_RUNTIME_ROOT="${RUNTIME_DIR:-$(git rev-parse --show-toplevel 2>/dev/null || pwd)}"';

/** First resolution branch of the shim, as shipped. */
const SHIM_AT_CALL_SOURCE =
  'if _gsd_at "${_GSD_RUNTIME_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}"';

/**
 * Why the plugin needs an injected engine root at all.
 *
 * The shim resolves the engine as `${_GSD_RUNTIME_ROOT}/gsd-core/bin/gsd-tools.cjs`
 * (project-root local installs), then each runtime's config dir, then a `gsd_run`
 * on PATH. A plugin install is none of those: the host runs it from
 * `<config>/plugins/cache/…`. On CodeBuddy v2.189.0 the documented behaviours did
 * not hold either — a plugin's `bin/` was not on the Bash PATH (`command -v
 * gsd_run` → empty), `${CODEBUDDY_PLUGIN_ROOT}` was not exported to Bash and was
 * NOT substituted in skill/command/agent content (verified from a transcript:
 * zero substituted paths, literal token still present). Hook configs are the one
 * place substitution does work.
 */

/**
 * Where CodeBuddy materializes the installed plugin.
 *
 * The host copies the marketplace source into
 * `<config>/plugins/cache/<marketplace>/<plugin>/<version>` and runs THAT copy, so
 * this path is the only stable root the projected content can point at. It is
 * predictable at install time, which is why the cache root is baked into content.
 */
function pluginCacheRoot(root, version) {
  return path.join(root, 'plugins', 'cache', MARKETPLACE_NAME, PLUGIN_NAME, version)
    .split(path.sep).join('/');
}

/**
 * Apply the plugin-mode engine-root injection to one artifact.
 *
 * Two literal patches, applied where the shim exists:
 *   1. after the project-root assignment, add `_GSD_ENGINE_ROOT="<cacheRoot>"`;
 *   2. prepend `${_GSD_ENGINE_ROOT}/gsd-core/bin/gsd-tools.cjs` to the first
 *      `_gsd_at` candidate list.
 * The project-root line and every downstream use of `_GSD_RUNTIME_ROOT` are left
 * untouched.
 *
 * Extension-agnostic on purpose: the shim travels in workflow/agent Markdown AND
 * in `gsd-core/workflows/_runtime-launcher.snippet.sh`, a shell snippet other
 * workflows include. Both patches are exact literals, so files without the shim
 * are untouched.
 */
function retargetShimRuntimeRoot(artifact, cacheRoot) {
  if (!cacheRoot) return artifact;
  if (!artifact.content.includes(SHIM_RUNTIME_ROOT_SOURCE)) return artifact;
  // Only patch the real shim: some references quote a trimmed variant with a
  // plain `if [ -f "$GSD_TOOLS" ]` probe and no `_gsd_at` chain — there the
  // injection would be dead code in documentation.
  if (!artifact.content.includes(SHIM_AT_CALL_SOURCE)) return artifact;
  const engine = cacheRoot.replace(/\/$/, '');
  let content = artifact.content
    .split(SHIM_RUNTIME_ROOT_SOURCE)
    .join(`${SHIM_RUNTIME_ROOT_SOURCE}; _GSD_ENGINE_ROOT="${engine}"`);
  const patchedCall = `if _gsd_at "\${_GSD_ENGINE_ROOT}/gsd-core/bin/\${_GSD_SHIM_NAME}" "\${_GSD_RUNTIME_ROOT}/gsd-core/bin/\${_GSD_SHIM_NAME}"`;
  content = content.split(SHIM_AT_CALL_SOURCE).join(patchedCall);
  return { ...artifact, content };
}

/**
 * Rewrite command mentions to the namespace CodeBuddy registers them under.
 *
 * Plugin components are namespaced (`<plugin>:<name>`), so the flat `/gsd-<stem>`
 * handoffs GSD prints ("Run `/gsd-new-project`") would not resolve for a user who
 * copy-pastes them. The rewrite is name-list driven — only stems the engine
 * actually ships are touched — and applied to Markdown only: engine `.cjs` code
 * contains `/gsd-` patterns that must stay verbatim.
 *
 * Guards:
 *   - `(?<![\w./-])` keeps paths (`…/gsd-core/…`, `/usr/lib/gsd-x`) out;
 *   - `(?![\w-])` prevents partial-stem matches;
 *   - `(?!\.md\b)` leaves filenames like `gsd-plan-phase.md` alone;
 *   - the already-namespaced form has no `/` before `gsd-`, so it never re-matches.
 */
function buildCommandNamespaceRewriter(stems) {
  const known = new Set(stems.map((stem) => String(stem).replace(/^gsd-/, '')));
  const replace = (match, stem) => (known.has(stem) ? `/${PLUGIN_NAME}:gsd-${stem}` : match);
  return (content) => content
    .replace(/(?<![\w./-])\/gsd-([a-z0-9]+(?:-[a-z0-9]+)*)(?![\w-])(?!\.md\b)/g, replace)
    .replace(/(?<![\w./-])\/gsd:([a-z0-9]+(?:-[a-z0-9]+)*)(?![\w-])/g, replace);
}

/** Apply the namespace rewrite to one artifact (Markdown only). */
function rewriteCommandNamespaces(artifact, rewriter) {
  if (!artifact.relativePath.endsWith('.md')) return artifact;
  const content = rewriter(artifact.content);
  return content === artifact.content ? artifact : { ...artifact, content };
}

/**
 * Runtime note appended to every plugin entry point (command / SKILL.md).
 *
 * The static rewrite cannot reach engine OUTPUT: `gsd_run init onboard --raw`
 * returns `next_action.command` as a flat `/gsd-new-project`, and a model that
 * echoes it hands the user a command this install does not register. The note
 * closes that gap by telling the model to translate the flat form.
 */
const PLUGIN_RUNTIME_NOTE = [
  '',
  '<runtime_note>',
  'This GSD install is a CodeBuddy plugin. Every `/gsd-<stem>` command below is',
  'invoked as `/gsd-codebuddy:gsd-<stem>`. Engine output (for example',
  '`next_action.command` from a projection) may still print the flat `/gsd-<stem>`',
  'form — translate it to the namespaced form before handing the command to the user.',
  '</runtime_note>',
  '',
].join('\n');

/** True for the artifacts that are entry points the model reads directly. */
function isPluginEntryPoint(relativePath) {
  return relativePath.startsWith('commands/') || /^skills\/[^/]+\/SKILL\.md$/.test(relativePath);
}

/** First line of the note, used as the idempotence marker (`<runtime_note>` itself is an upstream convention). */
const PLUGIN_RUNTIME_NOTE_MARKER = 'This GSD install is a CodeBuddy plugin.';

/** Append the runtime note to one entry-point artifact. */
function appendPluginRuntimeNote(artifact) {
  if (!isPluginEntryPoint(artifact.relativePath)) return artifact;
  if (artifact.content.includes(PLUGIN_RUNTIME_NOTE_MARKER)) return artifact;
  return { ...artifact, content: `${artifact.content.replace(/\s*$/, '')}\n${PLUGIN_RUNTIME_NOTE}` };
}

/**
 * Build the complete artifact list for the plugin directory itself.
 *
 * `cacheRoot` is the path CodeBuddy will run the plugin from
 * (`pluginCacheRoot(root, version)`). When given, every content path is baked to
 * it, because this host version does NOT substitute `${CODEBUDDY_PLUGIN_ROOT}`
 * in skill/command/agent content — verified from a live session transcript: zero
 * substituted paths, the literal token still present, and the model left
 * hunting for the engine. Hook configs are the exception: the host DOES
 * substitute the variable there (the hook log shows an absolute path), so
 * `hooks/hooks.json` keeps it.
 *
 * Without `cacheRoot` (tests, ad-hoc builds) the variable form is used as-is.
 *
 * @param {{ coreRoot: string, version: string, cacheRoot?: string }} opts
 * @returns {Array<{ relativePath: string, content: string }>}
 */
function buildPluginArtifacts({ coreRoot, version, cacheRoot }) {
  const pathPrefix = cacheRoot ? `${cacheRoot.replace(/\/$/, '')}/` : projection.PLUGIN_PATH_PREFIX;
  const artifacts = [
    ...projection.buildCommandArtifacts({ coreRoot, pathPrefix }),
    ...projection.buildSkillArtifacts({ coreRoot, pathPrefix }),
    ...projection.buildAgentArtifacts({ coreRoot, pathPrefix }),
    ...projection.buildHookArtifacts({ coreRoot }),
    projection.buildHooksPackageJsonArtifact(),
    buildPluginHooksJson({ coreRoot }),
    ...projection.buildEngineArtifacts({ coreRoot, pathPrefix }),
    ...projection.buildScriptsArtifacts({ coreRoot }),
    // The host puts a plugin's bin/ on PATH; the engine shim's last resolution
    // branch needs a bare `gsd_run` there (see buildPluginBinArtifact).
    buildPluginBinArtifact(),
    // Last so it wins any collision: the bundled engine must self-identify as
    // `codebuddy`, otherwise it misresolves its runtime to `claude`.
    projection.buildRuntimeMarkerArtifact(),
    buildPluginJson({ version }),
  ];
  // Last writer wins on any residual path collision so the manifest never
  // records the same file twice; insertion order is preserved.
  const byPath = new Map();
  const rewriteNamespaces = buildCommandNamespaceRewriter(
    projection.loadEngine(coreRoot).roster.readGsdCommandNames(),
  );
  for (const artifact of artifacts) {
    const patched = retargetShimRuntimeRoot(artifact, cacheRoot);
    byPath.set(
      patched.relativePath,
      appendPluginRuntimeNote(rewriteCommandNamespaces(patched, rewriteNamespaces)),
    );
  }
  return [...byPath.values()];
}

/**
 * Build the marketplace-rooted artifact list: marketplace.json plus the plugin
 * tree under `plugins/gsd-codebuddy/`.
 * @param {{ coreRoot: string, version: string, cacheRoot?: string }} opts
 * @returns {Array<{ relativePath: string, content: string }>}
 */
function buildMarketplaceArtifacts({ coreRoot, version, cacheRoot }) {
  return [
    buildMarketplaceJson({ version }),
    ...buildPluginArtifacts({ coreRoot, version, cacheRoot }).map((artifact) => ({
      relativePath: path.posix.join(PLUGIN_SOURCE_SUBDIR, artifact.relativePath),
      content: artifact.content,
    })),
  ];
}

module.exports = Object.freeze({
  PLUGIN_NAME,
  MARKETPLACE_NAME,
  PLUGIN_SOURCE_SUBDIR,
  buildPluginJson,
  buildMarketplaceJson,
  buildPluginHooksJson,
  buildPluginBinArtifact,
  pluginCacheRoot,
  retargetShimRuntimeRoot,
  buildCommandNamespaceRewriter,
  rewriteCommandNamespaces,
  appendPluginRuntimeNote,
  isPluginEntryPoint,
  PLUGIN_RUNTIME_NOTE,
  PLUGIN_RUNTIME_NOTE_MARKER,
  SHIM_RUNTIME_ROOT_SOURCE,
  buildPluginArtifacts,
  buildMarketplaceArtifacts,
});
