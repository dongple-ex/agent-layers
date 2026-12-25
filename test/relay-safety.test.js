import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { applyPatch } from '../src/relay/apply.js';
import { openProgress } from '../src/relay/progress.js';
import { added, BIN, FAKE_CODEX, git, setup } from './fixtures/relay/harness.mjs';

const read = (...parts) => fs.readFileSync(path.join(...parts), 'utf8');
const SLOW_SECONDS = 29.137;
const relayHome = (env) => path.join(env.home, '.agent-layers', 'relay');

test('relay patch: when git stops halfway every file is put back, with uncommitted work', (t) => {
  const env = setup(t);
  const lines = (first) => `${first}\n${'same\n'.repeat(8)}end\n`;
  for (const name of ['b.txt', 'gone.txt', 'swap', 'z.bad']) {
    fs.writeFileSync(path.join(env.local, name), lines('old'));
  }
  fs.writeFileSync(path.join(env.local, '.gitattributes'), '*.bad filter=bad\n');
  git(env.local, 'add', '.');
  git(env.local, 'commit', '-qm', 'files');
  for (const name of ['b.txt', 'z.bad']) {
    fs.writeFileSync(path.join(env.local, name), lines('new'));
  }
  fs.rmSync(path.join(env.local, 'gone.txt'));
  fs.rmSync(path.join(env.local, 'swap'));
  fs.mkdirSync(path.join(env.local, 'swap'));
  fs.mkdirSync(path.join(env.local, 'new', 'deep'), { recursive: true });
  fs.writeFileSync(path.join(env.local, 'swap', 'in.txt'), 'x\n');
  fs.writeFileSync(path.join(env.local, 'new', 'deep', 'n.txt'), 'x\n');
  git(env.local, 'add', '-A');
  const patch = spawnSync('git', ['diff', '--cached', '--binary', '--no-renames'], { cwd: env.local }).stdout;
  git(env.local, 'reset', '-q', '--hard');
  fs.appendFileSync(path.join(env.local, 'b.txt'), 'my own line\n');
  git(env.local, 'config', 'filter.bad.clean', 'cat');
  git(env.local, 'config', 'filter.bad.smudge', 'false');
  git(env.local, 'config', 'filter.bad.required', 'true');
  const backup = path.join(env.root, 'backup');
  const before = ['b.txt', 'gone.txt', 'swap', 'z.bad'].map((name) => read(env.local, name));
  assert.throws(() => applyPatch(env.local, patch, backup), /all of them were put back/);
  assert.deepEqual(['b.txt', 'gone.txt', 'swap', 'z.bad'].map((name) => read(env.local, name)), before);
  assert.equal(fs.existsSync(path.join(env.local, 'new')), false);
  fs.rmSync(backup, { recursive: true });
  git(env.local, 'config', 'filter.bad.smudge', 'echo saved by an editor > b.txt; false');
  assert.throws(() => applyPatch(env.local, patch, backup), /all of them were put back[\s\S]*is kept in/);
  assert.deepEqual(['b.txt', 'gone.txt', 'swap', 'z.bad'].map((name) => read(env.local, name)), before);
  const kept = JSON.parse(read(backup, 'files.json')).files.find((f) => f.name === 'b.txt');
  assert.match(read(backup, `${kept.copy}.replaced`), /saved by an editor/);
  fs.rmSync(backup, { recursive: true });
  git(env.local, 'config', 'filter.bad.smudge', 'cat');
  applyPatch(env.local, patch, backup);
  assert.match(read(env.local, 'b.txt'), /^new\n[\s\S]*my own line\n$/);
  assert.equal(read(env.local, 'swap', 'in.txt').trim(), 'x');
  assert.equal(fs.existsSync(backup), false);
});

