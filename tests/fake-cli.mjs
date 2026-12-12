import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
if (process.env.FAKE_CLI_LOG) appendFileSync(process.env.FAKE_CLI_LOG, JSON.stringify(args) + '\n');

if (args[0] === 'login') {
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  console.log(`received: ${input.trim()}`);
} else if (args[0] === 'diff') {
  console.error('simulated diff failure');
  process.exit(7);
} else if (args[0] === 'migrate') {
  const plan = process.env.FAKE_CLI_PLAN_FILE
    ? readFileSync(process.env.FAKE_CLI_PLAN_FILE, 'utf8')
    : 'migration plan: add users table';
  console.log(args.includes('--dry-run') ? plan : `applied: ${args[1]}`);
} else if (
  args[0] === 'status' &&
  process.env.FAKE_CLI_SLEEP_STATUS === '1' &&
  (!process.env.FAKE_CLI_PLAN_FILE || readFileSync(process.env.FAKE_CLI_PLAN_FILE, 'utf8') === 'sleep')
) {
  if (process.env.FAKE_CLI_PID_FILE) writeFileSync(process.env.FAKE_CLI_PID_FILE, String(process.pid));
  await new Promise((resolve) => setTimeout(resolve, 10_000));
  console.log(JSON.stringify(args));
} else {
  console.log(JSON.stringify(args));
}
