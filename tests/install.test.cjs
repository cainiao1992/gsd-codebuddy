'use strict';

/**
 * End-to-end install/uninstall round-trips against throwaway config dirs.
 * Run with `npm test` (node --test).
 *
 * Every run gets a throwaway HOME: the install now also sets GSD's
 * machine-wide `~/.gsd/defaults.json`, and a test that used the real home
 * would edit the real one.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const BIN = path.join(__dirname, '..', 'bin', 'gsd-codebuddy.cjs');
const STUB = path.join(__dirname, 'fixtures', 'stub-codebuddy.cjs');
const EXPECTED_VERSION = require('../node_modules/@opengsd/gsd-core/package.json').version;
const PLUGIN_ID = 'gsd-codebuddy@gsd-codebuddy-local';

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

/** A throwaway HOME plus a clean CLI environment: nothing reaches the real one. */
const fakeHome = () => {
  const home = tmp('gsd-codebuddy-home-');
  const env = { ...process.env, [process.platform === 'win32' ? 'USERPROFILE' : 'HOME']: home };
  delete env.CODEBUDDY_CONFIG_DIR;
  delete env.GSD_HOME;
  return { home, env };
};

const run = (args, { env = process.env, ...opts } = {}) => execFileSync(
  process.execPath,
  [BIN, ...args],
  { stdio: 'pipe', env, ...opts },
);

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const hookCommands = (settings) => Object.values(settings.hooks || {})
  .flatMap((groups) => groups.flatMap((g) => g.hooks.map((h) => h.command)));

/** A `codebuddy` on PATH that is this package's stub, for deterministic plugin tests. */
const stubOnPath = (env) => {
  const binDir = tmp('gsd-codebuddy-bin-');
  const launcher = path.join(binDir, 'codebuddy');
  fs.writeFileSync(launcher, `#!/bin/sh\nexec "${process.execPath}" "${STUB}" "$@"\n`);
  fs.chmodSync(launcher, 0o755);
  return { ...env, PATH: `${binDir}${path.delimiter}${process.env.PATH}` };
};

