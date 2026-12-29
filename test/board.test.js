import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buddyLines, makerOf } from '../src/board/buddy.js';
import { hookSettings, pluginDir, versionProblem } from '../src/board/claude-plugin.js';
import { codexHookCommand, codexLauncher, hookSetting } from '../src/board/codex-hooks.js';
import { boardLink } from '../src/board/link.js';
import { boardCommandLine, canOpenWindow, startLine, windowEnv } from '../src/board/open.js';
import { applyEvent, newLane } from '../src/board/reduce.js';
import { listFrame, newUi, pressKey, runScreen } from '../src/board/screen.js';
import { createSource, toolLogDir } from '../src/board/source.js';
import { newTail, readNewLines } from '../src/board/tail.js';
import { hookRow, maskText } from '../src/board/tool-row.js';
import { dayClock, paintLine, textWidth, wrapLine } from '../src/board/text.js';
import { laneBlock } from '../src/board/render.js';
import { attachTools, newToolLog, pickPlanLog } from '../src/board/tools.js';
import { detailView, laneView } from '../src/board/view.js';

const BIN = fileURLToPath(new URL('../bin/agent-layers.js', import.meta.url));
const HOOK = fileURLToPath(new URL('../src/board/tool-hook.js', import.meta.url));
const FAKE_AI = fileURLToPath(new URL('./fixtures/workflow/fake-ai.mjs', import.meta.url));
const RUN = '11111111-1111-4111-8111-111111111111';
const PLAN = '22222222-2222-4222-8222-222222222222';
const T0 = Date.parse('2026-01-02T03:00:00.000Z');
const SECRETS = ['GOAL-TEXT-X', 'HOST-NAME-X', 'secret-folder-x', 'AGENT-NAME-X', 'ERROR-TEXT-X', 'STEP-NAME-X', 'CHECK-NAME-X', 'command-text-x'];
const ROOTS = [];
after(() => ROOTS.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

function temp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'board-'));
  ROOTS.push(dir);
  return dir;
}

function context(home = temp()) {
  return { home, nodePath: process.execPath, paths: { stateDir: path.join(home, '.agent-layers'), claudeHome: path.join(home, '.claude') } };
}

function eventsOf(list, { status = 'RUNNING' } = {}) {
  let current = 'PLANNED';
  let stopReason;
  let streak = 0;
  let lastError;
  return list.map(([seconds, type, data = {}, change = {}], i) => {
    current = change.status || (type === 'run.started' ? status : current);
    stopReason = change.stopReason;
    streak = change.streak ?? streak;
    lastError = change.lastError ?? lastError;
    return { seq: i + 1, at: new Date(T0 + seconds * 1000).toISOString(), type, data, state: { status: current, stopReason, steps: { 'STEP-NAME-X': { status: change.stepDone ? 'SUCCEEDED' : 'RUNNING', attempts: 1, ...(lastError ? { lastError } : {}) } }, budget: { failureStreak: { count: streak } } } };
  });
}

const call = (role, stepId, more = {}) => ({ role, stepId, attempt: 1, retry: 0, agentId: 'AGENT-NAME-X', ...more });
const STORY = [
  [0, 'run.created', { planHash: 'x' }],
  [1, 'run.acquired', { pid: process.pid, hostname: os.hostname(), ownerId: 'o' }],
  [1, 'workspace.created', { path: 'C:/secret-folder-x/wt', hostname: 'HOST-NAME-X' }],
  [1, 'run.started'],
  [2, 'process.starting', { checkId: 'CHECK-NAME-X' }],
  [4, 'checks.baseline', { results: [] }],
  [5, 'call.started', call('coder', 'STEP-NAME-X')],
  [15, 'agent.output', { ...call('coder', 'STEP-NAME-X'), inputTokens: 1, outputTokens: 20, cost: 0.5 }],
  [15, 'call.finished', call('coder', 'STEP-NAME-X')],
  [16, 'step.verifying', { stepId: 'STEP-NAME-X' }],
  [18, 'checks.finished', { stepId: 'STEP-NAME-X', results: [{ id: 'CHECK-NAME-X', exitCode: 1, failedTests: [] }] }],
  [18, 'step.check-failed', { stepId: 'STEP-NAME-X' }, { lastError: 'ERROR-TEXT-X in C:/secret-folder-x', streak: 2 }],
  [20, 'call.started', call('coder', 'STEP-NAME-X', { attempt: 2 })],
];

function writeRun(ctx, id, events, { goal = 'GOAL-TEXT-X', planning = null, policy = {} } = {}) {
  const dir = path.join(ctx.paths.stateDir, 'workflows', id);
  fs.mkdirSync(path.join(dir, 'artifacts'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'policy.json'), JSON.stringify(policy));
  fs.writeFileSync(path.join(dir, 'plan.json'), JSON.stringify({ goal }));
  if (planning) {
    fs.writeFileSync(path.join(dir, 'artifacts', 'planning.json'), JSON.stringify(planning));
  }
  fs.writeFileSync(path.join(dir, 'events.jsonl'), events.map((e) => `${JSON.stringify(e)}\n`).join(''));
  return path.join(dir, 'events.jsonl');
}

function hookInput(ctx, id, event, more = {}) {
  return { hook_event_name: event, session_id: 's1', cwd: path.join(ctx.paths.stateDir, 'worktrees', id), ...more };
}

function writeToolLog(ctx, id, inputs) {
  fs.mkdirSync(toolLogDir(ctx), { recursive: true });
  const rows = inputs.map(([seconds, event, more]) => hookRow(hookInput(ctx, id, event, more), T0 + seconds * 1000));
  fs.writeFileSync(path.join(toolLogDir(ctx), `${id}.jsonl`), rows.map((r) => `${JSON.stringify(r)}\n`).join(''));
}

function laneOf(ctx, id, now, options) {
  const source = createSource(ctx, options);
  source.poll(now);
  const item = source.lanes(now).find((i) => (i.kind === 'run' ? i.lane.id : i.id) === id);
  return { source, item };
}

test('a lane shows the station, dwell time, loops and usage of its events', () => {
  const lane = newLane(RUN);
  eventsOf(STORY).forEach((e) => applyEvent(lane, e));
  const view = laneView({ kind: 'run', lane, alerts: [] }, { now: T0 + 30000 });
  assert.equal(view.current, 'code');
  assert.deepEqual(view.stations.prepare, { state: 'done', dwellMs: 3000, entries: 0, rework: 0 });
  assert.deepEqual(view.stations.code, { state: 'running', dwellMs: 21000, entries: 2, rework: 1 });
  assert.equal(view.stations.check.state, 'redo');
  assert.equal(view.stations.review.state, 'waiting');
  assert.deepEqual(view.usage, { calls: 2, costReported: 1, costUsd: 0.5, outputTokens: 20 });
});

test('retries of the CLI and format retries are not loops', () => {
  const lane = newLane(RUN);
  eventsOf([[0, 'run.created'], [1, 'run.started'], [2, 'call.started', call('coder', 'a')], [3, 'call.failed', call('coder', 'a')], [4, 'call.started', call('coder', 'a', { retry: 1 })], [5, 'call.finished', call('coder', 'a')], [6, 'call.started', call('coder', 'a', { resultRepair: 1 })]]).forEach((e) => applyEvent(lane, e));
  assert.equal(lane.stations.code.rework, 0);
  assert.deepEqual(lane.calls.map((c) => c.kind), [null, 'retry', 'format-retry']);
});

