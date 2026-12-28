// Lifecycle shared by verify.mjs browser steps.
// Scenario callbacks still own their checks, evidence shape and user-facing wording;
// this owns launching a fresh browser, opening the current Web URL and always closing both.
import path from 'node:path';

export function createBrowserStep({ step, launchBrowser, executablePath, runDir, getLaunchUrl, readSaved, record, log, LaneError, truncate }) {
  const passed = (result) => ({ status: 'passed', ...result, evidence: 'evidence/' + result.evidence });
  const failed = (error, saved, evidenceFile) => ({
    status: 'failed',
    evidence: 'evidence/' + evidenceFile,
    checksPassed: saved?.checksPassed ?? null,
    checksTotal: saved?.checksTotal ?? null,
    failure: truncate(saved?.failure?.message ?? String(error?.message ?? error), 2500),
    screenshots: saved?.screenshots ?? {},
    failedChecks: saved?.checks?.filter((check) => !check.ok)?.map((check) => ({ name: check.name, actual: truncate(JSON.stringify(check.actual ?? null), 600) })) ?? [],
  });

  return async function browserStep(options) {
    const { name, dir, before, run, success, errorMessage, evidenceFile = name + '.json' } = options;
    const onPassed = options.passed ?? passed;
    const onFailed = options.failed ?? ((error, saved) => failed(error, saved, evidenceFile));
    // Evidence keys have always been camelCase versions of the step names.
    const evidenceKey = name.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
    return step(name, async () => {
      // Preconditions run before lifecycle handling, so a missing launch URL/session
      // or incomplete prior scenario still throws directly without a browser failure record.
      if (before) await before();
      let browser = null;
      let page = null;
      try {
        // ponytail: fixed headless launch/60s navigation for every step; add per-step options when a real scenario needs them.
        browser = await launchBrowser({ executablePath, userDataDir: path.join(runDir, 'browser-' + dir), headless: true });
        page = await browser.newPage();
        await page.goto(getLaunchUrl(), { timeoutMs: 60000 }); // read at execution time: restarts replace the token/cookie URL
        const result = await run(page);
        record.evidence[evidenceKey] = onPassed(result);
        log(success(result));
        return result;
      } catch (error) {
        let saved = null;
        try { saved = readSaved(evidenceFile); } catch {}
        record.evidence[evidenceKey] = onFailed(error, saved, evidenceFile);
        throw new LaneError(name, errorMessage(error, saved));
      } finally {
        try { if (page) await page.close(); } catch {}
        try { if (browser) await browser.close(); } catch {}
      }
    });
  };
}
