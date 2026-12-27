import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ADAPTER_IDS } from '../src/adapters/registry.js';
import { RELAY_AGENTS } from '../src/relay/agents.js';
import { FAKE_CODEX, git, setup } from './fixtures/relay/harness.mjs';

const FAKE_AGENT = fileURLToPath(new URL('./fixtures/relay/fake-agent.mjs', import.meta.url));
const hasBwrap = process.platform === 'linux' && spawnSync('bwrap', ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--unshare-pid', 'true']).status === 0;
const needsBwrap = { skip: hasBwrap ? false : 'needs bubblewrap' };
const JOB = { id: 'job-1', write: true, session: null, model: null };
const FILES = { answer: '/job/answer.md', prompt: '/job/prompt.md', text: 'the prompt' };

function withAgent(t) {
  const env = setup(t);
  const r = env.cli(['add', 'pc', '--host', 'user@pc', '--key', env.key, '--agents', `codex=${FAKE_CODEX},claude=${FAKE_AGENT}`]);
  assert.equal(r.code, 0, r.stderr);
  return { ...env, added: r };
}

function replay(id, events) {
  const seen = { session: null, usage: null, error: null, answer: null };
  const rows = events.flatMap((event) => {
    RELAY_AGENTS[id].events.read(event, seen);
    return RELAY_AGENTS[id].events.rows(event);
  });
  return { ...seen, rows: rows.map(({ phase, id: call, tool, summary, text }) => [phase, call ?? text, tool, summary].filter((v) => v !== undefined && v !== null).join(' ')) };
}

test('relay agents: every agent agent-layers knows can receive jobs, except Zed, which has no command for it', () => {
  assert.deepEqual(ADAPTER_IDS.filter((id) => !RELAY_AGENTS[id]), ['zed']);
  assert.deepEqual(Object.keys(RELAY_AGENTS).filter((id) => !ADAPTER_IDS.includes(id)), []);
});

test('relay agents: no agent is started with an option that turns its own checks off', () => {
  for (const [id, agent] of Object.entries(RELAY_AGENTS)) {
    for (const job of [JOB, { ...JOB, write: false, session: 's-1', model: 'm-1' }]) {
      const args = agent.args(job, FILES);
      assert.ok(args.every((arg) => typeof arg === 'string'), id);
      assert.doesNotMatch(args.join(' '), /dangerous|yolo|always-approve|bypass|allow-all|trust-all|skip-permissions|--force|--brave/i, id);
      assert.equal(args.includes('m-1'), job.model !== null, id);
    }
    assert.ok(agent.hasOwnSandbox || agent.state.length > 0, id);
  }
});

test('relay agents: the answer, conversation, tools and errors are read from each output format', () => {
  assert.deepEqual(replay('antigravity', [
    { event: 'init', conversation_id: 'c-1', init: {} },
    { event: 'step_update', step_update: { conversation_id: 'c-1', step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command', tool_info: { parameters: { CommandLine: 'ls' } } } },
    { event: 'step_update', step_update: { conversation_id: 'c-1', step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'run_command', tool_info: { parameters: { CommandLine: 'ls' }, output: 'Command exited with code 1.' } } },
    { event: 'result', result: { conversation_id: 'c-1', status: 'SUCCESS', response: 'OK\n', usage: { output_tokens: 3 } } },
  ]), { session: 'c-1', usage: { output_tokens: 3 }, error: null, answer: 'OK\n', rows: ['start step-2 run_command ls', 'failed step-2 run_command ls'] });
  assert.equal(replay('antigravity', [{ event: 'result', result: { status: 'ERROR', response: '', error: 'no quota' } }]).error, 'no quota');
  const grok = replay('grok', [
    { type: 'assistant', session_id: 'g-1', message: { content: [{ type: 'text', text: 'first' }] } },
    { type: 'tool_call', subtype: 'started', call_id: 't1', tool_call: { shellToolCall: { args: { command: 'ls' } } } },
    { type: 'tool_call', subtype: 'completed', call_id: 't1', tool_call: { shellToolCall: { args: { command: 'ls' }, result: { spawnError: {} } } } },
    { type: 'tool_call', subtype: 'started', call_id: 't2', tool_call: { function: { name: 'write', arguments: '{"file_path":"a.txt"}' } } },
    { type: 'assistant', session_id: 'g-1', message: { content: [{ type: 'text', text: 'last' }] } },
    { type: 'result', subtype: 'success', is_error: false, result: 'firstlast', usage: { outputTokens: 5 } },
  ]);
  assert.deepEqual([grok.session, grok.answer, grok.usage.output_tokens, grok.rows], ['g-1', 'last', 5, ['say first', 'start t1 Bash ls', 'failed t1 Bash ls', 'start t2 write a.txt', 'say last']]);
  const copilot = replay('copilot', [
    { type: 'assistant.message', data: { content: '', toolRequests: [{}] } },
    { type: 'tool.execution_start', data: { toolCallId: 't1', toolName: 'bash', arguments: { command: 'cat a.txt' } } },
    { type: 'tool.execution_complete', data: { toolCallId: 't1', success: true } },
    { type: 'assistant.message', data: { content: 'hi', toolRequests: [] } },
    { type: 'result', sessionId: 'p-1', exitCode: 0 },
  ]);
  assert.deepEqual([copilot.session, copilot.answer, copilot.rows], ['p-1', 'hi', ['start t1 bash cat a.txt', 'ok t1', 'say hi']]);
  const gemini = replay('gemini', [
    { type: 'init', session_id: 'm-1' },
    { type: 'message', role: 'assistant', content: 'thinking', delta: true },
    { type: 'tool_use', tool_name: 'read_file', tool_id: 't1', parameters: { path: 'a.txt' } },
    { type: 'tool_result', tool_id: 't1', status: 'success' },
    { type: 'message', role: 'assistant', content: 'an', delta: true },
    { type: 'message', role: 'assistant', content: 'swer', delta: true },
    { type: 'result', status: 'success', stats: { output_tokens: 2 } },
  ]);
  assert.deepEqual([gemini.session, gemini.answer, gemini.error, gemini.rows], ['m-1', 'answer', null, ['start t1 read_file a.txt', 'ok t1']]);
  const kimi = replay('kimi', [
    { role: 'assistant', content: '', tool_calls: [{ id: 't1', function: { name: 'Shell', arguments: '{"command":"ls"}' } }] },
    { role: 'tool', tool_call_id: 't1', content: 'x' },
    { role: 'assistant', content: 'done' },
    { role: 'meta', type: 'session.resume_hint', session_id: 'k-1' },
  ]);
  assert.deepEqual([kimi.session, kimi.answer, kimi.rows], ['k-1', 'done', ['start t1 Shell ls', 'ok t1', 'say done']]);
  const opencode = replay('opencode', [
    { type: 'tool_use', sessionID: 'o-1', part: { callID: 't1', tool: 'bash', state: { status: 'completed', input: { command: 'ls' } } } },
    { type: 'text', sessionID: 'o-1', part: { text: 'done' } },
  ]);
  assert.deepEqual([opencode.session, opencode.answer, opencode.rows], ['o-1', 'done', ['ok t1 bash ls', 'say done']]);
  const goose = replay('goose', [
    { type: 'message', message: { id: 'a', role: 'assistant', content: [{ type: 'toolRequest', id: 't1', toolCall: { value: { name: 'shell', arguments: { command: 'ls' } } } }] } },
    { type: 'message', message: { id: 'b', role: 'user', content: [{ type: 'toolResponse', id: 't1', toolResult: { status: 'success' } }] } },
    { type: 'message', message: { id: 'c', role: 'assistant', content: [{ type: 'text', text: 'do' }] } },
    { type: 'message', message: { id: 'c', role: 'assistant', content: [{ type: 'text', text: 'ne' }] } },
  ]);
  assert.deepEqual([goose.answer, goose.rows], ['done', ['start t1 shell ls', 'ok t1']]);
  assert.equal(replay('cline', [{ type: 'run_start', sessionId: 'l-1' }, { type: 'run_result', text: 'done', finishReason: 'completed' }]).answer, 'done');
  assert.equal(replay('junie', [{ sessionId: 'j-1', result: 'done' }]).answer, 'done');
});

test('relay agents: an unknown agent, one that cannot receive jobs and a change of agent are refused before anything is sent', (t) => {
  const env = withAgent(t);
  assert.match(env.added.stdout, /Can receive jobs: codex \(.*claude \(0\.0\.0-fake\)/);
  assert.match(env.added.stderr, /Claude Code on pc is not logged in/);
  for (const [agent, problem] of [['nobody', /unknown agent "nobody"/], ['constructor', /unknown agent/], ['zed', /Zed has no command/]]) {
    const r = env.cli(['send', 'pc', '--agent', agent, 'x']);
    assert.equal(r.code, 2);
    assert.match(r.stderr, problem);
  }
  const first = env.send(['hello']);
  assert.equal(first.view.state, 'done');
  const other = env.cli(['send', 'pc', '--agent', 'claude', '--continue', first.view.id, 'x']);
  assert.equal(other.code, 2);
  assert.match(other.stderr, /ran on codex, so only codex can continue it/);
  assert.equal(fs.readdirSync(env.jobs).length, 1);
});

test('relay agents: a PC registered by an older version keeps its codex path', (t) => {
  const env = withAgent(t);
  const file = path.join(env.home, '.agent-layers', 'relay', 'hosts.json');
  const { pc: { agents, ...old } } = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ pc: { ...old, codex: agents.codex } }));
  assert.equal(env.send(['hello']).view.state, 'done');
});

test('relay agents: without a sandbox only Codex runs, and nothing is started', { skip: hasBwrap ? 'bubblewrap works here' : false }, (t) => {
  const env = withAgent(t);
  assert.match(env.added.stderr, /every agent except Codex is refused on pc/);
  const r = env.cli(['send', 'pc', '--agent', 'claude', 'x']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /bubblewrap/);
  assert.deepEqual(fs.existsSync(env.jobs) ? fs.readdirSync(env.jobs) : [], []);
});

test('relay agents: an agent writes only its own state, and the worktree when edits are allowed', needsBwrap, (t) => {
  const env = withAgent(t);
  fs.mkdirSync(path.join(env.remote, '.claude'));
  fs.mkdirSync(path.join(env.remote, '.ssh'));
  fs.writeFileSync(path.join(env.remote, '.ssh', 'id_test'), 'not a real key');
  const outside = { home: 'EROFS', state: 'written', repository: 'EROFS', jobs: 'EROFS', key: 'hidden' };
  const pick = ({ home, state, repository, jobs, key }) => ({ home, state, repository, jobs, key });
  const read = env.send(['--agent', 'claude', '--repo', 'repo', 'look']);
  assert.equal(read.code, 0, read.stderr);
  const readAnswer = JSON.parse(read.view.answer);
  assert.equal(readAnswer.folder, 'EROFS');
  assert.deepEqual(pick(readAnswer), outside);
  const write = env.send(['--agent', 'claude', '--repo', 'repo', '--write', 'edit "한글"']);
  const writeAnswer = JSON.parse(write.view.answer);
  assert.equal(writeAnswer.folder, 'written');
  assert.equal(writeAnswer.prompt, 'edit "한글"');
  assert.deepEqual(pick(writeAnswer), outside);
  assert.equal(write.view.usage.output_tokens, 7);
  assert.equal(git(env.remoteRepo, 'status', '--short'), '');
  assert.match(env.cli(['patch', write.view.id]).stdout, /made-here\.txt/);
  const next = env.send(['--continue', write.view.id, '--write', 'more']);
  assert.equal(JSON.parse(next.view.answer).resumed, 'fake-session');
  assert.match(env.cli(['list']).stdout, /claude/);
});

test('relay agents: reading the home folder or the agent\'s own folder opens nothing more', needsBwrap, (t) => {
  const env = withAgent(t);
  fs.mkdirSync(path.join(env.remote, '.claude', 'notes'), { recursive: true });
  fs.mkdirSync(path.join(env.remote, '.ssh'));
  fs.writeFileSync(path.join(env.remote, '.ssh', 'id_test'), 'not a real key');
  const home = JSON.parse(env.send(['--agent', 'claude', '--dir', '.', 'look']).view.answer);
  assert.deepEqual([home.folder, home.home, home.state, home.key], ['EROFS', 'EROFS', 'written', 'hidden']);
  const own = JSON.parse(env.send(['--agent', 'claude', '--dir', '.claude/notes', 'look']).view.answer);
  assert.deepEqual([own.folder, own.state, own.key], ['EROFS', 'written', 'hidden']);
});

test('relay agents: an error the agent reports with exit code 0 is a failure, and cancel ends the agent', needsBwrap, (t) => {
  const env = withAgent(t);
  const refused = env.send(['--agent', 'claude', 'refuse']);
  assert.equal(refused.code, 1);
  assert.match(refused.view.reason, /Not logged in/);
  const id = env.cli(['send', 'pc', '--agent', 'claude', '--no-wait', 'hang']).stdout.trim();
  assert.equal(JSON.parse(env.cli(['cancel', id, '--json']).stdout).state, 'cancelled');
  assert.equal(spawnSync('pgrep', ['-f', `${id}.*fake-agent`]).status, 1);
});
