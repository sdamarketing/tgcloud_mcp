import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('self-update rolls back a broken fetched release', { timeout: 30_000 }, () => {
  const temp = mkdtempSync(path.join(tmpdir(), 'tgcloud-self-update-'));
  const origin = path.join(temp, 'origin.git');
  const work = path.join(temp, 'work');
  const run = (command, args, cwd) => execFileSync(command, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    mkdirSync(origin);
    run('git', ['init', '--bare', '--initial-branch=main', origin], temp);
    run('git', ['clone', origin, work], temp);
    run('git', ['config', 'user.email', 'audit@example.invalid'], work);
    run('git', ['config', 'user.name', 'Audit Test'], work);
    mkdirSync(path.join(work, 'scripts'));
    copyFileSync(path.join(root, 'scripts', 'self-update.mjs'), path.join(work, 'scripts', 'self-update.mjs'));
    const pkg = {
      name: 'self-update-test',
      version: '1.0.0',
      private: true,
      type: 'module',
      repository: { url: origin },
      scripts: {
        build: 'node -e "console.log(\'build ok\')"',
        smoke: 'node -e "console.log(\'smoke ok\')"',
      },
    };
    writeFileSync(path.join(work, 'package.json'), JSON.stringify(pkg, null, 2));
    run('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund'], work);
    run('git', ['add', '.'], work);
    run('git', ['commit', '-m', 'working version'], work);
    run('git', ['push', '-u', 'origin', 'main'], work);
    const previous = run('git', ['rev-parse', 'HEAD'], work).trim();

    pkg.scripts.build = 'node -e "process.exit(9)"';
    writeFileSync(path.join(work, 'package.json'), JSON.stringify(pkg, null, 2));
    run('git', ['add', 'package.json'], work);
    run('git', ['commit', '-m', 'broken version'], work);
    run('git', ['push', 'origin', 'main'], work);
    run('git', ['reset', '--hard', previous], work);

    const result = spawnSync(process.execPath, ['scripts/self-update.mjs'], {
      cwd: work,
      encoding: 'utf8',
      timeout: 25_000,
    });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout + result.stderr, /Предыдущая версия восстановлена/);
    assert.equal(run('git', ['rev-parse', 'HEAD'], work).trim(), previous);
    assert.equal(run('git', ['status', '--porcelain'], work), '');
    const restored = JSON.parse(readFileSync(path.join(work, 'package.json'), 'utf8'));
    assert.doesNotMatch(restored.scripts.build, /process\.exit\(9\)/);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
