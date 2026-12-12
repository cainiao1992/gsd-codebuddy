#!/usr/bin/env node
'use strict';

/**
 * gsd-codebuddy — EoS CLI entry point.
 *
 * Projects GSD commands + skills + agents + hooks + the engine into CodeBuddy's
 * config dir (~/.codebuddy, or CODEBUDDY_CONFIG_DIR / --root), records installed
 * files in a manifest so uninstall is deterministic and updates are
 * hash-protected, and wires the host-level hooks into settings.json.
 * Commands: install, uninstall, descriptor, doctor. No external deps.
 *
 * Two integration modes:
 *   traditional — files land in the config dir itself
 *   plugin      — a `.codebuddy-plugin/` marketplace is staged and installed
 *                 through `codebuddy plugin marketplace add` + `plugin install`
 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const readline = require('node:readline/promises');

const { execFileSync } = require('node:child_process');

const eos = require('../src/eos.cjs'); // initialize, resolveCoreRoot
const projection = require('../src/projection.cjs'); // buildInstallArtifacts
const plugin = require('../src/plugin.cjs'); // buildMarketplaceArtifacts
const pkg = require('../package.json'); // version: the plugin cache path carries it

/** The CodeBuddy CLI binary names, in probe order. */
const CODEBUDDY_BINARIES = ['codebuddy', 'cbc'];

/** Build the descriptor object from the EoS context. */
function descriptorOf(ctx) {
  return {
    id: 'gsd-codebuddy',
    protocolVersion: ctx.negotiation.protocolVersion,
    profile: ctx.profile,
    interfacePoints: ['command', 'dispatch', 'model', 'hooks', 'state', 'artifact'],
    axes: ctx.axes,
  };
}

// ── ANSI helpers ────────────────────────────────────────────────────────────
const C = { green: '\x1b[32m', yellow: '\x1b[33m', red: '\x1b[31m', cyan: '\x1b[36m', reset: '\x1b[0m' };
const OK = `${C.green}✓${C.reset}`;
const WARN = `${C.yellow}⚠${C.reset}`;
const FAIL = `${C.red}✗${C.reset}`;

const MANIFEST_NAME = '.gsd-codebuddy-manifest.json';
const SETTINGS_NAME = 'settings.json';
/** Staging directory (inside the config root) that holds the local marketplace. */
const PLUGIN_STAGE_NAME = 'gsd-codebuddy-plugin';

/** GSD's machine-wide config, shared by every runtime and read by every project. */
const GSD_DIR_NAME = '.gsd';
const DEFAULTS_FILE_NAME = 'defaults.json';
const DEFAULTS_PROVENANCE_FILE_NAME = 'defaults-provenance.json';
/**
 * Provenance owner for the defaults this package sets. The official gsd-core
 * `--codebuddy` installer signs as `codebuddy`; distinct owners mean neither
 * uninstaller reverts a default the other install still needs.
 */
const DEFAULTS_OWNER = 'gsd-codebuddy';
/** Indent matching the JSON the engine and the official installer write. */
const CONFIG_INDENT = 2;

// ── Argument parsing ────────────────────────────────────────────────────────

/**
 * Parse argv into { command, root, force, plugin, statusline, error }. Unknown
 * flags are ignored. A `--root` that is missing a value or would swallow the
 * next flag is refused rather than silently resolving to a directory named
 * `--force`.
 */
function parseArgs(argv) {
  let command = null;
  let root = null;
  let force = false;
  let isPlugin = false;
  let statusline = true;
  let error = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--root' || a === '-r') {
      const value = argv[++i];
      if (value === undefined || value.startsWith('-')) {
        error = '--root expects a directory';
      } else {
        root = value;
      }
    } else if (a.startsWith('--root=')) {
      root = a.slice('--root='.length);
    } else if (a === '--force') {
      force = true;
    } else if (a === '--plugin') {
      isPlugin = true;
    } else if (a === '--no-statusline') {
      statusline = false;
    } else if (!a.startsWith('-') && command === null) {
      command = a;
    }
  }
  return { command, root, force, plugin: isPlugin, statusline, error: error || null };
}

// ── Target resolution ───────────────────────────────────────────────────────

/** Expand a leading `~` (alone or followed by a separator) to the home dir. */
function expandTilde(value, homedir = os.homedir()) {
  return value.replace(/^~(?=$|[/\\])/, homedir);
}

/**
 * Resolve the target config directory.
 * Priority: --root flag > CODEBUDDY_CONFIG_DIR env > ~/.codebuddy.
 * The interactive prompt lives in main() (promptRoot) so this stays pure and
 * synchronous — the prompt only fires when neither a flag nor the env is set.
 */
function resolveRoot(rootFlag, env = process.env, homedir = os.homedir()) {
  if (rootFlag) return path.resolve(expandTilde(rootFlag, homedir));
  if (env.CODEBUDDY_CONFIG_DIR) return path.resolve(expandTilde(env.CODEBUDDY_CONFIG_DIR, homedir));
  return path.join(homedir, '.codebuddy');
}

/** Ask for the config directory on a TTY; returns the resolved path. */
async function promptRoot() {
  const defaultDir = path.join(os.homedir(), '.codebuddy');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question(
      `\n  ${C.cyan}CodeBuddy config directory${C.reset} ${C.yellow}[${defaultDir}]${C.reset}: `,
    )).trim();
    return answer === '' ? defaultDir : path.resolve(expandTilde(answer));
  } finally {
    rl.close();
  }
}

/** Resolve the root for a command: flag/env win; otherwise prompt on a TTY. */
async function resolveRootInteractive(rootFlag) {
  if (rootFlag || process.env.CODEBUDDY_CONFIG_DIR) return resolveRoot(rootFlag);
  if (process.stdin.isTTY) return promptRoot();
  return resolveRoot(null);
}

/** Resolve the integration mode: --plugin flag > interactive prompt (TTY) > traditional. */
async function resolveMode(pluginFlag) {
  if (pluginFlag) return 'plugin';
  if (process.stdin.isTTY) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    console.log('');
    console.log(`  ${C.cyan}Select integration mode:${C.reset}`);
    console.log(`    ${C.cyan}1${C.reset}) traditional  — write files into the CodeBuddy config dir (default)`);
    console.log(`    ${C.cyan}2${C.reset}) plugin       — install as a CodeBuddy plugin via a local marketplace`);
    const answer = (await rl.question(`\n  ${C.cyan}Enter choice [1]:${C.reset} `)).trim();
    rl.close();
    if (answer === '2' || answer.toLowerCase() === 'plugin') return 'plugin';
  }
  return 'traditional';
}

/**
 * Locate the CodeBuddy CLI, or null when it is not installed. Returning null
 * (rather than exiting) keeps the lookup testable and lets callers decide
 * whether the missing binary is fatal for the command they are running.
 */
function resolveCodebuddyBinary() {
  const win = process.platform === 'win32';
  const locator = win ? 'where' : 'which';
  for (const binary of CODEBUDDY_BINARIES) {
    try {
      const out = execFileSync(locator, [binary], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      if (!win) return binary;
      // `where` prints every PATHEXT match (one per line); return the first one
      // cmd.exe can launch. npm's global install yields `codebuddy.cmd`, which
      // spawn refuses without a shell since Node's CVE-2024-27980 hardening —
      // runCodebuddy routes those through cmd.exe, but only when it can see the
      // real extension, so a bare name would not do.
      const hit = out
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => /\.(exe|cmd|bat|com)$/i.test(line));
      if (hit) return hit;
    } catch {
      // try the next name
    }
  }
  return null;
}

