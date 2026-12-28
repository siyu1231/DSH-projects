// Ticket #9 files, native composer attachments and worker deliverables in the real isolated Web UI.
// Before and after a full Web process restart: upload through the native file input, project file list,
// inline previews, real browser downloads, task deliverables, storage in this profile's /verify/dsh-home.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { settleShell, gotoProjectsIndex, clickTab } from './owner-scenario.mjs';
import { EXEC } from './execution-scenario.mjs';
import { chatState, waitUntil } from './chat-scenario.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const callPage = (page, fn, ...args) => page.evaluate('(' + fn.toString() + ')(' + args.map((a) => JSON.stringify(a)).join(',') + ')');
const sha256Hex = (bytes) => createHash('sha256').update(bytes).digest('hex');
const norm = (text) => String(text || '').replace(/\s+/g, ' ').trim();
const UPLOAD_TEXT = 'MIRA_T9_UPLOAD 请登记这两个上传文件';
const NOTE_NAME = 'upload-notes.md';
const IMAGE_NAME = 'pixel-check.png';
const NOTE_BODY = '# T9 upload note\n\nMIRA_T9_UPLOAD_NOTE_OK 原生附件登记与预览验收。\n\n- 内容来自真实上传\n- 刷新与重启后仍可读取\n';
const FINAL_REPLY = 'MIRA_STUB_OK';

// Native DSH fileSizeText formatting, mirrored only to assert what the real UI shows.
function nativeSizeText(bytes) {
  if (bytes < 1024) return bytes + 'B';
  const kb = bytes / 1024;
  if (kb < 1024) return (kb < 10 ? kb.toFixed(1) : String(Math.round(kb))) + 'KB';
  const mb = bytes / 1048576;
  if (mb < 1024) return (mb < 10 ? mb.toFixed(1) : String(Math.round(mb))) + 'MB';
  const gb = mb / 1024;
  return (gb < 10 ? gb.toFixed(1) : String(Math.round(gb))) + 'GB';
}

// Plugin size label in the shared-files / deliverables rows.
function pluginSizeText(bytes) {
  return bytes < 1000 ? bytes + ' B' : bytes < 1e6 ? Math.round(bytes / 1000) + ' KB' : (bytes / 1e6).toFixed(1) + ' MB';
}

// A clean 64x48 8-bit RGB PNG: signature, IHDR, sRGB intent, one zlib IDAT, IEND; no EXIF/XMP/iCCP/tEXt/tIME.
function cleanPng(width = 64, height = 48) {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) { let c = n; for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; table[n] = c >>> 0; }
  const crc32 = (buf) => { let c = 0xffffffff; for (const b of buf) c = table[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const out = Buffer.alloc(12 + data.length); out.writeUInt32BE(data.length, 0); out.write(type, 4, 'ascii'); data.copy(out, 8); out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length); return out; };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const raw = Buffer.alloc((width * 3 + 1) * height);
  let at = 0;
  for (let y = 0; y < height; y += 1) {
    raw[at++] = 0;
    for (let x = 0; x < width; x += 1) { raw[at++] = Math.round(255 * x / (width - 1)); raw[at++] = Math.round(255 * y / (height - 1)); raw[at++] = 128; }
  }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('sRGB', Buffer.from([0])), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

// Diagnostics only: tee native Worker messages so a failed upload records the actual transport response.
async function installNativeUploadCapture(page) {
  const source = [
    '(() => {',
    '  if (window.__miraT9UploadCapture) return true;',
    '  const NativeWorker = window.Worker;',
    '  const capture = { workers: [], pageErrors: [] };',
    '  function CapturingWorker(url, options) {',
    '    const worker = new NativeWorker(url, options);',
    '    const record = { url: String(url).slice(0, 160), sent: [], received: [], workerErrors: [] };',
    '    capture.workers.push(record);',
    '    const post = worker.postMessage.bind(worker);',
    '    worker.postMessage = function (message, ...rest) { record.sent.push(typeof message === "string" ? message.slice(0, 200) : Object.prototype.toString.call(message)); return post(message, ...rest); };',
    '    worker.addEventListener("message", (event) => { const data = event.data; try { record.received.push(typeof data === "string" ? data.slice(0, 4000) : JSON.parse(JSON.stringify(data))); } catch (error) { record.received.push(String(data).slice(0, 400)); } });',
    '    worker.addEventListener("error", (event) => record.workerErrors.push({ message: String(event.message || ""), filename: String(event.filename || "") }));',
    '    worker.addEventListener("messageerror", () => record.workerErrors.push({ message: "messageerror" }));',
    '    return worker;',
    '  }',
    '  CapturingWorker.prototype = NativeWorker.prototype;',
    '  window.Worker = CapturingWorker;',
    '  window.addEventListener("unhandledrejection", (event) => capture.pageErrors.push(String(event.reason && (event.reason.stack || event.reason.message) || event.reason).slice(0, 1000)));',
    '  window.addEventListener("error", (event) => capture.pageErrors.push(String(event.error && (event.error.stack || event.error.message) || event.message).slice(0, 1000)));',
    '  window.__miraT9UploadCapture = capture;',
    '  return true;',
    '})()',
  ].join('\n');
  try { return Boolean(await page.evaluate(source)); } catch (error) { return false; }
}
async function readNativeUploadCapture(page) {
  try { return await page.evaluate('window.__miraT9UploadCapture ? JSON.parse(JSON.stringify(window.__miraT9UploadCapture)) : null'); } catch (error) { return { unavailable: String(error && error.message ? error.message : error) }; }
}

class Evidence {
  constructor(options, fileName, prefix, schema) {
    this.evidenceDir = options.evidenceDir;
    this.file = fileName;
    this.prefix = prefix;
    this.data = {
      schema, startedAt: new Date().toISOString(), finishedAt: null, status: 'running',
      interactions: [], checks: [], screenshots: {}, phases: [], failure: null,
      projectId: options.projectId || null, taskId: options.taskId || null, sessionId: null,
    };
  }
  check(name, ok, actual, expected) {
    const entry = { name, ok: Boolean(ok), actual: actual === undefined ? null : actual, expected: expected === undefined ? null : expected };
    this.data.checks.push(entry);
    return entry.ok;
  }
  phase(name, detail) { this.data.phases.push({ name, at: new Date().toISOString(), ...(detail || {}) }); }
  save() {
    this.data.checksPassed = this.data.checks.filter((c) => c.ok).length;
    this.data.checksTotal = this.data.checks.length;
    fs.mkdirSync(this.evidenceDir, { recursive: true });
    fs.writeFileSync(path.join(this.evidenceDir, this.file), JSON.stringify(this.data, null, 2) + '\n');
  }
  async shot(page, name) {
    const rel = this.prefix + '-' + name + '.png';
    await page.screenshot(path.join(this.evidenceDir, rel));
    this.data.screenshots[name] = rel;
    return rel;
  }
}

