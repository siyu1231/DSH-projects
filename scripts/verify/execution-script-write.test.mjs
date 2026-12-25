import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeScript } from './lib/execution-scenario.mjs';

function tempScript(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mira-t12-script-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'stub-script.json');
}

function errno(code) {
  const error = new Error(code + ': simulated Windows file lock');
  error.code = code;
  return error;
}

test('writeScript retries a briefly locked control file without rewriting or dropping the tmp file', (t) => {
  const target = tempScript(t);
  const tmp = target + '.tmp';
  fs.writeFileSync(target, 'old script');
  const original = fs.renameSync;
  t.after(() => { fs.renameSync = original; });
  let calls = 0;
  fs.renameSync = (from, to) => {
    calls += 1;
    assert.equal(from, tmp);
    assert.equal(to, target);
    assert.equal(fs.readFileSync(from, 'utf8'), JSON.stringify({ rules: [{ id: 'fast' }] }, null, 2) + '\n');
    assert.equal(fs.readFileSync(to, 'utf8'), 'old script');
    if (calls <= 3) throw errno(['EPERM', 'EBUSY', 'EACCES'][calls - 1]);
    return original(from, to);
  };
  writeScript(target, { rules: [{ id: 'fast' }] });
  assert.equal(calls, 4);
  assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), { rules: [{ id: 'fast' }] });
  assert.equal(fs.existsSync(tmp), false);
});

test('writeScript gives up after bounded transient retries and keeps the tmp file for diagnosis', (t) => {
  const target = tempScript(t);
  const tmp = target + '.tmp';
  fs.writeFileSync(target, 'old script');
  const original = fs.renameSync;
  t.after(() => { fs.renameSync = original; });
  let calls = 0;
  fs.renameSync = () => { calls += 1; throw errno('EPERM'); };
  assert.throws(() => writeScript(target, { rules: [] }), (error) => error.code === 'EPERM');
  assert.equal(calls, 8);
  assert.equal(fs.readFileSync(target, 'utf8'), 'old script');
  assert.deepEqual(JSON.parse(fs.readFileSync(tmp, 'utf8')), { rules: [] });
});

test('writeScript does not retry a non-transient rename error', (t) => {
  const target = tempScript(t);
  const original = fs.renameSync;
  t.after(() => { fs.renameSync = original; });
  let calls = 0;
  fs.renameSync = () => { calls += 1; throw errno('ENOENT'); };
  assert.throws(() => writeScript(target, { rules: [] }), (error) => error.code === 'ENOENT');
  assert.equal(calls, 1);
  assert.equal(fs.existsSync(target), false);
  assert.equal(fs.existsSync(target + '.tmp'), true);
});
