import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const BIN = fileURLToPath(new URL('../bin/agent-layers.js', import.meta.url));
const FIXTURES = fileURLToPath(new URL('./fixtures/relay/', import.meta.url));
const FAKE_CODEX = path.join(FIXTURES, 'fake-codex.mjs');

function git(cwd, ...args) {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

function setup(t, { autocrlf = 'false' } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-layers-relay-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const dirs = Object.fromEntries(['home', 'remote', 'bin', 'state'].map((n) => [n, path.join(root, n)]));
  for (const dir of Object.values(dirs)) {
    fs.mkdirSync(dir);
  }
  const fakeSsh = path.join(FIXTURES, 'fake-ssh.mjs');
  fs.writeFileSync(path.join(dirs.bin, 'ssh'), `#!/bin/sh\nexec "${process.execPath}" "${fakeSsh}" "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(dirs.bin, 'ssh.cmd'), `@"${process.execPath}" "${fakeSsh}" %*\r\n`);
  const key = path.join(root, 'key');
  fs.writeFileSync(key, 'not a real key');
  fs.writeFileSync(`${key}.pub`, 'ssh-ed25519 AAAAfake someone@somewhere\n');
  const local = path.join(root, 'local');
  fs.mkdirSync(local);
  git(local, 'init', '-q');
  git(local, 'config', 'core.autocrlf', autocrlf);
  fs.writeFileSync(path.join(local, 'a.txt'), 'one\ntwo\n');
  git(local, 'add', '.');
  git(local, 'commit', '-qm', 'first');
  git(root, 'clone', '-q', local, path.join(dirs.remote, 'repo'));
  const cli = (args, { mode = '', input = '', cwd = local, env = {} } = {}) => {
    const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH');
    const r = spawnSync(process.execPath, [BIN, 'relay', ...args, '--home', dirs.home], {
      cwd,
      input,
      encoding: 'utf8',
      env: { ...process.env, NO_COLOR: '1', AGENT_LAYERS_RELAY_JOB: '', ...env, [pathKey]: `${dirs.bin}${path.delimiter}${process.env[pathKey]}`, FAKE_SSH_MODE: mode, FAKE_SSH_STATE: dirs.state, FAKE_REMOTE_HOME: dirs.remote },
    });
    return { code: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  const send = (args, options) => {
    const r = cli(['send', 'pc', '--json', ...args], options);
    return { ...r, view: r.stdout ? JSON.parse(r.stdout) : null };
  };
  const add = (options) => cli(['add', 'pc', '--host', 'user@pc', '--key', key, '--codex', FAKE_CODEX], options);
  return { ...dirs, root, local, key, cli, send, add, remoteRepo: path.join(dirs.remote, 'repo'), jobs: path.join(dirs.remote, '.agent-layers', 'relay', 'jobs') };
}

function added(t, options) {
  const env = setup(t, options);
  const r = env.add();
  assert.equal(r.code, 0, r.stderr);
  return env;
}

test('relay: add prints the registration line until the key is accepted, then stores the PC', (t) => {
  const env = setup(t);
  const denied = env.add({ mode: 'denied' });
  assert.equal(denied.code, 3);
  assert.match(denied.stdout, /restrict ssh-ed25519 AAAAfake agent-layers-relay/);
  assert.match(env.add({ mode: 'unknown-host' }).stdout, /compare the fingerprint/);
  assert.match(env.cli(['list']).stdout, /No relay PC yet/);
  assert.equal(env.add().code, 0);
  assert.match(env.cli(['list']).stdout, /user@pc/);
});

test('relay: a prompt with quotes, Korean and shell characters arrives unchanged, read-only by default', (t) => {
  const env = added(t);
  const prompt = '한글 "따옴표" \'작은\' $HOME `id` $(id) & | ; %PATH%\n둘째 줄\\n\n';
  const { code, view, stderr } = env.send([], { input: prompt });
  assert.equal(code, 0, stderr);
  const seen = JSON.parse(view.answer);
  assert.equal(seen.prompt, prompt);
  assert.equal(seen.sandbox, 'sandbox_mode="read-only"');
  assert.equal(seen.approval, 'approval_policy="never"');
  assert.equal(seen.nested, view.id);
  const args = JSON.parse(fs.readFileSync(path.join(env.state, 'args.json'), 'utf8'));
  assert.deepEqual(args.slice(-2), ['user@pc', 'node --input-type=module -']);
});

test('relay: unpushed commits travel with the job, changes come back, and a follow-up keeps the conversation and worktree', (t) => {
  const env = added(t);
  fs.writeFileSync(path.join(env.local, 'b.txt'), 'unpushed\n');
  git(env.local, 'add', '.');
  git(env.local, 'commit', '-qm', 'second');
  const euckr = Buffer.from([0xc7, 0xd1, 0xb1, 0xdb, 0x0a]);
  const first = env.send(['--repo', 'repo', '--write'], { input: `write a.txt three\nwrite 새파일.txt new\nbytes old.txt ${euckr.toString('base64')}\n` });
  assert.equal(first.code, 0, first.stderr);
  assert.match(first.stderr, /Sending 1 commit/);
  assert.ok(JSON.parse(first.view.answer).files.includes('b.txt'));
  assert.equal(git(env.remoteRepo, 'status', '--porcelain'), '');
  const applied = env.cli(['patch', first.view.id, '--apply']);
  assert.equal(applied.code, 0, applied.stderr);
  assert.equal(fs.readFileSync(path.join(env.local, 'a.txt'), 'utf8'), 'one\ntwo\nthree\n');
  assert.equal(fs.readFileSync(path.join(env.local, '새파일.txt'), 'utf8'), 'new\n');
  assert.deepEqual(fs.readFileSync(path.join(env.local, 'old.txt')), euckr);

  const second = env.send(['--continue', first.view.id, '--write'], { input: 'write a.txt four\n' });
  assert.equal(second.code, 0, second.stderr);
  assert.equal(JSON.parse(second.view.answer).resumed, first.view.session);
  const twice = env.cli(['patch', second.view.id, '--apply']);
  assert.equal(twice.code, 1);
  assert.match(twice.stderr, /--last/);
  assert.equal(env.cli(['patch', second.view.id, '--last', '--apply']).code, 0);
  assert.equal(fs.readFileSync(path.join(env.local, 'a.txt'), 'utf8'), 'one\ntwo\nthree\nfour\n');
  assert.match(env.send(['--continue', first.view.id], { input: 'x' }).stderr, /already continued/);

  const third = env.send(['--continue', second.view.id], { input: 'look\n' });
  assert.equal(JSON.parse(third.view.answer).sandbox, 'sandbox_mode="read-only"');
  assert.equal(env.cli(['clean', second.view.id]).code, 0);
  assert.deepEqual(fs.readdirSync(env.jobs), []);
  assert.equal(git(env.remoteRepo, 'for-each-ref', 'refs/agent-layers'), '');
  assert.equal(git(env.remoteRepo, 'worktree', 'list').split('\n').length, 1);
});

test('relay: a patch applies to a CRLF working tree, and one that does not fit changes nothing', (t) => {
  const env = added(t, { autocrlf: 'true' });
  fs.rmSync(path.join(env.local, 'a.txt'));
  git(env.local, 'checkout', '--', 'a.txt');
  assert.equal(fs.readFileSync(path.join(env.local, 'a.txt'), 'utf8'), 'one\r\ntwo\r\n');
  const { view } = env.send(['--repo', 'repo', '--write'], { input: 'write a.txt three\nwrite new.txt n\n' });
  fs.writeFileSync(path.join(env.local, 'a.txt'), 'mine\r\n');
  const refused = env.cli(['patch', view.id, '--apply']);
  assert.equal(refused.code, 1);
  assert.equal(fs.readFileSync(path.join(env.local, 'a.txt'), 'utf8'), 'mine\r\n');
  assert.equal(fs.existsSync(path.join(env.local, 'new.txt')), false);
  git(env.local, 'checkout', '--', 'a.txt');
  const applied = env.cli(['patch', view.id, '--apply']);
  assert.equal(applied.code, 0, applied.stderr);
  assert.equal(git(env.local, 'diff', '--numstat'), '1\t0\ta.txt');
});

test('relay: a cut connection never sends the prompt twice', (t) => {
  const env = added(t);
  const lost = env.send([], { input: 'hi', mode: 'drop-start-reply' });
  assert.equal(lost.code, 0, lost.stderr);
  assert.equal(fs.readdirSync(env.jobs).length, 1);
  const waited = env.send([], { input: 'hi', mode: 'drop-once' });
  assert.equal(waited.code, 0, waited.stderr);
  assert.match(waited.stderr, /connection lost/);
  assert.equal(fs.readdirSync(env.jobs).length, 2);
  const never = env.send([], { input: 'hi', mode: 'drop-before-start' });
  assert.equal(never.code, 4);
  assert.match(never.stderr, /before you send it again/);
  assert.equal(fs.readdirSync(env.jobs).length, 2);
});

test('relay: failures are reported as failures', (t) => {
  const env = added(t);
  const crash = env.send([], { input: 'crash\n' });
  assert.equal(crash.code, 1);
  assert.match(crash.view.reason, /model is not available/);
  const silent = env.send([], { input: 'silent\n' });
  assert.equal(silent.code, 1);
  assert.match(silent.view.reason, /without an answer/);
});

test('relay: a job runs without the connection and can be cancelled', (t) => {
  const env = added(t);
  const { view } = env.send(['--no-wait'], { input: 'hang\n' });
  assert.equal(env.cli(['result', view.id, '--no-wait']).code, 3);
  assert.match(env.cli(['clean', view.id]).stderr, /still running/);
  assert.match(env.cli(['cancel', view.id]).stdout, /cancelled/);
  assert.equal(env.cli(['result', view.id]).code, 1);
  assert.equal(env.cli(['clean', view.id]).code, 0);
});

test('relay: unsafe or mistaken input is refused before anything starts', (t) => {
  const env = added(t);
  const refused = (args, pattern, options) => {
    const r = env.cli(['send', 'pc', ...args], { input: 'x', ...options });
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, pattern);
  };
  refused(['--write'], /--write needs --repo/);
  refused(['--dir', 'repo', '--write'], /--write needs --repo/);
  refused(['--repo', 'C:/Program Files/Git/home/u/repo'], /Git Bash/);
  refused(['--repo', 'missing'], /no such folder/);
  refused(['--repo', 'repo', '--dir', 'repo'], /only one of/);
  refused(['--model', '-c'], /needs a value/);
  refused(['--model=-c'], /cannot use --model/);
  refused(['--force'], /unknown option --force/);
  refused([], /the prompt is empty/, { input: ' \n' });
  refused([], /already a relay job/, { env: { AGENT_LAYERS_RELAY_JOB: 'j' } });
  assert.match(env.cli(['add', 'x', '--host', 'pc', '--node', 'node;id']).stderr, /cannot use --node/);
  assert.match(env.cli(['add', 'x', '--host', '-oProxyCommand=id']).stderr, /usage: agent-layers relay add/);
  assert.match(env.cli(['add', 'x', '--host=-oProxyCommand=id']).stderr, /cannot use --host/);
  assert.equal(fs.existsSync(env.jobs), false);
});

test('relay: a remote repository without a shared commit is refused', (t) => {
  const env = added(t);
  const other = path.join(env.remote, 'other');
  fs.mkdirSync(other);
  git(other, 'init', '-q');
  git(other, 'commit', '-qm', 'unrelated', '--allow-empty');
  const r = env.send(['--repo', 'other'], { input: 'x' });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /share no commit/);
});

test('relay: a job that may have started stays in the list', (t) => {
  const env = added(t);
  const r = env.send([], { input: 'hi', mode: 'broken-start' });
  assert.equal(r.code, 1);
  const id = r.stderr.match(/relay result (\S+)"/)[1];
  assert.match(env.cli(['list']).stdout, new RegExp(id));
});

test('relay: the board shows what the other PC is doing while the job runs, and one broken line does not cost the answer', async (t) => {
  const env = added(t);
  const { view } = env.send(['--no-wait'], { input: 'PROMPT-X\nwork\n' });
  const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH');
  const waiting = spawn(process.execPath, [BIN, 'relay', 'result', view.id, '--json', '--home', env.home], { env: { ...process.env, [pathKey]: `${env.bin}${path.delimiter}${process.env[pathKey]}`, FAKE_SSH_MODE: 'live', FAKE_SSH_STATE: env.state, FAKE_REMOTE_HOME: env.remote } });
  let stdout = '';
  waiting.stdout.setEncoding('utf8').on('data', (text) => {
    stdout += text;
  });
  const closed = new Promise((resolve) => waiting.on('close', resolve));
  const board = (...args) => {
    const r = spawnSync(process.execPath, [BIN, 'board', view.id, ...args, '--home', env.home], { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  let live;
  for (let i = 0; i < 40; i += 1) {
    live = JSON.parse(board('--json', '--private'));
    if (live.lastTool?.status === 'running') {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  assert.equal(live.status, 'RUNNING');
  assert.deepEqual(live.outsideTools.map((tool) => [tool.kind, tool.status]), [['run', 'failed'], ['edit', 'ok'], ['run', 'running']]);
  assert.match(live.lastMessage, /MESSAGE-X/);
  const stored = path.join(env.home, '.agent-layers', 'relay', 'jobs', `${view.id}.progress.jsonl`);
  assert.doesNotMatch(fs.readFileSync(stored, 'utf8'), /ghp_/);
  for (const text of [board('--json'), board('--once')]) {
    assert.doesNotMatch(text, /MESSAGE-X|COMMAND-X|FILE-X|PROMPT-X|"pc": "pc"/);
  }
  assert.match(board('--once', '--private'), /COMMAND-X/);
  fs.appendFileSync(stored, '{"n":\n');
  fs.writeFileSync(path.join(env.state, 'go'), '');
  assert.equal(await closed, 0);
  assert.equal(JSON.parse(JSON.parse(stdout).answer).separators, '\u2028\u2029');
  const done = JSON.parse(board('--json'));
  assert.equal(done.status, 'SUCCEEDED');
  assert.equal(done.outsideTools.at(-1).status, 'ok');
  assert.equal(env.cli(['result', view.id]).code, 0);
  const rows = fs.readFileSync(stored, 'utf8').split('\n').filter((line) => line && line !== '{"n":').map((line) => JSON.parse(line));
  assert.equal(rows.filter((row) => row.phase === 'end').length, 1);
  assert.equal(new Set(rows.filter((row) => row.n).map((row) => row.n)).size, rows.filter((row) => row.n).length);
  assert.equal(env.cli(['clean', view.id]).code, 0);
  assert.equal(fs.existsSync(stored), false);
});

test('relay: a job nobody waits for is shown as not watched', (t) => {
  const env = added(t);
  const { view } = env.send(['--no-wait'], { input: 'hang\n' });
  const stored = path.join(env.home, '.agent-layers', 'relay', 'jobs', `${view.id}.progress.jsonl`);
  const before = new Date(Date.now() - 60000);
  fs.utimesSync(stored, before, before);
  const shown = spawnSync(process.execPath, [BIN, 'board', '--once', '--home', env.home], { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } }).stdout;
  assert.match(shown, /NOT WATCHED/);
  assert.match(shown, /running 0/);
  assert.equal(env.cli(['cancel', view.id]).code, 0);
  assert.match(spawnSync(process.execPath, [BIN, 'board', view.id, '--once', '--home', env.home], { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } }).stdout, /CANCELLED[\s\S]*relay clean/);
});