async function serverSnapshot(options, projectId) {
  const url = options.origin + '/api/mira-projects/state' + (projectId ? '?project=' + encodeURIComponent(projectId) : '');
  const response = await fetch(url, { headers: { accept: 'application/json', cookie: options.cookie }, signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error('state API ' + url.split('?')[0] + ' returned HTTP ' + response.status);
  return response.json();
}

async function openProjectByName(page, name) {
  const point = await callPage(page, (wanted) => {
    const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
    const rows = Array.from(document.querySelectorAll('.mp4-index .mp4-prow')).filter(vis);
    const row = rows.find((r) => { const n = r.querySelector('.mp4-prow-name'); return (n ? String(n.innerText || '').trim() : String(r.innerText || '').trim()) === wanted; });
    if (!row) return null;
    row.scrollIntoView({ block: 'center' });
    const r = row.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }, name);
  if (!point) throw new Error('project row not found: ' + name);
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
  await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', buttons: 1, clickCount: 1 });
  await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', buttons: 0, clickCount: 1 });
  await page.waitFor("Boolean(document.querySelector('.mp4-tabpane') || document.querySelector('.mp4-frame'))", { timeoutMs: 30000, intervalMs: 200, description: 'project opens after clicking ' + name });
  await sleep(700);
}

async function openProjectChat(page, actions, name, sessionId) {
  await settleShell(page, actions);
  await gotoProjectsIndex(page, actions);
  await openProjectByName(page, name);
  return waitUntil(async () => {
    const c = await chatState(page, sessionId, 'write');
    return c.sessionId === sessionId && c.composer.found ? c : null;
  }, 30000, 'coordinator composer for ' + sessionId);
}

function inComposerAttachments(noteName) {
  const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const region = Array.from(document.querySelectorAll('[data-conversation-region="composer"]')).find(vis);
  if (!region) return { found: false };
  const cards = Array.from(region.querySelectorAll('[title]')).filter(vis).map((el) => ({ title: el.getAttribute('title'), text: String(el.innerText || '').replace(/\s+/g, ' ').trim(), tag: el.tagName }));
  const imgs = Array.from(region.querySelectorAll('img')).filter(vis).map((img) => {
    const btn = img.closest('button');
    return { src: String(img.getAttribute('src') || ''), complete: img.complete, naturalWidth: img.naturalWidth, naturalHeight: img.naturalHeight, alt: img.getAttribute('alt'), busy: btn ? btn.getAttribute('aria-busy') : null, buttonTitle: btn ? btn.getAttribute('title') : null };
  });
  return { found: true, cards, imgs, busyCount: Array.from(region.querySelectorAll('[aria-busy="true"]')).filter(vis).length };
}

function inAttachmentUi(sessionId, noteName) {
  const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const contents = Array.from(document.querySelectorAll('[data-conversation-content][data-conversation-session]')).filter(vis);
  const content = contents.find((el) => el.getAttribute('data-conversation-session') === sessionId) || null;
  if (!content) return { sessionFound: false };
  const groups = Array.from(content.querySelectorAll('[data-message-attachments]')).filter(vis);
  const group = groups[groups.length - 1] || null;
  const fileCards = group ? Array.from(group.querySelectorAll('span[title]')).map((el) => ({ title: el.getAttribute('title'), text: String(el.innerText || '').replace(/\s+/g, ' ').trim() })) : [];
  const imgs = group ? Array.from(group.querySelectorAll('img')).map((img) => {
    const btn = img.closest('button');
    return { src: String(img.getAttribute('src') || ''), complete: img.complete, naturalWidth: img.naturalWidth, naturalHeight: img.naturalHeight, alt: img.getAttribute('alt'), title: img.getAttribute('title'), buttonTitle: btn ? btn.getAttribute('title') : null, buttonAria: btn ? btn.getAttribute('aria-label') : null, busy: btn ? btn.getAttribute('aria-busy') : null };
  }) : [];
  return {
    sessionFound: true, groups: groups.length, groupFound: Boolean(group), text: group ? String(group.innerText || '').replace(/\s+/g, ' ').trim() : '',
    sessionTextTail: String(content.innerText || '').slice(-2000), fileCards, imgs,
    want: noteName,
  };
}

async function scrollAttachmentsIntoView(page) {
  await callPage(page, () => {
    const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
    const groups = Array.from(document.querySelectorAll('[data-message-attachments]')).filter(vis);
    const g = groups[groups.length - 1];
    if (g) g.scrollIntoView({ block: 'center' });
    return Boolean(g);
  });
  await sleep(250);
}

// Verify the real native user message: file card shows name/type/size; the image thumbnail loads from a blob preview.
async function verifyNativeMessage(page, ev, sid, label) {
  const noteBytes = Buffer.from(NOTE_BODY, 'utf8');
  const sizeText = nativeSizeText(noteBytes.length);
  const ui = await waitUntil(async () => {
    const u = await callPage(page, inAttachmentUi, sid, NOTE_NAME);
    const card = (u.fileCards || []).find((c) => c.title === NOTE_NAME);
    const img = (u.imgs || []).find((i) => i.complete && i.naturalWidth === 64 && i.naturalHeight === 48 && i.src.startsWith('blob:'));
    return card && /\bMD\b/.test(card.text) && card.text.includes(sizeText) && img ? u : null;
  }, 30000, label + ': native user message attachments rendered in session ' + sid);
  const card = ui.fileCards.find((c) => c.title === NOTE_NAME);
  const img = ui.imgs.find((i) => i.complete && i.naturalWidth === 64 && i.naturalHeight === 48 && i.src.startsWith('blob:'));
  ev.data.native = ui;
  ev.check(label + '.native.fileNameTypeSize', Boolean(card) && card.text.includes(NOTE_NAME) && /\bMD\b/.test(card.text) && card.text.includes(sizeText), card || null, { name: NOTE_NAME, meta: 'MD ' + sizeText });
  ev.check(label + '.native.imageThumbnailLoaded', Boolean(img) && img.src.startsWith('blob:') && img.complete && img.naturalWidth === 64 && img.naturalHeight === 48, img ? { ...img, src: img.src.slice(0, 60) } : null, { srcStartsWith: 'blob:', naturalWidth: 64, naturalHeight: 48, complete: true });
  const labels = img ? [img.alt, img.title, img.buttonTitle, img.buttonAria].filter(Boolean) : [];
  ev.check(label + '.native.imageNameLabel', labels.some((t) => String(t).includes(IMAGE_NAME)), labels, IMAGE_NAME);
  ev.check(label + '.native.imageReadyNotBusy', Boolean(img) && img.busy !== 'true', img ? { busy: img.busy } : null, 'not aria-busy');
  ev.check(label + '.native.userTextVisible', ui.sessionTextTail.includes(UPLOAD_TEXT), ui.sessionTextTail.slice(-300), UPLOAD_TEXT);
  await scrollAttachmentsIntoView(page);
  await ev.shot(page, label + '-native-message');
  return ui;
}

function inReadPane() {
  const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const pane = Array.from(document.querySelectorAll('.mp4-tabpane')).find(vis) || null;
  if (!pane) return { paneFound: false, rows: [] };
  const rows = Array.from(pane.querySelectorAll('.mp4-dfile')).filter(vis).map((d) => {
    const main = d.querySelector('button.mp4-dfile-main');
    const texts = main ? Array.from(main.querySelectorAll('.mp4-dfile-text > *')) : [];
    const prev = d.querySelector('button.mp4-dfile-dl');
    const anchor = d.querySelector('a.mp4-dfile-dl');
    const preview = d.querySelector('.mp4-dfile-preview');
    const img = preview ? preview.querySelector('img.mp4-dfile-img') : null;
    const content = preview ? (preview.querySelector('.mp4-dfile-md') || preview.querySelector('pre') || preview.querySelector('iframe.mp4-dfile-frame')) : null;
    return {
      name: texts[0] ? String(texts[0].innerText || '').trim() : '',
      meta: texts[1] ? String(texts[1].innerText || '').replace(/\s+/g, ' ').trim() : '',
      text: String(d.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 1500),
      readable: Boolean(main) && !main.disabled,
      previewLabel: prev ? prev.getAttribute('aria-label') : null,
      expanded: prev ? prev.getAttribute('aria-expanded') === 'true' : null,
      downloadLabel: anchor ? anchor.getAttribute('aria-label') : null,
      downloadHref: anchor ? anchor.getAttribute('href') : null,
      downloadPath: anchor ? (() => { const u = new URL(anchor.href, location.href); return u.origin === location.origin ? u.pathname + u.search : null; })() : null,
      downloadAttr: anchor ? anchor.hasAttribute('download') : false,
      previewKind: !preview ? null : preview.querySelector('img.mp4-dfile-img') ? 'image' : preview.querySelector('.mp4-dfile-md') ? 'markdown' : preview.querySelector('pre') ? 'text' : preview.querySelector('iframe.mp4-dfile-frame') ? 'frame' : 'other',
      previewText: content ? String(content.innerText || '').trim().slice(0, 4000) : '',
      previewError: preview && preview.querySelector('.mp4-err') ? String(preview.querySelector('.mp4-err').innerText || '').trim() : null,
      image: img ? { src: img.src, currentSrc: img.currentSrc, complete: img.complete, naturalWidth: img.naturalWidth, naturalHeight: img.naturalHeight, alt: img.getAttribute('alt') } : null,
    };
  });
  return { paneFound: true, filePane: Boolean(pane.querySelector('.mp4-filepane')), taskPane: Boolean(pane.querySelector('.mp4-task-manage')), rows };
}
const readPane = async (page) => callPage(page, inReadPane);

// Real browser-initiated download (anchor click) captured by Chromium into a host directory under this run.
async function clickDownload(page, ev, downloadRoot, label, item, fileName) {
  const dir = path.join(downloadRoot, label);
  fs.mkdirSync(dir, { recursive: true });
  // All browser downloads go to this run's own directory under .verify (never the host user's Downloads).
  await page.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: dir, eventsEnabled: true });
  const sel = 'a.mp4-dfile-dl[aria-label="下载 ' + item.name + '"]';
  ev.data.interactions.push('ui:download:' + label + ':' + item.name);
  await page.click(sel);
  const deadline = Date.now() + 15000;
  let bytes = null;
  let target = path.join(dir, fileName);
  while (Date.now() < deadline) {
    // Chromium applies the response's Content-Disposition filename (the stored basename) to an empty download attribute.
    // Record the file the browser actually saved instead of assuming the display name; its bytes must still match exactly.
    const saved = fs.readdirSync(dir).filter((name) => !name.endsWith('.crdownload')).map((name) => path.join(dir, name));
    for (const candidate of saved) {
      try { const st = fs.lstatSync(candidate); if (st.isFile() && !st.isSymbolicLink() && st.size === item.size) { bytes = fs.readFileSync(candidate); if (bytes.equals(item.bytes)) { target = candidate; break; } } } catch {}
    }
    if (bytes && bytes.equals(item.bytes)) break;
    await sleep(150);
  }
  if (!bytes) { try { bytes = fs.readFileSync(target); } catch {} }
  const rel = path.relative(optionsRunDir(ev), target).split(path.sep).join('/');
  const ok = Boolean(bytes) && bytes.equals(item.bytes);
  const actual = { savedAs: rel, bytes: bytes ? bytes.length : null, sha256: bytes ? sha256Hex(bytes) : null };
  ev.check(label + '.download.' + item.key, ok, actual, { bytes: item.size, sha256: item.sha256 });
  return { label, key: item.key, name: item.name, ...actual, ok };
}
let CURRENT_RUN_DIR = null;
function optionsRunDir(_ev) { return CURRENT_RUN_DIR; }