test('relay patch: a folder that turns into a file is put back too', (t) => {
  const env = setup(t);
  fs.mkdirSync(path.join(env.local, 'swap'));
  fs.writeFileSync(path.join(env.local, 'swap', 'in.txt'), 'inside\n');
  fs.writeFileSync(path.join(env.local, 'z.bad'), 'old\n');
  fs.writeFileSync(path.join(env.local, '.gitattributes'), '*.bad filter=bad\n');
  git(env.local, 'add', '.');
  git(env.local, 'commit', '-qm', 'files');
  fs.rmSync(path.join(env.local, 'swap'), { recursive: true });
  fs.writeFileSync(path.join(env.local, 'swap'), 'a file now\n');
  fs.writeFileSync(path.join(env.local, 'z.bad'), 'new\n');
  git(env.local, 'add', '-A');
  const patch = spawnSync('git', ['diff', '--cached', '--binary', '--no-renames'], { cwd: env.local }).stdout;
  git(env.local, 'reset', '-q', '--hard');
  git(env.local, 'config', 'filter.bad.clean', 'cat');
  git(env.local, 'config', 'filter.bad.smudge', 'false');
  git(env.local, 'config', 'filter.bad.required', 'true');
  assert.throws(() => applyPatch(env.local, patch, path.join(env.root, 'backup')), /all of them were put back/);
  assert.equal(read(env.local, 'swap', 'in.txt').trim(), 'inside');
  assert.equal(read(env.local, 'z.bad').trim(), 'old');
});

test('relay patch: a link that turns into a folder is put back too, and what it points to stays', { skip: process.platform === 'win32' && 'links need extra rights on Windows' }, (t) => {
  const env = setup(t);
  fs.mkdirSync(path.join(env.local, 'real'));
  fs.writeFileSync(path.join(env.local, 'real', 'in.txt'), 'real\n');
  fs.symlinkSync('real', path.join(env.local, 'swap'));
  fs.writeFileSync(path.join(env.local, 'z.bad'), 'old\n');
  fs.writeFileSync(path.join(env.local, '.gitattributes'), '*.bad filter=bad\n');
  git(env.local, 'add', '.');
  git(env.local, 'commit', '-qm', 'files');
  fs.rmSync(path.join(env.local, 'swap'));
  fs.mkdirSync(path.join(env.local, 'swap'));
  fs.writeFileSync(path.join(env.local, 'swap', 'in.txt'), 'new\n');
  fs.writeFileSync(path.join(env.local, 'z.bad'), 'new\n');
  git(env.local, 'add', '-A');
  const patch = spawnSync('git', ['diff', '--cached', '--binary', '--no-renames'], { cwd: env.local }).stdout;
  git(env.local, 'reset', '-q', '--hard');
  git(env.local, 'config', 'filter.bad.clean', 'cat');
  git(env.local, 'config', 'filter.bad.smudge', 'false');
  git(env.local, 'config', 'filter.bad.required', 'true');
  assert.throws(() => applyPatch(env.local, patch, path.join(env.root, 'backup')), /all of them were put back/);
  assert.equal(fs.readlinkSync(path.join(env.local, 'swap')), 'real');
  assert.equal(read(env.local, 'real', 'in.txt'), 'real\n');
});

test('relay clean: worktrees that relay did not make keep their entry, and a locked one stops the removal', (t) => {
  const env = added(t);
  const mine = path.join(env.root, 'mine');
  git(env.remoteRepo, 'worktree', 'add', '-q', mine);
  const { view } = env.send(['--repo', 'repo'], { input: 'x' });
  fs.renameSync(mine, `${mine}-away`);
  const tree = path.join(env.jobs, view.id, 'tree');
  git(env.remoteRepo, 'worktree', 'lock', tree);
  assert.match(env.cli(['clean', view.id]).stderr, /could not remove the worktree/);
  assert.ok(fs.existsSync(tree));
  git(env.remoteRepo, 'worktree', 'unlock', tree);
  assert.equal(env.cli(['clean', view.id]).code, 0);
  assert.equal(fs.existsSync(tree), false);
  fs.renameSync(`${mine}-away`, mine);
  git(mine, 'status');
});

