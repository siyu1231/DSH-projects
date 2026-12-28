## Agent skills

### Issue tracker

Issues and specs live as GitHub issues in this repo. See `docs/agents/issue-tracker.md`.

### Triage labels

Five canonical labels: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

There is currently no root `GLOSSARY.md` and no `docs/adr/` directory. If either exists (they are created lazily), read it before exploring; see `docs/agents/domain.md`.

### Verification and CI (Node 24)

Use Node `^24.22.3 || >=26.13.1`; from the repo root install root and plugin dependencies once (`npm ci`, `npm install --prefix plugin --no-package-lock`), then run `npm run check` (lint/no-undef + verify-lane self-tests + regular plugin tests + `git diff --check`). See `docs/agents/guardrails.md` and `.github/workflows/ci.yml`. The isolated Docker Web E2E `node scripts/verify/verify.mjs` is the only compatibility acceptance and is separate from these checks.

### Safe cleanup and evidence

Never use recursive shell deletion (`rm -rf`, `Remove-Item -Recurse`, `rd /s`, `rmdir /s`). Delete only through `node scripts/cleanup.mjs ...` (Node `fs.rmSync` behind realpath/lstat checks); archive retained evidence with `node scripts/archive-evidence.mjs ...` instead of deleting it. Full commands and guarantees: `docs/agents/guardrails.md`.
