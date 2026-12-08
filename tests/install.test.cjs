'use strict';

/**
 * End-to-end install/uninstall round-trips against throwaway config dirs.
 * Run with `npm test` (node --test).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const BIN = path.join(__dirname, '..', 'bin', 'gsd-codebuddy.cjs');
const EXPECTED_VERSION = require('../node_modules/@opengsd/gsd-core/package.json').version;

const run = (args, opts = {}) => execFileSync(process.execPath, [BIN, ...args], { stdio: 'pipe', ...opts });

test('install writes the projection and uninstall removes it', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-codebuddy-install-'));
  try {
    run(['install', '--root', root]);

    assert.ok(fs.existsSync(path.join(root, 'commands/gsd-help.md')));
    assert.ok(fs.existsSync(path.join(root, 'agents/gsd-executor.md')));
    assert.ok(fs.existsSync(path.join(root, 'agents/gsd-advisor-researcher.compact.md')));
    assert.ok(fs.existsSync(path.join(root, 'skills/gsd-plan-phase/SKILL.md')));
    assert.ok(fs.existsSync(path.join(root, 'gsd-core/bin/gsd-tools.cjs')));
    assert.ok(fs.existsSync(path.join(root, 'scripts/fix-slash-commands.cjs')));
    assert.equal(fs.readFileSync(path.join(root, 'gsd-core/.gsd-runtime'), 'utf8').trim(), 'codebuddy');
    assert.equal(fs.readFileSync(path.join(root, 'gsd-core/VERSION'), 'utf8'), EXPECTED_VERSION);

    // The projected command carries the host-substituted placeholder ...
    assert.match(fs.readFileSync(path.join(root, 'commands/gsd-plan-phase.md'), 'utf8'), /<arguments>\$ARGUMENTS<\/arguments>/);

    // ... and the installed engine runs and self-identifies.
    const identity = execFileSync(process.execPath, [path.join(root, 'gsd-core/bin/gsd-tools.cjs'), 'runtime-identity', '--raw'], { encoding: 'utf8' });
    assert.match(identity, /"packageName":"@opengsd\/gsd-core"/);
    const flatten = execFileSync(process.execPath, [path.join(root, 'gsd-core/bin/gsd-tools.cjs'), 'query', 'dispatch-should-flatten', '--raw'], { encoding: 'utf8' });
    assert.equal(flatten, 'true');

    // settings.json carries the descriptor-gated hook set.
    const settings = JSON.parse(fs.readFileSync(path.join(root, 'settings.json'), 'utf8'));
    const commands = Object.values(settings.hooks).flatMap((groups) => groups.flatMap((g) => g.hooks.map((h) => h.command)));
    assert.ok(commands.some((c) => c.includes('gsd-prompt-guard.js')));
    assert.ok(commands.some((c) => c.includes('gsd-agent-isolation-guard.js')));
    assert.ok(!commands.some((c) => c.includes('gsd-context-monitor.js')));
    assert.ok(!commands.some((c) => c.includes('gsd-check-update')));

    const manifest = JSON.parse(fs.readFileSync(path.join(root, '.gsd-codebuddy-manifest.json'), 'utf8'));
    assert.ok(manifest.files.length > 900);

    run(['uninstall', '--root', root]);
    assert.equal(fs.existsSync(path.join(root, '.gsd-codebuddy-manifest.json')), false);
    assert.equal(fs.existsSync(path.join(root, 'commands')), false);
    assert.equal(fs.existsSync(path.join(root, 'skills')), false);
    assert.equal(fs.existsSync(path.join(root, 'gsd-core')), false);
    const after = JSON.parse(fs.readFileSync(path.join(root, 'settings.json'), 'utf8'));
    assert.equal(after.hooks, undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('install is idempotent and doctor passes against the package', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-codebuddy-idem-'));
  try {
    run(['install', '--root', root]);
    const first = fs.readFileSync(path.join(root, 'commands/gsd-help.md'), 'utf8');
    run(['install', '--root', root]);
    assert.equal(fs.readFileSync(path.join(root, 'commands/gsd-help.md'), 'utf8'), first);

    const output = run(['doctor'], { encoding: 'utf8' });
    assert.match(output, /Healthy\./);
    assert.match(output, /profile "declarative-cli"/);
    assert.match(output, /Dispatch \(declared\)/);
    assert.match(output, /Dispatch \(applied by the engine registry\)/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('install refuses user-modified files without writing anything, --force recovers', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-codebuddy-guard-'));
  const probe = path.join(root, 'commands/gsd-help.md');
  const untouched = path.join(root, 'agents/gsd-executor.md');
  try {
    run(['install', '--root', root]);
    const probeBefore = fs.readFileSync(probe, 'utf8');
    const untouchedBefore = fs.readFileSync(untouched, 'utf8');

    fs.writeFileSync(probe, probeBefore.replace('description:', 'description: # user edit\n# old:'));

    let failed = false;
    try {
      run(['install', '--root', root]);
    } catch (err) {
      failed = true;
      assert.match(String(err.stderr), /Modified since the last install/);
      assert.match(String(err.stderr), /Nothing was written/);
    }
    assert.ok(failed, 'install must exit non-zero when a tracked file was modified');
    assert.equal(fs.readFileSync(probe, 'utf8').includes('# user edit'), true);
    assert.equal(fs.readFileSync(untouched, 'utf8'), untouchedBefore);

    run(['install', '--root', root, '--force']);
    assert.equal(fs.readFileSync(probe, 'utf8'), probeBefore);
    run(['install', '--root', root]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('user hooks and unrelated settings survive install and uninstall', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-codebuddy-settings-'));
  const settingsPath = path.join(root, 'settings.json');
  try {
    fs.writeFileSync(settingsPath, JSON.stringify({
      model: 'hy4flash',
      hooks: { PreToolUse: [{ matcher: 'Write', hooks: [{ type: 'command', command: 'echo user-hook', timeout: 3 }] }] },
    }, null, 2));

    run(['install', '--root', root]);
    let settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assert.equal(settings.model, 'hy4flash');
    let commands = Object.values(settings.hooks).flatMap((groups) => groups.flatMap((g) => g.hooks.map((h) => h.command)));
    assert.ok(commands.includes('echo user-hook'));
    assert.ok(commands.some((c) => c.includes('gsd-prompt-guard.js')));

    run(['uninstall', '--root', root]);
    settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assert.equal(settings.model, 'hy4flash');
    commands = Object.values(settings.hooks).flatMap((groups) => groups.flatMap((g) => g.hooks.map((h) => h.command)));
    assert.deepEqual(commands, ['echo user-hook']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('launcher and shell hooks keep the executable bit after install', { skip: process.platform === 'win32' }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-codebuddy-mode-'));
  try {
    run(['install', '--root', root]);
    const launcher = fs.statSync(path.join(root, 'gsd-core/bin/gsd_run'));
    assert.equal(launcher.mode & 0o111, 0o111, 'gsd_run must be executable');
    const shellHook = fs.statSync(path.join(root, 'hooks/gsd-session-state.sh'));
    assert.equal(shellHook.mode & 0o111, 0o111, 'shell hooks must be executable');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('plugin mode installs, enables and uninstalls through the CodeBuddy CLI', (t) => {
  let hasBinary = false;
  try {
    execFileSync(process.platform === 'win32' ? 'where' : 'which', ['codebuddy'], { stdio: 'ignore' });
    hasBinary = true;
  } catch {
    // no CodeBuddy CLI on this machine
  }
  if (!hasBinary) {
    t.skip('codebuddy CLI not on PATH');
    return;
  }

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-codebuddy-plugin-'));
  const listPlugins = () => JSON.parse(execFileSync('codebuddy', ['plugin', 'list', '--json'], {
    encoding: 'utf8',
    env: { ...process.env, CODEBUDDY_CONFIG_DIR: root },
  }));
  try {
    run(['install', '--plugin', '--root', root]);

    const installed = listPlugins();
    assert.equal(installed.length, 1);
    assert.equal(installed[0].id, 'gsd-codebuddy@gsd-codebuddy-local');
    assert.equal(installed[0].enabled, true);
    assert.ok(installed[0].installPath.startsWith(path.join(root, 'plugins', 'cache', 'gsd-codebuddy-local')));

    // CodeBuddy materializes the plugin into its versioned cache.
    const cached = path.join(installed[0].installPath, 'gsd-core', 'bin', 'gsd-tools.cjs');
    assert.ok(fs.existsSync(cached));
    const identity = execFileSync(process.execPath, [cached, 'runtime-identity', '--raw'], { encoding: 'utf8' });
    assert.match(identity, /@opengsd\/gsd-core/);

    // The PATH launcher must survive the marketplace copy with its exec bit and
    // prove identity — that is how the engine shim finds the bundled engine.
    const launcher = path.join(installed[0].installPath, 'bin', 'gsd_run');
    assert.ok(fs.existsSync(launcher), 'cached plugin ships bin/gsd_run');
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(launcher).mode & 0o111, 0o111, 'launcher must be executable');
      const viaPath = execFileSync(launcher, ['runtime-identity', '--raw'], {
        encoding: 'utf8',
        env: { ...process.env, PATH: `${path.dirname(launcher)}${path.delimiter}${process.env.PATH}` },
      });
      assert.match(viaPath, /"packageName":"@opengsd\/gsd-core"/);
    }

    run(['uninstall', '--plugin', '--root', root]);
    assert.deepEqual(listPlugins(), []);
    assert.equal(fs.existsSync(path.join(root, 'gsd-codebuddy-plugin')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
