import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { archiveRetainedRun } from '../lib/evidence-archive.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..');
const RUN_ID = '20261231T235959-deadbeef';
const NAMES = ['lib/cleanup.mjs', 'lib/evidence-archive.mjs', 'cleanup.mjs', 'archive-evidence.mjs', 'verify/cleanup.mjs', 'verify/lib/safety.mjs'];

function makeTempRepo(t, { git = false } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'mira-guardrails-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const relative of NAMES) {
    const destination = path.join(root, 'scripts', relative);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, 'scripts', relative), destination);
  }
  fs.mkdirSync(path.join(root, '.verify', 'runs'), { recursive: true });
  if (git) {
    fs.writeFileSync(path.join(root, '.gitignore'), '.verify/\n.worktrees/\nnode_modules/\nscratch-file\n');
    fs.writeFileSync(path.join(root, 'tracked.txt'), 'base\n');
    for (const args of [['init', '-q'], ['config', 'user.email', 'test@example.invalid'], ['config', 'user.name', 'Test'], ['add', '.'], ['commit', '-q', '-m', 'fixture']]) {
      const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr || result.stdout);
    }
  }
  return root;
}

function run(root, script, args) {
  return spawnSync(process.execPath, [path.join(root, 'scripts', script), ...args], { cwd: root, encoding: 'utf8' });
}

function makeRun(root, runId = RUN_ID) {
  const runDir = path.join(root, '.verify', 'runs', runId);
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, 'run.json'), JSON.stringify({ status: 'passed', steps: [] }) + '\n');
  return runDir;
}

test('cleanup run removes only that run and keeps sibling evidence', (t) => {
  const root = makeTempRepo(t);
  const runDir = makeRun(root);
  const sibling = makeRun(root, '20261231T235958-cafebabe');
  fs.writeFileSync(path.join(sibling, 'keep.txt'), 'keep');
  const result = run(root, 'cleanup.mjs', ['run', RUN_ID]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /removed run directory/);
  assert.equal(fs.existsSync(runDir), false);
  assert.equal(fs.readFileSync(path.join(sibling, 'keep.txt'), 'utf8'), 'keep');
});

test('cleanup refuses traversal, linked roots and missing targets without touching the link target', (t) => {
  const root = makeTempRepo(t);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'mira-outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.writeFileSync(path.join(outside, 'precious.txt'), 'precious');
  const missing = run(root, 'cleanup.mjs', ['archive', 'missing']);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /not accessible/);
  fs.symlinkSync(outside, path.join(root, '.verify', 'archives'), 'junction');
  const linked = run(root, 'cleanup.mjs', ['archive', 'precious']);
  assert.equal(linked.status, 1);
  assert.match(linked.stderr, /cleanup refused/);
  assert.equal(fs.readFileSync(path.join(outside, 'precious.txt'), 'utf8'), 'precious');
  const traversal = run(root, 'cleanup.mjs', ['run', '../outside']);
  assert.equal(traversal.status, 1);
  assert.match(traversal.stderr, /cleanup refused/);
});

test('cleanup temp and worktree evidence stay under the owned scratch/evidence roots', (t) => {
  const root = makeTempRepo(t);
  fs.mkdirSync(path.join(root, '.verify', 'scratch', 'scratch-a', 'nested'), { recursive: true });
  fs.writeFileSync(path.join(root, '.verify', 'scratch', 'scratch-a', 'nested', 'x.txt'), 'x');
  fs.mkdirSync(path.join(root, '.verify', 'scratch', 'keep-me'), { recursive: true });
  assert.equal(run(root, 'cleanup.mjs', ['temp', 'scratch-a']).status, 0);
  assert.equal(fs.existsSync(path.join(root, '.verify', 'scratch', 'scratch-a')), false);
  assert.equal(fs.existsSync(path.join(root, '.verify', 'scratch', 'keep-me')), true);
  fs.mkdirSync(path.join(root, '.worktrees', 'old-run', '.verify', 'runs'), { recursive: true });
  fs.writeFileSync(path.join(root, '.worktrees', 'old-run', '.verify', 'runs', 'keep'), 'evidence');
  const evidence = run(root, 'cleanup.mjs', ['evidence', 'old-run']);
  assert.equal(evidence.status, 0, evidence.stderr);
  assert.equal(fs.existsSync(path.join(root, '.worktrees', 'old-run', '.verify')), false);
  assert.equal(fs.existsSync(path.join(root, '.worktrees', 'old-run')), true);
});