test('a stopped run keeps the station it stopped at, and a finished run has no redo left', () => {
  const stopped = newLane(RUN);
  eventsOf([...STORY, [25, 'run.blocked', { reason: 'role-blocked' }, { status: 'BLOCKED', stopReason: 'role-blocked' }]]).forEach((e) => applyEvent(stopped, e));
  assert.equal(stopped.stations.code.state, 'blocked');
  assert.equal(stopped.reason, 'role-blocked');
  assert.equal(stopped.calls[1].status, 'no-result');
  const done = newLane(RUN);
  eventsOf([...STORY, [25, 'run.succeeded', {}, { status: 'SUCCEEDED' }]]).forEach((e) => applyEvent(done, e));
  assert.equal(done.stations.check.state, 'done');
});

test('reading the events in pieces, or again after a restart, gives the same lane', () => {
  const ctx = context();
  const events = eventsOf(STORY);
  const whole = events.map((e) => `${JSON.stringify(e)}\n`).join('');
  const file = writeRun(ctx, RUN, []);
  const now = T0 + 30000;
  const live = createSource(ctx);
  for (let i = 0; i < whole.length; i += 97) {
    fs.appendFileSync(file, whole.slice(i, i + 97));
    live.poll(now);
  }
  const { source: fresh } = laneOf(ctx, RUN, now);
  const show = (s) => detailView(s.lanes(now)[0], s.timeline(RUN), { now, isPrivate: true });
  assert.deepEqual(show(live), show(fresh));
  assert.equal(show(live).events.length, events.length);
});

test('a shorter file is read again from the start, and a broken record is reported', () => {
  const ctx = context();
  const events = eventsOf(STORY);
  const file = writeRun(ctx, RUN, events);
  const source = createSource(ctx);
  source.poll(T0);
  writeRun(ctx, RUN, events.slice(0, 5));
  source.poll(T0 + 1);
  assert.equal(source.lanes(T0)[0].lane.lastSeq, 5);
  fs.appendFileSync(file, `${JSON.stringify(events[8])}\n`);
  source.poll(T0 + 2);
  assert.ok(source.lanes(T0)[0].alerts.includes('unreadable'));
});

test('the tail leaves an unfinished last line for the next read', () => {
  const file = path.join(temp(), 'a.jsonl');
  fs.writeFileSync(file, 'one\ntw');
  const tail = newTail(file);
  assert.deepEqual(readNewLines(tail).lines, ['one']);
  fs.appendFileSync(file, 'o\n');
  assert.deepEqual(readNewLines(tail).lines, ['two']);
});

test('the public view holds no goal, path, command, host, agent, step, check or error text', () => {
  const ctx = context();
  const file = writeRun(ctx, RUN, eventsOf(STORY));
  writeToolLog(ctx, RUN, [[6, 'PreToolUse', { tool_name: 'mcp__TOOL-NAME-X', tool_use_id: 't1', tool_input: { command: 'command-text-x' } }]]);
  const { source, item } = laneOf(ctx, RUN, T0 + 30000);
  const view = (isPrivate) => JSON.stringify(detailView(item, source.timeline(RUN), { now: T0 + 30000, isPrivate }));
  const raw = fs.readFileSync(file, 'utf8') + fs.readFileSync(path.join(path.dirname(file), 'plan.json'), 'utf8') + fs.readFileSync(path.join(toolLogDir(ctx), `${RUN}.jsonl`), 'utf8');
  for (const text of [...SECRETS, 'TOOL-NAME-X']) {
    assert.ok(raw.includes(text), `the records hold ${text}`);
    assert.ok(!view(false).includes(text), `public shows ${text}`);
  }
  assert.ok(view(true).includes('command-text-x'));
  assert.ok(view(true).includes('ERROR-TEXT-X'));
});

test('a lost owner, a repeated failure and a slow call raise alerts', () => {
  const ctx = context();
  const gone = spawnSync(process.execPath, ['-e', '']).pid;
  const story = STORY.map((e) => (e[1] === 'run.acquired' ? [1, 'run.acquired', { pid: gone, hostname: os.hostname() }] : e));
  writeRun(ctx, RUN, eventsOf(story), { policy: { limits: { stepTimeoutSeconds: 10 } } });
  const { item } = laneOf(ctx, RUN, T0 + 30000);
  assert.deepEqual([...item.alerts].sort(), ['loop-risk', 'owner-lost', 'slow']);
  assert.equal(laneView(item, { now: T0 + 30000 }).status, 'LOST');
});

test('hook rows become the tools of the call they ran in', () => {
  const ctx = context();
  writeRun(ctx, RUN, eventsOf(STORY));
  writeToolLog(ctx, RUN, [
    [6, 'PreToolUse', { tool_name: 'Read', tool_use_id: 't1', tool_input: { file_path: 'a.js' } }],
    [7, 'PostToolUse', { tool_name: 'Read', tool_use_id: 't1', duration_ms: 12 }],
    [8, 'SubagentStart', { agent_id: 'abc' }],
    [9, 'PreToolUse', { tool_name: 'Bash', tool_use_id: 't2', agent_id: 'abc', tool_input: { command: 'ls' } }],
    [10, 'PostToolUseFailure', { tool_name: 'Bash', tool_use_id: 't2', agent_id: 'abc', duration_ms: 5 }],
    [11, 'PreToolUse', { tool_name: 'Edit', tool_use_id: 't3', tool_input: {} }],
    [22, 'PreToolUse', { tool_name: 'Grep', tool_use_id: 't4', tool_input: {} }],
  ]);
  const { source, item } = laneOf(ctx, RUN, T0 + 30000);
  const detail = detailView(item, source.timeline(RUN), { now: T0 + 30000 });
  assert.equal(detail.toolSource, 'hook');
  assert.deepEqual(detail.calls.map((c) => c.tools.map((t) => [t.kind, t.status, t.durationMs, t.sub])), [[['read', 'ok', 12, null], ['run', 'failed', 5, 'sub-1'], ['edit', 'no-result', null, null]], [['search', 'running', null, null]]]);
});

test('a tool without an end shows no-result once the tools of its response are done', () => {
  const ctx = context();
  writeRun(ctx, RUN, eventsOf(STORY.slice(0, 7)));
  const start = (seconds, id, more = {}) => [seconds, 'PreToolUse', { tool_name: 'Bash', tool_use_id: id, tool_input: { command: 'ls' }, ...more }];
  const batch = (seconds, ids, more = {}) => [seconds, 'PostToolBatch', { tool_calls: ids.map((id) => ({ tool_name: 'Bash', tool_use_id: id, tool_input: { command: 'INPUT-X' }, tool_response: 'OUTPUT-X' })), ...more }];
  const states = (...inputs) => {
    writeToolLog(ctx, RUN, inputs);
    const { source } = laneOf(ctx, RUN, T0 + 9000);
    return Object.fromEntries(source.timeline(RUN).calls.flatMap((c) => c.tools || []).map((t) => [t.id, t.status]));
  };
  assert.deepEqual(states(start(6, 'a'), start(7, 'b')), { a: 'running', b: 'running' });
  assert.deepEqual(states(start(6, 'a'), start(6.1, 'b'), [6.2, 'PostToolUse', { tool_name: 'Bash', tool_use_id: 'b', duration_ms: 1 }], batch(6.3, ['a', 'b']), start(7, 'c')), { a: 'no-result', b: 'ok', c: 'running' });
  assert.ok(!/INPUT-X|OUTPUT-X/.test(fs.readFileSync(path.join(toolLogDir(ctx), `${RUN}.jsonl`), 'utf8')));
  assert.deepEqual(states(start(6, 'parent'), start(7, 'child', { agent_id: 'abc' }), batch(7.5, ['child'], { agent_id: 'abc' })), { parent: 'running', child: 'no-result' });
});