async function verifyPane(page, ev, options, label, items, ctx) {
  const deadline = Date.now() + 30000;
  let pane = null;
  while (Date.now() < deadline) {
    pane = await readPane(page);
    if (pane.paneFound && items.every((it) => pane.rows.some((r) => r.name === it.name))) break;
    await sleep(200);
  }
  if (!pane || !items.every((it) => pane.rows.some((r) => r.name === it.name))) {
    ev.check(label + '.rowsPresent', false, { rows: pane ? pane.rows.map((r) => r.name) : null }, items.map((it) => it.name));
    throw new Error(label + ': file rows missing from the real UI; wanted ' + items.map((it) => it.name).join(', ') + '; saw ' + JSON.stringify(pane ? pane.rows.map((r) => r.name) : null));
  }
  ev.check(label + '.paneKind', ctx.kind === 'task' ? pane.taskPane : pane.filePane, { filePane: pane.filePane, taskPane: pane.taskPane, rowCount: pane.rows.length }, ctx.kind);
  // The project file list is the full set; task detail shows at least the task deliverables (the three t6 files).
  if (ctx.exact !== false) {
    const names = pane.rows.map((r) => r.name).sort();
    const wanted = items.map((it) => it.name).sort();
    ev.check(label + '.exactRows', JSON.stringify(names) === JSON.stringify(wanted), { names, rowCount: pane.rows.length }, { names: wanted, rowCount: wanted.length });
  }
  const downloads = [];
  for (const item of items) {
    const row = pane.rows.find((r) => r.name === item.name);
    ev.check(label + '.rowMeta.' + item.key, Boolean(row) && row.meta.includes(item.dir) && row.meta.includes(pluginSizeText(item.size)) && row.meta.includes('第 1 版'), row ? { name: row.name, meta: row.meta, text: row.text.slice(0, 220) } : null, { name: item.name, dir: item.dir, size: pluginSizeText(item.size), version: '第 1 版' });
    ev.check(label + '.downloadLink.' + item.key, Boolean(row) && row.downloadLabel === '下载 ' + item.name && row.downloadAttr === true && typeof row.downloadPath === 'string' && row.downloadPath.startsWith('/api/mira-projects/file?') && row.downloadPath.includes('projectId=' + encodeURIComponent(ctx.projectId)) && row.downloadPath.includes('fileId=' + encodeURIComponent(item.fileId)) && !/[?&]inline=/.test(row.downloadPath), row ? { downloadLabel: row.downloadLabel, downloadHref: row.downloadHref, downloadPath: row.downloadPath, downloadAttr: row.downloadAttr } : null, { label: '下载 ' + item.name, attachmentRoute: true });
    ev.check(label + '.readable.' + item.key, Boolean(row) && row.readable === true && row.previewLabel === '预览 ' + item.name, row ? { readable: row.readable, previewLabel: row.previewLabel } : null, { readable: true, previewLabel: '预览 ' + item.name });
  }
  // Previews first, so the screenshot and the DOM evidence include the real rendered content.
  for (const item of items) {
    let row = pane.rows.find((r) => r.name === item.name);
    if (row.expanded !== true) {
      const sel = 'button.mp4-dfile-dl[aria-label="预览 ' + item.name + '"]';
      ev.data.interactions.push('ui:preview:' + label + ':' + item.name);
      await page.click(sel);
    }
    const loaded = await waitUntil(async () => {
      const p = await readPane(page);
      const r = p.rows.find((x) => x.name === item.name);
      if (!r || r.expanded !== true || r.previewKind === null || r.previewError) return null;
      if (item.kind === 'image') return r.image && r.image.complete && r.image.naturalWidth === 64 && r.image.naturalHeight === 48 && String(r.image.src).includes('inline=1') ? r : null;
      return r.previewText.includes(item.needle) ? r : null;
    }, 20000, label + ': preview of ' + item.name).catch((error) => ({ error: String(error && error.message ? error.message : error), row: pane.rows.find((x) => x.name === item.name) }));
    if (loaded && loaded.error) {
      ev.check(label + '.preview.' + item.key, false, loaded.row ? { error: loaded.error, previewKind: loaded.row.previewKind, previewText: loaded.row.previewText.slice(0, 300), previewError: loaded.row.previewError, image: loaded.row.image } : loaded.error, item.kind === 'image' ? { dimensions: '64x48', inline: true } : { contains: item.needle });
      continue;
    }
    row = loaded;
    if (item.kind === 'image') {
      const src = row.image ? String(row.image.src) : '';
      ev.check(label + '.preview.' + item.key, row.previewKind === 'image' && Boolean(row.image) && row.image.complete && row.image.naturalWidth === 64 && row.image.naturalHeight === 48 && src.includes('/api/mira-projects/file?') && src.includes('inline=1') && !row.previewError, { kind: row.previewKind, image: row.image ? { ...row.image, src } : null, error: row.previewError }, { kind: 'image', naturalWidth: 64, naturalHeight: 48, inlineRoute: true });
    } else {
      ev.check(label + '.preview.' + item.key, (row.previewKind === 'markdown' || row.previewKind === 'text') && row.previewText.includes(item.needle) && !row.previewError, { kind: row.previewKind, text: row.previewText.slice(0, 800), error: row.previewError }, { kind: 'markdown|text', contains: item.needle });
    }
    if (ctx.shots && ctx.shots[item.key]) await ev.shot(page, ctx.shots[item.key]);
  }
  ev.data[label] = { rows: pane.rows.map((r) => ({ name: r.name, meta: r.meta, readable: r.readable, previewKind: r.previewKind, previewText: r.previewText.slice(0, 500), image: r.image ? { src: r.image.src, complete: r.image.complete, naturalWidth: r.image.naturalWidth, naturalHeight: r.image.naturalHeight } : null })) };
  // All downloads: actual browser anchor clicks, saved bytes compared with the fixture / delivered source bytes.
  for (const item of items) {
    downloads.push(await clickDownload(page, ev, ctx.downloadRoot, label, item, item.name));
  }
  ev.data.downloads = (ev.data.downloads || []).concat(downloads);
  // The pane still shows the rendered previews and download controls after the last download.
  await ev.shot(page, label + '-files');
  return { downloads };
}

