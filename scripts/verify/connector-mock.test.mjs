import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { connectorPage } from '../../plugin/lib/connector-adapters.js';
import {
  startConnectorMock, ensureConnectorPrivateFiles, FEISHU_MOCK_TOKEN, MAIL_MOCK_TOKEN,
  FEISHU_F1, FEISHU_F2, MAIL_M1_SUBJECT, MAIL_M1_TEXT, MAIL_M2_SUBJECT, MAIL_M2_TEXT,
} from './container/connector-mock.mjs';

const tempDir = (t) => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mira-connector-mock-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; };
const writeControl = (file, value) => fs.writeFileSync(file, JSON.stringify(value));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('Feishu mock serves versioned messages understood by the real feishu-chat adapter', async (t) => {
  const dir = tempDir(t);
  const controlPath = path.join(dir, 'connector-scenario.json');
  const logPath = path.join(dir, 'connector-mock.log');
  writeControl(controlPath, { feishu: { mode: 'ok', version: 1 }, mail: { mode: 'ok', version: 1 } });
  const mock = await startConnectorMock({ controlPath, logPath, feishuPort: 0, mailPort: 0 });
  t.after(mock.close);
  const config = { id: 'feishu-verify', name: '飞书验收群', provider: 'feishu-chat', accountId: 'account-feishu', chatId: 'oc_verify', origin: `http://127.0.0.1:${mock.ports.feishu}` };
  const since = Date.now() - 2000;
  const first = await connectorPage(config, { since, now: Date.now() + 500, token: FEISHU_MOCK_TOKEN });
  assert.deepEqual(first.records.map((r) => [r.externalId, r.title, r.text, r.source, r.deleted]), [['om_verify_budget_1', '飞书消息', FEISHU_F1, 'lark', false]]);
  assert.equal(first.caughtUp, true);
  writeControl(controlPath, { feishu: { mode: 'ok', version: 2 }, mail: { mode: 'ok', version: 1 } });
  const second = await connectorPage(config, { cursor: first.cursor, since, now: Date.now() + 1500, token: FEISHU_MOCK_TOKEN });
  assert.deepEqual(second.records.map((r) => r.externalId), ['om_verify_budget_1', 'om_verify_launch_2']);
  assert.equal(second.records[1].text, FEISHU_F2);
  const requests = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line)).filter((e) => e.event === 'connector.mock.request');
  assert.ok(requests.some((e) => e.provider === 'feishu' && e.status === 200 && e.version === 1));
  assert.ok(requests.some((e) => e.provider === 'feishu' && e.status === 200 && e.version === 2));
});

test('mail mock serves initial messages and then a delta with a tombstone', async (t) => {
  const dir = tempDir(t);
  const controlPath = path.join(dir, 'connector-scenario.json');
  const logPath = path.join(dir, 'connector-mock.log');
  writeControl(controlPath, { feishu: { mode: 'ok', version: 1 }, mail: { mode: 'ok', version: 1 } });
  const mock = await startConnectorMock({ controlPath, logPath, feishuPort: 0, mailPort: 0 });
  t.after(mock.close);
  const config = { id: 'mail-verify', name: '工作邮箱', provider: 'graph-mail', accountId: 'account-mail', origin: `http://127.0.0.1:${mock.ports.mail}` };
  const since = Date.now() - 2000;
  const first = await connectorPage(config, { since, now: Date.now(), token: MAIL_MOCK_TOKEN });
  assert.deepEqual(first.records.map((r) => [r.externalId, r.title, r.text, r.source]), [['mail_verify_contract_1', MAIL_M1_SUBJECT, MAIL_M1_TEXT, 'email'], ['mail_verify_visit_2', MAIL_M2_SUBJECT, MAIL_M2_TEXT, 'email']]);
  assert.equal(first.caughtUp, true);
  assert.match(first.cursor.url, /\$deltatoken=verify-v1$/);
  writeControl(controlPath, { feishu: { mode: 'ok', version: 1 }, mail: { mode: 'ok', version: 2 } });
  const second = await connectorPage(config, { cursor: first.cursor, since, now: Date.now() + 1000, token: MAIL_MOCK_TOKEN });
  assert.equal(second.records.length, 2);
  assert.equal(second.records[0].deleted, true);
  assert.equal(second.records[0].externalId, 'mail_verify_contract_1');
  assert.equal(second.records[0].title, '已删除的邮件');
  assert.equal(second.records[1].externalId, 'mail_verify_visit_2');
  assert.equal(second.records[1].deleted, false);
  assert.match(second.cursor.url, /\$deltatoken=verify-v2$/);
});

