import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as z from 'zod/v4';
import type { McpServer } from '@modelcontextprotocol/server';
import type { TgcloudRunner } from '../runner.js';
import { projectDirSchema, pushFilesSchema } from '../schemas.js';
import { dangerTool, runTool } from '../utils.js';

const confirm = z
  .boolean()
  .optional()
  .describe('Required confirm: true for destructive operations (the --force flag, reset, and similar)');

export function registerSyncTools(server: McpServer, runner: TgcloudRunner) {
  server.registerTool(
    'status',
    {
      title: 'Project status',
      description:
        'Shows local changes against the deployed snapshot (tgcloud status). Offline. ' +
        'Also reports stray .js files inside tgcloud/ that will not deploy, Mini App static diffs, ' +
        'and a webhook that is out of sync with the deployed handlers.',
      inputSchema: z.object({ project_dir: projectDirSchema }),
    },
    async (args, { mcpReq: { signal } }) =>
      runTool(async () => {
        const cwd = await runner.resolveProjectDir(args.project_dir, { requireProject: true });
        return runner.format(await runner.tgcloudOrThrow(['status'], { cwd, signal }));
      }),
  );

  server.registerTool(
    'diff',
    {
      title: 'Line diff',
      description: 'Line-by-line diff of the local project against the deployed snapshot (tgcloud diff). Offline.',
      inputSchema: z.object({ project_dir: projectDirSchema }),
    },
    async (args, { mcpReq: { signal } }) =>
      runTool(async () => {
        const cwd = await runner.resolveProjectDir(args.project_dir, { requireProject: true });
        const out = await runner.tgcloudOrThrow(['diff'], { cwd, signal });
        return out.stdout.trim() || '(no changes)';
      }),
  );

  server.registerTool(
    'push',
    {
      title: 'Deploy to the cloud',
      description:
        'Uploads changed modules in one atomic batch (tgcloud push). Without files, mirrors the ' +
        'whole local module set (deletions included) and, when tgcloud.jsonc names static.source, ' +
        'uploads that build folder exactly as it is on disk. push never runs the bundler — after ' +
        'front-end edits call deploy, or the previous build goes live. A targeted push never deletes ' +
        'other modules and leaves static files untouched unless the target is the build folder. ' +
        'push does not migrate the database; it only prints pending schema changes. Adding or ' +
        'removing a handler can leave the webhook out of sync — follow with webhook_sync. ' +
        'force=true skips the revision check and requires confirm: true. File targets must be safe relative paths.',
      inputSchema: z.object({
        project_dir: projectDirSchema,
        files: pushFilesSchema,
        force: z.boolean().optional().describe('Pass --force (dangerous, requires confirm: true)'),
        confirm,
      }),
    },
    async (args, { mcpReq: { signal } }) => {
      const execute = async () => {
        const cwd = await runner.resolveProjectDir(args.project_dir, { requireProject: true });
        return runner.withProjectLock(cwd, async () => {
          const cliArgs = ['push'];
          if (args.files?.length) cliArgs.push(...args.files);
          if (args.force) cliArgs.push('--force');
          return runner.format(await runner.tgcloudOrThrow(cliArgs, { cwd, signal }));
        }, signal);
      };
      return args.force ? dangerTool(args, execute) : runTool(execute);
    },
  );

  server.registerTool(
    'pull',
    {
      title: 'Pull from the cloud',
      description:
        'Makes the local project match the cloud: updates the snapshot and working files (tgcloud pull). ' +
        'Does not write the Mini App build folder. Mutating operations on the same project are serialized.',
      inputSchema: z.object({ project_dir: projectDirSchema }),
    },
    async (args, { mcpReq: { signal } }) =>
      runTool(async () => {
        const cwd = await runner.resolveProjectDir(args.project_dir, { requireProject: true });
        return runner.withProjectLock(cwd, async () =>
          runner.format(await runner.tgcloudOrThrow(['pull'], { cwd, signal })), signal);
      }),
  );

  server.registerTool(
    'fetch',
    {
      title: 'Refresh the cloud snapshot',
      description:
        'Updates the local snapshot of what is deployed without touching working files (tgcloud fetch). ' +
        'Use it before resolving a revision conflict.',
      inputSchema: z.object({ project_dir: projectDirSchema }),
    },
    async (args, { mcpReq: { signal } }) =>
      runTool(async () => {
        const cwd = await runner.resolveProjectDir(args.project_dir, { requireProject: true });
        return runner.withProjectLock(cwd, async () =>
          runner.format(await runner.tgcloudOrThrow(['fetch'], { cwd, signal })), signal);
      }),
  );

  server.registerTool(
    'reset',
    {
      title: 'Discard local changes',
      description:
        'DESTRUCTIVE: discards local module edits and restores the working tree from the last known ' +
        'cloud snapshot (tgcloud reset). Does not touch the Mini App build folder. Requires confirm: true.',
      inputSchema: z.object({ project_dir: projectDirSchema, confirm }),
    },
    async (args, { mcpReq: { signal } }) =>
      dangerTool(args, async () => {
        const cwd = await runner.resolveProjectDir(args.project_dir, { requireProject: true });
        return runner.withProjectLock(cwd, async () =>
          runner.format(await runner.tgcloudOrThrow(['reset'], { cwd, input: 'y\n', signal })), signal);
      }),
  );

  server.registerTool(
    'deploy',
    {
      title: 'Build the Mini App and push',
      description:
        'Runs `npm run build` when package.json has a build script, then `tgcloud push`. ' +
        'Build scripts are project code and must be trusted. They receive a restricted environment without TGCLOUD_TOKEN. ' +
        'Use this after front-end edits: a plain push uploads static.source as it sits on disk. ' +
        'Does not migrate the database and never passes --force. skip_build=true pushes without building. ' +
        'Every deploy requires confirm: true because it can execute project build scripts.',
      inputSchema: z.object({
        project_dir: projectDirSchema,
        skip_build: z.boolean().optional().describe('true — skip npm run build and only push'),
        confirm,
      }),
    },
    async (args, { mcpReq: { signal } }) =>
      dangerTool(args, async () => {
        const cwd = await runner.resolveProjectDir(args.project_dir, { requireProject: true });
        return runner.withProjectLock(cwd, async () => {
          const sections: string[] = [];
          if (args.skip_build !== true) {
            const script = await readBuildScript(cwd);
            if (script) {
              const build = await runner.exec('npm', ['run', 'build'], {
                cwd,
                timeoutMs: Math.max(runner.timeoutMs, 300_000),
                signal,
              });
              sections.push(`--- npm run build ---\n${runner.format(build)}`);
              if (build.code !== 0) {
                throw new Error(`npm run build failed; push was not run.\n${runner.format(build)}`);
              }
            } else {
              sections.push('--- npm run build ---\n(no build script in package.json; skipped)');
            }
          }
          const pushed = await runner.tgcloudOrThrow(['push'], { cwd, signal });
          sections.push(`--- tgcloud push ---\n${runner.format(pushed)}`);
          return sections.join('\n\n');
        }, signal);
      }),
  );
}

async function readBuildScript(dir: string): Promise<string | null> {
  let raw: string;
  try {
    raw = await readFile(join(dir, 'package.json'), 'utf8');
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(`Cannot read package.json: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
  let pkg: { scripts?: { build?: unknown } | null } | null;
  try {
    pkg = JSON.parse(raw) as { scripts?: { build?: unknown } | null } | null;
  } catch (cause) {
    throw new Error(`Invalid package.json; push was not run: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
  const build = pkg?.scripts?.build;
  return typeof build === 'string' && build.trim() ? build : null;
}
