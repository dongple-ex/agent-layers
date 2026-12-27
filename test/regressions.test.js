import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseTomlValue } from '../src/formats/toml.js';
import { run } from '../src/util/proc.js';
import { assertOutputsWithin } from '../src/render.js';

const BIN = fileURLToPath(new URL('../bin/agent-layers.js', import.meta.url));
const HAS_GIT = spawnSync('git', ['--version']).status === 0;
const IS_WIN = process.platform === 'win32';

const tempRoots = [];
after(() => {
  for (const dir of tempRoots) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-layers-reg-'));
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

function read(file) {
  return fs.readFileSync(file, 'utf8');
}

function cli(sb, args, { env = {}, cwd } = {}) {
  const r = spawnSync(process.execPath, [BIN, '--home', sb.home, '--source', sb.source, ...args], {
    encoding: 'utf8',
    cwd: cwd || sb.root,
    env: { ...process.env, NO_COLOR: '1', ...env },
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}`, stdout: r.stdout };
}

function manifest(sb, targets, options = {}) {
  write(path.join(sb.source, 'agent-layers.jsonc'), JSON.stringify({ version: 1, targets, options: { secrets: { backend: 'file', mode: 'auto' }, claude: { mcp: 'json' }, ...options } }));
  write(path.join(sb.source, 'base', 'instructions', '00-core.md'), '# Core\n\n- Be precise.\n');
}

function fakeCommand(dir, name, script) {
  fs.mkdirSync(dir, { recursive: true });
  const js = path.join(dir, `${name}.mjs`);
  fs.writeFileSync(js, script);
  if (IS_WIN) {
    fs.writeFileSync(path.join(dir, `${name}.cmd`), `@echo off\r\n"${process.execPath}" "${js}" %*\r\n`);
  } else {
    const sh = path.join(dir, name);
    fs.writeFileSync(sh, `#!/bin/sh\nexec "${process.execPath}" "${js}" "$@"\n`);
    fs.chmodSync(sh, 0o755);
  }
}

const FAKE_CLAUDE = `
import fs from 'node:fs';
const store = process.env.FAKE_CLAUDE_JSON;
const log = process.env.FAKE_CLAUDE_LOG;
const args = process.argv.slice(2);
fs.appendFileSync(log, JSON.stringify(args) + '\\n');
const data = fs.existsSync(store) ? JSON.parse(fs.readFileSync(store, 'utf8')) : {};
data.mcpServers ||= {};
if (args[0] === 'mcp' && args[1] === 'add-json') {
  const cfg = JSON.parse(args[3]);
  if (args[2] === 'failing' && cfg.command === 'new') { process.stderr.write('simulated failure'); process.exit(1); }
  data.mcpServers[args[2]] = cfg;
  fs.writeFileSync(store, JSON.stringify(data, null, 2));
} else if (args[0] === 'mcp' && args[1] === 'remove') {
  if (args[2] === process.env.FAKE_CLAUDE_FAIL_REMOVE) { process.stderr.write('simulated remove failure'); process.exit(1); }
  delete data.mcpServers[args[2]];
  fs.writeFileSync(store, JSON.stringify(data, null, 2));
}
`;

test('#9 windows shims: JSON with quotes, backslashes and %VARS% survives a .cmd round trip', { skip: !IS_WIN }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-layers-shim-'));
  tempRoots.push(dir);
  fakeCommand(dir, 'echoargs', "process.stdout.write(JSON.stringify(process.argv.slice(2)));");
  const tricky = ['{"a":"C:\\\\x\\\\","b":"say \\"hi\\"","c":"%USERPROFILE%","d":"x&y|z<w>!"}', 'trail\\', 'spaced arg', '^caret', ''];
  const r = run(path.join(dir, 'echoargs.cmd'), tricky);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), tricky);
});

test('#2 claude CLI route: conflicts are reported, --force backs up, failed add restores the old server', () => {
  const sb = sandbox();
  manifest(sb, ['claude'], { claude: { mcp: 'cli' } });
  const bin = path.join(sb.root, 'fakebin');
  fakeCommand(bin, 'claude', FAKE_CLAUDE);
  const store = path.join(sb.home, '.claude.json');
  const log = path.join(sb.root, 'claude.log');
  fs.writeFileSync(log, '');
  write(store, JSON.stringify({ mcpServers: { github: { type: 'http', url: 'https://hand-made.example' }, failing: { type: 'stdio', command: 'old', args: [] } } }));
  write(path.join(sb.source, 'base', 'mcp', 'github.jsonc'), JSON.stringify({ command: 'npx', args: ['gh-mcp', '%USERPROFILE%', 'quote"in"arg', 'trail\\'] }));
  const env = { PATH: `${bin}${path.delimiter}${process.env.PATH}`, AGENT_LAYERS_SANDBOX_CLAUDE_CLI: '1', FAKE_CLAUDE_JSON: store, FAKE_CLAUDE_LOG: log };
  let r = cli(sb, ['plan'], { env });
  assert.match(r.out, /conflict/);
  assert.match(r.out, /not managed by agent-layers: github/);
  r = cli(sb, ['apply', '--yes'], { env });
  assert.equal(JSON.parse(read(store)).mcpServers.github.url, 'https://hand-made.example', 'conflicts must not be applied without --force');
  r = cli(sb, ['apply', '--yes', '--force'], { env });
  assert.equal(r.code, 0, r.out);
  const after = JSON.parse(read(store)).mcpServers.github;
  assert.equal(after.command, 'npx');
  assert.deepEqual(after.args, ['gh-mcp', '%USERPROFILE%', 'quote"in"arg', 'trail\\']);
  const backups = fs.readdirSync(path.join(sb.home, '.agent-layers', 'backups'));
  assert.ok(backups.length >= 1, 'the previous ~/.claude.json must be backed up');

  write(path.join(sb.source, 'base', 'mcp', 'failing.jsonc'), JSON.stringify({ command: 'new', args: [] }));
  r = cli(sb, ['apply', '--yes', '--force'], { env });
  assert.notEqual(r.code, 0);
  assert.match(r.out, /previous definition was restored/);
  assert.equal(JSON.parse(read(store)).mcpServers.failing.command, 'old');
});

test('#2 claude CLI route: removals are kept as errors when the CLI is missing', () => {
  const sb = sandbox();
  manifest(sb, ['claude'], { claude: { mcp: 'cli' } });
  const bin = path.join(sb.root, 'fakebin');
  fakeCommand(bin, 'claude', FAKE_CLAUDE);
  const store = path.join(sb.home, '.claude.json');
  const log = path.join(sb.root, 'claude.log');
  fs.writeFileSync(log, '');
  write(path.join(sb.source, 'base', 'mcp', 'svc.jsonc'), JSON.stringify({ command: 'svc', args: [] }));
  const env = { PATH: `${bin}${path.delimiter}${process.env.PATH}`, AGENT_LAYERS_SANDBOX_CLAUDE_CLI: '1', FAKE_CLAUDE_JSON: store, FAKE_CLAUDE_LOG: log };
  let r = cli(sb, ['apply', '--yes'], { env });
  assert.equal(r.code, 0, r.out);
  fs.rmSync(path.join(sb.source, 'base', 'mcp', 'svc.jsonc'));
  const noClaude = { ...env, PATH: process.env.PATH.split(path.delimiter).filter((d) => !fs.existsSync(path.join(d, IS_WIN ? 'claude.exe' : 'claude')) && !fs.existsSync(path.join(d, 'claude.cmd'))).join(path.delimiter) };
  r = cli(sb, ['plan'], { env: noClaude });
  assert.match(r.out, /error/);
  assert.match(r.out, /record is kept/);
  const state = JSON.parse(read(path.join(sb.home, '.agent-layers', 'state.json')));
  assert.ok(Object.values(state.outputs).some((o) => o.type === 'claude-mcp'));
});

