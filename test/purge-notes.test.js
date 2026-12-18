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
function statePath(sb) {
  return path.join(sb.home, '.agent-layers', 'state.json');
}

function commit(repo) {
  spawnSync('git', ['-C', repo, 'add', '-A']);
  const r = spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'init'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
}

test('D4 P1: purge after the definition is gone uses the agentData value recorded at apply', { skip: !HAS_GIT }, () => {
  const sb = sandbox();
  manifest(sb);
  const dir = project(sb, 'gone', { purge: { agentData: false } });
  const repo = gitRepo(sb, 'client');
  let r = cli(sb, ['project', 'apply', 'gone', '--path', repo, '--yes']);
  assert.equal(r.code, 0, r.out);
  const recorded = JSON.parse(fs.readFileSync(statePath(sb), 'utf8')).projects.gone;
  assert.equal(recorded.agentData, false);
  assert.equal(recorded.agentDataFrom, 'set in project "gone"');
  const transcripts = claudeTranscripts(sb, repo);
  fs.rmSync(dir, { recursive: true, force: true });
  r = cli(sb, ['project', 'purge', 'gone', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.ok(fs.existsSync(transcripts), r.out);
  assert.match(r.out, /Agent data: kept \(agentData false, recorded when the project was applied \(set in project "gone"\)\)/);
});

test('D4 P1: a recorded agentData true still removes agent data after the definition is gone', { skip: !HAS_GIT }, () => {
  const sb = sandbox();
  manifest(sb);
  const dir = project(sb, 'gone', {});
  const repo = gitRepo(sb, 'client');
  let r = cli(sb, ['project', 'apply', 'gone', '--path', repo, '--yes']);
  assert.equal(r.code, 0, r.out);
  const transcripts = claudeTranscripts(sb, repo);
  fs.rmSync(dir, { recursive: true, force: true });
  r = cli(sb, ['project', 'purge', 'gone', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.ok(!fs.existsSync(transcripts), r.out);
});

function oldEngineState(sb) {
  manifest(sb);
  const dir = project(sb, 'old', {});
  const repo = gitRepo(sb, 'client');
  const r = cli(sb, ['project', 'apply', 'old', '--path', repo, '--yes']);
  assert.equal(r.code, 0, r.out);
  const state = JSON.parse(fs.readFileSync(statePath(sb), 'utf8'));
  state.projects.old = { root: state.projects.old.root, appliedAt: state.projects.old.appliedAt };
  fs.writeFileSync(statePath(sb), JSON.stringify(state));
  fs.rmSync(dir, { recursive: true, force: true });
  return claudeTranscripts(sb, repo);
}

test('D4 P1: with no definition and no recorded value (0.1.12 state), purge keeps agent data and names --agent-data', { skip: !HAS_GIT }, () => {
  const sb = sandbox();
  const transcripts = oldEngineState(sb);
  const r = cli(sb, ['project', 'purge', 'old', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.ok(fs.existsSync(transcripts), r.out);
  assert.match(r.out, /Agent data: kept \(the project definition is gone and no agentData value was recorded when it was applied; pass --agent-data to remove agent data\)/);
});

test('D4 P1: with no definition and no recorded value, --agent-data removes agent data', { skip: !HAS_GIT }, () => {
  const sb = sandbox();
  const transcripts = oldEngineState(sb);
  const r = cli(sb, ['project', 'purge', 'old', '--agent-data', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.ok(!fs.existsSync(transcripts), r.out);
});

test('D4: --keep-agent-data and --agent-data together are refused', () => {
  const sb = sandbox();
  manifest(sb);
  project(sb, 'both', {});
  const r = cli(sb, ['project', 'purge', 'both', '--keep-agent-data', '--agent-data', '--yes']);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /pass either --keep-agent-data or --agent-data, not both/);
});

test('D4 P2: purging one of two projects at the same folder lists agent data for review and keeps it', { skip: !HAS_GIT }, () => {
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
  let r = cli(sb, ['project', 'purge', 'mine', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.ok(fs.existsSync(transcripts), r.out);
  assert.match(r.out, /project "pack" also applied at this folder; agent data is listed for review and left in place\. Pass --agent-data to remove it\./);
  assert.match(r.out, /^\s+review\s+claude\s+transcripts/m);
  assert.doesNotMatch(r.out, /^\s+remove\s+claude\s+transcripts/m);
  r = cli(sb, ['project', 'apply', 'mine', '--path', repo, '--yes']);
  assert.equal(r.code, 0, r.out);
  r = cli(sb, ['project', 'purge', 'mine', '--agent-data', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.ok(!fs.existsSync(transcripts), r.out);
});

test('D4 P3: keeping agent data keeps the project memory folder out of git', { skip: !HAS_GIT }, () => {
  const sb = sandbox();
  manifest(sb);
  project(sb, 'mem', { memory: { claude: 'project' }, purge: { agentData: false } });
  const repo = gitRepo(sb, 'client');
  let r = cli(sb, ['project', 'apply', 'mem', '--path', repo, '--yes']);
  assert.equal(r.code, 0, r.out);
  write(path.join(repo, '.agent-layers', 'memory', 'claude', 'MEMORY.md'), 'client facts\n');
  r = cli(sb, ['project', 'purge', 'mem', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.equal(fs.readFileSync(path.join(repo, '.agent-layers', 'memory', 'claude', 'MEMORY.md'), 'utf8'), 'client facts\n');
  assert.equal(gitStatus(repo), '');
  assert.match(fs.readFileSync(path.join(repo, '.git', 'info', 'exclude'), 'utf8'), /^\/\.agent-layers\/$/m);
  assert.match(r.out, /Kept the local agent data folder\(s\) and their \.git\/info\/exclude entries: \/\.agent-layers\//);
});

test('D4 P3: keeping agent data excludes only the custom memory folder, not its parent', { skip: !HAS_GIT }, () => {
  const sb = sandbox();
  manifest(sb);
  project(sb, 'notes', { memory: { claude: 'notes/mem' }, purge: { agentData: false } });
  const repo = gitRepo(sb, 'client');
  let r = cli(sb, ['project', 'apply', 'notes', '--path', repo, '--yes']);
  assert.equal(r.code, 0, r.out);
  write(path.join(repo, 'notes', 'mem', 'MEMORY.md'), 'client facts\n');
  r = cli(sb, ['project', 'purge', 'notes', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.ok(fs.existsSync(path.join(repo, 'notes', 'mem', 'MEMORY.md')));
  assert.equal(gitStatus(repo), '');
  write(path.join(repo, 'notes', 'todo.md'), 'public\n');
  assert.equal(gitStatus(repo), '?? notes/todo.md');
});

test('D4 P3: removing agent data removes a custom memory folder', { skip: !HAS_GIT }, () => {
  const sb = sandbox();
  manifest(sb);
  project(sb, 'notes', { memory: { claude: 'notes/mem' } });
  const repo = gitRepo(sb, 'client');
  let r = cli(sb, ['project', 'apply', 'notes', '--path', repo, '--yes']);
  assert.equal(r.code, 0, r.out);
  write(path.join(repo, 'notes', 'mem', 'MEMORY.md'), 'client facts\n');
  r = cli(sb, ['project', 'purge', 'notes', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.ok(!fs.existsSync(path.join(repo, 'notes', 'mem')), r.out);
  assert.equal(gitStatus(repo), '');
});

test('D4 P3: a custom memory folder that holds tracked files is listed for review, not removed', { skip: !HAS_GIT }, () => {
  const sb = sandbox();
  manifest(sb);
  project(sb, 'docs', { memory: { claude: 'docs' } });
  const repo = gitRepo(sb, 'client');
  write(path.join(repo, 'docs', 'guide.md'), '# Tracked guide\n');
  commit(repo);
  let r = cli(sb, ['project', 'apply', 'docs', '--path', repo, '--yes']);
  assert.equal(r.code, 0, r.out);
  r = cli(sb, ['project', 'purge', 'docs', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.equal(fs.readFileSync(path.join(repo, 'docs', 'guide.md'), 'utf8'), '# Tracked guide\n');
  assert.match(r.out, /review\s+agent-layers\s+Claude memory folder set by memory\.claude, but it holds files tracked by git; check it manually/);
});

test('D4 P4: purge says why agent data is kept and which homes it checks when removing', { skip: !HAS_GIT }, () => {
  const sb = sandbox();
  manifest(sb);
  project(sb, 'quiet', { purge: { agentData: false } });
  project(sb, 'loud', {});
  const repo = gitRepo(sb, 'client');
  const other = gitRepo(sb, 'other');
  let r = cli(sb, ['project', 'apply', 'quiet', '--path', repo, '--yes']);
  assert.equal(r.code, 0, r.out);
  const transcripts = claudeTranscripts(sb, repo);
  r = cli(sb, ['project', 'purge', 'quiet', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.ok(fs.existsSync(transcripts));
  assert.match(r.out, /Agent data: kept \(agentData false, set in project "quiet"\)/);
  r = cli(sb, ['project', 'apply', 'loud', '--path', other, '--yes']);
  assert.equal(r.code, 0, r.out);
  r = cli(sb, ['project', 'purge', 'loud', '--keep-agent-data', '--yes']);
  assert.match(r.out, /Agent data: kept \(--keep-agent-data\)/);
  r = cli(sb, ['project', 'apply', 'loud', '--path', other, '--yes']);
  r = cli(sb, ['project', 'purge', 'loud', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /checked: claude ~\/\.claude, codex ~\/\.codex, gemini ~\/\.gemini, copilot ~\/\.copilot/);
});

function shadowFixture(extendsName = 'team') {
  const sb = sandbox();
  const team = path.join(sb.root, 'team');
  manifest(sb, { extends: [{ name: extendsName, path: team }] });
  write(path.join(team, 'skills', 'review-pr', 'SKILL.md'), '---\nname: review-pr\ndescription: Team review steps.\n---\n\nTeam version.\n');
  write(path.join(sb.source, 'base', 'skills', 'review-pr', 'SKILL.md'), '---\nname: review-pr\ndescription: My review steps.\n---\n\nMy version.\n');
  return sb;
}

test('D4 N1: a personal skill that hides a team skill is a warning in a plain plan', () => {
  const sb = shadowFixture();
  let r = cli(sb, ['plan']);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /warn skills "review-pr" from layer base overrides layer team; the version from extends layer team is not deployed/);
  r = cli(sb, ['plan', '--json']);
  const notes = JSON.parse(r.stdout).notes.filter((n) => /overrides/.test(n.msg));
  assert.deepEqual(notes.map((n) => n.level), ['warn']);
});

test('D4 N1: the warning follows the layer kind, not the name, even for an extends layer named "base"', () => {
  const sb = shadowFixture('base');
  const r = cli(sb, ['plan', '--json']);
  assert.equal(r.code, 0, r.stdout);
  const notes = JSON.parse(r.stdout).notes.filter((n) => /overrides/.test(n.msg));
  assert.deepEqual(notes.map((n) => n.level), ['warn']);
});

test('D4 N2: a plan with only informational notes says they are hidden', () => {
  const sb = sandbox();
  write(path.join(sb.source, 'agent-layers.jsonc'), JSON.stringify({ version: 1, targets: ['claude', 'cursor'] }));
  write(path.join(sb.source, 'base', 'instructions', '00-core.md'), '# Core\n');
  let r = cli(sb, ['plan']);
  assert.equal(r.code, 0, r.out);
  assert.doesNotMatch(r.out, /\nNotes\n/);
  assert.match(r.out, /\(1 informational notes hidden; use --all\)/);
  r = cli(sb, ['plan', '--all']);
  assert.match(r.out, /info cursor: no file-based user instructions/);
  assert.doesNotMatch(r.out, /informational notes hidden/);
});
