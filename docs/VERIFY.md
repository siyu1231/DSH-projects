# Isolated Web verification lane (dsh-mira-projects on DSH 0.4.x)

`scripts/verify/verify.mjs` is the available isolated Web verification entry point for the
DSH 0.4.x upgrade. It boots a fresh, real DeepSeek Harness Web build (`@deepseek-ai/dsh@0.4.0-rc.1`)
with the locally built `dsh-mira-projects` plugin installed into a disposable profile inside an
unprivileged Linux container, without touching the developer's real DSH profile, home directory,
plugins, or Docker resources. It drives the real headless Chromium Web UI with genuine mouse and
keyboard input in a real DSH 0.4 session against the local deterministic model stub
(`mira-stub` / `mira-stub-model`); no external model or service is used.

Coverage follows tickets #2–#16: the owner project/task/board flow, project conversation, Mira
personal assistant, background jobs, automations, GitLab sync, task execution, files and
deliverables, collaboration, role isolation, read-only connectors and external runner CLI stubs,
including page reloads and full restarts of the independent DSH Web process inside the same
container and run directory. Tickets #7 (model selection) and #16 (computer observation) add their
own steps to the same lane; the authoritative per-run step list is `steps[]` in that run's `run.json`.

## Run it

Requirements:

- Docker Desktop reachable from the host CLI (Linux containers). If Docker is unavailable,
  refused, or needs approval the run records the failure and stops. There is no host fallback.
- Node.js 24 on the host. The repository toolchain used here is
  `E:\code\tools\node-v24.22.3-win-x64\node.exe` (any Node 24.x works; the container always
  runs Node 24.22.3).
- Network access from the container to `registry.npmmirror.com` (npm install) and, only when
  the base image is missing locally, to `docker.m.daocloud.io` for the pinned Node 24 image.

```powershell
# from the repository worktree
E:\code\tools\node-v24.22.3-win-x64\node.exe scripts/verify/verify.mjs
# exit 0 = passed, 1 = run failed (see .verify/runs/<run-id>/run.json), 2 = usage / Node version
```

Every run prints its run id and ends with `PASS <run-id>` or `FAIL <run-id> ...`. A run takes
several minutes on a cold npm cache because DSH 0.4.0-rc.1 is freshly installed inside the
run's own npm cache; a warm host Docker layer cache only speeds up image creation.

```powershell
# lane self-test: pure Node built-ins, Docker not touched, only os.tmpdir() temp fixtures
E:\code\tools\node-v24.22.3-win-x64\node.exe --test scripts/verify/verify.test.mjs

# retentive archive (manifest + SHA-256, excludes regenerable installs; original kept)
E:\code\tools\node-v24.22.3-win-x64\node.exe scripts/archive-evidence.mjs <run-id>
# explicit cleanup of one retained run directory (never runs automatically)
E:\code\tools\node-v24.22.3-win-x64\node.exe scripts/cleanup.mjs run <run-id>
# see docs/agents/guardrails.md for worktree/evidence/archive/temp targets and safety rules
```

The committed baseline record of the first passing run (DSH 0.3.0-rc.5) is in
[`docs/verify/BASELINE.md`](verify/BASELINE.md); the DSH 0.4.0-rc.1 upgrade run is recorded in
[`docs/verify/BASELINE-0.4.0-rc.1.md`](verify/BASELINE-0.4.0-rc.1.md). The full run record and raw
evidence stay in the gitignored `.verify/runs/<run-id>/` directory.

This is the available isolated Web verification entry for the DSH 0.4.x upgrade: acceptance
evidence must come from a fresh full run of this lane against the candidate, never from starting DSH
on the host. The committed final acceptance record
[`docs/verify/ACCEPTANCE.md`](verify/ACCEPTANCE.md) is the historical DSH 0.3.x record; the
DSH 0.4.0-rc.1 upgrade baseline is [`docs/verify/BASELINE-0.4.0-rc.1.md`](verify/BASELINE-0.4.0-rc.1.md).
That upgrade run was made on uncommitted HEAD `c6a0052` plus the three-file upgrade diff, so it is
not a clean-tip final acceptance. Alongside the lane, the Node 24 scoped unit tests and lane
self-tests are run in temp directories only; the exact commands, scope and results are recorded in
the applicable acceptance or baseline record.

## What a run does

