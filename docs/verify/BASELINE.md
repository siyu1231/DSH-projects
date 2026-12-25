# Verification baseline — ticket #2 (first passing run)

This is the committed summary of the first passing run of the isolated Web verification
lane. It is the baseline later DSH 0.3.x tickets compare against. Raw evidence, logs,
installed packages and the ephemeral runtime token/cookie stay only in the gitignored
run directory; nothing below contains a secret.

## Run identity

| Field | Value |
| --- | --- |
| Run id | `20261225T092821-3d7e172e` |
| Run record | `.verify/runs/20261225T092821-3d7e172e/run.json` (`schema: mira.verify.run/v1`) |
| Command | `node scripts/verify/verify.mjs` (host: portable Node v24.22.3, Windows x64) |
| Started (UTC) | `2026-12-25T09:28:21.959Z` |
| Finished (UTC) | `2026-12-25T09:34:52.440Z` |
| Wall duration | 390,481 ms (~6 min 30 s; 341,486 ms of that is the fresh npm install) |
| Result | **PASS** — 11/11 steps passed, `failure: null` |
| Host Docker server | 29.3.1 (Docker Desktop, Linux containers) |

## Versions

| Component | Version / identity |
| --- | --- |
| DSH package | `@deepseek-ai/dsh@0.3.0-rc.5` installed fresh from `https://registry.npmmirror.com` into `install/` |
| DSH CLI `--version` | `0.3.0-rc.5` |
| Container Node | `v24.22.3` |
| Container npm | `11.19.1` |
| Host Node | `v24.22.3` |
| Base image (pinned, shared from mirror) | `docker.m.daocloud.io/library/node@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530` (tag `docker.m.daocloud.io/library/node:24.22.3-bookworm-slim`) |
| Per-run derived image | tag `mira-verify-20261225t092821-3d7e172e-node24:local`, id `sha256:277a774d0c251e613ba04d688c0c1767431ade6e9b85b5933795fc9300844b0e` (removed by teardown) |
| Model stub | in-container deterministic OpenAI-compatible stub on `127.0.0.1:4010/v1`; provider `mira-stub`, model `mira-stub-model`, reply `MIRA_STUB_OK` |

## Isolation configuration and observed checks

Configured by `verify.mjs` / `container-main.mjs`:

- Container `mira-verify-20261225T092821-3d7e172e-web`, labels `mira.verify.owned=true`, `mira.verify.run-id=20261225T092821-3d7e172e`, `mira.verify.ticket=2`.
- `--user 1000:1000`, `--cap-drop ALL`, `--security-opt no-new-privileges:true`, `--read-only`, default `bridge` network, no added devices/namespaces/binds.
- Exactly one mount: `<repo>/.verify/runs/20261225T092821-3d7e172e` → `/verify` (bind, read-write, not shared). No Docker socket, no real user home/profile/plugins.
- Ports: only `127.0.0.1:13503 -> 3080/tcp` (loopback, Docker-assigned ephemeral host port). DSH itself bound the container bridge IP `172.17.0.3:3080`, with `--public-url http://127.0.0.1:13503/` and `--trusted-host 127.0.0.1:13503`.
- Env (explicit allowlist): `DSH_HOME=/verify/dsh-home`, `TMPDIR=/verify/tmp`, `npm_config_cache=/verify/npm-cache`, `HOME=/verify/home`, `XDG_CONFIG_HOME=/verify/home/.config`, `XDG_CACHE_HOME=/verify/home/.cache`, `XDG_DATA_HOME=/verify/home/.local/share`, `XDG_STATE_HOME=/verify/home/.local/state`, `DSH_TELEMETRY_MODE=DISABLED`, `npm_config_registry=https://registry.npmmirror.com`, `CI=true`, `NO_COLOR=1`, and only the local placeholder `MIRA_STUB_API_KEY` (not a secret). No host credentials are forwarded.

Observed, automated checks (all passed, zero problems):