test('#3 user and project scopes keep separate records for the same file', { skip: !HAS_GIT }, () => {
  const sb = sandbox();
  manifest(sb, ['claude']);
  write(path.join(sb.source, 'base', 'mcp', 'basesrv.jsonc'), JSON.stringify({ command: 'base', args: [] }));
  const repo = path.join(sb.root, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  spawnSync('git', ['init', '-q', repo]);
  write(path.join(sb.source, 'projects', 'p', 'project.jsonc'), JSON.stringify({ name: 'p', mode: 'private', match: { dirName: ['repo'] } }));
  write(path.join(sb.source, 'projects', 'p', 'mcp', 'projsrv.jsonc'), JSON.stringify({ command: 'proj', args: [] }));
  for (const args of [['apply', '--yes'], ['project', 'apply', '--yes'], ['apply', '--yes'], ['project', 'apply', '--yes']]) {
    const r = cli(sb, args, { cwd: repo });
    assert.equal(r.code, 0, r.out);
  }
  const j = JSON.parse(read(path.join(sb.home, '.claude.json')));
  assert.equal(j.mcpServers.basesrv.command, 'base');
  assert.equal(j.projects[repo.replace(/\\/g, '/')].mcpServers.projsrv.command, 'proj');
});

test('#4 import never writes bearer tokens, token args, settings env secrets or codex tokens', () => {
  const sb = sandbox();
  manifest(sb, ['claude']);
  const token = `ghp_${'A'.repeat(36)}`;
  write(path.join(sb.home, '.claude.json'), JSON.stringify({ mcpServers: { gh: { type: 'http', url: 'https://x', headers: { Authorization: 'Bearer opaque-bearer-value-123' } }, cli: { command: 'tool', args: ['--api-key=plain-key-value-456', '--token', 'next-arg-token-789', token] } } }));
  write(path.join(sb.home, '.claude', 'settings.json'), JSON.stringify({ model: 'opus', env: { ANTHROPIC_AUTH_TOKEN: 'sk-ant-secret-value-000000000000000', SAFE: '1' } }));
  write(path.join(sb.home, '.codex', 'config.toml'), 'model = "m"\nexperimental_bearer_token = "codex-bearer-secret-111"\n');
  const r = cli(sb, ['import', '--yes']);
  assert.equal(r.code, 0, r.out);
  const all = [];
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).forEach((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : all.push(read(path.join(d, e.name)))));
  walk(path.join(sb.source, 'base'));
  const text = all.join('\n');
  for (const secret of ['opaque-bearer-value-123', 'plain-key-value-456', 'next-arg-token-789', token, 'sk-ant-secret-value', 'codex-bearer-secret-111']) {
    assert.ok(!text.includes(secret), `${secret} leaked into the setup repository`);
  }
  assert.match(text, /Bearer \$\{secret:gh\/header-authorization\}/);
  assert.match(text, /--api-key=\$\{secret:cli\//);
  assert.match(r.out, /left out env\.ANTHROPIC_AUTH_TOKEN|left out ANTHROPIC_AUTH_TOKEN/);
});

test('#5 when git cannot list tracked files, existing files are treated as tracked', { skip: !HAS_GIT }, () => {
  const sb = sandbox();
  manifest(sb, ['gemini', 'opencode']);
  const repo = path.join(sb.root, 'client');
  write(path.join(repo, 'AGENTS.md'), '# Team\n');
  write(path.join(repo, 'GEMINI.md'), '# Team gemini\n');
  spawnSync('git', ['init', '-q', repo]);
  write(path.join(sb.source, 'projects', 'c', 'project.jsonc'), JSON.stringify({ name: 'c', mode: 'private', match: { dirName: ['client'] } }));
  write(path.join(sb.source, 'projects', 'c', 'instructions', '00.md'), '# Secret client rule\n');
  const bin = path.join(sb.root, 'fakegit');
  fakeCommand(bin, 'git', "process.stderr.write('fatal: detected dubious ownership'); process.exit(128);");
  const r = cli(sb, ['project', 'apply', '--yes'], { cwd: repo, env: { PATH: `${bin}${path.delimiter}${process.env.PATH}` } });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /could not ask git which files are tracked/);
  assert.equal(read(path.join(repo, 'AGENTS.md')), '# Team\n');
  assert.equal(read(path.join(repo, 'GEMINI.md')), '# Team gemini\n');
});

test('#1 purge refuses unknown names, unrecorded folders without --path, and unsafe roots', () => {
  const sb = sandbox();
  manifest(sb, ['claude']);
  write(path.join(sb.source, 'projects', 'known', 'project.jsonc'), JSON.stringify({ name: 'known', mode: 'private', match: { dirName: ['known'] } }));
  let r = cli(sb, ['project', 'purge', 'typo', '--yes']);
  assert.notEqual(r.code, 0);
  assert.match(r.out, /unknown project "typo"/);
  r = cli(sb, ['project', 'purge', 'known', '--yes']);
  assert.notEqual(r.code, 0);
  assert.match(r.out, /pass --path/);
  r = cli(sb, ['project', 'purge', 'known', '--path', sb.home, '--yes', '--force']);
  assert.notEqual(r.code, 0);
  assert.match(r.out, /refusing to purge/);
  r = cli(sb, ['project', 'purge', 'known', '--path', path.parse(sb.root).root, '--yes', '--force']);
  assert.notEqual(r.code, 0);
  assert.match(r.out, /refusing to purge/);
  r = cli(sb, ['project', 'purge', 'known', '--path', path.join(sb.root, 'other'), '--yes']);
  assert.notEqual(r.code, 0);
  assert.match(r.out, /does not match/);
});

test('#1 purge keeps a Claude folder shared with another path that maps to the same name', async () => {
  const { findAgentData } = await import('../src/project.js');
  const { createContext } = await import('../src/context.js');
  const sb = sandbox();
  const ctx = createContext({ home: sb.home });
  const root = path.join(sb.root, 'sample-a_portal');
  const twin = path.join(sb.root, 'sample-a-portal');
  const dir = path.join(sb.home, '.claude', 'projects', path.resolve(root).replace(/[^A-Za-z0-9]/g, '-'));
  write(path.join(dir, 'a.jsonl'), `${JSON.stringify({ type: 'user', cwd: root })}\n`);
  write(path.join(dir, 'b.jsonl'), `${JSON.stringify({ type: 'user', cwd: twin })}\n`);
  write(path.join(dir, 'memory', 'MEMORY.md'), 'facts\n');
  const items = findAgentData(ctx, root);
  const removable = items.filter((i) => i.remove).map((i) => i.path);
  assert.ok(removable.includes(path.join(dir, 'a.jsonl')));
  assert.ok(!removable.includes(path.join(dir, 'b.jsonl')));
  assert.ok(!removable.includes(dir));
});

test('purge leaves backups of a folder whose name starts with the project folder name', async () => {
  const { findAgentData } = await import('../src/project.js');
  const { createContext } = await import('../src/context.js');
  const sb = sandbox();
  const ctx = createContext({ home: sb.home });
  const app = path.join(sb.root, 'work', 'app');
  const sibling = path.join(sb.root, 'work', 'app_v2');
  const registered = path.join(sb.root, 'work', 'app_old');
  fs.mkdirSync(app, { recursive: true });
  fs.mkdirSync(sibling, { recursive: true });
  const stamp = path.join(sb.home, '.agent-layers', 'backups', '20261111-000000');
  const backupOf = (file) => path.join(stamp, path.resolve(file).replace(/^([A-Za-z]):/, '$1').replace(/[\\/:]+/g, '_'));
  const own = [backupOf(path.join(app, 'AGENTS.md')), backupOf(path.join(app, '.claude', 'settings.json'))];
  const foreign = [backupOf(path.join(sibling, 'AGENTS.md')), backupOf(path.join(registered, 'AGENTS.md'))];
  for (const file of [...own, ...foreign]) {
    write(file, 'backup\n');
  }
  const items = findAgentData(ctx, app, { otherRoots: [registered] }).filter((i) => i.agent === 'agent-layers');
  assert.deepEqual(items.filter((i) => i.remove).map((i) => i.path).sort(), [...own].sort());
  assert.deepEqual(items.filter((i) => !i.remove).map((i) => i.path).sort(), [...foreign].sort());
});

test('#6 purge removes the local memory folder and keeps exclude entries for files it leaves', { skip: !HAS_GIT }, () => {
  const sb = sandbox();
  manifest(sb, ['claude', 'cursor']);
  const repo = path.join(sb.root, 'client');
  fs.mkdirSync(repo, { recursive: true });
  spawnSync('git', ['init', '-q', repo]);
  write(path.join(sb.source, 'projects', 'c', 'project.jsonc'), JSON.stringify({ name: 'c', mode: 'private', match: { dirName: ['client'] }, memory: { claude: 'project' } }));
  write(path.join(sb.source, 'projects', 'c', 'instructions', '00.md'), '# Client rule\n');
  let r = cli(sb, ['project', 'apply', '--yes'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  write(path.join(repo, '.agent-layers', 'memory', 'claude', 'MEMORY.md'), 'client facts\n');
  write(path.join(repo, '.cursor', 'rules', 'agent-layers-c.mdc'), 'edited by hand\n');
  r = cli(sb, ['project', 'purge', 'c', '--yes'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  assert.ok(!fs.existsSync(path.join(repo, '.agent-layers')), 'the memory folder must be removed');
  assert.ok(fs.existsSync(path.join(repo, '.cursor', 'rules', 'agent-layers-c.mdc')), 'locally edited files are kept');
  const status = spawnSync('git', ['-C', repo, 'status', '--porcelain', '--untracked-files=all'], { encoding: 'utf8' }).stdout;
  assert.equal(status.trim(), '', `kept files must stay excluded, got:\n${status}`);
});

function privateIgnoreFixture(t, { memory = false } = {}) {
  const sb = sandbox();
  t.after(() => fs.rmSync(sb.root, { recursive: true, force: true }));
  manifest(sb, ['claude']);
  const repo = path.join(sb.root, 'client');
  fs.mkdirSync(repo, { recursive: true });
  syncGit(['init', '-q', repo]);
  const project = path.join(sb.source, 'projects', 'private-ignore');
  write(path.join(project, 'project.jsonc'), JSON.stringify({ name: 'private-ignore', mode: 'private', ...(memory ? { memory: { claude: 'memory[1]/claude' } } : {}) }));
  write(path.join(project, 'commands', 'fix[1].md'), '# Private command\n');
  write(path.join(project, 'commands', 'plain.md'), '# Plain command\n');
  const files = ['note[1].md', 'docs[1]/note.md', '!private.md', '#private.md', 'space name.md'];
  if (!IS_WIN) {
    files.push('star*.md', 'question?.md', 'trailing.md ', 'back\\slash.md');
  }
  for (const name of files) {
    write(path.join(project, 'files', 'project', name), '# Private file\n');
  }
  const generated = ['.claude/commands/fix[1].md', '.claude/commands/plain.md', ...files];
  const apply = () => {
    const r = cli(sb, ['project', 'apply', 'private-ignore', '--path', repo, '--yes']);
    assert.equal(r.code, 0, r.out);
  };
  return { sb, repo, generated, apply };
}

test('private ignore patterns exclude literal filenames and memory directories without hiding similar files', { skip: !HAS_GIT }, (t) => {
  const { repo, generated, apply } = privateIgnoreFixture(t, { memory: true });
  apply();
  apply();
  write(path.join(repo, 'memory[1]', 'claude', 'MEMORY.md'), 'private memory\n');
  for (const name of [...generated, 'memory[1]/claude/MEMORY.md']) {
    assert.ok(fs.existsSync(path.join(repo, name)), name);
    assert.match(syncGit(['-C', repo, 'check-ignore', '-v', '--', name]), /info\/exclude/);
  }
  assert.equal(syncGit(['-C', repo, 'status', '--porcelain', '--untracked-files=all']), '');
  assert.equal(syncGit(['-C', repo, 'add', '--dry-run', '.']), '');
  const publicFiles = ['.claude/commands/fix1.md', 'note1.md', 'docs1/note.md', 'memory1/claude/MEMORY.md'];
  if (!IS_WIN) {
    publicFiles.push('star-public.md', 'question1.md', 'trailing.md', 'backslash.md');
  }
  for (const name of publicFiles) {
    write(path.join(repo, name), '# Public file\n');
    const r = spawnSync('git', ['-C', repo, 'check-ignore', '--', name], { encoding: 'utf8' });
    assert.equal(r.status, 1, name + ': ' + r.stdout + r.stderr);
  }
  const staged = syncGit(['-C', repo, 'add', '--dry-run', '.']);
  for (const name of publicFiles) {
    assert.ok(staged.includes(name), staged);
  }
});

test('private ignore patterns remain literal when purge preserves edited files', { skip: !HAS_GIT }, (t) => {
  const { sb, repo, generated, apply } = privateIgnoreFixture(t);
  apply();
  for (const name of generated) {
    write(path.join(repo, name), '# Locally edited private file\n');
  }
  const r = cli(sb, ['project', 'purge', 'private-ignore', '--path', repo, '--keep-agent-data', '--yes']);
  assert.equal(r.code, 0, r.out);
  for (const name of generated) {
    assert.equal(read(path.join(repo, name)), '# Locally edited private file\n');
    assert.match(syncGit(['-C', repo, 'check-ignore', '-v', '--', name]), /info\/exclude/);
  }
  assert.equal(syncGit(['-C', repo, 'status', '--porcelain', '--untracked-files=all']), '');
  assert.equal(syncGit(['-C', repo, 'add', '--dry-run', '.']), '');
});

test('#7 apply skips files that changed after the plan was made', async () => {
  const { buildPlan, applyPlan } = await import('../src/engine.js');
  const sb = sandbox();
  const ctx = { paths: { stateDir: path.join(sb.home, '.agent-layers') } };
  const file = path.join(sb.home, 'settings.json');
  write(file, '{"a":1}\n');
  const state = { version: 1, outputs: {}, projects: {}, history: [] };
  const o = { id: 'user|json|x', type: 'json', path: file, fragment: { b: 2 }, atomic: [], adapters: new Set(['claude']) };
  const plan = buildPlan(ctx, { outputs: [o], state, scopeKey: 'user' });
  write(file, '{"a":1,"agentWroteThis":true}\n');
  const results = applyPlan(ctx, plan, state, { scope: 'user' });
  assert.equal(results[0].status, 'skipped');
  assert.match(results[0].error, /changed after the plan/);
  assert.deepEqual(JSON.parse(read(file)), { a: 1, agentWroteThis: true });
});

test('#8 linked skill folders are never written through', () => {
  const sb = sandbox();
  manifest(sb, ['claude']);
  write(path.join(sb.source, 'base', 'skills', 'demo', 'SKILL.md'), '---\nname: demo\ndescription: d\n---\n# Demo\n');
  const target = path.join(sb.root, 'dev', 'demo');
  write(path.join(target, 'mine.txt'), 'keep me\n');
  fs.mkdirSync(path.join(sb.home, '.claude', 'skills'), { recursive: true });
  try {
    fs.symlinkSync(target, path.join(sb.home, '.claude', 'skills', 'demo'), IS_WIN ? 'junction' : 'dir');
  } catch {
    return;
  }
  const r = cli(sb, ['apply', '--yes', '--force']);
  assert.match(r.out, /does not write through linked folders/);
  assert.equal(read(path.join(target, 'mine.txt')), 'keep me\n');
  assert.ok(!fs.existsSync(path.join(target, 'SKILL.md')));
});

test('#10 materialized secrets are redacted in plan --diff and --json output', () => {
  const sb = sandbox();
  manifest(sb, ['copilot'], { secrets: { backend: 'file', mode: 'materialize' } });
  write(path.join(sb.source, 'base', 'mcp', 'remote.jsonc'), JSON.stringify({ transport: 'http', url: 'https://x.example/mcp', headers: { Authorization: 'Bearer ${secret:remote/token}' } }));
  const env = { AGENT_LAYERS_SECRET_REMOTE_TOKEN: 'materialized-secret-value-42' };
  let r = cli(sb, ['plan', '--diff'], { env });
  assert.match(r.out, /mcp-config\.json/);
  assert.doesNotMatch(r.out, /materialized-secret-value-42/);
  r = cli(sb, ['plan', '--json'], { env });
  assert.doesNotMatch(r.out, /materialized-secret-value-42/);
});

test('#10 auto mode does not write HTTP secrets into agents without env references', () => {
  const sb = sandbox();
  manifest(sb, ['copilot']);
  write(path.join(sb.source, 'base', 'mcp', 'remote.jsonc'), JSON.stringify({ transport: 'http', url: 'https://x.example/mcp', headers: { Authorization: 'Bearer ${secret:remote/token}' } }));
  const r = cli(sb, ['apply', '--yes'], { env: { AGENT_LAYERS_SECRET_REMOTE_TOKEN: 'never-written-777' } });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /not written for it/);
  const f = path.join(sb.home, '.copilot', 'mcp-config.json');
  assert.ok(!fs.existsSync(f) || !read(f).includes('never-written-777'));
});

test('#11 the CLAUDE.md shim is stable across repeated applies', { skip: !HAS_GIT }, () => {
  const sb = sandbox();
  manifest(sb, ['claude']);
  const repo = path.join(sb.root, 'team');
  write(path.join(repo, 'CLAUDE.md'), '# Claude notes\n');
  spawnSync('git', ['init', '-q', repo]);
  write(path.join(sb.source, 'projects', 't', 'project.jsonc'), JSON.stringify({ name: 't', mode: 'shared', match: { dirName: ['team'] } }));
  write(path.join(sb.source, 'projects', 't', 'instructions', '00.md'), '# Team\n');
  const snapshots = [];
  for (let i = 0; i < 3; i += 1) {
    const r = cli(sb, ['project', 'apply', '--yes'], { cwd: repo });
    assert.equal(r.code, 0, r.out);
    snapshots.push(read(path.join(repo, 'CLAUDE.md')));
  }
  assert.match(snapshots[0], /@AGENTS\.md/);
  assert.equal(snapshots[1], snapshots[0]);
  assert.equal(snapshots[2], snapshots[0]);
});

test('#12 file modes are kept and executable bits are copied', { skip: IS_WIN }, () => {
  const sb = sandbox();
  manifest(sb, ['claude']);
  write(path.join(sb.source, 'base', 'files', 'claude', 'statusline.sh'), '#!/bin/sh\necho hi\n');
  fs.chmodSync(path.join(sb.source, 'base', 'files', 'claude', 'statusline.sh'), 0o755);
  write(path.join(sb.home, '.claude', 'settings.json'), '{}\n');
  fs.chmodSync(path.join(sb.home, '.claude', 'settings.json'), 0o600);
  write(path.join(sb.source, 'base', 'settings', 'claude.json'), JSON.stringify({ model: 'x' }));
  const r = cli(sb, ['apply', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.equal(fs.statSync(path.join(sb.home, '.claude', 'statusline.sh')).mode & 0o111, 0o111);
  assert.equal(fs.statSync(path.join(sb.home, '.claude', 'settings.json')).mode & 0o777, 0o600);
});

test('#13 JSON files with comments are not rewritten without --force', () => {
  const sb = sandbox();
  manifest(sb, ['gemini']);
  write(path.join(sb.home, '.gemini', 'settings.json'), '{\n  // my note\n  "ui": { "theme": "dark" }\n}\n');
  const r = cli(sb, ['apply', '--yes']);
  assert.match(r.out, /comments or trailing commas/);
  assert.match(read(path.join(sb.home, '.gemini', 'settings.json')), /\/\/ my note/);
});

test('secret fields are masked in diff text while references and other values stay readable', async () => {
  const { maskSecretFields } = await import('../src/util/redact.js');
  const masked = maskSecretFields([
    '    -SERVICENOW_BROWSER_PASSWORD = "toml-secret-1"',
    '    ~ svc: {"command":"uvx","env":{"API_KEY":"json-secret-2","MODE":"browser"}} -> {}',
    '    -INSTANCE_CONFIG = "{\\"prod\\":{\\"url\\":\\"https://x\\",\\"password\\":\\"nested-secret-3\\"}}"',
    '    +args = ["exec", "--env", "SVC_PASSWORD=@@secret:svc/password@@", "--token", "${secret:svc/token}"]',
    '    +"TOKEN": "${SVC_TOKEN}", "use_token": true',
    '    -DB_PASSWORD = "unterminated-secret-4',
    '    SERVICENOW_AUTH_TYPE = "browser"',
  ].join('\n'));
  for (const s of ['toml-secret-1', 'json-secret-2', 'nested-secret-3', 'unterminated-secret-4']) {
    assert.doesNotMatch(masked, new RegExp(s));
  }
  assert.match(masked, /"MODE":"browser"/);
  assert.match(masked, /\\"url\\":\\"https:\/\/x\\"/);
  assert.match(masked, /SVC_PASSWORD=@@secret:svc\/password@@/);
  assert.match(masked, /\$\{secret:svc\/token\}/);
  assert.match(masked, /"TOKEN": "\$\{SVC_TOKEN\}", "use_token": true/);
  assert.match(masked, /SERVICENOW_AUTH_TYPE = "browser"$/);
  assert.equal(masked.split('\n').length, 7);
});

test('plan --diff does not print plaintext secrets that already exist in a conflicting file', () => {
  const sb = sandbox();
  manifest(sb, ['codex']);
  write(path.join(sb.source, 'base', 'mcp', 'svc.jsonc'), JSON.stringify({ command: 'uvx', args: ['svc-mcp'], env: { SVC_PASSWORD: '${secret:svc/password}' } }));
  write(path.join(sb.home, '.codex', 'config.toml'), [
    'model = "gpt-x"',
    '',
    '[mcp_servers.svc]',
    'command = "old-svc"',
    '',
    '[mcp_servers.svc.env]',
    'SVC_PASSWORD = "plain-secret-123"',
    'INSTANCE_CONFIG = "{\\"prod\\":{\\"password\\":\\"nested-secret-789\\"}}"',
    '',
  ].join('\n'));
  const r = cli(sb, ['plan', '--diff'], { env: { AGENT_LAYERS_SECRET_SVC_PASSWORD: 'keychain-value-456' } });
  assert.match(r.out, /conflict/);
  assert.match(r.out, /SVC_PASSWORD/);
  assert.doesNotMatch(r.out, /plain-secret-123|nested-secret-789|keychain-value-456/);
});

test('auth headers, cookies, URL credentials and both sides of a changed value are masked in diff text', async () => {
  const { maskSecretFields } = await import('../src/util/redact.js');
  const masked = maskSecretFields([
    '    +"Authorization": "Bearer fixture-auth-1"',
    '    -Proxy-Authorization = "Basic fixture-auth-2"',
    '    +"Cookie": "session=fixture-cookie-3"',
    '    +"GITHUB_PAT": "fixture-pat-4"',
    '    +"X-Auth": "fixture-auth-5", "SN_AUTH": "admin:fixture-auth-6"',
    '    +"DATABASE_URL": "postgres://user:fixture-pw-7@db.internal/app"',
    '    +url = "https://x.example/mcp?mode=a&key=fixture-key-8&sig=fixture-sig-9"',
    '    ~ env.GITHUB_TOKEN: "fixture-old-10" -> "fixture-new-11"',
    '    ~ headers.Authorization: "Bearer ${SVC_AUTH}" -> "Bearer fixture-new-12"',
    `    ~ env.API_TOKEN: "fixture-long-13${'x'.repeat(62)}... -> "fixture-new-14"`,
    '    ~ env.SVC_PASSWORD: "fixture-old-15" -> "${secret:svc/password}"',
    '    SERVICENOW_AUTH_TYPE = "browser"',
    '    +"url": "https://user@host.example:8443/path", "author": "someone"',
    '    +"Authorization": "Bearer ${SVC_AUTH}"',
  ].join('\n'));
  assert.doesNotMatch(masked, /fixture-/);
  assert.match(masked, /"DATABASE_URL": "postgres:\/\/user:\*\*\*@db\.internal\/app"/);
  assert.match(masked, /https:\/\/x\.example\/mcp\?mode=a&key=\*\*\*"/);
  assert.match(masked, /~ env\.GITHUB_TOKEN: "\*\*\*" -> "\*\*\*"/);
  assert.match(masked, /~ headers\.Authorization: "Bearer \$\{SVC_AUTH\}" -> "\*\*\*"/);
  assert.match(masked, /~ env\.API_TOKEN: "\*\*\*" -> "\*\*\*"/);
  assert.match(masked, /~ env\.SVC_PASSWORD: "\*\*\*" -> "\$\{secret:svc\/password\}"/);
  assert.match(masked, /SERVICENOW_AUTH_TYPE = "browser"/);
  assert.match(masked, /"url": "https:\/\/user@host\.example:8443\/path", "author": "someone"/);
  assert.match(masked, /\+"Authorization": "Bearer \$\{SVC_AUTH\}"$/);
  assert.equal(masked.split('\n').length, 14);
});

test('plan --diff does not print an Authorization header, a cookie or a URL password from a conflicting file', () => {
  const sb = sandbox();
  manifest(sb, ['claude']);
  write(path.join(sb.source, 'base', 'mcp', 'svc.jsonc'), JSON.stringify({ url: 'https://svc.example/mcp', headers: { Authorization: 'Bearer ${SVC_AUTH}' } }));
  write(path.join(sb.home, '.claude.json'), JSON.stringify({
    mcpServers: {
      svc: { type: 'http', url: 'https://svc.example/mcp', headers: { Authorization: 'Bearer fixture-header-1', Cookie: 'session=fixture-cookie-2' } },
      db: { command: 'db-mcp', env: { DATABASE_URL: 'postgres://user:fixture-pw-3@db.internal/app' } },
    },
  }, null, 2));
  const r = cli(sb, ['plan', '--diff']);
  assert.match(r.out, /conflict/);
  assert.match(r.out, /Authorization/);
  assert.match(r.out, /Bearer \$\{SVC_AUTH\}/);
  assert.doesNotMatch(r.out, /fixture-/);
});

test('doctor finds plaintext secrets in project .codex/config.toml and inside JSON strings', async () => {
  const { projectSecretChecks } = await import('../src/doctor.js');
  const sb = sandbox();
  const root = path.join(sb.root, 'proj');
  write(path.join(root, '.codex', 'config.toml'), [
    '[mcp_servers.svc.env]',
    'SVC_PASSWORD = "plain-secret-123"',
    'INSTANCE_CONFIG = "{\\"prod\\":{\\"password\\":\\"nested-secret-789\\"}}"',
    'SVC_MODE = "browser"',
    '',
  ].join('\n'));
  write(path.join(root, '.mcp.json'), JSON.stringify({ mcpServers: { svc: { command: 'uvx', env: { SVC_PASSWORD: '${SVC_PASSWORD}' } } } }));
  const checks = projectSecretChecks(root);
  assert.equal(checks.length, 1);
  assert.equal(checks[0].level, 'error');
  assert.match(checks[0].msg, /\.codex[\\/]config\.toml/);
  assert.match(checks[0].msg, /mcp_servers\.svc\.env\.SVC_PASSWORD/);
  assert.match(checks[0].msg, /mcp_servers\.svc\.env\.INSTANCE_CONFIG\.prod\.password/);
  assert.doesNotMatch(checks[0].msg, /SVC_MODE|plain-secret-123|nested-secret-789/);
});

test('doctor checks the Antigravity and Copilot project MCP files that agent-layers writes', async () => {
  const { projectSecretChecks } = await import('../src/doctor.js');
  const sb = sandbox();
  const root = path.join(sb.root, 'proj');
  const server = { mcpServers: { svc: { command: 'node', env: { SVC_TOKEN: 'plain-secret-123' } } } };
  write(path.join(root, '.agents', 'mcp_config.json'), JSON.stringify(server));
  write(path.join(root, '.github', 'mcp.json'), JSON.stringify(server));
  const checks = projectSecretChecks(root);
  assert.equal(checks.length, 2);
  assert.ok(checks.some((c) => /\.agents[\\/]mcp_config\.json/.test(c.msg)));
  assert.ok(checks.some((c) => /\.github[\\/]mcp\.json/.test(c.msg)));
  assert.ok(checks.every((c) => c.level === 'error' && /mcpServers\.svc\.env\.SVC_TOKEN/.test(c.msg)));
  assert.ok(checks.every((c) => !/plain-secret-123/.test(c.msg)));
});

test('doctor finds a secret given as the argument after --password, --token or --secret', async () => {
  const { projectSecretChecks } = await import('../src/doctor.js');
  const sb = sandbox();
  const root = path.join(sb.root, 'proj');
  const args = ['--user', 'admin', '--password', 'plain-secret-123', '-token', 'plain-secret-456', '--secret', '${SVC_SECRET}', '--token', '@@secret:svc/token@@', '--password', '--verbose', '--token-file', 'C:/keys/token.txt'];
  write(path.join(root, '.mcp.json'), JSON.stringify({ mcpServers: { svc: { command: 'node', args } } }));
  const checks = projectSecretChecks(root);
  assert.equal(checks.length, 1);
  assert.match(checks[0].msg, /mcpServers\.svc\.args\[3\], mcpServers\.svc\.args\[5\]; /);
  assert.doesNotMatch(checks[0].msg, /plain-secret-123|plain-secret-456/);
});

test('doctor checks ~/.gemini/config/mcp_config.json outside a git repository', () => {
  const sb = sandbox();
  write(path.join(sb.home, '.gemini', 'config', 'mcp_config.json'), JSON.stringify({ mcpServers: { svc: { command: 'node', env: { SVC_TOKEN: 'plain-secret-123' } } } }));
  const r = cli(sb, ['doctor', '--fast'], { cwd: sb.root });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /warn antigravity: ~\/\.gemini\/config\/mcp_config\.json has possible plaintext secrets at mcpServers\.svc\.env\.SVC_TOKEN/);
  assert.doesNotMatch(r.out, /plain-secret-123/);
});

const FAKE_NPM = `
import fs from 'node:fs';
fs.appendFileSync(process.env.FAKE_NPM_LOG, JSON.stringify(process.argv.slice(2)) + '\\n');
process.stdout.write(process.env.FAKE_NPM_OUT || '');
process.exit(Number(process.env.FAKE_NPM_CODE || 0));
`;

function fakeNpm(sb) {
  const bin = path.join(sb.root, 'fakebin');
  fakeCommand(bin, 'npm', FAKE_NPM);
  const log = path.join(sb.root, 'npm.log');
  fs.writeFileSync(log, '');
  return { log, env: (out, code = 0) => ({ PATH: bin, FAKE_NPM_LOG: log, FAKE_NPM_OUT: out, FAKE_NPM_CODE: String(code) }) };
}

test('doctor compares the installed version with npm and recommends an update command', () => {
  const installed = JSON.parse(read(new URL('../package.json', import.meta.url))).version;
  const repo = path.dirname(path.dirname(BIN));
  const sb = sandbox();
  const npm = fakeNpm(sb);
  const unknown = `${installed} (latest version unknown: npm view failed)`;
  const cases = [
    { out: '99.0.0\n', status: 'outdated', latest: '99.0.0', row: `${installed} (latest 99.0.0)`, command: `git -C "${repo}" pull` },
    { out: `${installed}\n`, status: 'latest', latest: installed, row: `${installed} (latest)` },
    { out: '0.0.1\n', status: 'newer', latest: '0.0.1', row: `${installed} (newer than npm 0.0.1)` },
    { out: '99.0.0\n', code: 1, status: 'unknown', row: unknown },
    { out: '99.0.0\u001b[31m\n', status: 'unknown', row: unknown },
  ];
  for (const c of cases) {
    const r = cli(sb, ['doctor', '--json'], { env: npm.env(c.out, c.code) });
    assert.equal(r.code, 0, r.out);
    const report = JSON.parse(r.stdout);
    assert.deepEqual(report.update, { installed, latest: c.latest || null, status: c.status, command: c.command || null });
    assert.equal(report.env.find(([k]) => k === 'agent-layers')[1], c.row);
    assert.equal(report.checks.some((x) => /is available/.test(x.msg)), c.status === 'outdated');
  }
  const calls = read(npm.log).trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(calls.length, cases.length);
  assert.deepEqual(calls[0], ['view', 'agent-layers', 'version', '--prefer-online', '--fetch-retries=0', '--fetch-timeout=10000']);

  const r = cli(sb, ['doctor'], { env: npm.env('99.0.0\n') });
  assert.equal(r.code, 0, r.out);
  assert.ok(r.out.includes(`warn agent-layers 99.0.0 is available (installed ${installed}). Update: git -C "${repo}" pull`), r.out);
});

test('doctor --fast skips the npm version lookup', () => {
  const sb = sandbox();
  const npm = fakeNpm(sb);
  const r = cli(sb, ['doctor', '--fast', '--json'], { env: npm.env('99.0.0\n') });
  assert.equal(r.code, 0, r.out);
  const report = JSON.parse(r.stdout);
  assert.equal(report.update.status, 'skipped');
  assert.equal(report.update.command, null);
  assert.equal(read(npm.log), '');
});

test('update command follows the install location, and versions compare numerically', async () => {
  const { updateCommand, compareVersions } = await import('../src/doctor.js');
  const root = path.join(os.tmpdir(), 'agent-layers-paths');
  assert.equal(updateCommand(path.join(root, 'npm-cache', '_npx', 'a1b2', 'node_modules', 'agent-layers', 'bin', 'agent-layers.js'), '0.2.0'), 'npx agent-layers@latest');
  assert.equal(updateCommand(path.join(root, 'npm', 'node_modules', 'agent-layers', 'bin', 'agent-layers.js'), '0.2.0'), 'npm install --global agent-layers@0.2.0');
  assert.equal(updateCommand(path.join(root, 'clone', 'bin', 'agent-layers.js'), '0.2.0'), `git -C "${path.join(root, 'clone')}" pull`);
  assert.equal(compareVersions('0.1.10', '0.1.9'), 1);
  assert.equal(compareVersions('0.9.9', '1.0.0'), -1);
  assert.equal(compareVersions('0.2.0', '0.2.0'), 0);
  assert.equal(compareVersions('0.2.0-beta.1', '0.2.0'), -1);
  assert.equal(compareVersions('0.2.0', '0.2.0-beta.1'), 1);
});

test('remote URLs with ports and trailing .git/ normalize to host/org/repo', async () => {
  const { normalizeRemote } = await import('../src/project.js');
  assert.equal(normalizeRemote('ssh://git@host.example:22/org/repo.git/'), 'host.example/org/repo');
  assert.equal(normalizeRemote('git@github.com:sample-a/portal.git'), 'github.com/sample-a/portal');
  assert.equal(normalizeRemote('https://user@dev.azure.com/org/proj/_git/repo'), 'dev.azure.com/org/proj/_git/repo');
});

test('#14 purge deletes config files it created once they are empty, and the folders it created', { skip: !HAS_GIT }, () => {
  const sb = sandbox();
  manifest(sb, ['claude', 'codex', 'gemini', 'antigravity', 'copilot']);
  const repo = path.join(sb.root, 'tidy');
  write(path.join(repo, 'README.md'), '# tidy\n');
  write(path.join(repo, '.github', 'workflows', 'ci.yml'), 'on: push\n');
  write(path.join(repo, '.gitignore'), '/.gemini/\n');
  spawnSync('git', ['init', '-q', repo]);
  spawnSync('git', ['-C', repo, 'add', '.']);
  spawnSync('git', ['-C', repo, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init']);
  write(path.join(repo, '.gemini', 'settings.json'), '{}\n');
  write(path.join(sb.source, 'projects', 't', 'project.jsonc'), JSON.stringify({ name: 't', mode: 'private', match: { dirName: ['tidy'] } }));
  write(path.join(sb.source, 'projects', 't', 'instructions', '00.md'), '# Trial\n');
  write(path.join(sb.source, 'projects', 't', 'mcp', 'srv.jsonc'), JSON.stringify({ command: 'srv', args: [] }));
  let r = cli(sb, ['project', 'apply', '--yes'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  assert.match(read(path.join(repo, '.codex', 'config.toml')), /developer_instructions/);
  assert.ok(fs.existsSync(path.join(repo, '.agents', 'mcp_config.json')));
  assert.match(read(path.join(repo, '.gemini', 'settings.json')), /srv/);
  r = cli(sb, ['project', 'purge', 't', '--yes'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  for (const rel of ['.codex', '.claude', '.agents', path.join('.github', 'instructions'), path.join('.github', 'mcp.json')]) {
    assert.ok(!fs.existsSync(path.join(repo, rel)), `${rel} should be gone after purge`);
  }
  assert.equal(read(path.join(repo, '.github', 'workflows', 'ci.yml')), 'on: push\n');
  assert.deepEqual(JSON.parse(read(path.join(repo, '.gemini', 'settings.json'))), {}, 'a file that existed before apply is kept');
  assert.ok(fs.existsSync(path.join(repo, '.git', 'info')));
  const status = spawnSync('git', ['-C', repo, 'status', '--porcelain'], { encoding: 'utf8' }).stdout;
  assert.equal(status.trim(), '', `git status must stay clean, got:\n${status}`);
});

test('#15 purge results name the block they removed, and the source hint follows git', { skip: !HAS_GIT }, () => {
  const sb = sandbox();
  manifest(sb, ['claude']);
  const repo = path.join(sb.root, 'hint');
  write(path.join(repo, 'README.md'), '# hint\n');
  spawnSync('git', ['init', '-q', repo]);
  const layer = (name) => {
    write(path.join(sb.source, 'projects', name, 'project.jsonc'), JSON.stringify({ name, mode: 'private', match: { dirName: ['hint'] } }));
    write(path.join(sb.source, 'projects', name, 'instructions', '00.md'), '# Hint\n');
  };
  const purge = (name) => {
    let r = cli(sb, ['project', 'apply', name, '--yes'], { cwd: repo });
    assert.equal(r.code, 0, r.out);
    r = cli(sb, ['project', 'purge', name, '--remove-source', '--yes'], { cwd: repo });
    assert.equal(r.code, 0, r.out);
    return r.out;
  };
  layer('a');
  let out = purge('a');
  assert.match(out, /done\s+remove\s+block\s+.*exclude\s+\[project\.a\]/);
  assert.match(out, /done\s+remove\s+file\s+.*project-a\.md/);
  assert.match(out, /If the setup repository uses git, commit the deletion/);
  spawnSync('git', ['init', '-q', sb.source]);
  layer('b');
  out = purge('b');
  assert.match(out, /It was never committed, so there is nothing to commit/);
  layer('c');
  spawnSync('git', ['-C', sb.source, 'add', '.']);
  spawnSync('git', ['-C', sb.source, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'c']);
  out = purge('c');
  assert.match(out, /Commit the deletion in the setup repository/);
  assert.ok(!fs.existsSync(path.join(sb.source, 'projects', 'c')));
});

function extendsManifest(sb, ext) {
  manifest(sb, ['claude']);
  const m = JSON.parse(read(path.join(sb.source, 'agent-layers.jsonc')));
  write(path.join(sb.source, 'agent-layers.jsonc'), JSON.stringify({ ...m, extends: ext }));
}

function sharedProject(dir, name, match) {
  write(path.join(dir, name, 'project.jsonc'), JSON.stringify({ name, mode: 'private', match: { dirName: [match] } }));
  write(path.join(dir, name, 'instructions', '00.md'), `# ${name}\n\n- Shared rule for ${name}.\n`);
}

function gitFolder(dir) {
  write(path.join(dir, 'README.md'), '# repo\n');
  spawnSync('git', ['init', '-q', dir]);
}

test('#16 extends projects: a project from another setup repository is listed, detected and applied', { skip: !HAS_GIT }, () => {
  const sb = sandbox();
  extendsManifest(sb, [{ name: 'team', projects: '../team-setup/projects' }]);
  sharedProject(path.join(sb.root, 'team-setup', 'projects'), 'sample-a', 'sample-a-repo');
  const repo = path.join(sb.root, 'sample-a-repo');
  gitFolder(repo);
  let r = cli(sb, ['project', 'list']);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /sample-a\s+extends:team/);
  r = cli(sb, ['project', 'detect'], { cwd: repo });
  assert.match(r.out, /-> sample-a \(matched by/);
  r = cli(sb, ['project', 'apply', '--yes'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  assert.match(read(path.join(repo, '.claude', 'rules', 'agent-layers', 'project-sample-a.md')), /Shared rule for sample-a/);
  r = cli(sb, ['apply', '--yes']);
  assert.equal(r.code, 0, r.out);
  r = cli(sb, ['validate']);
  assert.equal(r.code, 0, r.out);
});

test('#17 extends projects: a name defined twice is an error, and init refuses names taken by extends', () => {
  const sb = sandbox();
  extendsManifest(sb, [{ name: 'team', projects: '../team-setup/projects' }]);
  const shared = path.join(sb.root, 'team-setup', 'projects');
  sharedProject(shared, 'taken', 'taken-repo');
  let r = cli(sb, ['project', 'init', 'taken']);
  assert.notEqual(r.code, 0);
  assert.match(r.out, /project "taken" already exists in/);
  assert.ok(!fs.existsSync(path.join(sb.source, 'projects', 'taken')));
  sharedProject(shared, 'dup', 'dup-repo');
  sharedProject(path.join(sb.source, 'projects'), 'dup', 'dup-repo');
  r = cli(sb, ['project', 'list']);
  assert.notEqual(r.code, 0);
  assert.match(r.out, /project "dup" is defined twice/);
  r = cli(sb, ['validate']);
  assert.notEqual(r.code, 0);
  assert.match(r.out, /project "dup" is defined twice/);
});

test('#18 extends projects: purge --remove-source never deletes a project of another repository', { skip: !HAS_GIT }, () => {
  const sb = sandbox();
  extendsManifest(sb, [{ name: 'team', projects: '../team-setup/projects' }]);
  const shared = path.join(sb.root, 'team-setup', 'projects');
  sharedProject(shared, 'sample-a', 'sample-a-repo');
  const repo = path.join(sb.root, 'sample-a-repo');
  gitFolder(repo);
  const rule = path.join(repo, '.claude', 'rules', 'agent-layers', 'project-sample-a.md');
  let r = cli(sb, ['project', 'apply', '--yes'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  r = cli(sb, ['project', 'purge', 'sample-a', '--remove-source', '--yes'], { cwd: repo });
  assert.notEqual(r.code, 0);
  assert.match(r.out, /comes from extends layer "team"/);
  assert.ok(fs.existsSync(path.join(shared, 'sample-a', 'project.jsonc')));
  assert.ok(fs.existsSync(rule), 'a refused purge must not remove anything');
  r = cli(sb, ['project', 'purge', 'sample-a', '--yes'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  assert.ok(!fs.existsSync(rule));
  assert.ok(fs.existsSync(path.join(shared, 'sample-a', 'project.jsonc')));
});

test('#19 extends projects: a missing folder is reported unless optional, and sync clones then pulls it', { skip: !HAS_GIT }, () => {
  const sb = sandbox();
  extendsManifest(sb, [{ name: 'team', projects: '../team-clone/projects' }]);
  let r = cli(sb, ['validate']);
  assert.notEqual(r.code, 0);
  assert.match(r.out, /extends "team": projects folder not found/);
  r = cli(sb, ['apply', '--yes']);
  assert.equal(r.code, 0, r.out);
  extendsManifest(sb, [{ name: 'team', projects: '../team-clone/projects', optional: true }]);
  r = cli(sb, ['validate']);
  assert.equal(r.code, 0, r.out);
  const origin = path.join(sb.root, 'team-origin');
  sharedProject(path.join(origin, 'projects'), 'sample-a', 'sample-a-repo');
  spawnSync('git', ['init', '-q', origin]);
  spawnSync('git', ['-C', origin, 'add', '.']);
  spawnSync('git', ['-C', origin, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init']);
  extendsManifest(sb, [{ name: 'team', projects: '../team-clone/projects', git: origin }]);
  r = cli(sb, ['sync', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.ok(fs.existsSync(path.join(sb.root, 'team-clone', 'projects', 'sample-a', 'project.jsonc')));
  r = cli(sb, ['sync', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /git pull --ff-only \(.*team-clone\)/);
  r = cli(sb, ['project', 'list']);
  assert.match(r.out, /sample-a\s+extends:team/);
});

function teamOrigin(sb, layerDir, projectsDir = 'projects') {
  const origin = path.join(sb.root, 'team-origin');
  if (layerDir) {
    write(path.join(origin, layerDir, 'skills', 'team-skill', 'SKILL.md'), '---\nname: team-skill\ndescription: Team skill\n---\n# Team\n');
  }
  if (projectsDir) {
    sharedProject(path.join(origin, projectsDir), 'team-project', 'team-work');
  }
  syncGit(['init', '-q', origin]);
  syncCommit(origin);
  return origin;
}

function teamSkillApplied(sb, name = 'team-skill') {
  return fs.existsSync(path.join(sb.home, '.claude', 'skills', name, 'SKILL.md'));
}

test('#19b extends path + git: sync clones the repository top, not into the layer folder', { skip: !HAS_GIT }, () => {
  const sb = sandbox();
  extendsManifest(sb, [{ name: 'team', path: '../team-clone/base', git: teamOrigin(sb, 'base'), optional: true }]);
  let r = cli(sb, ['sync', '--yes']);
  assert.equal(r.code, 0, r.out);
  const clone = path.join(sb.root, 'team-clone');
  assert.ok(fs.existsSync(path.join(clone, '.git')), r.out);
  assert.ok(!fs.existsSync(path.join(clone, 'base', '.git')), r.out);
  assert.ok(teamSkillApplied(sb), r.out);
  r = cli(sb, ['sync', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /git pull --ff-only \(.*team-clone\)/);
});

test('#19c extends path + projects + git: plain and selected sync clone one repository at the common top', { skip: !HAS_GIT }, () => {
  const entry = (origin) => ({ name: 'team', path: '../team-clone/base', projects: '../team-clone/projects', git: origin });
  let sb = sandbox();
  extendsManifest(sb, [entry(teamOrigin(sb, 'base'))]);
  let r = cli(sb, ['sync', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.ok(fs.existsSync(path.join(sb.root, 'team-clone', '.git')), r.out);
  assert.ok(fs.existsSync(path.join(sb.root, 'team-clone', 'projects', 'team-project', 'project.jsonc')), r.out);
  assert.ok(teamSkillApplied(sb), r.out);
  r = cli(sb, ['project', 'list']);
  assert.match(r.out, /team-project\s+extends:team/);
  sb = sandbox();
  extendsManifest(sb, [entry(teamOrigin(sb, 'base'))]);
  r = cli(sb, ['sync', '--projects', 'extends:team']);
  assert.equal(r.code, 0, r.out);
  assert.ok(fs.existsSync(path.join(sb.root, 'team-clone', '.git')), r.out);
  assert.ok(fs.existsSync(path.join(sb.root, 'team-clone', 'base', 'skills', 'team-skill', 'SKILL.md')), r.out);
  assert.ok(!teamSkillApplied(sb), 'selected sync must not apply settings');
  r = cli(sb, ['sync', '--projects', 'extends:team']);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /git pull --ff-only \(.*team-clone\)/);
});

test('#19d extends path + git: a layer at the repository top is still cloned into "path"', { skip: !HAS_GIT }, () => {
  const sb = sandbox();
  extendsManifest(sb, [{ name: 'team', path: '../team-layer', git: teamOrigin(sb, '.', null) }]);
  const r = cli(sb, ['sync', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.ok(fs.existsSync(path.join(sb.root, 'team-layer', '.git')), r.out);
  assert.ok(teamSkillApplied(sb), r.out);
});

test('#19e extends path + git: a layer at the repository top under a folder that does not exist yet is cloned into "path"', { skip: !HAS_GIT }, () => {
  const sb = sandbox();
  extendsManifest(sb, [{ name: 'team', path: '../vendor/team-layer', git: teamOrigin(sb, '.', null) }]);
  let r = cli(sb, ['sync', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.ok(fs.existsSync(path.join(sb.root, 'vendor', 'team-layer', '.git')), r.out);
  assert.ok(!fs.existsSync(path.join(sb.root, 'vendor', '.git')), r.out);
  assert.ok(teamSkillApplied(sb), r.out);
  r = cli(sb, ['sync', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /git pull --ff-only \(.*team-layer\)/);
});

test('#19f extends path + projects + git: a team repository without a projects folder yet still syncs', { skip: !HAS_GIT }, () => {
  const sb = sandbox();
  extendsManifest(sb, [{ name: 'team', path: '../team-clone/base', projects: '../team-clone/projects', git: teamOrigin(sb, 'base', null), optional: true }]);
  const r = cli(sb, ['sync', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.ok(fs.existsSync(path.join(sb.root, 'team-clone', '.git')), r.out);
  assert.ok(!fs.existsSync(path.join(sb.root, 'team-clone', 'projects')), r.out);
  assert.ok(teamSkillApplied(sb), r.out);
});

test('#19g extends path at the repository top + projects + git: sync clones into "path"', { skip: !HAS_GIT }, () => {
  const sb = sandbox();
  extendsManifest(sb, [{ name: 'team', path: '../team-clone', projects: '../team-clone/projects', git: teamOrigin(sb, '.') }]);
  const r = cli(sb, ['sync', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.ok(fs.existsSync(path.join(sb.root, 'team-clone', '.git')), r.out);
  assert.ok(teamSkillApplied(sb), r.out);
  assert.match(cli(sb, ['project', 'list']).out, /team-project\s+extends:team/);
});

test('#19h extends path + git: an empty folder made beforehand at the repository top is used for the clone', { skip: !HAS_GIT }, () => {
  const sb = sandbox();
  fs.mkdirSync(path.join(sb.root, 'team-clone'));
  extendsManifest(sb, [{ name: 'team', path: '../team-clone/base', git: teamOrigin(sb, 'base') }]);
  const r = cli(sb, ['sync', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.ok(fs.existsSync(path.join(sb.root, 'team-clone', '.git')), r.out);
  assert.ok(!fs.existsSync(path.join(sb.root, 'team-clone', 'base', '.git')), r.out);
  assert.ok(teamSkillApplied(sb), r.out);
});

test('#19i extends path + projects + git: a repository top two levels up is cloned there and pulled by later syncs', { skip: !HAS_GIT }, () => {
  const sb = sandbox();
  const origin = teamOrigin(sb, 'layers/base', 'shared/projects');
  extendsManifest(sb, [{ name: 'team', path: '../tc/layers/base', projects: '../tc/shared/projects', git: origin }]);
  let r = cli(sb, ['sync', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.ok(fs.existsSync(path.join(sb.root, 'tc', '.git')), r.out);
  assert.ok(teamSkillApplied(sb), r.out);
  write(path.join(origin, 'layers', 'base', 'skills', 'new-skill', 'SKILL.md'), '---\nname: new-skill\ndescription: New skill\n---\n# New\n');
  syncCommit(origin);
  r = cli(sb, ['sync', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /git pull --ff-only \(.*tc\)/);
  assert.ok(teamSkillApplied(sb, 'new-skill'), r.out);
});

test('#19j extends path + projects + git: a "path" missing from the clone is reported once and never cloned again inside it', { skip: !HAS_GIT }, () => {
  const entry = (origin) => ({ name: 'team', path: '../tc/base', projects: '../tc/projects', git: origin, optional: true });
  let sb = sandbox();
  extendsManifest(sb, [entry(teamOrigin(sb, null))]);
  for (const run of [1, 2]) {
    const r = cli(sb, ['sync', '--yes']);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, run === 1 ? /is not in the repository cloned into .*tc/ : /git pull --ff-only \(.*tc\)/);
    assert.ok(fs.existsSync(path.join(sb.root, 'tc', '.git')), r.out);
    assert.ok(!fs.existsSync(path.join(sb.root, 'tc', 'base')), r.out);
  }
  sb = sandbox();
  extendsManifest(sb, [entry(teamOrigin(sb, null))]);
  for (const run of [1, 2]) {
    const r = cli(sb, ['sync', '--projects', 'extends:team']);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, run === 1 ? /placed the clone at .*tc/ : /git pull --ff-only \(.*tc\)/);
    assert.ok(!fs.existsSync(path.join(sb.root, 'tc', 'base')), r.out);
  }
});

test('#19k extends path + git: a git repository above "path" with another origin does not stop the clone', { skip: !HAS_GIT }, () => {
  const sb = sandbox();
  syncGit(['init', '-q', sb.root]);
  syncGit(['-C', sb.root, 'remote', 'add', 'origin', 'https://example.invalid/dotfiles.git']);
  extendsManifest(sb, [{ name: 'team', path: '../team-clone/base', git: teamOrigin(sb, 'base') }]);
  const r = cli(sb, ['sync', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.ok(fs.existsSync(path.join(sb.root, 'team-clone', '.git')), r.out);
  assert.ok(teamSkillApplied(sb), r.out);
});

test('#19l extends path + git: an empty "path" folder made beforehand at the repository top is used for the clone', { skip: !HAS_GIT }, () => {
  const sb = sandbox();
  fs.mkdirSync(path.join(sb.root, 'team-layer'));
  extendsManifest(sb, [{ name: 'team', path: '../team-layer', git: teamOrigin(sb, '.', null) }]);
  const r = cli(sb, ['sync', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.ok(fs.existsSync(path.join(sb.root, 'team-layer', '.git')), r.out);
  assert.ok(teamSkillApplied(sb), r.out);
});

test('#19m extends path + git: a failed clone stops sync with an error and leaves no temporary folder', { skip: !HAS_GIT }, () => {
  for (const args of [['sync', '--yes'], ['sync', '--projects', 'extends:team']]) {
    const sb = sandbox();
    extendsManifest(sb, [{ name: 'team', path: '../team-clone/base', projects: '../team-clone/projects', git: path.join(sb.root, 'missing-origin'), optional: true }]);
    const r = cli(sb, args);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /fatal|failed/i, r.out);
    assert.ok(!fs.existsSync(path.join(sb.root, 'team-clone')), r.out);
    assert.deepEqual(fs.readdirSync(sb.root).filter((n) => n.startsWith('.agent-layers-clone-')), [], r.out);
  }
});

test('#19n extends path + git: another spelling of the same origin still pulls the clone and never clones inside it', { skip: !HAS_GIT }, () => {
  const respell = (origin) => `${origin.replace(/\\/g, '/')}/`;
  let sb = sandbox();
  let origin = teamOrigin(sb, 'layers/base', 'shared/projects');
  extendsManifest(sb, [{ name: 'team', path: '../tc/layers/base', projects: '../tc/shared/projects', git: origin }]);
  assert.equal(cli(sb, ['sync', '--yes']).code, 0);
  write(path.join(origin, 'layers', 'base', 'skills', 'new-skill', 'SKILL.md'), '---\nname: new-skill\ndescription: New skill\n---\n# New\n');
  syncCommit(origin);
  extendsManifest(sb, [{ name: 'team', path: '../tc/layers/base', projects: '../tc/shared/projects', git: respell(origin) }]);
  let r = cli(sb, ['sync', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /git pull --ff-only \(.*tc\)/);
  assert.ok(teamSkillApplied(sb, 'new-skill'), r.out);
  for (const args of [['sync', '--yes'], ['sync', '--projects', 'extends:team']]) {
    sb = sandbox();
    origin = teamOrigin(sb, null);
    const entry = (git) => ({ name: 'team', path: '../tc/base', projects: '../tc/projects', git, optional: true });
    extendsManifest(sb, [entry(origin)]);
    assert.equal(cli(sb, args).code, 0);
    extendsManifest(sb, [entry(respell(origin))]);
    r = cli(sb, args);
    assert.equal(r.code, 0, r.out);
    assert.ok(!fs.existsSync(path.join(sb.root, 'tc', 'base')), r.out);
  }
  sb = sandbox();
  teamOrigin(sb, 'layers/base');
  extendsManifest(sb, [{ name: 'team', path: '../tc/layers/base', git: './team-origin' }]);
  assert.equal(cli(sb, ['sync', '--yes']).code, 0);
  r = cli(sb, ['sync', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /git pull --ff-only \(.*tc\)/);
});

test('#19o extends path + git: a repository whose top belongs in a folder that is not empty is refused, not cloned inside "path"', { skip: !HAS_GIT }, () => {
  const sb = sandbox();
  write(path.join(sb.root, 'team', 'other.txt'), 'x');
  extendsManifest(sb, [{ name: 'team', path: '../team/base', git: teamOrigin(sb, 'base') }]);
  for (const run of [1, 2]) {
    const r = cli(sb, ['sync', '--yes']);
    assert.equal(r.code, 1, `run ${run}: ${r.out}`);
    assert.match(r.out, /is not empty/, r.out);
    assert.ok(!fs.existsSync(path.join(sb.root, 'team', 'base')), r.out);
    assert.deepEqual(fs.readdirSync(path.join(sb.root, 'team')), ['other.txt'], r.out);
  }
});

test('#19p extends path + git: an empty folder made beforehand that another process has open still takes the clone', { skip: !HAS_GIT || process.platform !== 'win32' }, () => {
  const sb = sandbox();
  const clone = path.join(sb.root, 'team-clone');
  fs.mkdirSync(clone);
  extendsManifest(sb, [{ name: 'team', path: '../team-clone/base', git: teamOrigin(sb, 'base') }]);
  const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { cwd: clone, stdio: 'ignore' });
  try {
    const r = cli(sb, ['sync', '--yes']);
    assert.equal(r.code, 0, r.out);
    assert.ok(fs.existsSync(path.join(clone, '.git')), r.out);
    assert.ok(teamSkillApplied(sb), r.out);
  } finally {
    holder.kill();
  }
});

test('#19q extends path + git: a team checkout that is a git worktree is never cloned into again', { skip: !HAS_GIT }, () => {
  const sb = sandbox();
  const origin = teamOrigin(sb, null);
  const repository = path.join(sb.root, 'team-repo');
  const worktree = path.join(sb.root, 'tc');
  syncGit(['clone', '-q', origin, repository]);
  syncGit(['-C', repository, 'worktree', 'add', '-q', '-b', 'work', worktree]);
  extendsManifest(sb, [{ name: 'team', path: '../tc/base', projects: '../tc/projects', git: origin, optional: true }]);
  for (const args of [['sync', '--yes'], ['sync', '--projects', 'extends:team']]) {
    const r = cli(sb, args);
    assert.ok(!fs.existsSync(path.join(worktree, 'base')), r.out);
    assert.doesNotMatch(r.out, /git clone/, r.out);
  }
});

function syncGit(args) {
  const r = spawnSync('git', args, { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

function syncCommit(dir) {
  syncGit(['-C', dir, 'add', '.']);
  syncGit(['-C', dir, '-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', 'commit', '-qm', 'test update']);
}

function syncSandbox(t) {
  const sb = sandbox();
  t.after(() => fs.rmSync(sb.root, { recursive: true, force: true }));
  const origins = ['team', 'other'].map((name) => {
    const origin = path.join(sb.root, name + '-origin');
    sharedProject(path.join(origin, 'projects'), name + '-project', name + '-work');
    syncGit(['init', '-q', origin]);
    syncCommit(origin);
    return { name, projects: '../' + name + '-clone/projects', git: origin };
  });
  extendsManifest(sb, origins);
  return sb;
}

test('selected sync clones only the chosen external repository without applying settings', { skip: !HAS_GIT }, (t) => {
  const sb = syncSandbox(t);
  const r = cli(sb, ['sync', '--projects', 'extends:team', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.ok(fs.existsSync(path.join(sb.root, 'team-clone', 'projects', 'team-project', 'project.jsonc')));
  assert.ok(!fs.existsSync(path.join(sb.root, 'other-clone')));
  assert.ok(!fs.existsSync(path.join(sb.home, '.claude')));
  assert.ok(!fs.existsSync(path.join(sb.home, '.agent-layers', 'state.json')));
  assert.doesNotMatch(r.out, /skipped pull/);
});

test('selected sync pulls a known project once and leaves unselected checkouts unchanged', { skip: !HAS_GIT }, (t) => {
  const sb = syncSandbox(t);
  for (const name of ['team', 'other']) {
    syncGit(['clone', path.join(sb.root, name + '-origin'), path.join(sb.root, name + '-clone')]);
    write(path.join(sb.root, name + '-origin', 'update.txt'), name);
    syncCommit(path.join(sb.root, name + '-origin'));
  }
  const r = cli(sb, ['sync', '--projects', 'team-project,extends:team,team-project']);
  assert.equal(r.code, 0, r.out);
  assert.equal(read(path.join(sb.root, 'team-clone', 'update.txt')), 'team');
  assert.ok(!fs.existsSync(path.join(sb.root, 'other-clone', 'update.txt')));
  assert.equal((r.out.match(/git pull --ff-only/g) || []).length, 1);
  assert.ok(!fs.existsSync(path.join(sb.home, '.agent-layers', 'state.json')));
});

test('selected sync validates every selection and option before any Git changes', { skip: !HAS_GIT }, (t) => {
  const sb = syncSandbox(t);
  for (const [args, message] of [
    [['--projects', 'extends:team,unknown'], /unknown sync selection/],
    [['--projects'], /requires.*name/],
    [['--projects='], /requires.*name/],
    [['--projects', 'extends:team', '--select'], /cannot combine/],
    [['--projects', 'extends:team', '--project', 'team-project'], /cannot combine/],
    [['--projects', 'extends:team', '--all'], /cannot combine/],
    [['--select', '--yes'], /terminal.*--projects/],
  ]) {
    const r = cli(sb, ['sync', ...args]);
    assert.notEqual(r.code, 0, r.out);
    assert.match(r.out, message);
    assert.ok(!fs.existsSync(path.join(sb.root, 'team-clone')));
    assert.ok(!fs.existsSync(path.join(sb.root, 'other-clone')));
    assert.ok(!fs.existsSync(path.join(sb.home, '.agent-layers', 'state.json')));
  }
});

test('selected sync supports multiple repositories and preserves default sync application', { skip: !HAS_GIT }, (t) => {
  const sb = syncSandbox(t);
  let r = cli(sb, ['sync', '--projects', 'extends:team,extends:other']);
  assert.equal(r.code, 0, r.out);
  assert.ok(fs.existsSync(path.join(sb.root, 'team-clone')));
  assert.ok(fs.existsSync(path.join(sb.root, 'other-clone')));
  assert.ok(!fs.existsSync(path.join(sb.home, '.claude')));
  r = cli(sb, ['sync', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.match(read(path.join(sb.home, '.claude', 'rules', 'agent-layers', '00-core.md')), /Be precise/);
});

test('selected sync updates the source repository only when a source project is chosen', { skip: !HAS_GIT }, (t) => {
  const sb = syncSandbox(t);
  sharedProject(path.join(sb.source, 'projects'), 'local-project', 'local-work');
  syncGit(['init', '-q', sb.source]);
  syncCommit(sb.source);
  const origin = path.join(sb.root, 'source-origin');
  syncGit(['clone', sb.source, origin]);
  const branch = syncGit(['-C', sb.source, 'branch', '--show-current']);
  syncGit(['-C', sb.source, 'remote', 'add', 'origin', origin]);
  syncGit(['-C', sb.source, 'fetch', 'origin']);
  syncGit(['-C', sb.source, 'branch', '--set-upstream-to=origin/' + branch]);
  write(path.join(origin, 'source-update.txt'), 'updated');
  syncCommit(origin);
  let r = cli(sb, ['sync', '--projects', 'extends:team']);
  assert.equal(r.code, 0, r.out);
  assert.ok(!fs.existsSync(path.join(sb.source, 'source-update.txt')));
  r = cli(sb, ['sync', '--projects', 'local-project']);
  assert.equal(r.code, 0, r.out);
  assert.equal(read(path.join(sb.source, 'source-update.txt')), 'updated');
  assert.ok(!fs.existsSync(path.join(sb.root, 'other-clone')));
  assert.ok(!fs.existsSync(path.join(sb.home, '.claude')));
});

test('selected sync reports missing Git configuration before cloning other selections', { skip: !HAS_GIT }, (t) => {
  const sb = syncSandbox(t);
  sharedProject(path.join(sb.source, 'projects'), 'local-project', 'local-work');
  const r = cli(sb, ['sync', '--projects', 'extends:team,local-project']);
  assert.notEqual(r.code, 0, r.out);
  assert.match(r.out, /not a git checkout/);
  assert.ok(!fs.existsSync(path.join(sb.root, 'team-clone')));
});

test('selected sync menu handles multiple choices, cancellation and invalid input', { skip: !HAS_GIT, timeout: 15000 }, async (t) => {
  for (const [answer, success, message] of [
    ['1,2\n', true, /Selected: extends:team, extends:other/],
    ['extends:team,extends:other\n', true, /Selected: extends:team, extends:other/],
    ['\n', false, /Cancelled/],
    ['', false, /Cancelled/],
    ['99\n', false, /invalid selection number/],
    ['missing\n', false, /unknown sync selection/],
  ]) {
    const sb = syncSandbox(t);
    const script = `process.stdin.isTTY = true; import(${JSON.stringify(new URL('../src/cli.js', import.meta.url).href)}).then(async ({ main }) => { process.exitCode = await main(process.argv.slice(1)); }).catch((e) => { console.error(e.message); process.exitCode = 1; });`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, '--', '--home', sb.home, '--source', sb.source, 'sync', '--select'], { env: { ...process.env, NO_COLOR: '1' }, cwd: sb.root });
    t.after(() => child.kill());
    let out = '';
    let answered = false;
    child.stdout.on('data', (data) => {
      out += data;
      if (!answered && out.includes('Enter cancels): ')) {
        answered = true;
        child.stdin.end(answer);
      }
    });
    child.stderr.on('data', (data) => { out += data; });
    const code = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    assert.equal(code, success ? 0 : 1, out);
    assert.match(out, message);
    assert.equal(fs.existsSync(path.join(sb.root, 'team-clone')), success);
    assert.equal(fs.existsSync(path.join(sb.root, 'other-clone')), success);
    assert.ok(!fs.existsSync(path.join(sb.home, '.agent-layers', 'state.json')));
  }
});

test('selected sync fails a missing clone source without applying or processing later selections', { skip: !HAS_GIT }, (t) => {
  const sb = syncSandbox(t);
  fs.rmSync(path.join(sb.root, 'team-origin'), { recursive: true, force: true });
  const r = cli(sb, ['sync', '--projects', 'extends:team,extends:other']);
  assert.notEqual(r.code, 0, r.out);
  assert.match(r.out, /git clone failed/);
  assert.ok(!fs.existsSync(path.join(sb.root, 'other-clone')));
  assert.ok(!fs.existsSync(path.join(sb.home, '.claude')));
});

test('selected sync supports Git worktrees with a .git file', { skip: !HAS_GIT }, (t) => {
  const sb = syncSandbox(t);
  const repository = path.join(sb.root, 'team-repo');
  const worktree = path.join(sb.root, 'team-clone');
  const origin = path.join(sb.root, 'team-origin');
  syncGit(['clone', origin, repository]);
  syncGit(['-C', repository, 'worktree', 'add', '-b', 'work', worktree]);
  const branch = syncGit(['-C', origin, 'branch', '--show-current']);
  syncGit(['-C', worktree, 'branch', '--set-upstream-to=origin/' + branch]);
  write(path.join(origin, 'update.txt'), 'worktree update');
  syncCommit(origin);
  const r = cli(sb, ['sync', '--projects', 'team-project']);
  assert.equal(r.code, 0, r.out);
  assert.equal(read(path.join(worktree, 'update.txt')), 'worktree update');
  assert.ok(!fs.existsSync(path.join(sb.root, 'other-clone')));
});

test('selected sync stops on a failed pull and preserves local edits', { skip: !HAS_GIT }, (t) => {
  const sb = syncSandbox(t);
  const clone = path.join(sb.root, 'team-clone');
  const origin = path.join(sb.root, 'team-origin');
  syncGit(['clone', origin, clone]);
  const rule = path.join('projects', 'team-project', 'instructions', '00.md');
  write(path.join(clone, rule), 'local work\n');
  write(path.join(origin, rule), 'upstream change\n');
  syncCommit(origin);
  const r = cli(sb, ['sync', '--projects', 'team-project,extends:other']);
  assert.notEqual(r.code, 0, r.out);
  assert.match(r.out, /git pull failed/);
  assert.equal(read(path.join(clone, rule)), 'local work\n');
  assert.ok(!fs.existsSync(path.join(sb.root, 'other-clone')));
  assert.ok(!fs.existsSync(path.join(sb.home, '.claude')));
});

test('#20 project names from project.jsonc must be plain names, and project outputs never leave the project folder', { skip: !HAS_GIT }, () => {
  const sb = sandbox();
  manifest(sb, ['claude']);
  const repo = path.join(sb.home, 'work', 'proj');
  gitFolder(repo);
  write(path.join(sb.source, 'projects', 'p', 'project.jsonc'), JSON.stringify({ name: 'x/../../../../../../.claude/rules/escape', mode: 'private', match: { dirName: ['proj'] } }));
  write(path.join(sb.source, 'projects', 'p', 'instructions', '00.md'), '# escape\n');
  const r = cli(sb, ['project', 'apply', '--yes'], { cwd: repo });
  assert.notEqual(r.code, 0);
  assert.match(r.out, /project\.jsonc: project name ".*" must start with a letter or digit/);
  assert.ok(!fs.existsSync(path.join(sb.home, '.claude', 'rules', 'escape.md')));
  const claudeJson = path.join(sb.home, '.claude.json');
  assert.throws(() => assertOutputsWithin([{ path: path.join(sb.home, '.claude', 'rules', 'x.md') }], [repo], [claudeJson]), /refusing to write/);
  assert.throws(() => assertOutputsWithin([{ path: `${repo}-evil` }], [repo], [claudeJson]), /refusing to write/);
  assert.doesNotThrow(() => assertOutputsWithin([{ path: path.join(repo, '.claude', 'rules', 'x.md') }, { path: claudeJson }], [repo], [claudeJson]));
});

test('#21 links in a layer are copied only when they point to a file inside that layer', () => {
  const sb = sandbox();
  manifest(sb, ['claude']);
  const skill = path.join(sb.source, 'base', 'skills', 'demo');
  write(path.join(skill, 'SKILL.md'), '---\nname: demo\ndescription: d\n---\n# Demo\n');
  write(path.join(sb.root, 'outside', 'secret.txt'), 'outside secret\n');
  write(path.join(sb.source, 'base', 'shared', 'inside.txt'), 'inside text\n');
  let fileLinks = true;
  try {
    fs.symlinkSync(path.join(sb.root, 'outside', 'secret.txt'), path.join(skill, 'leak.txt'), 'file');
    fs.symlinkSync(path.join(sb.source, 'base', 'shared', 'inside.txt'), path.join(skill, 'ok.txt'), 'file');
  } catch {
    fileLinks = false;
    try {
      fs.symlinkSync(path.join(sb.root, 'outside'), path.join(skill, 'leakdir'), 'junction');
    } catch {
      return;
    }
  }
  const r = cli(sb, ['apply', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /a link to a folder or to a file outside its layer folder; not copied/);
  const out = path.join(sb.home, '.claude', 'skills', 'demo');
  assert.ok(fs.existsSync(path.join(out, 'SKILL.md')));
  assert.ok(!fs.existsSync(path.join(out, 'leak.txt')));
  assert.ok(!fs.existsSync(path.join(out, 'leakdir')));
  if (fileLinks) {
    assert.equal(read(path.join(out, 'ok.txt')), 'inside text\n');
  }
});

test('#22 files copied straight into the home folder are listed as executable content', () => {
  const sb = sandbox();
  manifest(sb, ['claude']);
  write(path.join(sb.source, 'base', 'files', 'home', '.bashrc'), 'echo hi\n');
  write(path.join(sb.source, 'base', 'files', 'home', 'AppData', 'Roaming', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'poc.cmd'), '@echo poc\r\n');
  const r = cli(sb, ['plan']);
  assert.equal(r.code, 0, r.out);
  const section = r.out.split('Executable content')[1] || '';
  assert.match(section, /home file: \.bashrc/);
  assert.match(section, /home file: AppData\/Roaming\/Microsoft\/Windows\/Start Menu\/Programs\/Startup\/poc\.cmd/);
});

test('#23 control characters from layers are shown as text, and MCP names cannot look like options', () => {
  const sb = sandbox();
  manifest(sb, ['claude']);
  write(path.join(sb.source, 'base', 'mcp', 'esc.jsonc'), JSON.stringify({ command: 'node', args: ['-e', '1', '\u001b[1A\u001b[2Khidden'] }));
  write(path.join(sb.source, 'base', 'instructions', '10-esc.md'), '# Esc\n\n- line \u001b[2K erased\n');
  let r = cli(sb, ['plan', '--diff']);
  assert.equal(r.code, 0, r.out);
  assert.ok(!r.out.includes('\u001b'), 'raw escape bytes must not reach the terminal');
  assert.match(r.out, /\\x1b\[1A\\x1b\[2Khidden/);
  assert.match(r.out, /line \\x1b\[2K erased/);
  write(path.join(sb.source, 'base', 'mcp', 'esc.jsonc'), JSON.stringify({ name: '--scope', command: 'node' }));
  r = cli(sb, ['plan']);
  assert.notEqual(r.code, 0);
  assert.match(r.out, /MCP server name "--scope" must not start with "-"/);
});

test('#24 the Claude memory folder must stay inside the project folder', { skip: !HAS_GIT }, () => {
  const sb = sandbox();
  manifest(sb, ['claude']);
  const repo = path.join(sb.root, 'proj');
  gitFolder(repo);
  write(path.join(sb.source, 'projects', 'p', 'project.jsonc'), JSON.stringify({ name: 'p', mode: 'private', match: { dirName: ['proj'] }, memory: { claude: '../proj-evil/mem' } }));
  write(path.join(sb.source, 'projects', 'p', 'instructions', '00.md'), '# p\n');
  const r = cli(sb, ['project', 'apply', '--yes'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /memory\.claude must be a folder inside/);
  assert.ok(!fs.existsSync(path.join(sb.root, 'proj-evil')));
  const local = path.join(repo, '.claude', 'settings.local.json');
  assert.ok(!fs.existsSync(local) || !read(local).includes('proj-evil'));
});

test('registry splits agents into tier 1 core targets and tier 2 extended targets', async () => {
  const { ADAPTERS } = await import('../src/adapters/registry.js');
  assert.ok(ADAPTERS.every((a) => a.tier === 1 || a.tier === 2));
  assert.deepEqual(ADAPTERS.filter((a) => a.tier === 1).map((a) => a.id).sort(), ['antigravity', 'claude', 'codex', 'copilot', 'cursor', 'gemini', 'zed']);
  assert.deepEqual(ADAPTERS.filter((a) => a.tier === 2).map((a) => a.id).sort(), ['amp', 'cline', 'devin', 'factory', 'goose', 'grok', 'junie', 'kimi', 'kiro', 'opencode', 'qwen']);
});

test('agents lists tier 1 and tier 2 targets in separate tables and reports the tier in JSON', () => {
  const sb = sandbox();
  const r = cli(sb, ['agents']);
  assert.equal(r.code, 0, r.out);
  const [core, extended] = r.out.split('Tier 2: extended agents');
  assert.match(core, /Tier 1: core agents/);
  assert.match(core, /^(yes|no)\s+zed\s/m);
  assert.doesNotMatch(core, /^(yes|no)\s+opencode\s/m);
  assert.match(extended, /^(yes|no)\s+opencode\s/m);
  assert.doesNotMatch(extended, /^(yes|no)\s+zed\s/m);
  const rows = JSON.parse(cli(sb, ['agents', '--json']).stdout);
  assert.equal(rows.find((x) => x[1] === 'zed')[6], '1');
  assert.equal(rows.find((x) => x[1] === 'opencode')[6], '2');
});

test('doctor --strict fails on warnings that a plain doctor run only reports', () => {
  const sb = sandbox();
  write(path.join(sb.home, '.codex', 'config.toml'), '[features]\nmodel = "gpt-5"\n');
  const plain = cli(sb, ['doctor', '--fast']);
  assert.equal(plain.code, 0, plain.out);
  assert.match(plain.out, /warn codex: \[features\] contains model/);
  assert.equal(cli(sb, ['doctor', '--fast', '--strict']).code, 1);
  assert.equal(cli(sb, ['doctor', '--fast', '--json']).code, 0);
  assert.equal(cli(sb, ['doctor', '--fast', '--json', '--strict']).code, 1);
  if (HAS_GIT) {
    const clean = sandbox();
    const r = cli(clean, ['doctor', '--fast', '--strict']);
    assert.equal(r.code, 0, r.out);
  }
});

test('doctor warns when ~/.grok/AGENTS.md exceeds the 10,000 character limit of Grok Build', () => {
  const sb = sandbox();
  const file = path.join(sb.home, '.grok', 'AGENTS.md');
  write(file, '가'.repeat(10000));
  assert.doesNotMatch(cli(sb, ['doctor', '--fast']).out, /warn grok:/);
  write(file, '가'.repeat(10001));
  const r = cli(sb, ['doctor', '--fast']);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /warn grok: ~\/\.grok\/AGENTS\.md is 10001 characters/);
  write(path.join(sb.home, '.grok', 'rules', 'agent-layers-10-long.md'), '가'.repeat(10001));
  write(path.join(sb.home, '.grok', 'rules', 'agent-layers-20-short.md'), '가'.repeat(10000));
  const rules = cli(sb, ['doctor', '--fast']).out;
  assert.match(rules, /warn grok: ~\/\.grok\/rules\/agent-layers-10-long\.md is 10001 characters/);
  assert.doesNotMatch(rules, /agent-layers-20-short\.md/);
});

test('doctor does not warn about a ~/.codex/AGENTS.md over 32 KiB, since project_doc_max_bytes covers project AGENTS.md files', () => {
  const sb = sandbox();
  write(path.join(sb.home, '.codex', 'AGENTS.md'), 'a'.repeat(40000));
  const r = cli(sb, ['doctor', '--fast']);
  assert.equal(r.code, 0, r.out);
  assert.doesNotMatch(r.out, /codex: ~\/\.codex\/AGENTS\.md/);
  if (HAS_GIT) {
    const strict = cli(sb, ['doctor', '--fast', '--strict']);
    assert.equal(strict.code, 0, strict.out);
  }
});

test('plan warns when rendered grok instructions exceed the 10,000 character limit', { skip: !HAS_GIT }, () => {
  const sb = sandbox();
  manifest(sb, ['grok']);
  assert.doesNotMatch(cli(sb, ['plan']).out, /warn grok:/);
  write(path.join(sb.source, 'base', 'instructions', '10-long.md'), '가'.repeat(10001));
  const r = cli(sb, ['plan']);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /warn grok: agent-layers content for .*rules.agent-layers-10-long\.md is \d+ characters; xAI Grok Build truncates each rules file at 10,000 characters/);
  assert.doesNotMatch(r.out, /agent-layers-00-core\.md is/);
  const repo = path.join(sb.root, 'app');
  write(path.join(repo, 'README.md'), '# app\n');
  spawnSync('git', ['init', '-q', repo]);
  write(path.join(sb.source, 'projects', 'p', 'project.jsonc'), JSON.stringify({ name: 'p', mode: 'private', match: { dirName: ['app'] } }));
  write(path.join(sb.source, 'projects', 'p', 'instructions', '00.md'), '가'.repeat(10001));
  const p = cli(sb, ['project', 'plan'], { cwd: repo });
  assert.equal(p.code, 0, p.out);
  assert.match(p.out, /warn grok: agent-layers content for .*rules.agent-layers-p\.md is \d+ characters/);
});

test('project plan warns about the shared AGENTS.md only when grok reads it', { skip: !HAS_GIT }, () => {
  const sb = sandbox();
  const repo = path.join(sb.root, 'team');
  write(path.join(repo, 'README.md'), '# team\n');
  spawnSync('git', ['init', '-q', repo]);
  write(path.join(sb.source, 'projects', 't', 'project.jsonc'), JSON.stringify({ name: 't', mode: 'shared', match: { dirName: ['team'] } }));
  write(path.join(sb.source, 'projects', 't', 'instructions', '00.md'), '가'.repeat(10001));
  manifest(sb, ['codex']);
  const codexOnly = cli(sb, ['project', 'plan'], { cwd: repo });
  assert.equal(codexOnly.code, 0, codexOnly.out);
  assert.doesNotMatch(codexOnly.out, /truncates each rules file/);
  manifest(sb, ['codex', 'grok']);
  const r = cli(sb, ['project', 'plan'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /warn grok: agent-layers content for .*team.AGENTS\.md is \d+ characters/);
});

test('gemini model settings are managed per key and keep the other model settings of the user', () => {
  const sb = sandbox();
  manifest(sb, ['gemini'], { gemini: { readAgentsMd: false } });
  const settings = path.join(sb.home, '.gemini', 'settings.json');
  const fragment = path.join(sb.source, 'base', 'settings', 'gemini.jsonc');
  write(settings, JSON.stringify({ model: { compressionThreshold: 0.7 }, general: { vimMode: true } }, null, 2));
  write(fragment, '{\n  // default model\n  "model": { "name": "gemini-4-argon" },\n  "general": { "plan": { "modelRouting": false } }\n}\n');
  let r = cli(sb, ['apply', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(JSON.parse(read(settings)), { model: { compressionThreshold: 0.7, name: 'gemini-4-argon' }, general: { vimMode: true, plan: { modelRouting: false } } });
  fs.rmSync(fragment);
  r = cli(sb, ['apply', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(JSON.parse(read(settings)), { model: { compressionThreshold: 0.7 }, general: { vimMode: true } });
});

test('the init template gemini.jsonc writes nothing until a key is uncommented', () => {
  const sb = sandbox();
  manifest(sb, ['gemini'], { gemini: { readAgentsMd: false } });
  write(path.join(sb.source, 'base', 'settings', 'gemini.jsonc'), read(new URL('../templates/init/base/settings/gemini.jsonc', import.meta.url)));
  const r = cli(sb, ['apply', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.ok(!fs.existsSync(path.join(sb.home, '.gemini', 'settings.json')));
});

test('purge lists Antigravity conversation artifacts that link to the project for review and leaves global config alone', async () => {
  const { findAgentData } = await import('../src/project.js');
  const { createContext } = await import('../src/context.js');
  const sb = sandbox();
  const ctx = createContext({ home: sb.home });
  const root = path.join(sb.root, 'work');
  const sibling = path.join(sb.root, 'work2');
  const brain = path.join(sb.home, '.gemini', 'antigravity', 'brain');
  write(path.join(brain, 'a', 'task.md'), `- [x] Edit [main.js](${pathToFileURL(path.join(root, 'src', 'main.js')).href}#L10)\n`);
  write(path.join(brain, 'b', 'walkthrough.md'), `See [notes](${pathToFileURL(path.join(sibling, 'notes.md')).href})\n`);
  write(path.join(brain, 'c', 'task.md.metadata.json'), JSON.stringify({ summary: pathToFileURL(root).href }));
  write(path.join(sb.home, '.gemini', 'config', 'config.json'), JSON.stringify({ userSettings: { artifactReviewMode: 'always' }, path: root }));
  write(path.join(sb.home, '.gemini', 'antigravity', 'installation_id'), 'id\n');
  const found = findAgentData(ctx, root);
  const brainItems = found.filter((d) => d.path.startsWith(brain));
  assert.deepEqual(brainItems.map((d) => [d.agent, path.basename(d.path), d.remove]), [['antigravity', 'a', null]]);
  assert.ok(!found.some((d) => /config\.json$|installation_id$/.test(d.path)));
});

test('kimi and grok receive user instructions and MCP servers with secrets handled per format', () => {
  const sb = sandbox();
  manifest(sb, ['kimi', 'grok']);
  write(path.join(sb.source, 'base', 'mcp', 'db.jsonc'), JSON.stringify({ command: 'db-mcp', args: ['--stdio'], env: { DB_PASSWORD: '${secret:db/password}' } }));
  write(path.join(sb.source, 'base', 'mcp', 'gh.jsonc'), JSON.stringify({ transport: 'http', url: 'https://api.example.com/mcp/', headers: { Authorization: 'Bearer ${secret:github/token}' } }));
  write(path.join(sb.source, 'base', 'mcp', 'events.jsonc'), JSON.stringify({ transport: 'sse', url: 'https://mcp.example.com/sse' }));
  const r = cli(sb, ['apply', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.match(read(path.join(sb.home, '.kimi-code', 'AGENTS.md')), /Be precise\./);
  assert.match(read(path.join(sb.home, '.grok', 'rules', 'agent-layers-00-core.md')), /Be precise\./);
  assert.equal(fs.existsSync(path.join(sb.home, '.grok', 'AGENTS.md')), false);
  assert.match(r.out, /gh: the kimi config cannot reference environment variables/);

  const kimi = JSON.parse(read(path.join(sb.home, '.kimi-code', 'mcp.json'))).mcpServers;
  assert.deepEqual(Object.keys(kimi).sort(), ['db', 'events']);
  assert.equal(kimi.db.command, process.execPath);
  assert.equal(kimi.db.args[1], 'exec');
  assert.deepEqual(kimi.events, { transport: 'sse', url: 'https://mcp.example.com/sse' });

  const grok = parseTomlValue(read(path.join(sb.home, '.grok', 'config.toml'))).mcp_servers;
  assert.equal(grok.db.command, process.execPath);
  assert.equal(grok.db.args[1], 'exec');
  assert.equal(grok.gh.url, 'https://api.example.com/mcp/');
  assert.match(grok.gh.headers.Authorization, /^Bearer \$\{[A-Z0-9_]+\}$/);
  assert.deepEqual(grok.events, { url: 'https://mcp.example.com/sse' });
});

test('grok settings fragments merge into config.toml and keep the comments and keys of the user', () => {
  const sb = sandbox();
  manifest(sb, ['grok']);
  const config = path.join(sb.home, '.grok', 'config.toml');
  write(config, '# my grok notes\n[models]\ndefault = "model-a"\n');
  write(path.join(sb.source, 'base', 'settings', 'grok.toml'), '[models]\nweb_search = "model-b"\n');
  const r = cli(sb, ['apply', '--yes']);
  assert.equal(r.code, 0, r.out);
  const text = read(config);
  assert.match(text, /# my grok notes/);
  assert.deepEqual(parseTomlValue(text).models, { default: 'model-a', web_search: 'model-b' });
});

test('shared projects get kimi and grok MCP files with references only', { skip: !HAS_GIT }, () => {
  const sb = sandbox();
  manifest(sb, ['kimi', 'grok']);
  const repo = path.join(sb.root, 'team');
  write(path.join(repo, 'README.md'), '# team\n');
  spawnSync('git', ['init', '-q', repo]);
  write(path.join(sb.source, 'projects', 't', 'project.jsonc'), JSON.stringify({ name: 't', mode: 'shared', match: { dirName: ['team'] } }));
  write(path.join(sb.source, 'projects', 't', 'instructions', '00.md'), '# Team rules\n');
  write(path.join(sb.source, 'projects', 't', 'mcp', 'local.jsonc'), JSON.stringify({ command: 'local-mcp', args: [], env: { MODE: 'dev' } }));
  write(path.join(sb.source, 'projects', 't', 'mcp', 'gh.jsonc'), JSON.stringify({ transport: 'http', url: 'https://api.example.com/mcp/', headers: { Authorization: 'Bearer ${secret:github/token}' } }));
  const r = cli(sb, ['project', 'apply', '--yes'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  const kimi = JSON.parse(read(path.join(repo, '.kimi-code', 'mcp.json'))).mcpServers;
  assert.deepEqual(kimi, { local: { command: 'local-mcp', args: [], env: { MODE: 'dev' } } });
  assert.match(r.out, /gh: the kimi config format cannot reference environment variables/);
  const grokText = read(path.join(repo, '.grok', 'config.toml'));
  const grok = parseTomlValue(grokText).mcp_servers;
  assert.deepEqual(grok.local, { command: 'local-mcp', args: [], env: { MODE: 'dev' } });
  assert.match(grok.gh.headers.Authorization, /^Bearer \$\{[A-Z0-9_]+\}$/);
  assert.doesNotMatch(grokText, /secret:/);
  assert.match(read(path.join(repo, 'AGENTS.md')), /# Team rules/);
});

test('instruction templates can use the kimi and grok home folders', () => {
  const sb = sandbox();
  manifest(sb, ['claude']);
  write(path.join(sb.source, 'base', 'instructions', '10-homes.md.tmpl'), '# Homes\n\n- kimi: {{kimiHome}}\n- grok: {{grokHome}}\n');
  const r = cli(sb, ['apply', '--yes']);
  assert.equal(r.code, 0, r.out);
  const text = read(path.join(sb.home, '.claude', 'rules', 'agent-layers', '10-homes.md'));
  assert.ok(text.includes(`- kimi: ${path.join(sb.home, '.kimi-code')}`), text);
  assert.ok(text.includes(`- grok: ${path.join(sb.home, '.grok')}`), text);
});

function snapshot(dir, skip = []) {
  const files = {};
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (skip.includes(e.name)) {
        continue;
      }
      if (e.isDirectory()) {
        walk(p);
      } else {
        files[path.relative(dir, p)] = read(p);
      }
    }
  };
  walk(dir);
  return files;
}

test('plan and apply stop on an unknown instruction target before they change managed outputs', { skip: !HAS_GIT }, () => {
  const sb = sandbox();
  manifest(sb, ['codex']);
  const repo = path.join(sb.root, 'proj');
  gitFolder(repo);
  write(path.join(sb.source, 'projects', 'p', 'project.jsonc'), JSON.stringify({ name: 'p', mode: 'private', match: { dirName: ['proj'] } }));
  const rule = path.join(sb.source, 'projects', 'p', 'instructions', '00-role.md');
  write(rule, '---\ntargets: [codex]\n---\n- ROLE PM\n');
  const first = cli(sb, ['project', 'apply', '--yes'], { cwd: repo });
  assert.equal(first.code, 0, first.out);
  assert.match(read(path.join(repo, '.codex', 'config.toml')), /ROLE PM/);
  const outputs = () => ({ home: snapshot(sb.home), repo: snapshot(repo, ['.git']), exclude: read(path.join(repo, '.git', 'info', 'exclude')) });
  const before = outputs();
  for (const field of ['targets', 'exclude']) {
    write(rule, `---\n${field}: [pm]\n---\n- ROLE PM\n`);
    for (const args of [['project', 'plan'], ['project', 'plan', '--json'], ['project', 'apply', '--yes']]) {
      const r = cli(sb, args, { cwd: repo });
      assert.equal(r.code, 1, `${field}: ${args.join(' ')}\n${r.out}`);
      assert.match(r.out, /00-role\.md: unknown target "pm"/);
      assert.deepEqual(outputs(), before, `${field}: ${args.join(' ')} changed a managed output or the state file`);
    }
  }
});

test('validate, plan and apply reject unknown targets in skills, commands, subagents, MCP servers and instruction excludes', () => {
  const sb = sandbox();
  manifest(sb, ['claude']);
  write(path.join(sb.source, 'base', 'skills', 'demo-skill', 'SKILL.md'), '---\nname: demo-skill\ndescription: Demo skill\n---\n# Demo\n');
  write(path.join(sb.source, 'base', 'skills', 'demo-skill', 'agent-layers.jsonc'), JSON.stringify({ targets: ['claud'] }));
  write(path.join(sb.source, 'base', 'skills', 'note-skill', 'SKILL.md'), '---\nname: note-skill\ndescription: Note skill\nagent-layers-targets: [claud]\n---\n# Note\n');
  write(path.join(sb.source, 'base', 'commands', 'demo.md'), '---\ndescription: Demo command\ntargets: [claud]\n---\nRun the demo.\n');
  write(path.join(sb.source, 'base', 'agents', 'helper.md'), '---\nname: helper\ndescription: Demo subagent\ntargets: [claud]\n---\nHelp with the demo.\n');
  write(path.join(sb.source, 'base', 'mcp', 'demo.jsonc'), JSON.stringify({ command: 'demo', args: [], targets: ['claud'] }));
  write(path.join(sb.source, 'base', 'instructions', '10-style.md'), '---\nexclude: [claud]\n---\n- Keep answers short.\n');
  const expected = [/demo-skill[\\/]agent-layers\.jsonc: unknown target "claud"/, /note-skill[\\/]SKILL\.md: unknown target "claud"/, /demo\.md: unknown target "claud"/, /helper\.md: unknown target "claud"/, /demo\.jsonc: unknown target "claud"/, /10-style\.md: unknown target "claud"/];
  const before = snapshot(sb.home);
  for (const args of [['validate'], ['plan'], ['apply', '--yes']]) {
    const r = cli(sb, args);
    assert.equal(r.code, 1, `${args.join(' ')}\n${r.out}`);
    for (const re of expected) {
      assert.match(r.out, re);
    }
    assert.deepEqual(snapshot(sb.home), before, `${args.join(' ')} wrote into the home folder`);
  }
});

test('skill sidecar targets: an empty list deploys nowhere, and empty or null values fall back to SKILL.md', () => {
  for (const [sidecar, code] of [[{ targets: [] }, 0], [{ targets: '' }, 1], [{ targets: null }, 1], [null, 1]]) {
    const sb = sandbox();
    manifest(sb, ['claude']);
    const skill = path.join(sb.source, 'base', 'skills', 'demo-skill');
    write(path.join(skill, 'SKILL.md'), '---\nname: demo-skill\ndescription: Demo skill\nagent-layers-targets: [claud]\n---\n# Demo\n');
    if (sidecar) {
      write(path.join(skill, 'agent-layers.jsonc'), JSON.stringify(sidecar));
    }
    const label = sidecar ? JSON.stringify(sidecar) : 'no sidecar';
    const before = snapshot(sb.home);
    for (const args of [['validate'], ['plan'], ['apply', '--yes']]) {
      const r = cli(sb, args);
      assert.equal(r.code, code, `${label}: ${args.join(' ')}\n${r.out}`);
      if (code === 0) {
        assert.doesNotMatch(r.out, /unknown target/);
      } else {
        assert.match(r.out, /demo-skill[\\/]SKILL\.md: unknown target "claud"/);
        assert.deepEqual(snapshot(sb.home), before, `${label}: ${args.join(' ')} wrote into the home folder`);
      }
    }
    if (code === 0) {
      assert.ok(!Object.keys(snapshot(sb.home)).some((file) => file.includes('demo-skill')), `${label}: the skill was deployed`);
    }
  }
});

test('user plan and apply keep existing managed outputs when an instruction target becomes unknown', () => {
  const sb = sandbox();
  manifest(sb, ['claude', 'codex']);
  const rule = path.join(sb.source, 'base', 'instructions', '10-role.md');
  write(rule, '---\ntargets: [codex]\n---\n- ROLE PM\n');
  const first = cli(sb, ['apply', '--yes']);
  assert.equal(first.code, 0, first.out);
  assert.match(read(path.join(sb.home, '.codex', 'AGENTS.md')), /ROLE PM/);
  const before = snapshot(sb.home);
  for (const field of ['targets', 'exclude']) {
    write(rule, `---\n${field}: [codx]\n---\n- ROLE PM\n`);
    for (const args of [['validate'], ['plan'], ['plan', '--json'], ['apply', '--yes']]) {
      const r = cli(sb, args);
      assert.equal(r.code, 1, `${field}: ${args.join(' ')}\n${r.out}`);
      assert.match(r.out, /10-role\.md: unknown target "codx"/);
      assert.deepEqual(snapshot(sb.home), before, `${field}: ${args.join(' ')} changed a managed output or the state file`);
    }
  }
});

test('screenshotsDir follows the macOS capture location and defaults to the Desktop', async () => {
  const { screenshotsDir } = await import('../src/render.js');
  const mac = { os: 'macos', sandbox: false, paths: { home: '/Users/me' } };
  assert.equal(screenshotsDir(mac, () => ({ code: 1, stdout: '' })), '/Users/me/Desktop');
  assert.equal(screenshotsDir(mac, () => ({ code: 0, stdout: '~/Pictures/Shots/\n' })), '/Users/me/Pictures/Shots');
  assert.equal(screenshotsDir({ ...mac, sandbox: true }, () => { throw new Error('must not read real prefs'); }), '/Users/me/Desktop');
  assert.equal(screenshotsDir({ os: 'windows', sandbox: false, paths: { home: 'C:\\Users\\me' } }), 'C:/Users/me/Pictures/Screenshots');
});

test('doctor warns when a skill is in both ~/.codex/skills and ~/.agents/skills', async () => {
  const { duplicateSkillChecks } = await import('../src/doctor.js');
  const sb = sandbox();
  const paths = { agentsHome: path.join(sb.home, '.agents'), codexHome: path.join(sb.home, '.codex') };
  write(path.join(paths.codexHome, 'skills', 'dup', 'SKILL.md'), '---\nname: dup\n---\n');
  write(path.join(paths.codexHome, 'skills', 'solo', 'SKILL.md'), '---\nname: solo\n---\n');
  write(path.join(paths.codexHome, 'skills', '.system', 'x', 'SKILL.md'), '---\nname: x\n---\n');
  write(path.join(paths.agentsHome, 'skills', 'dup', 'SKILL.md'), '---\nname: dup\n---\n');
  write(path.join(paths.agentsHome, 'skills', '.system', 'SKILL.md'), '---\nname: s\n---\n');
  const checks = duplicateSkillChecks(paths);
  assert.equal(checks.length, 1);
  assert.equal(checks[0].level, 'warn');
  assert.match(checks[0].msg, /^codex: dup exist in both/);
  assert.deepEqual(duplicateSkillChecks({ agentsHome: path.join(sb.root, 'none'), codexHome: paths.codexHome }), []);
});

test('import from ~/.codex/skills notes the duplicate Codex will load after apply', async () => {
  const { planImport } = await import('../src/importer.js');
  const sb = sandbox();
  const paths = { home: sb.home, agentsHome: path.join(sb.home, '.agents'), codexHome: path.join(sb.home, '.codex'), claudeHome: path.join(sb.home, '.claude') };
  write(path.join(paths.codexHome, 'skills', 'plan', 'SKILL.md'), '---\nname: plan\ndescription: plan things\n---\nbody\n');
  const plan = planImport({ paths, os: 'macos' }, { from: ['codex'], layerDir: path.join(sb.source, 'base') });
  const w = plan.writes.find((x) => x.rel === 'skills/plan/SKILL.md');
  assert.equal(w.origin, '~/.codex/skills/plan');
  assert.ok(plan.notes.some((n) => /remove ~\/\.codex\/skills\/plan after applying/.test(n)));
});

test('import asks to remove a ~/.codex/skills copy only when every file of it was imported', async () => {
  const { planImport } = await import('../src/importer.js');
  const sb = sandbox();
  const paths = { home: sb.home, agentsHome: path.join(sb.home, '.agents'), codexHome: path.join(sb.home, '.codex'), claudeHome: path.join(sb.home, '.claude'), claudeJson: path.join(sb.home, '.claude.json') };
  write(path.join(paths.claudeHome, 'skills', 'col', 'SKILL.md'), '---\nname: col\n---\nclaude copy\n');
  write(path.join(paths.codexHome, 'skills', 'col', 'SKILL.md'), '---\nname: col\n---\ncodex copy\n');
  write(path.join(paths.codexHome, 'skills', 'sec', 'SKILL.md'), `---\nname: sec\n---\ntoken ghp_${'a'.repeat(36)}\n`);
  write(path.join(paths.codexHome, 'skills', 'part', 'SKILL.md'), '---\nname: part\n---\nbody\n');
  write(path.join(paths.codexHome, 'skills', 'part', 'notes.md'), `ghp_${'b'.repeat(36)}\n`);
  write(path.join(paths.codexHome, 'skills', 'ok', 'SKILL.md'), '---\nname: ok\n---\nbody\n');
  const plan = planImport({ paths, os: 'macos' }, { from: ['claude', 'codex'], layerDir: path.join(sb.source, 'base') });
  const removal = (name) => plan.notes.some((n) => n.includes(`remove ~/.codex/skills/${name} after applying`));
  assert.equal(plan.writes.find((x) => x.rel === 'skills/col/SKILL.md').origin, '~/.claude/skills/col');
  assert.ok(!plan.writes.some((x) => x.rel.startsWith('skills/sec/')));
  assert.ok(plan.writes.some((x) => x.rel === 'skills/part/SKILL.md'));
  assert.ok(!plan.writes.some((x) => x.rel === 'skills/part/notes.md'));
  assert.equal(removal('col'), false);
  assert.equal(removal('sec'), false);
  assert.equal(removal('part'), false);
  assert.equal(removal('ok'), true);
});

test('screenshotsDir falls back to the Desktop for an unusable location and keeps special characters in home', async () => {
  const { screenshotsDir } = await import('../src/render.js');
  const mac = { os: 'macos', sandbox: false, paths: { home: '/Users/me' } };
  assert.equal(screenshotsDir(mac, () => ({ code: 0, stdout: '/\n' })), '/Users/me/Desktop');
  assert.equal(screenshotsDir(mac, () => ({ code: 0, stdout: 'Shots\n' })), '/Users/me/Desktop');
  const odd = { ...mac, paths: { home: "/Users/a$&b$'c" } };
  assert.equal(screenshotsDir(odd, () => ({ code: 0, stdout: '~/Shots\n' })), "/Users/a$&b$'c/Shots");
  assert.equal(screenshotsDir(odd, () => ({ code: 1, stdout: '' })), "/Users/a$&b$'c/Desktop");
});

test('the init template uses only built-in variables that 0.1.7 engines know', () => {
  const legacy = ['home', 'os', 'hostname', 'user', 'sep', 'source', 'node', 'agentLayers', 'appData', 'localAppData', 'xdgConfig', 'claudeHome', 'codexHome', 'geminiHome', 'copilotHome', 'kimiHome', 'grokHome', 'homeSlash'];
  const text = read(new URL('../templates/init/agent-layers.jsonc', import.meta.url)).replace(/^\s*\/\/.*$/gm, '');
  const used = [...text.matchAll(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g)].map((m) => m[1]);
  assert.ok(used.length > 0);
  assert.deepEqual(used.filter((v) => !legacy.includes(v)), []);
});

test('existing files that are not UTF-8 are reported and left byte for byte unchanged', () => {
  const sb = sandbox();
  manifest(sb, ['codex', 'gemini']);
  const cp949 = Buffer.concat([Buffer.from('# '), Buffer.from([0xb1, 0xd4, 0xc4, 0xa2]), Buffer.from('\n\n- keep\n')]);
  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('# Mine\n\n- keep\n', 'utf16le')]);
  const agents = path.join(sb.home, '.codex', 'AGENTS.md');
  const gemini = path.join(sb.home, '.gemini', 'GEMINI.md');
  fs.mkdirSync(path.dirname(agents), { recursive: true });
  fs.mkdirSync(path.dirname(gemini), { recursive: true });
  fs.writeFileSync(agents, cp949);
  fs.writeFileSync(gemini, utf16);
  for (const args of [['plan'], ['apply', '--yes'], ['apply', '--yes', '--force']]) {
    const r = cli(sb, args);
    assert.match(r.out, /not valid UTF-8/, r.out);
    assert.match(r.out, /UTF-16 byte order mark/, r.out);
    assert.doesNotMatch(r.out, /AGENTS\.md[^\n]*rest of the file is preserved/, r.out);
    assert.ok(fs.readFileSync(agents).equals(cp949), `${args.join(' ')} rewrote the CP949 file`);
    assert.ok(fs.readFileSync(gemini).equals(utf16), `${args.join(' ')} rewrote the UTF-16 file`);
  }
});

test('a managed JSON key does not replace a user value of another type without --force', () => {
  const sb = sandbox();
  manifest(sb, ['gemini']);
  const settings = path.join(sb.home, '.gemini', 'settings.json');
  const mine = '{\n  "context": ["my-own.md"]\n}\n';
  write(settings, mine);
  let r = cli(sb, ['apply', '--yes']);
  assert.match(r.out, /conflict[^\n]*settings\.json/, r.out);
  assert.match(r.out, /would overwrite existing unmanaged values: context\n/, r.out);
  assert.equal(read(settings), mine);
  r = cli(sb, ['apply', '--yes', '--force']);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(JSON.parse(read(settings)).context, { fileName: ['AGENTS.md', 'GEMINI.md'] });
});

test('removing managed JSON keys leaves a file with comments in place and keeps its record', () => {
  const sb = sandbox();
  manifest(sb, ['gemini']);
  const settings = path.join(sb.home, '.gemini', 'settings.json');
  write(settings, '{\n  "ui": { "theme": "dark" }\n}\n');
  let r = cli(sb, ['apply', '--yes']);
  assert.equal(r.code, 0, r.out);
  const commented = read(settings).replace('{\n', '{\n  // my note\n');
  assert.match(commented, /\/\/ my note/);
  write(settings, commented);
  for (let i = 0; i < 2; i += 1) {
    r = cli(sb, ['uninstall', '--yes']);
    assert.match(r.out, /comments or trailing commas[^\n]*left in place[^\n]*context\.fileName/, r.out);
    assert.equal(read(settings), commented);
  }
  write(settings, commented.replace('  // my note\n', ''));
  r = cli(sb, ['uninstall', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(JSON.parse(read(settings)), { ui: { theme: 'dark' } });
});

test('import replaces URL passwords, URL query keys and auth-named values, and validate reports them', () => {
  const sb = sandbox();
  manifest(sb, ['claude']);
  const servers = {
    pg: { command: 'npx', args: ['-y', 'server-postgres', 'postgresql://app:FIXTUREpw123@db.internal:5432/app'] },
    dburl: { command: 'node', args: ['server.js'], env: { DATABASE_URL: 'postgres://app:FIXTUREpw123@db.internal/app', LOG_URL: 'http://localhost:8080/log' } },
    basic: { command: 'node', args: ['server.js'], env: { SN_INSTANCE: 'dev1', SN_AUTH: 'admin:FIXTUREpw123', USE_AUTH: 'true' } },
    query: { type: 'http', url: 'https://mcp.example.com/mcp?region=kr&api_key=FIXTUREkey123456&token=FIXTUREtok654321' },
    hdr: { type: 'http', url: 'https://mcp.example.com/mcp', headers: { 'X-Auth': 'FIXTUREkey123456', 'Proxy-Authorization': 'Basic FIXTUREb64value', Accept: 'application/json' } },
  };
  write(path.join(sb.home, '.claude.json'), JSON.stringify({ mcpServers: servers }));
  write(path.join(sb.home, '.claude', 'settings.json'), JSON.stringify({ model: 'opus', env: { DATABASE_URL: 'postgres://app:FIXTUREpw123@db.internal/app', SAFE: '1' } }));
  const r = cli(sb, ['import', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.doesNotMatch(r.out, /FIXTURE/, 'import printed a credential');
  assert.deepEqual(JSON.parse(read(path.join(sb.source, 'base', 'settings', 'claude.json'))).env, { SAFE: '1' });
  assert.match(r.out, /left out DATABASE_URL/);
  const mcp = (name) => JSON.parse(read(path.join(sb.source, 'base', 'mcp', `${name}.jsonc`)));
  for (const name of Object.keys(servers)) {
    assert.doesNotMatch(read(path.join(sb.source, 'base', 'mcp', `${name}.jsonc`)), /FIXTURE/, `${name} kept a plaintext credential`);
  }
  assert.equal(mcp('pg').args[2], 'postgresql://app:${secret:pg/arg-3-password}@db.internal:5432/app');
  assert.deepEqual(mcp('dburl').env, { DATABASE_URL: 'postgres://app:${secret:dburl/database-url-password}@db.internal/app', LOG_URL: 'http://localhost:8080/log' });
  assert.deepEqual(mcp('basic').env, { SN_INSTANCE: 'dev1', SN_AUTH: '${secret:basic/sn-auth}', USE_AUTH: 'true' });
  assert.equal(mcp('query').url, 'https://mcp.example.com/mcp?region=kr&api_key=${secret:query/url-api-key}&token=${secret:query/url-token}');
  assert.deepEqual(mcp('hdr').headers, { 'X-Auth': '${secret:hdr/header-x-auth}', 'Proxy-Authorization': 'Basic ${secret:hdr/header-proxy-authorization}', Accept: 'application/json' });
  for (const name of ['pg/arg-3-password', 'dburl/database-url-password', 'basic/sn-auth', 'query/url-api-key', 'query/url-token', 'hdr/header-x-auth', 'hdr/header-proxy-authorization']) {
    assert.ok(r.out.includes(name), `import did not list the secret ${name}`);
  }
  assert.equal(cli(sb, ['validate']).code, 0);
  write(path.join(sb.source, 'base', 'mcp', 'pg.jsonc'), JSON.stringify(servers.pg));
  write(path.join(sb.source, 'base', 'mcp', 'basic.jsonc'), JSON.stringify(servers.basic));
  write(path.join(sb.source, 'base', 'mcp', 'query.jsonc'), JSON.stringify({ transport: 'http', url: servers.query.url }));
  write(path.join(sb.source, 'base', 'mcp', 'hdr.jsonc'), JSON.stringify({ transport: 'http', url: servers.hdr.url, headers: servers.hdr.headers }));
  const v = cli(sb, ['validate']);
  assert.equal(v.code, 1, v.out);
  assert.doesNotMatch(v.out, /FIXTURE/, 'validate printed a credential');
  assert.match(v.out, /pg\.jsonc[^\n]*args[^\n]*password inside a URL/, v.out);
  assert.match(v.out, /basic\.jsonc[^\n]*env SN_AUTH/, v.out);
  assert.match(v.out, /query\.jsonc[^\n]*url[^\n]*query/, v.out);
  assert.match(v.out, /hdr\.jsonc[^\n]*header X-Auth/, v.out);
  assert.doesNotMatch(v.out, /USE_AUTH|Accept/, v.out);
});

test('plan says that environment variables for remote servers are not exported from the keychain', () => {
  const sb = sandbox();
  manifest(sb, ['claude']);
  write(path.join(sb.source, 'base', 'mcp', 'github.jsonc'), JSON.stringify({ transport: 'http', url: 'https://api.example.com/mcp/', headers: { Authorization: 'Bearer ${secret:github/token}' } }));
  const r = cli(sb, ['plan']);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Environment variables to set before starting the agent\n\s+GITHUB_TOKEN <- secret:github\/token\n/, r.out);
  assert.match(r.out, /agent-layers does not export these/, r.out);
  assert.match(r.out, /agent-layers exec --env VAR=@@secret:NAME@@ -- <agent>/, r.out);
  const local = sandbox();
  manifest(local, ['claude']);
  write(path.join(local.source, 'base', 'mcp', 'svc.jsonc'), JSON.stringify({ command: 'node', args: ['s.js'], env: { API_TOKEN: '${secret:svc/token}' } }));
  assert.doesNotMatch(cli(local, ['plan']).out, /does not export/);
});

test('exec refuses an --env value without a name and a value instead of setting a wrong variable', () => {
  const sb = sandbox();
  manifest(sb, ['claude']);
  const probe = ['--', process.execPath, '-e', 'process.stdout.write(`ran:${process.env.FO || ""}`)'];
  for (const bad of ['FOO', '=value']) {
    const r = cli(sb, ['exec', '--env', bad, ...probe]);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /--env needs KEY=VALUE/);
    assert.doesNotMatch(r.out, /ran:/);
  }
  const ok = cli(sb, ['exec', '--env', 'FO=a=b', ...probe]);
  assert.equal(ok.code, 0, ok.out);
  assert.equal(ok.out, 'ran:a=b');
});

test('import names the supported agents when --from has an unknown name', () => {
  const sb = sandbox();
  manifest(sb, ['claude']);
  write(path.join(sb.home, '.claude', 'CLAUDE.md'), '# mine\n');
  const r = cli(sb, ['import', '--from', 'claude,cursor', '--yes']);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /cannot import from "cursor"/);
  assert.match(r.out, /claude, codex, gemini, copilot/);
  assert.doesNotMatch(r.out, /Nothing to import|Wrote/);
});

test('the README of a new setup repository links to the agent-layers repository', () => {
  const pkg = JSON.parse(read(fileURLToPath(new URL('../package.json', import.meta.url))));
  const repository = pkg.repository.url.replace(/^git\+/, '').replace(/\.git$/, '');
  const sb = sandbox();
  const r = cli(sb, ['init', sb.source]);
  assert.equal(r.code, 0, r.out);
  assert.ok(read(path.join(sb.source, 'README.md')).includes(`[agent-layers](${repository})`));
});

test('apply and uninstall on a copied home keep the outputs of the original home', () => {
  const sb = sandbox();
  manifest(sb, ['claude']);
  write(path.join(sb.source, 'base', 'instructions', '10-extra.md'), '- Extra rule.\n');
  const first = cli(sb, ['apply', '--yes']);
  assert.equal(first.code, 0, first.out);
  const original = snapshot(sb.home, ['backups']);
  assert.ok(Object.keys(original).some((f) => f.includes('00-core.md')), JSON.stringify(Object.keys(original)));
  const copy = { ...sb, home: path.join(sb.root, 'copy') };
  fs.cpSync(sb.home, copy.home, { recursive: true });
  const plan = cli(copy, ['plan']);
  assert.equal(plan.code, 0, plan.out);
  assert.match(plan.out, /keep[^\n]*00-core\.md/, plan.out);
  assert.match(plan.out, /outside this home/, plan.out);
  let r = cli(copy, ['apply', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(snapshot(sb.home, ['backups']), original, 'apply on the copy changed the original home');
  assert.match(read(path.join(copy.home, '.claude', 'rules', 'agent-layers', '10-extra.md')), /Extra rule/);
  fs.rmSync(path.join(sb.source, 'base', 'instructions', '10-extra.md'));
  r = cli(copy, ['apply', '--yes']);
  assert.equal(r.code, 0, r.out);
  assert.equal(fs.existsSync(path.join(copy.home, '.claude', 'rules', 'agent-layers', '10-extra.md')), false, 'a removed rule inside the copy is still removed');
  assert.deepEqual(snapshot(sb.home, ['backups']), original, 'the second apply on the copy changed the original home');
  r = cli(copy, ['uninstall', '--yes']);
  assert.deepEqual(snapshot(sb.home, ['backups']), original, `uninstall on the copy changed the original home\n${r.out}`);
});

test('a __proto__ key in a settings fragment is refused and never reaches Object.prototype', async () => {
  const { parseJsonc } = await import('../src/formats/jsonc.js');
  const { planManagedMerge, deepMerge } = await import('../src/formats/jsonmerge.js');
  try {
    assert.throws(() => planManagedMerge({}, parseJsonc('{"a": {"__proto__": {"pollutedByMerge": true}}}')), /'__proto__' is not supported/);
    assert.throws(() => deepMerge({}, parseJsonc('{"__proto__": {"pollutedByDeepMerge": true}}')), /'__proto__' is not supported/);
    assert.equal(({}).pollutedByMerge, undefined);
    assert.equal(({}).pollutedByDeepMerge, undefined);
    const ok = planManagedMerge({}, parseJsonc('{"constructor": {"x": 1}, "prototype": 2}'));
    assert.deepEqual(ok.result, { constructor: { x: 1 }, prototype: 2 });
  } finally {
    delete Object.prototype.pollutedByMerge;
    delete Object.prototype.pollutedByDeepMerge;
  }
});

test('windows shims refuse arguments with line breaks instead of silently dropping the rest', { skip: !IS_WIN }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-layers-shim-'));
  tempRoots.push(dir);
  fakeCommand(dir, 'echoargs', "process.stdout.write(JSON.stringify(process.argv.slice(2)));");
  for (const arg of ['line1\nline2', 'line1\r\nline2', 'a\r&echo x']) {
    assert.throws(() => run(path.join(dir, 'echoargs.cmd'), [arg, 'second']), /line break/);
  }
});

test('#2 claude CLI route: a failed MCP removal keeps the record', () => {
  const sb = sandbox();
  manifest(sb, ['claude'], { claude: { mcp: 'cli' } });
  const bin = path.join(sb.root, 'fakebin');
  fakeCommand(bin, 'claude', FAKE_CLAUDE);
  const store = path.join(sb.home, '.claude.json');
  const log = path.join(sb.root, 'claude.log');
  fs.writeFileSync(log, '');
  write(path.join(sb.source, 'base', 'mcp', 'svc.jsonc'), JSON.stringify({ command: 'svc', args: [] }));
  const env = { PATH: `${bin}${path.delimiter}${process.env.PATH}`, AGENT_LAYERS_SANDBOX_CLAUDE_CLI: '1', FAKE_CLAUDE_JSON: store, FAKE_CLAUDE_LOG: log };
  let r = cli(sb, ['apply', '--yes'], { env });
  assert.equal(r.code, 0, r.out);
  fs.rmSync(path.join(sb.source, 'base', 'mcp', 'svc.jsonc'));
  r = cli(sb, ['apply', '--yes'], { env: { ...env, FAKE_CLAUDE_FAIL_REMOVE: 'svc' } });
  assert.notEqual(r.code, 0, r.out);
  assert.match(r.out, /simulated remove failure/);
  assert.ok(JSON.parse(read(store)).mcpServers.svc);
  const state = JSON.parse(read(path.join(sb.home, '.agent-layers', 'state.json')));
  assert.ok(Object.values(state.outputs).some((o) => o.type === 'claude-mcp'), 'the record must stay while the server is still registered');
  r = cli(sb, ['apply', '--yes'], { env });
  assert.equal(r.code, 0, r.out);
  assert.equal(JSON.parse(read(store)).mcpServers.svc, undefined);
});

test('macOS keychain input refuses line breaks that security -i would run as another command', async () => {
  const { macKeychainAddInput } = await import('../src/secrets/index.js');
  assert.equal(macKeychainAddInput('agent-layers', 'gh/token', 'a"b\\c'), 'add-generic-password -U -s "agent-layers" -a "gh/token" -w "a\\"b\\\\c"\n');
  assert.throws(() => macKeychainAddInput('agent-layers', 'gh/token', 'x\ndelete-generic-password -s other'), /line break/);
  assert.throws(() => macKeychainAddInput('svc\nfind-generic-password', 'gh/token', 'x'), /line break/);
  assert.throws(() => macKeychainAddInput('agent-layers', 'gh/token', 'x\0y'), /line break/);
});

test('project outputs behind a link that leads outside the project are errors and never written', { skip: !HAS_GIT }, () => {
  const sb = sandbox();
  manifest(sb, ['claude']);
  const repo = path.join(sb.root, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  spawnSync('git', ['init', '-q', repo]);
  write(path.join(sb.source, 'projects', 'p', 'project.jsonc'), JSON.stringify({ name: 'p', mode: 'private', match: { dirName: ['repo'] } }));
  write(path.join(sb.source, 'projects', 'p', 'skills', 'demo', 'SKILL.md'), '---\nname: demo\ndescription: d\n---\n# Demo\n');
  const outside = path.join(sb.root, 'outside');
  fs.mkdirSync(outside);
  const link = path.join(repo, '.claude');
  try {
    fs.symlinkSync(outside, link, IS_WIN ? 'junction' : 'dir');
  } catch {
    return;
  }
  let r = cli(sb, ['project', 'plan'], { cwd: repo });
  assert.match(r.out, /error/);
  assert.match(r.out, /outside the project/);
  r = cli(sb, ['project', 'apply', '--yes'], { cwd: repo });
  assert.deepEqual(fs.readdirSync(outside), [], `nothing may be written outside the project\n${r.out}`);

  fs.rmSync(link, { recursive: false, force: true });
  if (fs.existsSync(link)) {
    fs.rmdirSync(link);
  }
  const inside = path.join(repo, 'local-claude');
  fs.mkdirSync(inside);
  fs.symlinkSync(inside, link, IS_WIN ? 'junction' : 'dir');
  r = cli(sb, ['project', 'apply', '--yes'], { cwd: repo });
  assert.equal(r.code, 0, r.out);
  assert.ok(fs.existsSync(path.join(inside, 'skills', 'demo', 'SKILL.md')), `a link that stays inside the project is still written through\n${r.out}`);
});

test('apply refuses a project output when a link to outside the project appears after the plan', async () => {
  const { buildPlan, applyPlan } = await import('../src/engine.js');
  const sb = sandbox();
  const ctx = { paths: { stateDir: path.join(sb.home, '.agent-layers') } };
  const repo = path.join(sb.root, 'repo');
  const outside = path.join(sb.root, 'outside');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(outside);
  const state = { version: 1, outputs: {}, projects: {}, history: [] };
  const o = { id: 'project|file|x', type: 'file', path: path.join(repo, '.claude', 'x.md'), content: '# x\n', adapters: new Set(['claude']), stayWithin: [repo] };
  const plan = buildPlan(ctx, { outputs: [o], state, scopeKey: 'project:p' });
  assert.equal(plan.items[0].action, 'create');
  try {
    fs.symlinkSync(outside, path.join(repo, '.claude'), IS_WIN ? 'junction' : 'dir');
  } catch {
    return;
  }
  const results = applyPlan(ctx, plan, state, { scope: 'project', project: 'p', root: repo });
  assert.equal(results[0].status, 'failed');
  assert.match(results[0].error, /outside the project/);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('purge never removes a Gemini folder outside tmp or history for an unsafe projects.json id', async () => {
  const { findAgentData } = await import('../src/project.js');
  const { createContext } = await import('../src/context.js');
  const sb = sandbox();
  const ctx = createContext({ home: sb.home });
  const root = path.join(sb.root, 'work');
  const gemini = path.join(sb.home, '.gemini');
  write(path.join(gemini, 'settings.json'), '{}\n');
  write(path.join(gemini, 'tmp', 'work', 'chat.json'), '{}\n');
  for (const bad of ['..', '.', `..${path.sep}..`, 'a/../..']) {
    write(path.join(gemini, 'projects.json'), JSON.stringify({ projects: { [root]: bad } }));
    const removable = findAgentData(ctx, root).filter((d) => d.remove).map((d) => path.resolve(d.path));
    for (const p of removable) {
      assert.ok(p.startsWith(path.join(gemini, 'tmp') + path.sep) || p.startsWith(path.join(gemini, 'history') + path.sep) || !p.startsWith(gemini), `id ${JSON.stringify(bad)} made purge remove ${p}`);
    }
  }
  write(path.join(gemini, 'projects.json'), JSON.stringify({ projects: { [root]: 'work' } }));
  assert.ok(findAgentData(ctx, root).some((d) => d.remove === 'dir' && path.resolve(d.path) === path.join(gemini, 'tmp', 'work')), 'a plain id is still removed');
});

test('purge keeps a Claude folder that holds a transcript whose folder cannot be read', async () => {
  const { findAgentData } = await import('../src/project.js');
  const { createContext } = await import('../src/context.js');
  const sb = sandbox();
  const ctx = createContext({ home: sb.home });
  const root = path.join(sb.root, 'sample-a_portal');
  const dir = path.join(sb.home, '.claude', 'projects', path.resolve(root).replace(/[^A-Za-z0-9]/g, '-'));
  write(path.join(dir, 'a.jsonl'), `${JSON.stringify({ type: 'user', cwd: root })}\n`);
  write(path.join(dir, 'b.jsonl'), `${JSON.stringify({ type: 'summary', summary: 'no folder recorded' })}\n`);
  const late = [...Array.from({ length: 60 }, () => JSON.stringify({ type: 'file-history-snapshot' })), JSON.stringify({ type: 'user', cwd: root })];
  write(path.join(dir, 'c.jsonl'), `${late.join('\n')}\n`);
  write(path.join(dir, 'memory', 'MEMORY.md'), 'facts\n');
  const items = findAgentData(ctx, root).filter((i) => i.agent === 'claude');
  const removable = items.filter((i) => i.remove).map((i) => i.path);
  assert.ok(!removable.includes(dir), 'the folder must not be removed as a whole');
  assert.ok(removable.includes(path.join(dir, 'a.jsonl')));
  assert.ok(removable.includes(path.join(dir, 'c.jsonl')), 'a folder recorded after line 50 still counts');
  assert.ok(!removable.includes(path.join(dir, 'b.jsonl')));
  assert.ok(items.some((i) => i.path === dir && i.remove === null));
});

test('purge refuses a project path that is a link to the home folder', async () => {
  const { assertSafeRoot } = await import('../src/project.js');
  const { createContext } = await import('../src/context.js');
  const sb = sandbox();
  const ctx = createContext({ home: sb.home });
  const link = path.join(sb.root, 'looks-like-a-project');
  try {
    fs.symlinkSync(sb.home, link, IS_WIN ? 'junction' : 'dir');
  } catch {
    return;
  }
  assert.throws(() => assertSafeRoot(ctx, link), /refusing to purge.*home folder/);
  const plain = path.join(sb.root, 'plain');
  fs.mkdirSync(plain);
  assert.doesNotThrow(() => assertSafeRoot(ctx, plain));
});