test('per-source failure modes surface as provider errors without affecting the other source', async (t) => {
  const dir = tempDir(t);
  const controlPath = path.join(dir, 'connector-scenario.json');
  const logPath = path.join(dir, 'connector-mock.log');
  writeControl(controlPath, { feishu: { mode: 'http-500', version: 1 }, mail: { mode: 'timeout', version: 1 } });
  const mock = await startConnectorMock({ controlPath, logPath, feishuPort: 0, mailPort: 0 });
  t.after(mock.close);
  const feishu = { id: 'feishu-verify', name: '飞书验收群', provider: 'feishu-chat', accountId: 'account-feishu', chatId: 'oc_verify', origin: `http://127.0.0.1:${mock.ports.feishu}` };
  const mail = { id: 'mail-verify', name: '工作邮箱', provider: 'graph-mail', accountId: 'account-mail', origin: `http://127.0.0.1:${mock.ports.mail}` };
  await assert.rejects(connectorPage(feishu, { since: 1, now: Date.now(), token: FEISHU_MOCK_TOKEN }), (error) => error.code === 'PROVIDER_HTTP');
  const abort = new AbortController();
  const timedOut = connectorPage(mail, { since: 1, now: Date.now(), token: MAIL_MOCK_TOKEN, signal: abort.signal });
  await sleep(100);
  abort.abort();
  await assert.rejects(timedOut, (error) => error.name === 'AbortError');
  await assert.rejects(connectorPage(feishu, { since: 1, now: Date.now(), token: 'wrong-token-0000000000' }), (error) => error.code === 'PROVIDER_HTTP');
  writeControl(controlPath, { feishu: { mode: 'unauthorized', version: 1 }, mail: { mode: 'rate-limit', version: 1 } });
  await assert.rejects(connectorPage(feishu, { since: 1, now: Date.now(), token: FEISHU_MOCK_TOKEN }), (error) => error.code === 'AUTHENTICATION_REQUIRED');
  await assert.rejects(connectorPage(mail, { since: 1, now: Date.now(), token: MAIL_MOCK_TOKEN }), (error) => error.code === 'RATE_LIMITED' && error.retryMs === 2000);
  const entries = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.ok(entries.some((e) => e.event === 'connector.mock.request' && e.provider === 'mail' && e.mode === 'timeout' && e.status === 'held'));
  assert.ok(entries.some((e) => e.provider === 'feishu' && e.mode === 'http-500' && e.status === 500));
  await mock.close();
  await assert.rejects(connectorPage(feishu, { since: 1, now: Date.now(), token: FEISHU_MOCK_TOKEN }));
});

test('container-side private files are uid-private config with static non-expiring mock tokens', (t) => {
  const dir = tempDir(t);
  const configDir = path.join(dir, 'config');
  const privateDir = path.join(dir, 'private');
  ensureConnectorPrivateFiles({ configDir, privateDir });
  const config = JSON.parse(fs.readFileSync(path.join(configDir, 'connectors.json'), 'utf8'));
  assert.deepEqual(config.sources.map((s) => [s.id, s.name, s.provider, s.origin]), [['feishu-verify', '飞书验收群', 'feishu-chat', 'http://127.0.0.1:4011'], ['mail-verify', '工作邮箱', 'graph-mail', 'http://127.0.0.1:4012']]);
  for (const source of config.sources) {
    const credential = JSON.parse(fs.readFileSync(source.credentialFile, 'utf8'));
    assert.equal(credential.accountId, source.accountId);
    assert.ok(credential.token.length >= 16 && !('expiresAt' in credential));
    if (process.platform !== 'win32') { assert.equal(fs.statSync(source.credentialFile).mode & 0o777, 0o600); assert.equal(fs.statSync(privateDir).mode & 0o777, 0o700); }
  }
});
