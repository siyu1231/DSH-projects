// Self-test for shared browser lifecycle/evidence handling. No real browser, Docker or profile access.
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { createBrowserStep } from './lib/browser-step.mjs';

const RUN_DIR = path.join(os.tmpdir(), 'mira-browser-step-test');
const truncate = (text, max = 1800) => {
  const value = String(text ?? '').trim();
  return value.length <= max ? value : `…${value.slice(-max)}`;
};
class LaneError extends Error {
  constructor(kind, message) { super(message); this.name = 'LaneError'; this.kind = kind; }
}

function fixture({ saved = null, failSavedRead = false, failRun = false, failRunText = 'boom', failClose = false, custom } = {}) {
  const events = [];
  const logs = [];
  const reads = [];
  const record = { evidence: {} };
  const page = {
    goto: async (url, options) => {
      events.push('goto:' + url);
      assert.deepEqual(options, { timeoutMs: 60000 });
    },
    close: async () => { events.push('page.close'); if (failClose) throw new Error('close failed'); },
  };
  const browser = {
    newPage: async () => { events.push('newPage'); return page; },
    close: async () => { events.push('browser.close'); if (failClose) throw new Error('close failed'); },
  };
  let currentUrl = 'http://127.0.0.1:4321/?token=first';
  const run = async (seenPage) => {
    events.push('run');
    assert.equal(seenPage, page);
    if (failRun) throw new Error(failRunText);
    return { evidence: 'owner-flow.json', checksPassed: 3, view: 'rendered' };
  };
  const browserStep = createBrowserStep({
    step: async (name, fn) => { events.push('step:' + name); return fn(); },
    launchBrowser: async (options) => {
      events.push('launch');
      assert.deepEqual(options, { executablePath: '/fake/browser', userDataDir: path.join(RUN_DIR, 'browser-owner'), headless: true });
      return browser;
    },
    executablePath: '/fake/browser',
    runDir: RUN_DIR,
    getLaunchUrl: () => currentUrl,
    readSaved: (file) => {
      reads.push(file);
      if (failSavedRead) throw new Error('no saved evidence');
      return saved;
    },
    record,
    log: (line) => logs.push(line),
    LaneError,
    truncate,
  });
  const options = {
    name: 'owner-flow',
    dir: 'owner',
    before: async () => { events.push('before'); },
    run,
    success: (result) => `ok ${result.checksPassed}`,
    errorMessage: (error) => `failed: ${error.message}`,
    ...custom,
  };
  return { browserStep, options, events, logs, reads, record, page };
}

test('browser step opens the current URL, records passed evidence and always closes', async () => {
  const f = fixture();
  const result = await f.browserStep(f.options);
  assert.deepEqual(result, { evidence: 'owner-flow.json', checksPassed: 3, view: 'rendered' });
  assert.deepEqual(f.record.evidence.ownerFlow, { status: 'passed', evidence: 'evidence/owner-flow.json', checksPassed: 3, view: 'rendered' });
  assert.deepEqual(f.logs, ['ok 3']);
  assert.deepEqual(f.reads, []);
  assert.deepEqual(f.events, ['step:owner-flow', 'before', 'launch', 'newPage', 'goto:http://127.0.0.1:4321/?token=first', 'run', 'page.close', 'browser.close']);
});

test('browser step failure uses the standard evidence shape and closes both handles', async () => {
  const actual = 'x'.repeat(650);
  const f = fixture({
    failRun: true,
    saved: { checksPassed: 1, checksTotal: 4, failure: { message: 'saved failure' }, screenshots: { one: 'one.png' }, checks: [{ name: 'broken', ok: false, actual }, { name: 'fine', ok: true, actual: 'ignored' }] },
  });
  await assert.rejects(f.browserStep(f.options), (error) => {
    assert.equal(error.name, 'LaneError');
    assert.equal(error.kind, 'owner-flow');
    assert.equal(error.message, 'failed: boom');
    return true;
  });
  assert.deepEqual(f.reads, ['owner-flow.json']);
  assert.deepEqual(f.record.evidence.ownerFlow, {
    status: 'failed',
    evidence: 'evidence/owner-flow.json',
    checksPassed: 1,
    checksTotal: 4,
    failure: 'saved failure',
    screenshots: { one: 'one.png' },
    failedChecks: [{ name: 'broken', actual: truncate(JSON.stringify(actual), 600) }],
  });
  assert.deepEqual(f.events.slice(-2), ['page.close', 'browser.close']);
  assert.deepEqual(f.logs, []);
});

test('browser step tolerates missing saved evidence and close errors, and retains custom evidence hooks', async () => {
  const f = fixture({
    failRun: true, failRunText: 'raw error', failSavedRead: true, failClose: true,
    custom: {
      evidenceFile: 'device-after-restart.json',
      passed: (result) => ({ status: 'passed', ...result, custom: true }),
      failed: (error, saved) => ({ status: 'failed', evidence: 'evidence/device-after-restart.json', savedIsNull: saved === null, failure: String(error.message) }),
      errorMessage: (error) => 'custom: ' + error.message,
    },
  });
  await assert.rejects(f.browserStep(f.options), { name: 'LaneError', kind: 'owner-flow', message: 'custom: raw error' });
  assert.deepEqual(f.reads, ['device-after-restart.json']);
  assert.deepEqual(f.record.evidence.ownerFlow, { status: 'failed', evidence: 'evidence/device-after-restart.json', savedIsNull: true, failure: 'raw error' });
  assert.deepEqual(f.events.slice(-2), ['page.close', 'browser.close']);
});

test('browser step preconditions fail before touching browser or evidence', async () => {
  const f = fixture({ custom: { before: async () => { throw new LaneError('owner-flow', 'missing session'); } } });
  await assert.rejects(f.browserStep(f.options), { name: 'LaneError', kind: 'owner-flow', message: 'missing session' });
  assert.deepEqual(f.events, ['step:owner-flow']);
  assert.deepEqual(f.record.evidence, {});
  assert.deepEqual(f.reads, []);
});
