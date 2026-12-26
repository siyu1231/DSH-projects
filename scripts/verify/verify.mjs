#!/usr/bin/env node
// Isolated Web verification lane (ticket #2).
// One run = one unique run directory under .verify/runs/<runId>/ mounted as
// /verify in one unprivileged Docker container built from a per-run image tag.
// Real DSH 0.3.0-rc.5 Web runs inside against the in-container deterministic
// model stub. There is deliberately no host fallback: if Docker is missing,
// refused or misconfigured the run is recorded as failed and the lane stops.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { STUB_MODEL_ID, STUB_MEMORY_TOOL_NAME, STUB_PROVIDER_ID, STUB_REPLY, STUB_TOOL_ARGS, STUB_TOOL_NAME, STUB_TOOL_REPLY } from './container/stub-model.mjs';
import { findBrowserExecutable, launchBrowser } from './lib/browser-driver.mjs';
import { dismissPreviewNotice } from './lib/preview-notice.mjs';
import { OWNER, runOwnerBeforeRestart, runOwnerAfterRestart } from './lib/owner-scenario.mjs';
import { CHAT, runChatAfterRestart, runChatBeforeRestart } from './lib/chat-scenario.mjs';
import { runExecution } from './lib/execution-scenario.mjs';
import { runModelSelection } from './lib/model-scenario.mjs';
import { runExternalRunners } from './lib/external-scenario.mjs';
import { runFilesBeforeRestart, runFilesAfterRestart } from './lib/files-scenario.mjs';
import { runCollab } from './lib/collab-scenario.mjs';
import { runMiraAfterRestart, runMiraBeforeRestart, runRoleIsolation } from './lib/mira-scenario.mjs';
import { runBackgroundAfterRestart, runBackgroundBeforeRestart } from './lib/background-scenario.mjs';
import { GITLAB_MOCK_TOKEN, runGitlabScenario } from './lib/gitlab-scenario.mjs';
import { runAutomationAfterRestart, runAutomationBeforeRestart } from './lib/automation-scenario.mjs';
import { runConnectorsAfterRestart, runConnectorsBeforeRestart } from './lib/connector-scenario.mjs';
import { runDeviceAfterRestart, runDeviceBeforeRestart } from './lib/device-scenario.mjs';
import {
  REQUIRED_CONTAINER_ENV,
  VERIFY_DIR,
  WEB_CONTAINER_PORT,
  expectedContainerName,
  expectedImageTag,
  hostRunDirectories,
  inContainerProblems,
  inspectIsolation,
  looksLikeDockerUnavailable,
  newRunId,
  ownsResourceLabels,
} from './lib/safety.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..');
const VERIFY_ROOT = path.join(REPO_ROOT, '.verify');
const RUNS_ROOT = path.join(VERIFY_ROOT, 'runs');
const DSH_VERSION = '0.3.0-rc.5';
const DSH_PACKAGE = `@deepseek-ai/dsh@${DSH_VERSION}`;
const PNPM_VERSION = '10.34.10';
const PNPM_PACKAGE = `pnpm@${PNPM_VERSION}`;
const PLUGIN_NAME = 'dsh-mira-projects';
const NODE_VERSION = '24.22.3';
// ponytail: the pinned base Node image is shared across runs (pulled from the mirror once).
// Each run still builds its own labeled image tag on top; switch to a fully private base image if isolation rules demand it.
const NODE_IMAGE_NAME = 'docker.m.daocloud.io/library/node';
const NODE_IMAGE_TAG = `${NODE_IMAGE_NAME}:${NODE_VERSION}-bookworm-slim`;
const NODE_IMAGE_DIGEST = 'sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530';
const NODE_IMAGE_DIGEST_REF = `${NODE_IMAGE_NAME}@${NODE_IMAGE_DIGEST}`;
const NPM_REGISTRY = 'https://registry.npmmirror.com';
const STUB_API_KEY = 'mira-stub-local-not-a-secret';
const CONTAINER_SCRIPT = '/verify/harness/container/container-main.mjs';
const DSH_BIN = '/verify/install/node_modules/@deepseek-ai/dsh/lib/bin.js';
const PATCH_FILE = '/verify/config/verify.patch.yml';
const WEB_LOG_PATH = 'logs/dsh-web.log';
const USAGE = [
  'Usage: node scripts/verify/verify.mjs',
  '',
  'Runs the ticket #5/#6/#7/#8/#9/#10/#11/#12/#13/#14/#15/#16 isolated Web verification lane in a fresh unprivileged Docker container:',
  'installs the local plugin into a fresh DSH 0.3 profile, checks startup, renders the real Web UI, round-trips one plugin route, uses real UI input to create/edit a project and its tasks, then chats with the coordinator in the project conversation: the deterministic model stub scripts a real plugin tool call, streaming text and tool cards must render and persist into project messages, survive a page reload, and continue in the same coordinator session after a full DSH Web process restart.',
  'Ticket #13 also configures a ticket-linked project in the real UI against a deterministic local mock GitLab inside the container, then checks linked Issue/MR readback, task comments observed by the mock, external comment/status sync with untrusted summaries in the project chat, and sync failure/recovery without leaving the task mid-flight or bypassing acceptance.',
  'It also opens Mira personal assistant in the native 0.3 hub conversation: streams replies, runs a scripted hub_about_remember tool call with its result, shows the saved memory and a renamed assistant look in personal settings, proves later turns read the memory/look, persists history/memory/settings across reload and full Web restart, and checks role visibility (Mira sees hub tools but not project tools; coordinator/member never see hub tools).',
  'Ticket #7: lists the real DSH 0.3 model catalog and default model via the plugin API and member/task selectors, saves reasoning effort, opens a real task session in the native model menu, switches model mid-stream (next step only), then switches model and reasoning effort mid-stream again; the next real stub requests must use the new provider/model/effort, follower avatars/tags/task controls must match actual execution, and choices must survive reload.',
  'Ticket #14 adds external executors: Claude Code and Codex are picked through the existing 「由谁执行」 member setting with only local CLI stubs on /verify/bin in the container PATH; tasks are handed over with the project instructions, member role, task brief and workspace, the task UI shows the run log/output, sign-in and failed-exit notices are shown and retryable, a message sent while the runner is working is queued and delivered to the resumed session, and replies are written back and survive a full Web restart.',
  'It also creates project automations from the real Web UI/action API on the genuine DSH 0.3 schedule service: real due occurrences wake the project coordinator (inbox read + mirrored reply), pause deletes the native plan and stays silent past its would-be due time, re-enable registers a fresh generation, and a full Web restart reconciles active/completed/paused plans so the pending periodic plan and a re-enabled one-shot still fire.',
  'For ticket #12 it enables two read-only connectors (Feishu chat and Graph mail) from the real 邮件与飞书来源 dialog against isolated loopback mocks: observes the first and incremental Feishu poll, a mail timeout that leaves Feishu and Mira working, retry after recovery, mail tombstone/dedupe/retention, Mira hub_search over pulled records, a next_step card on the 待你决定 board and today view, an isolated Feishu HTTP 500 with retained records and mail still syncing, UI pause/re-enable, and a full DSH Web process restart that keeps configuration, policies and pulled observations.',
  'Ticket #9 adds files and deliverables: uploads an image and a Markdown file through the real native composer file input, checks the native message card name/type/size and loaded thumbnail, project-file registration, the shared files list, inline previews, real browser downloads matching stored bytes, task deliverables collected from the worker workspace, and the same after a page refresh and a full Web process restart; storage is inside this profile data directory under /verify.',
  'Ticket #16 exercises the regular device paths only through local loopback in the isolated container: a mock synced device enables observation sync in the real 活动与设备 dialog, submits observations and a PNG through the device entrance, the owner saves observation/screenshot retention, the real activity UI shows raw records, key image and scheduled window summary, personal assistant hub_search/hub_source finds the mock observation and screenshot records, a paired mock computer appears in 电脑 and runs a task as its execution place, a mock screenshot asks a question through the woken conversation, and 截图来问 pastes a mock screenshot into the native composer so the assistant answers from the records; the same data is verified after the full Web restart. The optional device bridge (ProjectDeviceBridge / DeviceDockerHost) is not enabled or tested.',
  'Every run creates .verify/runs/<runId>/ (kept by default) and prints PASS/FAIL plus the run record path.',
  'Docker is required; there is no host fallback. Exit codes: 0 pass, 1 run failed, 2 usage/Node version error.',
  '',
  'Options:',
  '  -h, --help   show this help',
].join('\n');

const nowIso = () => new Date().toISOString();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const truncate = (text, max = 1800) => {
  const value = String(text ?? '').trim();
  return value.length <= max ? value : `…${value.slice(-max)}`;
};
const redactSecrets = (text) => String(text ?? '')
  .replace(/token=[A-Za-z0-9_~.%-]+/g, 'token=<redacted>')
  .replace(/dsh-auth-[A-Za-z0-9_-]+=[^;\s]+/g, 'dsh-auth-<name>=<redacted>');

class LaneError extends Error {
  constructor(kind, message) {
    super(message);
    this.name = 'LaneError';
    this.kind = kind;
  }
}

function dockerEnv() {
  const env = { ...process.env };
  delete env.NODE_EXTRA_CA_CERTS;
  return env;
}