| Step | What happens | Evidence |
| --- | --- | --- |
| `docker-preflight` | `docker version` must answer. The pinned base image `docker.m.daocloud.io/library/node@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530` must be present locally with the same digest/RepoDigest; it is pulled from the mirror if missing. | `run.json`, `logs/host.log`, `logs/docker-pull.log` (if pulled) |
| `image-build` | Builds a per-run image tag `mira-verify-<run-id lowercase>-node24:local` from that digest with only LABELs added (`mira.verify.owned=true`, `mira.verify.run-id=<run-id>`). No Dockerfile syntax directive: BuildKit would try to fetch a frontend from the blocked default registry. | `harness/Dockerfile`, `logs/docker-build.log`, `images.run` |
| `container-create` | Starts one container `mira-verify-<run-id>-web` with the isolation contract below, then validates `docker inspect` before anything else runs. | `evidence/docker-inspect-initial.json`, `isolation.observed.dockerInspectInitial` |
| `npm-install` | Inside the container: fresh `npm install --prefix /verify/install` of `@deepseek-ai/dsh@0.4.0-rc.1` and `pnpm@10.34.10` from the mirror into the run directory. | `logs/npm-install.log`, `install/`, `npm-cache/`, `versions.dsh` |
| `plugin-install` | Copies the worktree plugin into the run directory and runs the real DSH CLI `dsh plugin --profile web add /verify/plugin` against the fresh, empty profile. The CLI must add the bundle to `dsh.profile.bundles` and install the package under the profile's `node_modules`. | `logs/plugin-install.log`, `plugin/`, `dsh-home/`, `run.json` (`versions.plugin`) |
| `version-check` | `node --version` must be `v24.22.3`, DSH CLI must report `0.4.0-rc.1`. | `evidence/versions.json` |
| `config-dump` | `dsh --profile web --patch /verify/config/verify.patch.yml --dump-config` must show `agent-default-model` → `mira-stub`/`mira-stub-model`, the `llm-pi-ai` `mira-stub` provider, and `session-telemetry-otel` mode `DISABLED`. | `evidence/dsh-config-dump.txt`, `evidence.configDump` |
| `model-stub-probe` | In-container probe checks stub `/healthz`, `/v1/models`, byte-identical non-stream replies, and SSE streaming ending in `[DONE]`. | `evidence/model-stub-probe.json`, `logs/model-stub.log` |
| `launch-runtime` | Host writes `runtime.json` (host port + container bridge IP); the in-container supervisor starts real `dsh --profile web --patch ... --host <bridge-ip> --port 3080 --no-open --public-url http://127.0.0.1:<host-port>/ --trusted-host 127.0.0.1:<host-port>`. | `runtime.json`, `logs/dsh-command.txt` |
| `web-startup` | Waits up to 300 s for the real launch URL in `logs/dsh-web.log`, verifies its origin is the expected loopback port, saves a redacted copy. | `evidence/web-startup.txt` (token redacted), raw `logs/dsh-web.log` (ephemeral token; gitignored) |
| `web-auth-handshake` | Probes over loopback: launch token → 303 redirect + `HttpOnly; SameSite=Strict` session cookie; unauthenticated `GET /` must be 401 without the app shell; authenticated index must be 200 HTML containing the DSH root element, module script and title. Cookie/token values are only kept ephemeral. | `evidence/web-launch.json`, `evidence/web-session.json`, `evidence/web-index.html`, `evidence/web-index.headers.json`, `evidence.configDump`, `evidence.web` |
| `http-route-roundtrip` | Host `fetch` over loopback using the authenticated Web session cookie: `GET /api/mira-projects/state` must return 200 JSON with numeric `rev`, a `projects` array and a `dock` object. The launch token is never written. | `evidence/http-route-roundtrip.json` |
| `browser-render` | Starts a private headless Chromium profile under the run directory and navigates to the real DSH Web URL. Waits for the DSH shell plus the plugin's navigation entry; dismisses the DSH preview notice with a real click when present, skips the plugin's own first-run assistant setup with a real click when present, and presses the real sidebar entry for the plugin's Projects panel, then waits for its page frame. Checks the plugin style is applied, the plugin route hash is reached and no runtime exceptions or console errors were recorded, and captures a screenshot. | `evidence/browser-render.json`, `evidence/browser-profile.json`, `evidence/web-rendered.png`, retained `browser/` profile |
| `owner-flow` | Reuses the authenticated launch URL in a fresh headless Chromium profile (`browser-owner/`) and drives the product like its owner, with real clicks and typed input through `scripts/verify/lib/browser-driver.mjs`: creates a project from the visible 新建项目 form; opens 项目设置, edits the project name and instructions, expands 做事说明, adds two workers (评审员, 测试员) with responsibilities and saves; opens 新建任务, enters title/description, picks priority P1 and assignee 评审员; opens the task, presses 编辑任务, edits title, description, status→待验收, priority→P0, assignee→测试员 and saves; switches to the native 看板 tab and verifies the same card sits in the 待验收 column with matching fields; changes status→等你处理 and assignee→评审员 from the board selects; switches back to 项目任务 and verifies the list grouping/row match; reloads the page and re-opens the project to verify list, edit-form prefill, board and settings all persisted. Every interaction is recorded, key screens are screenshotted, and server state is cross-checked over the authenticated `/api/mira-projects/state?project=<id>` route. | `evidence/owner-flow.json`, `evidence/owner-*.png`, `evidence/state-before-restart.json`, retained `browser-owner/` profile |
| `project-chat` | In a fresh headless Chromium profile (`browser-chat/`) opens the project the owner flow created and reads the coordinator session id DSH bound for it. Types a real message into the native composer and presses Enter. The deterministic stub sees the project coordinator's offered plugin tools (`list_threads` among them) and the `# 项目协作` role prompt in the request, answers with an OpenAI-compatible streaming `tool_calls` delta for `list_threads {"state":"all"}`, and after DSH has really executed the plugin tool and sent the tool result back, streams the final reply `MIRA_CHAT_TOOL_OK` in delayed chunks. The step records DOM samples while the text is still partial / `data-streaming` is present, the `看了任务列表` tool card (state `ok`) and its expanded result (the real thread title returned by the plugin), screenshots, then asserts: the user message and assistant reply are persisted as project messages in order (`native: true`, human→`coordinator`, human seq < assistant seq); the state API still points at the same coordinator session; the stub log shows `tool_call` → `final_text` with the plugin's real result containing the thread title; the project store gained `tool.called list_threads ok` and mirrored messages without a new `session.bound`; the DSH session directory set is unchanged while the coordinator's `session.v4.jsonl.zstd` grew. After `page.reload()` the same session renders the same visible conversation text, flow order and tool cards, and the API chat is unchanged. | `evidence/project-chat.json`, `evidence/chat-*.png`, `logs/model-stub.log`, retained `browser-chat/` profile, DSH data in `dsh-home/` |
| `mira-assistant` | In a fresh headless Chromium profile (`browser-mira/`) opens Mira's native DSH 0.4 hub conversation: streams a reply, runs the scripted `hub_about_remember` tool call with its result, shows the saved memory and renamed assistant look in personal settings, and proves later turns read the memory/look; history, memory and settings persist across a page reload. | `evidence/mira-assistant.json`, `evidence/mira-*.png`, `logs/model-stub.log`, DSH data in `dsh-home/` |
| `background-jobs` | Runs all eight background workers through the DSH 0.4 side-call contract against the stub, including failure, cancel and retrigger; their outputs are visible in 待你决定 / 记忆 / 项目任务 / 项目设置 / workers / today views. | `evidence/background-jobs.json`, `evidence/background-*.png`, `logs/model-stub.log` |
| `automations` | Creates project automations from the real Web UI/action API on the native DSH 0.4 schedule service: due occurrences wake the project coordinator (inbox read + mirrored reply), pause deletes the native plan and stays silent, and re-enable registers a fresh generation. | `evidence/automation.json`, `evidence/automation-*.png`, `logs/model-stub.log` |
| `web-restart` | Host writes `control/restart-request.json` to the in-container supervisor, which sends SIGTERM to the DSH Web child only (fallback SIGKILL after 8 s), waits for it to exit and spawns a brand-new `dsh --profile web ...` process in the same container with the same `/verify` data, profile and model stub, appending to `logs/dsh-web.log`. The step asserts a different PID, reads only the newly appended log bytes to get the new one-time launch URL, performs a fresh token→`HttpOnly` cookie exchange and checks the authenticated state API again. | `evidence/web-restart.json` (PIDs, exit, redacted URL/cookie flags), `control/restart-request.json`, `control/restart-status.json`, `logs/dsh-web.log`, `logs/container-main.log` |
| `automation-after-restart` | After the full DSH Web restart, a fresh browser checks that active, completed and paused plans are reconciled; the pending periodic plan and a re-enabled one-shot still fire and wake the coordinator, and a final pause stops them. | `evidence/automation-after-restart.json`, `evidence/automation-restart-*.png` |
| `owner-flow-after-restart` | Launches another fresh headless Chromium profile (`browser-restart/`) against the new launch URL, authenticates again, and verifies the project name/instructions/workers and task title/description/status/priority/assignee survived the full process restart on both list and board views. It then continues editing: opens the task, changes title, description, status, priority and assignee, saves, and asserts list, board and server views agree on the final values. | `evidence/owner-flow-after-restart.json`, `evidence/owner-restart-*.png`, `evidence/state-after-restart.json`, `evidence/state-final.json`, retained `browser-restart/` profile |
| `project-chat-after-restart` | After the full DSH Web process restart, a fresh headless Chromium profile (`browser-chat-restart/`) authenticates with the new launch URL and opens the same project. Asserts the state API still binds the same coordinator session id, the project history (user message, reply, tool card) is intact on boot and rendered in the same session, and the session directory set / `session.bound` counts did not change. Types a second message into the composer and presses Enter: the stub again scripts `list_threads`, DSH executes it in the resumed session and returns the real result, and the final reply streams. Asserts exactly one new human message followed by one new assistant message with all prior history unchanged, the coordinator session file grew again, no new session was created, and another reload renders the same conversation text, flow order and cards. | `evidence/project-chat-after-restart.json`, `evidence/chat-restart-*.png`, retained `browser-chat-restart/` profile |
| `mira-assistant-after-restart` | A fresh browser on the restarted Web reopens the same hub session with identical history and persisted memory/settings, then streams a memory- and look-dependent reply in that same session. | `evidence/mira-assistant-after-restart.json`, `evidence/mira-restart-*.png` |
| `background-jobs-after-restart` | A fresh browser on the restarted Web still shows every job record and persisted output, and the foreground assistant replies in the same session. | `evidence/background-jobs-after-restart.json`, `evidence/background-restart-*.png` |
| `gitlab-integration` | Configures a ticket-linked project in the real UI against a local mock GitLab inside the container, then checks linked Issue/MR readback, task comments observed by the mock, external comment/status sync with untrusted summaries in the project chat, and sync failure/recovery without leaving the task mid-flight or bypassing acceptance. | `evidence/gitlab-integration.json`, `evidence/gitlab-*.png`, `mock-gitlab/requests.jsonl` |
| `task-execution` | Drives a real worker session: serial rounds are delivered in its own worktree, a pending-restart digest is replayed once, and after a Web restart a running task resumes and completes its queued round. | `evidence/task-execution.json`, `evidence/exec-*.png`, `evidence/exec-restart-*.json` |
| `files-attachments` | Uploads an image and a Markdown file through the real native composer file input; checks the native message card name/type/size and loaded thumbnail, project-file registration, the shared files list, inline previews, real browser downloads matching stored bytes, and task deliverables collected from the worker workspace. Storage is inside the run's profile data directory under `/verify`. | `evidence/files-attachments.json`, `evidence/files-*.png`, `downloads/files`, DSH data in `dsh-home/` |
| `device-observation-computers` | Ticket #16, first phase: enables the mock device in the real UI; observations and a PNG are stored, a window summary is scheduled, retention is saved, the mock computer is listed and runs a routed task, a device-screenshot question is answered from searchable records, and 「截图来问」 pastes a mock screenshot into the native composer. | `evidence/device.json`, `evidence/device-*.png`, `logs/mock-device-t16.log`, `logs/device-token-file.json`, `logs/model-stub.log`, DSH data in `dsh-home/` |
| `files-web-restart` | Stops and relaunches the real DSH Web process for the files persistence check (same container and run directory). | `evidence/files-web-restart.json` |
| `files-attachments-after-restart` | A fresh browser on the restarted Web shows the native attachments, shared files list, task deliverables, previews and downloads; after a page refresh the same bytes are still served from the profile. | `evidence/files-attachments-after-restart.json`, `evidence/files-restart-*.png`, `downloads/files-restart` |
| `device-observation-computers-after-restart` | Ticket #16, second phase: after the full Web restart a refreshed browser still shows the mock observations and image, the scheduled summary, the saved retention dialog, searchable screenshot/observation contents in assistant history, the online mock computer and its routed task reply. | `evidence/device-after-restart.json`, `evidence/device-*.png`, `logs/mock-device-t16.log`, `logs/model-stub.log`, DSH data in `dsh-home/` |
| `collab` | A real worker session accepts a mid-round Web steer (delivered/processed receipts), a real subagent shows running then persists after a restart, and a quiet task digest wakes the coordinator, which writes a follow-up into the same task conversation; the step performs its own full Web restarts. | `evidence/collab.json`, `evidence/collab-restart-*.json`, `logs/model-stub.log` |
| `role-isolation` | Observes real coordinator/member/Mira model requests: coordinator and member are offered no `hub_*` tools, Mira is offered hub tools (including `hub_about_remember`) and no project role tools. | `evidence/role-isolation.json`, `evidence/role-*.png`, `logs/model-stub.log` |
| `connectors` | Enables two read-only connectors (Feishu chat and Graph mail) from the real 邮件与飞书来源 dialog against isolated loopback mocks: first and incremental Feishu polls, a mail timeout that leaves Feishu and Mira working, retry/recovery, mail tombstone/dedupe/retention, Mira `hub_search`, a `next_step` card on the 待你决定 board and today view, an isolated Feishu HTTP 500 with retained records and mail still syncing, UI pause/re-enable. | `evidence/connectors.json`, `evidence/connectors-*.png`, `logs/connector-mock.log`, `logs/model-stub.log` |
| `connectors-restart` | Restarts only the DSH Web child process; the container, local connector mocks and `/verify` data stay running. Records the mock-request watermark for the post-restart checks. | `evidence/connectors-restart.json` |
| `connectors-after-restart` | A fresh browser on the restarted Web verifies connector configuration, policies and pulled observations persist; re-enabling mail syncs without duplicates and Feishu resumes polling. | `evidence/connectors-after-restart.json`, `evidence/connectors-restart-*.png` |
| `startup-log-check` | Scans `logs/dsh-web.log` after render for error-level lines and plugin load, dependency resolution or service/registration/injection failures; also checks the DSH Web process is still running and the listening line is present. Stored lines are token-redacted. | `evidence/startup-log-check.json` |
| `external-runners` | Configures Claude Code and Codex as members through the existing 「由谁执行」 setting with only local CLI stubs on `/verify/bin` in the container PATH: task handoff (instructions, role, workspace), run log/output in the task UI, retryable sign-in and failed-exit notices, a message queued while the runner works and delivered to the resumed session, replies written back, and persistence across full Web restarts. | `evidence/external-runners.json`, `evidence/external-*.png`, `evidence/external-restart-*.json`, `logs/external-cli-wrappers.json`, `logs/external-cli-stub.jsonl` |
| `isolation-evidence` | Re-checks in-container env + `/proc/self/mountinfo` self-check and a final `docker inspect` before teardown. | `logs/container-env-isolation.json`, `logs/container-mountinfo.txt`, `logs/container-main.log`, `evidence/docker-inspect-final.json` |
| `model-selection` | Ticket #7: lists the real DSH 0.4 model catalog and saves member effort; switches model mid-stream in the native session menu (next step used the alternate model), then switches model and effort `high` mid-stream (next step used think/high); verifies avatars, tags and task controls match actual requests, and that choices survive a page reload. | `evidence/model-selection.json`, `evidence/model-*.png`, `logs/model-stub.log`, `config/stub-script.json`, DSH data in `dsh-home/` |