- `evidence/docker-inspect-initial.json` and `evidence/docker-inspect-final.json`: name, ownership labels, per-run image id, running state, user `1000:1000`, non-privileged, `CapDrop: ["ALL"]`, no `CapAdd`, `no-new-privileges:true`, `ReadonlyRootfs: true`, `NetworkMode: "bridge"`, no host pid/ipc/uts/userns, no host devices or device requests, no legacy binds, `AutoRemove: false`, exactly one bind mount from this run directory to `/verify`, only `3080/tcp` published on `127.0.0.1:13503`, all required env values exact, non-empty stub credential, bridge IP `172.17.0.3`.
- `logs/container-mountinfo.txt` + `logs/container-env-isolation.json`: checked from inside the container by `container-main.mjs` (uid 1000, gid 1000, Node v24.22.3, 9 required env entries) and re-validated by the host at `isolation-evidence`: root `/` is `ro`, `/verify` is `rw`, no docker socket or `.dsh`/`.ssh`/`.aws` mountpoints, every isolation env var under `/verify`.
- Post-run Docker state: own container and per-run image removed; pre-existing `hindsight` container, `hindsight`/`busybox` images and volumes untouched; the pulled mirror base Node image remains (shared, pinned by digest).

## DSH configuration overlay (`config/verify.patch.yml`)

- `agent-default-model`: provider `mira-stub`, model `mira-stub-model` (patched default model).
- `llm-pi-ai`: provider `mira-stub` — displayName `MIRA Local Deterministic Stub`, apiKeyEnv `MIRA_STUB_API_KEY`, api `openai-completions`, baseURL `http://127.0.0.1:4010/v1`, model `mira-stub-model` (name `MIRA Stub Model`).
- `session-telemetry-otel`: mode `DISABLED` (also `DSH_TELEMETRY_MODE=DISABLED`).
- `evidence/dsh-config-dump.txt` is the real `dsh --profile web --patch /verify/config/verify.patch.yml --dump-config` output from inside the container; all three checks passed. Profile `web` was freshly created inside the run's `dsh-home`; no user plugins, projects or chats were present.

## Steps and results

| # | Step | Result | Duration (ms) | Key evidence (relative to run directory) |
| --- | --- | --- | --- | --- |
| 1 | `docker-preflight` | passed | 150 | `run.json`, `logs/host.log` |
| 2 | `image-build` | passed | 1,156 | `harness/Dockerfile`, `logs/docker-build.log` |
| 3 | `container-create` | passed | 425 | `evidence/docker-inspect-initial.json` |
| 4 | `npm-install` | passed | 341,486 | `logs/npm-install.log`, `install/`, `npm-cache/` |
| 5 | `version-check` | passed | 1,695 | `evidence/versions.json` |
| 6 | `config-dump` | passed | 1,391 | `evidence/dsh-config-dump.txt` |
| 7 | `model-stub-probe` | passed | 226 | `evidence/model-stub-probe.json`, `logs/model-stub.log` |
| 8 | `launch-runtime` | passed | 1 | `runtime.json`, `logs/dsh-command.txt` |
| 9 | `web-startup` | passed | 38,569 | `evidence/web-startup.txt` (redacted), raw `logs/dsh-web.log` |
| 10 | `web-auth-handshake` | passed | 4,725 | `evidence/web-launch.json`, `evidence/web-session.json`, `evidence/web-index.html`, `evidence/web-index.headers.json` |
| 11 | `isolation-evidence` | passed | 59 | `evidence/docker-inspect-final.json`, `logs/container-mountinfo.txt`, `logs/container-env-isolation.json` |

## Startup and HTTP result