test('planner tools are joined to the run that starts right after them, and only when one fits', () => {
  const ctx = context();
  writeRun(ctx, RUN, eventsOf(STORY), { planning: [{ type: 'call.finished', role: 'planner', attempt: 1, exitCode: 0, elapsedMs: 40000, cost: 0.1 }] });
  const plan = [[-30, 'PreToolUse', { tool_name: 'Read', tool_use_id: 'p1', tool_input: {} }], [-29, 'PostToolUse', { tool_name: 'Read', tool_use_id: 'p1', duration_ms: 1 }], [-1, 'Stop', {}]];
  writeToolLog(ctx, PLAN, plan);
  const { source, item } = laneOf(ctx, RUN, T0 + 30000);
  assert.equal(source.timeline(RUN).calls[0].tools.length, 1);
  assert.equal(laneView(item, { now: T0 }).stations.plan.dwellMs, 40000);
  writeToolLog(ctx, PLAN.replace('2222', '3333'), plan);
  assert.equal(laneOf(ctx, RUN, T0 + 30000).source.timeline(RUN).calls[0].tools.length, 0);
});

test('without a hook the session logs of Claude Code are read', () => {
  const ctx = context();
  writeRun(ctx, RUN, eventsOf(STORY));
  const folder = path.join(ctx.paths.claudeHome, 'projects', `C--wt-${RUN}`);
  fs.mkdirSync(folder, { recursive: true });
  const row = (seconds, type, content) => `${JSON.stringify({ type, timestamp: new Date(T0 + seconds * 1000).toISOString(), message: { content } })}\n`;
  fs.writeFileSync(path.join(folder, 's.jsonl'), row(6, 'assistant', [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }]) + row(7, 'user', [{ type: 'tool_result', tool_use_id: 't1', is_error: true }]) + `${JSON.stringify({ type: 'other', message: { content: [{ type: 'tool_use', id: 't1' }] } })}\n`);
  const { source } = laneOf(ctx, RUN, T0 + 30000);
  const timeline = source.timeline(RUN);
  assert.equal(timeline.source, 'claude-session');
  assert.deepEqual(timeline.calls[0].tools.map((t) => [t.name, t.status, t.durationMs]), [['Bash', 'failed', 1000]]);
});

test('planning shows as working, then as failed when no run follows, and is asked about when it stays', () => {
  const ctx = context();
  const folder = path.join(ctx.paths.stateDir, 'worktrees', PLAN);
  fs.mkdirSync(folder, { recursive: true });
  const source = createSource(ctx);
  const now = Date.now();
  source.poll(now);
  assert.equal(laneView(source.lanes(now)[0], { now }).status, 'PLANNING');
  assert.deepEqual(source.lanes(now + 31 * 60000)[0].alerts, ['check-planning']);
  fs.rmdirSync(folder);
  source.poll(now + 2000);
  source.poll(now + 6000);
  assert.equal(source.lanes(now + 6000)[0].status, 'PLAN FAILED');
});

test('while a plan is being made its first tool record tells which AI makes it', () => {
  for (const ai of ['claude', 'codex']) {
    const ctx = context();
    fs.mkdirSync(path.join(ctx.paths.stateDir, 'worktrees', PLAN), { recursive: true });
    const now = Date.now();
    const maker = () => laneView(laneOf(ctx, PLAN, now).item, { now }).actor.maker;
    assert.equal(maker(), 'ai');
    const row = hookRow(hookInput(ctx, PLAN, 'PreToolUse', { tool_name: 'Bash', tool_use_id: 't1', tool_input: {} }), now, ai);
    fs.mkdirSync(toolLogDir(ctx), { recursive: true });
    fs.writeFileSync(path.join(toolLogDir(ctx), `${PLAN}.jsonl`), `${JSON.stringify(row)}\n`);
    assert.equal(maker(), ai);
  }
});

test('the hook writes one masked row, prints nothing and never fails the tool call', () => {
  const ctx = context();
  const run = (input, folder) => spawnSync(process.execPath, [HOOK, folder], { input, encoding: 'utf8' });
  const input = JSON.stringify(hookInput(ctx, RUN, 'PreToolUse', { cwd: path.join(ctx.paths.stateDir, 'worktrees', RUN, 'src', 'deep'), tool_name: 'Bash', tool_use_id: 't1', tool_input: { command: 'curl -H "Authorization: Bearer abcdefgh12345" --token plainvalue1 https://u:pw12345@x.y' }, tool_response: 'OUTPUT-X' }));
  const good = run(input, toolLogDir(ctx));
  assert.deepEqual([good.status, good.stdout, good.stderr], [0, '', '']);
  const text = fs.readFileSync(path.join(toolLogDir(ctx), `${RUN}.jsonl`), 'utf8');
  assert.equal(text.split('\n').filter(Boolean).length, 1);
  for (const value of ['abcdefgh12345', 'plainvalue1', 'pw12345', 'OUTPUT-X']) {
    assert.ok(input.includes(value) && !text.includes(value), value);
  }
  const blocker = path.join(ctx.home, 'file');
  fs.writeFileSync(blocker, '');
  for (const r of [run(input, path.join(blocker, 'x')), run('not json', toolLogDir(ctx)), run('', toolLogDir(ctx))]) {
    assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', '']);
  }
  assert.equal(hookRow({ hook_event_name: 'PreToolUse', cwd: 'C:/elsewhere' }, T0), null);
});

test('masking covers bare tokens and home and worktree paths', () => {
  const s = maskText(`${path.join(os.homedir(), 'a')} C:\\wt\\r\\b ghp_${'a'.repeat(30)}`, { worktree: 'C:/wt/r' });
  assert.ok(!s.includes(os.homedir()) && !s.includes('ghp_') && !s.includes('wt'), s);
});

