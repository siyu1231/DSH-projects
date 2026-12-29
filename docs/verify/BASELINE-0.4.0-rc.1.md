# Verification baseline — DSH 0.4.0-rc.1 upgrade

> **STATUS: PASS** — isolated Web E2E run `20261228T024831-44aefde3` passed **40/40** steps on working tree HEAD `c6a0052` plus the three-file upgrade diff (uncommitted).

This is the current DSH 0.4.x verification baseline for `dsh-mira-projects`. It supersedes the DSH 0.3.0-rc.5 baseline for current support without rewriting history: [`BASELINE.md`](BASELINE.md) (first passing run) and [`ACCEPTANCE.md`](ACCEPTANCE.md) (DSH 0.3.x final acceptance) remain unchanged. Raw evidence, logs, installed packages and ephemeral runtime credentials stay only in the gitignored run directory; nothing below contains a secret.

## Run identity and candidate

| Field | Value |
| --- | --- |
| Run id | `20261228T024831-44aefde3` |
| Run record | `.verify/runs/20261228T024831-44aefde3/run.json` (`schema: mira.verify.run/v1`) |
| Command | `node scripts/verify/verify.mjs` from `E:\code\DSH-projects` (host Node `v24.22.3`, Windows x64) |
| Started – finished (UTC) | `2026-12-28T02:48:31.548Z` – `2026-12-28T03:45:23.442Z` |
| Wall duration | `3411894` ms (~56 min 52 s; `npm-install` alone took 177,121 ms) |
| Result | **PASS** — 40/40 steps passed, 0 failed, `failure: null`, `currentStep: null` |
| Host Docker server | 29.3.1 (Docker Desktop, Linux containers) |
| Candidate | Branch `main`, HEAD `c6a0052a6786d2ea8cf8d53cbc0dbc7324b26fbb`; **working tree not clean at run time** |
| Modified files at run time | Exactly 3 tracked files, 8 insertions / 8 deletions total: `plugin/package.json` (5+/5−), `scripts/verify/verify.mjs` (2+/2−), `scripts/verify/debug.mjs` (1+/1−). The run directory copy of `plugin/package.json` is byte-identical to the worktree file; `plugin/lib/` is unchanged from HEAD. |

This is an upgrade verification run on the uncommitted working tree, not a strict clean-tip final acceptance of a committed merge candidate. Nothing was committed, pushed or installed into a real profile. After the run, only documentation and user-facing version-label strings in `scripts/verify/verify.mjs` were changed; verification logic was not changed.

## What changed for DSH 0.4.0-rc.1

- `plugin/package.json`: `engines.dsh` → `^0.4.0-rc.1`; peer dependencies `@deepseek-ai/cordis` → `~4.3.0`, `@deepseek-ai/dsh-agent` / `@deepseek-ai/dsh-llm` / `@deepseek-ai/dsh-tools` → `^0.4.0-rc.1`.
- `scripts/verify/verify.mjs` and `scripts/verify/debug.mjs`: `DSH_VERSION` → `0.4.0-rc.1` (the lane pins `@deepseek-ai/dsh@0.4.0-rc.1`).
- No `plugin/lib/` code change was needed: the full lane found no 0.3 → 0.4 compatibility break in the exercised product paths.

## Versions (observed)

Evidence: `evidence/versions.json`, `evidence/browser-profile.json`, `evidence/model-stub-probe.json`, and `run.json` (`versions`, `planned`, `host`, `images`).

| Component | Observed |
| --- | --- |
| Host Node | `v24.22.3` on `win32` / `x64` |
| DSH package / CLI | `@deepseek-ai/dsh@0.4.0-rc.1`; installed and CLI `--version` `0.4.0-rc.1` |
| Container Node / npm / pnpm | Node `v24.22.3`; npm `11.19.1`; pnpm `10.34.10` (`pnpm@10.34.10`) |
| Plugin | `dsh-mira-projects@0.1.0`, requested `link:/verify/plugin`, `bundleActivated: true`; profile manifest `dsh-home/profiles/web/package.json` |
| Model stub | In-container deterministic stub on `127.0.0.1:4010/v1`; provider `mira-stub`, model `mira-stub-model`, reply `MIRA_STUB_OK`; 9/9 probe checks passed |
| Base image (pinned, shared) | `docker.m.daocloud.io/library/node@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530` (tag `docker.m.daocloud.io/library/node:24.22.3-bookworm-slim`) |
| Per-run derived image | tag `mira-verify-20261228t024831-44aefde3-node24:local`, id `sha256:642294b09843cf94fc7cd2a5b8aaf692512b21fb26e9bb546fe5bd00f24055b3` (removed by teardown) |

