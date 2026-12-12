'use strict';

/**
 * A throwaway directory under the OS temp dir, removed when the test process
 * exits — for fixtures a test would otherwise have to delete by hand.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const created = [];
process.on('exit', () => {
  for (const dir of created) fs.rmSync(dir, { recursive: true, force: true });
});

/** Make a unique directory named `<prefix><random>` under the OS temp dir. */
module.exports = (prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  created.push(dir);
  return dir;
};