test('the hook settings run the script through a shell', () => {
  const ctx = context(path.join(temp(), 'with space'));
  const { hooks } = hookSettings(ctx);
  const { command } = hooks.PreToolUse[0].hooks[0];
  const r = spawnSync(command, { shell: true, input: JSON.stringify(hookInput(ctx, RUN, 'PreToolUse', { tool_name: 'Read', tool_use_id: 't1', tool_input: {} })), encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.existsSync(path.join(toolLogDir(ctx), `${RUN}.jsonl`)));
});

test('lines fit the width and control characters never reach the terminal', () => {
  const line = paintLine([['\u001b]0;title\u0007', null], ['한글과 text \u202e', 'red'], ['x'.repeat(200), null]], 40, false);
  assert.ok(!/[\u0000-\u001f\u202e]/.test(line));
  assert.ok(textWidth(line) <= 40);
});

test('long errors and commands wrap instead of being cut', () => {
  const text = `workflow resume ${RUN} --add-agent-calls <n> 한글로 된 긴 설명`;
  const lines = wrapLine([['  ', null], [text, 'cyan']], 30).map((l) => paintLine(l, 30, false));
  assert.ok(lines.length > 2 && lines.every((l) => textWidth(l) <= 30));
  assert.equal(lines.map((l, i) => (i === 0 ? l.slice(2) : l.slice(4))).join(''), text);
});

test('at 80 columns every state and time is readable, and the stop reason comes before the counts', () => {
  const lane = newLane(RUN);
  eventsOf([...STORY, [900, 'run.blocked', { reason: 'preflight-changed-files' }, { status: 'BLOCKED', stopReason: 'preflight-changed-files' }]]).forEach((e) => applyEvent(lane, e));
  const view = laneView({ kind: 'run', lane, alerts: ['loop-risk'] }, { now: T0 });
  const show = (selected) => laneBlock(view, { width: 79, selected, frame: 0 }).map((l) => paintLine(l, 79, false));
  const open = show(true).join('\n');
  assert.match(open, /blocked +redo/);
  assert.match(open, /14m51s +4s/);
  for (const lines of [show(true), show(false)]) {
    const head = lines.join('').replace(/ {4}/g, '');
    assert.ok(head.includes('preflight-changed-files  ! same failure repeats'), head);
  }
});

test('a tool stays with the call it ran in when the next call follows at once', () => {
  const log = newToolLog('hook');
  const tool = (id, startedAt) => log.tools.set(id, { id, name: 'Read', startedAt, endedAt: startedAt, status: 'ok' });
  tool('late', 9800);
  tool('first', 10100);
  tool('early', 4500);
  const { byCall, outside } = attachTools([{ startedAt: 5000, endedAt: 10000 }, { startedAt: 10050, endedAt: 12000 }], log);
  assert.deepEqual(byCall.map((l) => l.map((t) => t.id)), [['early', 'late'], ['first']]);
  assert.deepEqual(outside, []);
});

test('a call without tool rows says so instead of showing zero', () => {
  const ctx = context();
  writeRun(ctx, RUN, eventsOf(STORY));
  const { source, item } = laneOf(ctx, RUN, T0 + 30000);
  const detail = detailView(item, source.timeline(RUN), { now: T0 + 30000 });
  assert.equal(detail.calls[0].tools, null);
  assert.match(board(ctx, ['1111', '--once']).stdout, /no tool records/);
});

test('of several finished plans the latest is joined, unless they overlap', () => {
  const log = (firstAt, endedAt) => ({ firstAt, lastAt: endedAt, endedAt, root: 'C:/wt' });
  const pick = (...logs) => pickPlanLog(logs, { root: 'C:/wt', createdAt: 100000, linkMs: 60000, linkWithoutEndMs: 600000 });
  const [old, last, crossing] = [log(10000, 50000), log(60000, 80000), log(70000, 90000)];
  assert.equal(pick(old, last), last);
  assert.equal(pick(old, last, crossing), null);
  assert.equal(pick(log(10000, 30000)), null);
});

test('the character follows the model maker, and the command only when no model tells', () => {
  const made = [
    [{ command: 'C:\\bin\\claude.exe', args: ['-p'], model: 'claude-haiku-5-5' }, 'claude'],
    [{ command: 'node', args: ['C:\\npm\\codex.js', 'exec'], model: '' }, 'codex'],
    [{ command: 'agy.exe', model: 'claude-opus-5-6' }, 'claude'],
    [{ command: '/usr/bin/grok' }, 'grok'],
    [{ command: 'agy.exe', model: 'gemini-4-neon-high' }, 'gemini'],
    [{ command: 'node', args: ['C:/claude/my-ai.mjs'] }, 'ai'],
    [undefined, 'ai'],
  ];
  for (const [agent, maker] of made) {
    assert.equal(makerOf(agent), maker, JSON.stringify(agent));
  }
});

test('the character stands at the working station and shows the tool in use', () => {
  const ctx = context();
  writeRun(ctx, RUN, eventsOf(STORY.slice(0, 7)), { policy: { agents: { 'AGENT-NAME-X': { command: 'codex', model: 'gpt-6.2-sol' } } } });
  const actor = () => laneView(laneOf(ctx, RUN, T0 + 9000).item, { now: T0 + 9000 }).actor;
  assert.deepEqual(actor(), { station: 'code', maker: 'codex', action: 'work' });
  const start = [6, 'PreToolUse', { tool_name: 'Edit', tool_use_id: 't1', tool_input: {} }];
  writeToolLog(ctx, RUN, [start]);
  assert.equal(actor().action, 'edit');
  writeToolLog(ctx, RUN, [start, [7, 'PostToolUse', { tool_name: 'Edit', tool_use_id: 't1' }]]);
  assert.equal(actor().action, 'think');
  const command = [7.1, 'PreToolUse', { tool_name: 'Bash', tool_use_id: 't2', tool_input: {} }];
  const read = [[7.2, 'PreToolUse', { tool_name: 'Read', tool_use_id: 't3', tool_input: {} }], [7.3, 'PostToolUse', { tool_name: 'Read', tool_use_id: 't3' }]];
  writeToolLog(ctx, RUN, [command, ...read]);
  assert.equal(actor().action, 'run');
  writeRun(ctx, RUN, eventsOf(STORY.slice(0, 10)));
  assert.deepEqual(actor(), { station: 'check', maker: 'bot', action: 'check' });
  writeRun(ctx, RUN, eventsOf([...STORY, [30, 'run.blocked', { reason: 'timeout' }, { status: 'BLOCKED', stopReason: 'timeout' }]]));
  assert.deepEqual([actor().station, actor().action], ['code', 'stop']);
});

test('the character fits every width and station, moves, and is left out without colors or room', () => {
  const lane = laneView({ kind: 'plan', id: PLAN, status: 'PLANNING', startedAt: T0, endedAt: null, alerts: [] }, { now: T0 });
  for (const width of [70, 79, 119]) {
    for (const station of ['plan', 'prepare', 'code', 'check', 'review', 'audit']) {
      for (const action of ['read', 'edit', 'search', 'run', 'delegate', 'done', 'stop', 'ready']) {
        const lines = laneBlock({ ...lane, actor: { station, maker: 'gemini', action } }, { width, selected: true, frame: 1, buddy: true });
        assert.ok(lines.every((l) => textWidth(l.map(([t]) => t).join('')) <= width), `${width} ${station} ${action}`);
      }
    }
  }
  const prop = (action, frame) => JSON.stringify(buddyLines({ station: 'plan', maker: 'claude', action }, { width: 79, left: 4, frame }).map((l) => l.slice(17)));
  for (const action of ['read', 'edit', 'search', 'run', 'think']) {
    for (let frame = 0; frame < 24; frame += 1) {
      assert.notEqual(prop(action, frame), prop(action, frame + 1), `${action} ${frame}`);
    }
  }
  const yellow = (frame) => buddyLines({ station: 'plan', maker: 'claude', action: 'edit' }, { width: 79, left: 4, frame }).map((l) => l.map(([, s]) => (s?.fg === '#ffd95a' || s?.bg === '#ffd95a' ? 'y' : '.')).join('').lastIndexOf('y')).reduce((a, b) => Math.max(a, b));
  const cursor = Array.from({ length: 9 }, (_, frame) => yellow(frame));
  assert.ok(cursor[1] < cursor[2] && cursor[2] < cursor[3] && cursor[3] < cursor[4]);
  assert.deepEqual(cursor.slice(5), [cursor[3], cursor[2], cursor[1], cursor[0]]);
  const ctx = context();
  writeRun(ctx, RUN, eventsOf(STORY));
  const source = createSource(ctx);
  source.poll(T0 + 30000);
  const text = (height, buddy) => listFrame(source, newUi(), { width: 79, height, now: T0 + 30000, isPrivate: false, buddy }).lines.flat().map(([t]) => t).join('');
  assert.match(text(24, true), /[\u2580\u2588]/);
  assert.doesNotMatch(text(23, true) + text(24, false), /[\u2580\u2588]/);
  assert.match(paintLine([['x', { fg: '#ffffff', bg: '#000000' }]], 5, 24), /38;2;255;255;255;48;2;0;0;0m/);
  assert.match(paintLine([['x', { fg: '#ffffff' }]], 5, 8), /38;5;231m/);
});

test('keys move between tabs, runs and details', () => {
  const ui = newUi();
  const shown = { ids: ['a', 'b'], page: 5, timelineLength: 20 };
  pressKey(ui, '\u001b[B', shown);
  assert.equal(ui.selected, 'b');
  pressKey(ui, '\r', shown);
  assert.equal(ui.open, 'b');
  pressKey(ui, '\u001b[A', shown);
  assert.equal(ui.scroll, 14);
  pressKey(ui, '\u001b[B', shown);
  assert.equal(ui.scroll, null);
  pressKey(ui, '\u001b', shown);
  assert.equal(ui.open, null);
  pressKey(ui, '\u001b[C', shown);
  assert.equal(ui.tab, 'active');
  assert.equal(pressKey(ui, 'q', shown), false);
});

test('the list keeps the selected run on a small screen', () => {
  const ctx = context();
  const ids = Array.from({ length: 9 }, (_, i) => RUN.replace(/^1/, String(i + 1)));
  ids.forEach((id) => writeRun(ctx, id, eventsOf(STORY)));
  const source = createSource(ctx);
  source.poll(T0 + 30000);
  for (const id of ids) {
    const { lines } = listFrame(source, { ...newUi(), selected: id }, { width: 80, height: 24, now: T0 + 30000, isPrivate: false });
    assert.equal(lines.length, 24);
    assert.ok(lines.some((l) => l[0] && l[0][0] === '> ' && l[1][0] === id.slice(0, 8)), id);
  }
});

const HOUR = 3600000;
const BLOCKED = [...STORY, [30, 'run.released', {}, { status: 'BLOCKED', stopReason: 'role-blocked' }]];
const OLD = '33333333-3333-4333-8333-333333333333';

function writeRelay(ctx, id, sentAt, end = null) {
  const dir = path.join(ctx.paths.stateDir, 'relay', 'jobs');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ id, host: 'HOST-NAME-X', write: false, title: 'GOAL-TEXT-X', sentAt: new Date(sentAt).toISOString() }));
  const rows = [{ phase: 'accepted', at: sentAt }, ...(end === null ? [] : [{ phase: 'end', at: end, state: 'done', seconds: 5, outputTokens: 1 }])];
  const file = path.join(dir, `${id}.progress.jsonl`);
  fs.writeFileSync(file, rows.map((r) => `${JSON.stringify(r)}\n`).join(''));
  return file;
}