/** Print the reason a plugin command cannot run, in one place. */
function reportMissingCodebuddy() {
  console.error(`${FAIL} No CodeBuddy CLI found on PATH (tried: ${CODEBUDDY_BINARIES.join(', ')}).`);
  console.error(`    Install it first, or use the traditional mode (omit --plugin).`);
}

// ── Crypto + IO helpers ─────────────────────────────────────────────────────

/** SHA-256 hex of a UTF-8 string. */
function sha256(content) {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

/** Atomic write: temp sibling + rename (crash-safe on POSIX/NTFS). Makes dirs. */
function atomicWrite(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = filePath + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, filePath);
}

/** Write a projected artifact, applying the executable bit where the host execs it. */
function writeArtifact(target, artifact) {
  atomicWrite(target, artifact.content);
  if (projection.isExecutableArtifact(artifact.relativePath)) {
    try {
      fs.chmodSync(target, 0o755);
    } catch {
      // Windows has no chmod bits; the interpreter is invoked explicitly.
    }
  }
}

// ── Manifest helpers ────────────────────────────────────────────────────────

/**
 * Read manifest { files: [{ path, sha256 }] }, or null if absent.
 * A present-but-corrupted manifest throws: treating it as absent would
 * silently disable the user-modified file protection.
 */
function readManifest(root) {
  const manifestPath = path.join(root, MANIFEST_NAME);
  let raw;
  try {
    raw = fs.readFileSync(manifestPath, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    return null;
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.files)) return { files: [] };
    // Keep the meta fields written beside `files` (mode, version, settings).
    return { ...parsed, files: parsed.files.filter((f) => f && typeof f.path === 'string') };
  } catch (err) {
    throw new Error(`${manifestPath} is not valid JSON: ${err.message}`);
  }
}

/** Write manifest atomically. */
function writeManifest(root, entries, meta = {}) {
  const body = { runtime: 'codebuddy', ...meta, files: entries };
  atomicWrite(path.join(root, MANIFEST_NAME), JSON.stringify(body, null, 2) + '\n');
}

/**
 * Remove directories left empty after deleting tracked files.
 * Collects the ancestor dirs of every path (strictly under `root`), then
 * rmdir's each bottom-up. Non-empty dirs (user files remain) are skipped.
 */
function pruneEmptyDirs(root, filePaths) {
  const candidates = new Set();
  const rootPrefix = root + path.sep;
  for (const file of filePaths) {
    let dir = path.dirname(file);
    while (dir !== root && dir.startsWith(rootPrefix)) {
      candidates.add(dir);
      const parent = path.dirname(dir);
      if (parent === dir) break; // fs root guard
      dir = parent;
    }
  }
  const sorted = [...candidates].sort((a, b) => b.length - a.length);
  let pruned = 0;
  for (const dir of sorted) {
    try {
      fs.rmdirSync(dir);
      pruned++;
    } catch (err) {
      if (err.code !== 'ENOTEMPTY' && err.code !== 'ENOENT') throw err;
    }
  }
  return pruned;
}

// ── settings.json helpers ───────────────────────────────────────────────────

/**
 * Read and parse settings.json, or return {} if absent.
 * A present-but-corrupted file throws: callers must never clobber a
 * settings.json they could not parse.
 */
function readSettings(root) {
  const settingsPath = path.join(root, SETTINGS_NAME);
  let raw;
  try {
    raw = fs.readFileSync(settingsPath, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    return {};
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`${settingsPath} is not valid JSON: ${err.message}`);
  }
}

/** Posix-normalize a path for hook-command substring matching. */
function posixPath(p) {
  return p.replace(/\\/g, '/');
}

// ── GSD machine-wide defaults ───────────────────────────────────────────────

/**
 * `~/.gsd/defaults.json` (or `$GSD_HOME/.gsd/defaults.json`): GSD's machine-wide
 * config, read by every runtime and every project. The official `--codebuddy`
 * installer sets two keys here; without the first, the engine hands CodeBuddy
 * subagents Claude's `opus`/`sonnet` aliases, which the host cannot resolve.
 */
function gsdDefaultsPath(homedir = os.homedir(), env = process.env) {
  return path.join(env.GSD_HOME || homedir, GSD_DIR_NAME, DEFAULTS_FILE_NAME);
}