The lane now runs 40 steps. Their exact checks, screenshots and evidence paths are listed in `steps[]`
and `artifacts` of each run record; the DSH 0.4.0-rc.1 upgrade run is itemized in
[`docs/verify/BASELINE-0.4.0-rc.1.md`](verify/BASELINE-0.4.0-rc.1.md), and the historical DSH 0.3.x
final acceptance is itemized in [`docs/verify/ACCEPTANCE.md`](verify/ACCEPTANCE.md). Acceptance
evidence comes only from a fresh full run of this lane, never from earlier runs or a host-side smoke
test. The upgrade run was made on the uncommitted upgrade working tree, not a committed clean tip; a
clean-tip final acceptance remains to be recorded when these changes are committed.

Finally the lane removes only the container and image it created (after verifying name, labels,
run id, and image id), and keeps the entire run directory. If any step fails, the same owned
teardown runs and the run is recorded as failed; the run directory is still kept.

## Isolation contract (fail-closed)

- **Container**: unprivileged `--user 1000:1000` (also non-root uid checked inside the container),
  `--cap-drop ALL` with no `CapAdd`, `--security-opt no-new-privileges:true`, `--read-only`
  root filesystem, `--network bridge` (the existing Docker default bridge; no new network).
- **Process/namespace**: not privileged; no host PID/IPC/UTS/user namespace, no added host
  devices or device requests, no legacy binds, no auto-remove.
