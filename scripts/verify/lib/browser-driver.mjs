// Minimal headless Chromium driver over the Chrome DevTools Protocol.
// It starts a private browser profile under the run directory and talks raw
// CDP over Node 24's built-in WebSocket, so the lane adds no npm dependency.
// Later tickets extend real user-path checks through session.page (click, type,
// waitFor, evaluate, screenshot) rather than a second browser harness.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function findBrowserExecutable(env = process.env) {
  const candidates = [
    env.MIRA_VERIFY_BROWSER,
    ...(process.platform === 'win32' ? [
      path.join(process.env['ProgramFiles'] ?? 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(process.env['ProgramFiles'] ?? 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    ] : process.platform === 'darwin' ? [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    ] : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']),
  ].filter(Boolean);
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? null;
}

export async function launchBrowser({ executablePath = findBrowserExecutable(), userDataDir, headless = true } = {}) {
  if (!executablePath) throw new Error('no Chromium/Chrome/Edge executable found (set MIRA_VERIFY_BROWSER)');
  fs.mkdirSync(userDataDir, { recursive: true });
  const args = [
    ...(headless ? ['--headless=new'] : []),
    '--remote-debugging-port=0', `--user-data-dir=${userDataDir}`,
    '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
    '--disable-component-update', '--disable-sync', '--disable-extensions', '--disable-default-apps',
    '--disable-gpu', '--hide-scrollbars', '--mute-audio', '--window-size=1440,1000',
    '--disable-features=Translate,MediaRouter,OptimizationHints', '--password-store=basic',
    'about:blank',
  ];
  const child = spawn(executablePath, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk.toString()).slice(-8192); });
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  const portFile = path.join(userDataDir, 'DevToolsActivePort');
  const deadline = Date.now() + 30000;
  while (!fs.existsSync(portFile)) {
    if (child.exitCode !== null) throw new Error(`browser exited before DevTools was ready (code ${child.exitCode}): ${stderr.trim()}`);
    if (Date.now() > deadline) { try { child.kill(); } catch {} throw new Error(`browser DevTools port did not appear: ${stderr.trim()}`); }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  let port = ''; let browserPath = '';
  for (let attempt = 0; attempt < 50; attempt += 1) {
    // Chrome may still hold the freshly written port file on Windows (EBUSY/EPERM); retry until it can be read.
    let lines = null;
    try { lines = fs.readFileSync(portFile, 'utf8').split(/\r?\n/); } catch { lines = null; }
    const [first, second] = lines ?? [];
    if (first && /^[0-9]+$/.test(first.trim()) && second) { port = first.trim(); browserPath = second.trim(); break; }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (!port || !browserPath) { try { child.kill(); } catch {} throw new Error('browser DevToolsActivePort file was incomplete'); }
  let ws;
  try {
    ws = await openDevToolsSocket(`ws://127.0.0.1:${port}${browserPath}`, {
      timeoutMs: 12000,
      retryMs: 100,
      isAlive: () => child.exitCode === null && child.signalCode === null,
    });
  } catch (error) {
    try { child.kill(); } catch {}
    throw new Error(`browser CDP websocket failed: ${stderr.trim()} (${error.message})`);
  }
  let nextId = 0;
  const pending = new Map();
  const listeners = new Map();
  ws.addEventListener('message', (event) => {
    const message = JSON.parse(String(event.data));
    if (message.id !== undefined) {
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      if (message.error) entry.reject(new Error(`${entry.method}: ${message.error.message}`)); else entry.resolve(message.result ?? {});
      return;
    }
    for (const fn of listeners.get(message.method) ?? []) { try { fn(message.params ?? {}, message.sessionId); } catch {} }
  });
  const on = (method, fn) => { const list = listeners.get(method) ?? []; list.push(fn); listeners.set(method, list); return () => { const i = list.indexOf(fn); if (i >= 0) list.splice(i, 1); }; };
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, { resolve, reject, method });
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  ws.addEventListener('close', () => { for (const entry of pending.values()) entry.reject(new Error(`CDP connection closed during ${entry.method}`)); pending.clear(); });
  const browser = {
    executablePath, userDataDir, headless, wsUrl: `ws://127.0.0.1:${port}${browserPath}`, process: child, send, _on: on,
    async version() { return send('Browser.getVersion'); },
    async newPage() {
      const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
      const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
      const page = createPage(browser, targetId, sessionId);
      await page.init();
      return page;
    },
    async close() {
      try { await Promise.race([send('Browser.close'), new Promise((resolve) => setTimeout(resolve, 3000))]); } catch {}
      try { ws.close(); } catch {}
      const done = await Promise.race([exited, new Promise((resolve) => setTimeout(() => resolve(null), 5000))]);
      if (done === null) {
        try { child.kill(); } catch {}
        await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 3000))]);
      }
    },
  };
  return browser;
}

