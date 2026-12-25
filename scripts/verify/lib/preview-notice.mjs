// Acknowledge DSH's first-run preview notice through its real Continue button.
// The click starts an async settings write: the button disables while saving and
// only unmounts after the Host confirms the write. Under a loaded cold start that
// acknowledgement can take well over the old fixed 800 ms sleep, so wait for the
// dialog to actually disappear; retry only a click that stayed ready or reported
// an error, never a save that is still in flight.
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const NOTICE_STATE = `(() => {
  const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
  const visible = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const button = Array.from(document.querySelectorAll('button,[role="button"],a')).find((el) => visible(el) && norm(el.innerText || el.getAttribute('aria-label')) === '继续');
  if (!button) return 'absent';
  if (button.disabled || button.getAttribute('aria-disabled') === 'true') return 'saving';
  if (Array.from(document.querySelectorAll('[role="alert"]')).some((el) => visible(el) && norm(el.innerText))) return 'failed';
  return 'ready';
})()`;

export async function dismissPreviewNotice(page, options = {}) {
  const { actions, action = 'dismiss-preview-notice', timeoutMs = 120000, settleMs = 1500, pollMs = 250, maxClicks = 3, sleep = defaultSleep, now = Date.now } = options;
  const started = now();
  let clicks = 0;
  let lastClickAt = -Infinity;
  let last = 'ready';
  let observedSaving = false;
  while (now() - started < timeoutMs) {
    last = await page.evaluate(NOTICE_STATE);
    if (last === 'absent') return { clicks, acknowledged: true, observedSaving, waitedMs: now() - started };
    if (last === 'saving') { observedSaving = true; await sleep(pollMs); continue; }
    if (clicks >= maxClicks) break;
    // Right after a real click React may not have rendered the disabled state yet; give it one settle window before treating a still-ready button as dropped or failed.
    if (clicks > 0 && now() - lastClickAt < settleMs) { await sleep(pollMs); continue; }
    await page.clickText('继续', { timeoutMs: 5000 });
    clicks += 1;
    lastClickAt = now();
    if (actions) actions.push(clicks === 1 ? action : `${action}:retry:${clicks}`);
    await sleep(pollMs);
  }
  throw new Error(`DSH preview notice was not acknowledged within ${timeoutMs} ms (clicks ${clicks}, last state ${last}, observed saving ${observedSaving})`);
}
