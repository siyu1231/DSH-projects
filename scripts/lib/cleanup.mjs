// Safe, explicit cleanup of repository-owned regenerable data.
// The CLI only removes targets proven to be direct, real children of fixed
// repository roots. Links/junctions are refused, never followed. Git is only
// used to inspect worktrees and prune metadata after an exact fs.rmSync.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { RUN_ID_PATTERN, resolveOwnedRunDir } from '../verify/lib/safety.mjs';

export const OWNED_NAME_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,62}[A-Za-z0-9])?$/;

function assertRealDirectory(target, label) {
  let stat;
  try { stat = fs.lstatSync(target); } catch (error) { throw new Error(`${label} is not accessible: ${error.message}`); }
  if (stat.isSymbolicLink()) throw new Error(`${label} is a symlink or junction; refusing to continue`);
  if (!stat.isDirectory()) throw new Error(`${label} is not a directory`);
}

function samePath(a, b) {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** Resolve an existing direct child directory of root after proving both are real. */
export function resolveOwnedChild(root, name, label, pattern = OWNED_NAME_PATTERN) {
  if (typeof name !== 'string' || !pattern.test(name)) throw new Error(`refusing ${label} name ${JSON.stringify(name)}`);
  const rootDir = path.resolve(root);
  assertRealDirectory(rootDir, `${label} root`);
  const candidate = path.join(rootDir, name);
  if (path.dirname(candidate) !== rootDir) throw new Error(`${label} ${candidate} escapes ${rootDir}`);
  assertRealDirectory(candidate, `${label} ${name}`);
  const realRoot = fs.realpathSync.native(rootDir);
  const realCandidate = fs.realpathSync.native(candidate);
  if (!samePath(realCandidate, path.join(realRoot, name))) throw new Error(`resolved ${label} ${realCandidate} is not the direct child ${name} of ${realRoot}`);
  return { candidate, realRoot, realPath: realCandidate };
}

export function removeOwnedChild(root, name, label, pattern = OWNED_NAME_PATTERN) {
  const info = resolveOwnedChild(root, name, label, pattern);
  fs.rmSync(info.realPath, { recursive: true, force: false });
  return info;
}

/** Resolve the retained run data root for the main tree or a named worktree. */
export function resolveVerifyRoot(repoRoot, worktree = null) {
  assertRealDirectory(repoRoot, 'repository root');
  const realRepo = fs.realpathSync.native(repoRoot);
  if (worktree == null) {
    const verifyRoot = path.join(realRepo, '.verify');
    assertRealDirectory(verifyRoot, 'verify root');
    return { verifyRoot, worktree: null };
  }
  const worktreesRoot = resolveOwnedChild(realRepo, '.worktrees', 'worktrees root', /^\.worktrees$/).realPath;
  const worktreeInfo = resolveOwnedChild(worktreesRoot, worktree, 'worktree');
  const verifyRoot = resolveOwnedChild(worktreeInfo.realPath, '.verify', 'worktree verify root', /^\.verify$/).realPath;
  return { verifyRoot, worktree: worktreeInfo.realPath };
}

export function resolveArchiveRoot(repoRoot) {
  assertRealDirectory(repoRoot, 'repository root');
  const verifyRoot = path.join(fs.realpathSync.native(repoRoot), '.verify');
  assertRealDirectory(verifyRoot, 'verify root');
  return resolveOwnedChild(verifyRoot, 'archives', 'archives root').realPath;
}

function git(repoRoot, args, label) {
  const result = spawnSync('git', ['-C', repoRoot, ...args], { encoding: 'utf8', windowsHide: true });
  if (result.error) throw new Error(`${label}: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`${label}: ${(result.stderr || result.stdout || '').trim() || 'git exited ' + result.status}`);
  return result.stdout;
}

function registeredWorktreePaths(repoRoot) {
  const output = git(repoRoot, ['worktree', 'list', '--porcelain'], 'cannot inspect registered worktrees');
  return output.split(/\r?\n/).filter((line) => line.startsWith('worktree ')).map((line) => fs.realpathSync.native(line.slice('worktree '.length)));
}

export function removeOwnedWorktree(repoRoot, name) {
  assertRealDirectory(repoRoot, 'repository root');
  const realRepo = fs.realpathSync.native(repoRoot);
  const worktreesRoot = resolveOwnedChild(realRepo, '.worktrees', 'worktrees root', /^\.worktrees$/).realPath;
  const info = resolveOwnedChild(worktreesRoot, name, 'worktree');
  if (samePath(info.realPath, realRepo)) throw new Error('refusing to remove the main working tree');
  if (!registeredWorktreePaths(realRepo).some((p) => samePath(p, info.realPath))) throw new Error(`${name} is not a registered git worktree`);
  const evidence = path.join(info.realPath, '.verify');
  try {
    assertRealDirectory(evidence, 'worktree evidence');
    throw new Error(`worktree still contains retained .verify evidence; archive it, then run "cleanup.mjs evidence ${name}" first`);
  } catch (error) {
    if (!/is not accessible/.test(error.message)) throw error;
  }
  const status = git(info.realPath, ['status', '--porcelain', '--untracked-files=normal'], 'cannot inspect worktree status').trim();
  if (status) throw new Error(`worktree ${name} has tracked or untracked changes; refusing to delete:\n${status}`);
  fs.rmSync(info.realPath, { recursive: true, force: false });
  git(realRepo, ['worktree', 'prune'], 'worktree files removed but git metadata prune failed');
  return info;
}

/** Human-readable removal plan, also useful to tests and docs. */
export function describeOwnedTarget(repoRoot, argv) {
  const [command, name, ...rest] = argv;
  if (command === 'run') {
    if (!RUN_ID_PATTERN.test(name ?? '')) throw new Error('run expects one valid run id');
    let worktree = null;
    if (rest.length) {
      if (rest.length !== 2 || rest[0] !== '--worktree' || !OWNED_NAME_PATTERN.test(rest[1])) throw new Error('run only accepts optional --worktree <name>');
      worktree = rest[1];
    }
    const { verifyRoot } = resolveVerifyRoot(repoRoot, worktree);
    const info = resolveOwnedRunDir(verifyRoot, name);
    return { command, name, worktree, realPath: info.realRunDir, label: 'run directory' };
  }
  if (rest.length) throw new Error(`${command} expects exactly one name`);
  if (command === 'worktree' || command === 'evidence') {
    assertRealDirectory(repoRoot, 'repository root');
    const root = resolveOwnedChild(repoRoot, '.worktrees', 'worktrees root', /^\.worktrees$/).realPath;
    if (command === 'worktree') {
      // Describe only; removeOwnedWorktree repeats every guard and checks git state.
      return { command, name, realPath: resolveOwnedChild(root, name, 'worktree').realPath, label: 'worktree' };
    }
    const worktree = resolveOwnedChild(root, name, 'worktree');
    const evidence = resolveOwnedChild(worktree.realPath, '.verify', 'worktree evidence', /^\.verify$/);
    return { command, name, realPath: evidence.realPath, label: 'worktree evidence directory' };
  }
  if (command === 'archive' || command === 'temp') {
    assertRealDirectory(repoRoot, 'repository root');
    const root = resolveOwnedChild(repoRoot, '.verify', 'verify root', /^\.verify$/).realPath;
    if (command === 'archive') {
      const archives = resolveOwnedChild(root, 'archives', 'archives root');
      const target = resolveOwnedChild(archives.realPath, name, 'archive');
      return { command, name, realPath: target.realPath, label: 'evidence archive' };
    }
    const scratch = resolveOwnedChild(root, 'scratch', 'scratch root');
    const target = resolveOwnedChild(scratch.realPath, name, 'temp entry');
    return { command, name, realPath: target.realPath, label: 'scratch entry' };
  }
  throw new Error(`unknown cleanup target ${JSON.stringify(command)}: expected run, worktree, evidence, archive or temp`);
}