/** A JSON object read from disk; unreadable, absent or non-object counts as empty. */
function readJsonObject(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Set the two defaults a non-Claude runtime needs, with gsd-core's installer's
 * rules:
 *   - `resolve_model_ids: "omit"` — without it the engine falls through to
 *     Claude's tier aliases. An explicit `true` opt-in is the user's and stays.
 *   - `runtime` — only when unset, so another runtime's choice is kept.
 * Returns the keys it set; a sidecar records them for revertRuntimeDefaults.
 */
function writeRuntimeDefaults({ env = process.env, homedir = os.homedir(), runtime = projection.RUNTIME } = {}) {
  const defaultsPath = gsdDefaultsPath(homedir, env);
  const defaults = readJsonObject(defaultsPath);
  const setNow = {};
  // Three-valued: false/absent → aliases; true → full IDs; "omit" → none.
  if (defaults.resolve_model_ids !== true && defaults.resolve_model_ids !== 'omit') {
    defaults.resolve_model_ids = 'omit';
    setNow.resolve_model_ids = true;
  }
  if (defaults.runtime === undefined || defaults.runtime === null || defaults.runtime === '') {
    defaults.runtime = runtime;
    setNow.runtime = true;
  }
  if (Object.keys(setNow).length > 0) {
    atomicWrite(defaultsPath, `${JSON.stringify(defaults, null, CONFIG_INDENT)}\n`);
  }

  const gsdDir = path.dirname(defaultsPath);
  const provenancePath = path.join(gsdDir, DEFAULTS_PROVENANCE_FILE_NAME);
  const provenance = readJsonObject(provenancePath);
  provenance.version ??= 1;
  const keys = provenance.keys && typeof provenance.keys === 'object' ? provenance.keys : {};
  provenance.keys = keys;
  for (const key of ['resolve_model_ids', 'runtime']) {
    const entry = setNow[key] ? { setValue: defaults[key], runtimes: [] } : keys[key];
    if (!entry) continue;
    keys[key] = entry;
    // A default this install only found is one it now relies on too.
    if (Array.isArray(entry.runtimes) && !entry.runtimes.includes(DEFAULTS_OWNER)) entry.runtimes.push(DEFAULTS_OWNER);
  }
  atomicWrite(provenancePath, `${JSON.stringify(provenance, null, CONFIG_INDENT)}\n`);
  return setNow;
}

/**
 * Undo writeRuntimeDefaults. A key goes only when no other install still needs
 * it and it still holds the value this one wrote — never a user's edit.
 * @returns {string[]} the keys removed
 */
function revertRuntimeDefaults({ env = process.env, homedir = os.homedir() } = {}) {
  const defaultsPath = gsdDefaultsPath(homedir, env);
  const gsdDir = path.dirname(defaultsPath);
  const provenancePath = path.join(gsdDir, DEFAULTS_PROVENANCE_FILE_NAME);
  if (!fs.existsSync(provenancePath)) return [];
  const provenance = readJsonObject(provenancePath);
  const keys = provenance.keys && typeof provenance.keys === 'object' ? provenance.keys : {};
  const defaults = fs.existsSync(defaultsPath) ? readJsonObject(defaultsPath) : null;
  const reverted = [];
  for (const [key, entry] of Object.entries(keys)) {
    if (!entry || !Array.isArray(entry.runtimes)) {
      delete keys[key];
      continue;
    }
    entry.runtimes = entry.runtimes.filter((owner) => owner !== DEFAULTS_OWNER);
    if (entry.runtimes.length > 0) continue;
    if (defaults && defaults[key] === entry.setValue) {
      delete defaults[key];
      reverted.push(key);
    }
    delete keys[key];
  }
  if (reverted.length > 0) {
    if (Object.keys(defaults).length === 0) fs.rmSync(defaultsPath, { force: true });
    else atomicWrite(defaultsPath, `${JSON.stringify(defaults, null, CONFIG_INDENT)}\n`);
  }
  if (Object.keys(keys).length === 0) fs.rmSync(provenancePath, { force: true });
  else atomicWrite(provenancePath, `${JSON.stringify(provenance, null, CONFIG_INDENT)}\n`);
  try {
    fs.rmdirSync(gsdDir); // only when no other GSD state lives there
  } catch {
    // Non-empty: something else owns it.
  }
  return reverted;
}

/** Report the defaults an install just set, the way the official installer does. */
function reportRuntimeDefaults(setNow) {
  for (const key of Object.keys(setNow)) {
    console.log(`${OK} Set ${key}: ${JSON.stringify(readJsonObject(gsdDefaultsPath())[key])} in ${gsdDefaultsPath()}`);
  }
}

/** The machine-wide defaults go back only once no gsd-codebuddy surface still reads them. */
function revertDefaultsIfLastSurface(root) {
  if (installedSurfaces(root).length > 0) return;
  const reverted = revertRuntimeDefaults();
  if (reverted.length > 0) {
    console.log(`${OK} Reverted ${reverted.join(', ')} in ${gsdDefaultsPath()} (set by this install)`);
  }
}

/**
 * Strip every hook entry whose command references one of GSD's installed hook
 * scripts under `root` (`<root>/hooks/gsd-*`), leaving user-authored hooks —
 * even in the same matcher group — untouched. This removes both a previous
 * gsd-codebuddy registration and a stale one left by gsd-core's own installer,
 * so a reinstall never double-registers.
 */
function stripGsdHookEntries(settings, root) {
  const hooks = settings.hooks;
  if (!hooks) return { settings, removed: 0 };
  const hooksPrefix = `${posixPath(root)}/hooks/gsd-`;
  let removed = 0;
  for (const event of Object.keys(hooks)) {
    if (!Array.isArray(hooks[event])) continue;
    hooks[event] = hooks[event]
      .map((group) => {
        const remaining = (group.hooks || []).filter((h) => {
          const managed = typeof h.command === 'string'
            && posixPath(h.command).includes(hooksPrefix)
            && /gsd-[A-Za-z0-9._-]+\.(?:c?js|mjs|sh)/.test(h.command);
          if (managed) removed++;
          return !managed;
        });
        return remaining.length > 0 ? { ...group, hooks: remaining } : null;
      })
      .filter(Boolean);
    if (hooks[event].length === 0) delete hooks[event];
  }
  if (Object.keys(hooks).length === 0) delete settings.hooks;
  return { settings, removed };
}

/**
 * Merge GSD hooks into settings, preserving existing user hooks.
 * Entries are added per event; a command already present anywhere under the
 * same event+matcher is not duplicated.
 */
function mergeHooksIntoSettings(settings, gsdHooks) {
  const hooks = settings.hooks || {};
  for (const [event, groups] of Object.entries(gsdHooks)) {
    if (!hooks[event]) hooks[event] = [];
    for (const group of groups) {
      const matcher = group.matcher || '';
      const existing = hooks[event].find((g) => (g.matcher || '') === matcher);
      if (existing) {
        existing.hooks = existing.hooks || [];
        const existingCmds = new Set(existing.hooks.map((h) => h.command));
        for (const h of group.hooks) {
          if (!existingCmds.has(h.command)) existing.hooks.push(h);
        }
      } else {
        hooks[event].push(group);
      }
    }
  }
  settings.hooks = hooks;
  return settings;
}

// ── Wire hooks ──────────────────────────────────────────────────────────────

/**
 * Rewrite settings.json for an install: strip GSD-owned hooks under this root,
 * merge the freshly projected ones, and apply the statusLine decision.
 * Returns the event count.
 *
 * `statusLine.action` is one of: `install`/`keep` (write `command`), `remove`
 * (delete a GSD statusLine this package installed earlier), `foreign`/`none`
 * (leave it alone). `contextWarnings` must match the statusLine decision: it is
 * true only when this install writes the bridge the monitor reads.
 */
function wireHooks(root, coreRoot, pathPrefix, { contextWarnings = false, statusLine = null } = {}) {
  const gsdHooks = projection.buildHooksConfig({ coreRoot, pathPrefix, contextWarnings });
  const settings = readSettings(root);
  const { settings: stripped, removed } = stripGsdHookEntries(settings, root);
  const merged = mergeHooksIntoSettings(stripped, gsdHooks);
  if (statusLine && (statusLine.action === 'install' || statusLine.action === 'keep')) {
    merged.statusLine = { type: 'command', command: statusLine.command };
  } else if (statusLine && statusLine.action === 'remove') {
    delete merged.statusLine;
  }
  atomicWrite(path.join(root, SETTINGS_NAME), JSON.stringify(merged, null, CONFIG_INDENT) + '\n');
  if (removed > 0) {
    console.log(`${OK} Removed ${removed} stale GSD hook entr${removed === 1 ? 'y' : 'ies'} from ${SETTINGS_NAME}`);
  }
  return Object.keys(gsdHooks).length;
}

/** True when a statusLine command runs this install's GSD statusline. */
function isGsdStatusLine(command, root) {
  if (typeof command !== 'string') return false;
  return posixPath(command).includes(`${posixPath(root)}/hooks/gsd-statusline.js`);
}

/**
 * Decide what to do with settings.json.statusLine.
 *
 * The statusline is opt-out (`--no-statusline`) and never clobbers a statusline
 * the user configured: only an absent slot is filled, and a GSD statusline this
 * package wrote earlier is refreshed. Context warnings follow it exactly —
 * without a writer of the metrics bridge they cannot fire.
 *
 * @returns {{ action: 'install'|'keep'|'remove'|'foreign'|'none', command?: string, contextWarnings: boolean, reason?: string }}
 */
function planStatusLine({ root, coreRoot, settings, enabled, platform = process.platform }) {
  const current = settings.statusLine;
  const ours = current && isGsdStatusLine(current.command, root);
  if (!enabled) {
    return ours
      ? { action: 'remove', contextWarnings: false }
      : { action: current ? 'foreign' : 'none', contextWarnings: false, reason: 'disabled by --no-statusline' };
  }
  if (current && !ours) {
    return { action: 'foreign', contextWarnings: false };
  }
  const command = projection.buildStatusLineCommand({ coreRoot, root, platform });
  if (!command) {
    return {
      action: ours ? 'remove' : 'none',
      contextWarnings: false,
      reason: platform === 'win32'
        ? 'CodeBuddy runs a statusLine through cmd.exe on Windows and GSD\'s statusline is a POSIX shell command'
        : 'no node runner could be resolved for the statusline command',
    };
  }
  return { action: ours ? 'keep' : 'install', command, contextWarnings: true };
}

// ── Commands ────────────────────────────────────────────────────────────────

/**
 * install — handshake, project, hash-check, atomic-write, manifest, hooks.
 * Refuses to write anything when a tracked file was modified without --force.
 */
async function cmdInstall({ root, force, statusline = true }) {
  console.log(`${C.cyan}gsd-codebuddy install${C.reset} → ${root}`);

  const ctx = eos.initialize();
  const desc = descriptorOf(ctx);
  console.log(`${OK} Handshake: protocol v${desc.protocolVersion}, profile "${desc.profile}" (core: ${ctx.coreRoot})`);

  const coreRoot = ctx.coreRoot;
  const reuse = projection.shouldReuseArgsNonce(root);
  const artifacts = projection.withArgsNonce({ coreRoot, root, reuse }, () =>
    projection.buildInstallArtifacts({ coreRoot, root }));

  let prev = null;
  try {
    prev = readManifest(root);
  } catch (err) {
    if (!force) {
      console.error(`${FAIL} ${err.message}`);
      console.error(`    Change protection needs a readable manifest. Re-run with --force to reinstall anyway.`);
      return 1;
    }
    console.log(`${WARN} ${err.message}`);
    console.log(`${WARN} Proceeding without change protection (--force).`);
  }
  const prevHash = prev ? new Map(prev.files.map((f) => [f.path, f.sha256])) : new Map();

  // Pass 1 — detect user edits before touching the tree, so a refusal writes nothing.
  const conflicts = [];
  for (const art of artifacts) {
    const target = path.join(root, art.relativePath);
    const oldHash = prevHash.get(target);
    if (oldHash === undefined || !fs.existsSync(target)) continue;
    if (sha256(fs.readFileSync(target, 'utf8')) !== oldHash) conflicts.push(art.relativePath);
  }
  if (conflicts.length > 0 && !force) {
    for (const rel of conflicts) console.error(`${FAIL} Modified since the last install: ${rel}`);
    console.error(`    Refusing to overwrite ${conflicts.length} file${conflicts.length === 1 ? '' : 's'}. Nothing was written.`);
    console.error(`    Re-run with --force to clobber the edits.`);
    return 1;
  }
  for (const rel of conflicts) console.log(`${WARN} Clobbering user-modified file (--force): ${rel}`);

  // Read the shared settings before writing anything: an unparseable file must
  // stop the install here, not after 900 artifacts have landed. The statusLine
  // decision belongs to the same step — it is written into this file below.
  const settingsPath = path.join(root, SETTINGS_NAME);
  const settingsExisted = fs.existsSync(settingsPath);
  let statusLine;
  try {
    statusLine = planStatusLine({ root, coreRoot, settings: readSettings(root), enabled: statusline });
  } catch (err) {
    console.error(`${FAIL} ${err.message}`);
    console.error(`    Refusing to install with an unreadable ${SETTINGS_NAME}. Nothing was written.`);
    return 1;
  }

  // Past the refusal point now: no user file has been touched. The shared
  // defaults are still ours to set, and uninstall removes them again — but only
  // when no other gsd-codebuddy surface is left.
  reportRuntimeDefaults(writeRuntimeDefaults());

  // Pass 2 — write the projection.
  const entries = [];
  const produced = new Set();
  for (const art of artifacts) {
    const target = path.join(root, art.relativePath);
    writeArtifact(target, art);
    entries.push({ path: target, sha256: sha256(art.content) });
    produced.add(target);
  }

  // Pass 3 — drop files a previous version tracked that this one no longer ships.
  let removedStale = 0;
  for (const [target, oldHash] of prevHash) {
    if (produced.has(target)) continue;
    if (!fs.existsSync(target)) continue;
    try {
      if (sha256(fs.readFileSync(target, 'utf8')) !== oldHash) {
        console.log(`${WARN} Keeping user-modified stale file: ${path.relative(root, target)}`);
        continue;
      }
      fs.unlinkSync(target);
      removedStale++;
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }

  const count = (prefix, flatOnly = false) => artifacts.filter((a) => (flatOnly
    ? new RegExp(`^${prefix}[^/]+$`).test(a.relativePath)
    : a.relativePath.startsWith(prefix))).length;
  console.log(`${OK} Projected ${count('commands/')} commands, ${count('skills/')} skills, ${count('agents/')} agents`);
  console.log(`${OK} Bundled ${count('hooks/', true)} hook scripts + ${count('hooks/lib/')} lib helpers, ${count('scripts/')} package scripts`);
  console.log(`${OK} Bundled gsd-core engine (${count('gsd-core/')} files, runtime marker "${projection.RUNTIME_MARKER_VALUE}")`);

  writeManifest(root, entries, {
    mode: 'traditional',
    version: projection.readPackageVersion({ coreRoot }),
    settings: { path: settingsPath, created: !settingsExisted },
    // Recorded so uninstall removes only a statusLine this install wrote.
    statusLine: statusLine.contextWarnings ? { command: statusLine.command } : null,
  });
  console.log(`${OK} Manifest written (${entries.length} files${removedStale ? `, ${removedStale} stale removed` : ''})`);

  const eventCount = wireHooks(root, coreRoot, root, {
    contextWarnings: statusLine.contextWarnings,
    statusLine,
  });
  if (eventCount > 0) {
    console.log(`${OK} Wired ${eventCount} hook event${eventCount === 1 ? '' : 's'} into ${SETTINGS_NAME}`);
  } else {
    console.log(`${WARN} No hooks registered (engine hook tables are empty?)`);
  }
  if (statusLine.action === 'install' || statusLine.action === 'keep') {
    console.log(`${OK} Statusline: GSD statusline configured (context warnings on)`);
  } else if (statusLine.action === 'remove') {
    console.log(`${OK} Removed the GSD statusline (--no-statusline)`);
  } else if (statusLine.action === 'foreign') {
    console.log(`${WARN} A statusLine is already configured — left untouched; GSD context warnings stay off.`);
  } else if (statusLine.reason) {
    console.log(`${WARN} Statusline not registered: ${statusLine.reason}. GSD context warnings stay off.`);
  }

  console.log(`${OK} Done. Restart CodeBuddy (or run /reload-plugins) to pick up the commands.`);
  return 0;
}

/** uninstall — delete every tracked file (missing is fine), prune, clean hooks. */
function cmdUninstall({ root }) {
  console.log(`${C.cyan}gsd-codebuddy uninstall${C.reset} → ${root}`);
  let manifest;
  try {
    manifest = readManifest(root);
  } catch (err) {
    console.error(`${FAIL} ${err.message}`);
    console.error(`    Fix or delete the manifest manually, then re-run uninstall.`);
    return 1;
  }
  if (!manifest || manifest.files.length === 0) {
    console.log(`${WARN} No manifest found — nothing to uninstall.`);
    // Safe even here: the provenance sidecar gate means this only removes keys
    // this package recorded setting, and only while no other surface needs them.
    revertDefaultsIfLastSurface(root);
    return 0;
  }
  let removed = 0;
  for (const entry of manifest.files) {
    try {
      fs.unlinkSync(entry.path);
      removed++;
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }
  try {
    fs.unlinkSync(path.join(root, MANIFEST_NAME));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  console.log(`${OK} Removed ${removed} file${removed === 1 ? '' : 's'} + manifest.`);

  const pruned = pruneEmptyDirs(root, manifest.files.map((f) => f.path));
  if (pruned > 0) {
    console.log(`${OK} Pruned ${pruned} empty director${pruned === 1 ? 'y' : 'ies'}.`);
  }

  // Clean GSD hooks from settings.json — match the exact hook path prefix this
  // install wrote, so user hooks living under the same root survive.
  const settingsPath = path.join(root, SETTINGS_NAME);
  if (fs.existsSync(settingsPath)) {
    let settings;
    try {
      settings = readSettings(root);
    } catch (err) {
      console.log(`${WARN} ${err.message}`);
      console.log(`    Left ${SETTINGS_NAME} untouched — remove GSD hook entries manually.`);
      revertDefaultsIfLastSurface(root);
      return 0;
    }
    const { settings: cleaned, removed: hookCount } = stripGsdHookEntries(settings, root);
    // Only a statusLine this install wrote is ours to remove; a user's own is
    // never touched, even when the manifest has no record of one.
    let removedStatusLine = false;
    if (manifest.statusLine && isGsdStatusLine(cleaned.statusLine && cleaned.statusLine.command, root)) {
      delete cleaned.statusLine;
      removedStatusLine = true;
    }
    if (hookCount > 0 || removedStatusLine) {
      atomicWrite(settingsPath, JSON.stringify(cleaned, null, CONFIG_INDENT) + '\n');
      if (hookCount > 0) {
        console.log(`${OK} Removed ${hookCount} GSD hook entr${hookCount === 1 ? 'y' : 'ies'} from ${SETTINGS_NAME}`);
      }
      if (removedStatusLine) console.log(`${OK} Removed the GSD statusline from ${SETTINGS_NAME}`);
    }
    // A settings.json this install created goes away with it once nothing else
    // lives in it; one that was already here always survives.
    if (manifest.settings?.created === true && Object.keys(cleaned).length === 0) {
      fs.rmSync(settingsPath, { force: true });
      console.log(`${OK} Removed ${SETTINGS_NAME} (created by this install)`);
    }
  }

  revertDefaultsIfLastSurface(root);
  return 0;
}

// ── Plugin mode ─────────────────────────────────────────────────────────────

/** Env for child CodeBuddy invocations: keep the resolved root in force. */
function codebuddyEnv(root) {
  return { ...process.env, CODEBUDDY_CONFIG_DIR: root };
}

/**
 * Quote one argv token for cmd.exe. With `shell: true` Node joins the tokens
 * with spaces without any escaping, so a token containing spaces (an install
 * root like `C:\Users\John Doe\`) would split, and a bare `"` would break the
 * line. Inside double quotes cmd treats `""` as a literal quote.
 */
function quoteForCmd(token) {
  if (token === '') return '""';
  if (!/[\s"&()[\]{}^=;!'+,`~]/.test(token)) return token;
  return `"${token.replace(/"/g, '""')}"`;
}

/** Run a CodeBuddy CLI subcommand, capturing output; returns { ok, output }. */
function runCodebuddy(binary, args, root) {
  // A `.cmd`/`.bat` shim (npm's global install on Windows) cannot be spawned
  // directly since Node's CVE-2024-27980 hardening — route it through cmd.exe.
  const viaShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(binary);
  try {
    const output = execFileSync(
      viaShell ? quoteForCmd(binary) : binary,
      viaShell ? args.map(quoteForCmd) : args,
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: codebuddyEnv(root),
        shell: viaShell,
      },
    );
    return { ok: true, output };
  } catch (err) {
    const output = `${err.stdout || ''}${err.stderr || ''}` || String(err.message || err);
    return { ok: false, output };
  }
}

/** Synchronous sleep (ms) without spawning a process. */
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Run a plugin mutation, retrying while CodeBuddy holds its settings lock.
 *
 * `settings.json` writes are guarded by `<configDir>/.settings.json.workbuddy.lock`
 * and a failed plugin command can leave that lock in place for a moment, which
 * makes the NEXT command fail with "Lock file is already being held". Retrying is
 * the safe recovery — removing the lock ourselves could race a live session.
 */
function runCodebuddyWithRetry(binary, args, root, attempts = 6) {
  let result = runCodebuddy(binary, args, root);
  for (let i = 1; i < attempts && !result.ok; i++) {
    if (!/lock file is already being held|lock/i.test(result.output)) break;
    sleepSync(500 * i);
    result = runCodebuddy(binary, args, root);
  }
  return result;
}

/** The staged marketplace root for this config dir. */
function pluginStageDir(root) {
  return path.join(root, PLUGIN_STAGE_NAME);
}

/** Remove the versioned plugin cache for our local marketplace. */
function prunePluginCache(root) {
  fs.rmSync(path.join(root, 'plugins', 'cache', plugin.MARKETPLACE_NAME), { recursive: true, force: true });
}

/** True when our local marketplace is registered in this config dir. */
function isMarketplaceRegistered(root) {
  try {
    const known = JSON.parse(fs.readFileSync(path.join(root, 'plugins', 'known_marketplaces.json'), 'utf8'));
    return Boolean(known && known[plugin.MARKETPLACE_NAME]);
  } catch {
    return false;
  }
}

/**
 * Remove the marketplace registration. Skipped entirely when nothing is
 * registered: on a fresh config dir that command can only fail, and a failing
 * plugin mutation is what leaves CodeBuddy's `.settings.json.workbuddy.lock`
 * behind, which in turn silently suppresses the NEXT command's settings write.
 */
function removeMarketplace(binary, root) {
  if (!isMarketplaceRegistered(root)) return false;
  const result = runCodebuddyWithRetry(binary, ['plugin', 'marketplace', 'remove', plugin.MARKETPLACE_NAME], root);
  return result.ok;
}

/** The plugin id CodeBuddy registers (`plugin@marketplace`). */
function pluginId() {
  return `${plugin.PLUGIN_NAME}@${plugin.MARKETPLACE_NAME}`;
}

/** True when our plugin has an install record in this config dir. */
function isPluginInstalled(root) {
  try {
    const registry = JSON.parse(fs.readFileSync(path.join(root, 'plugins', 'installed_plugins.json'), 'utf8'));
    const records = registry && registry.plugins && registry.plugins[pluginId()];
    return Boolean(records && records.length > 0);
  } catch {
    return false;
  }
}

/** The surfaces of this package that are live in a config dir, in probe order. */
function installedSurfaces(root) {
  const surfaces = [];
  if (fs.existsSync(path.join(root, MANIFEST_NAME))) surfaces.push('traditional');
  if (isPluginInstalled(root)) surfaces.push('plugin');
  return surfaces;
}

/** True when settings.json marks the plugin enabled. */
function isPluginEnabled(root) {
  try {
    const settings = readSettings(root);
    return Boolean(settings.enabledPlugins && settings.enabledPlugins[pluginId()] === true);
  } catch {
    return false;
  }
}

/** install --plugin — stage a local marketplace, then install it at user scope. */
async function cmdInstallPlugin({ root }) {
  console.log(`${C.cyan}gsd-codebuddy install --plugin${C.reset} → ${root}`);
  const binary = resolveCodebuddyBinary();
  if (!binary) {
    reportMissingCodebuddy();
    return 1;
  }

  const ctx = eos.initialize();
  const desc = descriptorOf(ctx);
  console.log(`${OK} Handshake: protocol v${desc.protocolVersion}, profile "${desc.profile}" (core: ${ctx.coreRoot})`);

  const coreRoot = ctx.coreRoot;
  const stage = pluginStageDir(root);
  // The host runs the plugin from its versioned cache, not from the stage, so the
  // projected content has to point there (this host does not substitute
  // ${CODEBUDDY_PLUGIN_ROOT} in skill/command/agent content).
  const cacheRoot = plugin.pluginCacheRoot(root, pkg.version);
  // Reuse only for roots under $HOME — a stage inside a repo must never seed a
  // nonce into a committable tree (the same invariant as the traditional mode).
  const reuse =
    projection.shouldReuseArgsNonce(root) &&
    fs.existsSync(path.join(stage, 'plugins', plugin.PLUGIN_NAME, 'gsd-core', 'workflows'));
  const artifacts = projection.withArgsNonce({ coreRoot, root: stage, reuse }, () =>
    plugin.buildMarketplaceArtifacts({ coreRoot, version: pkg.version, cacheRoot }));

  // Replace the stage atomically enough: write every artifact, then validate.
  fs.rmSync(stage, { recursive: true, force: true });
  for (const art of artifacts) {
    writeArtifact(path.join(stage, art.relativePath), art);
  }
  const count = (prefix) => artifacts.filter((a) => a.relativePath.includes(prefix)).length;
  console.log(
    `${OK} Generated plugin: ${count('/commands/')} commands, ${count('/skills/')} skills, ` +
    `${count('/agents/')} agents, ${count('/gsd-core/')} engine files`,
  );

  const validation = runCodebuddy(binary, ['plugin', 'validate', path.join(stage, plugin.PLUGIN_SOURCE_SUBDIR)], root);
  const verdict = runCodebuddy(binary, ['plugin', 'validate', stage], root);
  if (!validation.ok || !verdict.ok) {
    console.error(`${FAIL} CodeBuddy rejected the generated manifests:`);
    console.error(`${validation.output.trim()}`);
    console.error(`${verdict.output.trim()}`);
    return 1;
  }
  console.log(`${OK} Manifests validated by ${binary}`);

  // A same-version reinstall is a no-op in CodeBuddy's cache, so drop the old
  // install first. Removing the marketplace also uninstalls every plugin it
  // provided (its enabledPlugins entry included), which is exactly the reset a
  // re-materialization needs — an explicit `plugin uninstall` on top of it fails
  // with "Marketplace ... is not found" and can leave the settings lock behind.
  removeMarketplace(binary, root);
  prunePluginCache(root);

  const added = runCodebuddyWithRetry(binary, ['plugin', 'marketplace', 'add', stage, '--name', plugin.MARKETPLACE_NAME], root);
  if (!added.ok) {
    console.error(`${FAIL} Could not register the local marketplace:`);
    console.error(added.output.trim());
    return 1;
  }
  const installed = runCodebuddyWithRetry(
    binary,
    ['plugin', 'install', `${plugin.PLUGIN_NAME}@${plugin.MARKETPLACE_NAME}`, '--scope', 'user'],
    root,
  );
  if (!installed.ok) {
    console.error(`${FAIL} Could not install the plugin:`);
    console.error(installed.output.trim());
    return 1;
  }
  // `plugin install` normally writes enabledPlugins itself. When a previous
  // command failed, that write can be skipped — assert the observable state and
  // fall back to the documented `plugin enable`, which declares it explicitly.
  if (!isPluginEnabled(root)) {
    const enabled = runCodebuddyWithRetry(binary, ['plugin', 'enable', pluginId()], root);
    if (enabled.ok && isPluginEnabled(root)) {
      console.log(`${OK} Plugin enabled explicitly (install did not persist the enabled state)`);
    } else {
      console.log(`${WARN} Plugin installed but not marked enabled — run: ${binary} plugin enable ${pluginId()}`);
    }
  }
  // Every content path was baked to this cache root; a different materialization
  // path would leave them dangling, so assert it before claiming success.
  if (fs.existsSync(path.join(cacheRoot, 'gsd-core', 'bin', 'gsd-tools.cjs'))) {
    console.log(`${OK} Plugin cache: ${cacheRoot}`);
  } else {
    console.log(`${WARN} Plugin cache not found at ${cacheRoot} — baked content paths may not resolve.`);
    console.log(`    Check \`${binary} plugin list --json\` for the real installPath, then re-run install --plugin.`);
  }
  // The plugin runs the engine from its baked cache; the shared defaults are
  // the other half of a non-Claude install (see writeRuntimeDefaults).
  reportRuntimeDefaults(writeRuntimeDefaults());
  console.log(`${OK} Plugin installed (scope: user, marketplace: ${plugin.MARKETPLACE_NAME})`);
  console.log(`${OK} Done. Run /reload-plugins in CodeBuddy (or start a new session).`);
  return 0;
}

/** uninstall --plugin — drop the marketplace (which uninstalls its plugins) and the stage. */
async function cmdUninstallPlugin({ root }) {
  console.log(`${C.cyan}gsd-codebuddy uninstall --plugin${C.reset} → ${root}`);
  const binary = resolveCodebuddyBinary();
  const needsHost = isMarketplaceRegistered(root) || isPluginInstalled(root);
  if (!binary && needsHost) {
    // Removing the local files while the host still lists the plugin would
    // leave a registration pointing at a deleted tree.
    reportMissingCodebuddy();
    console.error(`    "${plugin.MARKETPLACE_NAME}" is still registered here — remove it through the host first.`);
    return 1;
  }

  const removedMarketplace = binary ? removeMarketplace(binary, root) : false;
  prunePluginCache(root);
  fs.rmSync(pluginStageDir(root), { recursive: true, force: true });
  revertDefaultsIfLastSurface(root);

  if (removedMarketplace) {
    console.log(`${OK} Plugin uninstalled; marketplace and staged files removed.`);
  } else {
    console.log(`${WARN} No "${plugin.MARKETPLACE_NAME}" marketplace registered — staged files removed.`);
  }
  return 0;
}

// ── descriptor / doctor ─────────────────────────────────────────────────────

/** descriptor — print the EoS descriptor as JSON. */
function cmdDescriptor() {
  const ctx = eos.initialize();
  process.stdout.write(JSON.stringify(descriptorOf(ctx), null, 2) + '\n');
  return 0;
}

/**
 * Resolve what the ENGINE will apply at dispatch time from its own registry
 * entry, mirroring the engine's own fail-closed rules.
 */
function appliedDispatch(ctx) {
  const d = ctx.engineDescriptor && ctx.engineDescriptor.hostIntegration
    ? ctx.engineDescriptor.hostIntegration.dispatch
    : null;
  if (!d) return null;
  const modes = (() => {
    try {
      return require(path.join(ctx.coreRoot, 'gsd-core', 'bin', 'lib', 'dispatch-isolation.cjs'))
        .DISPATCH_ISOLATION_MODES;
    } catch {
      return ['harness-worktree', 'orchestrator-worktree', 'none'];
    }
  })();
  return {
    dispatch: d,
    flattened: ctx.SDK.shouldFlattenDispatch(d),
    isolation: modes.includes(d.isolation) ? d.isolation : 'none',
    maxConcurrency: Number.isSafeInteger(d.maxConcurrency) && d.maxConcurrency > 0 ? d.maxConcurrency : 1,
  };
}

/** True when another plugin named `gsd-core` is installed (duplicate /gsd-* entries). */
function detectDuplicateGsdCorePlugin(root) {
  const registry = path.join(root, 'plugins', 'installed_plugins.json');
  try {
    const raw = JSON.parse(fs.readFileSync(registry, 'utf8'));
    const plugins = raw.plugins || raw;
    return Object.keys(plugins).some((key) => key.split('@')[0] === 'gsd-core');
  } catch {
    return false;
  }
}

/** Lines for a traditional install: missing/tracked files, hooks that cannot fire. */
function inspectTraditional(root) {
  const lines = [];
  let failed = false;
  let manifest;
  try {
    manifest = readManifest(root);
  } catch (err) {
    return { lines: [`${FAIL} ${err.message}`], failed: true };
  }
  const missing = [];
  const modified = [];
  for (const entry of manifest.files) {
    if (!fs.existsSync(entry.path)) missing.push(path.relative(root, entry.path));
    else if (sha256(fs.readFileSync(entry.path, 'utf8')) !== entry.sha256) {
      modified.push(path.relative(root, entry.path));
    }
  }
  for (const rel of modified) lines.push(`${WARN} Modified since the last install: ${rel} (a reinstall needs --force)`);
  for (const rel of missing) {
    lines.push(`${FAIL} Missing since the last install: ${rel}`);
    failed = true;
  }
  const intact = manifest.files.length - missing.length;
  lines.push(`${OK} Manifest: ${intact} file${intact === 1 ? '' : 's'} intact${
    modified.length ? `, ${modified.length} modified` : ''}${missing.length ? `, ${missing.length} missing` : ''}`);

  // GSD's entries are the ones under this root's hooks/ directory; every one
  // has to point at a file that is still there, or it fails at fire time.
  let settings;
  try {
    settings = readSettings(root);
  } catch (err) {
    lines.push(`${FAIL} ${err.message}`);
    return { lines, failed: true };
  }
  const hooksPrefix = `${posixPath(root)}/hooks/gsd-`;
  let registered = 0;
  let contextMonitor = false;
  for (const [event, groups] of Object.entries(settings.hooks || {})) {
    for (const group of Array.isArray(groups) ? groups : []) {
      for (const hook of Array.isArray(group && group.hooks) ? group.hooks : []) {
        const command = typeof hook.command === 'string' ? hook.command : '';
        if (!posixPath(command).includes(hooksPrefix)) continue;
        registered++;
        if (/gsd-context-monitor\.js/.test(command)) contextMonitor = true;
        const match = /hooks\/([A-Za-z0-9._-]+\.(?:c?js|mjs|sh))/.exec(command);
        if (!match || !fs.existsSync(path.join(root, 'hooks', match[1]))) {
          lines.push(`${FAIL} Dangling hook: ${event} → ${match ? match[1] : command} is registered but not installed`);
          failed = true;
        }
      }
    }
  }
  if (registered === 0) {
    lines.push(`${FAIL} No GSD hook is registered in ${path.join(root, SETTINGS_NAME)}`);
    failed = true;
  } else {
    lines.push(`${OK} Hooks: ${registered} entr${registered === 1 ? 'y' : 'ies'} registered in ${SETTINGS_NAME}`);
  }

  // The context monitor is only as alive as the statusline that feeds it.
  const statusLineOurs = isGsdStatusLine(settings.statusLine && settings.statusLine.command, root);
  if (manifest.statusLine) {
    if (!statusLineOurs) {
      lines.push(`${FAIL} settings.json statusLine no longer runs GSD's statusline — context warnings cannot fire. Re-run install.`);
      failed = true;
    } else {
      lines.push(`${OK} Statusline: GSD statusline configured`);
    }
  } else if (statusLineOurs) {
    lines.push(`${WARN} A GSD statusline is configured but the manifest does not record writing it.`);
  }
  if (contextMonitor && !statusLineOurs) {
    lines.push(`${FAIL} Context monitor hooks are registered but no GSD statusline writes their metrics. Re-run install.`);
    failed = true;
  }
  if (settings.disableAllHooks === true) {
    lines.push(`${WARN} settings.json sets disableAllHooks: true — none of these hooks will run.`);
  }
  return { lines, failed };
}

/** Lines for an installed plugin: cache present, hooks resolvable, enabled. */
function inspectPlugin(root) {
  const lines = [];
  let failed = false;
  const cacheRoot = plugin.pluginCacheRoot(root, pkg.version);
  if (!fs.existsSync(path.join(cacheRoot, 'gsd-core', 'bin', 'gsd-tools.cjs'))) {
    return {
      lines: [`${FAIL} Plugin cache missing at ${cacheRoot} — every baked engine path dangles. Re-run install --plugin.`],
      failed: true,
    };
  }
  lines.push(`${OK} Plugin cache: ${cacheRoot}`);

  let hooks;
  try {
    hooks = JSON.parse(fs.readFileSync(path.join(cacheRoot, 'hooks', 'hooks.json'), 'utf8')).hooks;
  } catch {
    hooks = null;
  }
  if (!hooks) {
    lines.push(`${FAIL} hooks/hooks.json is missing or not valid JSON`);
    failed = true;
  } else {
    const pluginRootRe = new RegExp(
      `${projection.PLUGIN_PATH_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^"'\\s]+)`,
      'g',
    );
    let count = 0;
    for (const groups of Object.values(hooks)) {
      for (const group of groups) {
        for (const hook of group.hooks || []) {
          count++;
          const command = typeof hook.command === 'string' ? hook.command : '';
          for (const match of command.matchAll(pluginRootRe)) {
            if (!fs.existsSync(path.join(cacheRoot, match[1]))) {
              lines.push(`${FAIL} Dangling hook: ${match[1]} is registered but not in the plugin cache`);
              failed = true;
            }
          }
        }
      }
    }
    lines.push(`${OK} Hooks: ${count} entr${count === 1 ? 'y' : 'ies'} in the plugin's hooks/hooks.json`);
  }

  if (!isPluginEnabled(root)) {
    lines.push(`${FAIL} Plugin is installed but not enabled — run: codebuddy plugin enable ${pluginId()}`);
    failed = true;
  } else {
    lines.push(`${OK} Plugin enabled in ${SETTINGS_NAME}`);
  }
  return { lines, failed };
}

/** One line for the default that keeps Claude model ids out of CodeBuddy subagents. */
function inspectRuntimeDefaults() {
  const value = readJsonObject(gsdDefaultsPath()).resolve_model_ids;
  if (value === 'omit') {
    return { lines: [`${OK} Defaults: resolve_model_ids is "omit" in ${gsdDefaultsPath()}`], failed: false };
  }
  if (value === true) {
    return {
      lines: [`${WARN} Defaults: resolve_model_ids is true in ${gsdDefaultsPath()} — the user's choice; the engine will hand CodeBuddy Claude's opus/sonnet ids`],
      failed: false,
    };
  }
  return {
    lines: [`${FAIL} Defaults: resolve_model_ids is not "omit" in ${gsdDefaultsPath()} — the engine hands CodeBuddy subagents Claude's opus/sonnet. Re-run install.`],
    failed: true,
  };
}

/** doctor — handshake, declared-vs-applied dispatch, projection and install integrity. */
function cmdDoctor({ root }) {
  console.log(`${C.cyan}gsd-codebuddy doctor${C.reset} → ${root}`);
  let coreRoot;
  try {
    coreRoot = eos.resolveCoreRoot();
  } catch (err) {
    console.error(`${FAIL} gsd-core not found: ${err.message}`);
    console.error(`    Install @opengsd/gsd-core first.`);
    return 1;
  }
  console.log(`${OK} gsd-core present: ${coreRoot} (${projection.readPackageVersion({ coreRoot })})`);

  let ctx;
  try {
    ctx = eos.initialize();
  } catch (err) {
    console.error(`${FAIL} Handshake failed: ${err.message}`);
    return 1;
  }
  const proto = ctx.negotiation.protocolVersion;
  if (proto < 1) {
    console.error(`${FAIL} Protocol version ${proto} < 1 — upgrade gsd-core.`);
    return 1;
  }
  console.log(`${OK} Protocol v${proto}, profile "${ctx.profile}"`);

  if (!ctx.engineDescriptor) {
    console.error(`${FAIL} The installed gsd-core has no "codebuddy" runtime descriptor — upgrade it.`);
    return 1;
  }

  // Declared (this EoS) vs applied (engine registry) — the split is deliberate.
  const declared = ctx.negotiation.effective.dispatch || {};
  console.log(
    `${OK} Dispatch (declared): ${declared.namedDispatch ? 'named' : 'unnamed'}, depth ${declared.maxDepth}, ` +
    `nested ${declared.nested ? 'on' : 'off'}, background ${declared.background ? 'on' : 'off'}, ` +
    `isolation ${declared.isolation}, concurrency ${declared.maxConcurrency}`,
  );
  for (const warning of ctx.negotiation.warnings || []) {
    console.log(`${WARN} ${warning}`);
  }
  const applied = appliedDispatch(ctx);
  if (applied) {
    console.log(
      `${OK} Dispatch (applied by the engine registry): nested ${applied.dispatch.nested ? 'on' : 'off'}, ` +
      `maxDepth ${applied.dispatch.maxDepth}, isolation ${applied.isolation}, concurrency ${applied.maxConcurrency}`,
    );
    if (applied.flattened) {
      console.log(`${WARN} The engine flattens nested dispatch for this runtime — workflows run their waves inline.`);
      console.log(`    This is gsd-core's shipped registry entry for codebuddy, not this package's declaration.`);
    }
  }

  // Projection integrity: every hook the install would register must resolve to
  // a file the projection actually writes.
  const artifacts = [
    ...projection.buildCommandArtifacts({ coreRoot, pathPrefix: '/' }),
    ...projection.buildSkillArtifacts({ coreRoot, pathPrefix: '/' }),
    ...projection.buildAgentArtifacts({ coreRoot, pathPrefix: '/' }),
    ...projection.buildHookArtifacts({ coreRoot }),
  ];
  const produced = new Set(artifacts.map((a) => a.relativePath));
  const hooksConfig = projection.buildHooksConfig({ coreRoot, pathPrefix: '/' });
  const dangling = [];
  for (const [event, groups] of Object.entries(hooksConfig)) {
    for (const group of groups) {
      for (const hook of group.hooks || []) {
        const match = /hooks\/([A-Za-z0-9._-]+\.(?:c?js|mjs|sh))/.exec(hook.command || '');
        if (match && !produced.has(`hooks/${match[1]}`)) dangling.push(`${event} → ${match[1]}`);
      }
    }
  }
  if (dangling.length > 0) {
    for (const item of dangling) console.error(`${FAIL} Dangling hook: ${item}`);
    console.error(`    The hook tables reference scripts the projection did not emit.`);
    console.error(`    This is a bug in src/projection.cjs, not an upstream drift.`);
    return 1;
  }

  // Upstream visibility: which hooks were shipped and which were skipped.
  const { scripts, skipped } = projection.discoverHookScripts({ coreRoot });
  for (const item of skipped) console.log(`${WARN} Skipped hook ${item.file}: ${item.reason}`);
  const entryCount = scripts.filter((rel) => !rel.includes('/')).length;
  console.log(`${OK} Hook discovery: ${entryCount} shipped, ${skipped.length} skipped from the engine hook tables`);

  // The engine must be present and self-identifying.
  const engineEntry = path.join(coreRoot, 'gsd-core', 'bin', 'gsd-tools.cjs');
  if (!fs.existsSync(engineEntry)) {
    console.error(`${FAIL} gsd-core engine missing: ${engineEntry}`);
    console.error(`    Every projected skill resolves gsd_run into <configDir>/gsd-core/.`);
    return 1;
  }
  console.log(`${OK} Engine: gsd-tools.cjs present, runtime marker "${projection.RUNTIME_MARKER_VALUE}"`);

  const count = (prefix, flatOnly = false) => artifacts.filter((a) => (flatOnly
    ? new RegExp(`^${prefix}[^/]+$`).test(a.relativePath)
    : a.relativePath.startsWith(prefix))).length;
  console.log(
    `${OK} Projection: ${count('agents/')} agents, ${count('skills/')} skills, ${count('commands/')} commands, ` +
    `${count('hooks/', true)} hooks (+${count('hooks/lib/')} lib helpers)`,
  );

  // Host-side duplicate check: the official gsd-core plugin registers the same
  // /gsd-* surface under its own namespace.
  if (detectDuplicateGsdCorePlugin(root)) {
    console.log(`${WARN} Another plugin named "gsd-core" is installed in ${root}.`);
    console.log(`    Uninstall it before relying on gsd-codebuddy to avoid duplicate /gsd-* entries.`);
  }

  // The installed state, per surface. Not installed is not a failure: the
  // package itself is healthy, and doctor runs in CI without an install.
  let failed = false;
  const surfaces = installedSurfaces(root);
  if (surfaces.length === 0) {
    console.log(`${OK} Not installed in ${root} — package checks only. Run: gsd-codebuddy install [--plugin]`);
  }
  if (surfaces.includes('traditional')) {
    console.log(`${OK} Traditional install: ${root}`);
    const state = inspectTraditional(root);
    for (const line of state.lines) console.log(line);
    failed = failed || state.failed;
  }
  if (surfaces.includes('plugin')) {
    console.log(`${OK} Plugin install: ${root}`);
    const state = inspectPlugin(root);
    for (const line of state.lines) console.log(line);
    failed = failed || state.failed;
  }
  if (surfaces.length > 1) {
    console.log(`${WARN} Both integration modes are installed: every /gsd-* command is registered twice. Uninstall one.`);
  }
  if (surfaces.length > 0) {
    const state = inspectRuntimeDefaults();
    for (const line of state.lines) console.log(line);
    failed = failed || state.failed;
  }

  if (failed) {
    console.log(`${FAIL} Unhealthy.`);
    return 1;
  }
  console.log(`${OK} Healthy.`);
  return 0;
}

// ── Usage + dispatch ────────────────────────────────────────────────────────

function printUsage() {
  console.log(`gsd-codebuddy — GSD integration for CodeBuddy CLI (Tencent).

Usage:
  gsd-codebuddy install [--plugin] [--root <dir>] [--force] [--no-statusline]
  gsd-codebuddy uninstall [--plugin] [--root <dir>]
  gsd-codebuddy descriptor
  gsd-codebuddy doctor [--root <dir>]

Options:
  --plugin         Install as a CodeBuddy plugin through a local marketplace.
  --root <dir>     CodeBuddy config dir. Skips the interactive prompt.
  --force          Overwrite files modified since the last install (traditional only).
  --no-statusline  Leave settings.json.statusLine alone and skip GSD context warnings.

Environment:
  CODEBUDDY_CONFIG_DIR   Overrides the config dir (default: ~/.codebuddy).
  GSD_HOME               Overrides where ~/.gsd/defaults.json lives.`);
}

/** Entry point: parse argv, dispatch, exit with the command's code. */
async function main() {
  const { command, root, force, plugin: pluginFlag, statusline, error } = parseArgs(process.argv.slice(2));
  if (error) {
    console.error(`${FAIL} ${error}`);
    return 2;
  }
  switch (command) {
    case 'install': {
      const mode = await resolveMode(pluginFlag);
      const resolvedRoot = await resolveRootInteractive(root);
      if (mode === 'plugin') return cmdInstallPlugin({ root: resolvedRoot });
      return cmdInstall({ root: resolvedRoot, force, statusline });
    }
    case 'uninstall': {
      const mode = await resolveMode(pluginFlag);
      const resolvedRoot = await resolveRootInteractive(root);
      if (mode === 'plugin') return cmdUninstallPlugin({ root: resolvedRoot });
      return cmdUninstall({ root: resolvedRoot });
    }
    case 'descriptor': return cmdDescriptor();
    case 'doctor': return cmdDoctor({ root: resolveRoot(root) });
    default:
      printUsage();
      return command === null ? 0 : 2;
  }
}

if (require.main === module) {
  main()
    .then((code) => process.exit(typeof code === 'number' ? code : 0))
    .catch((err) => {
      console.error(`${FAIL} ${err && err.stack ? err.stack : err}`);
      process.exit(1);
    });
}

module.exports = {
  parseArgs,
  expandTilde,
  resolveRoot,
  promptRoot,
  resolveRootInteractive,
  resolveMode,
  resolveCodebuddyBinary,
  quoteForCmd,
  sha256,
  atomicWrite,
  writeArtifact,
  readManifest,
  writeManifest,
  pruneEmptyDirs,
  readSettings,
  gsdDefaultsPath,
  readJsonObject,
  writeRuntimeDefaults,
  revertRuntimeDefaults,
  stripGsdHookEntries,
  mergeHooksIntoSettings,
  wireHooks,
  isGsdStatusLine,
  planStatusLine,
  appliedDispatch,
  detectDuplicateGsdCorePlugin,
  isPluginInstalled,
  installedSurfaces,
  pluginStageDir,
  main,
};
