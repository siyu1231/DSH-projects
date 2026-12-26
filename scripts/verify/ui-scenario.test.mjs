// Focused self-test for the helpers shared by the real-Web scenario modules.
// Only temporary directories under os.tmpdir(); no browser, Docker or real profile.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { callPage, waitUntil, prepareRepo, writeScript } from './lib/ui-scenario.mjs';

test('shared UI helpers preserve page calls, polling, repo setup and script writes', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mira-ui-scenario-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const seen = [];
  const page = { evaluate: async (expression) => { seen.push(expression); return 'evaluated'; } };
  assert.equal(await callPage(page, (a, b) => a + b, 1, 'x'), 'evaluated');
  assert.equal(seen[0], '((a, b) => a + b)(1,"x")');

  let calls = 0;
  assert.equal(await waitUntil(async () => (++calls === 3 ? 'ready' : null), 1000, 'helper readiness', 1), 'ready');
  assert.equal(calls, 3);
  await assert.rejects(waitUntil(async () => { throw new Error('not yet'); }, 5, 'timeout check', 1), /timed out after 5 ms waiting for timeout check \(last: "not yet"\)/);

  const commitOf = (repo) => spawnSync('git', ['log', '-1', '--format=%s'], { cwd: repo, encoding: 'utf8' }).stdout.trim();
  const defaultRepo = prepareRepo(root);
  assert.equal(defaultRepo, path.join(root, 't6-repo'));
  assert.equal(fs.readFileSync(path.join(defaultRepo, 'README.md'), 'utf8'), '# T6 execution repository\n\nIsolated git repository for ticket #6.\n');
  assert.equal(commitOf(defaultRepo), 'ticket #6 initial repository');
  const collabRepo = prepareRepo(root, { dirName: 't8-repo', readme: '# T8 custom\n', message: 'ticket #8 initial repository' });
  assert.equal(collabRepo, path.join(root, 't8-repo'));
  assert.equal(fs.readFileSync(path.join(collabRepo, 'README.md'), 'utf8'), '# T8 custom\n');
  assert.equal(commitOf(collabRepo), 'ticket #8 initial repository');

  const scriptPath = path.join(root, 'nested', 'scripts', 'stub.json');
  writeScript(scriptPath, { ticket: 13, rules: [{ id: 'a' }] });
  assert.deepEqual(JSON.parse(fs.readFileSync(scriptPath, 'utf8')), { ticket: 13, rules: [{ id: 'a' }] });
  assert.equal(fs.existsSync(scriptPath + '.tmp'), false);
});
