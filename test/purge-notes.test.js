import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const BIN = fileURLToPath(new URL('../bin/agent-layers.js', import.meta.url));
const HAS_GIT = spawnSync('git', ['--version']).status === 0;

const tempRoots = [];
after(() => {
  for (const dir of tempRoots) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-layers-d4-'));
  tempRoots.push(root);
  const home = path.join(root, 'home');
  const source = path.join(root, 'source');
  fs.mkdirSync(home, { recursive: true });
  return { root, home, source };
}

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function cli(sb, args, { cwd } = {}) {
  const r = spawnSync(process.execPath, [BIN, '--home', sb.home, '--source', sb.source, ...args], {
    encoding: 'utf8',
    cwd: cwd || sb.root,
    env: { ...process.env, NO_COLOR: '1' },
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}`, stdout: r.stdout };
}

function manifest(sb, extra = {}) {
  write(path.join(sb.source, 'agent-layers.jsonc'), JSON.stringify({ version: 1, targets: ['claude'], options: { secrets: { backend: 'file', mode: 'auto' }, claude: { mcp: 'json' } }, ...extra }));
  write(path.join(sb.source, 'base', 'instructions', '00-core.md'), '# Core\n\n- Be precise.\n');
}

function project(sb, name, def) {
  const dir = path.join(sb.source, 'projects', name);
  write(path.join(dir, 'project.jsonc'), JSON.stringify({ name, mode: 'private', ...def }));
  write(path.join(dir, 'instructions', '00.md'), `# ${name}\n`);
  return dir;
}

function gitRepo(sb, name) {
  const repo = path.join(sb.root, name);
  fs.mkdirSync(repo, { recursive: true });
  spawnSync('git', ['init', '-q', repo]);
  return repo;
}

function claudeTranscripts(sb, repo) {
  const dir = path.join(sb.home, '.claude', 'projects', repo.replace(/[^A-Za-z0-9]/g, '-'));
  write(path.join(dir, 'memory', 'MEMORY.md'), 'client facts\n');
  return dir;
}

function gitStatus(repo) {
  return spawnSync('git', ['-C', repo, 'status', '--porcelain', '--untracked-files=all'], { encoding: 'utf8' }).stdout.trim();
}

test('D4 P1: purge after the definition is gone removes agent data even though it said agentData false', { skip: !HAS_GIT }, () => {
  const sb = sandbox();
  manifest(sb);
  const dir = project(sb, 'gone', { purge: { agentData: false } });
  const repo = gitRepo(sb, 'client');
  let r = cli(sb, ['project', 'apply', 'gone', '--path', repo, '--yes']);
  assert.equal(r.code, 0, r.out);
  const transcripts = claudeTranscripts(sb, repo);
  fs.rmSync(dir, { recursive: true, force: true });
  r = cli(sb, ['project', 'purge', 'gone', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.ok(!fs.existsSync(transcripts), r.out);
});

test('D4 P2: purging one of two projects at the same folder removes the folder agent data without a warning', { skip: !HAS_GIT }, () => {
  const sb = sandbox();
  manifest(sb);
  project(sb, 'mine', {});
  project(sb, 'pack', { purge: { agentData: false } });
  const repo = gitRepo(sb, 'client');
  for (const name of ['mine', 'pack']) {
    const r = cli(sb, ['project', 'apply', name, '--path', repo, '--yes']);
    assert.equal(r.code, 0, r.out);
  }
  const transcripts = claudeTranscripts(sb, repo);
  const r = cli(sb, ['project', 'purge', 'mine', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.ok(!fs.existsSync(transcripts), r.out);
  assert.doesNotMatch(r.out, /pack/);
});

test('D4 P3: keeping agent data leaves the project memory folder visible to git', { skip: !HAS_GIT }, () => {
  const sb = sandbox();
  manifest(sb);
  project(sb, 'mem', { memory: { claude: 'project' }, purge: { agentData: false } });
  const repo = gitRepo(sb, 'client');
  let r = cli(sb, ['project', 'apply', 'mem', '--path', repo, '--yes']);
  assert.equal(r.code, 0, r.out);
  write(path.join(repo, '.agent-layers', 'memory', 'claude', 'MEMORY.md'), 'client facts\n');
  r = cli(sb, ['project', 'purge', 'mem', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.ok(fs.existsSync(path.join(repo, '.agent-layers', 'memory', 'claude', 'MEMORY.md')));
  assert.match(gitStatus(repo), /\?\? \.agent-layers\/memory\/claude\/MEMORY\.md/);
});

test('D4 P3: removing agent data leaves a custom memory folder behind and visible to git', { skip: !HAS_GIT }, () => {
  const sb = sandbox();
  manifest(sb);
  project(sb, 'notes', { memory: { claude: 'notes/mem' } });
  const repo = gitRepo(sb, 'client');
  let r = cli(sb, ['project', 'apply', 'notes', '--path', repo, '--yes']);
  assert.equal(r.code, 0, r.out);
  write(path.join(repo, 'notes', 'mem', 'MEMORY.md'), 'client facts\n');
  r = cli(sb, ['project', 'purge', 'notes', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.ok(fs.existsSync(path.join(repo, 'notes', 'mem', 'MEMORY.md')));
  assert.match(gitStatus(repo), /\?\? notes\/mem\/MEMORY\.md/);
});

test('D4 P4: purge that keeps agent data says nothing about agent data', { skip: !HAS_GIT }, () => {
  const sb = sandbox();
  manifest(sb);
  project(sb, 'quiet', { purge: { agentData: false } });
  const repo = gitRepo(sb, 'client');
  let r = cli(sb, ['project', 'apply', 'quiet', '--path', repo, '--yes']);
  assert.equal(r.code, 0, r.out);
  const transcripts = claudeTranscripts(sb, repo);
  r = cli(sb, ['project', 'purge', 'quiet', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.ok(fs.existsSync(transcripts));
  assert.doesNotMatch(r.out, /Agent data/i);
});

function shadowFixture() {
  const sb = sandbox();
  const team = path.join(sb.root, 'team');
  manifest(sb, { extends: [{ name: 'team', path: team }] });
  write(path.join(team, 'skills', 'review-pr', 'SKILL.md'), '---\nname: review-pr\ndescription: Team review steps.\n---\n\nTeam version.\n');
  write(path.join(sb.source, 'base', 'skills', 'review-pr', 'SKILL.md'), '---\nname: review-pr\ndescription: My review steps.\n---\n\nMy version.\n');
  return sb;
}

test('D4 N1+N2: a personal skill that hides a team skill is not shown by a plain plan', () => {
  const sb = shadowFixture();
  let r = cli(sb, ['plan']);
  assert.equal(r.code, 0, r.out);
  assert.doesNotMatch(r.out, /overrides/);
  assert.doesNotMatch(r.out, /informational notes hidden/);
  r = cli(sb, ['plan', '--all']);
  assert.match(r.out, /info skills "review-pr" from layer base overrides layer team/);
  r = cli(sb, ['plan', '--json']);
  const notes = JSON.parse(r.stdout).notes.filter((n) => /overrides/.test(n.msg));
  assert.deepEqual(notes.map((n) => n.level), ['info']);
});