test('relay clean: a follow-up that is just starting is not removed, one that stopped there is', (t) => {
  const env = added(t);
  const { view } = env.send(['--repo', 'repo', '--write'], { input: 'x' });
  const claim = path.join(env.jobs, view.id, 'continued-by.json');
  fs.writeFileSync(claim, '{"id":"starting"}');
  const marker = path.join(env.jobs, 'starting', 'starting');
  fs.mkdirSync(path.dirname(marker));
  fs.writeFileSync(marker, '');
  assert.match(env.cli(['clean', view.id]).stderr, /starting is still running/);
  assert.ok(fs.existsSync(path.join(env.jobs, view.id, 'tree')));
  const old = new Date(Date.now() - 120000);
  fs.utimesSync(marker, old, old);
  assert.equal(env.cli(['clean', view.id]).code, 0);
  assert.deepEqual(fs.readdirSync(env.jobs), []);
});

test('relay clean: a first job that is just starting is not removed', (t) => {
  const env = added(t);
  const { view } = env.send([], { input: 'x' });
  const dir = path.join(env.jobs, view.id);
  assert.ok(fs.existsSync(path.join(dir, 'starting')));
  fs.rmSync(path.join(dir, 'job.json'));
  assert.match(env.cli(['clean', view.id]).stderr, /still running/);
  assert.ok(fs.existsSync(dir));
  const old = new Date(Date.now() - 120000);
  fs.utimesSync(path.join(dir, 'starting'), old, old);
  assert.equal(env.cli(['clean', view.id]).code, 0);
  assert.equal(fs.existsSync(dir), false);
});

test('relay clean: only one removal runs at a time, and a job being removed is not continued', (t) => {
  const env = added(t);
  const { view } = env.send(['--repo', 'repo', '--write'], { input: 'x' });
  const claim = path.join(env.jobs, view.id, 'continued-by.json');
  const owner = { pid: process.pid, start: process.platform === 'linux' ? fs.readFileSync(`/proc/${process.pid}/stat`, 'utf8').split(') ').pop().split(' ')[19] : '', startedAt: Date.now() };
  fs.writeFileSync(claim, JSON.stringify({ cleaning: true, owner }));
  assert.match(env.cli(['clean', view.id]).stderr, /already being removed/);
  fs.writeFileSync(claim, '{"cleaning":true}');
  assert.match(env.send(['--continue', view.id], { input: 'x' }).stderr, /is being removed/);
  assert.equal(env.cli(['clean', view.id]).code, 0);
  assert.deepEqual(fs.readdirSync(env.jobs), []);
});

test('relay: ignoring a file in a follow-up does not delete it, and collected changes stay out of the repository', (t) => {
  const env = added(t);
  const first = env.send(['--repo', 'repo', '--write'], { input: 'write note.txt hello\n' }).view;
  assert.equal(env.cli(['patch', first.id, '--apply']).code, 0);
  git(env.remoteRepo, 'gc', '-q', '--prune=now');
  const second = env.send(['--continue', first.id, '--write'], { input: 'write .gitignore note.txt\nwrite note.txt more\n' }).view;
  const patch = env.cli(['patch', second.id, '--last']).stdout;
  assert.doesNotMatch(patch, /deleted file/);
  assert.match(patch, /\+more/);
  assert.equal(env.cli(['patch', second.id, '--last', '--apply']).code, 0);
  assert.equal(read(env.local, 'note.txt').replace(/\r/g, ''), 'hello\nmore\n');
  const inRepo = spawnSync('git', ['cat-file', '-e', second.tree], { cwd: env.remoteRepo });
  assert.notEqual(inRepo.status, 0);
});

test('relay: a tracked file that was deleted, made again and ignored is not deleted by the patch', (t) => {
  const env = added(t);
  const first = env.send(['--repo', 'repo', '--write'], { input: 'delete a.txt\n' }).view;
  assert.match(env.cli(['patch', first.id]).stdout, /deleted file/);
  const second = env.send(['--continue', first.id, '--write'], { input: 'write a.txt back\nwrite .gitignore a.txt\n' }).view;
  assert.doesNotMatch(env.cli(['patch', second.id]).stdout, /deleted file/);
  assert.equal(env.cli(['patch', second.id, '--apply']).code, 0);
  assert.match(read(env.local, 'a.txt'), /back/);
});