## Fast checks (host, temp fixtures only)

Final run after the documentation and version-label edits, with host Node `v24.22.3` on `PATH`: `npm run check` exited `0`.

- `lint`: passed.
- Lane self-tests (`scripts/verify/*.test.mjs`): 150 tests, 150 passed, 0 failed, 0 skipped.
- Regular plugin suite: 734 tests, 727 passed, 0 failed, 7 skipped (the two explicitly excluded legacy device-bridge files are optional and not part of this suite).
- `git diff --check`: passed; `[check] PASS on Node v24.22.3`.

The same gates passed before the E2E run. These fast checks are not compatibility acceptance; the isolated lane below is.

## Isolation and teardown

- Harness: real `dsh --profile web` on `@deepseek-ai/dsh@0.4.0-rc.1` in an unprivileged Linux container (`--user 1000:1000`, `--cap-drop ALL`, no added capabilities, `no-new-privileges:true`, read-only root filesystem, default bridge network), driven by real headless Chromium against the local deterministic model stub; no host DSH fallback.
- Container `mira-verify-20261228T024831-44aefde3-web`; exactly one bind mount `<repo>/.verify/runs/20261228T024831-44aefde3` → `/verify` (rw); only `127.0.0.1:13297` → container `3080/tcp` published; isolated `DSH_HOME`, home, cache and temp under `/verify`; telemetry disabled; only local stub credential.
- `run.json.isolation.observed.checks`: all 9 contract checks passed (ownership labels, user/capabilities, no-new-privileges/read-only, network/loopback port, namespaces/devices, single mount, environment, in-container mountinfo, HTTP auth handshake). `isolation-evidence` re-checked Docker inspect (initial + final) and in-container env/mountinfo.
- Teardown inspected and removed only the owned run container and per-run image; the complete run directory and evidence were kept. Pre-existing host containers/images (e.g. `hindsight`) were not named for removal and no host profile/data was mounted.

## Steps and results

Authoritative source: `run.json` `steps[]` (40 passed, 0 failed), `artifacts` and `evidence` (relative to the run directory). "Checks" are structured assertions reported in each step evidence JSON; non-browser bootstrap steps have no separate structured count.

| # | Step | Checks | ms | Key evidence |
| --- | --- | --- | ---: | --- |
| 1 | `docker-preflight` | — | 168 | `run.json`, `logs/host.log` |
| 2 | `image-build` | — | 1,782 | `harness/Dockerfile`, `logs/docker-build.log` |
| 3 | `container-create` | — | 551 | `evidence/docker-inspect-initial.json` |
| 4 | `npm-install` | — | 177,121 | `logs/npm-install.log`, `install/`, `npm-cache/` |
| 5 | `plugin-install` | — | 4,476 | `logs/plugin-install.log`, `dsh-home/profiles/web/package.json` |
| 6 | `version-check` | — | 1,833 | `evidence/versions.json` |
| 7 | `config-dump` | — | 1,618 | `evidence/dsh-config-dump.txt` |
| 8 | `model-stub-probe` | — | 218 | `evidence/model-stub-probe.json`, `logs/model-stub.log` |
| 9 | `launch-runtime` | — | 1 | `runtime.json`, `logs/dsh-command.txt` |
| 10 | `web-startup` | — | 46,688 | `evidence/web-startup.txt`, `logs/dsh-web.log` |
| 11 | `web-auth-handshake` | — | 5,539 | `evidence/web-session.json`, `evidence/web-index.headers.json`, `evidence/web-index.html` |
| 12 | `http-route-roundtrip` | — | 29 | `evidence/http-route-roundtrip.json` |
| 13 | `browser-render` | — | 10,389 | `evidence/browser-render.json`, `evidence/web-rendered.png` |
| 14 | `owner-flow` | 234/234 | 62,948 | `evidence/owner-flow.json`, `evidence/owner-*.png` |
| 15 | `project-chat` | 37/37 | 64,061 | `evidence/project-chat.json`, `logs/model-stub.log` |
| 16 | `mira-assistant` | 84/84 | 94,210 | `evidence/mira-assistant.json`, `evidence/mira-*.png` |
| 17 | `background-jobs` | 109/109 | 71,069 | `evidence/background-jobs.json`, `logs/model-stub.log` |
| 18 | `automations` | 38/38 | 153,471 | `evidence/automation.json`, `evidence/automation-*.png` |
| 19 | `web-restart` | — | 52,989 | `evidence/web-restart.json`, `control/restart-status.json` |
| 20 | `automation-after-restart` | 21/21 | 347,569 | `evidence/automation-after-restart.json` |
| 21 | `owner-flow-after-restart` | 107/107 | 29,682 | `evidence/owner-flow-after-restart.json`, `evidence/state-final.json` |
| 22 | `project-chat-after-restart` | 52/52 | 78,164 | `evidence/project-chat-after-restart.json` |
| 23 | `mira-assistant-after-restart` | 42/42 | 41,914 | `evidence/mira-assistant-after-restart.json` |
| 24 | `background-jobs-after-restart` | 83/83 | 62,390 | `evidence/background-jobs-after-restart.json` |
| 25 | `gitlab-integration` | 37/37 | 109,544 | `evidence/gitlab-integration.json`, `mock-gitlab/requests.jsonl` |
| 26 | `task-execution` | 91/91 | 397,961 | `evidence/task-execution.json`, `logs/model-stub.log` |
| 27 | `files-attachments` | 79/79 | 40,313 | `evidence/files-attachments.json`, `downloads/files/` |
| 28 | `device-observation-computers` | 74/74 | 174,235 | `evidence/device.json`, `logs/mock-device-t16.log`, `mock-t16/` |
| 29 | `files-web-restart` | — | 68,385 | `evidence/files-web-restart.json`, `control/restart-status.json` |
| 30 | `files-attachments-after-restart` | 106/106 | 55,730 | `evidence/files-attachments-after-restart.json` |
| 31 | `device-observation-computers-after-restart` | 21/21 | 31,060 | `evidence/device-after-restart.json` |
| 32 | `collab` | 61/61 | 320,786 | `evidence/collab.json`, `collab-repo/` |
| 33 | `role-isolation` | 15/15 | 29,017 | `evidence/role-isolation.json`, `logs/model-stub.log` |
| 34 | `connectors` | 84/84 | 209,251 | `evidence/connectors.json`, `logs/connector-mock.log` |
| 35 | `connectors-restart` | — | 54,069 | `evidence/connectors-restart.json`, `control/restart-status.json` |
| 36 | `connectors-after-restart` | 25/25 | 33,420 | `evidence/connectors-after-restart.json` |
| 37 | `startup-log-check` | 14 lines, 0 forbidden matches | 55 | `evidence/startup-log-check.json`, `logs/dsh-web.log` |
| 38 | `external-runners` | 139/139 | 325,493 | `evidence/external-runners.json`, `logs/external-cli-stub.jsonl` |
| 39 | `isolation-evidence` | — | 65 | `evidence/docker-inspect-initial.json`, `evidence/docker-inspect-final.json`, `logs/container-mountinfo.txt`, `logs/container-env-isolation.json` |
| 40 | `model-selection` | 81/81 | 252,867 | `evidence/model-selection.json`, `logs/model-stub.log` |

`run.json` is the complete evidence index: it records every check result path, screenshot pattern, log, control file and artifact. The run directory was retained intact after teardown.

## Residual risks and limits

- **Not a clean-tip acceptance:** the run was made on HEAD `c6a0052` plus the uncommitted three-file upgrade diff. A committed merge candidate should be re-run with this lane and recorded as the final clean-tip acceptance.
- **Real DSH Desktop 0.4 shell was not launched** and no real profile was upgraded or installed into. Desktop uses the same plugin code but a separate shell/profile path; its startup and profile loading remain covered only by shared code and unit tests. The existing local DSH desktop was 0.3.0-rc.5.
- **Fresh isolated profile only:** no DSH 0.3 profile data was migrated, upgraded or rolled back, and storage compatibility was not exercised. Back up a real profile before upgrading DSH.
- **Model stub only:** real model providers and real credentials were not exercised. The Node 26 branch of the engines range was not exercised (lane pins Node 24.22.3). Optional `container-node`, `postgres-lab`, device bridge (`ProjectDeviceBridge` / `DeviceDockerHost`) and remote nodes were not adapted or verified.
- **Restricted debug replay** (`scripts/verify/debug.mjs`) was pinned to `0.4.0-rc.1` and its unit tests passed, but its separate smoke run was not repeated on 0.4.0-rc.1; the full lane covered the underlying steps.