- **Mounts**: exactly one bind mount, read-write, `<repo>/.verify/runs/<run-id>` → `/verify`,
  not shared. No Docker socket, no real `.dsh`, `.ssh` or `.aws` path, no home directory.
  The check runs both on `docker inspect` and from inside the container via
  `/proc/self/mountinfo` (root read-only, `/verify` writable, no forbidden mountpoints).
- **Environment**: `DSH_HOME=/verify/dsh-home`, `TMPDIR=/verify/tmp`, `npm_config_cache=/verify/npm-cache`,
  `HOME=/verify/home`, XDG dirs under `/verify/home`, `DSH_TELEMETRY_MODE=DISABLED`. Any other
  isolation-relevant env var (`DSH_HOME`, `TMPDIR`, npm cache, `HOME`, `XDG_*`) outside `/verify`
  is rejected. The only provider credential is the local placeholder `MIRA_STUB_API_KEY`
  (not a secret); no host credential env is forwarded (the run passes an explicit env allowlist).
  `NODE_EXTRA_CA_CERTS` is not forwarded to Docker or kept on the host process.
- **Ports**: the container's port 3080 is published only on `127.0.0.1` with a Docker-assigned
  ephemeral host port (`127.0.0.1::3080/tcp`); no other port is published. DSH binds the
  container's bridge IP, and `--trusted-host`/`--public-url` are pinned to that loopback origin.
