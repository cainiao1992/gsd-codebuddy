'use strict';

/**
 * Golden-master parity with gsd-core's own `--codebuddy` installer.
 *
 * The projection's design rule is "engine first": every transform is an
 * upstream function, called in the official installer's order. This test runs
 * that installer into a throwaway HOME and holds this package to what it
 * produces — file for file — so an upstream change to the pipeline fails here
 * instead of drifting silently.
 *
 * Run with `npm test` (node --test).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const BIN = path.join(__dirname, '..', 'bin', 'gsd-codebuddy.cjs');
const INSTALLER = path.join(require.resolve('@opengsd/gsd-core/package.json'), '..', 'bin', 'install.js');
const eos = require('../src/eos.cjs');
const p = require('../src/projection.cjs');
const throwawayDir = require('./helpers/throwaway.cjs');

const CORE = eos.resolveCoreRoot();
/** What both installers write; `.gsd-*` bookkeeping and settings.json are separate. */
const SURFACE = /^(commands|agents|skills|gsd-core|scripts|hooks)\//;
const NONCE = /GSD_ARGS_END_[0-9a-f]{32}/g;

/**
 * Files only the official installer ships, each for a stated reason. Anything
 * else it ships and this package does not is drift.
 */
const OFFICIAL_ONLY = [
  // The runtime-surface corpus a refresh re-converts; this package re-projects
  // from its pinned dependency instead (README § Known limitations).
  /^gsd-core\/(agents|commands)\//,
  // A TypeScript declaration for a vendored library: not read at runtime.
  /^gsd-core\/bin\/lib\/vendor\/re2js\.d\.cts$/,
  // Host-specific hooks (cursor/windsurf/statusline/update) this runtime never
  // registers, plus npm self-update, which is a product decision (UNSUPPORTED_HOOKS).
  /^hooks\//,
  // Its wholesale copy includes dev and CI scripts; this package ships the
  // engine's runtime closure only.
  /^scripts\//,
];
/** Files only this package writes. */
const MINE_ONLY = [
  // Required by undo-commit-selection.cjs and missing from the official install.
  /^scripts\/release-notes\/conventional-title\.cjs$/,
];

/** A throwaway HOME with a clean environment: nothing here may reach the real one. */
const throwawayHome = () => {
  const home = throwawayDir('gsd-codebuddy-parity-');
  const env = { ...process.env, [process.platform === 'win32' ? 'USERPROFILE' : 'HOME']: home };
  for (const key of ['CODEBUDDY_CONFIG_DIR', 'GSD_HOME', 'GSD_RUNTIME']) delete env[key];
  return { home, env, root: path.join(home, '.codebuddy') };
};

const walk = (dir, base = '') => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
  const rel = `${base}${entry.name}`;
  return entry.isDirectory() ? walk(path.join(dir, entry.name), `${rel}/`) : [rel];
});

const officialInstall = ({ env, root }) => spawnSync(
  process.execPath,
  [INSTALLER, '--codebuddy', '--global', '--config-dir', root],
  { encoding: 'utf8', env, cwd: path.dirname(root) },
);

test('the projection matches the official --codebuddy installer file for file', () => {
  const { home, env, root } = throwawayHome();
  const installed = officialInstall({ root, env });
  assert.equal(installed.status, 0, `${installed.stdout}${installed.stderr}`);

  // The installer saw the throwaway home as $HOME; spell the prefix the same way.
  const pathPrefix = p.computePathPrefix({ coreRoot: CORE, root, homedir: () => home });
  const ours = new Map(p.withArgsNonce({ coreRoot: CORE, root, reuse: true }, () =>
    p.buildInstallArtifacts({ coreRoot: CORE, root, pathPrefix }))
    .map((artifact) => [artifact.relativePath, artifact.content]));

  // The one content difference this package makes on purpose: commands keep the
  // host-substituted `$ARGUMENTS` (upstream writes `{{GSD_ARGS}}`), verified on
  // CodeBuddy CLI v2.189.0 via the persisted session transcript. Engine markdown
  // also gets the same instruction-file rewrite the projection applies.
  const asOurs = (rel, content) => {
    if (rel.startsWith('commands/')) return content.replace(/\{\{GSD_ARGS\}\}/g, '$ARGUMENTS');
    if (rel.startsWith('gsd-core/')) {
      return p.rewriteInstructionFileReferences(content, rel.slice('gsd-core/'.length));
    }
    // Hook messages name the flat /gsd- command this host registers.
    if (rel.startsWith('hooks/')) return content.replace(/\/gsd:/g, '/gsd-');
    return content;
  };
  const normalize = (content) => content.replace(NONCE, 'GSD_ARGS_END_NONCE');

  const identical = [];
  const differing = [];
  const officialOnly = [];
  for (const rel of walk(root).filter((file) => SURFACE.test(file)).sort()) {
    if (!ours.has(rel)) {
      officialOnly.push(rel);
      continue;
    }
    const official = normalize(asOurs(rel, fs.readFileSync(path.join(root, rel), 'utf8')));
    if (official === normalize(ours.get(rel))) identical.push(rel);
    else differing.push(rel);
  }
  const mineOnly = [...ours.keys()].filter((rel) => !fs.existsSync(path.join(root, rel)));

  // Everything but the named exceptions is the official installer's output.
  assert.ok(identical.length > 800, `identical: ${identical.length}`);
  assert.deepEqual(differing, [], 'no projected file may differ from the official output');
  for (const rel of officialOnly) {
    assert.ok(OFFICIAL_ONLY.some((pattern) => pattern.test(rel)), `the official installer ships ${rel}, this package does not`);
  }
  for (const rel of mineOnly) {
    assert.ok(MINE_ONLY.some((pattern) => pattern.test(rel)), `this package ships ${rel}, the official installer does not`);
  }
  // The allowance is actually exercised, not dead: the refresh corpus is there.
  assert.ok(officialOnly.includes('gsd-core/agents/gsd-executor.md'));
  assert.ok(officialOnly.some((rel) => rel.startsWith('gsd-core/commands/gsd/')));
});

test('the engine resolves the same under both installs', () => {
  const queries = [
    ['resolve-model', 'gsd-planner'],
    ['resolve-model', 'gsd-executor'],
    ['resolve-model', 'gsd-verifier'],
    ['config-get', 'resolve_model_ids', '--default', 'unset'],
    ['query', 'dispatch-should-flatten'],
    ['query', 'dispatch-capacity'],
    ['query', 'dispatch-isolation'],
  ];
  const resolveEverywhere = (root, env) => {
    const engine = path.join(root, 'gsd-core', 'bin', 'gsd-tools.cjs');
    return queries.map(([verb, ...args]) => execFileSync(
      process.execPath,
      [engine, verb, ...args, '--raw'],
      { encoding: 'utf8', env, cwd: root },
    ).trim());
  };

  const official = throwawayHome();
  assert.equal(officialInstall(official).status, 0);
  const ours = throwawayHome();
  const installed = spawnSync(process.execPath, [BIN, 'install'], {
    encoding: 'utf8', env: ours.env, cwd: ours.home,
  });
  assert.equal(installed.status, 0, `${installed.stdout}${installed.stderr}`);

  assert.deepEqual(resolveEverywhere(ours.root, ours.env), resolveEverywhere(official.root, official.env));
  assert.equal(resolveEverywhere(ours.root, ours.env)[0], '', 'no Claude model alias for a CodeBuddy subagent');
});
