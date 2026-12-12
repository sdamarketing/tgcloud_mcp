import * as z from 'zod/v4';
import type { McpServer } from '@modelcontextprotocol/server';
import type { TgcloudRunner } from '../runner.js';
import { cliTokenSchema, moduleTargetSchema, projectDirSchema, projectNameSchema } from '../schemas.js';
import { dangerTool, runTool } from '../utils.js';

export function registerLifecycleTools(server: McpServer, runner: TgcloudRunner) {
  server.registerTool(
    'create_project',
    {
      title: 'Create a bot project',
      description:
        'Scaffolds a serverless bot with `npm create @tgcloud/bot <name>` inside parent_dir. ' +
        'Needs Node.js 18+ and the npm registry. Does not overwrite existing files. ' +
        'Project and parent paths are restricted by TGCLOUD_ALLOWED_ROOTS when configured.',
      inputSchema: z.object({
        parent_dir: projectDirSchema.describe('Absolute path of the directory that will contain the new project'),
        name: projectNameSchema,
      }),
    },
    async (args, { mcpReq: { signal } }) =>
      runTool(async () => {
        const parent = await runner.resolveProjectDir(args.parent_dir);
        const out = await runner.execOrThrow('npm', ['create', '--yes', '@tgcloud/bot', args.name], {
          cwd: parent,
          signal,
        });
        return runner.format(out);
      }),
  );

  server.registerTool(
    'init_project',
    {
      title: 'Initialize a project in place',
      description:
        'Scaffolds tgcloud into an existing directory (tgcloud init, offline): tgcloud/schema.js, ' +
        'handlers/, endpoints/, lib/, tgcloud.jsonc, AGENTS.md, docs/tgcloud-sdk.md. ' +
        'In a front-end project it detects the bundler, sets static.source, and adds an npm run deploy ' +
        'script (build, then push) without overwriting files you already have.',
      inputSchema: z.object({ project_dir: projectDirSchema }),
    },
    async (args, { mcpReq: { signal } }) =>
      runTool(async () => {
        const cwd = await runner.resolveProjectDir(args.project_dir);
        return runner.withProjectLock(cwd, async () =>
          runner.format(await runner.tgcloudOrThrow(['init'], { cwd, signal })), signal);
      }),
  );

  server.registerTool(
    'login_bot',
    {
      title: 'Link a bot to the project',
      description:
        'Runs `tgcloud login` with a CLI access token (app<id>:<secret> from @BotFather → your bot → ' +
        'Serverless → CLI Access → Access token). This is NOT the Bot API token (123456:AA…). ' +
        'The token is written to stdin with TGCLOUD_ASSUME_TTY=1 and masked in every tool result. ' +
        'Prefer TGCLOUD_TOKEN configured as a client secret: MCP clients may log tool arguments. ' +
        'NEVER show the token to the user after this call.',
      inputSchema: z.object({
        project_dir: projectDirSchema,
        token: cliTokenSchema,
      }),
    },
    async (args, { mcpReq: { signal } }) =>
      runTool(async () => {
        const cwd = await runner.resolveProjectDir(args.project_dir, { requireProject: true });
        return runner.withProjectLock(cwd, async () => {
          const out = await runner.tgcloudOrThrow(['login'], {
            cwd,
            input: `${args.token}\n`,
            env: { TGCLOUD_ASSUME_TTY: '1' },
            signal,
          });
          return runner.format(out);
        }, signal);
      }),
  );

  server.registerTool(
    'add_module',
    {
      title: 'Add a module',
      description:
        'Scaffolds a module with `tgcloud add <target>` (tgcloud/ layout). ' +
        'handlers/<type> and endpoints/<name> are flat; lib/<path> may be nested. ' +
        'Absolute paths, options, empty segments and traversal are rejected. Existing files are never overwritten.',
      inputSchema: z.object({
        project_dir: projectDirSchema,
        target: moduleTargetSchema,
      }),
    },
    async (args, { mcpReq: { signal } }) =>
      runTool(async () => {
        const cwd = await runner.resolveProjectDir(args.project_dir, { requireProject: true });
        return runner.withProjectLock(cwd, async () =>
          runner.format(await runner.tgcloudOrThrow(['add', args.target], { cwd, signal })), signal);
      }),
  );

  server.registerTool(
    'upgrade',
    {
      title: 'Upgrade a pre-0.2.0 project layout',
      description:
        'One-time move of schema.js, handlers/, and lib/ from the project root into tgcloud/ ' +
        '(tgcloud upgrade). Required before other commands on projects created before CLI 0.2.0. ' +
        'Keeps the bot link; nothing needs to be redeployed. dry_run defaults to true and only ' +
        'prints the planned moves. Applying (dry_run: false) requires confirm: true.',
      inputSchema: z.object({
        project_dir: projectDirSchema,
        dry_run: z.boolean().optional().describe('true (default) — print planned moves only (--dry-run)'),
        confirm: z.boolean().optional().describe('Required confirm: true when dry_run is false'),
      }),
    },
    async (args, { mcpReq: { signal } }) => {
      const execute = async () => {
        const cwd = await runner.resolveProjectDir(args.project_dir);
        return runner.withProjectLock(cwd, async () => {
          const cliArgs = ['upgrade'];
          if (args.dry_run !== false) cliArgs.push('--dry-run');
          return runner.format(await runner.tgcloudOrThrow(cliArgs, { cwd, signal }));
        }, signal);
      };
      return args.dry_run === false ? dangerTool(args, execute) : runTool(execute);
    },
  );
}
