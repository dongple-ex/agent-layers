import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

const args = process.argv.slice(2);
if (!process.env.FAKE_SSH_STATE) {
  process.exit(0);
}
if (args[0] === '--version') {
  process.stdout.write('codex-cli 0.0.0-fake\n');
  process.exit(0);
}
if (args[0] === 'login') {
  process.exit(0);
}
const prompt = fs.readFileSync(0, 'utf8');
const resumed = args[1] === 'resume' ? args[2] : null;
const session = resumed || `fake-${process.pid}`;
const emit = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
emit({ type: 'thread.started', thread_id: session });
if (/^null-event$/m.test(prompt)) {
  process.stdout.write('null\n');
}
for (const [, file] of prompt.matchAll(/^delete (\S+)$/gm)) {
  fs.rmSync(file);
}
for (const [, dir] of prompt.matchAll(/^rmdir (\S+)$/gm)) {
  fs.rmdirSync(dir);
}
for (const [, target, file] of prompt.matchAll(/^link (\S+) (\S+)$/gm)) {
  fs.symlinkSync(target, file);
}
for (const [, file, text] of prompt.matchAll(/^write (\S+) (.*)$/gm)) {
  fs.appendFileSync(file, `${text}\n`);
}
for (const [, file, base64] of prompt.matchAll(/^bytes (\S+) (\S+)$/gm)) {
  fs.writeFileSync(file, Buffer.from(base64, 'base64'));
}
for (const [, file, text] of prompt.matchAll(/^fill (\S+) (\S)$/gm)) {
  fs.writeFileSync(file, `${text.repeat(99)}\n`.repeat(115000));
}
for (const [, dir] of prompt.matchAll(/^mkdir (\S+)$/gm)) {
  fs.mkdirSync(dir);
}
for (const [, hex] of prompt.matchAll(/^raw ([0-9a-f]+)$/gm)) {
  fs.writeFileSync(Buffer.from(hex, 'hex'), 'raw\n');
}
for (const [, dir] of prompt.matchAll(/^repo (\S+)$/gm)) {
  execFileSync('git', ['init', '-q', dir]);
  execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'inner', '--allow-empty']);
}
if (/^work$/m.test(prompt)) {
  const command = (id, text, exitCode) => ({ id, type: 'command_execution', command: `/bin/sh -lc "${text}"`, aggregated_output: '', exit_code: exitCode, status: exitCode === null ? 'in_progress' : exitCode === 0 ? 'completed' : 'failed' });
  const secret = `ghp_${'a'.repeat(30)}`;
  emit({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: `MESSAGE-X ${secret}` } });
  emit({ type: 'item.started', item: { id: 't1', type: 'tool_call', tool: 'exec' } });
  emit({ type: 'item.started', item: command('c1', 'false COMMAND-X', null) });
  emit({ type: 'item.completed', item: command('c1', 'false COMMAND-X', 1) });
  emit({ type: 'item.completed', item: { id: 'f1', type: 'file_change', changes: [{ path: 'FILE-X.txt', kind: 'add' }], status: 'completed' } });
  emit({ type: 'item.started', item: command('c2', `${'x'.repeat(480)} ${secret}`, null) });
  const go = `${process.env.FAKE_SSH_STATE}/go`;
  for (let i = 0; i < 300 && !fs.existsSync(go); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  emit({ type: 'item.completed', item: command('c2', 'slow', 0) });
}
if (/^hang$/m.test(prompt)) {
  await new Promise((resolve) => setTimeout(resolve, 60000));
}
if (/^crash$/m.test(prompt)) {
  emit({ type: 'turn.failed', error: { message: 'model is not available' } });
  process.exit(1);
}
if (!/^silent$/m.test(prompt)) {
  const answer = { separators: '\u2028\u2029', prompt, resumed, sandbox: args.find((a) => a.startsWith('sandbox_mode=')), approval: args.find((a) => a.startsWith('approval_policy=')), files: fs.readdirSync('.').filter((f) => f !== '.git').sort(), nested: process.env.AGENT_LAYERS_RELAY_JOB };
  fs.writeFileSync(args[args.indexOf('-o') + 1], JSON.stringify(answer));
}
emit({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } });
