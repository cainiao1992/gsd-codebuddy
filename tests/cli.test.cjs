'use strict';

/**
 * Unit tests for bin/gsd-codebuddy.cjs argument handling, settings.json hook
 * surgery and the diagnostic helpers.
 * Run with `npm test` (node --test).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const cli = require('../bin/gsd-codebuddy.cjs');
const eos = require('../src/eos.cjs');

test('parseArgs reads command, --root, --force and --plugin', () => {
  assert.deepEqual(cli.parseArgs(['install', '--root', '/tmp/x', '--force']), {
    command: 'install', root: '/tmp/x', force: true, plugin: false, error: null,
  });
  assert.deepEqual(cli.parseArgs(['install', '--root=/tmp/y', '--plugin']), {
    command: 'install', root: '/tmp/y', force: false, plugin: true, error: null,
  });
  assert.deepEqual(cli.parseArgs(['doctor']), {
    command: 'doctor', root: null, force: false, plugin: false, error: null,
  });
});

test('parseArgs rejects --root swallowing a following flag or missing value', () => {
  const swallowed = cli.parseArgs(['install', '--root', '--force']);
  assert.match(swallowed.error, /--root expects a directory/);
  assert.equal(swallowed.root, null);

  const missing = cli.parseArgs(['install', '--root']);
  assert.match(missing.error, /--root expects a directory/);

  assert.equal(cli.parseArgs(['install', '--root=/tmp/z']).error, null);
});

test('resolveRoot honours --root first, then CODEBUDDY_CONFIG_DIR, then ~/.codebuddy', () => {
  assert.equal(cli.resolveRoot('/flag/dir', { CODEBUDDY_CONFIG_DIR: '/env/dir' }), path.resolve('/flag/dir'));
  assert.equal(cli.resolveRoot(null, { CODEBUDDY_CONFIG_DIR: '/env/dir' }), path.resolve('/env/dir'));
  assert.equal(cli.resolveRoot(null, {}), path.join(os.homedir(), '.codebuddy'));
  assert.equal(cli.resolveRoot(null, { CODEBUDDY_CONFIG_DIR: '~/from-env' }), path.join(os.homedir(), 'from-env'));
  assert.equal(cli.resolveRoot('~/from-flag', {}), path.join(os.homedir(), 'from-flag'));
  // A bare `~foo` is a user name, not a home reference — must not be expanded.
  assert.equal(cli.resolveRoot(null, { CODEBUDDY_CONFIG_DIR: '/tmp/~keep' }), path.resolve('/tmp/~keep'));
});

test('sha256 is stable and content-sensitive', () => {
  assert.equal(cli.sha256('a'), cli.sha256('a'));
  assert.notEqual(cli.sha256('a'), cli.sha256('b'));
});

test('pruneEmptyDirs removes nested empties but keeps non-empty dirs', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-codebuddy-prune-'));
  const empty = path.join(root, 'a', 'b');
  const kept = path.join(root, 'keep');
  fs.mkdirSync(empty, { recursive: true });
  fs.mkdirSync(kept, { recursive: true });
  fs.writeFileSync(path.join(kept, 'x'), 'x');
  try {
    const pruned = cli.pruneEmptyDirs(root, [path.join(empty, 'f'), path.join(kept, 'f')]);
    assert.equal(pruned, 2);
    assert.equal(fs.existsSync(path.join(root, 'a')), false);
    assert.equal(fs.existsSync(kept), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('stripGsdHookEntries removes only GSD-owned hooks under the root', () => {
  const root = '/tmp/cb-cli-strip';
  const settings = {
    model: 'hy4flash',
    hooks: {
      PreToolUse: [
        {
          matcher: 'Write',
          hooks: [
            { type: 'command', command: `node "${root}/hooks/gsd-prompt-guard.js"`, timeout: 120 },
            { type: 'command', command: 'echo user-owned', timeout: 3 },
          ],
        },
        {
          matcher: 'Bash',
          hooks: [{ type: 'command', command: 'echo other-user-hook' }],
        },
      ],
      // Windows spelling of the same install must be recognised too.
      SessionStart: [{ hooks: [{ type: 'command', command: 'node "C:\\Users\\u\\.codebuddy\\hooks\\gsd-path-export.js"' }] }],
    },
  };
  const { settings: cleaned, removed } = cli.stripGsdHookEntries(settings, root);
  assert.equal(removed, 1);
  const commands = Object.values(cleaned.hooks).flatMap((groups) => groups.flatMap((g) => g.hooks.map((h) => h.command)));
  // Matching is scoped to THIS root: a same-shaped hook under another config dir
  // (here a foreign Windows path) is somebody else's and stays.
  assert.equal(commands.length, 3);
  assert.ok(commands.includes('echo other-user-hook'));
  assert.ok(commands.includes('echo user-owned'));
  assert.equal(cleaned.model, 'hy4flash');
});

test('stripGsdHookEntries is a no-op for a settings file without hooks', () => {
  const { settings, removed } = cli.stripGsdHookEntries({ model: 'x' }, '/tmp/cb-cli-none');
  assert.deepEqual(settings, { model: 'x' });
  assert.equal(removed, 0);
});

test('mergeHooksIntoSettings preserves user hooks and does not duplicate commands', () => {
  const existing = {
    hooks: { PreToolUse: [{ matcher: 'Write', hooks: [{ type: 'command', command: 'echo user' }] }] },
  };
  const gsdHooks = {
    PreToolUse: [{ matcher: 'Write', hooks: [{ type: 'command', command: 'node gsd-a.js', timeout: 5 }] }],
    SessionStart: [{ hooks: [{ type: 'command', command: 'node gsd-b.js' }] }],
  };
  const merged = cli.mergeHooksIntoSettings(JSON.parse(JSON.stringify(existing)), gsdHooks);
  const preCommands = merged.hooks.PreToolUse.flatMap((g) => g.hooks.map((h) => h.command));
  assert.deepEqual(preCommands, ['echo user', 'node gsd-a.js']);
  assert.equal(merged.hooks.SessionStart.length, 1);

  // Idempotent: merging the same config again adds nothing.
  cli.mergeHooksIntoSettings(merged, gsdHooks);
  assert.equal(merged.hooks.PreToolUse.flatMap((g) => g.hooks).length, 2);
});

test('appliedDispatch reports the engine registry verdict', () => {
  const ctx = eos.initialize();
  const applied = cli.appliedDispatch(ctx);
  assert.equal(applied.flattened, true);
  assert.equal(applied.isolation, 'none', "'undocumented' is outside the isolation vocabulary");
  assert.equal(applied.maxConcurrency, 1);
  assert.equal(applied.dispatch.nested, false, 'the shipped registry still records maxDepth 1');
});

test('detectDuplicateGsdCorePlugin reads the plugin registry', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-codebuddy-dup-'));
  try {
    assert.equal(cli.detectDuplicateGsdCorePlugin(root), false);
    fs.mkdirSync(path.join(root, 'plugins'), { recursive: true });
    fs.writeFileSync(path.join(root, 'plugins', 'installed_plugins.json'), JSON.stringify({
      version: 2,
      plugins: { 'gsd-core@some-marketplace': [{ scope: 'user' }] },
    }));
    assert.equal(cli.detectDuplicateGsdCorePlugin(root), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('quoteForCmd wraps only tokens cmd.exe cannot take bare', () => {
  // A bare subcommand word stays untouched.
  assert.equal(cli.quoteForCmd('plugin'), 'plugin');
  // Spaces (an install root under `C:\Users\John Doe\`) must not split the line.
  assert.equal(
    cli.quoteForCmd('C:\\Program Files\\nodejs\\codebuddy.cmd'),
    '"C:\\Program Files\\nodejs\\codebuddy.cmd"',
  );
  // An embedded quote doubles up inside the wrapper, per cmd's rule.
  assert.equal(
    cli.quoteForCmd('C:\\Users\\John "Doe"\\stage'),
    '"C:\\Users\\John ""Doe""\\stage"',
  );
  // cmd metachacters (here &) are quoted so they cannot reparse the line.
  assert.equal(cli.quoteForCmd('a&b'), '"a&b"');
  // The empty token still needs a placeholder to keep its argv slot.
  assert.equal(cli.quoteForCmd(''), '""');
});