// Chrome can print its DevTools URL just before the socket accepts connections (or briefly refuse it under load).
// Retry the handshake only while the same child is alive, bounded by one total deadline; never on a dead child.
export async function openDevToolsSocket(webSocketUrl, {
  timeoutMs = 12000,
  retryMs = 120,
  isAlive = () => true,
  WebSocketImpl = globalThis.WebSocket,
} = {}) {
  const Socket = WebSocketImpl;
  if (typeof Socket !== 'function') throw new Error('WebSocket is not available in this Node runtime');
  const interval = Math.max(1, retryMs);
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    let settled = false;
    let probe = null;
    let retryTimer = null;
    let deadlineTimer = null;
    let aliveTimer = null;
    const stopTimers = () => {
      if (retryTimer) clearTimeout(retryTimer);
      if (deadlineTimer) clearTimeout(deadlineTimer);
      if (aliveTimer) clearInterval(aliveTimer);
      retryTimer = null; deadlineTimer = null; aliveTimer = null;
    };
    const closeProbe = () => {
      if (!probe) return;
      const current = probe; probe = null;
      current.detach();
      try { current.ws.close(); } catch {}
    };
    const finish = (error, socket) => {
      if (settled) return;
      settled = true;
      stopTimers();
      if (error) { closeProbe(); reject(error); return; }
      if (probe) { probe.detach(); probe = null; }
      resolve(socket);
    };
    const retryOrFail = (reason) => {
      if (settled) return;
      if (!isAlive()) { finish(new Error(`browser process exited before CDP WebSocket opened (${reason})`)); return; }
      const remaining = deadline - Date.now();
      if (remaining <= 0) { finish(new Error(`CDP WebSocket did not open within ${timeoutMs} ms (${reason})`)); return; }
      retryTimer = setTimeout(attempt, Math.min(interval, remaining));
    };
    const attempt = () => {
      retryTimer = null;
      if (settled) return;
      if (!isAlive()) { finish(new Error('browser process exited before CDP WebSocket opened')); return; }
      let socket;
      try { socket = new Socket(webSocketUrl); } catch (error) { retryOrFail(String(error?.message ?? error)); return; }
      let handlers = [];
      const current = { ws: socket, detach: () => { for (const [type, fn] of handlers) socket.removeEventListener(type, fn); } };
      probe = current;
      const onOpen = () => {
        if (settled || probe !== current) return;
        current.detach(); probe = null;
        finish(null, socket);
      };
      const onFailure = (reason) => () => {
        if (settled || probe !== current) return;
        closeProbe();
        retryOrFail(reason);
      };
      handlers = [['open', onOpen], ['error', onFailure('connection error')], ['close', onFailure('connection closed before open')]];
      for (const [type, fn] of handlers) socket.addEventListener(type, fn, { once: true });
    };
    deadlineTimer = setTimeout(() => finish(new Error(`CDP WebSocket did not open within ${timeoutMs} ms`)), timeoutMs);
    aliveTimer = setInterval(() => {
      if (!isAlive()) finish(new Error('browser process exited before CDP WebSocket opened'));
    }, Math.min(50, interval));
    attempt();
  });
}