test('archive keeps evidence, writes hashes, excludes regenerable data and refuses overwrite', (t) => {
  const root = makeTempRepo(t);
  const runDir = makeRun(root);
  const allowed = {
    'logs/a.log': 'hello log\n',
    'evidence/screen.bin': Buffer.from([0, 1, 2, 255, 10]),
    'dsh-home/data.json': '{"sessions":1}\n',
  };
  for (const [relative, contents] of Object.entries(allowed)) {
    fs.mkdirSync(path.dirname(path.join(runDir, relative)), { recursive: true });
    fs.writeFileSync(path.join(runDir, relative), contents);
  }
  fs.writeFileSync(path.join(runDir, 'run.json'), '{"status":"passed","steps":[1]}\n');
  allowed['run.json'] = '{"status":"passed","steps":[1]}\n';
  const excludedPaths = [
    'install/huge.js', 'npm-cache/a', 'pnpm-store/b', 'tmp/c', 'browser-x/profile', 'browser/profile',
    'dsh-home/profiles/web/node_modules/pkg/index.js',
  ];
  for (const relative of excludedPaths) {
    fs.mkdirSync(path.dirname(path.join(runDir, relative)), { recursive: true });
    fs.writeFileSync(path.join(runDir, relative), 'regenerable');
  }
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'mira-archive-outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'not evidence');
  fs.symlinkSync(outside, path.join(runDir, 'linked-dir'), 'junction');
  const result = archiveRetainedRun({ repoRoot: root, runId: RUN_ID, now: () => new Date('2026-01-01T00:00:00.000Z') });
  assert.equal(result.manifest.schema, 'mira.evidence-archive/v1');
  assert.equal(result.manifest.originalRetained, true);
  assert.equal(result.manifest.sourceRunId, RUN_ID);
  assert.equal(result.manifest.createdAt, '2026-01-01T00:00:00.000Z');
  assert.equal(result.manifest.destination, '.verify/archives/' + RUN_ID);
  assert.equal(result.manifest.fileCount, Object.keys(allowed).length);
  assert.equal(result.manifest.totalBytes, Object.values(allowed).reduce((sum, value) => sum + Buffer.byteLength(value), 0));
  for (const [relative, contents] of Object.entries(allowed)) {
    const archived = path.join(result.destinationRoot, relative);
    assert.deepEqual(fs.readFileSync(archived), Buffer.isBuffer(contents) ? contents : Buffer.from(contents));
    const entry = result.manifest.files.find((item) => item.path === relative);
    assert.ok(entry, relative + ' has a manifest entry');
    assert.equal(entry.bytes, Buffer.byteLength(contents));
    assert.equal(entry.sha256, createHash('sha256').update(contents).digest('hex'));
    assert.equal(fs.existsSync(path.join(runDir, relative)), true, 'original retained');
  }
  for (const relative of excludedPaths) {
    assert.equal(fs.existsSync(path.join(result.destinationRoot, relative)), false, relative + ' excluded');
    assert.equal(fs.existsSync(path.join(runDir, relative)), true, 'source only');
  }
  assert.equal(fs.existsSync(path.join(result.destinationRoot, 'linked-dir')), false);
  assert.deepEqual(result.manifest.skippedLinks, ['linked-dir']);
  assert.ok(result.manifest.skippedRegenerable.includes('install'));
  assert.ok(result.manifest.skippedRegenerable.includes('dsh-home/profiles/web/node_modules'));
  assert.equal(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8'), 'not evidence');
  const saved = JSON.parse(fs.readFileSync(result.manifestPath, 'utf8'));
  assert.equal(saved.files.length, saved.fileCount);
  assert.throws(() => archiveRetainedRun({ repoRoot: root, runId: RUN_ID }), /already exists/);
  assert.equal(fs.existsSync(path.join(runDir, 'evidence', 'screen.bin')), true);
});

test('archive CLI reads worktree evidence and creates a named archive; bad options fail closed', (t) => {
  const root = makeTempRepo(t);
  const wtRun = path.join(root, '.worktrees', 'feature-x', '.verify', 'runs', RUN_ID);
  fs.mkdirSync(wtRun, { recursive: true });
  fs.writeFileSync(path.join(wtRun, 'run.json'), '{"status":"failed"}\n');
  fs.writeFileSync(path.join(wtRun, 'note.txt'), 'retained');
  const result = run(root, 'archive-evidence.mjs', [RUN_ID, '--worktree', 'feature-x', '--to', 'archive-one']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /archived run/);
  assert.match(result.stdout, /original retained/);
  const manifest = JSON.parse(fs.readFileSync(path.join(root, '.verify', 'archives', 'archive-one', 'archive-manifest.json'), 'utf8'));
  assert.equal(manifest.source.kind, 'worktree');
  assert.equal(manifest.source.name, 'feature-x');
  assert.equal(manifest.files.find((f) => f.path === 'note.txt').sha256, createHash('sha256').update('retained').digest('hex'));
  assert.equal(run(root, 'archive-evidence.mjs', []).status, 1);
  assert.equal(run(root, 'archive-evidence.mjs', [RUN_ID, '--to', '../escape']).status, 1);
  assert.equal(fs.existsSync(path.join(wtRun, 'note.txt')), true);
});

test('cleanup worktree refuses dirty trees and retained evidence, then removes a clean worktree without deleting its branch', (t) => {
  const root = makeTempRepo(t, { git: true });
  const added = spawnSync('git', ['-C', root, 'worktree', 'add', '-q', '-b', 'fixture-wt', '.worktrees/wt-a'], { encoding: 'utf8' });
  assert.equal(added.status, 0, added.stderr || added.stdout);
  const wt = path.join(root, '.worktrees', 'wt-a');
  fs.writeFileSync(path.join(wt, 'dirty.txt'), 'uncommitted');
  const dirty = run(root, 'cleanup.mjs', ['worktree', 'wt-a']);
  assert.equal(dirty.status, 1);
  assert.match(dirty.stderr, /tracked or untracked changes/);
  assert.equal(fs.existsSync(path.join(wt, 'dirty.txt')), true);
  fs.rmSync(path.join(wt, 'dirty.txt'));
  fs.mkdirSync(path.join(wt, '.verify'), { recursive: true });
  fs.writeFileSync(path.join(wt, '.verify', 'keep.json'), '{}');
  const evidence = run(root, 'cleanup.mjs', ['worktree', 'wt-a']);
  assert.equal(evidence.status, 1);
  assert.match(evidence.stderr, /retained \.verify evidence/);
  assert.equal(fs.existsSync(path.join(wt, '.verify', 'keep.json')), true);
  assert.equal(run(root, 'cleanup.mjs', ['evidence', 'wt-a']).status, 0);
  const removed = run(root, 'cleanup.mjs', ['worktree', 'wt-a']);
  assert.equal(removed.status, 0, removed.stderr);
  assert.equal(fs.existsSync(wt), false);
  const branch = spawnSync('git', ['-C', root, 'branch', '--list', 'fixture-wt'], { encoding: 'utf8' });
  assert.match(branch.stdout, /fixture-wt/);
  const list = spawnSync('git', ['-C', root, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' });
  assert.equal(list.stdout.includes('wt-a'), false);
});