function runDocker(args, { timeoutMs = 60000, cwd = REPO_ROOT } = {}) {
  const result = spawnSync('docker', args, {
    cwd,
    env: dockerEnv(),
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '', error: result.error };
}

function summarizeDockerFailure(result) {
  const detail = [result.error?.message, result.stderr, result.stdout].filter(Boolean).join('\n');
  const status = result.status === null ? 'no exit' : `exit ${result.status}`;
  const timedOut = result.error?.code === 'ETIMEDOUT' ? 'timed out; ' : '';
  return { detail: truncate(detail), status, timedOut };
}

function dockerFailure(args, result, kind = 'docker-command-failed') {
  const { detail, status, timedOut } = summarizeDockerFailure(result);
  const dockerUnavailable = looksLikeDockerUnavailable(detail);
  return new LaneError(
    dockerUnavailable ? 'docker-unavailable' : kind,
    `docker ${args.slice(0, 2).join(' ')} failed (${timedOut}${status}): ${detail || 'no output'}`,
  );
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('-h') || args.includes('--help')) {
    process.stdout.write(USAGE + '\n');
    return 0;
  }
  if (args.length > 0) {
    process.stderr.write(`verify: unexpected argument(s): ${args.join(' ')}\n${USAGE}\n`);
    return 2;
  }
  if (Number(process.versions.node.split('.')[0]) < 24) {
    process.stderr.write(`verify: Node 24 is required to run the verification lane (found ${process.version}).\n`);
    return 2;
  }
  delete process.env.NODE_EXTRA_CA_CERTS;

  fs.mkdirSync(RUNS_ROOT, { recursive: true });
  const runId = newRunId();
  const runDir = path.join(RUNS_ROOT, runId);
  fs.mkdirSync(runDir, { recursive: true });
  const runDirs = {
    config: path.join(runDir, 'config'),
    logs: path.join(runDir, 'logs'),
    evidence: path.join(runDir, 'evidence'),
    harness: path.join(runDir, 'harness'),
    dshHome: path.join(runDir, 'dsh-home'),
    home: path.join(runDir, 'home'),
    tmp: path.join(runDir, 'tmp'),
    npmCache: path.join(runDir, 'npm-cache'),
    install: path.join(runDir, 'install'),
    plugin: path.join(runDir, 'plugin'),
  };
  for (const dir of hostRunDirectories(runDirs)) fs.mkdirSync(dir, { recursive: true });
  fs.cpSync(path.join(SCRIPT_DIR, 'container'), path.join(runDirs.harness, 'container'), { recursive: true });
  fs.cpSync(path.join(SCRIPT_DIR, 'lib'), path.join(runDirs.harness, 'lib'), { recursive: true });
  fs.copyFileSync(path.join(SCRIPT_DIR, 'container', 'verify.patch.yml'), path.join(runDirs.config, 'verify.patch.yml'));
  // Copy only what the package publishes: no tests, docs, node_modules or local run data.
  for (const entry of ['package.json', 'cordis.patch.yml', 'lib', 'computer']) {
    fs.cpSync(path.join(REPO_ROOT, 'plugin', entry), path.join(runDirs.plugin, entry), { recursive: true });
  }
  const containerName = expectedContainerName(runId);
  const imageTag = expectedImageTag(runId);
  const labels = { 'mira.verify.owned': 'true', 'mira.verify.run-id': runId, 'mira.verify.ticket': '16' };
  const dockerfile = [
    'FROM ' + NODE_IMAGE_DIGEST_REF,
    'LABEL mira.verify.owned="true"',
    `LABEL mira.verify.run-id="${runId}"`,
    'LABEL mira.verify.ticket="16"',
    "RUN sed -i 's|http://deb.debian.org|http://mirrors.aliyun.com|g; s|http://security.debian.org|http://mirrors.aliyun.com|g; s|https://mirrors.aliyun.com|http://mirrors.aliyun.com|g' /etc/apt/sources.list.d/debian.sources && apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/* && git config --system --add safe.directory '*' && git --version",
    '',
  ].join('\n');
  fs.writeFileSync(path.join(runDirs.harness, 'Dockerfile'), dockerfile);

  const hostLogPath = path.join(runDirs.logs, 'host.log');
  const startedMs = Date.now();
  const record = {
    schema: 'mira.verify.run/v1',
    ticket: 16,
    title: 'ticket #16: real DSH 0.3 isolated Web regular device paths: mock device sync entrance observations and PNG, owner-enabled sync policy, observation summaries and retention, searchable personal observations and screenshot records, computer list and task routing to a mock computer, screenshot-to-ask with OCR reply, and 截图来问 pasting a mock screenshot into the native composer with file/record reading; persisted across page reload and full Web restart, on top of owner flow, project chat, Mira personal assistant, background jobs, task execution, files, collaboration, connectors and role isolation; includes ticket #7 model catalog + reasoning effort selection in member/task selectors and the native session model menu, live mid-stream switching effective on the next step, actual-run display on avatars/tags/task controls, reload persistence; preserving #5/#6/#7/#8/#9/#10/#11/#12/#13/#14/#15 regression flows',
    runId,
    status: 'running',
    startedAt: nowIso(),
    finishedAt: null,
    durationMs: null,
    host: {
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      repoRoot: REPO_ROOT,
      verifyRoot: VERIFY_ROOT,
      runDir,
    },
    planned: { dsh: DSH_PACKAGE, node: NODE_VERSION, pnpm: PNPM_PACKAGE, plugin: PLUGIN_NAME, webEntry: 'dsh --profile web', modelStub: { provider: STUB_PROVIDER_ID, model: STUB_MODEL_ID, reply: STUB_REPLY, scriptedToolCall: { tool: STUB_TOOL_NAME, arguments: STUB_TOOL_ARGS }, toolReply: STUB_TOOL_REPLY, miraScriptedMemoryTool: STUB_MEMORY_TOOL_NAME } },
    versions: {},
    images: {},
    resources: {
      container: { name: containerName, labels, published: null },
      image: { tag: imageTag, labels, id: null },
      network: 'Docker default bridge (existing; not created or modified by this run)',
    },
    isolation: {
      contract: {
        containerUser: '1000:1000',
        capabilities: { drop: ['ALL'], add: [] },
        securityOptions: ['no-new-privileges:true'],
        readonlyRootfs: true,
        networkMode: 'bridge; DSH binds the container bridge IP; only 127.0.0.1:<ephemeral> -> 3080/tcp is published',
        mounts: [{ type: 'bind', source: runDir, target: VERIFY_DIR, readWrite: true }],
        env: REQUIRED_CONTAINER_ENV,
        stubCredential: 'MIRA_STUB_API_KEY=<local placeholder, not a secret>',
        npmRegistry: NPM_REGISTRY,
        forbidden: ['privileged mode', 'host network/pid/ipc/uts/user namespaces', 'Docker socket', 'real user home or profile', 'existing containers/images/volumes'],
      },
      observed: { checks: [] },
    },
    steps: [],
    failure: null,
    teardown: null,
    artifacts: {
      runRecord: 'run.json',
      hostLog: 'logs/host.log',
      npmInstallLog: 'logs/npm-install.log',
      pluginInstallLog: 'logs/plugin-install.log',
      startupLogCheck: 'evidence/startup-log-check.json',
      httpRoute: 'evidence/http-route-roundtrip.json',
      browser: 'evidence/browser-render.json',
      browserScreenshot: 'evidence/web-rendered.png',
      browserProfile: 'evidence/browser-profile.json',
      ownerFlow: 'evidence/owner-flow.json',
      ownerFlowAfterRestart: 'evidence/owner-flow-after-restart.json',
      ownerScreenshots: 'evidence/owner-*.png',
      ownerScreenshotsAfterRestart: 'evidence/owner-restart-*.png',
      projectChat: 'evidence/project-chat.json',
      projectChatAfterRestart: 'evidence/project-chat-after-restart.json',
      chatScreenshots: 'evidence/chat-*.png',
      chatScreenshotsAfterRestart: 'evidence/chat-restart-*.png',
      gitlabIntegration: 'evidence/gitlab-integration.json',
      gitlabScreenshots: 'evidence/gitlab-*.png',
      gitlabMockRequests: 'mock-gitlab/requests.jsonl',
      taskExecution: 'evidence/task-execution.json',
      taskExecutionScreenshots: 'evidence/exec-*.png',
      deviceObservations: 'evidence/device.json',
      deviceObservationsAfterRestart: 'evidence/device-after-restart.json',
      deviceScreenshots: 'evidence/device-*.png',
      deviceTokenFile: 'logs/device-token-file.json',
      mockDeviceLog: 'logs/mock-device-t16.log',
      deviceInContainerState: 'mock-t16',
      filesAttachments: 'evidence/files-attachments.json',
      filesAttachmentsAfterRestart: 'evidence/files-attachments-after-restart.json',
      filesScreenshots: 'evidence/files-*.png',
      filesDownloads: 'downloads/files',
      filesDownloadsAfterRestart: 'downloads/files-restart',
      filesWebRestart: 'evidence/files-web-restart.json',
      externalRunners: 'evidence/external-runners.json',
      externalRunnersScreenshots: 'evidence/external-*.png',
      externalCliWrappers: 'logs/external-cli-wrappers.json',
      externalCliStubLog: 'logs/external-cli-stub.jsonl',
      stubScript: 'config/stub-script.json',
      miraAssistant: 'evidence/mira-assistant.json',
      miraAssistantAfterRestart: 'evidence/mira-assistant-after-restart.json',
      backgroundJobs: 'evidence/background-jobs.json',
      backgroundJobsAfterRestart: 'evidence/background-jobs-after-restart.json',
      backgroundScreenshots: 'evidence/background-*.png',
      backgroundScreenshotsAfterRestart: 'evidence/background-restart-*.png',
      automations: 'evidence/automation.json',
      automationAfterRestart: 'evidence/automation-after-restart.json',
      automationScreenshots: 'evidence/automation-*.png',
      automationScreenshotsAfterRestart: 'evidence/automation-restart-*.png',
      roleIsolation: 'evidence/role-isolation.json',
      miraScreenshots: 'evidence/mira-*.png',
      miraScreenshotsAfterRestart: 'evidence/mira-restart-*.png',
      roleScreenshots: 'evidence/role-*.png',
      modelSelection: 'evidence/model-selection.json',
      modelSelectionScreenshots: 'evidence/model-*.png',
      webRestart: 'evidence/web-restart.json',
      stateBeforeRestart: 'evidence/state-before-restart.json',
      stateAfterRestart: 'evidence/state-after-restart.json',
      stateFinal: 'evidence/state-final.json',
      restartControl: 'control',
      dockerBuildLog: 'logs/docker-build.log',
      containerLog: 'logs/container-main.log',
      webLog: 'logs/dsh-web.log',
      stubLog: 'logs/model-stub.log',
      dockerInspectInitial: 'evidence/docker-inspect-initial.json',
      dockerInspectFinal: 'evidence/docker-inspect-final.json',
      inContainerMountinfo: 'logs/container-mountinfo.txt',
      inContainerEnv: 'logs/container-env-isolation.json',
      configDump: 'evidence/dsh-config-dump.txt',
      modelStubProbe: 'evidence/model-stub-probe.json',
      webStartup: 'evidence/web-startup.txt',
      webSession: 'evidence/web-session.json',
      webIndexHtml: 'evidence/web-index.html',
      webIndexHeaders: 'evidence/web-index.headers.json',
      webLaunch: 'evidence/web-launch.json',
      versions: 'evidence/versions.json',
      patch: 'config/verify.patch.yml',
      harness: 'harness',
      dshHome: 'dsh-home',
      tmp: 'tmp',
      npmCache: 'npm-cache',
      install: 'install',
      plugin: 'plugin',
    },
    browser: { where: 'host private headless Chromium profile under the run directory; reaches only the published 127.0.0.1 loopback port', executable: findBrowserExecutable(), userDataDir: path.join(runDir, 'browser'), profile: 'evidence/browser-profile.json', screenshot: 'evidence/web-rendered.png' },
    evidence: {},
  };
  const recordPath = path.join(runDir, 'run.json');
  const persist = () => fs.writeFileSync(recordPath, JSON.stringify(record, null, 2) + '\n');
  persist();

  const log = (message, stream = 'stdout') => {
    const line = `[${nowIso()}] ${message}`;
    fs.appendFileSync(hostLogPath, line + '\n');
    (stream === 'stderr' ? process.stderr : process.stdout).write(line + '\n');
  };
  const writeEvidence = (relativePath, content) => {
    const target = path.join(runDirs.evidence, relativePath);
    fs.writeFileSync(target, content);
    return target;
  };
  const readJsonFile = (file) => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));

  async function step(name, fn) {
    const entry = { name, status: 'running', startedAt: nowIso() };
    record.steps.push(entry);
    record.currentStep = name;
    persist();
    log(`step ${name}: start`);
    try {
      const value = await fn();
      entry.status = 'passed';
      entry.finishedAt = nowIso();
      entry.durationMs = Date.parse(entry.finishedAt) - Date.parse(entry.startedAt);
      record.currentStep = null;
      persist();
      log(`step ${name}: passed (${entry.durationMs} ms)`);
      return value;
    } catch (error) {
      entry.status = 'failed';
      entry.finishedAt = nowIso();
      entry.durationMs = Date.parse(entry.finishedAt) - Date.parse(entry.startedAt);
      entry.error = String(error?.message ?? error);
      record.failure = { step: name, kind: error?.kind ?? 'error', message: entry.error };
      record.currentStep = null;
      persist();
      throw error;
    }
  }

  let imageAttempted = false;
  let containerAttempted = false;
  let imageId = null;
  let hostPort = null;
  let containerIp = null;

  try {
    await step('docker-preflight', async () => {
      const version = runDocker(['version', '--format', '{{.Server.Version}}'], { timeoutMs: 30000 });
      if (version.error || version.status !== 0 || !version.stdout.trim()) {
        const failure = dockerFailure(['version'], version);
        if (failure.kind === 'docker-unavailable') {
          failure.message += ' — Docker is unavailable or access was refused; stopped without host fallback.';
        }
        throw failure;
      }
      record.host.dockerServerVersion = version.stdout.trim();
      log(`docker server ${record.host.dockerServerVersion}`);

      let baseInspect = runDocker(['image', 'inspect', NODE_IMAGE_DIGEST_REF], { timeoutMs: 60000 });
      if (baseInspect.error || baseInspect.status !== 0) {
        log(`base image not present locally; pulling ${NODE_IMAGE_DIGEST_REF} from the mirror`);
        const pull = runDocker(['pull', NODE_IMAGE_DIGEST_REF], { timeoutMs: 600000 });
        fs.writeFileSync(path.join(runDirs.logs, 'docker-pull.log'), pull.stdout + pull.stderr);
        if (pull.error || pull.status !== 0) throw dockerFailure(['pull', NODE_IMAGE_DIGEST_REF], pull, 'docker-pull-failed');
        baseInspect = runDocker(['image', 'inspect', NODE_IMAGE_DIGEST_REF], { timeoutMs: 60000 });
      }
      if (baseInspect.error || baseInspect.status !== 0) throw dockerFailure(['image', 'inspect'], baseInspect);
      const base = JSON.parse(baseInspect.stdout)[0];
      if (!base || base.Id !== NODE_IMAGE_DIGEST || !(base.RepoDigests ?? []).includes(NODE_IMAGE_DIGEST_REF)) {
        throw new LaneError('image-provenance', `base image does not match pinned digest ${NODE_IMAGE_DIGEST}: got id=${base?.Id}, repoDigests=${JSON.stringify(base?.RepoDigests)}`);
      }
      record.images.base = { ref: NODE_IMAGE_DIGEST_REF, tag: NODE_IMAGE_TAG, id: base.Id, repoDigests: base.RepoDigests };
    });

    await step('image-build', async () => {
      imageAttempted = true;
      const buildArgs = ['build', '-f', path.join(runDirs.harness, 'Dockerfile'), '-t', imageTag,
        '--network', 'host',
        '--label', `mira.verify.owned=true`, '--label', `mira.verify.run-id=${runId}`, '--label', 'mira.verify.ticket=16',
        runDirs.harness];
      const build = runDocker(buildArgs, { timeoutMs: 180000 });
      fs.writeFileSync(path.join(runDirs.logs, 'docker-build.log'), build.stdout + build.stderr);
      if (build.error || build.status !== 0) throw dockerFailure(['build'], build);
      const inspected = runDocker(['image', 'inspect', imageTag], { timeoutMs: 60000 });
      if (inspected.error || inspected.status !== 0) throw dockerFailure(['image', 'inspect'], inspected);
      const image = JSON.parse(inspected.stdout)[0];
      if (!image || !ownsResourceLabels(image.Config?.Labels, runId)) {
        throw new LaneError('isolation', `per-run image ${imageTag} is missing ownership labels`);
      }
      imageId = image.Id;
      record.images.run = { tag: imageTag, id: imageId, labels: image.Config.Labels, dockerfile: 'harness/Dockerfile', baseRef: NODE_IMAGE_DIGEST_REF };
      record.resources.image.id = imageId;
    });

    await step('container-create', async () => {
      containerAttempted = true;
      const createArgs = [
        'run', '-d', '--name', containerName,
        '--label', 'mira.verify.owned=true', '--label', `mira.verify.run-id=${runId}`, '--label', 'mira.verify.ticket=16',
        '--user', '1000:1000', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true', '--read-only',
        '--publish', `127.0.0.1::${WEB_CONTAINER_PORT}/tcp`,
        '--mount', `type=bind,source=${runDir},target=${VERIFY_DIR}`,
        '--workdir', VERIFY_DIR,
        ...Object.entries(REQUIRED_CONTAINER_ENV).flatMap(([key, value]) => ['--env', `${key}=${value}`]),
        '--env', `MIRA_STUB_API_KEY=${STUB_API_KEY}`,
        '--env', `GITLAB_TOKEN=${GITLAB_MOCK_TOKEN}`,
        '--env', `npm_config_registry=${NPM_REGISTRY}`,
        '--env', 'npm_config_update_notifier=false', '--env', 'npm_config_fund=false', '--env', 'npm_config_audit=false',
        '--env', 'CI=true', '--env', 'NO_COLOR=1',
        '--entrypoint', 'node', imageTag, CONTAINER_SCRIPT,
      ];
      log('docker run: ' + createArgs.join(' '));
      const created = runDocker(createArgs, { timeoutMs: 120000 });
      if (created.error || created.status !== 0) throw dockerFailure(['run'], created);
      record.resources.container.id = created.stdout.trim();
      record.resources.container.labels = labels;
      const inspected = runDocker(['inspect', containerName], { timeoutMs: 60000 });
      if (inspected.error || inspected.status !== 0) throw dockerFailure(['inspect'], inspected);
      writeEvidence('docker-inspect-initial.json', inspected.stdout);
      const container = JSON.parse(inspected.stdout)[0];
      const verdict = inspectIsolation(container, { runId, runDir, imageId });
      record.isolation.observed.dockerInspectInitial = {
        file: 'evidence/docker-inspect-initial.json',
        ok: verdict.problems.length === 0,
        problems: verdict.problems,
        hostPort: verdict.hostPort,
        containerIp: verdict.containerIp,
      };
      if (verdict.problems.length > 0) {
        const containerMainLog = path.join(runDirs.logs, 'container-main.log');
        const tail = fs.existsSync(containerMainLog) ? redactSecrets(truncate(fs.readFileSync(containerMainLog, 'utf8'), 1200)) : '(no container-main.log)';
        throw new LaneError('isolation', `container isolation check failed: ${verdict.problems.join('; ')} | container log: ${tail}`);
      }
      hostPort = verdict.hostPort;
      containerIp = verdict.containerIp;
      record.resources.container.published = { hostIp: '127.0.0.1', hostPort, containerPort: WEB_CONTAINER_PORT, protocol: 'tcp' };
      record.resources.container.containerIp = containerIp;
      log(`container ${containerName} inspected OK: user=1000:1000, capDrop=ALL, no-new-privileges, rootfs=ro, network=bridge, mount=${runDir} -> /verify, published=127.0.0.1:${hostPort}->${WEB_CONTAINER_PORT}/tcp, ip=${containerIp}`);
    });

    await step('npm-install', async () => {
      const installArgs = ['exec', '--user', '1000:1000', '--workdir', VERIFY_DIR, containerName, 'npm', 'install',
        '--prefix', '/verify/install', '--cache', '/verify/npm-cache', '--registry', NPM_REGISTRY,
        '--no-audit', '--no-fund', '--loglevel=error', DSH_PACKAGE, PNPM_PACKAGE];
      log('installing fresh DSH and pnpm: npm install --prefix /verify/install --cache /verify/npm-cache ... ' + DSH_PACKAGE + ' ' + PNPM_PACKAGE);
      const result = runDocker(installArgs, { timeoutMs: 1200000 });
      fs.writeFileSync(path.join(runDirs.logs, 'npm-install.log'), [
        `# npm install ${DSH_PACKAGE}`,
        `# exit: ${result.status} ${result.error ? '(error: ' + result.error.message + ')' : ''}`,
        result.stdout,
        result.stderr,
      ].join('\n'));
      if (result.error || result.status !== 0) throw dockerFailure(['exec', 'npm'], result, 'npm-install-failed');
      const packageJsonPath = path.join(runDirs.install, 'node_modules', '@deepseek-ai', 'dsh', 'package.json');
      if (!fs.existsSync(packageJsonPath)) throw new LaneError('npm-install-failed', `installed package.json not found at ${packageJsonPath}`);
      const installedVersion = readJsonFile(packageJsonPath).version;
      if (installedVersion !== DSH_VERSION) throw new LaneError('version-mismatch', `expected DSH ${DSH_VERSION}, installed ${installedVersion}`);
      record.versions.dsh = { package: DSH_PACKAGE, installed: installedVersion, entryInRunDir: 'install/node_modules/@deepseek-ai/dsh/lib/bin.js' };
      const pnpmManifest = readJsonFile(path.join(runDirs.install, 'node_modules', 'pnpm', 'package.json'));
      record.versions.pnpm = { package: PNPM_PACKAGE, installed: pnpmManifest.version, entryInRunDir: 'install/node_modules/pnpm/bin/pnpm.cjs' };
    });

    await step('plugin-install', async () => {
      const pathEnv = ['/verify/install/node_modules/.bin', '/usr/local/sbin', '/usr/local/bin', '/usr/sbin', '/usr/bin', '/sbin', '/bin'].join(':');
      const installArgs = ['exec', '--user', '1000:1000', '--workdir', VERIFY_DIR,
        '--env', `PATH=${pathEnv}`, '--env', `npm_config_registry=${NPM_REGISTRY}`,
        '--env', 'npm_config_store_dir=/verify/pnpm-store', '--env', 'PNPM_HOME=/verify/pnpm-home',
        containerName, 'node', DSH_BIN, 'plugin', '--profile', 'web', 'add', '/verify/plugin'];
      log('installing local plugin package into fresh profile: dsh plugin --profile web add /verify/plugin');
      const result = runDocker(installArgs, { timeoutMs: 900000 });
      fs.writeFileSync(path.join(runDirs.logs, 'plugin-install.log'), [
        '# dsh plugin --profile web add /verify/plugin',
        `# exit: ${result.status} ${result.error ? '(error: ' + result.error.message + ')' : ''}`,
        result.stdout,
        result.stderr,
      ].join('\n'));
      if (result.error || result.status !== 0) {
        throw new LaneError('plugin-install-failed', `dsh plugin add failed (exit ${result.status}): ${truncate((result.stderr || '') + (result.stdout || '') || result.error?.message)}`);
      }
      const profileDir = path.join(runDirs.dshHome, 'profiles', 'web');
      const manifest = readJsonFile(path.join(profileDir, 'package.json'));
      const dependency = manifest.dependencies?.[PLUGIN_NAME];
      const bundles = manifest.dsh?.profile?.bundles ?? [];
      const installedManifest = path.join(profileDir, 'node_modules', PLUGIN_NAME, 'package.json');
      if (!dependency || !fs.existsSync(installedManifest)) {
        throw new LaneError('plugin-install-failed', `fresh profile does not depend on an installed ${PLUGIN_NAME} (dependency=${JSON.stringify(dependency)})`);
      }
      const installed = readJsonFile(installedManifest);
      if (installed.name !== PLUGIN_NAME) throw new LaneError('plugin-install-failed', `installed manifest names ${installed.name}, expected ${PLUGIN_NAME}`);
      if (!bundles.includes(PLUGIN_NAME)) throw new LaneError('plugin-not-activated', `dsh plugin add did not list ${PLUGIN_NAME} as an active bundle: ${JSON.stringify(bundles)}`);
      // DSH_HOME is created by this uid-1000 command (never pre-created by the host).
      // DSH attachment storage later chmods it 0700; verify that exact ownership now.
      const homeCheck = runDocker(['exec', '--user', '1000:1000', containerName, 'node', '-e',
        "const fs=require('node:fs');const p=process.env.DSH_HOME;const before=fs.statSync(p);fs.chmodSync(p,0o700);const after=fs.statSync(p);console.log(JSON.stringify({path:'dsh-home',uid:before.uid,gid:before.gid,modeAfter:(after.mode&0o777).toString(8)}));"], { timeoutMs: 30000 });
      let homePrivacy = null;
      try { homePrivacy = JSON.parse((homeCheck.stdout || '').trim()); } catch {}
      if (homeCheck.error || homeCheck.status !== 0 || !homePrivacy || homePrivacy.uid !== 1000 || homePrivacy.gid !== 1000 || homePrivacy.modeAfter !== '700') {
        throw new LaneError('dsh-home-permissions', `DSH_HOME must be created and chmod-able by container uid 1000: ${truncate((homeCheck.stderr || '') + (homeCheck.stdout || '') || homeCheck.error?.message)}`);
      }
      writeEvidence('dsh-home-privacy.json', JSON.stringify(homePrivacy, null, 2) + '\n');
      record.versions.plugin = { name: PLUGIN_NAME, version: installed.version, requested: dependency, bundleActivated: true, bundles, profileManifest: 'dsh-home/profiles/web/package.json' };
      log(`local plugin installed and activated in the fresh profile: ${PLUGIN_NAME}@${installed.version} (${dependency}); dsh-home owned by uid=${homePrivacy.uid} mode=${homePrivacy.modeAfter}`);
    });

    await step('version-check', async () => {
      const nodeVersion = runDocker(['exec', '--user', '1000:1000', containerName, 'node', '--version'], { timeoutMs: 30000 });
      if (nodeVersion.error || nodeVersion.status !== 0) throw dockerFailure(['exec', 'node'], nodeVersion, 'version-check-failed');
      const npmVersion = runDocker(['exec', '--user', '1000:1000', containerName, 'npm', '--version'], { timeoutMs: 30000 });
      if (npmVersion.error || npmVersion.status !== 0) throw dockerFailure(['exec', 'npm'], npmVersion, 'version-check-failed');
      const dshVersion = runDocker(['exec', '--user', '1000:1000', containerName, 'node', DSH_BIN, '--version'], { timeoutMs: 60000 });
      if (dshVersion.error || dshVersion.status !== 0) throw dockerFailure(['exec', 'node'], dshVersion, 'version-check-failed');
      const found = { node: nodeVersion.stdout.trim(), npm: npmVersion.stdout.trim(), dsh: dshVersion.stdout.trim() };
      if (found.node !== `v${NODE_VERSION}`) throw new LaneError('version-mismatch', `container Node is ${found.node}, expected v${NODE_VERSION}`);
      if (found.dsh !== DSH_VERSION) throw new LaneError('version-mismatch', `container DSH CLI reports ${found.dsh}, expected ${DSH_VERSION}`);
      record.versions.container = { ...found };
      record.versions.modelStub = { provider: STUB_PROVIDER_ID, model: STUB_MODEL_ID, reply: STUB_REPLY, endpoint: 'http://127.0.0.1:4010/v1 (inside container)' };
      writeEvidence('versions.json', JSON.stringify({ runId, dsh: DSH_PACKAGE, expected: { node: NODE_VERSION, dsh: DSH_VERSION }, observed: found, baseImage: record.images.base, runImage: record.images.run }, null, 2) + '\n');
      log(`versions: node=${found.node} npm=${found.npm} dsh=${found.dsh}`);
    });

    await step('config-dump', async () => {
      const dump = runDocker(['exec', '--user', '1000:1000', '--workdir', VERIFY_DIR, containerName, 'node', DSH_BIN,
        '--profile', 'web', '--patch', PATCH_FILE, '--dump-config'], { timeoutMs: 180000 });
      if (dump.error || dump.status !== 0) throw dockerFailure(['exec', 'node'], dump, 'config-dump-failed');
      writeEvidence('dsh-config-dump.txt', dump.stdout);
      if (dump.stderr.trim()) fs.writeFileSync(path.join(runDirs.logs, 'config-dump.stderr.log'), dump.stderr);
      const text = dump.stdout;
      const blocks = [
        ['stub model accepts text and image input', /mira-stub:\n(?:.*\n){0,16}?\s+- id: mira-stub-model\n\s+name: MIRA Stub Model\n\s+input:\n\s+- text\n\s+- image\n/],
        ['default model uses stub provider', /- id: agent-default-model\n(?:.*\n){0,8}?\s+provider: mira-stub\n\s+model: mira-stub-model\n/],
        ['stub provider configured', /- id: llm-pi-ai\n(?:.*\n){0,16}?\s+mira-stub:\n\s+displayName: MIRA Local Deterministic Stub\n\s+apiKeyEnv: MIRA_STUB_API_KEY\n\s+api: openai-completions\n\s+baseURL: http:\/\/127\.0\.0\.1:4010\/v1\n(?:\s+compat:\n\s+supportsReasoningEffort: true\n)?\s+models:\n\s+- id: mira-stub-model\n/],
        ['telemetry disabled', /- id: session-telemetry-otel\n(?:.*\n){0,8}?\s+mode: DISABLED\n/],
      ];
      const checks = {};
      const problems = [];
      for (const [name, pattern] of blocks) {
        checks[name] = pattern.test(text);
        if (!checks[name]) problems.push(name);
      }
      if (problems.length > 0) throw new LaneError('config-dump', `composed config dump is missing: ${problems.join(', ')} (see evidence/dsh-config-dump.txt)`);
      record.evidence.configDump = { file: 'evidence/dsh-config-dump.txt', patchedBy: 'config/verify.patch.yml', checks };
      log('composed config dump confirmed: agent-default-model -> mira-stub/mira-stub-model, llm-pi-ai stub provider (text+image input), telemetry DISABLED');
    });

    await step('model-stub-probe', async () => {
      const probe = runDocker(['exec', '--user', '1000:1000', '--workdir', VERIFY_DIR, containerName, 'node', '/verify/harness/container/probe-stub.mjs'], { timeoutMs: 60000 });
      writeEvidence('model-stub-probe.json', probe.stdout);
      let parsed = null;
      try { parsed = JSON.parse(probe.stdout); } catch {}
      if (probe.error || probe.status !== 0 || !parsed?.ok) {
        throw new LaneError('model-stub-failed', `deterministic model stub probe failed (exit ${probe.status}): ${truncate(probe.stderr || probe.stdout)}`);
      }
      record.evidence.modelStub = {
        probe: 'evidence/model-stub-probe.json',
        requestLog: 'logs/model-stub.log',
        ok: true,
        provider: STUB_PROVIDER_ID,
        model: STUB_MODEL_ID,
        deterministicReply: STUB_REPLY,
        checks: parsed.checks,
      };
      log(`model stub probe OK: ${Object.keys(parsed.checks).length} checks, reply ${STUB_REPLY}`);
    });

    await step('launch-runtime', async () => {
      fs.writeFileSync(path.join(runDir, 'runtime.json'), JSON.stringify({ runId, hostPort, containerIp, writtenAt: nowIso() }, null, 2) + '\n');
      record.runtime = { file: 'runtime.json', hostPort, containerIp };
      log(`runtime.json written; container supervisor will start DSH Web on ${containerIp}:${WEB_CONTAINER_PORT}, advertised as http://127.0.0.1:${hostPort}/`);
    });

    let launchUrl = null;
    let launchOrigin = null;
    let sessionCookieHeader = null;
    await step('web-startup', async () => {
      const webLogPath = path.join(runDir, WEB_LOG_PATH);
      const launchPattern = /https?:\/\/[^\s"'<>]+token=[A-Za-z0-9_~.%-]+/;
      const started = Date.now();
      // Cold profile boot under concurrent verify lanes can approach five minutes; keep
      // waiting for the real launch URL instead of failing a healthy generation early.
      const deadline = started + 480000;
      let lastAliveCheck = 0;
      while (Date.now() < deadline) {
        if (fs.existsSync(webLogPath)) {
          const content = fs.readFileSync(webLogPath, 'utf8');
          const match = content.match(launchPattern);
          if (match) { launchUrl = match[0]; break; }
        }
        const now = Date.now();
        if (now - lastAliveCheck > 5000) {
          lastAliveCheck = now;
          const state = runDocker(['inspect', '--format', '{{.State.Running}} {{.State.ExitCode}}', containerName], { timeoutMs: 15000 });
          const stateText = state.stdout.trim();
          if (state.status !== 0 || stateText.startsWith('false')) {
            const mainLog = fs.existsSync(path.join(runDirs.logs, 'container-main.log')) ? fs.readFileSync(path.join(runDirs.logs, 'container-main.log'), 'utf8') : '';
            const webLog = fs.existsSync(webLogPath) ? fs.readFileSync(webLogPath, 'utf8') : '';
            throw new LaneError('web-startup', `container stopped before DSH Web printed a launch URL (state: ${stateText || truncate(state.stderr, 300)}); container log: ${redactSecrets(truncate(mainLog, 900))}; web log: ${redactSecrets(truncate(webLog, 900))}`);
          }
        }
        await sleep(2000);
      }
      if (!launchUrl) {
        throw new LaneError('web-startup', 'DSH Web did not print a launch URL within 480 s (see logs/container-main.log and logs/dsh-web.log)');
      }
      const rawWebLog = fs.readFileSync(webLogPath, 'utf8');
      writeEvidence('web-startup.txt', redactSecrets(rawWebLog));
      const parsed = new URL(launchUrl);
      if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1' || parsed.port !== String(hostPort) || parsed.pathname !== '/' || !parsed.searchParams.get('token')) {
        throw new LaneError('web-startup', `launch URL does not match expected loopback origin http://127.0.0.1:${hostPort}/: ${redactSecrets(launchUrl)}`);
      }
      const webStartedAt = Date.now() - started;
      record.evidence.web = {
        status: 'listening',
        launchUrlRedacted: `${parsed.origin}/?token=<redacted>`,
        startupWaitMs: webStartedAt,
        startupEvidence: 'evidence/web-startup.txt',
        rawLog: WEB_LOG_PATH,
        note: 'Raw log carries the ephemeral launch token; evidence/web-startup.txt and run.json redact it. The token is never written to committed files.',
      };
      log(`DSH Web printed its launch URL after ${Math.round(webStartedAt / 1000)} s`);
    });

    await step('web-auth-handshake', async () => {
      const httpRequest = async (url, { headers = {}, timeoutMs = 30000 } = {}) => {
        const response = await fetch(url, { headers, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
        const text = await response.text();
        const responseHeaders = {};
        for (const [key, value] of response.headers) if (key.toLowerCase() !== 'set-cookie') responseHeaders[key] = value;
        return { status: response.status, headers: responseHeaders, location: response.headers.get('location'), setCookies: response.headers.getSetCookie(), text };
      };
      const fetchWithRetry = async (url, options = {}, attempts = 20, delayMs = 1000) => {
        let lastError;
        for (let attempt = 1; attempt <= attempts; attempt += 1) {
          try { return await httpRequest(url, options); } catch (error) {
            lastError = error;
            if (attempt === attempts) break;
            await sleep(delayMs);
          }
        }
        throw lastError;
      };
      const launch = await fetchWithRetry(launchUrl, {}, 20, 1000);
      if (![302, 303, 307].includes(launch.status) || !launch.location) {
        throw new LaneError('web-auth', `launch token exchange expected a redirect with Location, got status ${launch.status} location=${JSON.stringify(launch.location)}`);
      }
      const cookies = (launch.setCookies ?? []).map((raw) => {
        const [pair, ...attributeParts] = raw.split(';').map((part) => part.trim()).filter(Boolean);
        const index = pair.indexOf('=');
        const attributes = {};
        for (const part of attributeParts) {
          const eq = part.indexOf('=');
          const key = (eq >= 0 ? part.slice(0, eq) : part).toLowerCase();
          attributes[key] = eq >= 0 ? part.slice(eq + 1) : true;
        }
        return { name: pair.slice(0, index), value: pair.slice(index + 1), attributes };
      });
      const session = cookies.find((cookie) => cookie.name.startsWith('dsh-auth-') && cookie.value.length > 0 && cookie.attributes.httponly === true);
      if (!session) throw new LaneError('web-auth', 'launch token exchange did not issue an HttpOnly dsh-auth-* session cookie');
      const cookieFlags = { httpOnly: session.attributes.httponly === true, sameSite: session.attributes.samesite ?? null, path: session.attributes.path ?? null, maxAge: session.attributes['max-age'] ?? null };
      if (String(cookieFlags.sameSite).toLowerCase() !== 'strict' || cookieFlags.path !== '/' || !cookieFlags.httpOnly) {
        throw new LaneError('web-auth', `session cookie flags are weaker than expected: ${JSON.stringify(cookieFlags)}`);
      }
      const launchEvidence = {
        launchUrlRedacted: `${new URL(launchUrl).origin}/?token=<redacted>`,
        status: launch.status,
        location: launch.location,
        sessionCookie: { name: session.name, value: '<redacted>', flags: cookieFlags },
        note: 'The session cookie value and launch token are intentionally not persisted outside the ephemeral runtime log.',
      };
      writeEvidence('web-launch.json', JSON.stringify(launchEvidence, null, 2) + '\n');

      const origin = new URL('/', launchUrl).origin;
      launchOrigin = origin;
      sessionCookieHeader = `${session.name}=${session.value}`;
      const unauthenticated = await httpRequest(origin + '/');
      if (unauthenticated.status !== 401) throw new LaneError('web-auth', `unauthenticated GET / must be rejected with 401, got ${unauthenticated.status}`);
      if (/<div id="root"/.test(unauthenticated.text)) throw new LaneError('web-auth', 'unauthenticated GET / unexpectedly returned the application shell');

      const nextUrl = new URL(launch.location, launchUrl);
      if (nextUrl.origin !== origin) throw new LaneError('web-auth', `launch redirect leaves the verified origin: ${nextUrl.href}`);
      const index = await fetchWithRetry(nextUrl.href, { headers: { cookie: `${session.name}=${session.value}` } }, 20, 1000);
      if (index.status !== 200) throw new LaneError('web-auth', `authenticated GET ${nextUrl.pathname} expected 200, got ${index.status}`);
      if (!/text\/html/.test(index.headers['content-type'] ?? '')) throw new LaneError('web-auth', `authenticated GET ${nextUrl.pathname} is not HTML: ${index.headers['content-type']}`);
      const markers = {
        rootElement: index.text.includes('<div id="root"'),
        moduleScript: index.text.includes('type="module"'),
        documentTitle: /<title>DeepSeek Harness<\/title>/.test(index.text),
      };
      const missing = Object.entries(markers).filter(([, present]) => !present).map(([name]) => name);
      if (missing.length > 0) throw new LaneError('web-auth', `authenticated index HTML is missing app shell markers: ${missing.join(', ')} (bytes=${Buffer.byteLength(index.text)})`);
      writeEvidence('web-index.html', index.text);
      writeEvidence('web-index.headers.json', JSON.stringify(index.headers, null, 2) + '\n');
      const sessionEvidence = {
        origin,
        unauthenticated: { request: 'GET /', status: unauthenticated.status, contentType: unauthenticated.headers['content-type'] ?? null, bytes: Buffer.byteLength(unauthenticated.text) },
        authenticated: {
          request: `GET ${nextUrl.pathname}`,
          status: index.status,
          contentType: index.headers['content-type'],
          bytes: Buffer.byteLength(index.text),
          markers,
        },
        launch: launchEvidence,
        evidence: { indexHtml: 'evidence/web-index.html', indexHeaders: 'evidence/web-index.headers.json', launch: 'evidence/web-launch.json' },
      };
      writeEvidence('web-session.json', JSON.stringify(sessionEvidence, null, 2) + '\n');
      record.evidence.web = {
        ...(record.evidence.web ?? {}),
        status: 'ok',
        origin,
        launchStatus: launch.status,
        redirectLocation: launch.location,
        sessionCookie: { name: session.name, flags: cookieFlags },
        unauthenticatedStatus: unauthenticated.status,
        authenticatedStatus: index.status,
        authenticatedContentType: index.headers['content-type'],
        indexBytes: Buffer.byteLength(index.text),
        markers,
        sessionEvidence: 'evidence/web-session.json',
        indexHtml: 'evidence/web-index.html',
        indexHeaders: 'evidence/web-index.headers.json',
        launchEvidence: 'evidence/web-launch.json',
        unauthenticatedBlocked: true,
      };
      log(`Web reachable at ${origin}/: launch ${launch.status} + HttpOnly cookie, unauthenticated ${unauthenticated.status}, authenticated ${index.status} HTML ${Buffer.byteLength(index.text)} bytes, app-shell markers present`);
    });

    await step('http-route-roundtrip', async () => {
      if (!launchOrigin || !sessionCookieHeader) throw new LaneError('http-route', 'Web origin or session cookie was not captured by the auth handshake');
      const route = '/api/mira-projects/state';
      const started = Date.now();
      const response = await fetch(launchOrigin + route, {
        headers: { accept: 'application/json', cookie: sessionCookieHeader },
        redirect: 'manual',
        signal: AbortSignal.timeout(30000),
      });
      const text = await response.text();
      let body = null;
      try { body = JSON.parse(text); } catch {}
      const checks = {
        statusOk: response.status === 200,
        jsonContentType: /application\/json/i.test(response.headers.get('content-type') ?? ''),
        numericRev: typeof body?.rev === 'number',
        projectsArray: Array.isArray(body?.projects),
        dockObject: body?.dock !== null && typeof body?.dock === 'object',
      };
      const evidence = {
        checkedAt: nowIso(),
        request: { method: 'GET', path: route, origin: launchOrigin, authentication: 'same-origin session cookie issued to the browser handshake' },
        response: {
          status: response.status,
          contentType: response.headers.get('content-type') ?? null,
          bytes: Buffer.byteLength(text),
          durationMs: Date.now() - started,
        },
        bodyShape: {
          keys: body && typeof body === 'object' ? Object.keys(body).slice(0, 50) : [],
          rev: typeof body?.rev === 'number' ? body.rev : null,
          projectsCount: Array.isArray(body?.projects) ? body.projects.length : null,
          dockPresent: body?.dock !== undefined,
        },
        checks,
      };
      writeEvidence('http-route-roundtrip.json', JSON.stringify(evidence, null, 2) + '\n');
      record.evidence.httpRoute = { status: 'ok', route, evidence: 'evidence/http-route-roundtrip.json', ...evidence.response, ...evidence.bodyShape };
      const failed = Object.entries(checks).filter(([, ok]) => !ok).map(([name]) => name);
      if (failed.length > 0) throw new LaneError('http-route', `plugin HTTP route check failed: ${failed.join(', ')} (status ${response.status}, bytes ${Buffer.byteLength(text)})`);
      log(`Plugin HTTP route GET ${route} returned ${response.status} JSON (${evidence.response.bytes} bytes, rev ${evidence.bodyShape.rev}, ${evidence.bodyShape.projectsCount} projects)`);
    });

    await step('browser-render', async () => {
      const started = Date.now();
      const screenshotRel = 'evidence/web-rendered.png';
      const screenshotPath = path.join(runDirs.evidence, 'web-rendered.png');
      if (!record.browser.executable) throw new LaneError('browser-render', 'no Chromium/Chrome/Edge executable found (set MIRA_VERIFY_BROWSER)');
      let browser = null;
      let page = null;
      let failure = null;
      let render = null;
      let clickProbe = null;
      let noticeAck = null;
      let clicked = null;
      let browserVersion = null;
      const actions = [];
      try {
        browser = await launchBrowser({ executablePath: record.browser.executable, userDataDir: path.join(runDir, 'browser') });
        browserVersion = await browser.version();
        page = await browser.newPage();
        await page.goto(launchUrl, { timeoutMs: 60000 });
        try {
          // Wait for the real app to mount the plugin's sidebar entry and workspace navigation.
          await page.waitFor("(() => { const root = document.getElementById('root'); if (!root || root.children.length === 0) return false; const entry = document.querySelector('[data-mira-entry]'); const nav = document.querySelector('.mp-workspaces, .mp-workspace-rail'); const dialog = Array.from(document.querySelectorAll('button')).some((b) => String(b.innerText || '').trim() === '继续'); return Boolean((entry && nav) || dialog); })()", { timeoutMs: 60000, description: 'DSH shell with Mira navigation entry, workspace nav or first-run dialog' });
          await sleep(800);
          // A fresh profile shows DSH's preview notice asynchronously after mount; wait for one of the real visible controls instead of sampling once.
          await page.waitFor("(() => { const visible = (b) => b && b.getBoundingClientRect().width > 0 && b.getBoundingClientRect().height > 0; const buttons = Array.from(document.querySelectorAll('button')); return Boolean(buttons.some((b) => visible(b) && String(b.innerText || '').replace(/\\s+/g, ' ').trim() === '继续') || buttons.some((b) => visible(b) && String(b.innerText || '').replace(/\\s+/g, ' ').trim() === '跳过') || document.querySelector('.mp4-studio-veil')); })()", { timeoutMs: 30000, description: 'visible first-run preview/assistant notice to appear' });
          const dialogPresent = await page.evaluate("Array.from(document.querySelectorAll('button')).some((b) => { const r = b.getBoundingClientRect(); return r.width > 0 && r.height > 0 && String(b.innerText || '').trim() === '继续'; })");
          if (dialogPresent) { noticeAck = await dismissPreviewNotice(page, { actions }); }
          await page.waitFor("Boolean(document.querySelector('[data-mira-entry]') && document.querySelector('.mp-workspaces, .mp-workspace-rail'))", { timeoutMs: 30000, description: 'Mira sidebar entry and workspace navigation' });
          // The plugin's own first-run assistant setup is a real modal over the shell that opens asynchronously
          // after the first visit. Under a cold preview it can arrive late, so poll long enough for it to
          // appear and skip it like a new user can; if the plugin does not offer it at all, carry on without it.
          const setupDeadline = Date.now() + 120000;
          let skippedSetup = false;
          while (Date.now() < setupDeadline) {
            if (await page.evaluate("Array.from(document.querySelectorAll('button')).some((b) => String(b.innerText || '').replace(/\\s+/g, ' ').trim() === '跳过' && b.getBoundingClientRect().width > 0)")) {
              await page.clickText('跳过'); actions.push('skip-assistant-setup'); skippedSetup = true; break;
            }
            await sleep(300);
          }
          if (skippedSetup) await page.waitFor("!document.querySelector('.mp4-studio-veil')", { timeoutMs: 15000, intervalMs: 200, description: 'assistant setup modal to close' });
          await sleep(500);
          // The first visit opens Mira's native Session; let that navigation settle before selecting the plugin panel.
          await page.waitFor("(document.title.includes('个人助理') || location.hash === '#mira-home')", { timeoutMs: 30000, description: 'initial Mira navigation to settle' });
          await sleep(1200);
          clicked = await page.clickText('项目'); actions.push('select-projects-panel');
          await sleep(1500);
          clickProbe = await page.evaluate(`(() => { const gp = document.querySelector('[data-global-panel]'); const current = Array.from(document.querySelectorAll('[aria-current="page"]')); const count = (selector) => document.querySelectorAll(selector).length; return { title: document.title, hash: location.hash, globalPanel: gp ? { truthy: gp.getAttribute('data-global-panel'), childCount: gp.children.length, firstChildClass: String(gp.firstElementChild?.className || '').slice(0, 120) } : null, ariaCurrentPage: current.map((el) => ({ tag: el.tagName, text: String(el.innerText || el.getAttribute('aria-label') || '').trim().slice(0, 60), className: String(el.className || '').slice(0, 100) })), mp4Index: count('.mp4-index'), mp4Frame: count('.mp4-frame'), mpPage: count('.mp-page'), styleApplied: Boolean(document.querySelector('style[data-mira-projects]')), rootHtmlLength: document.getElementById('root')?.innerHTML.length ?? 0 }; })()`);
          await page.waitFor("(() => { const frame = document.querySelector('.mp4-index, .mp4-frame, .mp-page'); return Boolean(frame && location.hash === '#mira-projects'); })()", { timeoutMs: 30000, description: 'Mira projects panel rendered after selecting it in the sidebar' });
          await sleep(1500);
        } catch (error) {
          failure = 'wait: ' + String(error?.message ?? error);
        }
        render = await page.evaluate(`(() => { const root = document.getElementById('root'); const frame = document.querySelector('.mp4-index, .mp4-frame, .mp-page'); const entry = document.querySelector('[data-mira-entry]'); const nav = document.querySelector('.mp-workspaces, .mp-workspace-rail'); const style = document.querySelector('style[data-mira-projects]'); const box = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return { width: Math.round(r.width), height: Math.round(r.height), visible: r.width > 0 && r.height > 0 }; }; const text = String(document.body?.innerText ?? ''); return { title: document.title, href: location.origin + location.pathname + location.hash, hash: location.hash, pathname: location.pathname, rootChildren: root ? root.children.length : 0, frame: frame ? { className: String(frame.className), ariaLabel: frame.getAttribute('aria-label') } : null, frameBox: box(frame), entryBox: box(entry), navBox: box(nav), hasMiraEntry: Boolean(entry), hasWorkspaceNav: Boolean(nav), hasMiraStyle: Boolean(style), visibleTextSample: text.slice(0, 4000), bodyTextLength: text.length, navigationLabels: Array.from(document.querySelectorAll('nav button, nav a, [role="navigation"] button, [role="navigation"] a, aside button')).map((el) => String(el.innerText || el.getAttribute('aria-label') || '').trim()).filter(Boolean).slice(0, 40) }; })()`);
        await page.screenshot(screenshotPath);
      } catch (error) {
        if (!failure) failure = 'driver: ' + String(error?.message ?? error);
        try { if (page) await page.screenshot(screenshotPath); } catch {}
      }
      // Always terminate the host browser child, including when evidence writing or assertions throw.
      const closeBrowser = async () => {
        if (page) { try { await page.close(); } catch {} }
        if (browser) { const active = browser; browser = null; try { await active.close(); } catch {} }
      };
      try {
      const runtimeErrors = page ? page.errors.map((entry) => ({ ...entry, text: redactSecrets(String(entry.text ?? '')).slice(0, 600) })) : [];
      const consoleErrors = page ? page.consoleMessages.filter((entry) => entry.type === 'error' || entry.type === 'assert').map((entry) => ({ ...entry, text: redactSecrets(String(entry.text ?? '')).slice(0, 600) })) : [];
      const consoleTail = page ? page.consoleMessages.slice(-25).map((entry) => ({ type: entry.type, text: redactSecrets(String(entry.text ?? '')).slice(0, 400) })) : [];
      const checks = {
        reachedRenderState: Boolean(render && render.frame),
        navigationEntryPresent: Boolean(render && (render.hasMiraEntry || render.hasWorkspaceNav)),
        pluginStyleApplied: Boolean(render && render.hasMiraStyle),
        titleIsDsh: Boolean(render && /^(?:.* — )?DeepSeek Harness$/.test(render.title)),
        noRuntimeErrors: runtimeErrors.length === 0,
        noConsoleErrors: consoleErrors.length === 0,
      };
      const failed = Object.entries(checks).filter(([, ok]) => !ok).map(([name]) => name);
      const evidence = {
        checkedAt: nowIso(),
        status: failure || failed.length > 0 ? 'failed' : 'rendered',
        durationMs: Date.now() - started,
        launch: { pageOrigin: render ? new URL(render.href).origin : launchOrigin, redactedLocation: render ? render.href : null, note: 'Launch token and session cookie are never written to evidence.' },
        browser: { executable: record.browser.executable, version: browserVersion ? { product: browserVersion.product, revision: browserVersion.revision, protocol: browserVersion.protocolVersion } : null, privateProfile: 'browser/', headless: true },
        render,
        clickProbe: { clicked, probe: clickProbe },
        previewNoticeAck: noticeAck,
        network: page ? page.network.slice(-20).map((entry) => ({ ...entry, postData: redactSecrets(String(entry.postData ?? '')).slice(0, 200) })) : [],
        interactions: actions,
        errors: { runtime: runtimeErrors, console: consoleErrors },
        consoleMessages: { total: page ? page.consoleMessages.length : 0, errorOrAssertCount: consoleErrors.length, tail: consoleTail },
        checks,
        failure: failure ? redactSecrets(failure).slice(0, 1200) : null,
        screenshot: render || fs.existsSync(screenshotPath) ? screenshotRel : null,
      };
      writeEvidence('browser-render.json', JSON.stringify(evidence, null, 2) + '\n');
      writeEvidence('browser-profile.json', JSON.stringify({ checkedAt: nowIso(), browser: evidence.browser, userDataDir: 'browser', private: true, notes: 'Private headless Chromium profile under the retained run directory; the browser reaches only the published 127.0.0.1 loopback port.' }, null, 2) + '\n');
      record.evidence.browser = {
        status: evidence.status,
        title: render?.title ?? null,
        location: render ? { pathname: render.pathname, hash: render.hash } : null,
        frame: render?.frame ?? null,
        hasMiraEntry: Boolean(render?.hasMiraEntry),
        hasWorkspaceNav: Boolean(render?.hasWorkspaceNav),
        hasMiraStyle: Boolean(render?.hasMiraStyle),
        runtimeErrors: runtimeErrors.length,
        consoleErrors: consoleErrors.length,
        screenshot: evidence.screenshot,
        evidence: 'evidence/browser-render.json',
        profile: 'evidence/browser-profile.json',
        browserVersion: evidence.browser.version?.product ?? null,
      };
      if (failure || failed.length > 0) {
        log(`browser-render failed: ${failure ?? failed.join(', ')}; runtime errors ${runtimeErrors.length}, console errors ${consoleErrors.length}, screenshot ${evidence.screenshot ?? 'unavailable'}`, 'stderr');
        throw new LaneError('browser-render', `${failure ?? failed.join(', ')} (runtime errors ${runtimeErrors.length}, console errors ${consoleErrors.length}; see evidence/browser-render.json)`);
      }
      log(`Browser rendered DSH ("${render.title}") at ${render.pathname}${render.hash}: frame ${render.frame.className}, Mira entry ${render.hasMiraEntry}, workspace nav ${render.hasWorkspaceNav}, plugin style ${render.hasMiraStyle}, runtime/console errors 0, screenshot ${screenshotRel}`);
      } finally { await closeBrowser(); }
    });

    const ownerShared = { projectId: null, taskId: null, workerIds: {} };
    let previousOwnerView = null;
    let filesShared = null;
    let deviceShared = null;

    await step('owner-flow', async () => {
      if (!launchUrl || !launchOrigin || !sessionCookieHeader) throw new LaneError('owner-flow', 'Web origin, launch URL or session cookie is missing before owner flow');
      let browser = null;
      let page = null;
      try {
        browser = await launchBrowser({ executablePath: record.browser.executable, userDataDir: path.join(runDir, 'browser-owner'), headless: true });
        page = await browser.newPage();
        await page.goto(launchUrl, { timeoutMs: 60000 });
        const result = await runOwnerBeforeRestart(page, { evidenceDir: runDirs.evidence, origin: launchOrigin, cookie: sessionCookieHeader, shared: ownerShared, prefix: 'owner' });
        previousOwnerView = result.view;
        record.evidence.ownerFlow = { status: 'passed', projectId: result.projectId, taskId: result.taskId, workerIds: result.workerIds, checksPassed: result.checksPassed, evidence: 'evidence/' + result.evidence, screenshots: result.screenshots };
        log(`owner-flow: real UI created and edited project ${result.projectId} (worker ids ${JSON.stringify(result.workerIds)}), created/edited task ${result.taskId}, board/list consistent, page reload persisted; ${result.checksPassed} checks passed; evidence evidence/${result.evidence}`);
      } catch (error) {
        let saved = null;
        try { saved = readJsonFile(path.join(runDirs.evidence, 'owner-flow.json')); } catch {}
        record.evidence.ownerFlow = { status: 'failed', evidence: 'evidence/owner-flow.json', checksPassed: saved?.checksPassed ?? null, checksTotal: saved?.checksTotal ?? null, failure: truncate(saved?.failure ?? String(error?.message ?? error), 1500), screenshots: saved?.screenshots ?? {}, probes: saved?.probes ? Object.keys(saved.probes) : [] };
        throw new LaneError('owner-flow', `real UI project/task/board flow failed: ${truncate(String(error?.message ?? error), 900)} (evidence/owner-flow.json, evidence/owner-failure.png)`);
      } finally {
        try { if (page) await page.close(); } catch {}
        try { if (browser) await browser.close(); } catch {}
      }
    });

    await step('project-chat', async () => {
      if (!launchUrl || !launchOrigin || !sessionCookieHeader) throw new LaneError('project-chat', 'Web origin, launch URL or session cookie is missing before project chat');
      if (!ownerShared.projectId) throw new LaneError('project-chat', 'owner flow did not produce a project id');
      let browser = null;
      let page = null;
      try {
        browser = await launchBrowser({ executablePath: record.browser.executable, userDataDir: path.join(runDir, 'browser-chat'), headless: true });
        page = await browser.newPage();
        await page.goto(launchUrl, { timeoutMs: 60000 });
        const result = await runChatBeforeRestart(page, { evidenceDir: runDirs.evidence, origin: launchOrigin, cookie: sessionCookieHeader, shared: ownerShared, prefix: 'chat', stubLogPath: path.join(runDirs.logs, 'model-stub.log'), dshHome: runDirs.dshHome });
        record.evidence.projectChat = { status: 'passed', projectId: result.projectId, sessionId: result.sessionId, checksPassed: result.checksPassed, checksTotal: result.checksTotal, evidence: 'evidence/' + result.evidence, screenshots: result.screenshots, streaming: result.streaming, toolCard: result.toolCard, stubTraffic: result.stubTraffic, events: result.events, sessionStore: result.sessionStore ?? null };
        log(`project-chat: real UI sent a project conversation message; coordinator session ${result.sessionId} streamed assistant text, executed plugin tool ${STUB_TOOL_NAME} with result, persisted project messages, stayed consistent after page reload; ${result.checksPassed}/${result.checksTotal} checks passed; evidence evidence/${result.evidence}`);
      } catch (error) {
        let saved = null;
        try { saved = readJsonFile(path.join(runDirs.evidence, 'project-chat.json')); } catch {}
        record.evidence.projectChat = { status: 'failed', evidence: 'evidence/project-chat.json', checksPassed: saved?.checksPassed ?? null, checksTotal: saved?.checksTotal ?? null, failure: truncate(saved?.failure ?? String(error?.message ?? error), 2500), screenshots: saved?.screenshots ?? {}, failedChecks: saved?.checks?.filter((check) => !check.ok)?.map((check) => ({ name: check.name, actual: truncate(JSON.stringify(check.actual ?? null), 400) })) ?? [] };
        throw new LaneError('project-chat', `real UI project conversation flow failed: ${truncate(String(error?.message ?? error), 900)} (evidence/project-chat.json, evidence/chat-failure.png)`);
      } finally {
        try { if (page) await page.close(); } catch {}
        try { if (browser) await browser.close(); } catch {}
      }
    });

    await step('mira-assistant', async () => {
      if (!launchUrl || !launchOrigin || !sessionCookieHeader) throw new LaneError('mira-assistant', 'Web origin, launch URL or session cookie is missing before Mira flow');
      let browser = null;
      let page = null;
      try {
        browser = await launchBrowser({ executablePath: record.browser.executable, userDataDir: path.join(runDir, 'browser-mira'), headless: true });
        page = await browser.newPage();
        await page.goto(launchUrl, { timeoutMs: 60000 });
        const result = await runMiraBeforeRestart(page, { evidenceDir: runDirs.evidence, origin: launchOrigin, cookie: sessionCookieHeader, shared: ownerShared, prefix: 'mira', stubLogPath: path.join(runDirs.logs, 'model-stub.log'), dshHome: runDirs.dshHome });
        record.evidence.miraAssistant = { status: 'passed', ...result, evidence: 'evidence/' + result.evidence };
        log('mira-assistant: real UI used native DSH 0.3 hub conversation ' + result.sessionId + '; streaming, scripted ' + STUB_MEMORY_TOOL_NAME + ' call/result, memory visible + read by later turn, model strategy + assistant name settings saved and visible after reload; ' + result.checksPassed + '/' + result.checksTotal + ' checks passed; evidence evidence/' + result.evidence);
      } catch (error) {
        let saved = null;
        try { saved = readJsonFile(path.join(runDirs.evidence, 'mira-assistant.json')); } catch {}
        record.evidence.miraAssistant = { status: 'failed', evidence: 'evidence/mira-assistant.json', checksPassed: saved?.checksPassed ?? null, checksTotal: saved?.checksTotal ?? null, failure: truncate(saved?.failure?.message ?? String(error?.message ?? error), 2500), screenshots: saved?.screenshots ?? {}, failedChecks: saved?.checks?.filter((check) => !check.ok)?.map((check) => ({ name: check.name, actual: truncate(JSON.stringify(check.actual ?? null), 600) })) ?? [] };
        throw new LaneError('mira-assistant', 'real UI Mira personal assistant flow failed: ' + truncate(String(error?.message ?? error), 900) + ' (evidence/mira-assistant.json, evidence/mira-*.png)');
      } finally {
        try { if (page) await page.close(); } catch {}
        try { if (browser) await browser.close(); } catch {}
      }
    });

    await step('background-jobs', async () => {
      if (!launchUrl || !launchOrigin || !sessionCookieHeader) throw new LaneError('background-jobs', 'Web origin, launch URL or session cookie is missing before background flow');
      let browser = null;
      let page = null;
      try {
        browser = await launchBrowser({ executablePath: record.browser.executable, userDataDir: path.join(runDir, 'browser-background'), headless: true });
        page = await browser.newPage();
        await page.goto(launchUrl, { timeoutMs: 60000 });
        const result = await runBackgroundBeforeRestart(page, { evidenceDir: runDirs.evidence, origin: launchOrigin, cookie: sessionCookieHeader, shared: ownerShared, prefix: 'background', stubLogPath: path.join(runDirs.logs, 'model-stub.log'), dshHome: runDirs.dshHome, controlPath: path.join(runDir, 'control', 'stub-scenario.json'), launchUrl });
        record.evidence.backgroundJobs = { status: 'passed', ...result, evidence: 'evidence/' + result.evidence };
        log('background-jobs: all eight background workers ran through the DSH 0.3 side-call contract against the stub; ' + result.jobs + ' jobs (' + result.checksPassed + '/' + result.checksTotal + ' checks) incl failure, cancel and retrigger; outputs visible in 待你决定 / 记忆 / 项目任务 / 项目设置 / workers / today views');
      } catch (error) {
        let saved = null;
        try { saved = readJsonFile(path.join(runDirs.evidence, 'background-jobs.json')); } catch {}
        record.evidence.backgroundJobs = { status: 'failed', evidence: 'evidence/background-jobs.json', checksPassed: saved?.checksPassed ?? null, checksTotal: saved?.checksTotal ?? null, failure: truncate(saved?.failure?.message ?? String(error?.message ?? error), 2500), screenshots: saved?.screenshots ?? {}, failedChecks: saved?.checks?.filter((c) => !c.ok)?.map((c) => ({ name: c.name, actual: truncate(JSON.stringify(c.actual ?? null), 600) })) ?? [] };
        throw new LaneError('background-jobs', 'background workers verification failed: ' + truncate(String(error?.message ?? error), 900) + ' (evidence/background-jobs.json, evidence/background-*.png)');
      } finally {
        try { if (page) await page.close(); } catch {}
        try { if (browser) await browser.close(); } catch {}
      }
    });

    await step('automations', async () => {
      if (!launchUrl || !launchOrigin || !sessionCookieHeader) throw new LaneError('automations', 'Web origin, launch URL or session cookie is missing before automation flow');
      let browser = null;
      let page = null;
      try {
        browser = await launchBrowser({ executablePath: record.browser.executable, userDataDir: path.join(runDir, 'browser-automation'), headless: true });
        page = await browser.newPage();
        await page.goto(launchUrl, { timeoutMs: 60000 });
        const result = await runAutomationBeforeRestart(page, { evidenceDir: runDirs.evidence, origin: launchOrigin, cookie: sessionCookieHeader, shared: ownerShared, prefix: 'automation', stubLogPath: path.join(runDirs.logs, 'model-stub.log'), scriptPath: path.join(runDirs.config, 'stub-script.json'), dshHome: runDirs.dshHome, launchUrl });
        record.evidence.automations = { status: 'passed', ...result, evidence: 'evidence/' + result.evidence };
        log('automations: real UI created an every-minute project automation on the native DSH 0.3 schedule service; real due deliveries woke the coordinator through the project inbox and mirrored replies; pause was a native deletion with a silent would-be due window; UI re-enable registered generation 2 (' + result.checksPassed + '/' + result.checksTotal + ' checks); evidence evidence/' + result.evidence);
      } catch (error) {
        let saved = null;
        try { saved = readJsonFile(path.join(runDirs.evidence, 'automation.json')); } catch {}
        record.evidence.automations = { status: 'failed', evidence: 'evidence/automation.json', checksPassed: saved?.checksPassed ?? null, checksTotal: saved?.checksTotal ?? null, failure: truncate(saved?.failure?.message ?? String(error?.message ?? error), 2500), screenshots: saved?.screenshots ?? {}, failedChecks: saved?.checks?.filter((c) => !c.ok)?.map((c) => ({ name: c.name, actual: truncate(JSON.stringify(c.actual ?? null), 600) })) ?? [] };
        throw new LaneError('automations', 'project automations verification failed: ' + truncate(String(error?.message ?? error), 900) + ' (evidence/automation.json, evidence/automation-*.png)');
      } finally {
        try { if (page) await page.close(); } catch {}
        try { if (browser) await browser.close(); } catch {}
      }
    });

    async function restartWeb(generation, evidenceName = 'web-restart.json', envOverrides = null) {
      if (!launchUrl || !launchOrigin) throw new LaneError('web-restart', 'Web origin or launch URL is missing before restart');
      const webLogPath = path.join(runDir, WEB_LOG_PATH);
      const controlDir = path.join(runDir, 'control');
      fs.mkdirSync(controlDir, { recursive: true });
      const started = Date.now();
      const statusPath = path.join(controlDir, 'restart-status.json');
      const initialStatus = readJsonFile(statusPath);
      if (initialStatus.runId !== runId || initialStatus.state !== 'started' || !Number.isInteger(initialStatus.newPid)) {
        throw new LaneError('web-restart', `unexpected initial supervisor status: ${JSON.stringify(initialStatus)}`);
      }
      const oldPid = initialStatus.newPid;
      if (generation === undefined || generation === null) generation = initialStatus.generation + 1;
      if (!Number.isInteger(generation) || generation <= initialStatus.generation) throw new LaneError('web-restart', `restart generation ${generation} must be newer than running generation ${initialStatus.generation}`);
      const logBefore = fs.statSync(webLogPath).size;
      const requestPath = path.join(controlDir, 'restart-request.json');
      const tmpRequest = requestPath + '.tmp';
      const env = envOverrides && typeof envOverrides === 'object' ? envOverrides : {};
      fs.writeFileSync(tmpRequest, JSON.stringify({ generation, runId, requestedAt: nowIso(), env }, null, 2) + '\n');
      // PID 1 polls this file from the bind mount; on Windows a rename over a target that is briefly open throws EPERM/EACCES/EBUSY. Retry the atomic replace.
      for (let attempt = 0; ; attempt += 1) {
        try { fs.renameSync(tmpRequest, requestPath); break; } catch (error) {
          if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 40) throw error;
          await sleep(50);
        }
      }
      log(`web-restart: requested supervisor generation ${generation} (stop only DSH Web pid ${oldPid}; container, model stub and /verify data stay)`);
      let status = null;
      // ponytail: generous fixed ceiling for cold starts under parallel E2E load; event-driven start status would replace it if starts ever report progress.
      const deadline = Date.now() + 300000;
      while (Date.now() < deadline) {
        try { status = readJsonFile(statusPath); } catch { status = null; }
        if (status && status.generation === generation && (status.state === 'started' || status.state === 'failed')) break;
        const alive = runDocker(['inspect', '--format', '{{.State.Running}}', containerName], { timeoutMs: 15000 });
        if (alive.status !== 0 || !alive.stdout.trim().startsWith('true')) throw new LaneError('web-restart', `container stopped during DSH Web restart (inspect: ${truncate(alive.stderr || alive.stdout, 300)})`);
        await sleep(500);
      }
      if (!status || status.generation !== generation || status.state !== 'started' || !Number.isInteger(status.newPid)) {
        throw new LaneError('web-restart', `supervisor did not report a started generation ${generation}: ${redactSecrets(truncate(JSON.stringify(status), 800))}`);
      }
      if (status.oldPid !== oldPid) throw new LaneError('web-restart', `restart stopped unexpected pid ${status.oldPid} (expected ${oldPid})`);
      if (status.newPid === oldPid) throw new LaneError('web-restart', `restarted DSH Web kept the same pid ${oldPid}`);
      const launchPattern = /https?:\/\/[^\s"'<>]+token=[A-Za-z0-9_~.%-]+/;
      let nextLaunchUrl = null;
      // The restarted generation boots under the same heavy load as the initial one;
      // keep waiting for its real launch URL without weakening the startup assertions.
      const nextDeadline = Date.now() + 480000;
      while (Date.now() < nextDeadline) {
        const currentSize = fs.statSync(webLogPath).size;
        const tail = fs.readFileSync(webLogPath).subarray(logBefore, currentSize).toString('utf8');
        const match = tail.match(launchPattern);
        if (match) { nextLaunchUrl = match[0]; break; }
        const alive = runDocker(['inspect', '--format', '{{.State.Running}}', containerName], { timeoutMs: 15000 });
        if (alive.status !== 0 || !alive.stdout.trim().startsWith('true')) throw new LaneError('web-restart', 'container stopped while waiting for the restarted DSH Web launch URL');
        await sleep(1000);
      }
      if (!nextLaunchUrl) throw new LaneError('web-restart', 'restarted DSH Web did not append a new launch URL to the Web log within 480 s');
      const parsed = new URL(nextLaunchUrl);
      if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1' || parsed.port !== String(hostPort) || parsed.origin !== launchOrigin || parsed.pathname !== '/' || !parsed.searchParams.get('token')) {
        throw new LaneError('web-restart', `restarted DSH Web launch URL is outside the verified loopback origin: ${redactSecrets(nextLaunchUrl)}`);
      }
      // The process launch token stays valid for the lifetime of this Web process, so a slow/loaded restart can be
      // retried until the bounded deadline. Every attempt still has to produce the exact redirect + cookie below.
      const exchangeDeadline = Date.now() + 480000;
      let exchange = null;
      let exchangeError = null;
      let exchangeAttempts = 0;
      while (Date.now() < exchangeDeadline) {
        exchangeAttempts += 1;
        try {
          const response = await fetch(nextLaunchUrl, { redirect: 'manual', signal: AbortSignal.timeout(30000) });
          await response.text();
          exchange = response;
          exchangeError = null;
          break;
        } catch (error) {
          exchangeError = error;
          await sleep(1000);
        }
      }
      if (!exchange) throw new LaneError('web-restart', `restarted DSH Web launch token exchange did not answer within 480 s: ${truncate(String(exchangeError && exchangeError.message ? exchangeError.message : exchangeError), 300)}`);
      let newSession = null;
      if ([302, 303, 307].includes(exchange.status)) {
        for (const raw of exchange.headers.getSetCookie()) {
          const [pair, ...rest] = raw.split(';').map((part) => part.trim()).filter(Boolean);
          const index = pair.indexOf('=');
          if (index <= 0) continue;
          const name = pair.slice(0, index);
          const value = pair.slice(index + 1);
          const attrs = {};
          for (const part of rest) { const eq = part.indexOf('='); const key = (eq >= 0 ? part.slice(0, eq) : part).toLowerCase(); attrs[key] = eq >= 0 ? part.slice(eq + 1) : true; }
          if (name.startsWith('dsh-auth-') && value.length > 0 && attrs.httponly === true) newSession = { name, value, attrs };
        }
      }
      if (!newSession) throw new LaneError('web-restart', `restarted DSH Web launch token exchange expected redirect + HttpOnly dsh-auth-* cookie, got status ${exchange.status}`);
      if (String(newSession.attrs.samesite ?? '').toLowerCase() !== 'strict' || newSession.attrs.path !== '/') throw new LaneError('web-restart', `restarted DSH Web session cookie flags are weaker than expected: ${JSON.stringify(newSession.attrs)}`);
      const cookieFlags = { httpOnly: newSession.attrs.httponly === true, sameSite: newSession.attrs.samesite ?? null, path: newSession.attrs.path ?? null };
      // A freshly restarted Web process may print its launch URL before the project plugin routes are ready under
      // host load. Poll the idempotent state read within a bounded deadline; the final assertion is still HTTP 200.
      const stateDeadline = Date.now() + 480000;
      let stateAfter = null;
      let stateError = null;
      let stateAttempts = 0;
      while (Date.now() < stateDeadline) {
        stateAttempts += 1;
        try {
          const response = await fetch(launchOrigin + '/api/mira-projects/state?project=' + encodeURIComponent(ownerShared.projectId), { headers: { accept: 'application/json', cookie: `${newSession.name}=${newSession.value}` }, signal: AbortSignal.timeout(30000) });
          await response.text();
          stateAfter = response;
          stateError = null;
          if (response.status === 200) break;
        } catch (error) {
          stateAfter = null;
          stateError = error;
        }
        await sleep(2000);
      }
      if (!stateAfter || stateAfter.status !== 200) throw new LaneError('web-restart', `state API after restart did not return HTTP 200 within 480 s (last: ${stateAfter ? 'HTTP ' + stateAfter.status : truncate(String(stateError && stateError.message ? stateError.message : stateError), 300)})`);
      launchUrl = nextLaunchUrl;
      sessionCookieHeader = `${newSession.name}=${newSession.value}`;
      const evidence = {
        schema: 'mira.verify.web-restart/v1',
        checkedIn: 'control/restart-status.json written by the in-container supervisor (PID 1)',
        durationMs: Date.now() - started,
        container: containerName,
        generation,
        oldPid,
        newPid: status.newPid,
        oldExit: status.oldExit,
        sameContainer: true,
        supervisorAndModelStubKeptRunning: true,
        logOffsetBefore: logBefore,
        logBytesAfter: fs.statSync(webLogPath).size - logBefore,
        launchTokenIssued: true,
        launchUrlRedacted: parsed.origin + '/?token=<redacted>',
        exchangeStatus: exchange.status,
        tokenExchangeAttempts: exchangeAttempts,
        sessionCookie: { name: newSession.name, value: '<redacted>', flags: cookieFlags },
        authenticatedStateStatus: stateAfter.status,
        stateProbeAttempts: stateAttempts,
        supervisorStatus: { generation: status.generation, state: status.state, oldPid: status.oldPid, newPid: status.newPid, oldExit: status.oldExit },
        envOverrides: env,
        note: 'Only the DSH Web process (child of the in-container supervisor) was stopped and respawned; same container, same /verify run directory, DSH_HOME and data. The launch token and session cookie value are never written to evidence.',
      };
      writeEvidence(evidenceName, JSON.stringify(evidence, null, 2) + '\n');
      log(`web-restart: DSH Web pid ${oldPid} exited (${JSON.stringify(status.oldExit)}) and new pid ${status.newPid} started in the same container; new launch URL redacted, session cookie ${newSession.name} (${JSON.stringify(cookieFlags)}), state API HTTP ${stateAfter.status}`);
      return evidence;
    }

    await step('web-restart', async () => {
      const evidence = await restartWeb(2, 'web-restart.json');
      record.evidence.restart = { ...evidence, evidence: 'evidence/web-restart.json' };
    });

    await step('automation-after-restart', async () => {
      if (!launchUrl || !launchOrigin || !sessionCookieHeader) throw new LaneError('automation-after-restart', 'restarted Web launch URL, origin or session cookie is missing');
      if (!ownerShared.automation?.a?.id) throw new LaneError('automation-after-restart', 'automation flow did not record its persisted plans');
      let browser = null;
      let page = null;
      try {
        browser = await launchBrowser({ executablePath: record.browser.executable, userDataDir: path.join(runDir, 'browser-automation-restart'), headless: true });
        page = await browser.newPage();
        await page.goto(launchUrl, { timeoutMs: 60000 });
        const result = await runAutomationAfterRestart(page, { evidenceDir: runDirs.evidence, origin: launchOrigin, cookie: sessionCookieHeader, shared: ownerShared, prefix: 'automation-restart', stubLogPath: path.join(runDirs.logs, 'model-stub.log'), scriptPath: path.join(runDirs.config, 'stub-script.json'), dshHome: runDirs.dshHome, launchUrl });
        record.evidence.automationAfterRestart = { status: 'passed', ...result, evidence: 'evidence/' + result.evidence };
        log('automation-after-restart: fresh browser on restarted DSH Web showed active A, completed B and paused C reconciled; A fired its persisted generation-2 due and woke the coordinator; UI re-enable of paused C registered a fresh after plan that delivered and completed; final pause stopped A for remaining checks (' + result.checksPassed + '/' + result.checksTotal + ' checks); evidence evidence/' + result.evidence);
      } catch (error) {
        let saved = null;
        try { saved = readJsonFile(path.join(runDirs.evidence, 'automation-after-restart.json')); } catch {}
        record.evidence.automationAfterRestart = { status: 'failed', evidence: 'evidence/automation-after-restart.json', checksPassed: saved?.checksPassed ?? null, checksTotal: saved?.checksTotal ?? null, failure: truncate(saved?.failure?.message ?? String(error?.message ?? error), 2500), screenshots: saved?.screenshots ?? {}, failedChecks: saved?.checks?.filter((c) => !c.ok)?.map((c) => ({ name: c.name, actual: truncate(JSON.stringify(c.actual ?? null), 600) })) ?? [] };
        throw new LaneError('automation-after-restart', 'project automations verification after full DSH Web restart failed: ' + truncate(String(error?.message ?? error), 900) + ' (evidence/automation-after-restart.json, evidence/automation-restart-*.png)');
      } finally {
        try { if (page) await page.close(); } catch {}
        try { if (browser) await browser.close(); } catch {}
      }
    });

    await step('owner-flow-after-restart', async () => {
      if (!launchUrl || !sessionCookieHeader) throw new LaneError('owner-flow-after-restart', 'restarted Web launch URL or session cookie is missing');
      if (!ownerShared.projectId || !ownerShared.taskId) throw new LaneError('owner-flow-after-restart', 'owner flow did not produce project/task ids');
      let previousView = previousOwnerView;
      try { previousView = readJsonFile(path.join(runDirs.evidence, 'state-before-restart.json')); } catch {}
      if (!previousView) throw new LaneError('owner-flow-after-restart', 'evidence/state-before-restart.json is missing');
      let browser = null;
      let page = null;
      try {
        browser = await launchBrowser({ executablePath: record.browser.executable, userDataDir: path.join(runDir, 'browser-restart'), headless: true });
        page = await browser.newPage();
        await page.goto(launchUrl, { timeoutMs: 60000 });
        const result = await runOwnerAfterRestart(page, { evidenceDir: runDirs.evidence, origin: launchOrigin, cookie: sessionCookieHeader, shared: ownerShared, prefix: 'owner-restart', previousView });
        record.evidence.ownerFlowAfterRestart = { status: 'passed', projectId: result.projectId, taskId: result.taskId, workerIds: result.workerIds, checksPassed: result.checksPassed, evidence: 'evidence/' + result.evidence, screenshots: result.screenshots, stateFiles: ['evidence/state-before-restart.json', 'evidence/state-after-restart.json', 'evidence/state-final.json'] };
        log(`owner-flow-after-restart: fresh browser on the restarted DSH Web verified project ${result.projectId} + task ${result.taskId} unchanged, then edited the task again; ${result.checksPassed} checks passed; evidence evidence/${result.evidence}`);
      } catch (error) {
        let saved = null;
        try { saved = readJsonFile(path.join(runDirs.evidence, 'owner-flow-after-restart.json')); } catch {}
        record.evidence.ownerFlowAfterRestart = { status: 'failed', evidence: 'evidence/owner-flow-after-restart.json', checksPassed: saved?.checksPassed ?? null, checksTotal: saved?.checksTotal ?? null, failure: truncate(saved?.failure ?? String(error?.message ?? error), 1500), screenshots: saved?.screenshots ?? {}, probes: saved?.probes ? Object.keys(saved.probes) : [] };
        throw new LaneError('owner-flow-after-restart', `real UI verification after full DSH Web restart failed: ${truncate(String(error?.message ?? error), 900)} (evidence/owner-flow-after-restart.json, evidence/owner-restart-failure.png)`);
      } finally {
        try { if (page) await page.close(); } catch {}
        try { if (browser) await browser.close(); } catch {}
      }
    });

    await step('project-chat-after-restart', async () => {
      if (!launchUrl || !sessionCookieHeader) throw new LaneError('project-chat-after-restart', 'restarted Web launch URL or session cookie is missing');
      if (!ownerShared.projectId || !ownerShared.chatSessionId) throw new LaneError('project-chat-after-restart', 'project chat flow did not record project/session ids');
      let browser = null;
      let page = null;
      try {
        browser = await launchBrowser({ executablePath: record.browser.executable, userDataDir: path.join(runDir, 'browser-chat-restart'), headless: true });
        page = await browser.newPage();
        await page.goto(launchUrl, { timeoutMs: 60000 });
        const result = await runChatAfterRestart(page, { evidenceDir: runDirs.evidence, origin: launchOrigin, cookie: sessionCookieHeader, shared: ownerShared, prefix: 'chat-restart', stubLogPath: path.join(runDirs.logs, 'model-stub.log'), dshHome: runDirs.dshHome });
        record.evidence.projectChatAfterRestart = { status: 'passed', projectId: result.projectId, sessionId: result.sessionId, checksPassed: result.checksPassed, checksTotal: result.checksTotal, evidence: 'evidence/' + result.evidence, screenshots: result.screenshots, streaming: result.streaming, toolCard: result.toolCard, stubTraffic: result.stubTraffic, events: result.events, sessionStore: result.sessionStore ?? null };
        log(`project-chat-after-restart: fresh browser on the restarted DSH Web continued coordinator session ${result.sessionId} (same id), history intact, streamed a second tool-backed reply with plugin tool ${STUB_TOOL_NAME}; ${result.checksPassed}/${result.checksTotal} checks passed; evidence evidence/${result.evidence}`);
      } catch (error) {
        let saved = null;
        try { saved = readJsonFile(path.join(runDirs.evidence, 'project-chat-after-restart.json')); } catch {}
        record.evidence.projectChatAfterRestart = { status: 'failed', evidence: 'evidence/project-chat-after-restart.json', checksPassed: saved?.checksPassed ?? null, checksTotal: saved?.checksTotal ?? null, failure: truncate(saved?.failure ?? String(error?.message ?? error), 2500), screenshots: saved?.screenshots ?? {}, failedChecks: saved?.checks?.filter((check) => !check.ok)?.map((check) => ({ name: check.name, actual: truncate(JSON.stringify(check.actual ?? null), 400) })) ?? [] };
        throw new LaneError('project-chat-after-restart', `real UI project conversation verification after full DSH Web restart failed: ${truncate(String(error?.message ?? error), 900)} (evidence/project-chat-after-restart.json, evidence/chat-restart-failure.png)`);
      } finally {
        try { if (page) await page.close(); } catch {}
        try { if (browser) await browser.close(); } catch {}
      }
    });

    await step('mira-assistant-after-restart', async () => {
      if (!launchUrl || !sessionCookieHeader) throw new LaneError('mira-assistant-after-restart', 'restarted Web launch URL or session cookie is missing');
      if (!ownerShared.mira?.sessionId) throw new LaneError('mira-assistant-after-restart', 'mira-assistant flow did not record a hub session id');
      let browser = null;
      let page = null;
      try {
        browser = await launchBrowser({ executablePath: record.browser.executable, userDataDir: path.join(runDir, 'browser-mira-restart'), headless: true });
        page = await browser.newPage();
        await page.goto(launchUrl, { timeoutMs: 60000 });
        const result = await runMiraAfterRestart(page, { evidenceDir: runDirs.evidence, origin: launchOrigin, cookie: sessionCookieHeader, shared: ownerShared, prefix: 'mira-restart', stubLogPath: path.join(runDirs.logs, 'model-stub.log'), dshHome: runDirs.dshHome });
        record.evidence.miraAssistantAfterRestart = { status: 'passed', ...result, evidence: 'evidence/' + result.evidence };
        log('mira-assistant-after-restart: fresh browser on restarted DSH Web reopened hub session ' + result.sessionId + ' with identical history and persisted memory/settings, then streamed a memory+look-dependent reply in the same session (' + result.finalMessageCount + ' messages); ' + result.checksPassed + '/' + result.checksTotal + ' checks passed; evidence evidence/' + result.evidence);
      } catch (error) {
        let saved = null;
        try { saved = readJsonFile(path.join(runDirs.evidence, 'mira-assistant-after-restart.json')); } catch {}
        record.evidence.miraAssistantAfterRestart = { status: 'failed', evidence: 'evidence/mira-assistant-after-restart.json', checksPassed: saved?.checksPassed ?? null, checksTotal: saved?.checksTotal ?? null, failure: truncate(saved?.failure?.message ?? String(error?.message ?? error), 2500), screenshots: saved?.screenshots ?? {}, failedChecks: saved?.checks?.filter((check) => !check.ok)?.map((check) => ({ name: check.name, actual: truncate(JSON.stringify(check.actual ?? null), 600) })) ?? [] };
        throw new LaneError('mira-assistant-after-restart', 'real UI Mira verification after full DSH Web restart failed: ' + truncate(String(error?.message ?? error), 900) + ' (evidence/mira-assistant-after-restart.json, evidence/mira-restart-*.png)');
      } finally {
        try { if (page) await page.close(); } catch {}
        try { if (browser) await browser.close(); } catch {}
      }
    });

    await step('background-jobs-after-restart', async () => {
      if (!launchUrl || !sessionCookieHeader) throw new LaneError('background-jobs-after-restart', 'restarted Web launch URL or session cookie is missing');
      if (!ownerShared.background?.jobs?.length) throw new LaneError('background-jobs-after-restart', 'background-jobs flow did not record its job ledger');
      let browser = null;
      let page = null;
      try {
        browser = await launchBrowser({ executablePath: record.browser.executable, userDataDir: path.join(runDir, 'browser-background-restart'), headless: true });
        page = await browser.newPage();
        await page.goto(launchUrl, { timeoutMs: 60000 });
        const result = await runBackgroundAfterRestart(page, { evidenceDir: runDirs.evidence, origin: launchOrigin, cookie: sessionCookieHeader, shared: ownerShared, prefix: 'background-restart', stubLogPath: path.join(runDirs.logs, 'model-stub.log'), dshHome: runDirs.dshHome, controlPath: path.join(runDir, 'control', 'stub-scenario.json'), launchUrl });
        record.evidence.backgroundJobsAfterRestart = { status: 'passed', ...result, evidence: 'evidence/' + result.evidence };
        log('background-jobs-after-restart: fresh browser on restarted DSH Web still shows all ' + result.persistedJobs + ' job records and every persisted output (' + result.checksPassed + '/' + result.checksTotal + ' checks); foreground assistant replied in the same session');
      } catch (error) {
        let saved = null;
        try { saved = readJsonFile(path.join(runDirs.evidence, 'background-jobs-after-restart.json')); } catch {}
        record.evidence.backgroundJobsAfterRestart = { status: 'failed', evidence: 'evidence/background-jobs-after-restart.json', checksPassed: saved?.checksPassed ?? null, checksTotal: saved?.checksTotal ?? null, failure: truncate(saved?.failure?.message ?? String(error?.message ?? error), 2500), screenshots: saved?.screenshots ?? {}, failedChecks: saved?.checks?.filter((c) => !c.ok)?.map((c) => ({ name: c.name, actual: truncate(JSON.stringify(c.actual ?? null), 600) })) ?? [] };
        throw new LaneError('background-jobs-after-restart', 'background jobs verification after full DSH Web restart failed: ' + truncate(String(error?.message ?? error), 900) + ' (evidence/background-jobs-after-restart.json, evidence/background-restart-*.png)');
      } finally {
        try { if (page) await page.close(); } catch {}
        try { if (browser) await browser.close(); } catch {}
      }
    });

    await step('gitlab-integration', async () => {
      if (!launchUrl || !sessionCookieHeader) throw new LaneError('gitlab-integration', 'restarted Web launch URL or session cookie is missing');
      let browser = null;
      let page = null;
      try {
        browser = await launchBrowser({ executablePath: record.browser.executable, userDataDir: path.join(runDir, 'browser-gitlab'), headless: true });
        page = await browser.newPage();
        await page.goto(launchUrl, { timeoutMs: 60000 });
        const result = await runGitlabScenario(page, {
          evidenceDir: runDirs.evidence, origin: launchOrigin, cookie: sessionCookieHeader, prefix: 'gitlab',
          stubLogPath: path.join(runDirs.logs, 'model-stub.log'),
          scriptPath: path.join(runDirs.config, 'stub-script.json'), runDir,
        });
        record.evidence.gitlabIntegration = { status: 'passed', ...result };
        log(`gitlab-integration: local mock GitLab configured through the real project form; Issue/MR read-back, task comment, external comment/status sync with coordinator summaries, offline error and retry recovery; ${result.checksPassed}/${result.checksTotal} checks passed; evidence ${result.evidence}`);
      } catch (error) {
        let saved = null;
        try { saved = readJsonFile(path.join(runDirs.evidence, 'gitlab-integration.json')); } catch {}
        const failure = typeof saved?.failure === 'string' ? saved.failure : saved?.failure?.message ?? String(error?.message ?? error);
        record.evidence.gitlabIntegration = { status: 'failed', evidence: 'evidence/gitlab-integration.json', checksPassed: saved?.checksPassed ?? null, checksTotal: saved?.checksTotal ?? null, failure: truncate(failure, 2500), screenshots: saved?.screenshots ?? [], failedChecks: saved?.checks?.filter((check) => !check.ok)?.map((check) => ({ name: check.name, actual: truncate(JSON.stringify(check.actual ?? null), 600) })) ?? [] };
        throw new LaneError('gitlab-integration', 'GitLab integration verification failed: ' + truncate(String(error?.message ?? error), 900) + ' (evidence/gitlab-integration.json, evidence/gitlab-*.png)');
      } finally {
        try { if (page) await page.close(); } catch {}
        try { if (browser) await browser.close(); } catch {}
      }
    });

    await step('task-execution', async () => {
      if (!launchUrl || !sessionCookieHeader) throw new LaneError('task-execution', 'restarted Web launch URL or session cookie is missing');
      let browser = null;
      let page = null;
      const restarts = [];
      try {
        browser = await launchBrowser({ executablePath: record.browser.executable, userDataDir: path.join(runDir, 'browser-exec'), headless: true });
        page = await browser.newPage();
        await page.goto(launchUrl, { timeoutMs: 60000 });
        const result = await runExecution(page, {
          evidenceDir: runDirs.evidence, origin: launchOrigin, cookie: sessionCookieHeader, prefix: 'exec',
          stubLogPath: path.join(runDirs.logs, 'model-stub.log'), dshHome: runDirs.dshHome,
          scriptPath: path.join(runDirs.config, 'stub-script.json'), runDir,
          restart: async (name) => {
            const evidence = await restartWeb(undefined, 'exec-restart-' + name + '.json');
            restarts.push({ name, file: 'evidence/exec-restart-' + name + '.json', generation: evidence.generation, oldPid: evidence.oldPid, newPid: evidence.newPid, oldExit: evidence.oldExit, sameContainer: evidence.sameContainer });
            return { launchUrl, cookie: sessionCookieHeader };
          },
        });
        record.evidence.taskExecution = { status: 'passed', ...result, restarts };
        log(`task-execution: real worker session arrived, serial rounds delivered in its own worktree, pending-restart digest replayed once, running restart resumed and completed queued round; ${result.checksPassed}/${result.checksTotal} checks passed; evidence ${result.evidence}`);
      } catch (error) {
        let saved = null;
        try { saved = readJsonFile(path.join(runDirs.evidence, 'task-execution.json')); } catch {}
        record.evidence.taskExecution = { status: 'failed', evidence: 'evidence/task-execution.json', checksPassed: saved?.checksPassed ?? null, checksTotal: saved?.checksTotal ?? null, failure: truncate(saved?.failure ?? String(error?.message ?? error), 2500), screenshots: saved?.screenshots ?? {}, restarts, failedChecks: saved?.checks?.filter((check) => !check.ok)?.map((check) => ({ name: check.name, actual: truncate(JSON.stringify(check.actual ?? null), 500) })) ?? [] };
        throw new LaneError('task-execution', `real DSH Web task execution verification failed: ${truncate(String(error?.message ?? error), 900)} (evidence/task-execution.json, evidence/exec-failure.png)`);
      } finally {
        try { if (page) await page.close(); } catch {}
        try { if (browser) await browser.close(); } catch {}
      }
    });

    await step('files-attachments', async () => {
      if (!launchUrl || !launchOrigin || !sessionCookieHeader) throw new LaneError('files-attachments', 'Web origin, launch URL or session cookie is missing');
      const execution = record.evidence.taskExecution;
      if (!execution || execution.status !== 'passed' || !execution.projectId || !execution.threadId) throw new LaneError('files-attachments', 'task-execution did not record a project and task id for deliverable verification');
      let browser = null;
      let page = null;
      try {
        browser = await launchBrowser({ executablePath: record.browser.executable, userDataDir: path.join(runDir, 'browser-files'), headless: true });
        page = await browser.newPage();
        await page.goto(launchUrl, { timeoutMs: 60000 });
        const result = await runFilesBeforeRestart(page, { evidenceDir: runDirs.evidence, origin: launchOrigin, cookie: sessionCookieHeader, prefix: 'files', dshHome: runDirs.dshHome, runDir, projectId: execution.projectId, taskId: execution.threadId });
        filesShared = result;
        record.evidence.filesAttachments = { status: 'passed', ...result, evidence: 'evidence/' + result.evidence };
        log('files-attachments: native composer image+Markdown upload imported and registered, message card shows name/type/size with loaded thumbnail, shared files + task deliverables preview/download from real storage; ' + result.checksPassed + '/' + result.checksTotal + ' checks; evidence evidence/' + result.evidence);
      } catch (error) {
        let saved = null;
        try { saved = readJsonFile(path.join(runDirs.evidence, 'files-attachments.json')); } catch {}
        record.evidence.filesAttachments = { status: 'failed', evidence: 'evidence/files-attachments.json', checksPassed: saved?.checksPassed ?? null, checksTotal: saved?.checksTotal ?? null, failure: truncate(saved?.failure?.message ?? String(error?.message ?? error), 2500), screenshots: saved?.screenshots ?? {}, failedChecks: saved?.checks?.filter((check) => !check.ok)?.map((check) => ({ name: check.name, actual: truncate(JSON.stringify(check.actual ?? null), 600) })) ?? [] };
        throw new LaneError('files-attachments', 'real Web native attachments / files / deliverables verification failed: ' + truncate(String(error?.message ?? error), 900) + ' (evidence/files-attachments.json, evidence/files-*.png)');
      } finally {
        try { if (page) await page.close(); } catch {}
        try { if (browser) await browser.close(); } catch {}
      }
    });

    await step('device-observation-computers', async () => {
      if (!launchUrl || !launchOrigin || !sessionCookieHeader) throw new LaneError('device-observation-computers', 'Web origin, launch URL or session cookie is missing');
      let browser = null;
      let page = null;
      try {
        browser = await launchBrowser({ executablePath: record.browser.executable, userDataDir: path.join(runDir, 'browser-device'), headless: true });
        page = await browser.newPage();
        await page.goto(launchUrl, { timeoutMs: 60000 });
        const result = await runDeviceBeforeRestart(page, {
          evidenceDir: runDirs.evidence, origin: launchOrigin, cookie: sessionCookieHeader, prefix: 'device',
          stubLogPath: path.join(runDirs.logs, 'model-stub.log'), dshHome: runDirs.dshHome, runDir,
        });
        deviceShared = result.shared || { ...result };
        record.evidence.deviceObservationComputers = { status: 'passed', ...result, evidence: 'evidence/' + result.evidence, shared: undefined };
        log('device-observation-computers: mock device enabled in UI, observations+PNG stored, window summary scheduled, retention saved, mock computer listed and ran a routed task, device screenshot question answered from searchable records, 截图来问 pasted a mock screenshot into the native composer; ' + result.checksPassed + '/' + result.checksTotal + ' checks; evidence evidence/' + result.evidence);
      } catch (error) {
        let saved = null;
        try { saved = readJsonFile(path.join(runDirs.evidence, 'device.json')); } catch {}
        record.evidence.deviceObservationComputers = { status: 'failed', evidence: 'evidence/device.json', checksPassed: saved?.checksPassed ?? null, checksTotal: saved?.checksTotal ?? null, failure: truncate(saved?.failure?.message ?? String(error?.message ?? error), 2500), screenshots: saved?.screenshots ?? {}, phases: saved?.phases ?? [], failedChecks: saved?.checks?.filter((check) => !check.ok)?.map((check) => ({ name: check.name, actual: truncate(JSON.stringify(check.actual ?? null), 600) })) ?? [] };
        throw new LaneError('device-observation-computers', 'real Web device observation / computer / screenshot verification failed: ' + truncate(String(error?.message ?? error), 1200) + ' (evidence/device.json, evidence/device-*.png, logs/mock-device-t16.log)');
      } finally {
        try { if (page) await page.close(); } catch {}
        try { if (browser) await browser.close(); } catch {}
      }
    });

    await step('files-web-restart', async () => {
      if (!filesShared) throw new LaneError('files-web-restart', 'files flow did not complete before the full Web restart');
      try {
        const evidence = await restartWeb(undefined, 'files-web-restart.json');
        record.evidence.filesWebRestart = { status: 'passed', ...evidence, evidence: 'evidence/files-web-restart.json' };
        log('files-web-restart: stopped and relaunched the real DSH Web process for files persistence (generation ' + evidence.generation + ', pid ' + evidence.oldPid + ' -> ' + evidence.newPid + ', same container ' + evidence.sameContainer + '); evidence evidence/files-web-restart.json');
      } catch (error) {
        let saved = null;
        try { saved = readJsonFile(path.join(runDirs.evidence, 'files-web-restart.json')); } catch {}
        record.evidence.filesWebRestart = { status: 'failed', evidence: 'evidence/files-web-restart.json', failure: truncate(saved?.failure?.message ?? String(error?.message ?? error), 2500) };
        throw new LaneError('files-web-restart', 'full DSH Web restart before files persistence check failed: ' + truncate(String(error?.message ?? error), 900) + ' (evidence/files-web-restart.json)');
      }
    });

    await step('files-attachments-after-restart', async () => {
      if (!launchUrl || !launchOrigin || !sessionCookieHeader) throw new LaneError('files-attachments-after-restart', 'restarted Web launch URL or session cookie is missing');
      if (!filesShared) throw new LaneError('files-attachments-after-restart', 'files flow did not complete before the full Web restart');
      let browser = null;
      let page = null;
      try {
        browser = await launchBrowser({ executablePath: record.browser.executable, userDataDir: path.join(runDir, 'browser-files-after-restart'), headless: true });
        page = await browser.newPage();
        await page.goto(launchUrl, { timeoutMs: 60000 });
        const result = await runFilesAfterRestart(page, { evidenceDir: runDirs.evidence, origin: launchOrigin, cookie: sessionCookieHeader, prefix: 'files-restart', dshHome: runDirs.dshHome, runDir, shared: filesShared });
        record.evidence.filesAttachmentsAfterRestart = { status: 'passed', ...result, evidence: 'evidence/' + result.evidence };
        log('files-attachments-after-restart: new browser on the restarted Web shows the native attachments, shared files list, task deliverables, previews and downloads; after page refresh the same bytes are still served from the profile; ' + result.checksPassed + '/' + result.checksTotal + ' checks; evidence evidence/' + result.evidence);
      } catch (error) {
        let saved = null;
        try { saved = readJsonFile(path.join(runDirs.evidence, 'files-attachments-after-restart.json')); } catch {}
        record.evidence.filesAttachmentsAfterRestart = { status: 'failed', evidence: 'evidence/files-attachments-after-restart.json', checksPassed: saved?.checksPassed ?? null, checksTotal: saved?.checksTotal ?? null, failure: truncate(saved?.failure?.message ?? String(error?.message ?? error), 2500), screenshots: saved?.screenshots ?? {}, failedChecks: saved?.checks?.filter((check) => !check.ok)?.map((check) => ({ name: check.name, actual: truncate(JSON.stringify(check.actual ?? null), 600) })) ?? [] };
        throw new LaneError('files-attachments-after-restart', 'real Web files/deliverables persistence after full Web restart failed: ' + truncate(String(error?.message ?? error), 900) + ' (evidence/files-attachments-after-restart.json, evidence/files-restart-*.png)');
      } finally {
        try { if (page) await page.close(); } catch {}
        try { if (browser) await browser.close(); } catch {}
      }
    });
    await step('device-observation-computers-after-restart', async () => {
      if (!launchUrl || !launchOrigin || !sessionCookieHeader) throw new LaneError('device-observation-computers-after-restart', 'restarted Web launch URL or session cookie is missing');
      if (!deviceShared) throw new LaneError('device-observation-computers-after-restart', 'device flow did not complete before the full Web restart');
      let browser = null;
      let page = null;
      try {
        browser = await launchBrowser({ executablePath: record.browser.executable, userDataDir: path.join(runDir, 'browser-device-after-restart'), headless: true });
        page = await browser.newPage();
        await page.goto(launchUrl, { timeoutMs: 60000 });
        const result = await runDeviceAfterRestart(page, {
          evidenceDir: runDirs.evidence, origin: launchOrigin, cookie: sessionCookieHeader, prefix: 'device',
          stubLogPath: path.join(runDirs.logs, 'model-stub.log'), dshHome: runDirs.dshHome, runDir, shared: deviceShared,
        });
        record.evidence.deviceObservationComputersAfterRestart = { status: 'passed', ...result, evidence: 'evidence/' + result.evidence };
        log('device-observation-computers-after-restart: refreshed Web still shows mock observations+image, scheduled summary, saved retention dialog, searchable screenshot/observation contents in assistant history, and the online mock computer and its routed task reply; ' + result.checksPassed + '/' + result.checksTotal + ' checks; evidence evidence/' + result.evidence);
      } catch (error) {
        let saved = null;
        try { saved = readJsonFile(path.join(runDirs.evidence, 'device-after-restart.json')); } catch {}
        record.evidence.deviceObservationComputersAfterRestart = { status: 'failed', evidence: 'evidence/device-after-restart.json', checksPassed: saved?.checksPassed ?? null, checksTotal: saved?.checksTotal ?? null, failure: truncate(saved?.failure?.message ?? String(error?.message ?? error), 2500), screenshots: saved?.screenshots ?? {}, phases: saved?.phases ?? [], failedChecks: saved?.checks?.filter((check) => !check.ok)?.map((check) => ({ name: check.name, actual: truncate(JSON.stringify(check.actual ?? null), 600) })) ?? [] };
        throw new LaneError('device-observation-computers-after-restart', 'real Web device observation / computer / screenshot persistence after full Web restart failed: ' + truncate(String(error?.message ?? error), 1200) + ' (evidence/device-after-restart.json, evidence/device-*.png)');
      } finally {
        try { if (page) await page.close(); } catch {}
        try { if (browser) await browser.close(); } catch {}
      }
    });

    await step('collab', async () => {
      if (!launchUrl || !sessionCookieHeader) throw new LaneError('collab', 'restarted Web launch URL or session cookie is missing');
      let browser = null;
      let page = null;
      const restarts = [];
      try {
        browser = await launchBrowser({ executablePath: record.browser.executable, userDataDir: path.join(runDir, 'browser-collab'), headless: true });
        page = await browser.newPage();
        await page.goto(launchUrl, { timeoutMs: 60000 });
        const result = await runCollab(page, {
          evidenceDir: runDirs.evidence, origin: launchOrigin, cookie: sessionCookieHeader, prefix: 'collab',
          stubLogPath: path.join(runDirs.logs, 'model-stub.log'), dshHome: runDirs.dshHome,
          scriptPath: path.join(runDirs.config, 'stub-script.json'), runDir,
          restart: async (name) => {
            const evidence = await restartWeb(undefined, 'collab-restart-' + name + '.json', { MIRA_DIGEST_QUIET_MS: '1500', MIRA_DIGEST_MAX_MS: '6000' });
            restarts.push({ name, file: 'evidence/collab-restart-' + name + '.json', generation: evidence.generation, oldPid: evidence.oldPid, newPid: evidence.newPid, oldExit: evidence.oldExit, sameContainer: evidence.sameContainer, envOverrides: evidence.envOverrides });
            return { launchUrl, cookie: sessionCookieHeader };
          },
        });
        record.evidence.collab = { status: 'passed', ...result, restarts };
        log('collab: real DSH 0.3 worker session accepted a mid-round Web steer (delivered/processed receipts), a real subagent showed running then persisted after restart, and the quiet task digest woke the coordinator who wrote a follow-up back into the same task conversation; ' + result.checksPassed + '/' + result.checksTotal + ' checks passed; evidence ' + result.evidence);
      } catch (error) {
        let saved = null;
        try { saved = readJsonFile(path.join(runDirs.evidence, 'collab.json')); } catch {}
        record.evidence.collab = { status: 'failed', evidence: 'evidence/collab.json', checksPassed: saved?.checksPassed ?? null, checksTotal: saved?.checksTotal ?? null, failure: truncate(saved?.failure ?? String(error?.message ?? error), 2500), screenshots: saved?.screenshots ?? {}, restarts, failedChecks: saved?.checks?.filter((check) => !check.ok)?.map((check) => ({ name: check.name, actual: truncate(JSON.stringify(check.actual ?? null), 500) })) ?? [] };
        throw new LaneError('collab', 'real DSH Web collaboration verification failed: ' + truncate(String(error?.message ?? error), 900) + ' (evidence/collab.json, evidence/collab-failure.png)');
      } finally {
        try { if (page) await page.close(); } catch {}
        try { if (browser) await browser.close(); } catch {}
      }
    });

    await step('role-isolation', async () => {
      if (!launchUrl || !sessionCookieHeader) throw new LaneError('role-isolation', 'restarted Web launch URL or session cookie is missing');
      if (!ownerShared.projectId || !ownerShared.taskId) throw new LaneError('role-isolation', 'owner flow did not produce project/task ids');
      let browser = null;
      let page = null;
      try {
        browser = await launchBrowser({ executablePath: record.browser.executable, userDataDir: path.join(runDir, 'browser-role'), headless: true });
        page = await browser.newPage();
        await page.goto(launchUrl, { timeoutMs: 60000 });
        const result = await runRoleIsolation(page, { evidenceDir: runDirs.evidence, origin: launchOrigin, cookie: sessionCookieHeader, shared: ownerShared, prefix: 'role', stubLogPath: path.join(runDirs.logs, 'model-stub.log'), dshHome: runDirs.dshHome });
        record.evidence.roleIsolation = { status: 'passed', ...result, evidence: 'evidence/' + result.evidence };
        log('role-isolation: real coordinator/member/Mira model requests observed (' + JSON.stringify(result.roles) + '); coordinator/member offered no hub_* tools, Mira offered hub tools (including hub_about_remember) and no project role tools; ' + result.checksPassed + '/' + result.checksTotal + ' checks passed; evidence evidence/' + result.evidence);
      } catch (error) {
        let saved = null;
        try { saved = readJsonFile(path.join(runDirs.evidence, 'role-isolation.json')); } catch {}
        record.evidence.roleIsolation = { status: 'failed', evidence: 'evidence/role-isolation.json', checksPassed: saved?.checksPassed ?? null, checksTotal: saved?.checksTotal ?? null, failure: truncate(saved?.failure?.message ?? String(error?.message ?? error), 2500), screenshots: saved?.screenshots ?? {}, failedChecks: saved?.checks?.filter((check) => !check.ok)?.map((check) => ({ name: check.name, actual: truncate(JSON.stringify(check.actual ?? null), 600) })) ?? [] };
        throw new LaneError('role-isolation', 'real UI hub/project tool role isolation failed: ' + truncate(String(error?.message ?? error), 900) + ' (evidence/role-isolation.json, evidence/role-*.png)');
      } finally {
        try { if (page) await page.close(); } catch {}
        try { if (browser) await browser.close(); } catch {}
      }
    });

    await step('connectors', async () => {
      if (!launchUrl || !launchOrigin || !sessionCookieHeader) throw new LaneError('connectors', 'Web origin, launch URL or session cookie is missing before connector flow');
      let browser = null;
      let page = null;
      try {
        browser = await launchBrowser({ executablePath: record.browser.executable, userDataDir: path.join(runDir, 'browser-connectors'), headless: true });
        page = await browser.newPage();
        await page.goto(launchUrl, { timeoutMs: 60000 });
        const result = await runConnectorsBeforeRestart(page, { evidenceDir: runDirs.evidence, origin: launchOrigin, cookie: sessionCookieHeader, shared: ownerShared, prefix: 'connectors', stubLogPath: path.join(runDirs.logs, 'model-stub.log'), mockLogPath: path.join(runDirs.logs, 'connector-mock.log'), dshHome: runDirs.dshHome, controlPath: path.join(runDir, 'control', 'connector-scenario.json'), launchUrl });
        record.evidence.connectors = { status: 'passed', ...result, evidence: 'evidence/' + result.evidence };
        log('connectors: real UI enabled read-only Feishu and mail mocks; Feishu first/incremental polls, mail timeout isolated with retry and recovery, dedupe + mail tombstone retention, read-only source panel, Mira hub_search and next_step card in 待你决定/today, Feishu HTTP 500 isolation, UI pause/re-enable; ' + result.checksPassed + '/' + result.checksTotal + ' checks passed; evidence evidence/' + result.evidence);
      } catch (error) {
        let saved = null;
        try { saved = readJsonFile(path.join(runDirs.evidence, 'connectors.json')); } catch {}
        record.evidence.connectors = { status: 'failed', evidence: 'evidence/connectors.json', checksPassed: saved?.checksPassed ?? null, checksTotal: saved?.checksTotal ?? null, failure: truncate(saved?.failure?.message ?? saved?.failure ?? String(error?.message ?? error), 2500), screenshots: saved?.screenshots ?? {}, failedChecks: saved?.checks?.filter((check) => !check.ok)?.map((check) => ({ name: check.name, actual: truncate(JSON.stringify(check.actual ?? null), 600) })) ?? [] };
        throw new LaneError('connectors', 'real UI read-only connector verification failed: ' + truncate(String(error?.message ?? error), 900) + ' (evidence/connectors.json, evidence/connectors-*.png)');
      } finally {
        try { if (page) await page.close(); } catch {}
        try { if (browser) await browser.close(); } catch {}
      }
    });

    await step('connectors-restart', async () => {
      let mockRequestsBeforeRestart = 0;
      try {
        mockRequestsBeforeRestart = fs.readFileSync(path.join(runDirs.logs, 'connector-mock.log'), 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line)).filter((entry) => entry && entry.event === 'connector.mock.request').length;
      } catch { /* the post-restart step requires fresh mock requests in the log */ }
      ownerShared.connectorRestart = { requestedAt: Date.now(), mockRequestsBeforeRestart };
      const evidence = await restartWeb(undefined, 'connectors-restart.json');
      evidence.connectorMockKeptRunning = true;
      evidence.connectorRestartWatermark = ownerShared.connectorRestart;
      fs.writeFileSync(path.join(runDirs.evidence, 'connectors-restart.json'), JSON.stringify(evidence, null, 2) + '\n');
      record.evidence.connectorsRestart = { ...evidence, evidence: 'evidence/connectors-restart.json', note: 'Full DSH Web process restart only: the container (PID 1), local connector mocks and /verify data stay running.' };
      log('connectors-restart: restarted DSH Web generation ' + evidence.generation + ' (old pid ' + evidence.oldPid + ' -> new pid ' + evidence.newPid + '); local connector mocks and /verify kept running; evidence evidence/connectors-restart.json');
    });

    await step('connectors-after-restart', async () => {
      if (!launchUrl || !launchOrigin || !sessionCookieHeader) throw new LaneError('connectors-after-restart', 'restarted Web origin, launch URL or session cookie is missing');
      if (!ownerShared.connectors) throw new LaneError('connectors-after-restart', 'connector flow did not save its expected state before restart');
      let browser = null;
      let page = null;
      try {
        browser = await launchBrowser({ executablePath: record.browser.executable, userDataDir: path.join(runDir, 'browser-connectors-restart'), headless: true });
        page = await browser.newPage();
        await page.goto(launchUrl, { timeoutMs: 60000 });
        const result = await runConnectorsAfterRestart(page, { evidenceDir: runDirs.evidence, origin: launchOrigin, cookie: sessionCookieHeader, shared: ownerShared, prefix: 'connectors-restart', stubLogPath: path.join(runDirs.logs, 'model-stub.log'), mockLogPath: path.join(runDirs.logs, 'connector-mock.log'), dshHome: runDirs.dshHome, controlPath: path.join(runDir, 'control', 'connector-scenario.json'), launchUrl });
        record.evidence.connectorsAfterRestart = { status: 'passed', ...result, evidence: 'evidence/' + result.evidence };
        log('connectors-after-restart: after a full DSH Web process restart, Feishu remained enabled/ready and mail paused with the same records, policies and source text; Mira search still saw pulled material; UI re-enabling mail synced without duplicates and Feishu resumed polling; ' + result.checksPassed + '/' + result.checksTotal + ' checks passed; evidence evidence/' + result.evidence);
      } catch (error) {
        let saved = null;
        try { saved = readJsonFile(path.join(runDirs.evidence, 'connectors-after-restart.json')); } catch {}
        record.evidence.connectorsAfterRestart = { status: 'failed', evidence: 'evidence/connectors-after-restart.json', checksPassed: saved?.checksPassed ?? null, checksTotal: saved?.checksTotal ?? null, failure: truncate(saved?.failure?.message ?? saved?.failure ?? String(error?.message ?? error), 2500), screenshots: saved?.screenshots ?? {}, failedChecks: saved?.checks?.filter((check) => !check.ok)?.map((check) => ({ name: check.name, actual: truncate(JSON.stringify(check.actual ?? null), 600) })) ?? [] };
        throw new LaneError('connectors-after-restart', 'read-only connector verification after full Web restart failed: ' + truncate(String(error?.message ?? error), 900) + ' (evidence/connectors-after-restart.json, evidence/connectors-restart-*.png)');
      } finally {
        try { if (page) await page.close(); } catch {}
        try { if (browser) await browser.close(); } catch {}
      }
    });

    await step('startup-log-check', async () => {
      const logPath = path.join(runDir, WEB_LOG_PATH);
      if (!fs.existsSync(logPath)) throw new LaneError('startup-log', 'DSH Web log is missing: ' + WEB_LOG_PATH);
      const raw = fs.readFileSync(logPath, 'utf8');
      const lines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
      const signatures = [
        { name: 'error-level', re: /(^|\s)(ERROR|FATAL|TypeError|ReferenceError|SyntaxError|RangeError|Error:|unhandledRejection|Uncaught)\b/i },
        { name: 'plugin-load', re: /failed to load plugin|bundle activation rejected|plugin[^\n]*(?:failed|error|cannot|rejected)/i },
        { name: 'dependency-resolution', re: /ERR_MODULE_NOT_FOUND|ERR_PACKAGE_PATH_NOT_EXPORTED|Cannot find (?:module|package)|does not provide an export named|Failed to resolve/i },
        { name: 'registration-injection', re: /cannot resolve (?:service|plugin|module)|missing required (?:service|inject|export)|not a registered service|inject[^\n]*(?:missing|unsatisfied|not found)/i },
        { name: 'log-level', re: /\[(?:error|fatal|warn)\]/i },
      ];
      const matches = [];
      for (let index = 0; index < lines.length; index += 1) {
        const kinds = signatures.filter((signature) => signature.re.test(lines[index])).map((signature) => signature.name);
        if (kinds.length > 0) matches.push({ line: index + 1, kinds, text: redactSecrets(lines[index]).slice(0, 500) });
      }
      const inspected = runDocker(['inspect', '--format', '{{.State.Running}} {{.State.Status}}', containerName], { timeoutMs: 30000 });
      const processInfo = inspected.status === 0 ? inspected.stdout.trim() : '';
      const processRunning = processInfo.startsWith('true');
      const listening = lines.some((line) => /dsh web: listening on/i.test(line));
      const checks = { logHasListeningLine: listening, processStillRunning: processRunning, noErrorLines: matches.length === 0 };
      const failed = Object.entries(checks).filter(([, ok]) => !ok).map(([name]) => name);
      const evidence = {
        checkedAt: nowIso(),
        logFile: WEB_LOG_PATH,
        bytes: Buffer.byteLength(raw),
        lineCount: lines.length,
        redactedTail: lines.slice(-25).map((line) => redactSecrets(line).slice(0, 700)),
        signatures: signatures.map((signature) => ({ name: signature.name, pattern: String(signature.re) })),
        matches,
        process: { running: processRunning, info: processInfo || null },
        checks,
        note: 'DSH Web stdout/stderr captured in the container, scanned after install, startup and browser render; launch tokens redacted.',
      };
      writeEvidence('startup-log-check.json', JSON.stringify(evidence, null, 2) + '\n');
      record.evidence.startupLog = { logFile: WEB_LOG_PATH, lineCount: lines.length, matches: matches.length, processRunning, evidence: 'evidence/startup-log-check.json', ...checks };
      if (failed.length > 0) throw new LaneError('startup-log', `${failed.join(', ')}; ${matches.length} suspicious log line(s), first: ${matches[0]?.text ?? 'n/a'}`);
      log(`DSH Web log clean: ${lines.length} line(s), 0 error/plugin-load/dependency/registration matches, process running, listening line present`);
    });

    await step('external-runners', async () => {
      if (!launchUrl || !sessionCookieHeader) throw new LaneError('external-runners', 'restarted Web launch URL or session cookie is missing');
      let browser = null;
      let page = null;
      const restarts = [];
      try {
        browser = await launchBrowser({ executablePath: record.browser.executable, userDataDir: path.join(runDir, 'browser-external'), headless: true });
        page = await browser.newPage();
        await page.goto(launchUrl, { timeoutMs: 60000 });
        const result = await runExternalRunners(page, {
          evidenceDir: runDirs.evidence, origin: launchOrigin, cookie: sessionCookieHeader, prefix: 'external',
          controlPath: path.join(runDir, 'control'), externalStubLogPath: path.join(runDirs.logs, 'external-cli-stub.jsonl'),
          scriptPath: path.join(runDirs.config, 'stub-script.json'), stubLogPath: path.join(runDirs.logs, 'model-stub.log'), runDir,
          restart: async (name) => {
            const evidence = await restartWeb(undefined, 'external-restart-' + name + '.json');
            restarts.push({ name, file: 'evidence/external-restart-' + name + '.json', generation: evidence.generation, oldPid: evidence.oldPid, newPid: evidence.newPid, oldExit: evidence.oldExit, sameContainer: evidence.sameContainer });
            return { launchUrl, cookie: sessionCookieHeader };
          },
        });
        record.evidence.externalRunners = { status: 'passed', ...result, restarts };
        log(`external-runners: Claude Code and Codex members configured through 「由谁执行」 with local /verify/bin stubs; handoff (instructions/role/workspace), sign-in and failed-exit notices with retry, queued message delivered to the resumed session, result written back to tasks and persisted across full Web restarts; ${result.checksPassed}/${result.checksTotal} checks passed; evidence ${result.evidence}`);
      } catch (error) {
        let saved = null;
        try { saved = readJsonFile(path.join(runDirs.evidence, 'external-runners.json')); } catch {}
        record.evidence.externalRunners = { status: 'failed', evidence: 'evidence/external-runners.json', checksPassed: saved?.checksPassed ?? null, checksTotal: saved?.checksTotal ?? null, failure: truncate(saved?.failure ?? String(error?.message ?? error), 2500), screenshots: saved?.screenshots ?? {}, restarts, failedChecks: saved?.checks?.filter((check) => !check.ok)?.map((check) => ({ name: check.name, actual: truncate(JSON.stringify(check.actual ?? null), 600) })) ?? [] };
        throw new LaneError('external-runners', `real DSH Web external runner (Claude Code / Codex) verification failed: ${truncate(String(error?.message ?? error), 900)} (evidence/external-runners.json, evidence/external-*.png)`);
      } finally {
        try { if (page) await page.close(); } catch {}
        try { if (browser) await browser.close(); } catch {}
      }
    });

    await step('isolation-evidence', async () => {
      const envFile = path.join(runDirs.logs, 'container-env-isolation.json');
      const mountinfoFile = path.join(runDirs.logs, 'container-mountinfo.txt');
      const containerSelf = readJsonFile(envFile);
      const mountinfo = fs.readFileSync(mountinfoFile, 'utf8');
      const inContainer = inContainerProblems({ uid: containerSelf.uid, env: containerSelf.env, mountinfo });
      if (inContainer.length > 0) throw new LaneError('isolation', `in-container isolation evidence is invalid: ${inContainer.join('; ')}`);

      const inspected = runDocker(['inspect', containerName], { timeoutMs: 60000 });
      if (inspected.error || inspected.status !== 0) throw dockerFailure(['inspect'], inspected);
      writeEvidence('docker-inspect-final.json', inspected.stdout);
      const verdict = inspectIsolation(JSON.parse(inspected.stdout)[0], { runId, runDir, imageId, hostPort });
      if (verdict.problems.length > 0) throw new LaneError('isolation', `container isolation re-check failed before teardown: ${verdict.problems.join('; ')}`);

      record.isolation.observed = {
        dockerInspectInitial: record.isolation.observed.dockerInspectInitial,
        dockerInspectFinal: { file: 'evidence/docker-inspect-final.json', ok: true, problems: [], hostPort: verdict.hostPort, containerIp: verdict.containerIp },
        inContainer: {
          ok: true,
          problems: [],
          uid: containerSelf.uid,
          gid: containerSelf.gid,
          node: containerSelf.node,
          mountinfo: 'logs/container-mountinfo.txt',
          env: 'logs/container-env-isolation.json',
          selfCheckEvidence: 'logs/container-main.log',
        },
        checks: [
          'container name has mira-verify- prefix and this run id; ownership labels match',
          'user is 1000:1000 (non-root); container is not privileged; capabilities dropped ALL with none added',
          'no-new-privileges enabled; root filesystem read-only',
          'default bridge network only; DSH binds the container bridge IP; exactly one mapping 127.0.0.1:<ephemeral> -> 3080/tcp',
          'no host pid/ipc/uts/user namespace, no host devices or device requests, no extra binds',
          'exactly one mount: this run directory bind-mounted read-write at /verify; no docker socket or user home mounted',
          'DSH_HOME, TMPDIR, HOME, XDG_* and npm cache all resolve under /verify (env checked from inspect and from inside the container)',
          'in-container mountinfo shows read-only root and writable /verify with no docker socket or credential mountpoints',
          'HTTP: unauthenticated index rejected with 401; launch token + HttpOnly SameSite=Strict cookie yields the real DSH Web app shell',
        ],
      };
      log('isolation evidence validated: docker inspect (initial + final) and in-container env/mountinfo both pass');
    });

    await step('model-selection', async () => {
      if (!launchUrl || !sessionCookieHeader) throw new LaneError('model-selection', 'restarted Web launch URL or session cookie is missing');
      let browser = null;
      let page = null;
      try {
        browser = await launchBrowser({ executablePath: record.browser.executable, userDataDir: path.join(runDir, 'browser-model'), headless: true });
        page = await browser.newPage();
        await page.goto(launchUrl, { timeoutMs: 60000 });
        const result = await runModelSelection(page, {
          evidenceDir: runDirs.evidence, origin: launchOrigin, cookie: sessionCookieHeader, prefix: 'model',
          stubLogPath: path.join(runDirs.logs, 'model-stub.log'), dshHome: runDirs.dshHome,
          scriptPath: path.join(runDirs.config, 'stub-script.json'), runDir,
        });
        record.evidence.modelSelection = { status: 'passed', ...result, evidence: 'evidence/' + result.evidence };
        log('model-selection: real 0.3 catalog listed and member effort saved; native session menu switched model mid-stream (next step used alt model) then model+effort high mid-stream (next step used think/high); avatars/tags/task controls matched actual requests and choices survived reload; ' + result.checksPassed + '/' + result.checksTotal + ' checks passed; evidence evidence/' + result.evidence);
      } catch (error) {
        let saved = null;
        try { saved = readJsonFile(path.join(runDirs.evidence, 'model-selection.json')); } catch {}
        record.evidence.modelSelection = { status: 'failed', evidence: 'evidence/model-selection.json', checksPassed: saved?.checksPassed ?? null, checksTotal: saved?.checksTotal ?? null, failure: truncate(saved?.failure ?? String(error?.message ?? error), 2500), screenshots: saved?.screenshots ?? {}, failedChecks: saved?.checks?.filter((check) => !check.ok)?.map((check) => ({ name: check.name, actual: truncate(JSON.stringify(check.actual ?? null), 600), expected: truncate(JSON.stringify(check.expected ?? null), 300) })) ?? [] };
        throw new LaneError('model-selection', 'real UI model catalog / reasoning effort verification failed: ' + truncate(String(error?.message ?? error), 900) + ' (evidence/model-selection.json, evidence/model-*.png)');
      } finally {
        try { if (page) await page.close(); } catch {}
        try { if (browser) await browser.close(); } catch {}
      }
    });
  } catch (error) {
    record.failure ??= { step: record.currentStep ?? 'unknown', kind: error?.kind ?? 'error', message: String(error?.message ?? error) };
    log(`FAILED at ${record.failure.step} [${record.failure.kind}]: ${record.failure.message}`, 'stderr');
  } finally {
    try {
      if (imageAttempted || containerAttempted) {
        const teardown = {
          startedAt: nowIso(),
          container: { name: containerName, inspected: false, owned: false },
          image: { tag: imageTag, inspected: false, owned: false },
        };
        const containerInspect = runDocker(['inspect', containerName], { timeoutMs: 30000 });
        if (containerInspect.status === 0) {
          let container = null;
          try { container = JSON.parse(containerInspect.stdout)[0]; } catch {}
          teardown.container.inspected = true;
          teardown.container.owned = !!container && String(container.Name ?? '').replace(/^\//, '') === containerName && ownsResourceLabels(container.Config?.Labels, runId);
          if (teardown.container.owned) {
            const removed = runDocker(['rm', '-f', containerName], { timeoutMs: 120000 });
            teardown.container.removed = removed.status === 0 && !removed.error;
            if (!teardown.container.removed) teardown.container.error = truncate((removed.stderr || '') + (removed.stdout || '') || removed.error?.message);
          } else {
            teardown.container.skipped = 'ownership not proven; left untouched';
          }
        } else if (/No such (container|object)/i.test(containerInspect.stderr)) {
          teardown.container.absent = true;
        } else {
          teardown.container.error = truncate(containerInspect.stderr || containerInspect.error?.message);
        }
        const imageInspect = runDocker(['image', 'inspect', imageTag], { timeoutMs: 30000 });
        if (imageInspect.status === 0) {
          let image = null;
          try { image = JSON.parse(imageInspect.stdout)[0]; } catch {}
          teardown.image.inspected = true;
          teardown.image.owned = !!image && ownsResourceLabels(image.Config?.Labels, runId);
          if (teardown.image.owned) {
            if (teardown.container.removed || teardown.container.absent) {
              const removed = runDocker(['image', 'rm', imageTag], { timeoutMs: 120000 });
              teardown.image.removed = removed.status === 0 && !removed.error;
              if (!teardown.image.removed) teardown.image.error = truncate((removed.stderr || '') + (removed.stdout || '') || removed.error?.message);
            } else {
              teardown.image.skipped = 'owned container still exists';
            }
          } else {
            teardown.image.skipped = 'ownership not proven; left untouched';
          }
        } else if (/No such (image|object)/i.test(imageInspect.stderr)) {
          teardown.image.absent = true;
        } else {
          teardown.image.error = truncate(imageInspect.stderr || imageInspect.error?.message);
        }
        teardown.finishedAt = nowIso();
        teardown.data = 'run directory and all evidence kept (never removed by the lane)';
        record.teardown = teardown;
        log(`teardown: container=${teardown.container.removed ? 'removed' : teardown.container.absent ? 'absent' : teardown.container.skipped ?? teardown.container.error ?? 'kept'}, image=${teardown.image.removed ? 'removed' : teardown.image.absent ? 'absent' : teardown.image.skipped ?? teardown.image.error ?? 'kept'}; run data kept at ${runDir}`);
      } else {
        record.teardown = { skipped: 'no owned Docker resources were created', data: 'run directory kept' };
      }
    } catch (error) {
      record.teardown = { error: String(error?.message ?? error), data: 'run directory kept' };
    }
  }

  record.finishedAt = nowIso();
  record.durationMs = Date.now() - startedMs;
  record.currentStep = null;
  record.status = record.failure ? 'failed' : 'passed';
  persist();
  if (record.status === 'passed') {
    record.evidence.web = { ...record.evidence.web, evidence: undefined };
    log(`PASS ${runId}: DSH ${record.versions.dsh?.installed} + Node ${record.versions.container?.node} in isolated container; run record: ${recordPath}`);
    return 0;
  }
  log(`FAIL ${runId} at ${record.failure?.step} [${record.failure?.kind}]; run record: ${recordPath}`, 'stderr');
  return 1;
}

process.exitCode = await main();
