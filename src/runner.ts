import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { TgcloudMcpConfig } from './config.js';

const BASE_ENV_ALLOWLIST = new Set(
  [
    'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LANGUAGE', 'LC_ALL', 'LC_CTYPE',
    'LC_MESSAGES', 'TZ', 'TMPDIR', 'TEMP', 'TMP', 'TERM', 'NO_COLOR', 'COLORTERM', 'FORCE_COLOR',
    'CI', 'SystemRoot', 'SYSTEMROOT', 'ComSpec', 'COMSPEC', 'PATHEXT', 'WINDIR', 'APPDATA',
    'LOCALAPPDATA', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'PROGRAMFILES', 'PROGRAMDATA',
    'PROCESSOR_ARCHITECTURE', 'OS', 'NODE_USE_ENV_PROXY', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE',
    'SSL_CERT_DIR', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'npm_config_registry',
    'npm_config_cache', 'npm_config_proxy', 'npm_config_https_proxy', 'npm_config_noproxy',
    'npm_config_strict_ssl', 'npm_config_cafile', 'npm_config_userconfig', 'npm_config_globalconfig',
  ].map((name) => name.toLowerCase()),
);

function abortError(): Error {
  const error = new Error('Command cancelled');
  error.name = 'AbortError';
  return error;
}

class OutputBuffer {
  private chunks: Buffer[] = [];
  private bufferedBytes = 0;
  private totalBytes = 0;
  private head: Buffer | null = null;
  private tailChunks: Buffer[] = [];
  private tailBytes = 0;
  private readonly headLimit: number;
  private readonly tailLimit: number;

  constructor(limit: number) {
    this.headLimit = Math.floor(limit / 2);
    this.tailLimit = limit - this.headLimit;
  }

  get truncated(): boolean {
    return this.head !== null;
  }

  get bytes(): number {
    return this.totalBytes;
  }

  push(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.totalBytes += chunk.length;
    if (this.head === null && this.bufferedBytes + chunk.length <= this.headLimit + this.tailLimit) {
      this.chunks.push(chunk);
      this.bufferedBytes += chunk.length;
      return;
    }
    if (this.head === null) {
      const combined = Buffer.concat([...this.chunks, chunk], this.bufferedBytes + chunk.length);
      this.head = combined.subarray(0, this.headLimit);
      this.chunks = [];
      this.bufferedBytes = 0;
      this.appendTail(combined);
      return;
    }
    this.appendTail(chunk);
  }

  private appendTail(chunk: Buffer): void {
    this.tailChunks.push(chunk);
    this.tailBytes += chunk.length;
    while (this.tailBytes > this.tailLimit && this.tailChunks.length > 0) {
      const excess = this.tailBytes - this.tailLimit;
      const first = this.tailChunks[0];
      if (first.length <= excess) {
        this.tailChunks.shift();
        this.tailBytes -= first.length;
      } else {
        this.tailChunks[0] = first.subarray(excess);
        this.tailBytes -= excess;
      }
    }
  }

  toString(): string {
    if (this.head === null) return Buffer.concat(this.chunks, this.bufferedBytes).toString('utf8');
    const tail = Buffer.concat(this.tailChunks, this.tailBytes);
    const omitted = Math.max(0, this.totalBytes - this.head.length - tail.length);
    return `${this.head.toString('utf8')}\n...[${omitted} bytes truncated]...\n${tail.toString('utf8')}`;
  }
}

type Release = () => void;

interface Waiter {
  signal?: AbortSignal;
  resolve: (release: Release) => void;
  reject: (error: Error) => void;
  onAbort: () => void;
}

class Semaphore {
  private active = 0;
  private readonly waiting: Waiter[] = [];

  constructor(private readonly limit: number) {}

  get idle(): boolean {
    return this.active === 0 && this.waiting.length === 0;
  }

  acquire(signal?: AbortSignal): Promise<Release> {
    if (signal?.aborted) return Promise.reject(abortError());
    return new Promise((resolvePromise, rejectPromise) => {
      const waiter: Waiter = {
        signal,
        resolve: resolvePromise,
        reject: rejectPromise,
        onAbort: () => {
          const index = this.waiting.indexOf(waiter);
          if (index >= 0) this.waiting.splice(index, 1);
          rejectPromise(abortError());
          this.drain();
        },
      };
      this.waiting.push(waiter);
      signal?.addEventListener('abort', waiter.onAbort, { once: true });
      this.drain();
    });
  }

