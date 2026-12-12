import * as z from 'zod/v4';

const PATH_MAX = 4096;
const MODULE_PATH_MAX = 512;
export const PAYLOAD_MAX = 1_048_576;

const hasControlCharacters = (value: string) => /[\x00-\x1f\x7f]/.test(value);

export const projectDirSchema = z
  .string()
  .max(PATH_MAX)
  .refine((value) => !hasControlCharacters(value), 'Path must not contain control characters')
  .describe('Absolute path to a tgcloud project directory');

export const projectNameSchema = z
  .string()
  .max(100)
  .regex(/^[a-z0-9][a-z0-9._-]*$/i, 'Project name: letters, digits, dots, hyphens, underscores')
  .describe('New project directory name, for example my-bot');

export const cliTokenSchema = z
  .string()
  .max(512)
  .regex(/^app\d+:[A-Za-z0-9_-]+$/, 'Expected a CLI access token of the form app<id>:<secret>')
  .describe('CLI access token from @BotFather (Serverless → CLI Access), form app<id>:<secret>');

export function isSafeRelativePath(value: string): boolean {
  if (
    !value ||
    value !== value.trim() ||
    hasControlCharacters(value) ||
    value.startsWith('-') ||
    value.startsWith('/') ||
    value.startsWith('\\') ||
    /^[a-z]:/i.test(value)
  ) {
    return false;
  }
  return value
    .replaceAll('\\', '/')
    .split('/')
    .every((segment) => segment !== '.' && segment !== '..');
}

function isValidModuleTarget(value: string, allowLib: boolean): boolean {
  if (!isSafeRelativePath(value) || value.includes('\\')) return false;
  const segments = value.split('/');
  if (segments.some((segment) => !/^[a-z0-9._-]+$/i.test(segment))) return false;
  const [kind, ...rest] = segments;
  if (kind === 'lib') return allowLib && rest.length > 0;
  if ((kind !== 'handlers' && kind !== 'endpoints') || rest.length !== 1) return false;
  if (kind === 'endpoints' && !/^[a-z_]/i.test(rest[0])) return false;
  return true;
}

export const moduleTargetSchema = z
  .string()
  .max(MODULE_PATH_MAX)
  .refine(
    (value) => isValidModuleTarget(value, true),
    'target: handlers/<type>, endpoints/<identifier>, or lib/<path>; no traversal or empty segments',
  )
  .describe('Module path, for example handlers/callback_query, endpoints/getProfile, or lib/cart');

export const runModuleSchema = z
  .string()
  .max(MODULE_PATH_MAX)
  .refine(
    (value) => isValidModuleTarget(value, false) && !value.startsWith('lib/'),
    'module: handlers/<type> or endpoints/<identifier>; no traversal or empty segments',
  )
  .describe('Module path, for example handlers/message or endpoints/getProfile');

export const pushFilesSchema = z
  .array(
    z
      .string()
      .max(MODULE_PATH_MAX)
      .refine(isSafeRelativePath, 'Expected a safe relative path without options or traversal'),
  )
  .max(128)
  .optional()
  .describe('Specific files or directories to deploy; omit to deploy every change');

export const payloadSchema = z
  .string()
  .max(PAYLOAD_MAX)
  .refine((value) => {
    const trimmed = value.trim();
    return trimmed.startsWith('{') && trimmed.endsWith('}');
  }, 'Expected a JSON5 object')
  .optional();

export const previewIdSchema = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)
  .optional()
  .describe('preview_id returned by a recent migrate dry-run');
