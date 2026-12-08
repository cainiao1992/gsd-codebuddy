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

// ── Argument parsing ────────────────────────────────────────────────────────

/**
 * Parse argv into { command, root, force, plugin, error }. Unknown flags are
 * ignored. A `--root` that is missing a value or would swallow the next flag is
 * refused rather than silently resolving to a directory named `--force`.
 */
function parseArgs(argv) {
  let command = null;
  let root = null;
  let force = false;
  let isPlugin = false;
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
    } else if (!a.startsWith('-') && command === null) {
      command = a;
    }
  }
  return { command, root, force, plugin: isPlugin, error: error || null };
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

/** Locate the CodeBuddy CLI binary; exits with a clear message when absent. */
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
  console.error(`${FAIL} No CodeBuddy CLI found on PATH (tried: ${CODEBUDDY_BINARIES.join(', ')}).`);
  console.error(`    Install it first, or use the traditional mode (omit --plugin).`);
  process.exit(1);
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
    return { files: parsed.files.filter((f) => f && typeof f.path === 'string') };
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
 * Rewrite settings.json hooks for an install: strip GSD-owned entries under
 * this root, then merge the freshly projected ones. Returns the event count.
 */
function wireHooks(root, coreRoot, pathPrefix) {
  const gsdHooks = projection.buildHooksConfig({ coreRoot, pathPrefix });
  if (Object.keys(gsdHooks).length === 0) return 0;
  const settings = readSettings(root);
  const { settings: stripped, removed } = stripGsdHookEntries(settings, root);
  const merged = mergeHooksIntoSettings(stripped, gsdHooks);
  atomicWrite(path.join(root, SETTINGS_NAME), JSON.stringify(merged, null, 2) + '\n');
  if (removed > 0) {
    console.log(`${OK} Removed ${removed} stale GSD hook entr${removed === 1 ? 'y' : 'ies'} from ${SETTINGS_NAME}`);
  }
  return Object.keys(gsdHooks).length;
}

// ── Commands ────────────────────────────────────────────────────────────────

/**
 * install — handshake, project, hash-check, atomic-write, manifest, hooks.
 * Refuses to write anything when a tracked file was modified without --force.
 */
async function cmdInstall({ root, force }) {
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

  writeManifest(root, entries, { mode: 'traditional', version: projection.readPackageVersion({ coreRoot }) });
  console.log(`${OK} Manifest written (${entries.length} files${removedStale ? `, ${removedStale} stale removed` : ''})`);

  const eventCount = wireHooks(root, coreRoot, root);
  if (eventCount > 0) {
    console.log(`${OK} Wired ${eventCount} hook event${eventCount === 1 ? '' : 's'} into ${SETTINGS_NAME}`);
  } else {
    console.log(`${WARN} No hooks registered (engine hook tables are empty?)`);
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
      return 0;
    }
    const { settings: cleaned, removed: hookCount } = stripGsdHookEntries(settings, root);
    if (hookCount > 0) {
      atomicWrite(settingsPath, JSON.stringify(cleaned, null, 2) + '\n');
      console.log(`${OK} Removed ${hookCount} GSD hook entr${hookCount === 1 ? 'y' : 'ies'} from ${SETTINGS_NAME}`);
    }
  }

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

  const ctx = eos.initialize();
  const desc = descriptorOf(ctx);
  console.log(`${OK} Handshake: protocol v${desc.protocolVersion}, profile "${desc.profile}" (core: ${ctx.coreRoot})`);

  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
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
  console.log(`${OK} Plugin installed (scope: user, marketplace: ${plugin.MARKETPLACE_NAME})`);
  console.log(`${OK} Done. Run /reload-plugins in CodeBuddy (or start a new session).`);
  return 0;
}

/** uninstall --plugin — drop the marketplace (which uninstalls its plugins) and the stage. */
async function cmdUninstallPlugin({ root }) {
  console.log(`${C.cyan}gsd-codebuddy uninstall --plugin${C.reset} → ${root}`);
  const binary = resolveCodebuddyBinary();

  const removedMarketplace = removeMarketplace(binary, root);
  prunePluginCache(root);
  fs.rmSync(pluginStageDir(root), { recursive: true, force: true });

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

/** doctor — handshake, declared-vs-applied dispatch, projection integrity, hooks. */
function cmdDoctor() {
  console.log(`${C.cyan}gsd-codebuddy doctor${C.reset}`);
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
  const defaultRoot = process.env.CODEBUDDY_CONFIG_DIR
    ? path.resolve(process.env.CODEBUDDY_CONFIG_DIR)
    : path.join(os.homedir(), '.codebuddy');
  if (detectDuplicateGsdCorePlugin(defaultRoot)) {
    console.log(`${WARN} Another plugin named "gsd-core" is installed in ${defaultRoot}.`);
    console.log(`    Uninstall it before relying on gsd-codebuddy to avoid duplicate /gsd-* entries.`);
  }

  console.log(`${OK} Healthy.`);
  return 0;
}

// ── Usage + dispatch ────────────────────────────────────────────────────────

function printUsage() {
  console.log(`gsd-codebuddy — GSD integration for CodeBuddy CLI (Tencent).

Usage:
  gsd-codebuddy install [--plugin] [--root <dir>] [--force]
  gsd-codebuddy uninstall [--plugin] [--root <dir>]
  gsd-codebuddy descriptor
  gsd-codebuddy doctor

Options:
  --plugin         Install as a CodeBuddy plugin through a local marketplace.
  --root <dir>     CodeBuddy config dir. Skips the interactive prompt.
  --force          Overwrite files modified since the last install (traditional only).

Environment:
  CODEBUDDY_CONFIG_DIR   Overrides the config dir (default: ~/.codebuddy).`);
}

/** Entry point: parse argv, dispatch, exit with the command's code. */
async function main() {
  const { command, root, force, plugin: pluginFlag, error } = parseArgs(process.argv.slice(2));
  if (error) {
    console.error(`${FAIL} ${error}`);
    return 2;
  }
  switch (command) {
    case 'install': {
      const mode = await resolveMode(pluginFlag);
      const resolvedRoot = await resolveRootInteractive(root);
      if (mode === 'plugin') return cmdInstallPlugin({ root: resolvedRoot });
      return cmdInstall({ root: resolvedRoot, force });
    }
    case 'uninstall': {
      const mode = await resolveMode(pluginFlag);
      const resolvedRoot = await resolveRootInteractive(root);
      if (mode === 'plugin') return cmdUninstallPlugin({ root: resolvedRoot });
      return cmdUninstall({ root: resolvedRoot });
    }
    case 'descriptor': return cmdDescriptor();
    case 'doctor': return cmdDoctor();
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
  stripGsdHookEntries,
  mergeHooksIntoSettings,
  wireHooks,
  appliedDispatch,
  detectDuplicateGsdCorePlugin,
  pluginStageDir,
  main,
};
