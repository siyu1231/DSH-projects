import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkSteps, diffBase, nodeSatisfies } from '../check.mjs';
import { LEGACY_DEVICE_TESTS, unitTestFiles } from '../run-plugin-tests.mjs';

test('engine gate accepts only the documented Node releases', () => {
  for (const v of ['v24.22.3', 'v24.99.0', 'v26.13.1', 'v26.14.0', 'v27.0.0']) assert.equal(nodeSatisfies(v), true, v);
  for (const v of ['v22.18.0', 'v24.22.2', 'v24.21.9', 'v25.9.0', 'v26.13.0', 'v26.12.9', 'v16.0.0', 'garbage']) assert.equal(nodeSatisfies(v), false, v);
  assert.throws(() => nodeSatisfies('v24.22.3', '>=20'), /Unsupported NODE_RANGE/);
});

test('diff base follows explicit override, PR base, push parent, or local index', () => {
  assert.equal(diffBase({ CHECK_DIFF_BASE: 'abc123' }), 'abc123');
  assert.equal(diffBase({ GITHUB_BASE_REF: 'main' }), 'origin/main');
  assert.equal(diffBase({ CHECK_DIFF_BASE: 'explicit', GITHUB_BASE_REF: 'main' }), 'explicit');
  assert.equal(diffBase({}), 'HEAD');
});

test('check steps can be selected explicitly and reject typos', () => {
  assert.deepEqual(checkSteps().map(s => s.name), ['lint', 'verify', 'plugin', 'diff']);
  assert.deepEqual(checkSteps(['plugin']).map(s => s.name), ['plugin']);
  assert.deepEqual(checkSteps(['diff', 'verify']).map(s => s.name), ['verify', 'diff']);
  assert.throws(() => checkSteps(['lintt']), /Unknown check step/);
});

test('regular plugin sweep excludes only the two explicit legacy device bridge files', () => {
  assert.deepEqual([...LEGACY_DEVICE_TESTS].sort(), ['device-bridge.test.mjs', 'device-driver.test.mjs']);
  const files = unitTestFiles();
  assert.ok(files.length > 0);
  assert.ok(files.every(f => f.startsWith('test/') && f.endsWith('.test.mjs')));
  for (const legacy of LEGACY_DEVICE_TESTS) assert.ok(!files.includes(`test/${legacy}`));
  assert.deepEqual(files, [...files].sort());
});
