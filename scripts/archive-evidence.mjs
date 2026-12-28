#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { archiveRetainedRun } from './lib/evidence-archive.mjs';
import { OWNED_NAME_PATTERN } from './lib/cleanup.mjs';
import { RUN_ID_PATTERN } from './verify/lib/safety.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const USAGE = [
  'Usage: node scripts/archive-evidence.mjs <run-id> [--worktree <name>] [--to <archive-name>]',
  '',
  'Copies a retained run into .verify/archives/<archive-name>/ (default: the run id).',
  'The original run directory is never modified or deleted. Excludes regenerable installs,',
  'caches, temp data, browser profiles and node_modules; refuses to follow links.',
  'Writes archive-manifest.json with the SHA-256 and byte size of every archived file.',
  '',
  '  --worktree <name>  read .worktrees/<name>/.verify/runs/<run-id> instead of main .verify/runs',
  '  --to <name>        archive name; existing archives are never overwritten',
  '  -h, --help         show this help',
  '',
  'After inspecting the archive, explicitly delete the original with cleanup.mjs run <run-id>.',
].join('\n');

function parse(argv) {
  let runId = null; let worktree = null; let to = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--worktree' || arg === '--to') {
      const value = argv[i + 1];
      if (value == null || value.startsWith('-')) throw new Error(`${arg} needs a value`);
      if (arg === '--worktree') { if (worktree != null) throw new Error('duplicate --worktree'); worktree = value; }
      else { if (to != null) throw new Error('duplicate --to'); to = value; }
      i += 1;
    } else if (arg.startsWith('-')) throw new Error(`unknown option ${arg}`);
    else if (runId == null) runId = arg;
    else throw new Error(`unexpected argument ${arg}`);
  }
  if (runId == null) throw new Error('missing run id');
  if (!RUN_ID_PATTERN.test(runId)) throw new Error(`invalid run id ${JSON.stringify(runId)}`);
  if (worktree != null && !OWNED_NAME_PATTERN.test(worktree)) throw new Error(`invalid worktree name ${JSON.stringify(worktree)}`);
  if (to != null && !OWNED_NAME_PATTERN.test(to)) throw new Error(`invalid archive name ${JSON.stringify(to)}`);
  return { runId, worktree, to };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  if (argv.includes('-h') || argv.includes('--help')) { process.stdout.write(USAGE + '\n'); process.exitCode = 0; }
  else {
    try {
      const { runId, worktree, to } = parse(argv);
      const result = archiveRetainedRun({ repoRoot: REPO_ROOT, runId, worktree, destinationName: to ?? runId });
      process.stdout.write(`archived run ${runId} -> ${result.manifest.destination}: ${result.manifest.fileCount} files, ${result.manifest.totalBytes} bytes; manifest ${path.relative(REPO_ROOT, result.manifestPath)}; original retained\n`);
      process.exitCode = 0;
    } catch (error) {
      process.stderr.write(`archive-evidence refused: ${error.message}\n`);
      process.exitCode = 1;
    }
  }
}