- **Runtime resources**: one per-run image tag, one per-run container name, both carrying
  `mira.verify.owned=true` and `mira.verify.run-id=<run-id>`. Existing containers, images,
  volumes and backups are never listed for deletion, stopped, pruned or modified. There are no
  named volumes; the npm cache, DSH home, tmp, home, install and plugin dirs live in the run dir.
- **No host fallback**: Docker connection refusal (or any Docker error) records
  `failure.kind = "docker-unavailable"` / `"docker-command-failed"` etc. in `run.json` and exits
  non-zero. DSH is never started on the host.

### Deliberate simplifications

- The base Node image is a shared, pinned digest from the mirror; it is not rebuilt or removed.
  Each run still builds its own uniquely named image (a layer/LABEL only) so runtime resources
  are per-run. See `ponytail:` comments where relevant.
- The model stub is started in-process by the container supervisor on `127.0.0.1:4010`; it is
  deterministic and local only. `verify.patch.yml` routes `agent-default-model` to it.
- `cleanup.mjs` is an explicit convenience only; the lane never deletes run data itself.

## Run directory layout

```
.verify/runs/<run-id>/            # gitignored, kept by default (passed or failed)
  run.json                        # machine-readable record: status, steps, versions, isolation, evidence index, teardown
  runtime.json                    # host port + container bridge IP written before DSH launch
  config/verify.patch.yml         # frozen copy of the DSH overlay for this run
  dsh-home/  home/  tmp/          # fresh, empty profile/home/tmp used by the run
  npm-cache/  install/  plugin/   # per-run npm cache, DSH+pnpm install, local copy of plugin source installed into the fresh profile
  harness/                        # frozen copies of container scripts + Dockerfile + lib used by this run
  logs/                           # host.log, npm-install.log, dsh-web.log, dsh-command.txt, model-stub.log, container-main.log, container-env-isolation.json, container-mountinfo.txt
  control/                        # host↔container restart protocol files (request/status) for the full DSH Web process restart
  evidence/                       # docker-inspect-initial/final.json, versions.json, dsh-config-dump.txt, model-stub-probe.json, web-startup.txt, web-launch.json, web-session.json, web-index.html, web-index.headers.json, http-route-roundtrip.json, browser-render.json, browser-profile.json, web-rendered.png, owner-flow.json, owner-*.png, owner-flow-after-restart.json, owner-restart-*.png, project-chat.json, chat-*.png, project-chat-after-restart.json, chat-restart-*.png, state-before-restart.json, state-after-restart.json, state-final.json, web-restart.json, startup-log-check.json
  browser/                        # private headless Chromium profile used for the render evidence (kept with the run)
  browser-owner/  browser-restart/ # private profiles used for the real owner clicks before/after the Web process restart
  browser-chat/  browser-chat-restart/ # private profiles used for the real project conversation before/after the Web process restart
```