async function verifyApi(page, ev, label, projectId, items) {
  async function inFetch(url) {
    const res = await fetch(url, { credentials: 'same-origin', cache: 'no-store' });
    const buf = new Uint8Array(await res.arrayBuffer());
    const h = res.headers;
    return { status: res.status, contentType: h.get('content-type'), disposition: h.get('content-disposition'), nosniff: h.get('x-content-type-options'), csp: h.get('content-security-policy'), cache: h.get('cache-control'), bytes: Array.from(buf) };
  }
  for (const item of items) {
    const base = '/api/mira-projects/file?projectId=' + encodeURIComponent(projectId) + '&fileId=' + encodeURIComponent(item.fileId) + '&revision=' + item.revision;
    const dl = await callPage(page, inFetch, base);
    const dlBytes = Buffer.from(dl.bytes || []);
    const dlHeaders = { status: dl.status, contentType: dl.contentType, disposition: dl.disposition, nosniff: dl.nosniff, csp: dl.csp, cache: dl.cache };
    ev.check(label + '.api.download.' + item.key, dl.status === 200 && dl.contentType === 'application/octet-stream' && /^attachment\b/i.test(String(dl.disposition || '')) && dl.nosniff === 'nosniff' && String(dl.csp || '').includes("sandbox") && String(dl.csp || '').includes("default-src 'none'") && /no-store/i.test(String(dl.cache || '')) && dlBytes.equals(item.bytes), { ...dlHeaders, bytes: dlBytes.length, sha256: sha256Hex(dlBytes) }, { status: 200, contentType: 'application/octet-stream', disposition: 'attachment', nosniff: 'nosniff', csp: "sandbox; default-src 'none'", cache: 'no-store', bytes: item.size, sha256: item.sha256 });
    const pv = await callPage(page, inFetch, base + '&inline=1');
    const pvBytes = Buffer.from(pv.bytes || []);
    const pvHeaders = { status: pv.status, contentType: pv.contentType, disposition: pv.disposition, nosniff: pv.nosniff, csp: pv.csp, cache: pv.cache };
    const mimeOk = String(pv.contentType || '').startsWith(item.mime) && (item.mime.startsWith('text/') ? /charset=utf-8/i.test(String(pv.contentType || '')) : true);
    ev.check(label + '.api.preview.' + item.key, pv.status === 200 && mimeOk && /^inline\b/i.test(String(pv.disposition || '')) && /filename\*=UTF-8''/i.test(String(pv.disposition || '')) && pv.nosniff === 'nosniff' && String(pv.csp || '').includes("sandbox") && String(pv.csp || '').includes("default-src 'none'") && /no-store/i.test(String(pv.cache || '')) && pvBytes.equals(item.bytes), { ...pvHeaders, bytes: pvBytes.length, sha256: sha256Hex(pvBytes) }, { status: 200, contentTypeStartsWith: item.mime + (item.mime.startsWith('text/') ? '; charset=utf-8' : ''), disposition: 'inline', nosniff: 'nosniff', csp: "sandbox; default-src 'none'", cache: 'no-store', bytes: item.size, sha256: item.sha256 });
  }
}