- The in-container stub probe passed all 9 checks: healthz 200 naming the deterministic model, `/v1/models` listing it, non-streaming completion 200 with `MIRA_STUB_OK`, two non-streaming replies byte-identical, streaming returns an event stream, terminates with `[DONE]`, and streamed deltas assemble `MIRA_STUB_OK`.
- Real DSH Web printed its launch URL after ~38.6 s: `dsh web: listening on 172.17.0.3 over plain HTTP; restrict this port to a trusted proxy or network` then `http://127.0.0.1:13503/?token=<redacted>` (redacted in `evidence/web-startup.txt`; raw token only in gitignored `logs/dsh-web.log`).
- `GET http://127.0.0.1:13503/?token=…` → **303** with `Location: ./` and a host-only `dsh-auth-*` session cookie (`HttpOnly`, `SameSite=Strict`, `Path=/`, `Max-Age=2592000`). Cookie value is not stored in evidence.
- Unauthenticated `GET http://127.0.0.1:13503/` → **401** `text/html; charset=utf-8`, 13,527 bytes login/connect page, no app shell.
- Authenticated `GET http://127.0.0.1:13503/` (resolved redirect `./`) → **200** `text/html; charset=utf-8`, 49,543 bytes, containing `<div id="root"`, `type="module"`, and `<title>DeepSeek Harness</title>`.
- Teardown: owned container `mira-verify-20261225T092821-3d7e172e-web` removed; owned image `mira-verify-20261225t092821-3d7e172e-node24:local` removed; run directory kept in full.

## Evidence index (relative to `.verify/runs/20261225T092821-3d7e172e/`)

- Record: `run.json` (status, steps, versions, isolation contract/observed, evidence index, teardown).
- Config: `config/verify.patch.yml`, `evidence/dsh-config-dump.txt`.
- Versions/provenance: `evidence/versions.json`, `harness/Dockerfile`.
- Isolation: `evidence/docker-inspect-initial.json`, `evidence/docker-inspect-final.json`, `logs/container-mountinfo.txt`, `logs/container-env-isolation.json`, `logs/container-main.log`.
- Model stub: `evidence/model-stub-probe.json`, `logs/model-stub.log`.
- Web startup: `evidence/web-startup.txt` (redacted), raw `logs/dsh-web.log`.
- Web reachability: `evidence/web-launch.json`, `evidence/web-session.json`, `evidence/web-index.html`, `evidence/web-index.headers.json`.
- Process logs: `logs/host.log`, `logs/npm-install.log`, `logs/docker-build.log`, `logs/dsh-command.txt`.
- Fresh per-run state: `dsh-home/`, `home/`, `tmp/`, `npm-cache/`, `install/`, `plugin/` (baseline only has `plugin/README.txt`, no local plugin).

## Failure-path check (Docker refused)

Separately, the lane was run with `DOCKER_HOST=tcp://127.0.0.1:1` (nothing listening) to
exercise the fail-closed path:

- Run id `20261225T093458-51d2e01a`, record `.verify/runs/20261225T093458-51d2e01a/run.json`, process exit **1**.
- Only step `docker-preflight` ran and failed; `status: "failed"`, `failure.kind: "docker-unavailable"`, message starts `docker version failed (exit 1): error during connect: Get "http://127.0.0.1:1/v1.54/version": dial tcp 127.0.0.1:1: connectex: No connection could be made because the target machine actively refused it.`.
- `teardown.skipped: "no owned Docker resources were created"`; no image, container or host DSH process was started; the run directory was kept.

## Baseline facts later tickets can rely on

- Run `node scripts/verify/verify.mjs` from this worktree with Node 24; the server needs ~40–60 s after launch to print its URL; the poll budget is 300 s.
- The overlay routes the default model to `mira-stub`/`mira-stub-model` on the in-container stub `127.0.0.1:4010/v1`; telemetry is disabled. Fresh DSH install is pinned to `0.3.0-rc.5` and container Node to `24.22.3`; mismatches fail closed.
- Web auth uses the printed launch-token URL once (303 → `./`) to obtain an `HttpOnly; SameSite=Strict` `dsh-auth-*` cookie; unauthenticated `/` is 401; authenticated `/` is the 200 HTML app shell.
- Use `node scripts/verify/cleanup.mjs <run-id>` to remove a retained run explicitly; never use shell/PowerShell recursive deletion. The running lane never deletes run data.
