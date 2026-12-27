import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const args = process.argv.slice(2);
if (!process.env.FAKE_SSH_STATE) {
  process.exit(0);
}
if (args[0] === '--version') {
  process.stdout.write('0.0.0-fake\n');
  process.exit(0);
}
if (args[0] === 'auth') {
  process.exit(1);
}
const prompt = fs.readFileSync(0, 'utf8');
const attempt = (file) => {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'x\n');
    return 'written';
  } catch (err) {
    return err.code;
  }
};
const resumed = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : null;
const session = resumed || 'fake-session';
const emit = (event) => process.stdout.write(`${JSON.stringify({ session_id: session, ...event })}\n`);
emit({ type: 'system', subtype: 'init' });
if (/^hang$/m.test(prompt)) {
  await new Promise((resolve) => setTimeout(resolve, 60000));
}
if (/^refuse$/m.test(prompt)) {
  emit({ type: 'result', subtype: 'success', is_error: true, result: 'Not logged in' });
  process.exit(0);
}
emit({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'write files' } }] } });
const home = os.homedir();
const seen = {
  folder: attempt('made-here.txt'),
  home: attempt(path.join(home, 'made-in-home.txt')),
  state: attempt(path.join(home, '.claude', 'made-in-state.txt')),
  repository: attempt(path.join(home, 'repo', 'made-in-repo.txt')),
  jobs: attempt(path.join(home, '.agent-layers', 'relay', 'jobs', 'made-in-jobs.txt')),
  key: fs.existsSync(path.join(home, '.ssh', 'id_test')) ? 'visible' : 'hidden',
  prompt,
  resumed,
  mode: args[args.indexOf('--permission-mode') + 1],
};
emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: false }] } });
emit({ type: 'assistant', message: { content: [{ type: 'text', text: JSON.stringify(seen) }] } });
emit({ type: 'result', subtype: 'success', is_error: false, result: 'not this one', usage: { output_tokens: 7 } });
