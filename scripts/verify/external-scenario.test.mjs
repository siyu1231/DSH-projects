// Deterministic fake-DOM checks for the external-runner UI observer. These do not replace the real Web E2E:
// they pin down which pane may be read and which mouse events count as landing on the intended task row.
import test from 'node:test';
import assert from 'node:assert/strict';
import { inspectExternalPanes, clickLandedOnExpectedTarget } from './lib/external-scenario.mjs';

const rect = (left = 800, top = 40, width = 600, height = 840) => ({ left, top, width, height, right: left + width, bottom: top + height });
const win = { innerWidth: 1440, innerHeight: 900, getComputedStyle: (el) => el.style || { display: 'block', visibility: 'visible', opacity: '1', contentVisibility: 'visible' } };

class FakePane {
  constructor(config = {}) {
    this.config = config;
    this.tagName = 'DIV'; this.className = 'mp4-tabpane'; this.style = config.style || { display: 'block', visibility: 'visible', opacity: '1', contentVisibility: 'visible' };
  }
  checkVisibility() { return this.config.checks !== false; }
  getBoundingClientRect() { return this.config.rect || rect(); }
  closest() { return this.config.hiddenAncestor ? {} : null; }
  contains(node) { return Boolean(node && node.owner === this); }
  get innerText() { return this.config.text || ''; }
  querySelectorAll(selector) {
    if (selector === '.mp-composer textarea') return (this.config.placeholders || []).map((placeholder) => ({
      owner: this, getAttribute: (name) => name === 'placeholder' ? placeholder : null, value: this.config.draft || '',
      closest: (sel) => sel === '.mp-composer' ? { owner: this, querySelector: (s) => s === 'button.mp-send' ? this.config.sendButton || null : null } : null,
    }));
    if (selector === 'ol.mp4-tline li') return (this.config.lines || []).map((text) => ({ innerText: text, getBoundingClientRect: () => rect() }));
    if (selector === '.mp4-trow' && this.config.row) return [this.config.row];
    return [];
  }
  querySelector(selector) {
    if (selector === 'button.mp4-tline-more') return this.config.more ? { innerText: '更早的 1 条', click() { this.clicked = true; } } : null;
    if (selector === '.mp4-setline-plain') return this.config.status ? { innerText: this.config.status } : null;
    if (selector === '.mp4-task-manage') return this.config.manage ? {} : null;
    if (selector === '.mp4-tgroups') return this.config.groups ? {} : null;
    return null;
  }
}
const pointIn = (pane) => {
  const r = pane.getBoundingClientRect();
  return (x, y) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
};
const docFor = (panes, hitAt) => ({ querySelectorAll: (sel) => sel === '.mp4-tabpane' ? panes : [], elementFromPoint: hitAt });
const hitOn = (panes) => (x, y) => {
  for (const pane of panes) if (pointIn(pane)(x, y)) { const hit = { owner: pane, tagName: 'SECTION', className: 'active-child' }; return hit; }
  return null;
};
const overlay = { tagName: 'DIV', className: 'modal-backdrop' };

test('a pane whose CSS visibility check fails is not active even if its layout rectangle is non-empty', () => {
  const hidden = new FakePane({ checks: false, text: '执行输出：stale hidden task', placeholders: ['给 Codex 留言'], manage: true });
  const snap = inspectExternalPanes({ expectedLabel: 'Codex' }, docFor([hidden], () => hidden), win);
  assert.equal(snap.activeCount, 0); assert.equal(snap.paneActive, false); assert.equal(snap.read, undefined);
  assert.match(snap.details[0].reasons.join(' '), /checkVisibility/);
});

test('a visible pane covered at its usable centre is not active and yields no read', () => {
  const covered = new FakePane({ text: 'old task output', placeholders: ['给 Codex 留言'], manage: true });
  const snap = inspectExternalPanes({ expectedLabel: 'Codex' }, docFor([covered], () => overlay), win);
  assert.equal(snap.activeCount, 0); assert.equal(snap.paneActive, false); assert.equal(snap.read, undefined);
  assert.match(snap.details[0].reasons.join(' '), /covered/);
});

test('two simultaneously active panes are rejected as ambiguous rather than choosing the first', () => {
  const first = new FakePane({ rect: rect(800, 40, 300, 840), placeholders: ['给 Codex 留言'], manage: true });
  const second = new FakePane({ rect: rect(1100, 40, 300, 840), placeholders: ['给 Claude Code 留言'], manage: true });
  const snap = inspectExternalPanes({ expectedLabel: 'Codex' }, docFor([first, second], hitOn([first, second])), win);
  assert.equal(snap.activeCount, 2, JSON.stringify(snap.details)); assert.equal(snap.ambiguous, true); assert.equal(snap.paneActive, false); assert.equal(snap.read, undefined);
  assert.match(snap.error, /ambiguous active task panes/);
});

