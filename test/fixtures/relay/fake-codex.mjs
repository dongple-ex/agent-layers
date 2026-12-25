import fs from 'node:fs';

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
for (const [, file, text] of prompt.matchAll(/^write (\S+) (.*)$/gm)) {
  fs.appendFileSync(file, `${text}\n`);
}
for (const [, file, base64] of prompt.matchAll(/^bytes (\S+) (\S+)$/gm)) {
  fs.writeFileSync(file, Buffer.from(base64, 'base64'));
}
if (/^hang$/m.test(prompt)) {
  await new Promise((resolve) => setTimeout(resolve, 60000));
}
if (/^crash$/m.test(prompt)) {
  emit({ type: 'turn.failed', error: { message: 'model is not available' } });
  process.exit(1);
}
if (!/^silent$/m.test(prompt)) {
  const answer = { prompt, resumed, sandbox: args.find((a) => a.startsWith('sandbox_mode=')), approval: args.find((a) => a.startsWith('approval_policy=')), files: fs.readdirSync('.').filter((f) => f !== '.git').sort(), nested: process.env.AGENT_LAYERS_RELAY_JOB };
  fs.writeFileSync(args[args.indexOf('-o') + 1], JSON.stringify(answer));
}
emit({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } });
