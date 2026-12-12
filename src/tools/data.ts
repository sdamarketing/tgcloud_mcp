import { randomUUID } from 'node:crypto';
import * as z from 'zod/v4';
import type { McpServer } from '@modelcontextprotocol/server';
import type { TgcloudRunner } from '../runner.js';
import { payloadSchema, previewIdSchema, projectDirSchema, runModuleSchema } from '../schemas.js';
import { dangerTool, runTool } from '../utils.js';

const PREVIEW_TTL_MS = 600_000;
const MAX_PREVIEWS = 20;

interface MigrationPreview {
  cwd: string;
  local: boolean;
  text: string;
  createdAt: number;
}

export function registerDataTools(server: McpServer, runner: TgcloudRunner) {
  const previews = new Map<string, MigrationPreview>();
  const prunePreviews = () => {
    const oldestAllowed = Date.now() - PREVIEW_TTL_MS;
    for (const [id, preview] of previews) {
      if (preview.createdAt < oldestAllowed) previews.delete(id);
    }
    while (previews.size > MAX_PREVIEWS) {
      const oldest = previews.keys().next().value;
      if (!oldest) break;
      previews.delete(oldest);
    }
  };

  server.registerTool(
    'run_handler',
    {
      title: 'Run a module without deploying',
      description:
        'Runs a handler or an endpoint on the platform using local files, without publishing them ' +
        '(tgcloud run). args is the payload (a Message for handlers/message, or the endpoint input) ' +
        'as a JSON5 object. ctx is the second argument (--ctx): the raw update for a handler, or ' +
        'initData for an endpoint. Both payloads are limited to 1 MiB.',
      inputSchema: z.object({
        project_dir: projectDirSchema,
        module: runModuleSchema,
        args: payloadSchema.describe('Handler payload or endpoint input as a JSON5 object'),
        ctx: payloadSchema.describe('Second-argument context as a JSON5 object (passed as --ctx)'),
      }),
    },
    async (args, { mcpReq: { signal } }) =>
      runTool(async () => {
        const cwd = await runner.resolveProjectDir(args.project_dir, { requireProject: true });
        return runner.withProjectLock(cwd, async () => {
          const cliArgs = ['run', args.module];
          if (args.args !== undefined) cliArgs.push(args.args);
          if (args.ctx !== undefined) cliArgs.push('--ctx', args.ctx);
          return runner.format(await runner.tgcloudOrThrow(cliArgs, { cwd, signal }));
        }, signal);
      }),
  );

  server.registerTool(
    'migrate',
    {
      title: 'Database migrations',
      description:
        'Previews and applies schema.js changes (tgcloud migrate). dry_run defaults to true and returns a preview_id. ' +
        'Applying requires dry_run: false, that preview_id and confirm: true; the dry-run is repeated and must be unchanged. ' +
        'apply defaults to "safe". apply: "yes" also applies warning drops and additionally requires allow_drops: true. ' +
        'local: true diffs against local schema.js. Preview IDs expire after 10 minutes.',
      inputSchema: z.object({
        project_dir: projectDirSchema,
        dry_run: z.boolean().optional().describe('true (default) — preview only and return a preview_id'),
        apply: z
          .enum(['safe', 'yes'])
          .optional()
          .describe('When dry_run is false: "safe" (default) → --safe; "yes" → --yes including warning drops'),
        local: z.boolean().optional().describe('Diff against local schema.js instead of the deployed one (--local)'),
        preview_id: previewIdSchema,
        allow_drops: z
          .boolean()
          .optional()
          .describe('Required allow_drops: true together with apply: "yes" and confirm: true'),
        confirm: z.boolean().optional().describe('Required confirm: true when applying a migration'),
      }),
    },
    async (args, { mcpReq: { signal } }) => {
      const local = args.local === true;
      const previewArgs = ['migrate', '--dry-run'];
      if (local) previewArgs.push('--local');
      if (args.dry_run !== false) {
        return runTool(async () => {
          const cwd = await runner.resolveProjectDir(args.project_dir, { requireProject: true });
          return runner.withProjectLock(cwd, async () => {
            const out = await runner.tgcloudOrThrow(previewArgs, { cwd, signal });
            const text = runner.format(out);
            prunePreviews();
            const id = randomUUID();
            previews.set(id, { cwd, local, text, createdAt: Date.now() });
            prunePreviews();
            return `${text}\n\npreview_id: ${id}\nReview this plan. To apply the unchanged plan, pass preview_id with dry_run: false and confirm: true.`;
          }, signal);
        });
      }
      return dangerTool(args, async () => {
        const cwd = await runner.resolveProjectDir(args.project_dir, { requireProject: true });
        return runner.withProjectLock(cwd, async () => {
          prunePreviews();
          if (!args.preview_id) throw new Error('preview_id is required: run migrate dry-run first and review the plan');
          const preview = previews.get(args.preview_id);
          if (!preview || preview.cwd !== cwd || preview.local !== local) {
            throw new Error('Unknown, expired, or mismatched preview_id; run migrate dry-run again');
          }
          const apply = args.apply ?? 'safe';
          if (apply === 'yes' && args.allow_drops !== true) {
            throw new Error('apply: "yes" can delete data; set allow_drops: true after reviewing warning drops');
          }
          const current = await runner.tgcloudOrThrow(previewArgs, { cwd, signal });
          if (runner.format(current) !== preview.text) {
            previews.delete(args.preview_id);
            throw new Error('Migration plan changed since the preview; review a new dry-run');
          }
          const out = await runner.tgcloudOrThrow(['migrate', apply === 'yes' ? '--yes' : '--safe', ...(local ? ['--local'] : [])], {
            cwd,
            signal,
          });
          for (const [id, item] of previews) {
            if (item.cwd === cwd) previews.delete(id);
          }
          return runner.format(out);
        }, signal);
      });
    },
  );
}