Later tickets add their own evidence files and browser profiles under the same run directory;
`run.json` `artifacts` is the complete index for a given run, and the layout above lists only the
common core.

`run.json` is written continuously (`status: "running"` until the end), so even a crashed run
leaves a trail. The project created by `owner-flow` (`官网改版验收（已编辑）`), its task, the project
conversation messages and the coordinator's real DSH session remain inside the retained run's
`dsh-home/` data directory after PASS; the container and image are disposed.
The restart only replaces the DSH Web child process; the container supervisor and its local model
stub stay alive, so no external process is touched. Raw `logs/dsh-web.log` and the run's ephemeral runtime files can contain the
throwaway launch token/session cookie; they stay in the gitignored run directory. Redacted
evidence copies never contain them.

## Cleanup rules

- `scripts/verify/cleanup.mjs <run-id>` accepts exactly one run id matching
  `YYYYMMDDTHHmmss-<8 lowercase hex>`. It validates with `lstat` that `.verify`, `.verify/runs`,
  and `.verify/runs/<run-id>` are real directories (any symlink/junction in the chain is refused),
  resolves native real paths and requires the candidate to be the direct child of the resolved
  runs root before calling `fs.rmSync` on that resolved path.
- No shell/PowerShell deletion; the scripts never reference the shell's home variable, and
  the self-test enforces that (case-insensitive) plus that cleanup/safety never spawn processes.
