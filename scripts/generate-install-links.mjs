#!/usr/bin/env node
// Печатает готовые конфиги клиентов для ручного копирования.
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const entry = path.join(root, 'dist', 'index.js');
const version = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).version;
const packageSpec = `tgcloud-mcp@${version}`;
const npmCmd = { command: 'npx', args: ['-y', packageSpec] };

const configs = {
  'opencode (~/.config/opencode/opencode.json)': {
    mcp: { tgcloud: { type: 'local', command: ['npx', '-y', packageSpec], enabled: true } },
  },
  'Claude Code (~/.claude.json) / Cursor (~/.cursor/mcp.json)': {
    mcpServers: { tgcloud: npmCmd },
  },
  'VS Code (mcp.json)': {
    servers: { tgcloud: { type: 'stdio', ...npmCmd } },
  },
};

console.log('Установка из npm, без клонирования — фрагменты конфигов:\n');
console.log('Agent Plugin (plugin.json + mcp.json + skill): agent-plugin/');
console.log('Копия для клиентов: ~/.tgcloud-mcp/agent-plugin  (кладёт её tgcloud-mcp setup)\n');
for (const [name, cfg] of Object.entries(configs)) {
  console.log(`# ${name}`);
  console.log(JSON.stringify(cfg, null, 2) + '\n');
}
console.log(`Локальная сборка: замените значение на node + ${entry}`);