// A native <select> whose React onChange saves immediately disables/rolls back while the save
// is in flight. Send one real arrow key only after the prior intermediate value is committed and
// the control is enabled (observed identically on consecutive reads), never a blind key batch.
// Disabling a focused select also blurs it; re-focus the re-enabled control before every arrow,
// otherwise the next real key goes to <body> instead of the select.
export async function selectNativeOption({ selector, wanted, options, pressKey, read, focus = async () => undefined, timeoutMs = 10000, intervalMs = 50, now = Date.now, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }) {
  const deadline = now() + timeoutMs;
  const targetIndex = options.findIndex((o) => o.value === wanted);
  if (targetIndex < 0) throw new Error(`select ${selector}: option not found: ${wanted}`);
  let result = await read();
  while (result && !result.missing && result.value !== wanted && now() < deadline) {
    if (result.disabled) { await sleep(intervalMs); result = await read(); continue; }
    const focused = await focus();
    result = await read();
    if (!result || result.missing) break;
    if (result.disabled || focused?.focused === false) { await sleep(intervalMs); result = await read(); continue; }
    const currentIndex = options.findIndex((o) => o.value === result.value);
    if (currentIndex < 0) break;
    const down = targetIndex > currentIndex;
    const before = result.value;
    await pressKey(down ? 'ArrowDown' : 'ArrowUp', down ? 40 : 38);
    let lastObserved;
    let reflected = false;
    do {
      await sleep(intervalMs);
      result = await read();
      if (!result || result.missing) break;
      // Ignore the native value while busy, and do not trust its first enabled sighting: a
      // controlled select can still roll back to its snapshot until a save is truly settled.
      if (result.disabled || result.value === before) { lastObserved = undefined; continue; }
      if (lastObserved === result.value) { reflected = true; break; }
      lastObserved = result.value;
    } while (now() < deadline);
    if (!reflected) break;
  }
  while (result && !result.missing && result.value !== wanted && now() < deadline) {
    await sleep(intervalMs);
    result = await read();
  }
  if (!result || result.value !== wanted) throw new Error(`select ${selector} did not change to ${JSON.stringify(wanted)} (got ${JSON.stringify(result)})`);
  return { value: result.value, label: result.label };
}