- The self-test constructs fixtures only under `os.tmpdir()` via `fs.mkdtempSync`; it never
  reads real profile data, real home directories or the repository `.verify`.

## Docker refusal / approval check

```powershell
$env:DOCKER_HOST = 'tcp://127.0.0.1:1'   # nothing listens there: connection refused
E:\code\tools\node-v24.22.3-win-x64\node.exe scripts/verify/verify.mjs
# expect exit 1, a new .verify/runs/<run-id>/run.json with status "failed",
# failure.kind "docker-unavailable", and no container/image/DSH process started.
```

Remove the environment variable afterwards. The failed run directory is kept like any other
run; delete it explicitly with `cleanup.mjs <run-id>` if you do not want it.

## Acceptance records

### DSH 0.4.0-rc.1 upgrade baseline

[`docs/verify/BASELINE-0.4.0-rc.1.md`](verify/BASELINE-0.4.0-rc.1.md) records the upgrade verification
run `20261228T024831-44aefde3`: **PASS**, 40/40 steps in the isolated lane, on working tree HEAD
`c6a0052a6786d2ea8cf8d53cbc0dbc7324b26fbb` plus the three-file upgrade diff (uncommitted). It is the
current DSH 0.4.x baseline; strict clean-tip final acceptance for a committed merge candidate is not claimed.

### DSH 0.3.x final acceptance record (historical)

The committed final acceptance record is [`docs/verify/ACCEPTANCE.md`](verify/ACCEPTANCE.md).
It now records the final review-remediation PASS run `20261226T130557-3f97fbdb` on frozen clean HEAD
`ef14406f54cbf9f319a897db620694e20ff1a817`, filled only after that fresh run completed. That run used
the single isolated lane on the final clean candidate after review remediation. It supersedes,
without erasing, the earlier integrated PASS `20261226T114419-8110d517` on frozen E2E HEAD
`6c6db9a01fc85c011a9d439a2118ad34e3b2a045`, whose record and evidence remain as history in the
appendix of the acceptance record. The acceptance evidence for the final candidate is the new run,
never an earlier run or a host-side smoke test; the post-PASS docs-only update sits on top of the
frozen E2E HEAD `ef14406`.

The record for the final fresh run contains, at minimum:

- **Run identity and clean candidate**: the real run id (`YYYYMMDDTHHmmss-<8 hex>`), pass status and
  timestamps, final clean HEAD commit, branch/merge state, and an auditable diff against the
  `9b64432` baseline (`git diff --name-status 9b64432 <final-head>` and `--stat`).
- **Versions**: the host Node used to orchestrate; in-container Node, DSH (`0.3.0-rc.5`), npm/pnpm,
  plugin version and the model stub identity — as observed in `evidence/versions.json` and `run.json`,
  not just what was planned.
- **Docker isolation configuration and observed checks**: container/image names and labels; user,
  capabilities, `no-new-privileges`, read-only rootfs, network mode, published port; the single
  run-directory bind mount; the exact environment allowlist; and the passed `docker inspect`
  (initial + final), in-container env and `/proc/self/mountinfo` checks.
- **Every step, item by item**: the complete `steps[]` list from the final `run.json` in order, each
  with passed/failed status, duration and the evidence paths (JSON evidence, screenshots, logs, data
  snapshots) used by that step. The final run must include every pre-existing lane step plus the
  merged ticket #7 `model-selection` step and ticket #16 `device-observation-computers` /
  `device-observation-computers-after-restart` steps.
- **Scoped Node 24 unit tests**: the exact command(s) and test scope used on the final tip (all
  existing and newly added tests, excluding only the genuinely optional old device-bridge tests),
  pass/fail/skip counts, duration and saved log. The record also names the rejected first sweep
  whose temporary directory was inside the worktree, so that non-accepted history is not mistaken
  for green evidence.
