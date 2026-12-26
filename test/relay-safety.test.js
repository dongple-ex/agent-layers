import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { applyPatch } from '../src/relay/apply.js';
import { openProgress } from '../src/relay/progress.js';
import { followAgain } from '../src/relay/transport.js';
import { added, BIN, FAKE_CODEX, git, setup } from './fixtures/relay/harness.mjs';

const read = (...parts) => fs.readFileSync(path.join(...parts), 'utf8');
const FAULTS = `--require="${fileURLToPath(new URL('./fixtures/relay/faults.cjs', import.meta.url)).replaceAll('\\', '/')}"`;
const SLOW_SECONDS = 29.137;
const processStart = (pid) => (process.platform === 'linux' ? read('/proc', String(pid), 'stat').split(') ').pop().split(' ')[19] : '');
const living = () => ({ pid: process.pid, start: processStart(process.pid), startedAt: Date.now() });
const DEAD = { pid: 2 ** 22 + 1, start: '1', startedAt: Date.now() };
const isRunning = (pid) => {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  return process.platform !== 'linux' || !read('/proc', String(pid), 'stat').includes(') Z ');
};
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
  fs.writeFileSync(path.join(env.local, 'blank'), 'a file now\n');
  fs.writeFileSync(path.join(env.local, 'z.bad'), 'new\n');
  git(env.local, 'add', '-A');
  const patch = spawnSync('git', ['diff', '--cached', '--binary', '--no-renames'], { cwd: env.local }).stdout;
  git(env.local, 'reset', '-q', '--hard');
  git(env.local, 'config', 'filter.bad.clean', 'cat');
  git(env.local, 'config', 'filter.bad.smudge', 'false');
  git(env.local, 'config', 'filter.bad.required', 'true');
  fs.mkdirSync(path.join(env.local, 'blank'));
  fs.chmodSync(path.join(env.local, 'blank'), 0o700);
  fs.chmodSync(path.join(env.local, 'swap'), 0o700);
  const { mode } = fs.statSync(path.join(env.local, 'swap'));
  assert.throws(() => applyPatch(env.local, patch, path.join(env.root, 'backup')), /all of them were put back/);
  assert.equal(read(env.local, 'swap', 'in.txt').trim(), 'inside');
  assert.equal(fs.statSync(path.join(env.local, 'swap')).mode, mode);
  assert.equal(fs.statSync(path.join(env.local, 'blank')).mode, mode);
  assert.equal(read(env.local, 'z.bad').trim(), 'old');
});

