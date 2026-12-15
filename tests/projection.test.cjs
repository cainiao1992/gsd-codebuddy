'use strict';

/**
 * Unit tests for src/projection.cjs, src/plugin.cjs and src/eos.cjs.
 * Run with `npm test` (node --test).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');

const eos = require('../src/eos.cjs');
const p = require('../src/projection.cjs');
const plugin = require('../src/plugin.cjs');

const CORE = eos.resolveCoreRoot();
const HOMEDIR = os.homedir();

const build = (root, mode) => p.withArgsNonce({ coreRoot: CORE, root, reuse: false }, () =>
  p.buildInstallArtifacts({ coreRoot: CORE, root, mode }));

test('computePathPrefix emits the $HOME form under home and absolute otherwise', () => {
  assert.equal(p.computePathPrefix({ coreRoot: CORE, root: path.join(HOMEDIR, '.codebuddy') }), '$HOME/.codebuddy/');
  assert.equal(p.computePathPrefix({ coreRoot: CORE, root: '/tmp/cb-projection-x' }), '/tmp/cb-projection-x/');
});

test('shouldReuseArgsNonce is true only for roots under $HOME', () => {
  assert.equal(p.shouldReuseArgsNonce(path.join(HOMEDIR, '.codebuddy')), true);
  assert.equal(p.shouldReuseArgsNonce(HOMEDIR), true);
  // A stage/root outside home (a git repo, /tmp) must mint a fresh nonce so no
  // per-install secret gets committed into the tree.
  assert.equal(p.shouldReuseArgsNonce('/tmp/cb-projection-x'), false);
  assert.equal(p.shouldReuseArgsNonce('/Volumes/Developers/development/cainiao1992/gsd-codebuddy'), false);
});

test('restoreCommandArguments restores only the args placeholder', () => {
  assert.equal(p.restoreCommandArguments('<arguments>{{GSD_ARGS}}</arguments>'), '<arguments>$ARGUMENTS</arguments>');
  assert.equal(p.restoreCommandArguments('no placeholder'), 'no placeholder');
});

test('projectCommand keeps $ARGUMENTS and rewrites Claude-only forms', () => {
  const source = [
    '---',
    'name: gsd:plan-phase',
    'description: Create detailed phase plan',
    'argument-hint: "[phase]"',
    'allowed-tools:',
    '  - Read',
    '---',
    '',
    '<arguments>$ARGUMENTS</arguments>',
    'Run /gsd:execute-phase and read `CLAUDE.md`, .claude/skills/ and @~/.claude/gsd-core/workflows/x.md',
  ].join('\n');
  const art = p.projectCommand('plan-phase', source, {
    coreRoot: CORE,
    pathPrefix: '/tmp/cb-prefix/',
    isGlobal: true,
    engine: p.loadEngine(CORE),
  });
  assert.equal(art.relativePath, 'commands/gsd-plan-phase.md');
  assert.match(art.content, /^---\ndescription: "Create detailed phase plan"\nargument-hint: "\[phase\]"\n---/);
  assert.match(art.content, /<arguments>\$ARGUMENTS<\/arguments>/);
  assert.doesNotMatch(art.content, /\{\{GSD_ARGS\}\}/);
  assert.doesNotMatch(art.content, /allowed-tools|name: gsd:/);
  // Slash namespace and paths are CodeBuddy's.
  assert.match(art.content, /\/gsd-execute-phase/);
  assert.match(art.content, /CODEBUDDY\.md/);
  assert.match(art.content, /\.codebuddy\/skills\//);
  assert.match(art.content, /@\/tmp\/cb-prefix\/gsd-core\/workflows\/x\.md/);
  assert.doesNotMatch(art.content, /\.claude\/|CLAUDE\.md|\/gsd:/);
});

test('projectCommand is deterministic for a fixed prefix', () => {
  const src = '---\nname: gsd:help\ndescription: Help\n---\n\nhelp body\n';
  const ctx = { coreRoot: CORE, pathPrefix: '/tmp/cb-prefix/', isGlobal: true, engine: p.loadEngine(CORE) };
  assert.equal(p.projectCommand('help', src, ctx).content, p.projectCommand('help', src, ctx).content);
});

test('projectSkill is model-invocable-only and keeps the prose args placeholder', () => {
  const source = '---\nname: gsd:help\ndescription: Help\nargument-hint: "[x]"\n---\n\n<arguments>$ARGUMENTS</arguments>\n@~/.claude/gsd-core/workflows/help.md\n';
  const art = p.projectSkill('help', source, {
    coreRoot: CORE,
    pathPrefix: '$HOME/.codebuddy/',
    isGlobal: true,
    engine: p.loadEngine(CORE),
  });
  assert.equal(art.relativePath, 'skills/gsd-help/SKILL.md');
  assert.match(art.content, /^---\nname: gsd-help\ndescription: "Help"\nuser-invocable: false\n---/);
  // Upstream keeps {{GSD_ARGS}} for model-invoked skills; only commands restore $ARGUMENTS.
  assert.match(art.content, /\{\{GSD_ARGS\}\}/);
  assert.doesNotMatch(art.content, /argument-hint/);
  assert.match(art.content, /@\$HOME\/\.codebuddy\/gsd-core\/workflows\/help\.md/);
});

test('projectAgent sanitises frontmatter to name + description', () => {
  const art = p.projectAgent('gsd-executor.md', [
    '---',
    'name: gsd-executor',
    'description: Executes GSD plans',
    'tools: Read, Write, Bash',
    'color: yellow',
    '---',
    '',
    'Read CLAUDE.md, then .claude/gsd-core/x.md',
  ].join('\n'), {
    coreRoot: CORE,
    pathPrefix: '/tmp/cb-prefix/',
    isGlobal: true,
    engine: p.loadEngine(CORE),
  });
  assert.equal(art.relativePath, 'agents/gsd-executor.md');
  assert.match(art.content, /^---\nname: gsd-executor\ndescription: "Executes GSD plans"\n---/);
  assert.doesNotMatch(art.content, /tools:|color:/);
  assert.match(art.content, /CODEBUDDY\.md/);
  // A bare `.claude/` becomes the runtime's own dir name; the install prefix
  // replaces the home-anchored forms (the agent path pass never touches `./`-free
  // relative text — same behaviour as the official installer).
  assert.match(art.content, /\.codebuddy\/gsd-core\/x\.md/);
  assert.doesNotMatch(art.content, /\/tmp\/cb-prefix\/gsd-core\/x\.md/);
});

test('buildInstallArtifacts produces the full CodeBuddy surface', () => {
  const root = '/tmp/cb-projection-surface';
  const artifacts = build(root);
  const byPath = new Map(artifacts.map((a) => [a.relativePath, a.content]));
  const count = (prefix) => artifacts.filter((a) => a.relativePath.startsWith(prefix)).length;

  assert.equal(count('commands/'), 73);
  assert.equal(count('skills/'), 73);
  assert.equal(count('agents/'), 65, 'both full and .compact agent variants ship');
  assert.ok(count('gsd-core/') > 690, `engine files: ${count('gsd-core/')}`);
  assert.ok(byPath.has('agents/gsd-advisor-researcher.compact.md'));
  assert.ok(byPath.has('gsd-core/bin/gsd-tools.cjs'));
  assert.ok(byPath.has('gsd-core/bin/gsd_run'));
  assert.ok(byPath.has('gsd-core/workflows/plan-phase.md'));
  assert.ok(byPath.has('gsd-core/VERSION'));
  assert.equal(byPath.get('gsd-core/.gsd-runtime'), 'codebuddy\n');
  assert.equal(byPath.get('hooks/package.json'), '{"type":"commonjs"}\n');
  assert.ok(byPath.has('hooks/gsd-prompt-guard.js'));
  assert.ok(byPath.has('hooks/lib/isolation-sentinel.js'), 'engine-required hook helper travels');
  assert.ok(byPath.has('scripts/fix-slash-commands.cjs'), 'command-roster requires this at load');
  assert.ok(byPath.has('scripts/changeset/cli.cjs'), 'workflows/update.md invokes this');
  assert.equal(byPath.get('gsd-core/VERSION'), require('../node_modules/@opengsd/gsd-core/package.json').version);

  // Hook scripts carry a concrete version header, not the placeholder.
  assert.doesNotMatch(byPath.get('hooks/gsd-prompt-guard.js'), /\{\{GSD_VERSION\}\}/);
  assert.match(byPath.get('hooks/gsd-prompt-guard.js'), /gsd-hook-version: \d+\.\d+\.\d+/);
});

test('engine markdown is transformed the way the official installer does it', () => {
  const root = '/tmp/cb-projection-engine';
  const byPath = new Map(build(root).map((a) => [a.relativePath, a.content]));
  const planPhase = byPath.get('gsd-core/workflows/plan-phase.md');
  // @-includes point at the install root ...
  assert.ok(/@\/tmp\/cb-projection-engine\/gsd-core\/references\//.test(planPhase), '@-include rewritten');
  assert.ok(!/~\/\.claude\/gsd-core/.test(planPhase), 'no ~/.claude engine refs');
  // ... the typed-text heredoc keeps its host-substituted placeholder ...
  assert.ok(/<<'GSD_ARGS_END_[0-9a-f]{32}'/.test(planPhase), 'nonce stamped');
  assert.ok(/\$ARGUMENTS/.test(planPhase), 'heredoc placeholder preserved');
  // ... and the non-Claude runtime defaults are stamped on the workflows that carry them.
  const executePhase = byPath.get('gsd-core/workflows/execute-phase.md');
  assert.ok(/config-get runtime --default codebuddy/.test(executePhase), 'runtime default stamped');
  assert.ok(/config-get workflow\.use_worktrees --default false/.test(executePhase), 'worktrees default stamped');
  // .cjs engine code is never rewritten: the installed entry point is byte-identical.
  const sourceEntry = require('node:fs').readFileSync(
    path.join(CORE, 'gsd-core', 'bin', 'gsd-tools.cjs'), 'utf8');
  assert.equal(byPath.get('gsd-core/bin/gsd-tools.cjs'), sourceEntry);

  // Traditional mode keeps the engine's own shim root: `_gsd_homes` finds the
  // engine at `$HOME/.codebuddy/gsd-core`, so no retarget is needed (and the
  // bytes stay diff-identical to the official installer's).
  assert.ok(planPhase.includes(plugin.SHIM_RUNTIME_ROOT_SOURCE), 'traditional shim root untouched');
  // No plugin-mode rewrites leak into a traditional install.
  assert.doesNotMatch(byPath.get('commands/gsd-help.md'), /gsd-codebuddy:|_GSD_ENGINE_ROOT/);
});

test('buildHooksConfig is descriptor-gated and resolvable', () => {
  const root = '/tmp/cb-projection-hooks';
  const config = p.buildHooksConfig({ coreRoot: CORE, pathPrefix: `${root}/` });
  assert.deepEqual(Object.keys(config).sort(), ['PostToolUse', 'PreToolUse', 'SessionStart']);
  const hooks = Object.values(config).flatMap((groups) => groups.flatMap((g) => g.hooks));
  assert.ok(hooks.length > 10);
  for (const hook of hooks) {
    assert.equal(hook.type, 'command');
    assert.ok(hook.command.includes(`${root}/hooks/`), `baked root: ${hook.command}`);
    assert.doesNotMatch(hook.command, /\/\/hooks\//);
  }
  // No metrics writer -> the descriptor's unsupported feature keeps the monitor off.
  assert.ok(!hooks.some((h) => h.command.includes('gsd-context-monitor.js')));
  // Product decision: GSD's npm self-update is not shipped.
  assert.ok(!hooks.some((h) => h.command.includes('gsd-check-update')));
  // Autopause is Claude-only (capability runtimeCompat): both its rows are
  // omitted even though Stop and SessionStart are supported hook events.
  assert.ok(!hooks.some((h) => /gsd-(?:pause|resume)-hook\.js/.test(h.command)));
  // Blocking guards carry the engine's blocking timeout.
  const promptGuard = hooks.find((h) => h.command.includes('gsd-prompt-guard.js'));
  assert.equal(promptGuard.timeout, 120);
});

test('context warnings register the monitor on the events CodeBuddy supports', () => {
  const root = '/tmp/cb-projection-context';
  const config = p.buildHooksConfig({ coreRoot: CORE, pathPrefix: `${root}/`, contextWarnings: true });
  const monitorEvents = Object.entries(config)
    .filter(([, groups]) => groups.some((g) => g.hooks.some((h) => h.command.includes('gsd-context-monitor.js'))))
    .map(([event]) => event)
    .sort();
  // PostToolUse is the only event whose hookSpecificOutput.additionalContext
  // CodeBuddy renders; the lifecycle rows keep the monitor's debounce/watermark.
  assert.deepEqual(monitorEvents, ['PostToolUse', 'PreCompact', 'Stop', 'SubagentStart', 'SubagentStop']);
  const post = config.PostToolUse.flatMap((g) => g.hooks)
    .find((h) => h.command.includes('gsd-context-monitor.js'));
  assert.equal(post.timeout, 10);
});

test('the statusline hook ships and its command is the engine runner chain', () => {
  const root = '/tmp/cb-projection-statusline';
  const { scripts } = p.discoverHookScripts({ coreRoot: CORE });
  assert.ok(scripts.includes('gsd-statusline.js'), 'the statusLine target must be shipped');
  const command = p.buildStatusLineCommand({ coreRoot: CORE, root, platform: 'linux' });
  assert.ok(command.includes(`${root}/hooks/gsd-statusline.js`));
  assert.equal(p.buildStatusLineCommand({ coreRoot: CORE, root, platform: 'win32' }), null,
    'CodeBuddy runs a statusLine under cmd.exe; no POSIX runner is written there');

  // Messages inside the shipped hooks name the flat command this host has.
  const artifacts = new Map(p.buildHookArtifacts({ coreRoot: CORE })
    .map((a) => [a.relativePath, a.content]));
  assert.match(artifacts.get('hooks/gsd-statusline.js'), /\/gsd-update/);
  assert.match(artifacts.get('hooks/gsd-context-monitor.js'), /\/gsd-pause-work/);
  for (const rel of ['hooks/gsd-statusline.js', 'hooks/gsd-context-monitor.js']) {
    assert.doesNotMatch(artifacts.get(rel), /\/gsd:/, rel);
  }
});

test('the new-project workflow names codebuddy among the AGENTS.md runtimes', () => {
  const byPath = new Map(p.buildInstallArtifacts({ coreRoot: CORE, root: '/tmp/x', pathPrefix: '/tmp/x/' })
    .map((a) => [a.relativePath, a.content]));
  const workflow = byPath.get('gsd-core/workflows/new-project.md');
  assert.ok(workflow.includes('`AGENTS.md` for codex/opencode/kilo/kimi/codebuddy'));
  assert.doesNotMatch(workflow, /`AGENTS\.md` for codex\/opencode\/kilo\/kimi(?!\/codebuddy)/);
});

test('discoverHookScripts ships the closure and reports every skip', () => {
  const { scripts, skipped } = p.discoverHookScripts({ coreRoot: CORE });
  assert.ok(scripts.includes('gsd-prompt-guard.js'));
  assert.ok(scripts.includes('gsd-statusline.js'));
  assert.ok(scripts.includes('lib/isolation-sentinel.js'));
  assert.ok(scripts.includes('lib/gsd-graphify-rebuild.sh'), 'graphify hook degrades to a no-op without it');
  assert.ok(!scripts.includes('gsd-check-update.js'));
  assert.ok(skipped.some((s) => s.file === 'gsd-check-update.js' && /self-update/.test(s.reason)));
});

test('plugin artifacts bake the cache root and keep the same hook policy', () => {
  const root = '/tmp/cb-projection-plugin';
  const cacheRoot = plugin.pluginCacheRoot(root, '9.9.9');
  const artifacts = p.withArgsNonce({ coreRoot: CORE, root, reuse: false }, () =>
    plugin.buildPluginArtifacts({ coreRoot: CORE, version: '9.9.9', cacheRoot }));
  const byPath = new Map(artifacts.map((a) => [a.relativePath, a.content]));
  assert.equal(cacheRoot, '/tmp/cb-projection-plugin/plugins/cache/gsd-codebuddy-local/gsd-codebuddy/9.9.9');

  assert.equal(byPath.get('.codebuddy-plugin/plugin.json') && JSON.parse(byPath.get('.codebuddy-plugin/plugin.json')).name, 'gsd-codebuddy');
  assert.ok(byPath.has('hooks/hooks.json'));
  assert.ok(byPath.has('gsd-core/.gsd-runtime'));
  assert.ok(byPath.has('scripts/fix-slash-commands.cjs'));

  const hooks = JSON.parse(byPath.get('hooks/hooks.json')).hooks;
  const commands = Object.values(hooks).flatMap((groups) => groups.flatMap((g) => g.hooks.map((h) => h.command)));
  assert.ok(commands.length > 10);
  for (const command of commands) {
    // Hook configs are the one place the host substitutes the variable — and
    // that is verified from a live hook log, so hooks keep using it.
    assert.ok(command.includes('${CODEBUDDY_PLUGIN_ROOT}/hooks/'), command);
    assert.doesNotMatch(command, /\/tmp\/cb-projection-plugin/);
  }

  // Content, by contrast, is NOT substituted by the host (verified from a live
  // transcript), so every include is baked to the cache root it will run from.
  assert.match(byPath.get('skills/gsd-plan-phase/SKILL.md'),
    /@\/tmp\/cb-projection-plugin\/plugins\/cache\/gsd-codebuddy-local\/gsd-codebuddy\/9\.9\.9\/gsd-core\/workflows\/plan-phase\.md/);
  assert.match(byPath.get('gsd-core/workflows/plan-phase.md'),
    /@\/tmp\/cb-projection-plugin\/plugins\/cache\/gsd-codebuddy-local\/gsd-codebuddy\/9\.9\.9\/gsd-core\/references\//);
  assert.doesNotMatch(byPath.get('skills/gsd-plan-phase/SKILL.md'), /\$HOME\/\.codebuddy|~\/\.codebuddy|\$\{CODEBUDDY_PLUGIN_ROOT\}/);

  // Command mentions are rewritten to the namespace the host registers them
  // under, so a copy-pasted handoff resolves.
  assert.match(byPath.get('gsd-core/workflows/plan-phase.md'), /\/gsd-codebuddy:gsd-new-project/);
  assert.match(byPath.get('skills/gsd-onboard/SKILL.md'), /\/gsd-codebuddy:gsd-map-codebase/);
  assert.doesNotMatch(byPath.get('gsd-core/workflows/plan-phase.md'), /(?<![\w./-])\/gsd:/);
  assert.match(byPath.get('gsd-core/workflows/plan-phase.md'), /gsd-core\//, 'engine paths untouched');

  // The content stays as GSD ships it: no extra note is appended to entry points.
  assert.doesNotMatch(byPath.get('commands/gsd-onboard.md'), /This GSD install is a CodeBuddy plugin/);

  // The engine shim's last resolution branch is a `gsd_run` on PATH. A plugin's
  // bin/ is added to PATH by the host, so the plugin must ship one — otherwise
  // every workflow's first gsd_run call fails in plugin mode.
  const launcher = byPath.get('bin/gsd_run');
  assert.ok(launcher, 'plugin root bin/gsd_run is required');
  assert.match(launcher, /exec node "\$dir\/\.\.\/gsd-core\/bin\/gsd-tools\.cjs" "\$@"/);
  assert.equal(p.isExecutableArtifact('bin/gsd_run'), true);
  assert.equal(p.isExecutableArtifact('plugins/gsd-codebuddy/bin/gsd_run'), true, 'marketplace-prefixed path too');

  // CodeBuddy v2.189.0 puts neither the plugin bin/ on the Bash PATH nor the
  // root variable into the environment, so the shim gets an injected engine root
  // pointing at the cache — WITHOUT touching `_GSD_RUNTIME_ROOT`, which workflows
  // use as the project root (`--cwd`, `ONBOARDING_ROOT`).
  const carriers = artifacts.filter((a) => a.content.includes(`_GSD_ENGINE_ROOT="${cacheRoot}"`));
  assert.ok(carriers.length > 100, `shim carriers patched: ${carriers.length}`);
  assert.ok(carriers.some((a) => a.relativePath.endsWith('_runtime-launcher.snippet.sh')),
    'the shell snippet carrier is patched too');
  for (const carrier of carriers) {
    assert.ok(carrier.content.includes(plugin.SHIM_RUNTIME_ROOT_SOURCE), 'project-root line preserved');
    assert.ok(carrier.content.includes('if _gsd_at "${_GSD_ENGINE_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}"'),
      'engine root is the first resolution candidate');
    assert.doesNotMatch(carrier.content, /_GSD_RUNTIME_ROOT="\$\{RUNTIME_DIR:-\//,
      'the project-root variable must not be repointed at the cache');
  }
});

test('marketplace artifacts root the plugin under plugins/ and declare a relative source', () => {
  const artifacts = p.withArgsNonce({ coreRoot: CORE, root: '/tmp/cb-projection-mp', reuse: false }, () =>
    plugin.buildMarketplaceArtifacts({ coreRoot: CORE, version: '1.2.3' }));
  const byPath = new Map(artifacts.map((a) => [a.relativePath, a.content]));
  const marketplace = JSON.parse(byPath.get('.codebuddy-plugin/marketplace.json'));
  assert.equal(marketplace.name, 'gsd-codebuddy-local');
  assert.deepEqual(marketplace.plugins.map((pl) => [pl.name, pl.source, pl.version]), [
    ['gsd-codebuddy', './plugins/gsd-codebuddy', '1.2.3'],
  ]);
  assert.equal(JSON.parse(byPath.get('plugins/gsd-codebuddy/.codebuddy-plugin/plugin.json')).version, '1.2.3');
  assert.ok(byPath.has('plugins/gsd-codebuddy/commands/gsd-help.md'));
  assert.ok(byPath.has('plugins/gsd-codebuddy/gsd-core/bin/gsd-tools.cjs'));
});

test('command-namespace rewriter only touches known command mentions', () => {
  const rewrite = plugin.buildCommandNamespaceRewriter(['new-project', 'plan-phase', 'gsd-help']);
  assert.equal(rewrite('Run `/gsd-new-project` now'), 'Run `/gsd-codebuddy:gsd-new-project` now');
  assert.equal(rewrite('Run /gsd:plan-phase 3'), 'Run /gsd-codebuddy:gsd-plan-phase 3');
  assert.equal(rewrite('the gsd-help command (no slash)'), 'the gsd-help command (no slash)');
  assert.equal(rewrite('see /gsd-core/workflows/x.md'), 'see /gsd-core/workflows/x.md');
  assert.equal(rewrite('/gsd-unknown-command'), '/gsd-unknown-command');
  assert.equal(rewrite('read gsd-plan-phase.md'), 'read gsd-plan-phase.md');
  assert.equal(rewrite('already /gsd-codebuddy:gsd-help'), 'already /gsd-codebuddy:gsd-help');
  // A path segment that merely looks like a command stays put.
  assert.equal(rewrite('/usr/local/bin/gsd-help'), '/usr/local/bin/gsd-help');
});

test('the EoS handshake negotiates a declarative-cli profile', () => {
  const ctx = eos.initialize();
  assert.equal(ctx.profile, 'declarative-cli');
  assert.equal(ctx.negotiation.protocolVersion, 1);
  assert.equal(ctx.axes.embeddingMode, 'declarative');
  assert.equal(ctx.axes.commandSurface, 'slash-file');
  assert.equal(ctx.axes.dispatch.isolation, 'harness-worktree');
  assert.equal(ctx.axes.dispatch.maxDepth, 5);
  assert.equal(ctx.axes.dispatch.maxConcurrency, 20);
  assert.equal(ctx.axes.effortSurface, 'argv');
  assert.ok(ctx.engineDescriptor, 'the shipped gsd-core carries a codebuddy descriptor');
  // The one sentinel degrades only itself; the flatten verdict is unchanged.
  const effective = ctx.negotiation.effective.dispatch;
  assert.equal(effective.backgroundDispatch, false);
  assert.equal(effective.nested, true);
  assert.equal(ctx.SDK.shouldFlattenDispatch(effective), true);
  assert.ok(ctx.negotiation.warnings.some((w) => /backgroundDispatch/.test(w)));
});
