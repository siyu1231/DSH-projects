// Regular plugin suite only: the optional, unmigrated legacy device bridge tests stay explicit.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../plugin');
export const LEGACY_DEVICE_TESTS = new Set(['device-bridge.test.mjs', 'device-driver.test.mjs']);
export function unitTestFiles(testDir = path.join(pluginRoot, 'test')) {
  return fs.readdirSync(testDir).filter(name => name.endsWith('.test.mjs') && !LEGACY_DEVICE_TESTS.has(name)).sort().map(name => `test/${name}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const files = unitTestFiles();
  if (!files.length) throw new Error('No regular plugin tests found');
  const result = spawnSync(process.execPath, ['--experimental-sqlite', '--import', './test/setup.mjs', '--test', ...files], { cwd: pluginRoot, stdio: 'inherit' });
  if (result.error) throw result.error;
  process.exit(result.status ?? 1);
}