test('relay patch: a link that turns into a folder is put back too, and what it points to stays', { skip: process.platform === 'win32' && 'links need extra rights on Windows' }, (t) => {
  const env = setup(t);
  fs.mkdirSync(path.join(env.local, 'real'));
  fs.writeFileSync(path.join(env.local, 'real', 'in.txt'), 'real\n');
  fs.mkdirSync(path.join(env.local, 'real', 'deep'));
  fs.writeFileSync(path.join(env.local, 'real', 'deep', 'in.txt'), 'real\n');
  fs.symlinkSync('real', path.join(env.local, 'swap'));
  fs.writeFileSync(path.join(env.local, 'z.bad'), 'old\n');
  fs.writeFileSync(path.join(env.local, '.gitattributes'), '*.bad filter=bad\n');
  git(env.local, 'add', '.');
  git(env.local, 'commit', '-qm', 'files');
  fs.rmSync(path.join(env.local, 'swap'));
  fs.mkdirSync(path.join(env.local, 'swap'));
  fs.writeFileSync(path.join(env.local, 'swap', 'in.txt'), 'new\n');
  fs.mkdirSync(path.join(env.local, 'swap', 'deep'));
  fs.writeFileSync(path.join(env.local, 'swap', 'deep', 'in.txt'), 'new\n');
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

test('relay patch: when git changed nothing, an empty folder behind a link stays', { skip: process.platform === 'win32' && 'links need extra rights on Windows' }, (t) => {
  const env = setup(t);
  fs.symlinkSync('real', path.join(env.local, 'swap'));
  git(env.local, 'add', '.');
  git(env.local, 'commit', '-qm', 'link');
  fs.rmSync(path.join(env.local, 'swap'));
  fs.mkdirSync(path.join(env.local, 'swap', 'deep'), { recursive: true });
  fs.writeFileSync(path.join(env.local, 'swap', 'deep', 'in.txt'), 'new\n');
  git(env.local, 'add', '-A');
  const patch = spawnSync('git', ['diff', '--cached', '--binary', '--no-renames'], { cwd: env.local }).stdout;
  git(env.local, 'reset', '-q', '--hard');
  fs.mkdirSync(path.join(env.local, 'real', 'deep'), { recursive: true });
  const before = process.env.PATH;
  const real = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  fs.writeFileSync(path.join(env.bin, 'git'), `#!/bin/sh\n[ "$1 $2" = "apply --whitespace=nowarn" ] && exit 1\nexec "${real}" "$@"\n`, { mode: 0o755 });
  t.after(() => {
    process.env.PATH = before;
  });
  process.env.PATH = `${env.bin}${path.delimiter}${before}`;
  assert.throws(() => applyPatch(env.local, patch, path.join(env.root, 'backup')), /all of them were put back/);
  assert.ok(fs.existsSync(path.join(env.local, 'real', 'deep')));
  assert.equal(fs.readlinkSync(path.join(env.local, 'swap')), 'real');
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
  const marker = path.join(env.jobs, 'starting', 'starting.json');
  fs.mkdirSync(path.dirname(marker));
  fs.writeFileSync(marker, JSON.stringify(living()));
  const old = new Date(Date.now() - 120000);
  fs.utimesSync(marker, old, old);
  assert.match(env.cli(['clean', view.id]).stderr, /starting is still running/);
  assert.ok(fs.existsSync(path.join(env.jobs, view.id, 'tree')));
  fs.writeFileSync(marker, JSON.stringify(DEAD));
  assert.equal(env.cli(['clean', view.id]).code, 0);
  assert.deepEqual(fs.readdirSync(env.jobs), []);
});

test('relay clean: a first job that is just starting is not removed', (t) => {
  const env = added(t);
  const { view } = env.send([], { input: 'x' });
  const dir = path.join(env.jobs, view.id);
  const marker = path.join(dir, 'starting.json');
  assert.ok(fs.existsSync(marker));
  fs.writeFileSync(marker, JSON.stringify(living()));
  const job = JSON.parse(read(dir, 'job.json'));
  fs.writeFileSync(path.join(dir, 'job.json'), JSON.stringify({ ...job, createdAt: Date.now() - 120000 }));
  fs.rmSync(path.join(dir, 'owner.json'));
  fs.rmSync(path.join(dir, 'result.json'));
  assert.match(env.cli(['clean', view.id]).stderr, /still running/);
  fs.rmSync(path.join(dir, 'job.json'));
  assert.match(env.cli(['clean', view.id]).stderr, /still running/);
  assert.ok(fs.existsSync(dir));
  fs.writeFileSync(marker, JSON.stringify(DEAD));
  assert.equal(env.cli(['clean', view.id]).code, 0);
  assert.equal(fs.existsSync(dir), false);
});

test('relay clean: only one removal runs at a time, and a job being removed is not continued', (t) => {
  const env = added(t);
  const { view } = env.send(['--repo', 'repo', '--write'], { input: 'x' });
  const claim = path.join(env.jobs, view.id, 'continued-by.json');
  const lock = path.join(env.jobs, view.id, 'cleaning-1.json');
  fs.writeFileSync(lock, JSON.stringify(living()));
  assert.match(env.cli(['clean', view.id]).stderr, /already being removed/);
  fs.writeFileSync(lock, JSON.stringify(DEAD));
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

test('relay clean: a removal that stopped halfway is not continued, and can be finished', (t) => {
  const env = added(t);
  fs.writeFileSync(path.join(env.local, 'a.txt'), 'changed\n');
  git(env.local, 'commit', '-qam', 'second');
  const { view } = env.send(['--repo', 'repo', '--write'], { input: 'x' });
  const lock = path.join(env.remoteRepo, '.git', 'refs', 'agent-layers', 'relay', `${view.id}.lock`);
  fs.writeFileSync(lock, '');
  for (let i = 0; i < 2; i += 1) {
    assert.equal(env.cli(['clean', view.id]).code, 1);
    assert.match(env.send(['--continue', view.id], { input: 'x' }).stderr, /is being removed/);
  }
  fs.rmSync(lock);
  assert.equal(env.cli(['clean', view.id]).code, 0);
  assert.deepEqual(fs.readdirSync(env.jobs), []);
});

test('relay clean: when the later job is already gone and the removal fails again, the earlier one is not continued', (t) => {
  const env = added(t);
  git(env.local, 'commit', '-qm', 'unpushed', '--allow-empty');
  const first = env.send(['--repo', 'repo', '--write'], { input: 'x' }).view;
  const second = env.send(['--continue', first.id], { input: 'y' }).view;
  fs.rmSync(path.join(env.jobs, second.id), { recursive: true });
  git(env.remoteRepo, 'worktree', 'remove', '--force', path.join(env.jobs, first.id, 'tree'));
  const lock = path.join(env.remoteRepo, '.git', 'refs', 'agent-layers', 'relay', `${first.id}.lock`);
  fs.writeFileSync(lock, '');
  assert.equal(env.cli(['clean', first.id]).code, 1);
  const again = env.send(['--continue', first.id], { input: 'z' });
  assert.equal(again.code, 1);
  assert.match(again.stderr, /is being removed|already continued/);
  fs.rmSync(lock);
  assert.equal(env.cli(['clean', first.id]).code, 0);
  assert.deepEqual(fs.readdirSync(env.jobs), []);
});

test('relay clean: jobs are continued and removed on a disk without hard links, also after it was full', (t) => {
  const env = added(t);
  const { view } = env.send([], { input: 'x' });
  assert.equal(env.cli(['clean', view.id], { env: { NODE_OPTIONS: FAULTS, FAKE_FAULTS: 'no-hard-links disk-full' } }).code, 1);
  assert.equal(env.send(['--continue', view.id], { input: 'y', env: { NODE_OPTIONS: FAULTS, FAKE_FAULTS: 'no-hard-links bad-close' } }).code, 1);
  const plain = { NODE_OPTIONS: FAULTS, FAKE_FAULTS: 'no-hard-links' };
  const next = env.send(['--continue', view.id], { input: 'y', env: plain });
  assert.equal(next.view?.state, 'done', next.stderr);
  assert.match(env.send(['--continue', view.id], { input: 'z', env: plain }).stderr, /already continued/);
  const cleaned = env.cli(['clean', view.id], { env: plain });
  assert.equal(cleaned.code, 0, cleaned.stderr);
  assert.deepEqual(fs.readdirSync(env.jobs), []);
});

test('relay: a start that fails early leaves no folder, and a send that ended is not still sending', (t) => {
  const env = added(t);
  assert.equal(env.send([], { input: 'x', env: { NODE_OPTIONS: FAULTS, FAKE_FAULTS: 'no-rename' } }).code, 1);
  assert.deepEqual(fs.readdirSync(env.jobs), []);
  const records = path.join(relayHome(env), 'jobs');
  assert.deepEqual(fs.readdirSync(records), []);
  assert.equal(env.send([], { input: 'x', mode: 'broken-start' }).code, 1);
  const [name] = fs.readdirSync(records).filter((file) => file.endsWith('.json'));
  assert.equal(JSON.parse(read(records, name)).senderPid, undefined);
});

test('relay: a file sent by earlier jobs of 0.1.13, deleted, made again and ignored stays in the patch', (t) => {
  const env = added(t);
  const first = env.send(['--repo', 'repo', '--write'], { input: 'write new.txt one\n' }).view;
  const second = env.send(['--continue', first.id, '--write'], { input: 'delete new.txt\n' }).view;
  fs.rmSync(path.join(env.jobs, first.id, 'sent.json'));
  const third = env.send(['--continue', second.id, '--write'], { input: 'write new.txt again\nwrite .gitignore new.txt\n' }).view;
  assert.match(env.cli(['patch', third.id]).stdout, /\+again/);
});

test('relay: when only the changes of the last job are too large, the whole patch is kept', (t) => {
  const env = added(t);
  const first = env.send(['--repo', 'repo', '--write'], { input: 'fill one.txt x\n' }).view;
  assert.equal(first.patchError, undefined);
  const second = env.send(['--continue', first.id, '--write'], { input: 'delete one.txt\nfill two.txt y\n' }).view;
  assert.equal(second.patchError, undefined);
  assert.ok(second.patchBytes > 11000000);
  const last = env.cli(['patch', second.id, '--last']);
  assert.equal(last.code, 1);
  assert.match(last.stderr, /larger than 20 MB/);
  const third = env.send(['--continue', second.id, '--write'], { input: 'write a.txt three\n' }).view;
  assert.match(env.cli(['patch', third.id, '--last']).stdout, /\+three/);
});

test('relay: a patch that could not be stored whole is never handed out', (t) => {
  const env = added(t);
  const { view } = env.send(['--repo', 'repo', '--write'], { input: 'write a.txt three\nwrite b.txt four\n', env: { NODE_OPTIONS: FAULTS, FAKE_FAULTS: 'disk-full-patch' } });
  assert.match(view.patchError, /disk full/);
  const patch = env.cli(['patch', view.id]);
  assert.equal(patch.code, 1);
  assert.equal(patch.stdout, '');
});

test('relay: names that are not UTF-8 do not send an ignored file', { skip: process.platform !== 'linux' && 'such names need Linux' }, (t) => {
  const env = added(t);
  const first = env.send(['--repo', 'repo', '--write'], { input: 'raw ff2e78\n' }).view;
  const second = env.send(['--continue', first.id, '--write'], { input: 'write .gitignore *.x\nraw efbfbd2e78\n' }).view;
  assert.equal(second.patchError, undefined);
  const { stdout } = env.cli(['patch', second.id]);
  assert.match(stdout, /b\/\\377\.x/);
  assert.doesNotMatch(stdout, /\\357\\277\\275/);
});

test('relay: a job forgotten while it was being sent does not come back', (t) => {
  const env = added(t);
  assert.equal(env.send([], { input: 'x', mode: 'forget-while-starting' }).view.state, 'done');
  assert.deepEqual(fs.readdirSync(path.join(relayHome(env), 'jobs')), []);
});

test('relay clean: empty lock files and a start folder left by a crash do not block a job', (t) => {
  const env = added(t);
  const { view } = env.send([], { input: 'x' });
  const dir = path.join(env.jobs, view.id);
  for (const name of ['continued-by.json', 'cleaning-1.json']) {
    fs.writeFileSync(path.join(dir, name), '');
  }
  const shown = env.cli(['result', view.id]);
  assert.equal(shown.code, 0, shown.stderr);
  const cleaned = env.cli(['clean', view.id]);
  assert.equal(cleaned.code, 0, cleaned.stderr);
  const next = env.send([], { input: 'x' }).view;
  fs.rmSync(path.join(env.jobs, next.id), { recursive: true });
  fs.mkdirSync(path.join(env.jobs, `new-${next.id}`));
  fs.writeFileSync(path.join(env.jobs, `new-${next.id}`, 'starting.json'), JSON.stringify(DEAD));
  assert.equal(env.cli(['clean', next.id]).code, 0);
  assert.deepEqual(fs.readdirSync(env.jobs), []);
});

test('relay: a claim that is already there survives a failed attempt to make it', (t) => {
  const env = added(t);
  const first = env.send([], { input: 'x' }).view;
  const second = env.send(['--continue', first.id], { input: 'y' }).view;
  const claim = path.join(env.jobs, first.id, 'continued-by.json');
  assert.equal(env.send(['--continue', first.id], { input: 'z', env: { NODE_OPTIONS: FAULTS, FAKE_FAULTS: 'no-hard-links no-files-left' } }).code, 1);
  assert.equal(JSON.parse(read(claim)).id, second.id);
});

test('relay: an empty .git folder does not turn a restored file into a deleted one', (t) => {
  const env = added(t);
  fs.mkdirSync(path.join(env.local, 'sub'));
  fs.writeFileSync(path.join(env.local, 'sub', 'in.txt'), 'one\n');
  git(env.local, 'add', '.');
  git(env.local, 'commit', '-qm', 'folder');
  const first = env.send(['--repo', 'repo', '--write'], { input: 'delete sub/in.txt\n' }).view;
  const second = env.send(['--continue', first.id, '--write'], { input: 'write sub/in.txt back\nwrite .gitignore in.txt\nmkdir sub/.git\n' }).view;
  assert.equal(second.patchError, undefined);
  const { stdout } = env.cli(['patch', second.id]);
  assert.match(stdout, /\+back/);
  assert.doesNotMatch(stdout, /deleted file/);
});

test('relay: a sent name with a replacement character stays in the patch', (t) => {
  const env = added(t);
  const first = env.send(['--repo', 'repo', '--write'], { input: 'raw efbfbd2e78\n' }).view;
  const second = env.send(['--continue', first.id, '--write'], { input: 'delete \ufffd.x\n' }).view;
  const third = env.send(['--continue', second.id, '--write'], { input: 'raw efbfbd2e78\nwrite .gitignore *.x\n' }).view;
  assert.match(env.cli(['patch', third.id]).stdout, /\+raw/);
});

test('relay clean: a job whose record was emptied is reported, not forgotten', (t) => {
  const env = added(t);
  const { view } = env.send([], { input: 'x' });
  fs.writeFileSync(path.join(env.jobs, view.id, 'job.json'), '');
  assert.equal(env.cli(['clean', view.id]).code, 1);
  assert.ok(fs.existsSync(path.join(relayHome(env), 'jobs', `${view.id}.json`)));
});

test('relay clean: a start that died halfway leaves nothing in the repository', (t) => {
  const env = added(t);
  const { view } = env.send(['--repo', 'repo', '--write'], { input: 'x' });
  const dir = path.join(env.jobs, view.id);
  fs.rmSync(path.join(dir, 'job.json'));
  const marker = path.join(dir, 'starting.json');
  fs.writeFileSync(marker, JSON.stringify({ ...JSON.parse(read(marker)), ...DEAD }));
  assert.equal(env.cli(['clean', view.id]).code, 0);
  assert.doesNotMatch(git(env.remoteRepo, 'worktree', 'list'), new RegExp(view.id));
});

test('relay clean: a job that is still being sent is not forgotten', (t) => {
  const env = added(t);
  const { view } = env.send([], { input: 'x' });
  const record = path.join(relayHome(env), 'jobs', `${view.id}.json`);
  fs.rmSync(path.join(env.jobs, view.id), { recursive: true });
  const job = JSON.parse(read(record));
  assert.equal(job.senderPid, undefined);
  fs.writeFileSync(record, JSON.stringify({ ...job, senderPid: process.pid }));
  assert.match(env.cli(['clean', view.id]).stderr, /still being sent/);
  assert.ok(fs.existsSync(record));
  const parent = env.send([], { input: 'x' }).view;
  fs.writeFileSync(record, JSON.stringify({ ...job, parent: parent.id, senderPid: process.pid }));
  assert.match(env.cli(['clean', parent.id]).stderr, /still being sent/);
  assert.ok(fs.existsSync(path.join(env.jobs, parent.id)));
  fs.writeFileSync(record, JSON.stringify(job));
  assert.equal(env.cli(['clean', view.id]).code, 0);
});

test('relay: Codex that outlived the job process still counts as running, and cancel ends it', { skip: process.platform === 'win32' && 'Windows ends Codex together with the job process' }, async (t) => {
  const env = added(t);
  const { view } = env.send(['--no-wait'], { input: 'hang\n' });
  const dir = path.join(env.jobs, view.id);
  const codexFile = path.join(dir, 'codex.json');
  for (let i = 0; i < 50 && !fs.existsSync(codexFile); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  process.kill(JSON.parse(read(dir, 'owner.json')).pid, 'SIGKILL');
  const { pid } = JSON.parse(read(codexFile));
  assert.ok(isRunning(pid));
  assert.match(env.cli(['clean', view.id]).stderr, /still running/);
  assert.ok(isRunning(pid));
  env.cli(['cancel', view.id]);
  assert.equal(isRunning(pid), false);
  assert.equal(env.cli(['clean', view.id]).code, 0);
});

test('relay: a job process that dies while cancel waits does not leave Codex running', { skip: process.platform === 'win32' && 'Windows ends Codex together with the job process' }, async (t) => {
  const env = added(t);
  const { view } = env.send(['--no-wait'], { input: 'hang\n' });
  const dir = path.join(env.jobs, view.id);
  const codexFile = path.join(dir, 'codex.json');
  for (let i = 0; i < 50 && !fs.existsSync(codexFile); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const owner = JSON.parse(read(dir, 'owner.json')).pid;
  const { pid } = JSON.parse(read(codexFile));
  process.kill(owner, 'SIGSTOP');
  const wait = `const fs = require('node:fs'); const timer = setInterval(() => { if (fs.existsSync(${JSON.stringify(path.join(dir, 'cancel'))})) { clearInterval(timer); setTimeout(() => process.kill(${owner}, 'SIGKILL'), 1000); } }, 50);`;
  const killer = spawn(process.execPath, ['-e', wait], { stdio: 'ignore' });
  t.after(() => {
    killer.kill();
    for (const left of [owner, pid].filter(isRunning)) {
      process.kill(left, 'SIGKILL');
    }
  });
  const cancelled = env.cli(['cancel', view.id]);
  assert.equal(isRunning(owner), false);
  assert.equal(isRunning(pid), false);
  assert.equal(cancelled.code, 0, cancelled.stderr);
  assert.equal(env.cli(['clean', view.id]).code, 0);
});

test('relay: a damaged reply after a heartbeat still counts as a failed try', async (t) => {
  const env = added(t);
  const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH');
  const kept = { ...process.env };
  t.after(() => {
    process.env[pathKey] = kept[pathKey];
    for (const name of ['FAKE_SSH_MODE', 'FAKE_SSH_STATE', 'FAKE_REMOTE_HOME']) {
      delete process.env[name];
    }
  });
  Object.assign(process.env, { [pathKey]: `${env.bin}${path.delimiter}${kept[pathKey]}`, FAKE_SSH_MODE: 'damaged', FAKE_SSH_STATE: env.state, FAKE_REMOTE_HOME: env.remote });
  const waits = [];
  const onRetry = (err, seconds) => {
    waits.push(seconds);
    if (waits.length === 2) {
      throw new Error('enough');
    }
  };
  await assert.rejects(followAgain({ target: 'user@pc', key: env.key, node: 'node' }, { id: 'x', after: 0 }, { onMessage: () => {}, onRetry }), /enough/);
  assert.ok(waits[1] > waits[0], `waited ${waits}`);
});

test('relay: a file sent earlier, deleted, made again and ignored stays in the patch', (t) => {
  const env = added(t);
  const first = env.send(['--repo', 'repo', '--write'], { input: 'write new.txt one\n' }).view;
  const second = env.send(['--continue', first.id, '--write'], { input: 'delete new.txt\n' }).view;
  const objects = path.join(env.jobs, first.id, 'objects');
  const kept = new Set(spawnSync('git', ['ls-tree', '-r', '-t', '--object-only', second.tree], { cwd: env.remoteRepo, encoding: 'utf8', env: { ...process.env, GIT_ALTERNATE_OBJECT_DIRECTORIES: objects } }).stdout.trim().split('\n').concat(second.tree));
  for (const name of fs.readdirSync(objects).filter((dir) => /^[0-9a-f]{2}$/.test(dir))) {
    for (const rest of fs.readdirSync(path.join(objects, name))) {
      if (!kept.has(`${name}${rest}`)) {
        fs.rmSync(path.join(objects, name, rest), { force: true });
      }
    }
  }
  const third = env.send(['--continue', second.id, '--write'], { input: 'write new.txt again\nwrite .gitignore new.txt\nwrite other.txt x\nwrite .gitignore other.txt\n' }).view;
  for (const args of [[], ['--last']]) {
    const patch = env.cli(['patch', third.id, ...args]).stdout;
    assert.match(patch, /\+again/);
    assert.doesNotMatch(patch, /b\/other\.txt/);
  }
});

test('relay: a sent folder that became a repository of its own does not cost the other changes', (t) => {
  const env = added(t);
  fs.mkdirSync(path.join(env.local, 'sub'));
  fs.writeFileSync(path.join(env.local, 'sub', 'in.txt'), 'one\n');
  git(env.local, 'add', '.');
  git(env.local, 'commit', '-qm', 'folder');
  const first = env.send(['--repo', 'repo', '--write'], { input: 'write sub/in.txt two\n' }).view;
  const second = env.send(['--continue', first.id, '--write'], { input: 'delete sub/in.txt\n' }).view;
  const third = env.send(['--continue', second.id, '--write'], { input: 'repo sub\nwrite sub/in.txt again\nwrite a.txt three\n' }).view;
  assert.equal(third.patchError, undefined);
  assert.match(env.cli(['patch', third.id]).stdout, /\+three/);
});

test('relay: a folder that a job replaced with a link does not stop the patch', { skip: process.platform === 'win32' && 'links need extra rights on Windows' }, (t) => {
  const env = added(t);
  for (const name of ['dir', 'other']) {
    fs.mkdirSync(path.join(env.local, name));
    fs.writeFileSync(path.join(env.local, name, 'in.txt'), `${name}\n`);
  }
  git(env.local, 'add', '.');
  git(env.local, 'commit', '-qm', 'folders');
  const first = env.send(['--repo', 'repo', '--write'], { input: 'delete dir/in.txt\n' }).view;
  const second = env.send(['--continue', first.id, '--write'], { input: 'rmdir dir\nlink other dir\n' }).view;
  assert.equal(second.patchError, undefined);
  assert.match(env.cli(['patch', second.id]).stdout, /new file mode 120000/);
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
  fs.writeFileSync(file, read(file).replace(/\n.*\n$/, '\n{"phase":"end","at":1,"state":"lost"}\n'));
  assert.equal(env.cli(['result', view.id]).code, 1);
  const shown = spawnSync(process.execPath, [BIN, 'board', view.id, '--json', '--home', env.home], { encoding: 'utf8' });
  assert.equal(JSON.parse(shown.stdout).status, 'CANCELLED');
  fs.writeFileSync(file, read(file).trimEnd());
  assert.equal(env.cli(['result', view.id]).code, 1);
  assert.match(read(file), /\}\n$/);
  fs.writeFileSync(file, read(file).trimEnd());
  const ended = openProgress(path.dirname(file), { id: view.id, sentAt: new Date().toISOString() });
  const kept = read(file);
  fs.rmSync(file);
  ended.end({ state: 'cancelled' });
  assert.equal(fs.existsSync(file), false);
  const record = path.join(path.dirname(file), `${view.id}.json`);
  const job = read(record);
  fs.rmSync(record);
  openProgress(path.dirname(file), { id: view.id, sentAt: new Date().toISOString() }).end({ state: 'cancelled' });
  assert.equal(fs.existsSync(file), false);
  fs.writeFileSync(record, job);
  fs.writeFileSync(file, kept);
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

test('relay: a job cancelled during any of the last diffs ends as cancelled, without a patch', (t) => {
  const env = added(t);
  for (const at of ['--binary 1', '--binary 2', '--name-only 2']) {
    const { view, code } = env.send(['--repo', 'repo', '--write'], { input: 'write a.txt three\n', env: { NODE_OPTIONS: FAULTS, FAKE_CANCEL_AT: at } });
    assert.equal(view.state, 'cancelled', at);
    assert.equal(code, 1);
    assert.match(view.patchError, /still in/);
    assert.ok(view.answer);
    assert.equal(env.cli(['patch', view.id]).code, 1);
    assert.match(read(env.jobs, view.id, 'tree', 'a.txt'), /three/);
  }
});

test('relay: a change over the size limit is refused, even when git ended before its output was read', (t) => {
  const env = added(t);
  const { view } = env.send(['--repo', 'repo', '--write'], { input: 'write a.txt three\n', env: { NODE_OPTIONS: FAULTS, FAKE_LATE_BYTES: String(21 * 1024 * 1024) } });
  assert.match(view.patchError || '', /larger than 20 MB/);
  assert.equal(view.patchBytes, undefined);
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
