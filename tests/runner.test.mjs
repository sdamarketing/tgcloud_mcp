import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { TgcloudError, TgcloudRunner } from '../dist/runner.js';

const node = process.execPath;
const cwd = process.cwd();

function config(overrides = {}) {
  return {
    command: node,
    commandArgs: [],
    timeoutMs: 1_000,
    maxOutputBytes: 1_024,
    maxConcurrent: 2,
    allowedRoots: [],
    cliEnvAllowlist: [],
    ...overrides,
  };
}

test('exec gets a restricted environment; CLI gets only its explicit secrets', async () => {
  const previous = {
    token: process.env.TGCLOUD_TOKEN,
    unrelated: process.env.AUDIT_UNRELATED_SECRET,
    cliOnly: process.env.AUDIT_CLI_ONLY,
  };
  process.env.TGCLOUD_TOKEN = 'app12345:fake_test_token';
  process.env.AUDIT_UNRELATED_SECRET = 'fake-unrelated';
  process.env.AUDIT_CLI_ONLY = 'fake-cli-only';
  try {
    const runner = new TgcloudRunner(config({ cliEnvAllowlist: ['AUDIT_CLI_ONLY'] }));
    const script = 'console.log(JSON.stringify({token:!!process.env.TGCLOUD_TOKEN,unrelated:!!process.env.AUDIT_UNRELATED_SECRET,cliOnly:!!process.env.AUDIT_CLI_ONLY,path:!!process.env.PATH}))';
    const exec = await runner.exec(node, ['-e', script], { cwd });
    assert.deepEqual(JSON.parse(exec.stdout), { token: false, unrelated: false, cliOnly: false, path: true });
    const cli = await runner.tgcloud(['-e', script], { cwd });
    assert.deepEqual(JSON.parse(cli.stdout), { token: true, unrelated: false, cliOnly: true, path: true });
  } finally {
    for (const [name, value] of Object.entries({ TGCLOUD_TOKEN: previous.token, AUDIT_UNRELATED_SECRET: previous.unrelated, AUDIT_CLI_ONLY: previous.cliOnly })) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test('stdout and stderr are bounded with a truncation marker', async () => {
  const runner = new TgcloudRunner(config());
  const out = await runner.exec(node, ['-e', 'process.stdout.write("a".repeat(5000));process.stderr.write("b".repeat(5000))'], { cwd });
  assert.equal(out.stdoutTruncated, true);
  assert.equal(out.stderrTruncated, true);
  assert.equal(out.stdoutBytes, 5_000);
  assert.equal(out.stderrBytes, 5_000);
  assert.match(out.stdout, /bytes truncated/);
  assert.match(out.stderr, /bytes truncated/);
  assert.ok(out.stdout.length < 1_200);
  assert.ok(out.stderr.length < 1_200);
});

test('nonzero commands throw TgcloudError', async () => {
  const runner = new TgcloudRunner(config());
  await assert.rejects(
    runner.tgcloudOrThrow(['-e', 'console.error("failed");process.exit(7)'], { cwd }),
    (error) => error instanceof TgcloudError && error.code === 7 && error.stderr.includes('failed'),
  );
});

test('an early stdin close rejects without crashing the host', async () => {
  const runner = new TgcloudRunner(config());
  await assert.rejects(
    runner.exec(node, ['-e', 'process.stdin.destroy();setTimeout(()=>process.exit(0),50)'], {
      cwd,
      input: 'x'.repeat(4 * 1024 * 1024),
    }),
    /stdin|EPIPE|closed/i,
  );
});

test('abort cancels the running command', async () => {
  const runner = new TgcloudRunner(config());
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 50);
  try {
    await assert.rejects(
      runner.exec(node, ['-e', 'setTimeout(()=>{},10000)'], { cwd, signal: controller.signal }),
      { name: 'AbortError' },
    );
  } finally {
    clearTimeout(timer);
  }
});

test('timeout kills the whole POSIX process group', { skip: process.platform === 'win32' }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tgcloud-timeout-'));
  const marker = path.join(dir, 'survived');
  const runner = new TgcloudRunner(config({ timeoutMs: 50 }));
  const parent = 'const{spawn}=require("node:child_process");spawn(process.execPath,["-e","setTimeout(()=>require(\\\"node:fs\\\").writeFileSync(process.env.TGCLOUD_TEST_MARKER,\\\"alive\\\"),150)"],{stdio:"ignore"});setTimeout(()=>{},10000)';
  try {
    await assert.rejects(runner.exec(node, ['-e', parent], { cwd, env: { TGCLOUD_TEST_MARKER: marker } }), /timed out/);
    await delay(300);
    assert.equal(existsSync(marker), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('project mutations are serialized', async () => {
  const runner = new TgcloudRunner(config());
  let active = 0;
  let maximum = 0;
  await Promise.all(Array.from({ length: 6 }, () => runner.withProjectLock('/same/project', async () => {
    active += 1;
    maximum = Math.max(maximum, active);
    await delay(20);
    active -= 1;
  })));
  assert.equal(maximum, 1);
});

test('global process limiter bounds concurrent commands', async () => {
  const runner = new TgcloudRunner(config({ maxConcurrent: 2 }));
  const started = Date.now();
  await Promise.all(Array.from({ length: 4 }, () => runner.exec(node, ['-e', 'setTimeout(()=>{},120)'], { cwd })));
  assert.ok(Date.now() - started >= 200, 'four commands should take at least two batches');
});

test('allowed roots and real project layout are enforced', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tgcloud-roots-'));
  const allowed = path.join(dir, 'allowed');
  const outside = path.join(dir, 'outside');
  await mkdir(path.join(allowed, 'tgcloud'), { recursive: true });
  await mkdir(outside);
  const runner = new TgcloudRunner(config({ allowedRoots: [allowed] }));
  try {
    assert.equal(await runner.resolveProjectDir(allowed, { requireProject: true }), allowed);
    await assert.rejects(runner.resolveProjectDir(outside), /ALLOWED_ROOTS/);
    if (process.platform !== 'win32') {
      const link = path.join(allowed, 'link');
      await symlink(outside, link, 'dir');
      await assert.rejects(runner.resolveProjectDir(link), /ALLOWED_ROOTS/);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('default CLI resolution executes the local package directly', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tgcloud-local-cli-'));
  const packageDir = path.join(dir, 'node_modules', '@tgcloud', 'cli');
  await mkdir(packageDir, { recursive: true });
  await writeFile(path.join(packageDir, 'package.json'), JSON.stringify({ bin: { tgcloud: 'cli.js' } }));
  await writeFile(path.join(packageDir, 'cli.js'), 'console.log(JSON.stringify({local:true,args:process.argv.slice(2)}));');
  const runner = new TgcloudRunner(config({ command: '/must/not/be/used', preferLocalCli: true }));
  try {
    const out = await runner.tgcloud(['status'], { cwd: dir });
    assert.deepEqual(JSON.parse(out.stdout), { local: true, args: ['status'] });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
