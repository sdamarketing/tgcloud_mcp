#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const run = (cmd, args) => {
  console.log(`$ ${cmd} ${args.join(' ')}`);
  execFileSync(cmd, args, { cwd: root, stdio: 'inherit' });
};
const capture = (cmd, args) => execFileSync(cmd, args, { cwd: root, encoding: 'utf8' }).trim();
const identity = (url) => String(url)
  .trim()
  .replace(/^git\+/, '')
  .replace(/^git@([^:]+):/, 'https://$1/')
  .replace(/^ssh:\/\/git@([^/]+)\//, 'https://$1/')
  .replace(/\.git$/, '')
  .replace(/\/$/, '');

if (!existsSync(path.join(root, '.git'))) {
  console.log('Эта копия установлена из npm. Обновление:');
  console.log('  npm install -g tgcloud-mcp@latest');
  process.exit(0);
}

const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
const expectedOrigin = identity(process.env.TGCLOUD_MCP_REPO_URL ?? pkg.repository.url);
const actualOrigin = identity(capture('git', ['remote', 'get-url', 'origin']));
if (actualOrigin !== expectedOrigin) {
  console.error(`origin не соответствует ${expectedOrigin}: ${actualOrigin}`);
  process.exit(1);
}
if (capture('git', ['status', '--porcelain'])) {
  console.error('Рабочее дерево не чистое. Сохраните или уберите изменения перед обновлением.');
  process.exit(1);
}
const branch = capture('git', ['rev-parse', '--abbrev-ref', 'HEAD']);
if (branch === 'HEAD') {
  console.error('Обновление из detached HEAD не поддерживается. Переключитесь на ветку.');
  process.exit(1);
}
const previous = capture('git', ['rev-parse', 'HEAD']);
let updated = false;

try {
  run('git', ['fetch', '--quiet', 'origin']);
  const target = capture('git', ['rev-parse', '--verify', `origin/${branch}`]);
  run('git', ['reset', '--hard', target]);
  updated = true;
  run('npm', ['ci', '--ignore-scripts', '--no-fund', '--no-audit', '--loglevel=error']);
  run('npm', ['run', 'build']);
  run('npm', ['run', 'smoke']);
  console.log('\n✔ tgcloud-mcp обновлён');
} catch (cause) {
  console.error(`Обновление не удалось: ${cause instanceof Error ? cause.message : String(cause)}`);
  if (updated) {
    console.error(`Откатываю ${previous}...`);
    try {
      run('git', ['reset', '--hard', previous]);
      run('npm', ['ci', '--ignore-scripts', '--no-fund', '--no-audit', '--loglevel=error']);
      run('npm', ['run', 'build']);
      run('npm', ['run', 'smoke']);
      console.error('Предыдущая версия восстановлена.');
    } catch (rollbackCause) {
      console.error(`ОТКАТ ТАКЖЕ НЕ УДАЛСЯ: ${rollbackCause instanceof Error ? rollbackCause.message : String(rollbackCause)}`);
    }
  }
  process.exit(1);
}
