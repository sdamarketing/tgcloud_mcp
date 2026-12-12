import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const project = await mkdtemp(path.join(tmpdir(), 'tgcloud-adversarial-'));
await mkdir(path.join(project, 'tgcloud'));
const log = path.join(project, 'calls.log');
const plan = path.join(project, 'plan.txt');
const pidFile = path.join(project, 'sleep.pid');
await writeFile(log, '');
await writeFile(plan, 'migration plan: add users table');
const fakeCli = path.join(root, 'tests', 'fake-cli.mjs');
const server = spawn(process.execPath, ['dist/index.js'], {
  cwd: root,
  env: {
    ...process.env,
    TGCLOUD_CLI: process.execPath,
    TGCLOUD_CLI_ARGS: fakeCli,
    TGCLOUD_CLI_ENV_ALLOWLIST: 'FAKE_CLI_LOG,FAKE_CLI_PLAN_FILE,FAKE_CLI_SLEEP_STATUS,FAKE_CLI_PID_FILE',
    TGCLOUD_TOKEN: '',
    FAKE_CLI_LOG: log,
    FAKE_CLI_PLAN_FILE: plan,
    FAKE_CLI_SLEEP_STATUS: '1',
    FAKE_CLI_PID_FILE: pidFile,
  },
  stdio: ['pipe', 'pipe', 'pipe'],
});
let buffer = '';
let nextId = 0;
const pending = new Map();
let stderr = '';
server.stdout.on('data', (chunk) => {
  buffer += chunk;
  while (buffer.includes('\n')) {
    const at = buffer.indexOf('\n');
    const line = buffer.slice(0, at);
    buffer = buffer.slice(at + 1);
    if (!line.trim()) continue;
    const message = JSON.parse(line);
    if (pending.has(message.id)) {
      pending.get(message.id).resolve(message);
      pending.delete(message.id);
    }
  }
});
server.stderr.on('data', (chunk) => { stderr += chunk; });

function request(method, params = {}) {
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (!pending.has(id)) return;
      pending.delete(id);
      reject(new Error(`timeout: ${method}; stderr: ${stderr}`));
    }, 5_000);
    pending.set(id, {
      timer,
      resolve: (message) => {
        clearTimeout(timer);
        resolve(message);
      },
    });
    server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}

function settleLocally(id, message) {
  const entry = pending.get(id);
  if (!entry) return;
  clearTimeout(entry.timer);
  pending.delete(id);
  entry.resolve(message);
}

const call = (name, args) => request('tools/call', { name, arguments: args });
const text = (response) => response.result?.content?.[0]?.text ?? response.error?.message ?? '';
const rejected = (response) => response.result?.isError === true || Boolean(response.error);
const loggedCalls = async () => (await readFile(log, 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse);
const check = (name, condition) => {
  assert.ok(condition, name);
  console.log(`  ok  ${name}`);
};

try {
  await request('initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'adversarial', version: '0' },
  });
  server.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n');

  const optionInjection = await call('push', { project_dir: project, files: ['--force'] });
  check('push rejects option injection', rejected(optionInjection));
  check('rejected push never reaches CLI', !(await loggedCalls()).some((args) => args.includes('--force')));

  const unconfirmed = await call('push', { project_dir: project, force: true });
  check('force still requires confirmation', rejected(unconfirmed));
  check('unconfirmed force never reaches CLI', !(await loggedCalls()).some((args) => args.includes('--force')));

  const unconfirmedDeploy = await call('deploy', { project_dir: project });
  check('deploy requires confirmation', rejected(unconfirmedDeploy));
  check('unconfirmed deploy never reaches CLI', !(await loggedCalls()).some((args) => args[0] === 'push'));

  const traversal = await call('add_module', { project_dir: project, target: 'lib/../../outside' });
  check('module traversal is rejected', rejected(traversal));
  check('traversal never reaches CLI', !(await loggedCalls()).some((args) => args.join(' ').includes('..')));

  const badPayload = await call('run_handler', { project_dir: project, module: 'handlers/message', args: '--force' });
  check('handler payload cannot become a CLI option', rejected(badPayload));

  const failedDiff = await call('diff', { project_dir: project });
  check('diff nonzero exit is an MCP error', rejected(failedDiff));
  check('diff failure is not reported as no changes', !text(failedDiff).includes('(no changes)'));

  const token = 'app12345:fake_adversarial_token_1234567890';
  const login = await call('login_bot', { project_dir: project, token });
  check('fake login succeeds', !rejected(login));
  check('CLI token is masked in MCP output', !text(login).includes(token) && text(login).includes('***'));

  const noPreview = await call('migrate', { project_dir: project, dry_run: false, confirm: true });
  check('migration apply requires preview_id', rejected(noPreview) && text(noPreview).includes('preview_id'));

  const preview = await call('migrate', { project_dir: project });
  const previewId = text(preview).match(/preview_id: ([0-9a-f-]{36})/)?.[1];
  check('migration dry-run returns preview_id', !rejected(preview) && Boolean(previewId));

  const safe = await call('migrate', {
    project_dir: project,
    dry_run: false,
    preview_id: previewId,
    confirm: true,
  });
  check('safe migration is the default', !rejected(safe) && text(safe).includes('applied: --safe'));

  const changingPreview = await call('migrate', { project_dir: project });
  const changingId = text(changingPreview).match(/preview_id: ([0-9a-f-]{36})/)?.[1];
  await writeFile(plan, 'migration plan: drop users table');
  const changed = await call('migrate', {
    project_dir: project,
    dry_run: false,
    preview_id: changingId,
    confirm: true,
  });
  check('changed migration plan is refused', rejected(changed) && text(changed).includes('plan changed'));

  const dangerousPreview = await call('migrate', { project_dir: project });
  const dangerousId = text(dangerousPreview).match(/preview_id: ([0-9a-f-]{36})/)?.[1];
  const drops = await call('migrate', {
    project_dir: project,
    dry_run: false,
    apply: 'yes',
    preview_id: dangerousId,
    confirm: true,
  });
  check('warning drops require allow_drops', rejected(drops) && text(drops).includes('allow_drops'));
  check('unconfirmed drops never reach CLI', !(await loggedCalls()).some((args) => args.includes('--yes')));

  const allowedDrops = await call('migrate', {
    project_dir: project,
    dry_run: false,
    apply: 'yes',
    preview_id: dangerousId,
    allow_drops: true,
    confirm: true,
  });
  check('explicitly confirmed warning drops can run', !rejected(allowedDrops) && text(allowedDrops).includes('applied: --yes'));

  const tooManyFiles = await call('push', { project_dir: project, files: Array(129).fill('handlers/message') });
  check('oversized file collections are rejected', rejected(tooManyFiles));

  await writeFile(plan, 'awake');
  const status = await call('status', { project_dir: project });
  check('valid fake CLI call still succeeds', !rejected(status) && text(status).includes('status'));

  await writeFile(plan, 'sleep');
  const requestId = nextId + 1;
  const cancelled = call('status', { project_dir: project });
  let pid = 0;
  for (let attempt = 0; attempt < 100 && !pid; attempt += 1) {
    try {
      pid = Number(await readFile(pidFile, 'utf8'));
    } catch {
      await delay(25);
    }
  }
  assert.ok(pid > 0, 'sleeping fake CLI did not start');
  const started = Date.now();
  server.stdin.write(JSON.stringify({
    jsonrpc: '2.0',
    method: 'notifications/cancelled',
    params: { requestId, reason: 'adversarial cancellation test' },
  }) + '\n');
  settleLocally(requestId, { result: { isError: true } });
  await cancelled;
  let alive = true;
  for (let attempt = 0; attempt < 120 && alive; attempt += 1) {
    try {
      process.kill(pid, 0);
      await delay(25);
    } catch {
      alive = false;
    }
  }
  check('MCP cancellation kills the running CLI process', !alive && Date.now() - started < 3_000);
  console.log('\nAdversarial E2E OK');
} finally {
  server.kill();
  await rm(project, { recursive: true, force: true });
}