function verifyStorage(ev, options, label, projectId, items) {
  const home = path.resolve(options.dshHome), runDir = path.resolve(options.runDir);
  const inside = (p, base) => p === base || p.startsWith(base + path.sep);
  const dir = sha256Hex(Buffer.from(projectId, 'utf8'));
  for (const item of items) {
    const blob = path.join(options.dshHome, 'mira-projects', '_files', dir, item.sha256);
    const resolved = path.resolve(blob);
    const rel = path.relative(runDir, resolved).split(path.sep).join('/');
    let info = { path: rel, regular: false, withinRunDir: inside(resolved, runDir), withinDshHome: inside(resolved, home) };
    let bytes = null;
    try { const st = fs.lstatSync(resolved); info.regular = st.isFile() && !st.isSymbolicLink(); bytes = fs.readFileSync(resolved); info.bytes = bytes.length; info.sha256 = sha256Hex(bytes); } catch (error) { info.error = String(error && error.message ? error.message : error); }
    ev.check(label + '.storage.profileBlob.' + item.key, info.regular && info.withinRunDir && info.withinDshHome && rel.startsWith('dsh-home/') && !path.isAbsolute(rel) && Boolean(bytes) && bytes.equals(item.bytes), info, { pathStartsWith: 'dsh-home/mira-projects/_files/', regularFile: true, bytes: item.size, sha256: item.sha256 });
  }
}

const DELIVERABLES = [
  { key: 'report', name: 'report.md', dir: 'deliverables', kind: 'markdown', needle: 'T6 report', needle2: '登录页交互与可访问性通过', spec: EXEC.report },
  { key: 'summary', name: 'summary.md', dir: 'deliverables', kind: 'markdown', needle: 'T6 summary', needle2: '第二段复核完成', spec: EXEC.summary },
  { key: 'afterRestart', name: 'after-restart.md', dir: 'deliverables', kind: 'markdown', needle: 'T6 after restart', needle2: '第三段交付已写入', spec: EXEC.after },
];

function itemsFromState(shared, project, runDir) {
  const byPath = new Map((project.files || []).map((f) => [f.path, f]));
  return shared.uploads.map((u) => {
    const bytes = fs.readFileSync(path.join(runDir, 'fixtures', 'files', u.name));
    const f = byPath.get(u.path); if (!f) throw new Error('registered upload missing from project state: ' + u.path);
    return { key: u.key, name: u.name, path: u.path, dir: 'uploads', mime: u.mime, bytes, size: bytes.length, sha256: u.sha256, kind: u.key === 'image' ? 'image' : 'markdown', needle: u.key === 'image' ? null : 'MIRA_T9_UPLOAD_NOTE_OK', fileId: f.id, revision: f.revision };
  }).concat(DELIVERABLES.map((d) => {
    const bytes = Buffer.from(d.spec.body, 'utf8'); const f = byPath.get(d.spec.path);
    if (!f) throw new Error('deliverable missing from project state: ' + d.spec.path);
    return { key: d.key, name: d.name, dir: d.dir, mime: 'text/markdown', bytes, size: bytes.length, sha256: sha256Hex(bytes), kind: d.kind, needle: d.needle, needle2: d.needle2, path: d.spec.path, fileId: f.id, revision: f.revision };
  }));
}

function metaOf(f) { return { id: f.id, path: f.path, revision: f.revision, sha256: f.sha256, size: f.size, mime: f.mime, by: f.by || null, versions: f.versions || null, latestRevision: f.latestRevision === undefined ? null : f.latestRevision }; }

function sameFilesAfterRefresh(reloadedFiles, filesAfterRestart, items) {
  const before = filesAfterRestart || [], after = reloadedFiles || [];
  return after.length === before.length && items.every((it) => {
    const f = after.find((x) => x.path === (it.path || it.dir + '/' + it.name));
    return Boolean(f && f.id === it.fileId && f.sha256 === it.sha256 && f.revision === it.revision);
  });
}

// A scenario may only report passed when every recorded check is green; otherwise the caller sees a failure.
function assertAllChecksPassed(checks) {
  const all = Array.isArray(checks) ? checks : [];
  const failed = all.filter((c) => c.ok !== true);
  if (!all.length || failed.length) throw new Error('files verification has ' + failed.length + ' non-ok check(s) of ' + all.length + (failed.length ? ': ' + failed.map((c) => c.name).join(', ') : ' (no checks executed)'));
}