  private drain(): void {
    while (this.active < this.limit && this.waiting.length > 0) {
      const waiter = this.waiting.shift()!;
      waiter.signal?.removeEventListener('abort', waiter.onAbort);
      if (waiter.signal?.aborted) {
        waiter.reject(abortError());
        continue;
      }
      this.active += 1;
      let released = false;
      waiter.resolve(() => {
        if (released) return;
        released = true;
        this.active -= 1;
        this.drain();
      });
    }
  }
}

function terminateProcessTree(child: ChildProcessWithoutNullStreams): void {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    killer.on('error', () => {
      try { child.kill('SIGKILL'); } catch { /* process already exited */ }
    });
    killer.unref();
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    try { child.kill('SIGKILL'); } catch { /* process already exited */ }
  }
}

function isWithin(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export class TgcloudError extends Error {
  constructor(
    message: string,
    public readonly code: number | null,
    public readonly stderr: string,
  ) {
    super(message);
    this.name = 'TgcloudError';
  }
}

export interface RunOptions {
  cwd: string;
  input?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface RunOutput {
  code: number;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  stdoutBytes: number;
  stderrBytes: number;
  durationMs: number;
}

export class TgcloudRunner {
  private readonly processLimiter: Semaphore;
  private readonly projectLocks = new Map<string, Semaphore>();
  private readonly localCliCache = new Map<string, { mtimeMs: number; path: string }>();

  constructor(private readonly config: TgcloudMcpConfig) {
    this.processLimiter = new Semaphore(config.maxConcurrent ?? 4);
  }

  get timeoutMs(): number {
    return this.config.timeoutMs;
  }

  async resolveProjectDir(dir: string, options: { requireProject?: boolean } = {}): Promise<string> {
    if (!isAbsolute(dir)) throw new Error(`project_dir must be an absolute path, got: ${dir}`);
    let resolved: string;
    try {
      resolved = await realpath(dir);
      const info = await stat(resolved);
      if (!info.isDirectory()) throw new Error(`Not a directory: ${resolved}`);
    } catch (cause) {
      if (cause instanceof Error && cause.message.startsWith('Not a directory:')) throw cause;
      throw new Error(`Directory does not exist or is not accessible: ${dir}`);
    }
    for (const root of this.config.allowedRoots ?? []) {
      let allowed: string;
      try {
        allowed = await realpath(root);
      } catch {
        throw new Error(`Allowed root does not exist or is not accessible: ${root}`);
      }
      if (isWithin(allowed, resolved)) {
        if (options.requireProject) await this.assertProjectLayout(resolved);
        return resolved;
      }
    }
    if ((this.config.allowedRoots ?? []).length > 0) {
      throw new Error(`project_dir is outside TGCLOUD_ALLOWED_ROOTS: ${resolved}`);
    }
    if (options.requireProject) await this.assertProjectLayout(resolved);
    return resolved;
  }

  private async assertProjectLayout(dir: string): Promise<void> {
    try {
      if (!(await stat(join(dir, 'tgcloud'))).isDirectory()) throw new Error();
    } catch {
      throw new Error(`Not a tgcloud project (missing tgcloud/ directory): ${dir}`);
    }
  }

  async withProjectLock<T>(cwd: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    let lock = this.projectLocks.get(cwd);
    if (!lock) {
      lock = new Semaphore(1);
      this.projectLocks.set(cwd, lock);
    }
    let release: Release;
    try {
      release = await lock.acquire(signal);
    } catch (cause) {
      if (lock.idle) this.projectLocks.delete(cwd);
      throw cause;
    }
    try {
      return await fn();
    } finally {
      release();
      if (lock.idle) this.projectLocks.delete(cwd);
    }
  }

  exec(command: string, args: string[], opts: RunOptions): Promise<RunOutput> {
    return this.spawn(command, args, opts, false);
  }

  async tgcloud(args: string[], opts: RunOptions): Promise<RunOutput> {
    if (this.config.preferLocalCli) {
      const local = await this.resolveLocalCli(opts.cwd);
      if (local) return this.spawn(process.execPath, [local, ...args], opts, true);
      return this.spawn('npx', ['--no-install', 'tgcloud', ...args], opts, true);
    }
    return this.spawn(this.config.command, [...this.config.commandArgs, ...args], opts, true);
  }

  private async resolveLocalCli(cwd: string): Promise<string | null> {
    const packageDir = join(cwd, 'node_modules', '@tgcloud', 'cli');
    const packageJson = join(packageDir, 'package.json');
    let packageStat;
    try {
      packageStat = await stat(packageJson);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw new Error(`Cannot inspect local @tgcloud/cli: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
    const cached = this.localCliCache.get(cwd);
    if (cached?.mtimeMs === packageStat.mtimeMs) return cached.path;
    let bin: unknown;
    try {
      const pkg = JSON.parse(await readFile(packageJson, 'utf8')) as { bin?: unknown };
      bin = typeof pkg.bin === 'string'
        ? pkg.bin
        : typeof pkg.bin === 'object' && pkg.bin !== null
          ? (pkg.bin as Record<string, unknown>).tgcloud
          : null;
    } catch (cause) {
      throw new Error(`Invalid local @tgcloud/cli package.json: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
    if (typeof bin !== 'string' || !bin) throw new Error('Local @tgcloud/cli does not declare a tgcloud binary');
    try {
      const realPackageDir = await realpath(packageDir);
      const executable = await realpath(join(realPackageDir, bin));
      if (!isWithin(realPackageDir, executable) || !(await stat(executable)).isFile()) {
        throw new Error('Local @tgcloud/cli binary points outside its package');
      }
      this.localCliCache.set(cwd, { mtimeMs: packageStat.mtimeMs, path: executable });
      return executable;
    } catch (cause) {
      throw new Error(`Cannot resolve local @tgcloud/cli binary: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }

  async execOrThrow(command: string, args: string[], opts: RunOptions): Promise<RunOutput> {
    const out = await this.exec(command, args, opts);
    this.assertSuccess(command, out);
    return out;
  }

  async tgcloudOrThrow(args: string[], opts: RunOptions): Promise<RunOutput> {
    const out = await this.tgcloud(args, opts);
    this.assertSuccess('tgcloud', out);
    return out;
  }

  private assertSuccess(command: string, out: RunOutput): void {
    if (out.code === 0) return;
    const text = [out.stdout, out.stderr].filter(Boolean).join('\n').trim();
    throw new TgcloudError(`${command} exited with code ${out.code}:\n${text}`, out.code, out.stderr);
  }

  private logMetric(
    command: string,
    started: number,
    outcome: string,
    stdout: OutputBuffer,
    stderr: OutputBuffer,
  ): void {
    if (!this.config.logMetrics) return;
    const metric = {
      event: 'command_finished',
      command,
      outcome,
      durationMs: Date.now() - started,
      stdoutBytes: stdout.bytes,
      stderrBytes: stderr.bytes,
      stdoutTruncated: stdout.truncated,
      stderrTruncated: stderr.truncated,
    };
    process.stderr.write(`tgcloud-mcp metrics ${JSON.stringify(metric)}\n`);
  }

  private environment(extra: Record<string, string> | undefined, cli: boolean): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const [name, value] of Object.entries(process.env)) {
      if (BASE_ENV_ALLOWLIST.has(name.toLowerCase())) env[name] = value;
    }
    if (cli) {
      for (const name of this.config.cliEnvAllowlist ?? []) {
        const value = process.env[name];
        if (value !== undefined) env[name] = value;
      }
      if (process.env.TGCLOUD_TOKEN) env.TGCLOUD_TOKEN = process.env.TGCLOUD_TOKEN;
    }
    return { ...env, ...extra };
  }

  private async spawn(
    command: string,
    args: string[],
    opts: RunOptions,
    cli: boolean,
  ): Promise<RunOutput> {
    const release = await this.processLimiter.acquire(opts.signal);
    try {
      return await this.spawnChild(command, args, opts, cli);
    } finally {
      release();
    }
  }

  private spawnChild(
    command: string,
    args: string[],
    opts: RunOptions,
    cli: boolean,
  ): Promise<RunOutput> {
    const timeoutMs = Math.max(1, Math.min(opts.timeoutMs ?? this.config.timeoutMs, 2_147_483_647));
    return new Promise((resolvePromise, rejectPromise) => {
      const started = Date.now();
      let child: ChildProcessWithoutNullStreams;
      try {
        child = spawn(command, args, {
          cwd: opts.cwd,
          env: this.environment(opts.env, cli),
          stdio: ['pipe', 'pipe', 'pipe'],
          detached: process.platform !== 'win32',
        });
      } catch (cause) {
        rejectPromise(new Error(`Failed to start ${command}: ${cause instanceof Error ? cause.message : String(cause)}`));
        return;
      }
      const stdout = new OutputBuffer(this.config.maxOutputBytes ?? 262_144);
      const stderr = new OutputBuffer(this.config.maxOutputBytes ?? 262_144);
      let settled = false;
      let timedOut = false;
      let aborted = false;
      let killFallback: NodeJS.Timeout | undefined;

      const cleanup = () => {
        clearTimeout(timer);
        if (killFallback) clearTimeout(killFallback);
        opts.signal?.removeEventListener('abort', onAbort);
      };
      const fail = (error: Error, kill = false) => {
        if (settled) return;
        settled = true;
        if (kill) terminateProcessTree(child);
        cleanup();
        this.logMetric(command, started, aborted ? 'aborted' : timedOut ? 'timeout' : 'error', stdout, stderr);
        rejectPromise(error);
      };
      const onAbort = () => {
        if (settled) return;
        aborted = true;
        clearTimeout(timer);
        if (killFallback) clearTimeout(killFallback);
        terminateProcessTree(child);
        killFallback = setTimeout(() => {
          child.stdout.destroy();
          child.stderr.destroy();
          fail(abortError());
        }, 1_000);
      };
      const timer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        terminateProcessTree(child);
        killFallback = setTimeout(() => {
          child.stdout.destroy();
          child.stderr.destroy();
          fail(new Error(`Command timed out after ${timeoutMs} ms`));
        }, 1_000);
      }, timeoutMs);

      child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
      child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
      child.stdin.on('error', (cause) => {
        if (aborted || timedOut) return;
        fail(new Error(`Failed to write to ${command} stdin: ${cause.message}`), true);
      });
      child.on('error', (cause) => {
        if (aborted) return fail(abortError());
        if (timedOut) return fail(new Error(`Command timed out after ${timeoutMs} ms`));
        fail(new Error(`Failed to start ${command}: ${cause.message}`));
      });
      child.on('close', (code) => {
        if (settled) return;
        if (aborted) return fail(abortError());
        if (timedOut) return fail(new Error(`Command timed out after ${timeoutMs} ms`));
        settled = true;
        cleanup();
        this.logMetric(command, started, code === 0 ? 'success' : 'exit', stdout, stderr);
        resolvePromise({
          code: code ?? -1,
          stdout: stdout.toString(),
          stderr: stderr.toString(),
          stdoutTruncated: stdout.truncated,
          stderrTruncated: stderr.truncated,
          stdoutBytes: stdout.bytes,
          stderrBytes: stderr.bytes,
          durationMs: Date.now() - started,
        });
      });
      opts.signal?.addEventListener('abort', onAbort, { once: true });
      if (opts.signal?.aborted) {
        onAbort();
        return;
      }
      try {
        if (opts.input !== undefined) child.stdin.write(opts.input);
        child.stdin.end();
      } catch (cause) {
        fail(new Error(`Failed to write to ${command} stdin: ${cause instanceof Error ? cause.message : String(cause)}`), true);
      }
    });
  }

  format(out: RunOutput): string {
    const parts = [`exit code: ${out.code}`];
    if (out.stdout.trim()) parts.push(`--- stdout ---\n${out.stdout.trim()}`);
    if (out.stderr.trim()) parts.push(`--- stderr ---\n${out.stderr.trim()}`);
    return parts.join('\n');
  }
}
