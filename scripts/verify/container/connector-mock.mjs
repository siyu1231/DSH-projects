// Ticket #12: deterministic loopback mocks for read-only Feishu and Microsoft Graph mail connectors.
// All data lives inside /verify; credentials and connector settings are created by the container uid 1000.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

export const STUB_FEISHU_PORT = 4011;
export const STUB_MAIL_PORT = 4012;
export const FEISHU_MOCK_TOKEN = 'mock-feishu-connector-token-0001';
export const MAIL_MOCK_TOKEN = 'mock-mail-connector-token-0001';
export const CONNECTOR_MOCK_MODES = ['ok', 'http-500', 'rate-limit', 'timeout', 'unauthorized'];
export const FEISHU_F1 = '验收消息F1：周五前提交季度预算评审材料，由林晓负责汇总。';
export const FEISHU_F2 = '验收消息F2：下周二上午十点发布演练，请各组确认负责人。';
export const MAIL_M1_SUBJECT = '验收邮件M1：供应商合同续签评审';
export const MAIL_M1_TEXT = '验收邮件正文：请在周三前确认供应商合同续签条款并回复法务。';
export const MAIL_M2_SUBJECT = '验收邮件M2：Q3 客户回访安排';
export const MAIL_M2_TEXT = '验收邮件正文：本周安排三家客户回访，请准备回访提纲。';

export function ensureConnectorPrivateFiles({ configDir = '/verify/config', privateDir = '/verify/private' } = {}) {
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(privateDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(privateDir, 0o700);
  const writePrivate = (file, value) => {
    fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
    fs.chmodSync(file, 0o600);
  };
  const feishuCred = path.join(privateDir, 'feishu-cred.json');
  const mailCred = path.join(privateDir, 'mail-cred.json');
  writePrivate(feishuCred, { accountId: 'account-feishu', token: FEISHU_MOCK_TOKEN });
  writePrivate(mailCred, { accountId: 'account-mail', token: MAIL_MOCK_TOKEN });
  writePrivate(path.join(configDir, 'connectors.json'), {
    sources: [
      { id: 'feishu-verify', name: '飞书验收群', provider: 'feishu-chat', accountId: 'account-feishu', chatId: 'oc_verify', credentialFile: feishuCred, origin: `http://127.0.0.1:${STUB_FEISHU_PORT}` },
      { id: 'mail-verify', name: '工作邮箱', provider: 'graph-mail', accountId: 'account-mail', credentialFile: mailCred, origin: `http://127.0.0.1:${STUB_MAIL_PORT}` },
    ],
  });
}

export async function startConnectorMock({ controlPath, logPath, host = '127.0.0.1', feishuPort = STUB_FEISHU_PORT, mailPort = STUB_MAIL_PORT } = {}) {
  if (!controlPath || !logPath) throw new Error('connector mock needs controlPath and logPath');
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const times = { feishu: { f1: null, f2: null }, mail: { m1: null, m2: null } };
  const held = new Set();
  const log = (entry) => { try { fs.appendFileSync(logPath, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n'); } catch { /* best effort evidence */ } };
  const controlFor = (provider) => {
    try { const raw = JSON.parse(fs.readFileSync(controlPath, 'utf8')); const c = raw?.[provider] ?? {}; return { mode: CONNECTOR_MOCK_MODES.includes(c.mode) ? c.mode : 'ok', version: Number(c.version) === 2 ? 2 : 1 }; }
    catch { return { mode: 'ok', version: 1 }; }
  };
  const stamp = (provider, key) => { if (!times[provider][key]) times[provider][key] = Date.now(); return times[provider][key]; };
  const feishuMessages = (version) => {
    const items = [{
      message_id: 'om_verify_budget_1', msg_type: 'text', chat_id: 'oc_verify', create_time: String(stamp('feishu', 'f1')), deleted: false,
      sender: { id: 'ou_verify_lin' }, body: { content: JSON.stringify({ text: FEISHU_F1 }) },
    }];
    if (version >= 2) items.push({
      message_id: 'om_verify_launch_2', msg_type: 'text', chat_id: 'oc_verify', create_time: String(stamp('feishu', 'f2')), deleted: false,
      sender: { id: 'ou_verify_zhao' }, body: { content: JSON.stringify({ text: FEISHU_F2 }) },
    });
    return items;
  };
  const mailMessage = (id, subject, text, sender, iso) => ({
    id, subject, body: { contentType: 'text', content: text }, from: { emailAddress: { name: sender, address: sender + '-verify@example.invalid' } }, receivedDateTime: iso,
  });
  const mailDelta = (origin, version) => {
    const m1 = mailMessage('mail_verify_contract_1', MAIL_M1_SUBJECT, MAIL_M1_TEXT, '张敏（验收）', new Date(stamp('mail', 'm1')).toISOString());
    const m2 = mailMessage('mail_verify_visit_2', MAIL_M2_SUBJECT, MAIL_M2_TEXT, '李蕾（验收）', new Date(stamp('mail', 'm2')).toISOString());
    const value = version >= 2 ? [{ '@removed': { reason: 'deleted' }, id: m1.id }, m2] : [m1, m2];
    return { value, '@odata.deltaLink': `${origin}/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=verify-v${version}` };
  };
  const send = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); };
  const handler = (provider) => (req, res) => {
    const url = new URL(req.url, `http://${host}`);
    const { mode, version } = controlFor(provider);
    const entry = { event: 'connector.mock.request', provider, method: req.method, path: url.pathname, mode, version };
    if (mode === 'timeout') {
      held.add(res); res.on('close', () => held.delete(res)); log({ ...entry, status: 'held' }); return;
    }
    if (mode === 'http-500') { log({ ...entry, status: 500 }); send(res, 500, { error: 'mock source failure' }); return; }
    if (mode === 'rate-limit') { log({ ...entry, status: 429 }); res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '2' }); res.end(JSON.stringify({ error: 'mock source rate limited' })); return; }
    const expected = provider === 'feishu' ? FEISHU_MOCK_TOKEN : MAIL_MOCK_TOKEN;
    if (mode === 'unauthorized' || req.headers.authorization !== `Bearer ${expected}`) { log({ ...entry, status: 401 }); send(res, 401, { error: 'mock source unauthorized' }); return; }
    if (req.method !== 'GET') { log({ ...entry, status: 405 }); send(res, 405, { error: 'mock source is read-only' }); return; }
    if (provider === 'feishu') {
      if (url.pathname !== '/open-apis/im/v1/messages') { log({ ...entry, status: 404 }); send(res, 404, { error: 'not found' }); return; }
      log({ ...entry, status: 200 }); send(res, 200, { code: 0, data: { items: feishuMessages(version), has_more: false } }); return;
    }
    if (url.pathname === '/v1.0/me') { log({ ...entry, status: 200 }); send(res, 200, { id: 'account-mail' }); return; }
    if (url.pathname === '/v1.0/me/mailFolders/inbox/messages/delta') { log({ ...entry, status: 200 }); send(res, 200, mailDelta(`http://${host}:${ports.mail}`, version)); return; }
    log({ ...entry, status: 404 }); send(res, 404, { error: 'not found' });
  };
  const servers = [];
  const listen = (port, provider) => new Promise((resolve, reject) => {
    const server = http.createServer(handler(provider));
    server.on('error', reject);
    server.listen(port, host, () => { servers.push(server); resolve(server); });
  });
  let feishuServer, mailServer;
  try {
    feishuServer = await listen(feishuPort, 'feishu');
    mailServer = await listen(mailPort, 'mail');
  } catch (error) {
    for (const server of servers) try { server.close(); } catch {}
    throw error;
  }
  const ports = { feishu: feishuServer.address().port, mail: mailServer.address().port };
  log({ event: 'connector.mock.start', host, feishuPort: ports.feishu, mailPort: ports.mail });
  let closed = false;
  const close = async () => {
    if (closed) return; closed = true;
    for (const res of held) { try { res.destroy(); } catch {} }
    held.clear();
    for (const server of servers) { try { server.closeAllConnections?.(); } catch {} }
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(() => resolve()))));
  };
  return { ports, close };
}