- **Retained test data**: the run directory path, confirmation it was kept (only the owned container
  and per-run image are removed by teardown), and what remains inside (`run.json`, `logs/`,
  `evidence/`, `downloads/`, `dsh-home/` profile data, `config/verify.patch.yml`, `harness/`, npm
  install/cache, browser profiles). Note which raw files may hold ephemeral tokens.
- **Safety confirmations**: the real Desktop and Web profiles were not installed into or modified by
  the run; the real user `.dsh` / `mira-projects` data was never mounted or touched; optional
  component sources (`container-node`, `postgres-lab`, device bridge `ProjectDeviceBridge` /
  `DeviceDockerHost`, remote nodes) were neither changed nor verified as working; existing Docker
  containers, images, volumes and backups (e.g. hindsight) were not touched; no data migration was
  run and no real-profile installation was performed. Each confirmation cites the observation that
  proves it (inspect/mountinfo/teardown evidence, diff scope, or host-write audit), not just a claim.
- **Residual risk**: the real DSH Desktop shell was not launched; desktop coverage is shared code
  plus unit tests only.

## Debug replay of one retained step (not acceptance)

`scripts/verify/debug.mjs` is a restricted debugging aid for a finished run that still has its
retained install, plugin, harness, config and profile. It never replaces a fresh full
`verify.mjs` run: its output is marked `debug:true`, `acceptance:false`, status only
`debug-passed` or `debug-failed`.

```powershell
E:\code\tools\node-v24.22.3-win-x64\node.exe scripts/verify/debug.mjs --help
E:\code\tools\node-v24.22.3-win-x64\node.exe scripts/verify/debug.mjs --list
E:\code\tools\node-v24.22.3-win-x64\node.exe scripts/verify/debug.mjs <run-id> <step>
```

Each invocation creates a fresh `.verify/debug/<debug-id>/run`, clones the retained installation,
plugin, harness, config and DSH_HOME profile configuration, and resets product runtime data
(projects, sessions, storages, logs, evidence, control and mock state). It builds its own
labelled image and starts its own labelled, unprivileged, read-only container with only that
debug run mounted at `/verify`. The original run is only read; the original run.json and evidence
are not modified. On exit, only this invocation's labelled container and image are removed; the
debug output stays in `.verify/debug/<debug-id>/debug.json`, `evidence/` and `logs/`. Launch
tokens and session cookies are redacted from persisted debug records.

Supported standalone steps: `http-route-roundtrip`, `web-restart`, `gitlab-integration`,
`device-observation-computers`, `external-runners`, `startup-log-check`, `isolation-evidence`.
The browser scenarios create their own fresh projects/tasks and may take as long as their normal
run counterparts; `external-runners` performs two real Web restarts. Every other verify step is
explicitly rejected with a reason (non-zero exit): bootstrap/install steps cannot be replayed
standalone, most earlier steps need in-process shared state or ids from preceding steps, and
after-restart/file/connector/model snapshots depend on scenario snapshots that are not
reconstructable. There is no silent fallback or fake success.

Limits: debug runs the retained snapshot, not uncommitted edits in the current worktree;
archives that exclude the install cannot be replayed; debug output is not evidence for
acceptance. Use `scripts/cleanup.mjs` only for owned regenerable data. The replay self-tests
(`scripts/verify/debug.test.mjs`) use temporary fixtures and fake Docker only. A real smoke on
Node 24.22.3 / DSH 0.3.0-rc.5 covered `http-route-roundtrip` and `web-restart`; the browser-based
supported steps reuse the full-lane scenarios but were not separately smoke-run through this
restricted entry point. The smoke was not repeated on DSH 0.4.0-rc.1; the 0.4.0-rc.1 upgrade run
exercised the full lane, not this restricted entry point.

## Baseline for later tickets

The first passing run's summary lives in [`docs/verify/BASELINE.md`](verify/BASELINE.md):
run id, DSH/Node/npm versions, image digests, isolation configuration/observed checks, Web
startup + HTTP result, and the evidence paths relative to `.verify/runs/<run-id>/`.
Later tickets reuse this lane by copying their plugin under test into `plugin/` and its install
artifacts into the same run, keeping the model stub `mira-stub`/`mira-stub-model` and the
isolation contract untouched. Re-run `verify.mjs` after upgrading DSH/Node pins; the version
checks fail closed instead of silently testing another version. The current DSH 0.4.0-rc.1 upgrade
baseline is in [`docs/verify/BASELINE-0.4.0-rc.1.md`](verify/BASELINE-0.4.0-rc.1.md);
`BASELINE.md` remains the historical DSH 0.3 first-pass record.
