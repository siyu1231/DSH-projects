#!/usr/bin/env node
// The single explicit cleanup entry for repository-owned regenerable data.
// Deletion is always fs.rmSync on a validated real direct child; never a shell.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describeOwnedTarget, removeOwnedChild, removeOwnedWorktree, resolveVerifyRoot } from './lib/cleanup.mjs';
import { removeRunDir } from './verify/lib/safety.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const USAGE = [
  'Usage: node scripts/cleanup.mjs <target> [options]',
  '',
  'Explicitly deletes one owned, regenerable directory after realpath + lstat checks.',
  'Nothing runs automatically and retained run data is never the default.',
  '',
  'Targets:',
  '  run <run-id> [--worktree <name>]   .verify/runs/<run-id> (or a named worktree\'s retained run)',
  '  worktree <name>                    clean registered worktree .worktrees/<name>; refuses retained evidence or changes',
  '  evidence <worktree-name>           legacy evidence directory .worktrees/<name>/.verify only',
  '  archive <name>                     one archived evidence directory .verify/archives/<name>',
  '  temp <name>                        one scratch directory .verify/scratch/<name>',
  '',
  'Run ids must match YYYYMMDDTHHmmss-<8 lowercase hex>; names are plain [A-Za-z0-9._-].',
  'Symlinks/junctions anywhere on the owned chain, path escapes and dirty worktrees are refused.',
  'worktree removal uses read-only git inspection and metadata prune; files are removed by fs.rmSync.',
  'Containers/images/volumes are never touched by this tool.',
  '',
  'Options:',
  '  -h, --help   show this help',
  '',
  'Typical evidence flow: archive-evidence <run-id> then optionally cleanup run <run-id>.',
].join('\n');

export function runCleanupCli(argv) {
  if (argv.includes('-h') || argv.includes('--help')) { process.stdout.write(USAGE + '\n'); return 0; }
  if (argv.length === 0) { process.stderr.write(`cleanup: missing target\n${USAGE}\n`); return 2; }
  try {
    const plan = describeOwnedTarget(REPO_ROOT, argv);
    let removed;
    if (plan.command === 'run') {
      if (plan.worktree) {
        const { verifyRoot } = resolveVerifyRoot(REPO_ROOT, plan.worktree);
        removed = removeRunDir(verifyRoot, plan.name).realRunDir;
      } else {
        removed = removeRunDir(path.join(REPO_ROOT, '.verify'), plan.name).realRunDir;
      }
    } else if (plan.command === 'worktree') {
      removed = removeOwnedWorktree(REPO_ROOT, plan.name).realPath;
    } else if (plan.command === 'evidence') {
      // resolveVerifyRoot validated the worktree; remove only its .verify child.
      const { verifyRoot } = resolveVerifyRoot(REPO_ROOT, plan.name);
      removed = removeOwnedChild(path.dirname(verifyRoot), '.verify', 'worktree evidence', /^\.verify$/).realPath;
    } else if (plan.command === 'archive') {
      const verifyRoot = path.join(REPO_ROOT, '.verify');
      const archivesRoot = path.join(verifyRoot, 'archives');
      removed = removeOwnedChild(archivesRoot, plan.name, 'archive').realPath;
    } else {
      removed = removeOwnedChild(path.join(REPO_ROOT, '.verify', 'scratch'), plan.name, 'temp entry').realPath;
    }
    process.stdout.write(`removed ${plan.label}: ${removed}; containers/images untouched\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`cleanup refused: ${error.message}\n`);
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = runCleanupCli(process.argv.slice(2));
}
