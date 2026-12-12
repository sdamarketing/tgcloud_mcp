import { delimiter, resolve } from 'node:path';

export interface TgcloudMcpConfig {
  command: string;
  commandArgs: string[];
  timeoutMs: number;
  maxOutputBytes: number;
  maxConcurrent: number;
  allowedRoots: string[];
  cliEnvAllowlist: string[];
  preferLocalCli: boolean;
  logMetrics: boolean;
}

function integerEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function environmentNames(raw: string | undefined): string[] {
  if (!raw) return [];
  const names = raw.split(',').map((value) => value.trim()).filter(Boolean);
  if (names.length > 64 || names.some((name) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))) {
    throw new Error('TGCLOUD_CLI_ENV_ALLOWLIST must be a comma-separated list of environment variable names');
  }
  return [...new Set(names)];
}

export function loadConfig(): TgcloudMcpConfig {
  const rawArgs = process.env.TGCLOUD_CLI_ARGS ?? 'tgcloud';
  if (rawArgs.length > 4096) throw new Error('TGCLOUD_CLI_ARGS is too long');
  const commandArgs = rawArgs.split(' ').map((value) => value.trim()).filter(Boolean);
  if (commandArgs.length > 64) throw new Error('TGCLOUD_CLI_ARGS contains too many arguments');
  return {
    command: process.env.TGCLOUD_CLI ?? 'npx',
    commandArgs,
    timeoutMs: integerEnv('TGCLOUD_TIMEOUT_MS', 120_000, 1_000, 3_600_000),
    maxOutputBytes: integerEnv('TGCLOUD_MAX_OUTPUT_BYTES', 262_144, 1_024, 10_485_760),
    maxConcurrent: integerEnv('TGCLOUD_MAX_CONCURRENCY', 4, 1, 32),
    allowedRoots: (process.env.TGCLOUD_ALLOWED_ROOTS ?? '')
      .split(delimiter)
      .map((value) => value.trim())
      .filter(Boolean)
      .map((value) => resolve(value)),
    cliEnvAllowlist: environmentNames(process.env.TGCLOUD_CLI_ENV_ALLOWLIST),
    preferLocalCli: process.env.TGCLOUD_CLI === undefined && process.env.TGCLOUD_CLI_ARGS === undefined,
    logMetrics: process.env.TGCLOUD_LOG_METRICS === '1',
  };
}
