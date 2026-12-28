// Repository quality gate. CI runs the same checks on Node 24; the isolated
// Docker Web E2E remains a separate, explicit acceptance run.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const NODE_RANGE = '^24.22.3 || >=26.13.1';
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

export function nodeSatisfies(version, range = NODE_RANGE) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(version));
  if (!m) return false;
  const [major, minor, patch] = m.slice(1).map(Number);
  const supported = range === NODE_RANGE;
  if (!supported) throw new Error(`Unsupported NODE_RANGE: ${range}`);
  if (major === 24) return minor > 22 || (minor === 22 && patch >= 3);
  if (major === 26) return minor > 13 || (minor === 13 && patch >= 1);
  return major > 26;
}

export function checkSteps(only = []) {
  const steps = [
    { name: 'lint', command: process.execPath, args: ['node_modules/eslint/bin/eslint.js', 'plugin/lib', 'plugin/test', 'scripts', 'eslint.config.js'] },
    { name: 'verify', command: process.execPath, args: ['--test', ...fs.readdirSync(path.join(ROOT, 'scripts/verify')).filter(n => n.endsWith('.test.mjs')).sort().map(n => `scripts/verify/${n}`)] },
    { name: 'plugin', command: process.execPath, args: ['scripts/run-plugin-tests.mjs'] },
    { name: 'diff', command: 'git', args: ['diff', '--check', diffBase()] },
  ];
  const known = steps.map(s => s.name);
  const bad = only.filter(n => !known.includes(n));
  if (bad.length) throw new Error(`Unknown check step: ${bad.join(', ')}; choose: ${known.join(', ')}`);
  return only.length ? steps.filter(s => only.includes(s.name)) : steps;
}

function gitOk(args) {
  return spawnSync('git', args, { cwd: ROOT, stdio: 'ignore' }).status === 0;
}
export function diffBase(env = process.env) {
  if (env.CHECK_DIFF_BASE) return env.CHECK_DIFF_BASE;
  if (env.GITHUB_BASE_REF) return `origin/${env.GITHUB_BASE_REF}`;
  if (env.GITHUB_ACTIONS === 'true' && !gitOk(['rev-parse', '--verify', 'HEAD~1^{commit}'])) return EMPTY_TREE;
  return env.GITHUB_ACTIONS === 'true' ? 'HEAD~1' : 'HEAD';
}

function main(argv = process.argv.slice(2)) {
  if (!nodeSatisfies(process.version)) {
    console.error(`check refused: Node ${process.version} does not satisfy ${NODE_RANGE}`);
    return 2;
  }
  const only = argv.filter(a => !a.startsWith('-'));
  if (argv.some(a => a.startsWith('-')) || (only.length && only.some(a => !['lint', 'verify', 'plugin', 'diff'].includes(a)))) {
    console.error('usage: node scripts/check.mjs [lint|verify|plugin|diff ...]');
    return 2;
  }
  if (!fs.existsSync(path.join(ROOT, 'node_modules/eslint/bin/eslint.js'))) {
    console.error('check refused: root dependencies missing; run npm ci');
    return 2;
  }
  let failed = [];
  for (const step of checkSteps(only)) {
    console.log(`\n[check] ${step.name}`);
    const result = spawnSync(step.command, step.args, { cwd: ROOT, stdio: 'inherit', env: { ...process.env, PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ''}` } });
    if (result.error || result.status !== 0) {
      if (result.error) console.error(result.error.message);
      console.error(`[check] ${step.name} FAILED (exit ${result.status ?? 'error'})`);
      failed.push(step.name);
    } else {
      console.log(`[check] ${step.name} passed`);
    }
  }
  if (failed.length) {
    console.error(`\n[check] FAILED: ${failed.join(', ')}`);
    return 1;
  }
  console.log(`\n[check] PASS on Node ${process.version}`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
