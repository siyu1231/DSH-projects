#!/usr/bin/env node
// Explicit, narrow cleanup for verification run data. Never runs automatically:
// the lane keeps every run directory. Only one named run directory under the
// fixed repo .verify/runs root can be removed, after resolving the real path
// and rejecting symlinks/junctions anywhere on the chain.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RUN_ID_PATTERN, removeRunDir, resolveOwnedRunDir } from './lib/safety.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..');
const VERIFY_ROOT = path.join(REPO_ROOT, '.verify');
const USAGE = [
  'Usage: node scripts/verify/cleanup.mjs <run-id>',
  '',
  'Deletes exactly one retained run directory: .verify/runs/<run-id>/.',
  'The run id must match YYYYMMDDTHHmmss-<8 lowercase hex>. The command refuses symlinks/junctions',
  'and anything whose resolved absolute path is not a direct child of .verify/runs.',
  'It never deletes containers, images or volumes (the lane already tears down its own).',
  '',
  'Options:',
  '  -h, --help   show this help',
].join('\n');

const args = process.argv.slice(2);
if (args.includes('-h') || args.includes('--help')) {
  process.stdout.write(USAGE + '\n');
  process.exitCode = 0;
} else if (args.length !== 1 || args[0].startsWith('-')) {
  process.stderr.write(`cleanup: expected exactly one run id\n${USAGE}\n`);
  process.exitCode = 2;
} else {
  const runId = args[0];
  try {
    if (!RUN_ID_PATTERN.test(runId)) throw new Error(`invalid run id ${JSON.stringify(runId)}: expected YYYYMMDDTHHmmss-<8 lowercase hex>`);
    // Resolve first (prints the validated absolute target), then remove that
    // exact resolved directory; removeRunDir repeats every check internally.
    const resolved = resolveOwnedRunDir(VERIFY_ROOT, runId);
    const removed = removeRunDir(VERIFY_ROOT, runId);
    process.stdout.write(`removed run directory: ${removed.realRunDir} (resolved from ${resolved.runDir}); containers/images untouched\n`);
    process.exitCode = 0;
  } catch (error) {
    process.stderr.write(`cleanup refused: ${error.message}\n`);
    process.exitCode = 1;
  }
}
