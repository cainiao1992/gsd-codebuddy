#!/usr/bin/env node
'use strict';

/**
 * A minimal CodeBuddy CLI stand-in for `plugin` lifecycle tests.
 *
 * It writes the same on-disk shapes the real CLI writes under
 * `CODEBUDDY_CONFIG_DIR` (`plugins/known_marketplaces.json`,
 * `plugins/installed_plugins.json`, the versioned cache, `settings.json →
 * enabledPlugins`) so the install/uninstall flow is exercised deterministically
 * on machines and CI runners without CodeBuddy installed. The real CLI is
 * covered by the opt-in test (`GSD_CODEBUDDY_REAL_CLI=1`).
 */

const fs = require('node:fs');
const path = require('node:path');

const root = process.env.CODEBUDDY_CONFIG_DIR;
if (!root) {
  console.error('stub-codebuddy: CODEBUDDY_CONFIG_DIR is required');
  process.exit(2);
}

const args = process.argv.slice(2);
const pluginsDir = path.join(root, 'plugins');
const registryPath = path.join(pluginsDir, 'installed_plugins.json');
const marketsPath = path.join(pluginsDir, 'known_marketplaces.json');
const settingsPath = path.join(root, 'settings.json');

const readJson = (file, fallback) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
};
const writeJson = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
};
const registry = () => readJson(registryPath, { version: 2, plugins: {} });
const markets = () => readJson(marketsPath, {});
const settings = () => readJson(settingsPath, {});
const setEnabled = (id, on) => {
  const current = settings();
  current.enabledPlugins = current.enabledPlugins || {};
  if (on) current.enabledPlugins[id] = true;
  else delete current.enabledPlugins[id];
  writeJson(settingsPath, current);
};
const fail = (message) => {
  console.error(`stub-codebuddy: ${message}`);
  process.exit(1);
};

const [group, verb, ...rest] = args;
if (group !== 'plugin') fail(`unsupported command: ${args.join(' ')}`);

if (verb === 'validate') {
  const dir = rest.find((arg) => !arg.startsWith('--'));
  if (!dir) fail('validate needs a directory');
  const pluginManifest = path.join(dir, '.codebuddy-plugin', 'plugin.json');
  const marketplaceManifest = path.join(dir, '.codebuddy-plugin', 'marketplace.json');
  if (!fs.existsSync(pluginManifest) && !fs.existsSync(marketplaceManifest)) {
    fail(`no .codebuddy-plugin manifest under ${dir}`);
  }
  process.exit(0);
}

if (verb === 'marketplace' && rest[0] === 'add') {
  const dir = rest[1];
  const nameFlag = rest.indexOf('--name');
  const name = nameFlag === -1 ? null : rest[nameFlag + 1];
  if (!dir || !name) fail('marketplace add needs <dir> --name <name>');
  const known = markets();
  known[name] = {
    manifestName: name,
    type: 'directory',
    source: { source: 'directory', path: path.resolve(dir) },
    installLocation: path.resolve(dir),
  };
  writeJson(marketsPath, known);
  process.exit(0);
}

if (verb === 'marketplace' && rest[0] === 'remove') {
  const name = rest[1];
  const known = markets();
  if (!known[name]) fail(`Marketplace ${name} is not found`);
  delete known[name];
  writeJson(marketsPath, known);
  // Removing a marketplace uninstalls the plugins it provided.
  const installed = registry();
  for (const id of Object.keys(installed.plugins)) {
    if (id.split('@')[1] !== name) continue;
    for (const record of installed.plugins[id]) fs.rmSync(record.installPath, { recursive: true, force: true });
    delete installed.plugins[id];
    setEnabled(id, false);
  }
  writeJson(registryPath, installed);
  process.exit(0);
}

if (verb === 'install') {
  const id = rest[0];
  const [name, marketplace] = String(id || '').split('@');
  if (!name || !marketplace) fail('install needs <plugin>@<marketplace>');
  const known = markets();
  const market = known[marketplace];
  if (!market) fail(`Marketplace ${marketplace} is not found`);
  const source = path.join(market.installLocation, 'plugins', name);
  const manifest = readJson(path.join(source, '.codebuddy-plugin', 'plugin.json'), null);
  if (!manifest) fail(`no plugin manifest at ${source}`);

  const cacheRoot = path.join(pluginsDir, 'cache', marketplace, name, manifest.version);
  fs.rmSync(cacheRoot, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(cacheRoot), { recursive: true });
  fs.cpSync(source, cacheRoot, { recursive: true });

  const installed = registry();
  const now = new Date().toISOString();
  installed.plugins[id] = [{
    scope: 'user', installPath: cacheRoot, version: manifest.version, installedAt: now, lastUpdated: now,
  }];
  writeJson(registryPath, installed);
  setEnabled(id, true);
  process.exit(0);
}

if (verb === 'enable') {
  setEnabled(rest[0], true);
  process.exit(0);
}

if (verb === 'uninstall') {
  const id = rest[0];
  const installed = registry();
  for (const record of installed.plugins[id] || []) fs.rmSync(record.installPath, { recursive: true, force: true });
  delete installed.plugins[id];
  writeJson(registryPath, installed);
  setEnabled(id, false);
  process.exit(0);
}

if (verb === 'list') {
  const installed = registry();
  const current = settings();
  const list = Object.entries(installed.plugins).flatMap(([id, records]) => records.map((record) => ({
    id,
    enabled: Boolean(current.enabledPlugins && current.enabledPlugins[id]),
    installPath: record.installPath,
    version: record.version,
    scope: record.scope,
  })));
  process.stdout.write(`${JSON.stringify(list, null, 2)}\n`);
  process.exit(0);
}

fail(`unsupported command: ${args.join(' ')}`);