async function runFilesBeforeRestart(page, options) {
  const prefix = options.prefix || 'files';
  CURRENT_RUN_DIR = options.runDir;
  const ev = new Evidence({ ...options, projectId: options.projectId, taskId: options.taskId }, 'files-attachments.json', prefix, 'mira.verify.files-deliverables/v1');
  const actions = [];
  let result = null;
  try {
    if (!options.projectId || !options.taskId) throw new Error('files flow needs the execution projectId and taskId');
    ev.data.projectId = options.projectId; ev.data.taskId = options.taskId;
    const fixturesDir = path.join(options.runDir, 'fixtures', 'files');
    fs.mkdirSync(fixturesDir, { recursive: true });
    const png = cleanPng(64, 48);
    const note = Buffer.from(NOTE_BODY, 'utf8');
    fs.writeFileSync(path.join(fixturesDir, IMAGE_NAME), png);
    fs.writeFileSync(path.join(fixturesDir, NOTE_NAME), note);
    ev.data.fixtures = {
      containerDir: '/verify/fixtures/files',
      [IMAGE_NAME]: { containerPath: '/verify/fixtures/files/' + IMAGE_NAME, bytes: png.length, sha256: sha256Hex(png), mime: 'image/png', dimensions: '64x48', colorType: '8-bit RGB clean PNG (no metadata/ICC/EXIF)' },
      [NOTE_NAME]: { containerPath: '/verify/fixtures/files/' + NOTE_NAME, bytes: note.length, sha256: sha256Hex(note), mime: 'text/markdown' },
    };
    ev.phase('fixtures', { files: [IMAGE_NAME, NOTE_NAME] });
    const sid = await (async () => { const s = (await serverSnapshot(options, options.projectId)).project; if (!s || s.id !== options.projectId) throw new Error('execution project is missing before upload'); ev.data.sessionId = s.coordinator.sessionId; return s.coordinator.sessionId; })();
    const before = (await serverSnapshot(options, options.projectId)).project;
    ev.data.baseline = { files: (before.files || []).map(metaOf), chatCount: (before.chat || []).length, coordinator: before.coordinator };
    await openProjectChat(page, actions, EXEC.projectName, sid);
    ev.phase('project-chat-open', { sessionId: sid, href: await page.evaluate('location.href.replace(/token=[^&#]+/, "token=<redacted>")') });

    // Native composer file input: real DOM.setFileInputFiles, the same onChange as the + menu / paste / drop path.
    ev.data.nativeUploadCaptureInstalled = await installNativeUploadCapture(page);
    const composerSelector = '[data-conversation-region="composer"] input[type="file"]';
    const input = await page.setInputFiles(composerSelector, [path.join(fixturesDir, IMAGE_NAME), path.join(fixturesDir, NOTE_NAME)]);
    ev.data.interactions.push('ui:setInputFiles:composer:2');
    ev.check('composer.nativeInput.multipleAllFiles', input.count === 2 && input.input && input.input.multiple === true && input.input.accept === '', input, { count: 2, multiple: true, accept: '' });
    const sizeText = nativeSizeText(note.length);
    let ready;
    try {
      ready = await waitUntil(async () => {
      const c = await callPage(page, inComposerAttachments, NOTE_NAME);
      if (!c.found || c.busyCount !== 0) return null;
      const card = (c.cards || []).find((x) => x.title === NOTE_NAME && x.tag !== 'INPUT');
      const img = (c.imgs || []).find((i) => i.complete && i.naturalWidth === 64 && i.naturalHeight === 48 && i.src.startsWith('blob:') && i.busy !== 'true');
      return card && /\bMD\b/.test(card.text) && card.text.includes(sizeText) && img ? c : null;
      }, 90000, 'native composer attachments uploaded/ready before submit');
    } catch (error) {
      ev.data.nativeUploadCapture = await readNativeUploadCapture(page);
      ev.data.composerAtFailure = await callPage(page, inComposerAttachments, NOTE_NAME);
      ev.phase('native-upload-not-ready');
      throw error;
    }
    ev.data.nativeUploadCapture = await readNativeUploadCapture(page);
    ev.data.composer = ready;
    const card = ready.cards.find((x) => x.title === NOTE_NAME && x.tag !== 'INPUT');
    const img = ready.imgs.find((i) => i.complete && i.naturalWidth === 64 && i.naturalHeight === 48 && i.src.startsWith('blob:'));
    ev.check('composer.fileCard.readyNameTypeSize', Boolean(card) && card.text.includes(NOTE_NAME) && /\bMD\b/.test(card.text) && card.text.includes(sizeText), card, { name: NOTE_NAME, meta: 'MD ' + sizeText });
    ev.check('composer.image.readyBlobPreview', Boolean(img) && img.complete && img.naturalWidth === 64 && img.naturalHeight === 48 && img.src.startsWith('blob:') && img.busy !== 'true', img ? { ...img, src: img.src.slice(0, 60) } : null, { complete: true, naturalWidth: 64, naturalHeight: 48, srcStartsWith: 'blob:', busy: 'not true' });
    ev.check('composer.uploadsNotPending', ready.busyCount === 0, { busyCount: ready.busyCount }, 0);
    await ev.shot(page, 'composer-ready');

    // Type the accompanying message in the native composer and press Enter (only possible after uploads became ready).
    await page.click('[data-composer-input]');
    await page.type('[data-composer-input]', UPLOAD_TEXT);
    ev.data.interactions.push('ui:type:' + UPLOAD_TEXT);
    await sleep(250);
    const draft = await chatState(page, sid, 'write');
    ev.check('composer.draftTyped', draft.composer.text.replace(/\s+/g, ' ').trim().includes(UPLOAD_TEXT), draft.composer.text, UPLOAD_TEXT);
    await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: '\r' });
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
    ev.data.interactions.push('ui:key:Enter');
    // Same as the proven chat sendTurn: after Enter, require the native draft to clear or the user node to appear.
    // Some native upload drafts keep focus but ignore a synthetic CDP Enter; a real click on the visible enabled
    // send button is the ordinary user path. Click it at most once, never retry the message or uploads.
    let submitted = false;
    let submittedVia = null;
    let postSubmit = null;
    const draftGone = (s) => !s.composer.text.includes(UPLOAD_TEXT) || s.nodes.some((n) => n.text.includes(UPLOAD_TEXT));
    const enterDeadline = Date.now() + 5000;
    while (Date.now() < enterDeadline) {
      const s = await chatState(page, sid, 'write');
      if (draftGone(s)) { submitted = true; submittedVia = 'enter'; postSubmit = s; break; }
      await sleep(100);
    }
    if (!submitted) {
      const s = await chatState(page, sid, 'write');
      const sendButton = s.buttons.find((b) => b.label === '发送消息' && !b.disabled);
      ev.data.submitAttempt = { enterIgnored: true, composer: s.composer, buttons: s.buttons };
      if (sendButton) {
        await page.click('button[aria-label="发送消息"]');
        ev.data.interactions.push('ui:click:send-button');
        const clickDeadline = Date.now() + 5000;
        while (Date.now() < clickDeadline) {
          const t = await chatState(page, sid, 'write');
          if (draftGone(t)) { submitted = true; submittedVia = 'send-button'; postSubmit = t; break; }
          await sleep(100);
        }
      }
    }
    ev.data.submit = { submitted, via: submittedVia, postSubmitComposer: postSubmit ? postSubmit.composer : null };
    ev.check('composer.submitted', submitted, { via: submittedVia, composer: (postSubmit || await chatState(page, sid, 'write')).composer }, 'draft sent (cleared or user node appears)');

    const finished = await waitUntil(async () => {
      const state = (await serverSnapshot(options, options.projectId)).project;
      const message = (state.chat || []).find((m) => String(m.text || '') === UPLOAD_TEXT);
      if (!message || !Array.isArray(message.attachments) || message.attachments.length !== 2) return null;
      const chat = await chatState(page, sid, 'write');
      if (chat.composer.text.trim().length !== 0 || chat.streamingMarkers !== 0) return null;
      if (!chat.rawText.includes(FINAL_REPLY)) return null;
      return { state, message, chat };
    }, 60000, 'native upload turn submitted, mirrored into project state and plain stub reply settled');
    const state = finished.state, message = finished.message;
    ev.check('turn.submittedAndReplied', finished.chat.composer.text.trim().length === 0 && finished.chat.streamingMarkers === 0 && finished.chat.rawText.includes(FINAL_REPLY), { composerCleared: finished.chat.composer.text.trim().length === 0, streamingMarkers: finished.chat.streamingMarkers, replyVisible: finished.chat.rawText.includes(FINAL_REPLY), finalReply: FINAL_REPLY }, { composerCleared: true, streamingMarkers: 0, replyVisible: true });
    ev.data.messageState = { id: message.id, seq: message.seq, text: message.text, attachments: message.attachments, author: message.author || null };

    // Registration: exactly two new project files under uploads/<date>/<sha8>-<name>, with fixture hashes/metadata and human/owner attribution.
    const beforePaths = new Set((before.files || []).map((f) => f.path));
    const afterFiles = state.files || [];
    const added = afterFiles.filter((f) => !beforePaths.has(f.path));
    ev.check('registration.twoFilesAdded', afterFiles.length === (before.files || []).length + 2 && added.length === 2, { before: before.files.length, after: afterFiles.length, added: added.map((f) => f.path) }, { added: 2 });
    const uploads = [];
    for (const spec of [{ key: 'image', name: IMAGE_NAME, mime: 'image/png', bytes: png }, { key: 'note', name: NOTE_NAME, mime: 'text/markdown', bytes: note }]) {
      const sha = sha256Hex(spec.bytes);
      const f = added.find((x) => x.path.endsWith('-' + spec.name));
      const pattern = new RegExp('^uploads/\\d{4}-\\d{2}-\\d{2}/' + sha.slice(0, 8) + '-' + spec.name.replace(/[.*+?^$()|[\]{}\\]/g, '\\$&') + '$');
      const ok = Boolean(f) && pattern.test(f.path) && f.sha256 === sha && f.size === spec.bytes.length && f.mime === spec.mime && f.revision === 1 && f.by && f.by.kind === 'human' && f.by.id === 'owner';
      ev.check('registration.' + spec.key, ok, f ? metaOf(f) : null, { pathPattern: pattern.source, sha256: sha, size: spec.bytes.length, mime: spec.mime, revision: 1, by: { kind: 'human', id: 'owner' } });
      if (!f) throw new Error('upload not registered as project file: ' + spec.name);
      uploads.push({ key: spec.key, name: spec.name, path: f.path, fileId: f.id, revision: f.revision, sha256: sha, size: spec.bytes.length, mime: spec.mime });
      const att = (message.attachments || []).find((a) => a.fileId === f.id);
      ev.check('registration.messageAttachment.' + spec.key, Boolean(att) && att.path === f.path && att.revision === 1 && att.latestRevision === 1, att || null, { fileId: f.id, path: f.path, revision: 1, latestRevision: 1 });
      if (!att) throw new Error('state message is missing imported attachment for ' + spec.name);
      const blob = path.join(options.dshHome, 'mira-projects', '_files', sha256Hex(Buffer.from(options.projectId, 'utf8')), sha);
      let stored = null; try { stored = fs.readFileSync(blob); } catch {}
      ev.check('registration.blobStoredInProfile.' + spec.key, Boolean(stored) && stored.equals(spec.bytes), { path: path.relative(options.runDir, blob).split(path.sep).join('/'), bytes: stored ? stored.length : null }, { under: '/verify/dsh-home/mira-projects/_files', bytes: spec.bytes.length, sha256: sha });
    }
    ev.check('registration.projectPathsStayRelative', afterFiles.every((f) => typeof f.path === 'string' && !path.posix.isAbsolute(f.path) && !/^[A-Za-z]:[\\/]/.test(f.path) && !f.path.includes('\\') && !f.path.includes('..') && !f.path.includes('/verify/')), afterFiles.map((f) => f.path), 'project-relative paths only');
    ev.data.registeredFiles = afterFiles.map(metaOf);
    ev.data.messageAttachments = message.attachments;

    // Native user message in the real conversation: correct name/type/size, loaded blob thumbnail, visible text.
    await verifyNativeMessage(page, ev, sid, 'before');

    const shared = { projectId: options.projectId, sessionId: sid, taskId: options.taskId, uploads, evidence: ev.file };
    const items = itemsFromState(shared, state, options.runDir);
    ev.data.items = items.map((it) => ({ key: it.key, name: it.name, path: it.path || it.dir + '/' + it.name, fileId: it.fileId, revision: it.revision, bytes: it.size, sha256: it.sha256, mime: it.mime }));
    ev.phase('native-upload-verified', { sessionId: sid, files: items.length });

    // API + profile storage for every uploaded file and worker deliverable.
    await verifyApi(page, ev, 'before', options.projectId, items);
    verifyStorage(ev, options, 'before', options.projectId, items);

    // Shared files list: both uploads + the three t6 deliverables, inline previews, real downloads.
    await clickTab(page, '共享文件', actions);
    await waitUntil(async () => { const p = await readPane(page); return p.filePane && items.every((it) => p.rows.some((r) => r.name === it.name)); }, 30000, 'shared files list renders uploads and worker deliverables');
    ev.phase('shared-files-list-open');
    const downloadRoot = path.join(options.runDir, 'downloads', prefix);
    await verifyPane(page, ev, options, 'shared', items, { kind: 'shared', exact: true, projectId: options.projectId, downloadRoot, shots: { image: 'shared-image-preview', note: 'shared-note-preview', report: 'shared-report-preview' } });

    // Task detail: the worker's workspace files are recorded as this task's deliverables, readable/downloadable from the task.
    await clickTab(page, '项目任务', actions);
    const rowSel = '.mp4-trow[data-task-id="' + options.taskId + '"] button.mp4-row';
    await page.waitFor('(() => { const el = document.querySelector(' + JSON.stringify(rowSel) + '); if (!el) return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; })()', { timeoutMs: 25000, description: 'execution task row visible for deliverables' });
    await page.click(rowSel);
    await page.waitFor("Boolean(document.querySelector('.mp4-task-manage'))", { timeoutMs: 25000, description: 'execution task detail open' });
    await sleep(900);
    const deliverables = items.filter((it) => it.dir === 'deliverables');
    ev.phase('task-detail-open', { taskId: options.taskId });
    await verifyPane(page, ev, options, 'task', deliverables, { kind: 'task', exact: false, projectId: options.projectId, downloadRoot, shots: { report: 'task-report-preview', afterRestart: 'task-after-restart-preview' } });
    // The task detail attributes the deliverables to the worker thread, from actual stored bytes.
    ev.check('task.deliverablesAttributedToWorker', deliverables.every((it) => { const f = afterFiles.find((x) => x.path === EXEC[it.key === 'afterRestart' ? 'after' : it.key].path); return f && f.by && typeof f.by === 'object' && Boolean(f.by.threadId || f.by.kind === 'worker'); }), deliverables.map((it) => { const f = afterFiles.find((x) => x.id === it.fileId); return { path: f.path, by: f.by }; }), 'worker attribution on each deliverable');

    assertAllChecksPassed(ev.data.checks);
    ev.data.status = 'passed'; ev.data.finishedAt = new Date().toISOString();
    result = { evidence: ev.file, checksPassed: ev.data.checks.filter((c) => c.ok).length, checksTotal: ev.data.checks.length, projectId: options.projectId, sessionId: sid, taskId: options.taskId, uploads, screenshots: Object.values(ev.data.screenshots), interactions: ev.data.interactions.slice() };
  } catch (error) {
    ev.data.status = 'failed'; ev.data.finishedAt = new Date().toISOString();
    ev.data.failure = { message: String(error && error.message ? error.message : error), stack: String(error && error.stack ? error.stack : '').slice(0, 5000) };
    try { await ev.shot(page, 'failure'); } catch {}
    throw error;
  } finally { ev.save(); }
  return result;
}