function listAt(source, now, more = {}) {
  source.poll(now);
  const frame = listFrame(source, newUi(), { width: 100, height: 40, now, isPrivate: false, ...more });
  return { ids: frame.ids, text: frame.lines.map((l) => l.map(([s]) => s).join('')).join('\n') };
}

test('a stopped run and an ended relay job leave the list 24 hours after their last update, and are counted', () => {
  const ctx = context();
  const relay = '20260102-030000-abcdef';
  writeRun(ctx, OLD, eventsOf(BLOCKED));
  writeRelay(ctx, relay, T0, T0 + 30000);
  const source = createSource(ctx);
  const before = listAt(source, T0 + 30000 + 24 * HOUR);
  assert.deepEqual([...before.ids].sort(), [relay, OLD].sort());
  assert.doesNotMatch(before.text, /hidden \d/);
  const after = listAt(source, T0 + 30001 + 24 * HOUR);
  assert.deepEqual(after.ids, []);
  assert.match(after.text, /hidden 2 {2}no update for 24h, add --all to show/);
  assert.match(after.text, /stopped 0/);
  const all = listAt(source, T0 + 30001 + 24 * HOUR, { showAll: true });
  assert.deepEqual([...all.ids].sort(), [relay, OLD].sort());
  assert.doesNotMatch(all.text, /hidden \d/);
});

