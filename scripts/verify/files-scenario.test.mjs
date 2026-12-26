// Pure regression checks for the ticket #9 files evidence helpers; no browser or Docker.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EXEC } from './lib/execution-scenario.mjs';
import { itemsFromState, sameFilesAfterRefresh, assertAllChecksPassed } from './lib/files-scenario.mjs';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

function makeFilesInput(t) {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mira-t9-files-'));
  t.after(() => fs.rmSync(runDir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(runDir, 'fixtures', 'files'), { recursive: true });
  const imageBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
  const noteBytes = Buffer.from('# T9 upload note\n\nMIRA_T9_UPLOAD_NOTE_OK\n', 'utf8');
  fs.writeFileSync(path.join(runDir, 'fixtures', 'files', 'pixel-check.png'), imageBytes);
  fs.writeFileSync(path.join(runDir, 'fixtures', 'files', 'upload-notes.md'), noteBytes);
  const uploads = [
    { key: 'image', name: 'pixel-check.png', path: 'uploads/2026-12-26/ad1e7960-pixel-check.png', fileId: 'f_image', revision: 1, sha256: sha(imageBytes), mime: 'image/png' },
    { key: 'note', name: 'upload-notes.md', path: 'uploads/2026-12-26/d8d87ecf-upload-notes.md', fileId: 'f_note', revision: 1, sha256: sha(noteBytes), mime: 'text/markdown' },
  ];
  const deliverables = [
    ['report', EXEC.report, 'f_report'],
    ['summary', EXEC.summary, 'f_summary'],
    ['afterRestart', EXEC.after, 'f_after'],
  ].map(([key, spec, id]) => ({ id, path: spec.path, revision: 1, sha256: sha(Buffer.from(spec.body, 'utf8')) }));
  const files = deliverables.concat(uploads.map((u) => ({ id: u.fileId, path: u.path, revision: u.revision, sha256: u.sha256 })));
  return { runDir, uploads, files };
}

test('upload items keep their actual dated project paths and strict identity fields', (t) => {
  const { runDir, uploads, files } = makeFilesInput(t);
  const items = itemsFromState({ uploads }, { files }, runDir);
  assert.equal(items.length, 5);
  for (const u of uploads) {
    const item = items.find((it) => it.key === u.key);
    assert.equal(item.path, u.path);
    assert.notEqual(item.path, item.dir + '/' + item.name);
    assert.equal(item.dir, 'uploads');
    assert.equal(item.fileId, u.fileId);
    assert.equal(item.revision, u.revision);
    assert.equal(item.sha256, u.sha256);
    assert.equal(item.bytes.length, fs.statSync(path.join(runDir, 'fixtures', 'files', u.name)).size);
  }
  const missing = { files: files.filter((f) => f.path !== uploads[0].path) };
  assert.throws(() => itemsFromState({ uploads }, missing, runDir), /registered upload missing from project state/);
});

test('refresh compares ids, revisions and hashes using the real upload path', (t) => {
  const { runDir, uploads, files } = makeFilesInput(t);
  const items = itemsFromState({ uploads }, { files }, runDir);
  const clone = () => files.map((f) => ({ ...f }));
  assert.equal(sameFilesAfterRefresh(clone(), files, items), true);
  const wrongHash = clone(); wrongHash.find((f) => f.path === uploads[0].path).sha256 = '0'.repeat(64);
  assert.equal(sameFilesAfterRefresh(wrongHash, files, items), false);
  const wrongId = clone(); wrongId.find((f) => f.path === uploads[1].path).id = 'f_other';
  assert.equal(sameFilesAfterRefresh(wrongId, files, items), false);
  const wrongRevision = clone(); wrongRevision.find((f) => f.path === uploads[1].path).revision = 2;
  assert.equal(sameFilesAfterRefresh(wrongRevision, files, items), false);
  assert.equal(sameFilesAfterRefresh(clone().slice(1), files, items), false);
  assert.equal(sameFilesAfterRefresh(clone(), [], items), false);
});

test('files stages reject any non-ok, non-boolean or absent check before reporting passed', () => {
  assert.doesNotThrow(() => assertAllChecksPassed([{ name: 'a', ok: true }, { name: 'b', ok: true }]));
  assert.throws(() => assertAllChecksPassed([{ name: 'a', ok: true }, { name: 'refresh.filesUnchanged', ok: false }]), /1 non-ok check\(s\) of 2: refresh\.filesUnchanged/);
  assert.throws(() => assertAllChecksPassed([{ name: 'incomplete', ok: undefined }]), /incomplete/);
  assert.throws(() => assertAllChecksPassed([{ name: 'truthy-string', ok: 'true' }]), /truthy-string/);
  assert.throws(() => assertAllChecksPassed([]), /no checks executed/);
  assert.throws(() => assertAllChecksPassed(null), /no checks executed/);
});