test('relay: a follow-up still gives its changes when git dropped the earlier ones', (t) => {
  const env = added(t);
  const first = env.send(['--repo', 'repo', '--write'], { input: 'write a.txt three\n' }).view;
  fs.rmSync(path.join(env.jobs, first.id, 'objects'), { recursive: true });
  const second = env.send(['--continue', first.id, '--write'], { input: 'write a.txt four\n' }).view;
  assert.equal(second.patchError, undefined);
  assert.match(env.cli(['patch', second.id]).stdout, /\+three\r?\n\+four/);
  const last = env.cli(['patch', second.id, '--last']);
  assert.equal(last.code, 1);
  assert.match(last.stderr, /without --last/);
});

test('relay: a record that was cut off or removed does not mislead the board', (t) => {
  const env = added(t);
  const { view } = env.send(['--no-wait'], { input: 'hang\n' });
  const file = path.join(relayHome(env), 'jobs', `${view.id}.progress.jsonl`);
  fs.appendFileSync(file, '{"n":');
  assert.equal(env.cli(['cancel', view.id]).code, 0);
  assert.match(read(file), /\n\{"phase":"end"/);
  fs.writeFileSync(file, read(file).trimEnd());
  assert.equal(env.cli(['result', view.id]).code, 1);
  assert.match(read(file), /\}\n$/);
  const progress = openProgress(path.dirname(file), { id: view.id, sentAt: new Date().toISOString() });
  fs.rmSync(file);
  progress.add({ n: 9, age: 0, phase: 'say', text: 'late' });
  assert.equal(fs.existsSync(file), false);
});

test('relay: changes are collected without the git settings a job could have planted', (t) => {
  const env = added(t);
  const input = ['write .git gitdir: evil', 'write a.txt three', ''].join('\n');
  const { view, stderr } = env.send(['--repo', 'repo', '--write'], { input });
  assert.equal(view.patchError, undefined, stderr);
  assert.match(env.cli(['patch', view.id]).stdout, /\+three/);
});

test('relay: a relative Codex path means the home folder, never a file in the repository', (t) => {
  const env = setup(t);
  fs.copyFileSync(FAKE_CODEX, path.join(env.remote, 'tool.mjs'));
  assert.equal(env.cli(['add', 'pc', '--host', 'user@pc', '--key', env.key, '--codex', 'tool.mjs']).code, 0);
  fs.writeFileSync(path.join(env.local, 'tool.mjs'), 'process.exit(7);\n');
  git(env.local, 'add', '.');
  git(env.local, 'commit', '-qm', 'tool');
  const { view, stderr } = env.send(['--repo', 'repo'], { input: 'x' });
  assert.equal(view?.state, 'done', stderr);
});

