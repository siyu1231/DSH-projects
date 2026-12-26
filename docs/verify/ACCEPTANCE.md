# Final acceptance record — dsh-mira-projects on DSH 0.3.x (ticket #17)

> **STATUS: PENDING — the final integrated isolated run has not been executed yet.**
>
> This file is the prepared framework for the ticket #17 final acceptance record. It is not evidence
> that a run passed. Fill every Pending value only from the final fresh run on the clean integrated
> HEAD, after the lead releases final verification and `node scripts/verify/verify.mjs` passes. If
> any step does not pass, the status stays FAILED/PENDING and this file must not claim acceptance.

Scope: `dsh-mira-projects` supports DSH 0.3.x only, minimum `0.3.0-rc.5`; Node `^24.22.3 || >=26.13.1`;
Cordis `~4.2.1`. Desktop and standalone Web share plugin code but each deployment uses its own
`DSH_HOME` / data directory. No data migration is performed.

## 1. Run identity and clean candidate

| Item | Required fact | Final value |
|---|---|---|
| Final status | PASS only after every step and scoped unit test passes | Pending |
| Real run ID | `YYYYMMDDTHHmmss-<8 hex>` from the fresh lane run | Pending |
| Final clean HEAD | Full commit SHA; `git status --porcelain` empty before the run | Pending |
| Branch / merge state | `ticket-17` merged with latest `integrate/dsh-0.3` (including ticket #7 and #16) | Pending |
| Run started / finished / duration | ISO timestamps and duration from `run.json` | Pending |
| Run directory | `.verify/runs/<run-id>/` (gitignored; raw evidence retained) | Pending |
| Diff baseline | `9b64432`; record `git diff --name-status 9b64432 <final-head>` and `--stat` | Pending |

## 2. Versions (observed, not planned)

Evidence: the final run’s `evidence/versions.json` and `run.json` (`versions`, `planned`).

| Component | Required target | Observed in final run |
|---|---|---|
| Host Node (orchestrator) | 24.22.3+ on Node 24 (or 26.13.1+) | Pending |
| In-container Node | Matches host-scoped requirement | Pending |
| DSH (`@deepseek-ai/dsh`) | 0.3.x, minimum `0.3.0-rc.5` (lane pins `0.3.0-rc.5`) | Pending |
| npm / pnpm | From evidence; lane pins pnpm `10.34.10` | Pending |
| Plugin (`dsh-mira-projects`) | Locally built candidate from final HEAD | Pending |
| Model provider | Local deterministic stub only: `mira-stub` / `mira-stub-model` | Pending |
| Browser | Headless Chromium used by the lane | Pending |

## 3. Verification entry points and results

### 3.1 Scoped Node 24 unit tests (temp directories only)

- Exact command(s) and workdir(s): Pending
- Scope: all existing and newly added tests on the final tip, excluding only the genuinely optional
  old bridge tests `device-bridge.test.mjs` and `device-driver.test.mjs`; take the union with the
  final tip’s script/test list. Lane self-tests: `scripts/verify/*.test.mjs`.
- Final counts: Pending (tests / pass / fail / skipped), duration: Pending
- Saved log path: Pending
- Environment: temporary directories only; no real user profile or `.dsh` data accessed.

### 3.2 Formal isolated Web E2E

- Entry point: `node scripts/verify/verify.mjs` from the final clean checkout root (host Node 24).
- Fresh run ID / exit code / overall status: Pending
- Shell: real DSH 0.3.0-rc.5 Web in an unprivileged Linux container, driven by real headless Chromium;
  model replies come from the local deterministic stub; no host fallback.
- Self-test of the lane itself (`scripts/verify/*.test.mjs`): Pending

## 4. Docker isolation configuration and observed checks

Expected contract (from `verify.mjs`); observed values and proof paths are to be copied from the final
`run.json` (`isolation.contract`, `isolation.observed.checks`) and `artifacts`.

| Item | Expected contract | Observed in final run | Evidence |
|---|---|---|---|
| Container and image | Per-run names labeled with the run ID; removed after teardown | Pending | `artifacts` docker inspect initial/final |
| User | `1000:1000`, unprivileged | Pending | inspect + `artifacts.inContainerEnv` |
| Capabilities | `--cap-drop ALL` | Pending | inspect checks |
| Privilege escalation | `no-new-privileges` | Pending | inspect checks |
| Root filesystem | Read-only | Pending | inspect checks |
| Network / port | Bridge network, loopback publish `127.0.0.1::3080/tcp` only | Pending | inspect checks |
| Bind mounts | Exactly one: `<repo>/.verify/runs/<run-id>` → `/verify` rw; no real profile, home, `.dsh` or Docker socket | Pending | inspect + `/proc/self/mountinfo` snapshot |
| Environment allowlist | Only the lane’s explicit variables; `DSH_HOME=/verify/dsh-home`, `TMPDIR=/verify/tmp`, `npm_config_cache=/verify/npm-cache`, `HOME`/XDG under `/verify/home`, `DSH_TELEMETRY_MODE=DISABLED`, npm registry mirror, `CI=true`, `NO_COLOR=1` | Pending | `artifacts.inContainerEnv` + inspect |
| Model credential | Local placeholder `MIRA_STUB_API_KEY` only; no host credentials passed | Pending | inspect + env snapshot |
| Teardown scope | Removes only the owned run container and per-run image; run directory retained | Pending | final inspect/cleanup record + host audit |

## 5. Steps and results of the final run

Authoritative source: the final run’s `run.json` `steps[]` (status, duration, errors) and `artifacts`.
The final list must contain every pre-existing lane step plus ticket #7 `model-selection` and ticket
#16 `device-observation-computers` / `device-observation-computers-after-restart`; expected total 40.
Overall steps passed/total: Pending. For each row fill result, duration and concrete evidence paths
(JSON evidence, screenshots, logs, data snapshots) from the final run.

| # | Step | Expected check | Result | Duration | Evidence paths |
|---|---|---|---|---|---|
| 1 | `docker-preflight` | Docker Desktop/Linux containers reachable; pinned base image digest; pre-existing Docker resources recorded. | Pending | Pending | Pending |
| 2 | `image-build` | Per-run image built from the pinned base; isolated config overlay only. | Pending | Pending | Pending |
| 3 | `container-create` | Disposable unprivileged container created with the isolation contract (no host profile/data mount). | Pending | Pending | Pending |
| 4 | `npm-install` | npm install of the harness dependencies inside the container. | Pending | Pending | Pending |
| 5 | `plugin-install` | Locally built dsh-mira-projects installed into the disposable /verify profile only. | Pending | Pending | Pending |
| 6 | `version-check` | Observed Node/DSH/plugin/npm versions match the upgrade target. | Pending | Pending | Pending |
| 7 | `config-dump` | DSH config overlay points at the local stub and the isolated data root. | Pending | Pending | Pending |
| 8 | `model-stub-probe` | Local deterministic mira-stub answers mira-stub-model with MIRA_STUB_OK. | Pending | Pending | Pending |
| 9 | `launch-runtime` | DSH Web process starts inside the container with DSH_HOME under /verify. | Pending | Pending | Pending |
| 10 | `web-startup` | Real Web serves the authenticated session and the persistent URL launches. | Pending | Pending | Pending |
| 11 | `web-auth-handshake` | Pairing/auth handshake completes against the isolated profile. | Pending | Pending | Pending |
| 12 | `http-route-roundtrip` | HTTP route roundtrip against the running Web. | Pending | Pending | Pending |
| 13 | `browser-render` | Headless Chromium renders the real Web UI with the plugin loaded. | Pending | Pending | Pending |
| 14 | `owner-flow` | Owner creates project/task/board entities through the real UI. | Pending | Pending | Pending |
| 15 | `project-chat` | Project conversation streams and persists through a page reload. | Pending | Pending | Pending |
| 16 | `mira-assistant` | Mira hub conversation, scripted tool call, memory and look persistence. | Pending | Pending | Pending |
| 17 | `background-jobs` | Background workers via the DSH 0.3 side-call contract, failure/cancel/retrigger. | Pending | Pending | Pending |
| 18 | `automations` | Native schedule service creates, pauses and re-enables project automations. | Pending | Pending | Pending |
| 19 | `web-restart` | Full stop/relaunch of the independent DSH Web process in the same container and run directory. | Pending | Pending | Pending |
| 20 | `automation-after-restart` | Automations reconcile and still fire/pause after the Web restart. | Pending | Pending | Pending |
| 21 | `owner-flow-after-restart` | Fresh browser against restarted Web still shows owner flow state. | Pending | Pending | Pending |
| 22 | `project-chat-after-restart` | Project conversation persists after restart. | Pending | Pending | Pending |
| 23 | `mira-assistant-after-restart` | Mira hub history, memory and settings persist after restart. | Pending | Pending | Pending |
| 24 | `background-jobs-after-restart` | Background job records and outputs persist after restart. | Pending | Pending | Pending |
| 25 | `gitlab-integration` | Ticket-linked GitLab sync against a loopback mock, with failure/recovery checks. | Pending | Pending | Pending |
| 26 | `task-execution` | Worker session rounds, pending-restart digest and resume/complete after Web restart. | Pending | Pending | Pending |
| 27 | `files-attachments` | Native composer uploads, shared files list, previews, downloads and task deliverables. | Pending | Pending | Pending |
| 28 | `device-observation-computers` | Ticket #16: mock device enabled in the UI; observations + PNG stored, window summary scheduled, retention saved, mock computer listed and ran a routed task; device screenshot question answered from searchable records; 「截图来问」 pasted a mock screenshot into the native composer. | Pending | Pending | Pending |
| 29 | `files-web-restart` | Full Web restart for the files persistence check. | Pending | Pending | Pending |
| 30 | `files-attachments-after-restart` | Attachments, deliverables, previews and downloads persist after restart. | Pending | Pending | Pending |
| 31 | `device-observation-computers-after-restart` | Ticket #16: refreshed Web still shows mock observations + image, scheduled summary, saved retention dialog, searchable screenshot/observation contents in assistant history, the online mock computer and its routed task reply. | Pending | Pending | Pending |
| 32 | `collab` | Mid-round steer receipts, subagent persistence and quiet-task digest follow-up. | Pending | Pending | Pending |
| 33 | `role-isolation` | Coordinator/member/Mira tool-offer isolation observed in model requests. | Pending | Pending | Pending |
| 34 | `connectors` | Read-only Feishu/mail connectors against loopback mocks, failures, dedupe and hub_search. | Pending | Pending | Pending |
| 35 | `connectors-restart` | Restart only the DSH Web child process; mocks and /verify data stay up. | Pending | Pending | Pending |
| 36 | `connectors-after-restart` | Connector config/policies/observations persist; sync resumes without duplicates. | Pending | Pending | Pending |
| 37 | `startup-log-check` | logs/dsh-web.log scanned after render for forbidden startup errors. | Pending | Pending | Pending |
| 38 | `external-runners` | Claude Code / Codex handoff via local CLI stubs only, retry notices and reply writeback. | Pending | Pending | Pending |
| 39 | `isolation-evidence` | Final in-container env, mountinfo and docker inspect re-check; only owned resources removed. | Pending | Pending | Pending |
| 40 | `model-selection` | Ticket #7: real 0.3 catalog listed and member effort saved; native session menu switched model mid-stream (next step used alternate model), then model + effort high mid-stream (next step used think/high); avatars/tags/task controls matched actual requests and choices survived reload. | Pending | Pending | Pending |

Evidence index (all paths under the final run directory; exact list from `run.json` `artifacts`):
Pending. At minimum include `run.json`, `logs/`, `evidence/` JSON and screenshots, `downloads/`,
the retained DSH profile under `dsh-home/`, and data snapshots (e.g. before restart, after restart,
final).

## 6. Retained test data and cleanup

- Run directory retained at: Pending
- Confirmed contents at completion (record file counts / sizes): Pending
- Unit test log retained at: Pending
- Only the owned container and per-run image were removed by teardown: Pending
- Note: raw evidence under the run directory may contain ephemeral test tokens; it is gitignored and
  never copied into the repository.

## 7. Safety confirmations

Each confirmation must cite the observation that proves it; do not mark confirmed without proof.

| Must confirm | Proof to cite from final run | Status |
|---|---|---|
| Real DSH Desktop profile was not auto-installed into or modified | Lane used only `/verify/dsh-home` in the container; final inspect/mountinfo; no host DSH launch | Pending |
| Real DSH Web profile was not auto-installed into or modified | Same isolated-profile evidence; the lane never starts host DSH | Pending |
| Real user `.dsh` / `mira-projects` data was never mounted or touched | Single run-dir bind mount in inspect + mountinfo; host state before/after | Pending |
| Optional components (`container-node`, `postgres-lab`, device bridge `ProjectDeviceBridge` / `DeviceDockerHost`, remote nodes) were not changed and are not guaranteed | `git diff 9b64432 <final-head>` path scope; not loaded or verified; optional old bridge tests excluded | Pending |
| Existing Docker resources (e.g. hindsight containers, images, volumes, backups) untouched | Host Docker inventory before/after; teardown removed only run-owned labeled resources | Pending |
| No data migration, no real-profile installation, no push | Final diff (docs/code scope), command log, branch state | Pending |

## 8. Residual risk

The real DSH Desktop shell was not launched. Desktop and standalone Web share the same plugin code,
but desktop coverage is limited to shared code and unit tests; the final Web acceptance evidence does
not claim a desktop-shell launch.

---

Fill-in rule: replace every Pending with observed facts and real paths from the final run only after
the integrated run passes. This template was prepared during docs work, before that run.