test('each run and relay job shows when it was started or sent, in the time of this PC', () => {
  const ctx = context();
  const two = (n) => String(n).padStart(2, '0');
  const local = (ms) => {
    const d = new Date(ms);
    return `${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
  };
  const sentAt = T0 - 5 * HOUR;
  const relay = '20260101-220000-abcdef';
  writeRun(ctx, OLD, eventsOf(BLOCKED));
  writeRelay(ctx, relay, sentAt, T0 + 30000);
  const source = createSource(ctx);
  for (const isPrivate of [false, true]) {
    const lines = listAt(source, T0 + 60000, { isPrivate }).text.split('\n');
    for (const [id, at] of [[OLD.slice(0, 8), T0], [relay, sentAt]]) {
      const line = lines.find((l) => l.includes(id));
      assert.ok(line.includes(` ${local(at)} `), line);
    }
  }
  assert.ok(board(ctx, [relay, '--once']).stdout.includes(` ${local(sentAt)} `));
  assert.equal(dayClock(null).length, local(T0).length);
});

test('at 80 columns a relay line keeps its time and duration on one line', () => {
  const job = { host: 'HOST-NAME-X', agent: 'claude', write: false };
  const lane = laneView({ kind: 'relay', id: '20260102-030000-abcdef', status: 'SUCCEEDED', reason: null, startedAt: T0, seenAt: T0, end: { at: T0, seconds: 754 }, alerts: [], lastTool: null, openTool: null, lastMessage: null, job }, { now: T0 });
  const lines = laneBlock(lane, { width: 79, selected: false, frame: 0 }).map((l) => paintLine(l, 79, false));
  assert.equal(lines.length, 1, lines.join('\n'));
  assert.ok(lines[0].includes(`relay to claude  ${dayClock(lane.createdAt)}  12m34s`), lines[0]);
});

test('a run that still works stays in the list however old its last update is', () => {
  const ctx = context();
  writeRun(ctx, RUN, eventsOf(STORY));
  writeRun(ctx, OLD, eventsOf(BLOCKED));
  const { ids, text } = listAt(createSource(ctx), T0 + 48 * HOUR);
  assert.deepEqual(ids, [RUN]);
  assert.match(text, /hidden 1 /);
});

test('old records past the limit are counted as hidden, newer ones are not', () => {
  const ctx = context();
  const now = T0 + 48 * HOUR;
  const touch = (file, at) => fs.utimesSync(file, new Date(at), new Date(at));
  const ids = Array.from({ length: 4 }, (_, i) => OLD.replace(/^3/, String(i + 3)));
  ids.forEach((id, i) => touch(writeRun(ctx, id, eventsOf(BLOCKED)), i === 1 ? now - HOUR : T0 + i));
  touch(writeRun(ctx, RUN, eventsOf(STORY)), now);
  ['20260102-030000-aaaaaa', '20260102-030001-bbbbbb'].forEach((id) => touch(writeRelay(ctx, id, T0, T0), T0));
  const { ids: shown, text } = listAt(createSource(ctx, { limit: 1 }), now);
  assert.deepEqual(shown, [RUN]);
  assert.match(text, /hidden 5 /);
});

test('leaving the screen restores the terminal', async () => {
  const ctx = context();
  writeRun(ctx, RUN, eventsOf(STORY));
  const source = createSource(ctx);
  source.poll();
  const modes = [];
  const input = Object.assign(new EventEmitter(), { setRawMode: (v) => modes.push(v), setEncoding() {}, resume() {}, pause() {} });
  const written = [];
  const output = Object.assign(new EventEmitter(), { columns: 80, rows: 24, write: (s) => written.push(s) });
  const ended = runScreen(source, { isPrivate: false, open: null, color: true, input, output });
  input.emit('data', '\u001b[B\u001b[B');
  input.emit('data', 'q');
  assert.equal(await ended, 0);
  assert.deepEqual(modes, [true, false]);
  assert.ok(written[written.length - 1].includes('\u001b[?1049l'));
  assert.equal(input.listenerCount('data'), 0);
});

function board(ctx, args) {
  const env = { ...process.env, NO_COLOR: '1' };
  delete env.AGENT_LAYERS_HOME;
  return spawnSync(process.execPath, [BIN, 'board', ...args, '--home', ctx.home], { encoding: 'utf8', env });
}

test('the command prints one view, finds a run by its first characters and rejects bad input', () => {
  const ctx = context();
  assert.match(board(ctx, ['--once']).stdout, /no workflow runs or relay jobs here/);
  writeRun(ctx, RUN, eventsOf(STORY));
  assert.match(board(ctx, ['--once']).stdout, /11111111 {2}RUNNING/);
  assert.equal(JSON.parse(board(ctx, ['1111', '--json']).stdout).id, RUN);
  for (const args of [['9999', '--once'], ['--limit', '0'], ['--nope'], ['a', 'b'], ['9999', '--open'], ['--open', '--once'], ['--open', '--json']]) {
    assert.equal(board(ctx, args).status, 2, args.join(' '));
  }
});

test('the command hides old records unless --all, an ID or --json asks for them', () => {
  const ctx = context();
  const ids = Array.from({ length: 21 }, (_, i) => OLD.replace(/^33/, String(i + 10)));
  ids.forEach((id) => writeRun(ctx, id, eventsOf(BLOCKED)));
  const file = path.join(ctx.paths.stateDir, 'workflows', ids[0], 'events.jsonl');
  const stored = fs.readFileSync(file, 'utf8');
  for (const id of ids) {
    fs.utimesSync(path.join(ctx.paths.stateDir, 'workflows', id, 'events.jsonl'), new Date(T0), new Date(T0));
  }
  const plain = board(ctx, ['--once']).stdout;
  assert.match(plain, /hidden 21 /);
  assert.doesNotMatch(plain, /BLOCKED/);
  const count = (args) => board(ctx, args).stdout.match(/BLOCKED/g)?.length;
  assert.equal(count(['--once', '--all']), 21);
  assert.equal(count(['--once', '--all', '--limit', '3']), 3);
  assert.equal(count([ids[0], '--once']), 1);
  assert.equal(JSON.parse(board(ctx, ['--json']).stdout).lanes.length, 20);
  assert.equal(fs.readFileSync(file, 'utf8'), stored);
});

const CLAUDE = (args, version = '2.1.357 (Claude Code)', command = 'claude') => ({ command, argLists: [args], version: async () => version });

test('a Claude Code call gets the hook as a plugin in front and its own settings stay as they are', async () => {
  const ctx = context(path.join(temp(), 'with space'));
  const { notes, callArgs } = await boardLink(ctx, {}).connect([CLAUDE(['-p', '--settings', 'mine.json']), { command: 'other-ai', argLists: [['exec']], version: () => assert.fail('only Claude Code is asked for its version') }]);
  assert.deepEqual(notes, []);
  const dir = pluginDir(ctx);
  assert.deepEqual(callArgs('claude', ['-p', '--settings', 'mine.json']), ['--plugin-dir', dir.replace(/\\/g, '/'), '-p', '--settings', 'mine.json']);
  assert.deepEqual(callArgs('other-ai', ['exec']), ['exec']);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, '.claude-plugin', 'plugin.json'), 'utf8')).name, 'agent-layers-board');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'hooks', 'hooks.json'), 'utf8')), hookSettings(ctx));
});

test('the hook is left out, with a reason, where it cannot work', async () => {
  const connect = (profile, flags = {}, ctx = context()) => boardLink(ctx, flags).connect([profile]);
  for (const option of ['--bare', '--safe-mode']) {
    const { notes, callArgs } = await connect({ ...CLAUDE([]), argLists: [['-p'], ['-p', option]] });
    assert.match(notes.join(), new RegExp(option));
    assert.deepEqual(callArgs('claude', ['-p', option]), ['-p', option]);
    assert.equal(callArgs('claude', ['-p']).length, 3);
  }
  for (const version of ['2.1.118 (Claude Code)', 'unknown', undefined]) {
    const { notes, callArgs } = await connect({ ...CLAUDE(['-p']), version: async () => version });
    assert.equal(notes.length, 1);
    assert.deepEqual(callArgs('claude', ['-p']), ['-p']);
  }
  const ctx = context();
  assert.deepEqual((await connect(CLAUDE(['-p']), { 'no-board': true }, ctx)).callArgs('claude', ['-p']), ['-p']);
  assert.ok(!fs.existsSync(pluginDir(ctx)));
  const script = 'C:/npm/@anthropic-ai/claude-code/cli.js';
  const wrapped = await connect(CLAUDE([script], undefined, process.execPath));
  assert.match(wrapped.notes.join(), /through another program/);
  assert.deepEqual(wrapped.callArgs(process.execPath, [script]), [script]);
  assert.deepEqual((await connect(CLAUDE(['exec'], undefined, 'other-ai'))).notes, []);
  const link = boardLink(context(), {});
  assert.deepEqual(link.describe([CLAUDE(['-p', '--bare'])]), []);
  assert.equal(link.describe([{ ...CLAUDE([]), argLists: [['-p', '--bare'], ['-p']] }]).length, 1);
  const blocked = context();
  fs.writeFileSync(blocked.paths.stateDir, 'a file where the folder should be');
  const { notes, callArgs } = await connect(CLAUDE(['-p']), {}, blocked);
  assert.match(notes.join(), /could not be written/);
  assert.deepEqual(callArgs('claude', ['-p']), ['-p']);
});

const FAKE_CODEX = `
const args = process.argv.slice(2);
const mode = process.env.FAKE_CODEX || '';
require('node:fs').appendFileSync(__dirname + '/calls.txt', args[args.length - 1] + ' ' + (process.env.CODEX_HOME || '') + '\\n');
if (mode === 'exit') { process.exit(3); }
const hooks = args.filter((a) => /^hooks\\.\\w+=\\[/.test(a)).map((a, i) => ({ key: 'C:\\\\\\\\<session-flags>:' + i, source: 'sessionFlags', enabled: mode !== 'off', command: JSON.parse(/command=(".*"),timeout/.exec(a)[1]), currentHash: 'sha256:' + String(i).repeat(64) }));
hooks.push({ key: 'user', source: 'user', enabled: true, command: 'mine', currentHash: 'sha256:' + 'f'.repeat(64) });
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method } = JSON.parse(line);
  if (method === 'initialize') { console.log(JSON.stringify({ id, result: {} })); }
  if (method === 'hooks/list') { console.log(JSON.stringify(mode === 'old' ? { id, error: { message: 'unknown variant hooks/list' } } : { id, result: { data: [{ hooks }] } })); }
});
`;

function fakeCodex() {
  const script = path.join(temp(), 'codex.js');
  fs.writeFileSync(script, FAKE_CODEX);
  const profile = (args, more = {}) => ({ command: process.execPath, argLists: [[script, ...args]], env: { ...process.env, CODEX_HOME: 'home-of-the-role', ...more }, version: () => assert.fail('Codex is not asked for its version') });
  return { script, profile, calls: () => fs.readFileSync(path.join(path.dirname(script), 'calls.txt'), 'utf8').trim().split('\n') };
}

test('a Codex call gets the hooks after the script and trusts only them', async () => {
  const ctx = context(path.join(temp(), 'with space'));
  const { script, profile, calls } = fakeCodex();
  const link = boardLink(ctx, {});
  assert.match(link.describe([profile(['exec'])]).join(), /trusting only those hooks, for that call only/);
  const { notes, callArgs } = await link.connect([profile(['exec', '-c', 'approval_policy=never', '-']), profile(['exec', '--sandbox', 'read-only', '-'])]);
  assert.deepEqual(notes, []);
  assert.deepEqual(calls(), ['app-server home-of-the-role']);
  const args = callArgs(process.execPath, [script, 'exec', '-']);
  assert.equal(args[0], script);
  assert.deepEqual(args.slice(-2), ['exec', '-']);
  const settings = args.slice(1, -2).filter((a) => a !== '-c');
  assert.deepEqual(settings.map((a) => a.split('=')[0]), ['hooks.PreToolUse', 'hooks.PostToolUse', 'hooks.SubagentStart', 'hooks.SubagentStop', 'hooks.Stop', 'hooks.state']);
  assert.equal(settings[5].match(/trusted_hash="sha256:\d{64}"/g).length, 5);
  assert.ok(!settings[5].includes('"user"') && !args.includes('--dangerously-bypass-hook-trust'));
  assert.ok(!fs.existsSync(pluginDir(ctx)));
});

test('a Codex call stays as it is, with a reason, where the hooks cannot be added', async () => {
  for (const mode of ['exit', 'old', 'off']) {
    const { script, profile } = fakeCodex();
    const { notes, callArgs } = await boardLink(context(), {}).connect([profile(['exec'], { FAKE_CODEX: mode })]);
    assert.match(notes.join(), /its hooks could not be prepared/, mode);
    assert.deepEqual(callArgs(process.execPath, [script, 'exec']), [script, 'exec']);
  }
  const { script, profile, calls } = fakeCodex();
  const own = [script, 'exec', '-c', 'hooks.Stop=[]'];
  const { notes, callArgs } = await boardLink(context(), {}).connect([{ ...profile([]), argLists: [own, [script, 'exec']] }]);
  assert.match(notes.join(), /set hooks themselves/);
  assert.deepEqual(callArgs(process.execPath, own), own);
  assert.ok(callArgs(process.execPath, [script, 'exec']).length > 2);
  assert.equal(calls().length, 1);
  const off = await boardLink(context(), { 'no-board': true }).connect([profile(['exec'])]);
  assert.deepEqual([off.notes, off.callArgs(process.execPath, [script, 'exec']), calls().length], [[], [script, 'exec'], 1]);
  const missing = await boardLink(context(), {}).connect([{ command: path.join(temp(), 'codex'), argLists: [['exec']], env: {} }]);
  assert.match(missing.notes.join(), /ENOENT/);
  const wrapped = await boardLink(context(), {}).connect([{ command: process.execPath, argLists: [['--no-warnings', script], ['tools/codex', 'exec']], env: {} }]);
  assert.match(wrapped.notes.join(), /starts Codex in a way/);
});

test('hooks of the policy are found in every way Codex takes them', () => {
  for (const args of [['-c', 'hooks.Stop=[]'], ['--config', 'hooks={}'], ['--config=hooks.state={}'], ['-chooks.Stop=[]'], ['-c', 'features.hooks=false'], ['-c', 'features={hooks=false}'], ['--disable', 'hooks']]) {
    assert.notEqual(hookSetting(['exec', ...args]), null, args.join(' '));
  }
  assert.equal(hookSetting(['exec', '-c', 'approval_policy=never', '-c', 'features.other=true', '--model', 'hooks', '-']), null);
  assert.deepEqual(codexLauncher('C:/x/codex.exe', ['exec']).prefix, []);
  assert.equal(codexLauncher('claude', ['-p']), null);
});

test('Grok, Antigravity and Gemini calls say why nothing is recorded', async () => {
  for (const command of ['grok', 'C:/x/agy.exe', 'gemini']) {
    const { notes, callArgs } = await boardLink(context(), {}).connect([{ command, argLists: [['-p']], env: {} }]);
    assert.match(notes.join(), /knows no way to add a hook/);
    assert.deepEqual(callArgs(command, ['-p']), ['-p']);
  }
});

test('the Codex hook records an unknown result, and only the file names of a patch', () => {
  const ctx = context();
  writeRun(ctx, RUN, eventsOf(STORY.slice(0, 7)));
  const patch = '*** Begin Patch\n*** Add File: b.txt\n+BODY-X\n*** Update File: c/d.txt\n@@\n-OLD-X\n+NEW-X\n*** End Patch\n';
  const command = codexHookCommand(ctx);
  const shell = process.platform === 'win32' ? ['powershell.exe', ['-NoProfile', '-Command', command]] : ['sh', ['-c', command]];
  const hook = (event, more) => {
    const r = spawnSync(...shell, { input: JSON.stringify(hookInput(ctx, RUN, event, more)), encoding: 'utf8' });
    assert.deepEqual([r.status, r.stdout], [0, ''], r.stderr);
  };
  hook('PreToolUse', { tool_name: 'apply_patch', tool_use_id: 't1', tool_input: { command: patch } });
  hook('PostToolUse', { tool_name: 'apply_patch', tool_use_id: 't1', tool_input: { command: patch }, tool_response: 'OUT-X' });
  const text = fs.readFileSync(path.join(toolLogDir(ctx), `${RUN}.jsonl`), 'utf8');
  assert.ok(!/BODY-X|OLD-X|NEW-X|OUT-X/.test(text), text);
  const rows = text.trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(rows.map((r) => [r.ai, r.phase, r.summary]), [['codex', 'start', 'b.txt, c/d.txt'], ['codex', 'ended', undefined]]);
  const broken = hookRow(hookInput(ctx, RUN, 'PreToolUse', { tool_name: 'Bash', tool_use_id: 't2', tool_input: { command: 'apply_patch "*** Begin Patch BODY-X"' } }), T0, 'codex');
  assert.equal(broken.summary, null);
  const unknown = hookRow(hookInput(ctx, RUN, 'PreToolUse', { tool_name: 'apply_patch', tool_use_id: 't3', tool_input: { command: 'a new format BODY-X' } }), T0, 'codex');
  assert.equal(unknown.summary, null);
});

test('a Codex tool shows ended, and one without an end shows no-result', () => {
  const ctx = context();
  writeRun(ctx, RUN, eventsOf(STORY));
  fs.mkdirSync(toolLogDir(ctx), { recursive: true });
  const row = (seconds, event, more) => `${JSON.stringify(hookRow(hookInput(ctx, RUN, event, more), T0 + seconds * 1000, 'codex'))}\n`;
  const tool = (id) => ({ tool_name: 'Bash', tool_use_id: id, tool_input: { command: 'exit 3' } });
  fs.writeFileSync(path.join(toolLogDir(ctx), `${RUN}.jsonl`), row(6, 'PreToolUse', tool('t1')) + row(8, 'PostToolUse', tool('t1')) + row(9, 'PreToolUse', tool('t2')) + row(10, 'Stop', {}));
  const { source } = laneOf(ctx, RUN, T0 + 30000);
  assert.deepEqual(source.timeline(RUN).calls[0].tools.map((t) => [t.id, t.status, t.durationMs]), [['t1', 'ended', 2000], ['t2', 'no-result', null]]);
});

test('a refused Codex tool does not stay in the hands of the character', () => {
  const ctx = context();
  writeRun(ctx, RUN, eventsOf(STORY.slice(0, 7)));
  fs.mkdirSync(toolLogDir(ctx), { recursive: true });
  const row = (seconds, event, name, id) => `${JSON.stringify(hookRow(hookInput(ctx, RUN, event, { tool_name: name, tool_use_id: id, tool_input: {} }), T0 + seconds * 1000, 'codex'))}\n`;
  const action = (...rows) => {
    fs.writeFileSync(path.join(toolLogDir(ctx), `${RUN}.jsonl`), rows.join(''));
    return laneView(laneOf(ctx, RUN, T0 + 9000).item, { now: T0 + 9000 }).actor.action;
  };
  const refused = row(6, 'PreToolUse', 'apply_patch', 't1');
  assert.equal(action(refused), 'edit');
  assert.equal(action(refused, row(7, 'PreToolUse', 'Bash', 't2')), 'run');
  assert.equal(action(refused, row(7, 'PreToolUse', 'Bash', 't2'), row(8, 'PostToolUse', 'Bash', 't2')), 'think');
});

test('the needed version compares by number', () => {
  for (const ok of ['2.1.119 (Claude Code)', '2.2.0 (Claude Code)', '3.0.0 (Claude Code)']) {
    assert.equal(versionProblem(ok), null, ok);
  }
  for (const old of ['2.1.99 (Claude Code)', '2.0.200 (Claude Code)', '1.9.999 (Claude Code)', 'v24.1.0']) {
    assert.ok(versionProblem(old), old);
  }
});

test('a tool recorded by two hooks is shown once', () => {
  const ctx = context();
  writeRun(ctx, RUN, eventsOf(STORY));
  const rows = [[3, 'PreToolUse', { tool_name: 'Read', tool_use_id: 't1', tool_input: {} }], [4, 'PostToolUse', { tool_name: 'Read', tool_use_id: 't1', duration_ms: 5 }]].flatMap((r) => [r, r]);
  writeToolLog(ctx, RUN, rows);
  const source = createSource(ctx);
  source.poll(T0 + 30000);
  const { calls, outside } = source.timeline(RUN);
  const tools = [...calls.flatMap((c) => c.tools), ...outside];
  assert.deepEqual(tools.map((t) => [t.id, t.status]), [['t1', 'ok']]);
});

test('the new window gets quoted values, a color terminal and only a local Windows desktop', () => {
  assert.equal(canOpenWindow('linux', {}), false);
  assert.equal(canOpenWindow('win32', { SSH_CONNECTION: 'x' }), false);
  assert.equal(canOpenWindow('win32', {}), true);
  assert.match(startLine('C:\\Program Files\\node.exe', [RUN, '--home', 'D:\\']), /^start "agent-layers board" "C:\/Program Files\/node\.exe" ".*agent-layers\.js" "board" ".*" "--home" "D:\/"$/);
  if (process.platform === 'win32') {
    assert.equal(boardCommandLine([RUN, '--home', 'C:\\a b\\c']), `agent-layers board ${RUN} --home "C:/a b/c"`);
  }
  assert.throws(() => startLine('node', ['a"&calc']), /cmd\.exe would change/);
  assert.deepEqual(windowEnv({ Path: 'p', NO_COLOR: '1', TERM: 'dumb' }), { Path: 'p' });
});

function git(cwd, ...args) {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
}

async function fakeWorkflow(watch) {
  const ctx = context();
  const repo = path.join(ctx.home, 'repo');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'a.txt'), 'a\n');
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'init');
  const scenario = path.join(ctx.home, 'scenario.json');
  const step = { id: 'impl', role: 'coder', dependsOn: [], instruction: 'Add the file', writePaths: ['src'], checkIds: ['unit'], acceptance: ['The file exists'] };
  fs.writeFileSync(scenario, JSON.stringify({ plan: { schemaVersion: 1, goal: 'Add a file', steps: [step] } }));
  const policy = path.join(ctx.home, 'policy.json');
  fs.writeFileSync(policy, JSON.stringify({ schemaVersion: 1, provider: { command: process.execPath, args: [FAKE_AI, '--scenario', scenario] }, allowedWritePaths: ['src'], checks: [{ id: 'unit', command: process.execPath, args: ['-e', 'setTimeout(()=>{},300)'], timeout: 60 }], requiredChecks: ['unit'] }));
  const goal = path.join(ctx.home, 'goal.md');
  fs.writeFileSync(goal, 'Add a file.\n');
  const source = createSource(ctx);
  const seen = new Set();
  const cli = (args) => new Promise((resolve) => {
    const env = { ...process.env };
    delete env.AGENT_LAYERS_HOME;
    const child = spawn(process.execPath, [BIN, 'workflow', ...args, '--path', repo, '--home', ctx.home, '--yes', '--json'], { env, stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', (d) => {
      out += d;
    });
    const timer = watch ? setInterval(() => {
      source.poll(Date.now() + seen.size);
      source.lanes().forEach((i) => seen.add(i.kind === 'plan' ? i.status : i.lane.status));
    }, 50) : null;
    child.on('close', (code) => {
      clearInterval(timer);
      resolve({ code, out });
    });
  });
  const planned = await cli(['plan', '--goal-file', goal, '--config', policy]);
  assert.equal(planned.code, 0);
  const { runId } = JSON.parse(planned.out);
  const ran = await cli(['run', runId]);
  const events = fs.readFileSync(path.join(ctx.paths.stateDir, 'workflows', runId, 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).type);
  return { ctx, runId, code: ran.code, events, seen };
}

test('watching a workflow changes neither its result nor its events', async () => {
  const [watched, alone] = await Promise.all([fakeWorkflow(true), fakeWorkflow(false)]);
  assert.equal(watched.code, 0);
  assert.equal(watched.code, alone.code);
  assert.deepEqual(watched.events, alone.events);
  assert.ok(watched.seen.has('RUNNING'), [...watched.seen].join(', '));
  assert.ok(!watched.seen.has('PLAN FAILED'));
  const { source, item } = laneOf(watched.ctx, watched.runId, Date.now());
  assert.equal(laneView(item, { now: Date.now() }).status, 'SUCCEEDED');
  assert.ok(source.timeline(watched.runId).calls.length >= 3);
});