async function runFilesAfterRestart(page, options) {
  const prefix = options.prefix || 'files-restart';
  CURRENT_RUN_DIR = options.runDir;
  const shared = options.shared;
  const ev = new Evidence({ ...options, projectId: shared && shared.projectId, taskId: shared && shared.taskId }, 'files-attachments-after-restart.json', prefix, 'mira.verify.files-deliverables/v1');
  const actions = [];
  let result = null;
  try {
    if (!shared || !shared.projectId || !shared.sessionId || !shared.taskId) throw new Error('after-restart files flow needs the project/session/task ids from the before-restart flow');
    ev.data.projectId = shared.projectId; ev.data.taskId = shared.taskId; ev.data.sessionId = shared.sessionId;
    const fixturesDir = path.join(options.runDir, 'fixtures', 'files');
    ev.check('restart.fixturesStillInThisRun', fs.existsSync(path.join(fixturesDir, IMAGE_NAME)) && fs.existsSync(path.join(fixturesDir, NOTE_NAME)), { files: [IMAGE_NAME, NOTE_NAME] }, true);
    const sid = shared.sessionId;
    await openProjectChat(page, actions, EXEC.projectName, sid);
    const state = (await serverSnapshot(options, shared.projectId)).project;
    ev.check('restart.sameProjectAndSession', state && state.id === shared.projectId && state.coordinator && state.coordinator.sessionId === sid, state ? { projectId: state.id, coordinator: state.coordinator.sessionId } : null, { projectId: shared.projectId, coordinator: sid });
    if (!state || state.id !== shared.projectId || state.coordinator.sessionId !== sid) throw new Error('after restart the execution project or coordinator session changed');
    const items = itemsFromState(shared, state, options.runDir);
    ev.data.files = (state.files || []).map(metaOf);
    ev.phase('fresh-browser-after-full-restart', { sessionId: sid });

    // Persisted metadata: uploads keep their identity/attribution; deliverables keep the actual bytes.
    for (const u of shared.uploads) {
      const f = (state.files || []).find((x) => x.path === u.path);
      ev.check('restart.uploadMeta.' + u.key, Boolean(f) && f.id === u.fileId && f.revision === 1 && f.sha256 === u.sha256 && f.size === u.size && f.mime === u.mime && f.by && f.by.kind === 'human' && f.by.id === 'owner', f ? metaOf(f) : null, { path: u.path, fileId: u.fileId, revision: 1, sha256: u.sha256, size: u.size, mime: u.mime, by: { kind: 'human', id: 'owner' } });
    }
    for (const it of items.filter((x) => x.dir === 'deliverables')) {
      const f = (state.files || []).find((x) => x.path === EXEC[it.key === 'afterRestart' ? 'after' : it.key].path);
      ev.check('restart.deliverableMeta.' + it.key, Boolean(f) && f.sha256 === it.sha256 && f.size === it.size && f.mime === 'text/markdown' && f.revision === it.revision && f.by && Boolean(f.by.threadId || f.by.kind === 'worker'), f ? metaOf(f) : null, { path: it.path, sha256: it.sha256, size: it.size, mime: 'text/markdown', revision: it.revision, workerAttribution: true });
    }
    const message = (state.chat || []).find((m) => String(m.text || '') === UPLOAD_TEXT);
    const attOk = Boolean(message) && Array.isArray(message.attachments) && message.attachments.length === 2 && shared.uploads.every((u) => message.attachments.some((a) => a.fileId === u.fileId && a.path === u.path && a.revision === 1 && a.latestRevision === 1));
    ev.check('restart.messageAttachmentsIntact', attOk, message ? { id: message.id, seq: message.seq, text: message.text, attachments: message.attachments } : null, shared.uploads.map((u) => ({ fileId: u.fileId, path: u.path, revision: 1, latestRevision: 1 })));
    const chat = await chatState(page, sid, 'write');
    ev.check('restart.conversationHistoryHostsMessage', chat.rawText.includes(UPLOAD_TEXT) && chat.rawText.includes(FINAL_REPLY), { userText: chat.rawText.includes(UPLOAD_TEXT), reply: chat.rawText.includes(FINAL_REPLY) }, { userText: true, reply: true });

    // Native attachments after a fresh browser on the restarted Web process.
    await verifyNativeMessage(page, ev, sid, 'after-restart');

    // API inline preview + attachment download, and profile storage, still served from the same profile after restart.
    await verifyApi(page, ev, 'after-restart', shared.projectId, items);
    verifyStorage(ev, options, 'after-restart', shared.projectId, items);

    const downloadRoot = path.join(options.runDir, 'downloads', prefix);
    // Shared files list after restart: all five files still listed, previews render and downloads match bytes.
    await clickTab(page, '共享文件', actions);
    await waitUntil(async () => { const p = await readPane(page); return p.filePane && items.every((it) => p.rows.some((r) => r.name === it.name)); }, 30000, 'shared files list after restart');
    ev.phase('shared-files-list-after-restart');
    await verifyPane(page, ev, options, 'restartShared', items, { kind: 'shared', exact: true, projectId: shared.projectId, downloadRoot, shots: { image: 'restart-shared-image-preview', note: 'restart-shared-note-preview' } });

    // Task detail after restart: task deliverables still listed, previewable, downloadable.
    await clickTab(page, '项目任务', actions);
    const rowSel = '.mp4-trow[data-task-id="' + shared.taskId + '"] button.mp4-row';
    await page.waitFor('(() => { const el = document.querySelector(' + JSON.stringify(rowSel) + '); if (!el) return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; })()', { timeoutMs: 25000, description: 'execution task row after restart' });
    await page.click(rowSel);
    await page.waitFor("Boolean(document.querySelector('.mp4-task-manage'))", { timeoutMs: 25000, description: 'execution task detail after restart' });
    await sleep(900);
    const deliverables = items.filter((it) => it.dir === 'deliverables');
    ev.phase('task-detail-after-restart', { taskId: shared.taskId });
    await verifyPane(page, ev, options, 'restartTask', deliverables, { kind: 'task', exact: false, projectId: shared.projectId, downloadRoot, shots: { report: 'restart-task-report-preview' } });

    // A page refresh in this restarted browser: history, native attachments, list, previews and downloads again.
    ev.phase('page-refresh');
    await page.reload({ timeoutMs: 60000 });
    await openProjectChat(page, actions, EXEC.projectName, sid);
    const chatReload = await chatState(page, sid, 'write');
    ev.check('refresh.conversationStillHostsMessage', chatReload.rawText.includes(UPLOAD_TEXT) && chatReload.rawText.includes(FINAL_REPLY), { userText: chatReload.rawText.includes(UPLOAD_TEXT), reply: chatReload.rawText.includes(FINAL_REPLY) }, { userText: true, reply: true });
    await verifyNativeMessage(page, ev, sid, 'after-refresh');
    const reloaded = (await serverSnapshot(options, shared.projectId)).project;
    ev.check('refresh.filesUnchanged', sameFilesAfterRefresh(reloaded.files, state.files, items), (reloaded.files || []).map(metaOf), 'same ids, revisions, hashes as after restart');
    await clickTab(page, '共享文件', actions);
    await waitUntil(async () => { const p = await readPane(page); return p.filePane && items.every((it) => p.rows.some((r) => r.name === it.name)); }, 30000, 'shared files list after page refresh');
    await verifyPane(page, ev, options, 'refreshShared', items, { kind: 'shared', exact: true, projectId: shared.projectId, downloadRoot, shots: { image: 'refresh-shared-image-preview' } });

    assertAllChecksPassed(ev.data.checks);
    ev.data.status = 'passed'; ev.data.finishedAt = new Date().toISOString();
    result = { evidence: ev.file, checksPassed: ev.data.checks.filter((c) => c.ok).length, checksTotal: ev.data.checks.length, projectId: shared.projectId, sessionId: sid, taskId: shared.taskId, screenshots: Object.values(ev.data.screenshots), interactions: ev.data.interactions.slice() };
  } catch (error) {
    ev.data.status = 'failed'; ev.data.finishedAt = new Date().toISOString();
    ev.data.failure = { message: String(error && error.message ? error.message : error), stack: String(error && error.stack ? error.stack : '').slice(0, 5000) };
    try { await ev.shot(page, 'failure'); } catch {}
    throw error;
  } finally { ev.save(); }
  return result;
}

export { runFilesBeforeRestart, runFilesAfterRestart, cleanPng, nativeSizeText, itemsFromState, sameFilesAfterRefresh, assertAllChecksPassed };
