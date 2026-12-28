// Copy retained run evidence into a reviewable archive while keeping the original.
// Regenerable installs, caches, browser profiles and links are excluded; every
// copied regular file is recorded with size and SHA-256 in a manifest.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { OWNED_NAME_PATTERN, resolveVerifyRoot } from './cleanup.mjs';
import { RUN_ID_PATTERN, resolveOwnedRunDir } from '../verify/lib/safety.mjs';

export const EXCLUDED_TOP_LEVEL = new Set(['install', 'npm-cache', 'pnpm-store', 'tmp']);
export const EXCLUDED_ANYWHERE = new Set(['node_modules']);
const posix = (relative) => relative.split(path.sep).join('/');

function isExcludedTopLevel(name) {
  return EXCLUDED_TOP_LEVEL.has(name) || name === 'browser' || name.startsWith('browser-');
}

function assertRealDirectory(target, label) {
  let stat;
  try { stat = fs.lstatSync(target); } catch (error) { throw new Error(`${label} is not accessible: ${error.message}`); }
  if (stat.isSymbolicLink()) throw new Error(`${label} is a symlink or junction; refusing to continue`);
  if (!stat.isDirectory()) throw new Error(`${label} is not a directory`);
}

function ensureArchiveRoot(repoRoot) {
  assertRealDirectory(repoRoot, 'repository root');
  const realRepo = fs.realpathSync.native(repoRoot);
  const archiveRoot = path.join(realRepo, '.verify', 'archives');
  let cursor = realRepo;
  for (const [name, label] of [['.verify', 'verify root'], ['archives', 'archives root']]) {
    cursor = path.join(cursor, name);
    let stat;
    try { stat = fs.lstatSync(cursor); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      fs.mkdirSync(cursor);
      stat = fs.lstatSync(cursor);
    }
    if (stat.isSymbolicLink()) throw new Error(`${label} is a symlink or junction; refusing to continue`);
    if (!stat.isDirectory()) throw new Error(`${label} is not a directory`);
    if (fs.realpathSync.native(cursor) !== cursor) throw new Error(`${label} resolves outside its expected path`);
  }
  return archiveRoot;
}

function sha256(file) {
  const hash = createHash('sha256');
  hash.update(fs.readFileSync(file));
  return hash.digest('hex');
}

function copyTree(sourceRoot, destinationRoot, state, relative = '') {
  const sourceDir = relative ? path.join(sourceRoot, relative) : sourceRoot;
  const entries = fs.readdirSync(sourceDir).sort((a, b) => a.localeCompare(b));
  for (const name of entries) {
    const childRelative = relative ? path.join(relative, name) : name;
    const source = path.join(sourceDir, name);
    const destination = path.join(destinationRoot, childRelative);
    const stat = fs.lstatSync(source);
    if (stat.isSymbolicLink()) { state.skippedLinks.push(posix(childRelative)); continue; }
    if (stat.isDirectory()) {
      if ((!relative && isExcludedTopLevel(name)) || EXCLUDED_ANYWHERE.has(name)) { state.skippedRegenerable.push(posix(childRelative)); continue; }
      fs.mkdirSync(destination);
      copyTree(sourceRoot, destinationRoot, state, childRelative);
      continue;
    }
    if (!stat.isFile()) throw new Error(`unsupported filesystem entry ${posix(childRelative)}; refusing archive`);
    fs.copyFileSync(source, destination, fs.constants.COPYFILE_EXCL);
    const copied = fs.lstatSync(destination);
    state.files.push({ path: posix(childRelative), bytes: copied.size, sha256: sha256(destination) });
    state.totalBytes += copied.size;
  }
}

/** Archive one retained run into .verify/archives/<destinationName>. Original untouched. */
export function archiveRetainedRun({
  repoRoot,
  runId,
  worktree = null,
  destinationName = runId,
  now = () => new Date(),
}) {
  if (!RUN_ID_PATTERN.test(runId ?? '')) throw new Error(`invalid run id ${JSON.stringify(runId)}`);
  if (!OWNED_NAME_PATTERN.test(destinationName ?? '')) throw new Error(`invalid archive name ${JSON.stringify(destinationName)}`);
  const verify = resolveVerifyRoot(repoRoot, worktree);
  const source = resolveOwnedRunDir(verify.verifyRoot, runId);
  const recordFile = path.join(source.realRunDir, 'run.json');
  let recordStat;
  try { recordStat = fs.lstatSync(recordFile); } catch (error) { throw new Error(`retained run has no run.json: ${error.message}`); }
  if (!recordStat.isFile() || recordStat.isSymbolicLink()) throw new Error('retained run.json must be a regular file');
  const archiveRoot = ensureArchiveRoot(repoRoot);
  const destinationRoot = path.join(archiveRoot, destinationName);
  let alreadyExists = true;
  try { fs.lstatSync(destinationRoot); } catch (error) { if (error.code === 'ENOENT') alreadyExists = false; else throw error; }
  if (alreadyExists) throw new Error(`archive destination already exists: ${destinationRoot}; choose another --to name`);
  fs.mkdirSync(destinationRoot);
  const state = { files: [], totalBytes: 0, skippedLinks: [], skippedRegenerable: [] };
  copyTree(source.realRunDir, destinationRoot, state);
  state.files.sort((a, b) => a.path.localeCompare(b.path));
  const manifest = {
    schema: 'mira.evidence-archive/v1',
    createdAt: now().toISOString(),
    sourceRunId: runId,
    source: worktree == null
      ? { kind: 'main', runDir: '.verify/runs/' + runId }
      : { kind: 'worktree', name: worktree, runDir: '.worktrees/' + worktree + '/.verify/runs/' + runId },
    destination: '.verify/archives/' + destinationName,
    originalRetained: true,
    excludedTopLevel: ['install', 'npm-cache', 'pnpm-store', 'tmp', 'browser', 'browser-*'],
    excludedDirectories: ['node_modules'],
    skippedRegenerable: state.skippedRegenerable,
    skippedLinks: state.skippedLinks,
    fileCount: state.files.length,
    totalBytes: state.totalBytes,
    files: state.files,
  };
  const manifestPath = path.join(destinationRoot, 'archive-manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
  return { destinationRoot, manifestPath, manifest };
}