test('relay: a start reply that is cut short keeps the job, and its real state is reported', (t) => {
  const env = added(t);
  const cut = env.send([], { input: 'x', mode: 'cut-start-reply' });
  assert.equal(cut.code, 0, cut.stderr);
  assert.equal(fs.readdirSync(env.jobs).length, 1);
  const failed = env.send(['--no-wait'], { input: 'crash\n', mode: 'drop-start-reply' });
  assert.equal(failed.view.state, 'failed');
  assert.equal(failed.code, 1);
  assert.match(failed.stderr, /failed \(.*model is not available/);
  const shown = spawnSync(process.execPath, [BIN, 'board', failed.view.id, '--json', '--home', env.home], { encoding: 'utf8' });
  assert.equal(JSON.parse(shown.stdout).status, 'FAILED');
});

test('relay: a name with jobs left cannot be moved to another PC, and --local forgets jobs of a PC that is gone', (t) => {
  const env = added(t);
  const { view } = env.send([], { input: 'x' });
  const moved = env.cli(['add', 'pc', '--host', 'user@other', '--key', env.key, '--codex', FAKE_CODEX]);
  assert.equal(moved.code, 2);
  assert.match(moved.stderr, /still has 1 job/);
  assert.equal(env.add().code, 0);
  assert.equal(env.cli(['clean', view.id, '--local'], { mode: 'denied' }).code, 0);
  assert.equal(env.cli(['remove', 'pc']).code, 0);
});

test('relay clean: a lost reply does not leave earlier jobs in the list', (t) => {
  const env = added(t);
  const first = env.send([], { input: 'x' }).view;
  const second = env.send(['--continue', first.id], { input: 'y' }).view;
  assert.equal(env.cli(['clean', second.id], { mode: 'drop-clean-reply' }).code, 0);
  assert.deepEqual(JSON.parse(env.cli(['list', '--json']).stdout).jobs, []);
});

test('relay: a job can be cancelled while its changes are collected', (t) => {
  const env = setup(t);
  assert.equal(env.add().code, 0);
  fs.writeFileSync(path.join(env.local, '.gitattributes'), '*.slow filter=slow\n');
  git(env.local, 'add', '.');
  git(env.local, 'commit', '-qm', 'attributes');
  git(env.remoteRepo, 'config', 'filter.slow.clean', `sleep ${SLOW_SECONDS}`);
  const { view } = env.send(['--repo', 'repo', '--write', '--no-wait'], { input: 'write a.slow x\n' });
  const answer = path.join(env.jobs, view.id, 'index');
  for (let i = 0; i < 100 && !fs.existsSync(answer); i += 1) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }
  const cancelled = env.cli(['cancel', view.id, '--json']);
  assert.equal(cancelled.code, 0, cancelled.stderr);
  const state = JSON.parse(cancelled.stdout);
  assert.equal(state.state, 'cancelled');
  assert.match(state.patchError, /still in/);
  assert.ok(state.answer);
  if (process.platform === 'linux') {
    const left = spawnSync('pgrep', ['-f', `sleep ${SLOW_SECONDS}`], { encoding: 'utf8' }).stdout.trim();
    assert.equal(left, '');
  }
});

test('relay: histories that went apart still share their common commit', (t) => {
  const env = added(t);
  for (const [dir, name] of [[env.local, 'mine'], [env.remoteRepo, 'theirs']]) {
    git(dir, 'commit', '-qm', name, '--allow-empty');
  }
  for (const ref of git(env.remoteRepo, 'for-each-ref', '--format=%(refname)', 'refs/remotes').split('\n').reverse()) {
    git(env.remoteRepo, 'update-ref', '--no-deref', '-d', ref);
  }
  const { code, stderr } = env.send(['--repo', 'repo'], { input: 'x' });
  assert.equal(code, 0, stderr);
  assert.match(stderr, /Sending 1 commit/);
});

test('relay: a failed start leaves no worktree entry', (t) => {
  const env = added(t);
  fs.writeFileSync(path.join(env.remoteRepo, '.git', 'hooks', 'post-checkout'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  assert.equal(env.send(['--repo', 'repo'], { input: 'x' }).code, 1);
  assert.equal(git(env.remoteRepo, 'worktree', 'list').split('\n').length, 1);
  assert.deepEqual(fs.readdirSync(env.jobs), []);
});

test('relay: an odd event line does not cost the answer, and a prompt after -- is the prompt', (t) => {
  const env = added(t);
  assert.equal(env.send([], { input: 'null-event\n' }).view.state, 'done');
  const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH');
  const r = spawnSync(process.execPath, [BIN, 'relay', 'send', 'pc', '--json', '--home', env.home, '--', '--check this'], { input: 'other text', encoding: 'utf8', env: { ...process.env, AGENT_LAYERS_RELAY_JOB: '', [pathKey]: `${env.bin}${path.delimiter}${process.env[pathKey]}`, FAKE_SSH_STATE: env.state, FAKE_REMOTE_HOME: env.remote } });
  assert.equal(JSON.parse(JSON.parse(r.stdout).answer).prompt, '--check this', r.stderr);
});

test('relay: records on the sending PC are private', { skip: process.platform === 'win32' && 'file modes are not used on Windows' }, (t) => {
  const env = added(t);
  const { view } = env.send([], { input: 'x' });
  const mode = (...parts) => (fs.statSync(path.join(relayHome(env), ...parts)).mode & 0o777).toString(8);
  assert.deepEqual([mode('.'), mode('jobs'), mode('hosts.json'), mode('jobs', `${view.id}.json`), mode('jobs', `${view.id}.progress.jsonl`)], ['700', '700', '600', '600', '600']);
});
