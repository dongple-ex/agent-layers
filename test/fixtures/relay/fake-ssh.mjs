import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const state = process.env.FAKE_SSH_STATE;
if (!state) {
  process.exit(0);
}
const mode = process.env.FAKE_SSH_MODE || '';
const countFile = path.join(state, 'calls');
const count = fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, 'utf8')) + 1 : 1;
fs.writeFileSync(countFile, String(count));
fs.writeFileSync(path.join(state, 'args.json'), JSON.stringify(process.argv.slice(2)));
const input = fs.readFileSync(0);

if (mode === 'denied') {
  process.stderr.write('user@pc: Permission denied (publickey).\n');
  process.exit(255);
}
if (mode === 'unknown-host') {
  process.stderr.write('Host key verification failed.\n');
  process.exit(255);
}
if (mode === 'damaged' && input.includes('await handle({"op":"follow"')) {
  process.stdout.write('@@agent-layers-relay@@{"beat":true}\n@@agent-layers-relay@@{"ok":\n');
  await new Promise((resolve) => setTimeout(resolve, 500));
  process.exit(0);
}
const isStart = input.includes('await handle({"op":"start"');
if (mode === 'drop-before-start' && isStart) {
  process.stderr.write('client_loop: send disconnect: Connection reset\n');
  process.exit(255);
}
if (mode === 'broken-start' && isStart) {
  process.stderr.write('node: out of memory\n');
  process.exit(134);
}
const env = { ...process.env, HOME: process.env.FAKE_REMOTE_HOME, USERPROFILE: process.env.FAKE_REMOTE_HOME };
const r = spawnSync(process.execPath, ['--input-type=module', '-'], { input, env, cwd: env.HOME, stdio: ['pipe', mode === 'live' ? 'inherit' : 'pipe', 'pipe'] });
if (mode === 'forget-while-starting' && isStart) {
  fs.rmSync(path.join(state, '..', 'home', '.agent-layers', 'relay', 'jobs'), { recursive: true });
  fs.mkdirSync(path.join(state, '..', 'home', '.agent-layers', 'relay', 'jobs'));
}
if (mode === 'drop-start-reply' && isStart) {
  process.stderr.write('client_loop: send disconnect: Connection reset\n');
  process.exit(255);
}
if (mode === 'drop-once' && !isStart && !fs.existsSync(path.join(state, 'dropped')) && input.includes('await handle({"op":"follow"')) {
  fs.writeFileSync(path.join(state, 'dropped'), '');
  process.stderr.write('Timeout, server not responding.\n');
  process.exit(255);
}
if (mode === 'cut-start-reply' && isStart) {
  process.stdout.write(r.stdout.subarray(0, r.stdout.length - 10));
  process.exit(255);
}
if (mode === 'drop-clean-reply' && input.includes('await handle({"op":"clean"') && !fs.existsSync(path.join(state, 'dropped'))) {
  fs.writeFileSync(path.join(state, 'dropped'), '');
  process.stderr.write('Timeout, server not responding.\n');
  process.exit(255);
}
process.stdout.write('Welcome to the fake PC\n');
process.stdout.write(r.stdout || '');
process.stderr.write(r.stderr);
process.exitCode = r.status;