function createPage(browser, targetId, sessionId) {
  const errors = [];
  const consoleMessages = [];
  const waiters = [];
  const send = (method, params = {}) => browser.send(method, params, sessionId);
  const textOf = (arg) => arg?.value !== undefined ? (typeof arg.value === 'string' ? arg.value : JSON.stringify(arg.value)) : (arg?.description ?? arg?.unserializableValue ?? arg?.type ?? '');
  const off = [];
  const page = {
    targetId, sessionId, errors, consoleMessages, network: [],
    send, click: null, type: null, waitFor: null, evaluate: null, goto: null, screenshot: null,
    async init() {
      await send('Page.enable'); await send('Runtime.enable'); await send('Log.enable'); await send('Network.enable');
      off.push(browser._on('Runtime.exceptionThrown', (params, sid) => { if (sid !== sessionId) return; const details = params.exceptionDetails ?? {}; const text = details.exception?.description ?? details.text ?? 'exception'; errors.push({ type: 'exception', text, url: details.url ?? null, line: details.lineNumber ?? null, column: details.columnNumber ?? null }); }));
      off.push(browser._on('Runtime.consoleAPICalled', (params, sid) => { if (sid !== sessionId) return; const type = params.type ?? 'log'; const text = (params.args ?? []).map(textOf).join(' '); consoleMessages.push({ type, text, at: new Date().toISOString() }); if (type === 'error' || type === 'assert') errors.push({ type: `console.${type}`, text }); }));
      off.push(browser._on('Log.entryAdded', (params, sid) => { if (sid !== sessionId) return; const entry = params.entry ?? {}; if (entry.level === 'error') errors.push({ type: 'log.error', text: `${entry.text ?? ''}${entry.url ? ` (${entry.url})` : ''}` }); else consoleMessages.push({ type: entry.level ?? 'log', text: entry.text ?? '', at: new Date().toISOString() }); }));
      off.push(browser._on('Network.loadingFailed', (params, sid) => { if (sid !== sessionId) return; if (params.canceled === true) return; errors.push({ type: 'network.loadingFailed', text: `${params.errorText ?? 'failed'} ${params.type ?? ''} ${params.requestId ?? ''}`.trim() }); }));
      off.push(browser._on('Inspector.targetCrashed', (params, sid) => { if (sid === sessionId) errors.push({ type: 'targetCrashed', text: 'page target crashed' }); }));
      off.push(browser._on('Network.requestWillBeSent', (params, sid) => { if (sid !== sessionId) return; const request = params.request ?? {}; if (request.method === 'POST') { try { const url = new URL(request.url); page.network.push({ method: request.method, path: url.pathname, postData: String(request.postData ?? '').slice(0, 200) }); } catch {} } }));
      off.push(browser._on('Network.responseReceived', (params, sid) => { if (sid !== sessionId) return; const response = params.response ?? {}; if (params.type !== 'Fetch' && params.type !== 'XHR') return; try { const url = new URL(response.url); page.network.push({ method: response.requestHeaders ? 'response' : 'response', path: url.pathname, status: response.status, mimeType: response.mimeType }); } catch {} }));
    },
    async evaluate(expression, { awaitPromise = true } = {}) {
      const result = await send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true, userGesture: true });
      if (result.exceptionDetails) throw new Error(`page evaluate failed: ${result.exceptionDetails.exception?.description ?? result.exceptionDetails.text}`);
      return result.result?.value;
    },
    async waitFor(expression, { timeoutMs = 30000, intervalMs = 150, description = expression } = {}) {
      const deadline = Date.now() + timeoutMs;
      let last;
      while (Date.now() < deadline) {
        try { const value = await page.evaluate(`(() => (${expression}))()`); if (value) return value; last = value; } catch (error) { last = String(error?.message ?? error); }
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
      }
      throw new Error(`timed out after ${timeoutMs} ms waiting for ${description} (last: ${JSON.stringify(last)})`);
    },
    async goto(url, { timeoutMs = 45000 } = {}) {
      const loaded = new Promise((resolve) => { const remove = browser._on('Page.loadEventFired', (_params, sid) => { if (sid !== sessionId) return; remove(); resolve(); }); });
      const result = await send('Page.navigate', { url });
      if (result.errorText) throw new Error(`navigation to ${url} failed: ${result.errorText}`);
      await Promise.race([loaded, new Promise((_, reject) => setTimeout(() => reject(new Error(`navigation to ${url} did not fire load within ${timeoutMs} ms`)), timeoutMs))]);
    },
    async click(selector) {
      const point = await page.evaluate(`(() => { const sel = ${JSON.stringify(selector)}; const el = Array.from(document.querySelectorAll(sel)).find((e) => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; }); if (!el) return null; el.scrollIntoView({ block: 'center', inline: 'center' }); const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height }; })()`);
      if (!point || point.w <= 0 || point.h <= 0) throw new Error(`click target not found or not visible: ${selector}`);
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', buttons: 1, clickCount: 1 });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', buttons: 0, clickCount: 1 });
    },
    // Real CDP mouse click on the first visible button/link whose label matches.
    // Waits for transient overlays (dialogs closing) to clear before pressing.
    async clickText(label, { timeoutMs = 6000 } = {}) {
      const deadline = Date.now() + timeoutMs;
      let point = null;
      while (Date.now() < deadline) {
        point = await page.evaluate(`(() => { const wanted = ${JSON.stringify(label)}.replace(/\s+/g, ' ').trim(); const candidates = Array.from(document.querySelectorAll('button, [role="button"], a')); const match = candidates.find((el) => { const name = String(el.innerText || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim(); const rect = el.getBoundingClientRect(); return name === wanted && rect.width > 0 && rect.height > 0; }); if (!match) return null; match.scrollIntoView({ block: 'center', inline: 'center' }); const r = match.getBoundingClientRect(); const x = r.left + r.width / 2, y = r.top + r.height / 2; const hit = document.elementFromPoint(x, y); return { x, y, target: { tag: match.tagName, role: match.getAttribute('role'), ariaLabel: match.getAttribute('aria-label'), innerText: String(match.innerText || '').trim().slice(0, 120), className: String(match.className || '').slice(0, 160), ariaCurrent: match.getAttribute('aria-current'), hitTag: hit ? hit.tagName : null, hitClass: hit ? String(hit.className || '').slice(0, 160) : null, hitIsTargetOrDescendant: Boolean(hit && (hit === match || match.contains(hit))) } }; })()`);
        if (!point) throw new Error(`click label not found or not visible: ${label}`);
        if (point.target.hitIsTargetOrDescendant) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      if (!point?.target.hitIsTargetOrDescendant) throw new Error(`click target is obscured: ${label} (${JSON.stringify(point?.target)})`);
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', buttons: 1, clickCount: 1 });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', buttons: 0, clickCount: 1 });
      return point.target;
    },
    // Like clickText but across tabs/menus/summaries too; `contains` is for labels that carry a count or glyph.
    async clickNamed(label, { timeoutMs = 8000, selector = 'button, [role="tab"], [role="button"], [role="menuitem"], a, summary', contains = false } = {}) {
      const deadline = Date.now() + timeoutMs;
      let point = null;
      while (Date.now() < deadline) {
        point = await page.evaluate(`(() => { const wanted = ${JSON.stringify(label)}.replace(/\\s+/g, ' ').trim(); const contains = ${contains ? 'true' : 'false'}; const candidates = Array.from(document.querySelectorAll(${JSON.stringify(selector)})); const nameOf = (el) => String(el.innerText || el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim(); const match = candidates.find((el) => { const name = nameOf(el) || String(el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim(); const rect = el.getBoundingClientRect(); const style = getComputedStyle(el); return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none' && (contains ? name.includes(wanted) : name === wanted); }); if (!match) return null; match.scrollIntoView({ block: 'center', inline: 'center' }); const r = match.getBoundingClientRect(); const x = r.left + r.width / 2, y = r.top + r.height / 2; const hit = document.elementFromPoint(x, y); return { x, y, target: { tag: match.tagName, role: match.getAttribute('role'), ariaLabel: match.getAttribute('aria-label'), innerText: String(match.innerText || '').trim().slice(0, 120), className: String(match.className || '').slice(0, 160), hitTag: hit ? hit.tagName : null, hitIsTargetOrDescendant: Boolean(hit && (hit === match || match.contains(hit))) } }; })()`);
        if (point?.target.hitIsTargetOrDescendant) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      if (!point) throw new Error(`clickNamed label not found or not visible: ${label}`);
      if (!point.target.hitIsTargetOrDescendant) throw new Error(`clickNamed target is obscured: ${label} (${JSON.stringify(point.target)})`);
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', buttons: 1, clickCount: 1 });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', buttons: 0, clickCount: 1 });
      return point.target;
    },
    // Feeds files into a real <input type=file> the way the native picker does (CDP DOM.setFileInputFiles).
    // Paths are resolved by the host browser process, so they must be host-visible absolute paths.
    async setInputFiles(selector, files) {
      const expr = `(() => { const sel = ${JSON.stringify(selector)}; const els = Array.from(document.querySelectorAll(sel)); const el = els.find((e) => { if (e.tagName !== 'INPUT' || e.type !== 'file') return false; const region = e.closest('[data-conversation-region]') || e; const r = region.getBoundingClientRect(); return r.width > 0 && r.height > 0; }) || els[0]; return el && el.tagName === 'INPUT' && el.type === 'file' ? el : null; })()`;
      const evaluated = await send('Runtime.evaluate', { expression: expr, returnByValue: false });
      if (evaluated.exceptionDetails) throw new Error(`setInputFiles evaluate failed: ${evaluated.exceptionDetails.exception?.description ?? evaluated.exceptionDetails.text}`);
      const objectId = evaluated.result?.objectId;
      if (!objectId) throw new Error(`file input not found: ${selector}`);
      try {
        const described = await send('Runtime.callFunctionOn', { objectId, functionDeclaration: 'function () { return { accept: this.accept || "", multiple: Boolean(this.multiple), title: this.title || "" }; }', returnByValue: true });
        const info = described.result?.value ?? null;
        await send('DOM.setFileInputFiles', { files, objectId });
        return { count: files.length, input: info };
      } finally { try { await send('Runtime.releaseObject', { objectId }); } catch {} }
    },
    async type(selector, text) {
      const ok = await page.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.focus(); return true; })()`);
      if (!ok) throw new Error(`type target not found: ${selector}`);
      await send('Input.insertText', { text });
    },
    // Real click + select-all + Input.insertText: replaces the field like a user typing over it.
    async fill(selector, text) {
      await page.click(selector);
      const editable = await page.evaluate(`(() => { const sel = ${JSON.stringify(selector)}; const el = Array.from(document.querySelectorAll(sel)).find((e) => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; }); if (!el) return false; el.focus(); if (typeof el.select === 'function') el.select(); return true; })()`);
      if (!editable) throw new Error(`fill target not found: ${selector}`);
      if (text === '') {
        await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 });
        await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 });
      } else {
        await send('Input.insertText', { text });
      }
      const value = await page.evaluate(`(() => { const sel = ${JSON.stringify(selector)}; const el = Array.from(document.querySelectorAll(sel)).find((e) => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; }); return el?.value; })()`);
      if (value !== text) throw new Error(`fill value mismatch for ${selector}: wanted ${JSON.stringify(text)}, got ${JSON.stringify(value)}`);
      return value;
    },
    // Native <select> driven by real keyboard events after focusing the control.
    async selectOption(selector, wanted) {
      const info = await page.evaluate(`(() => { const sel = ${JSON.stringify(selector)}; const el = Array.from(document.querySelectorAll(sel)).find((e) => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; }); if (!el) return null; if (el.tagName !== 'SELECT') return { error: 'not a select: ' + el.tagName }; if (el.disabled) return { error: 'select is disabled' }; const options = Array.from(el.options).map((o) => ({ value: o.value, label: String(o.textContent || '').trim(), disabled: Boolean(o.disabled) })); let index = options.findIndex((o) => o.value === ${JSON.stringify(wanted)}); if (index < 0) index = options.findIndex((o) => o.label === ${JSON.stringify(wanted)}); if (index < 0) return { error: 'option not found: ' + ${JSON.stringify(wanted)} + ' in ' + JSON.stringify(options) }; if (options[index].disabled) return { error: 'option is disabled: ' + JSON.stringify(options[index]) }; el.focus(); return { current: options[el.selectedIndex]?.value, index, options }; })()`);
      if (!info) throw new Error(`select target not found: ${selector}`);
      if (info.error) throw new Error(`select ${selector}: ${info.error}`);
      const key = async (name, vk) => {
        await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: name, code: name, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
        await send('Input.dispatchKeyEvent', { type: 'keyUp', key: name, code: name, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
      };
      // Selects bound straight to server state (board/task execution) briefly disable and snap back
      // while saving each adjacent change. Wait for each key to be reflected before the next one.
      const read = () => page.evaluate(`(() => { const sel = ${JSON.stringify(selector)}; const el = Array.from(document.querySelectorAll(sel)).find((e) => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; }); return el ? { value: el.value, label: String(el.options[el.selectedIndex]?.textContent || '').trim(), disabled: Boolean(el.disabled) } : { missing: true }; })()`);
      const focus = () => page.evaluate(`(() => { const sel = ${JSON.stringify(selector)}; const el = Array.from(document.querySelectorAll(sel)).find((e) => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; }); if (!el) return { focused: false, missing: true }; if (el.disabled) return { focused: false, disabled: true }; el.focus(); return { focused: document.activeElement === el, disabled: Boolean(el.disabled) }; })()`);
      return selectNativeOption({ selector, wanted: info.options[info.index].value, options: info.options, pressKey: key, read, focus });
    },
    async reload({ timeoutMs = 45000 } = {}) {
      const loaded = new Promise((resolve) => { const remove = browser._on('Page.loadEventFired', (_params, sid) => { if (sid !== sessionId) return; remove(); resolve(); }); });
      await send('Page.reload', { ignoreCache: true });
      await Promise.race([loaded, new Promise((_, reject) => setTimeout(() => reject(new Error(`page reload did not fire load within ${timeoutMs} ms`)), timeoutMs))]);
    },
    async screenshot(filePath) {
      const { data } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
      fs.writeFileSync(filePath, Buffer.from(data, 'base64'));
    },
    async title() { return page.evaluate('document.title'); },
    async close() { for (const remove of off.splice(0)) remove(); try { await browser.send('Target.closeTarget', { targetId }); } catch {} },
  };
  return page;
}

export function defaultBrowserPathsForReport(env = process.env) {
  return { platform: process.platform, arch: process.arch, osRelease: os.release(), executable: findBrowserExecutable(env) };
}