test('install writes the projection and uninstall removes it', () => {
  const { home, env } = fakeHome();
  const root = tmp('gsd-codebuddy-install-');
  try {
    run(['install', '--root', root], { env });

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

    // ... and the installed engine runs and self-identifies, with no Claude
    // model alias leaking into subagent resolution.
    const tools = path.join(root, 'gsd-core/bin/gsd-tools.cjs');
    const engine = (args) => execFileSync(process.execPath, [tools, ...args, '--raw'], { encoding: 'utf8', env });
    assert.match(engine(['runtime-identity']), /"packageName":"@opengsd\/gsd-core"/);
    assert.equal(engine(['query', 'dispatch-should-flatten']), 'true');
    assert.equal(engine(['resolve-model', 'gsd-executor']), '');

    // The machine-wide defaults the official installer sets are set here too.
    const defaults = readJson(path.join(home, '.gsd', 'defaults.json'));
    assert.equal(defaults.resolve_model_ids, 'omit');
    assert.equal(defaults.runtime, 'codebuddy');

    // settings.json carries the descriptor-gated hook set.
    const settings = readJson(path.join(root, 'settings.json'));
    const commands = hookCommands(settings);
    assert.ok(commands.some((c) => c.includes('gsd-prompt-guard.js')));
    assert.ok(commands.some((c) => c.includes('gsd-agent-isolation-guard.js')));
    assert.ok(!commands.some((c) => c.includes('gsd-check-update')));
    // CodeBuddy passes context_window to a statusLine; GSD's statusline writes
    // the bridge the monitor reads, so both are installed together.
    assert.ok(String(settings.statusLine.command).includes(path.join(root, 'hooks/gsd-statusline.js')));
    assert.ok(commands.some((c) => c.includes('gsd-context-monitor.js')));

    const manifest = readJson(path.join(root, '.gsd-codebuddy-manifest.json'));
    assert.ok(manifest.files.length > 900);
    assert.equal(manifest.settings.created, true);
    assert.ok(manifest.statusLine.command.includes('gsd-statusline.js'));

    run(['uninstall', '--root', root], { env });
    assert.equal(fs.existsSync(path.join(root, '.gsd-codebuddy-manifest.json')), false);
    assert.equal(fs.existsSync(path.join(root, 'commands')), false);
    assert.equal(fs.existsSync(path.join(root, 'skills')), false);
    assert.equal(fs.existsSync(path.join(root, 'gsd-core')), false);
    // A settings.json this install created is removed with it (statusLine included).
    assert.equal(fs.existsSync(path.join(root, 'settings.json')), false);
    // And the defaults go back when no other surface needs them.
    assert.equal(fs.existsSync(path.join(home, '.gsd', 'defaults.json')), false);
    assert.equal(fs.existsSync(path.join(home, '.gsd', 'defaults-provenance.json')), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('install is idempotent and doctor passes against the install', () => {
  const { home, env } = fakeHome();
  const root = tmp('gsd-codebuddy-idem-');
  try {
    run(['install', '--root', root], { env });
    const first = fs.readFileSync(path.join(root, 'commands/gsd-help.md'), 'utf8');
    run(['install', '--root', root], { env });
    assert.equal(fs.readFileSync(path.join(root, 'commands/gsd-help.md'), 'utf8'), first);

    const output = run(['doctor', '--root', root], { env, encoding: 'utf8' });
    assert.match(output, /Healthy\./);
    assert.match(output, /profile "declarative-cli"/);
    assert.match(output, /Dispatch \(declared\)/);
    assert.match(output, /Dispatch \(applied by the engine registry\)/);
    assert.match(output, /Traditional install:/);
    assert.match(output, /Hooks: \d+ entr(?:y|ies) registered/);
    assert.match(output, /Statusline: GSD statusline configured/);
    assert.match(output, /Defaults: resolve_model_ids is "omit"/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('doctor reports an install as not installed when the root is empty', () => {
  const { home, env } = fakeHome();
  const root = tmp('gsd-codebuddy-doctor-empty-');
  try {
    const output = run(['doctor', '--root', root], { env, encoding: 'utf8' });
    assert.match(output, /Not installed in .*package checks only/);
    assert.match(output, /Healthy\./);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('doctor fails on a missing tracked file and on a settings file without GSD hooks', () => {
  const { home, env } = fakeHome();
  const root = tmp('gsd-codebuddy-doctor-broken-');
  try {
    run(['install', '--root', root], { env });

    fs.rmSync(path.join(root, 'hooks/gsd-session-state.sh'));
    let failed = false;
    try {
      run(['doctor', '--root', root], { env });
    } catch (err) {
      failed = true;
      assert.match(String(err.stdout), /Missing since the last install: hooks\/gsd-session-state\.sh/);
      assert.match(String(err.stdout), /Unhealthy\./);
    }
    assert.ok(failed, 'doctor must exit non-zero when a tracked file is missing');

    run(['install', '--root', root, '--force'], { env });
    fs.writeFileSync(path.join(root, 'settings.json'), '{}\n');
    failed = false;
    try {
      run(['doctor', '--root', root], { env });
    } catch (err) {
      failed = true;
      assert.match(String(err.stdout), /No GSD hook is registered/);
    }
    assert.ok(failed, 'doctor must exit non-zero when no hook is registered');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('doctor fails when the machine-wide defaults were removed', () => {
  const { home, env } = fakeHome();
  const root = tmp('gsd-codebuddy-doctor-defaults-');
  try {
    run(['install', '--root', root], { env });
    fs.rmSync(path.join(home, '.gsd'), { recursive: true, force: true });
    let failed = false;
    try {
      run(['doctor', '--root', root], { env });
    } catch (err) {
      failed = true;
      assert.match(String(err.stdout), /resolve_model_ids is not "omit"/);
    }
    assert.ok(failed, 'doctor must exit non-zero when the defaults are missing');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('install refuses user-modified files without writing anything, --force recovers', () => {
  const { home, env } = fakeHome();
  const root = tmp('gsd-codebuddy-guard-');
  const probe = path.join(root, 'commands/gsd-help.md');
  const untouched = path.join(root, 'agents/gsd-executor.md');
  try {
    run(['install', '--root', root], { env });
    const probeBefore = fs.readFileSync(probe, 'utf8');
    const untouchedBefore = fs.readFileSync(untouched, 'utf8');

    fs.writeFileSync(probe, probeBefore.replace('description:', 'description: # user edit\n# old:'));

    let failed = false;
    try {
      run(['install', '--root', root], { env });
    } catch (err) {
      failed = true;
      assert.match(String(err.stderr), /Modified since the last install/);
      assert.match(String(err.stderr), /Nothing was written/);
    }
    assert.ok(failed, 'install must exit non-zero when a tracked file was modified');
    assert.equal(fs.readFileSync(probe, 'utf8').includes('# user edit'), true);
    assert.equal(fs.readFileSync(untouched, 'utf8'), untouchedBefore);

    run(['install', '--root', root, '--force'], { env });
    assert.equal(fs.readFileSync(probe, 'utf8'), probeBefore);
    run(['install', '--root', root], { env });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('user hooks and unrelated settings survive install and uninstall', () => {
  const { home, env } = fakeHome();
  const root = tmp('gsd-codebuddy-settings-');
  const settingsPath = path.join(root, 'settings.json');
  try {
    fs.writeFileSync(settingsPath, JSON.stringify({
      model: 'hy4flash',
      hooks: { PreToolUse: [{ matcher: 'Write', hooks: [{ type: 'command', command: 'echo user-hook', timeout: 3 }] }] },
    }, null, 2));

    run(['install', '--root', root], { env });
    let settings = readJson(settingsPath);
    assert.equal(settings.model, 'hy4flash');
    let commands = hookCommands(settings);
    assert.ok(commands.includes('echo user-hook'));
    assert.ok(commands.some((c) => c.includes('gsd-prompt-guard.js')));

    run(['uninstall', '--root', root], { env });
    settings = readJson(settingsPath);
    assert.equal(settings.model, 'hy4flash');
    commands = hookCommands(settings);
    assert.deepEqual(commands, ['echo user-hook']);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a user statusLine is left untouched and context warnings stay off', () => {
  const { home, env } = fakeHome();
  const root = tmp('gsd-codebuddy-statusline-user-');
  const settingsPath = path.join(root, 'settings.json');
  try {
    fs.writeFileSync(settingsPath, JSON.stringify({
      statusLine: { type: 'command', command: 'echo my-own-statusline' },
    }, null, 2));
    const out = run(['install', '--root', root], { env, encoding: 'utf8' });
    assert.match(out, /statusLine is already configured/);
    const settings = readJson(settingsPath);
    assert.equal(settings.statusLine.command, 'echo my-own-statusline');
    assert.ok(!hookCommands(settings).some((c) => c.includes('gsd-context-monitor.js')));
    assert.equal(readJson(path.join(root, '.gsd-codebuddy-manifest.json')).statusLine, null);

    run(['uninstall', '--root', root], { env });
    assert.equal(readJson(settingsPath).statusLine.command, 'echo my-own-statusline');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('--no-statusline installs no statusline and no context monitor', () => {
  const { home, env } = fakeHome();
  const root = tmp('gsd-codebuddy-statusline-off-');
  try {
    const out = run(['install', '--root', root, '--no-statusline'], { env, encoding: 'utf8' });
    assert.match(out, /Statusline not registered/);
    const settings = readJson(path.join(root, 'settings.json'));
    assert.equal(settings.statusLine, undefined);
    assert.ok(!hookCommands(settings).some((c) => c.includes('gsd-context-monitor.js')));
    assert.equal(readJson(path.join(root, '.gsd-codebuddy-manifest.json')).statusLine, null);
    assert.equal(run(['doctor', '--root', root], { env, encoding: 'utf8' }).includes('Healthy.'), true);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('doctor fails when the statusline stops being GSD\'s', () => {
  const { home, env } = fakeHome();
  const root = tmp('gsd-codebuddy-statusline-broken-');
  const settingsPath = path.join(root, 'settings.json');
  try {
    run(['install', '--root', root], { env });
    const settings = readJson(settingsPath);
    settings.statusLine = { type: 'command', command: 'echo replaced' };
    fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2));

    let failed = false;
    try {
      run(['doctor', '--root', root], { env });
    } catch (err) {
      failed = true;
      assert.match(String(err.stdout), /statusLine no longer runs GSD's statusline/);
      assert.match(String(err.stdout), /Context monitor hooks are registered but no GSD statusline/);
    }
    assert.ok(failed, 'doctor must fail when the metrics writer is gone');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the installed statusline feeds the installed context monitor', { skip: process.platform === 'win32' }, () => {
  const { home, env } = fakeHome();
  const root = tmp('gsd-codebuddy-ctx-');
  const project = tmp('gsd-codebuddy-ctx-project-');
  const tmpDir = tmp('gsd-codebuddy-ctx-tmp-');
  const childEnv = { ...env, TMPDIR: tmpDir, TMP: tmpDir, TEMP: tmpDir };
  const session = 'sess-e2e';
  try {
    run(['install', '--root', root], { env });
    const settings = readJson(path.join(root, 'settings.json'));

    // A CodeBuddy statusLine invocation carries context_window; 10% left is
    // below the monitor's CRITICAL threshold.
    const statusInput = JSON.stringify({
      hook_event_name: 'Status',
      session_id: session,
      cwd: project,
      workspace: { current_dir: project, project_dir: project },
      model: { id: 'gpt-5', display_name: 'GPT-5' },
      version: '2.191.0',
      cost: { total_cost_usd: 0.01, total_duration_ms: 1000, total_lines_added: 0, total_lines_removed: 0 },
      context_window: {
        total_input_tokens: 1000,
        total_output_tokens: 100,
        context_window_size: 200000,
        current_usage: {
          input_tokens: 160000, output_tokens: 800, cache_creation_input_tokens: 0, cache_read_input_tokens: 0,
        },
        used_percentage: 90,
        remaining_percentage: 10,
      },
    });
    const statusline = execFileSync('/bin/sh', ['-c', settings.statusLine.command], {
      input: statusInput, encoding: 'utf8', env: childEnv, cwd: project,
    });
    assert.ok(statusline.trim().length > 0, 'the statusline renders a line');

    const bridge = path.join(tmpDir, `claude-ctx-${session}.json`);
    const metrics = readJson(bridge);
    assert.equal(metrics.session_id, session);
    assert.ok(metrics.remaining_percentage <= 35);

    const monitorCommand = hookCommands(settings).find((c) => c.includes('gsd-context-monitor.js'));
    const monitor = execFileSync('/bin/sh', ['-c', monitorCommand], {
      input: JSON.stringify({
        session_id: session,
        hook_event_name: 'PostToolUse',
        cwd: project,
        tool_name: 'Bash',
        tool_input: { command: 'ls' },
        tool_response: { stdout: '', stderr: '', exitCode: 0 },
      }),
      encoding: 'utf8',
      env: childEnv,
      cwd: project,
    });
    const output = JSON.parse(monitor);
    assert.equal(output.hookSpecificOutput.hookEventName, 'PostToolUse');
    assert.match(output.hookSpecificOutput.additionalContext, /CONTEXT (CRITICAL|WARNING)/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(project, { recursive: true, force: true });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('launcher and shell hooks keep the executable bit after install', { skip: process.platform === 'win32' }, () => {
  const { home, env } = fakeHome();
  const root = tmp('gsd-codebuddy-mode-');
  try {
    run(['install', '--root', root], { env });
    const launcher = fs.statSync(path.join(root, 'gsd-core/bin/gsd_run'));
    assert.equal(launcher.mode & 0o111, 0o111, 'gsd_run must be executable');
    const shellHook = fs.statSync(path.join(root, 'hooks/gsd-session-state.sh'));
    assert.equal(shellHook.mode & 0o111, 0o111, 'shell hooks must be executable');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('plugin mode installs, enables and uninstalls through the host CLI', { skip: process.platform === 'win32' }, () => {
  const { home, env } = fakeHome();
  const root = tmp('gsd-codebuddy-plugin-');
  const stubEnv = stubOnPath(env);
  const listPlugins = () => JSON.parse(execFileSync('codebuddy', ['plugin', 'list', '--json'], {
    encoding: 'utf8',
    env: { ...stubEnv, CODEBUDDY_CONFIG_DIR: root },
  }));
  try {
    run(['install', '--plugin', '--root', root], { env: stubEnv });

    const installed = listPlugins();
    assert.equal(installed.length, 1);
    assert.equal(installed[0].id, PLUGIN_ID);
    assert.equal(installed[0].enabled, true);
    assert.ok(installed[0].installPath.startsWith(path.join(root, 'plugins', 'cache', 'gsd-codebuddy-local')));

    // The plugin runs the engine from its versioned cache.
    const cached = path.join(installed[0].installPath, 'gsd-core', 'bin', 'gsd-tools.cjs');
    assert.ok(fs.existsSync(cached));
    const identity = execFileSync(process.execPath, [cached, 'runtime-identity', '--raw'], { encoding: 'utf8' });
    assert.match(identity, /@opengsd\/gsd-core/);

    // The plugin's hook config points at files the cache really has, and does
    // not include the context monitor: plugin mode does not own a statusLine.
    const hooks = readJson(path.join(installed[0].installPath, 'hooks', 'hooks.json')).hooks;
    for (const groups of Object.values(hooks)) {
      for (const group of groups) {
        for (const hook of group.hooks) {
          assert.ok(!hook.command.includes('gsd-context-monitor.js'));
          const file = /\$\{CODEBUDDY_PLUGIN_ROOT\}\/([^"]+)/.exec(hook.command);
          if (file) assert.ok(fs.existsSync(path.join(installed[0].installPath, file[1])), file[1]);
        }
      }
    }
    assert.equal(readJson(path.join(root, 'settings.json')).statusLine, undefined);

    // Plugin mode sets the same shared defaults.
    const defaults = readJson(path.join(home, '.gsd', 'defaults.json'));
    assert.equal(defaults.resolve_model_ids, 'omit');
    assert.equal(fs.readFileSync(path.join(installed[0].installPath, 'bin', 'gsd_run')).length > 0, true);

    // doctor sees the installed plugin and its defaults.
    const doctor = run(['doctor', '--root', root], { env: stubEnv, encoding: 'utf8' });
    assert.match(doctor, /Plugin install:/);
    assert.match(doctor, /Plugin enabled in settings\.json/);
    assert.match(doctor, /Healthy\./);

    run(['uninstall', '--plugin', '--root', root], { env: stubEnv });
    assert.deepEqual(listPlugins(), []);
    assert.equal(fs.existsSync(path.join(root, 'gsd-codebuddy-plugin')), false);
    assert.equal(fs.existsSync(path.join(home, '.gsd', 'defaults.json')), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('plugin mode round-trips through the real CodeBuddy CLI', {
  skip: process.env.GSD_CODEBUDDY_REAL_CLI ? false : 'opt-in: GSD_CODEBUDDY_REAL_CLI=1 (needs a CodeBuddy install)',
}, () => {
  const { home, env } = fakeHome();
  const root = tmp('gsd-codebuddy-plugin-real-');
  execFileSync('codebuddy', ['--version'], { stdio: 'ignore', env });
  const listPlugins = () => JSON.parse(execFileSync('codebuddy', ['plugin', 'list', '--json'], {
    encoding: 'utf8',
    env: { ...env, CODEBUDDY_CONFIG_DIR: root },
  }));
  try {
    run(['install', '--plugin', '--root', root], { env });
    const installed = listPlugins();
    assert.equal(installed.length, 1);
    assert.equal(installed[0].id, PLUGIN_ID);
    assert.equal(installed[0].enabled, true);

    const cached = path.join(installed[0].installPath, 'gsd-core', 'bin', 'gsd-tools.cjs');
    assert.ok(fs.existsSync(cached));
    const identity = execFileSync(process.execPath, [cached, 'runtime-identity', '--raw'], { encoding: 'utf8' });
    assert.match(identity, /@opengsd\/gsd-core/);

    run(['uninstall', '--plugin', '--root', root], { env });
    assert.deepEqual(listPlugins(), []);
    assert.equal(fs.existsSync(path.join(root, 'gsd-codebuddy-plugin')), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});