test('the old Claude pane is never returned as the requested Codex task even while it is uniquely active', () => {
  const oldPane = new FakePane({ text: '克劳德：旧任务答复\n执行输出：旧内容', lines: ['克劳德：旧任务答复'], placeholders: ['给 Claude Code 留言'], manage: true });
  const doc = docFor([oldPane], () => oldPane);
  const rejected = inspectExternalPanes({ expectedLabel: 'Codex' }, doc, win);
  assert.equal(rejected.activeCount, 1); assert.equal(rejected.identityMatch, false); assert.equal(rejected.paneActive, false); assert.equal(rejected.read, undefined);
  assert.deepEqual(rejected.details[0].placeholders, ['给 Claude Code 留言']);
  assert.match(rejected.error, /requested task runner Codex/);
  const accepted = inspectExternalPanes({ expectedLabel: 'Claude Code' }, doc, win);
  assert.equal(accepted.paneActive, true); assert.deepEqual(accepted.read.lines, ['克劳德：旧任务答复']);
});

test('only a uniquely active pane with the target runner composer is read and expanded', () => {
  const codex = new FakePane({ text: '执行了 1 步\n执行输出：Codex 第一轮完成', lines: ['执行输出：Codex 第一轮完成'], placeholders: ['给 Codex 留言'], manage: true, more: true, status: '自动执行', draft: '继续', sendButton: { disabled: false, getAttribute: () => null } });
  const doc = docFor([codex], () => codex);
  const snap = inspectExternalPanes({ expectedLabel: 'Codex' }, doc, win);
  assert.equal(snap.paneActive, true); assert.deepEqual(snap.read.lines, ['执行输出：Codex 第一轮完成']); assert.equal(snap.read.statusLine, '自动执行');
  assert.deepEqual(snap.read.composerPlaceholders, ['给 Codex 留言']); assert.equal(snap.read.composer.found, true); assert.equal(snap.read.composer.draft, undefined);
  assert.equal(snap.read.composer.value, '继续'); assert.equal(snap.read.composer.disabled, false); assert.equal(snap.read.hasTaskManage, true);
  const expanded = inspectExternalPanes({ expectedLabel: 'Codex', expandTimeline: true }, doc, win);
  assert.equal(expanded.clickedMore, true); assert.equal(expanded.read, undefined);
  const wrong = inspectExternalPanes({ expectedLabel: 'Claude Code', expandTimeline: true }, doc, win);
  assert.equal(wrong.clickedMore, undefined); assert.equal(wrong.paneActive, false);
});

test('a mouse completion counts only when trusted, aimed at the located button, and still within its rect', () => {
  const expected = [800, 200, 120, 32];
  const landed = { isTrusted: true, type: 'click', eventHit: true, withinRect: true, clientX: 860, clientY: 216, targetRect: [800, 200, 120, 32] };
  assert.equal(clickLandedOnExpectedTarget(landed, expected), true);
  assert.equal(clickLandedOnExpectedTarget({ ...landed, isTrusted: false }, expected), false, 'script-created click is not real input');
  assert.equal(clickLandedOnExpectedTarget({ ...landed, eventHit: false }, expected), false, 'hit an overlay or another row');
  assert.equal(clickLandedOnExpectedTarget({ ...landed, withinRect: false, targetRect: [800, 500, 120, 32] }, expected), false, 'row moved away before release');
  assert.equal(clickLandedOnExpectedTarget({ ...landed, clientY: 300 }, expected), false, 'coordinates outside the target');
  assert.equal(clickLandedOnExpectedTarget(null, expected), false);
});

test('a covered task-row button is reported as a locator miss and gets no click probe', () => {
  const button = { tagName: 'BUTTON', className: 'mp4-row', owner: null, getBoundingClientRect: () => rect(820, 200, 160, 36), scrollIntoView() {}, contains(node) { return node === this; } };
  const row = { getAttribute: (name) => name === 'data-task-id' ? 't_target' : null, querySelector: (sel) => sel === 'button.mp4-row' ? button : null };
  const pane = new FakePane({ groups: true, row }); button.owner = pane; // the row belongs to the pane, but the button must be hit directly
  const fakeWin = { ...win };
  const snap = inspectExternalPanes({ locateTaskId: 't_target', probeToken: 'probe-1' }, docFor([pane], () => pane), fakeWin);
  assert.equal(snap.locator.found, true); assert.equal(snap.locator.hitOk, false); assert.equal(fakeWin.__miraVerifyTaskClick, undefined);
});
