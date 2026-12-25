import { ROLE_STATION, STATIONS, STOP_CODES } from './rules.js';

const CHECK_EVENT = /^(checks\.|step\.verifying$|step\.check-failed$|gate\.|review-fix\.(verifying|check-failed)$|steps\.rechecked$|seal\.)/;
const LANE_ONLY = /^(run\.|workspace\.|source\.|agent\.versions$|budget\.|cancel\.)/;
const ENTERS = /^(call\.started|process\.starting|step\.verifying|review-fix\.verifying|checks\.finished)$/;
const ROLE_RESULTS = ['completed', 'needs_changes', 'blocked'];

export function stationOf(event) {
  const { type, data } = event;
  if (data.checkId) {
    return data.stepId ? 'check' : 'prepare';
  }
  if (data.setupId || type === 'setup.finished' || type === 'checks.baseline') {
    return 'prepare';
  }
  if (data.role && ROLE_STATION[data.role]) {
    return ROLE_STATION[data.role];
  }
  if (CHECK_EVENT.test(type)) {
    return 'check';
  }
  if (/^(step\.|review-fix\.|handoff\.|agent\.files$)/.test(type)) {
    return ROLE_STATION[{ review: 'reviewer', audit: 'auditor' }[data.stepId] || 'coder'];
  }
  return null;
}

export function isLaneEvent(type) {
  return LANE_ONLY.test(type);
}

export function stopCode(reason) {
  if (reason === undefined || reason === null) {
    return null;
  }
  return STOP_CODES.has(reason) ? reason : 'other';
}

function newStation() {
  return { state: 'waiting', dwellMs: 0, entries: 0, rework: 0 };
}

export function newLane(id) {
  return {
    id,
    status: 'PLANNED',
    reason: null,
    lastSeq: 0,
    createdAt: null,
    updatedAt: null,
    steps: { done: 0, total: 0 },
    stations: Object.fromEntries(STATIONS.map((s) => [s, newStation()])),
    current: null,
    enteredAt: null,
    calls: [],
    checks: [],
    events: [],
    failureStreak: 0,
    owner: null,
    lastError: null,
    aliases: new Map(),
    seenWork: new Set(),
  };
}

export function aliasOf(aliases, role, agentId) {
  const key = `${role}|${agentId || ''}`;
  if (!aliases.has(key)) {
    const n = [...aliases.keys()].filter((k) => k.startsWith(`${role}|`)).length + 1;
    aliases.set(key, `${role}-${n}`);
  }
  return aliases.get(key);
}

function leave(lane, at, state) {
  if (lane.current === null) {
    return;
  }
  const station = lane.stations[lane.current];
  station.dwellMs += Math.max(0, at - lane.enteredAt);
  if (state) {
    station.state = state;
  } else if (station.state === 'running') {
    station.state = 'done';
  }
  lane.current = null;
  lane.enteredAt = null;
}

function enter(lane, name, at) {
  if (lane.current === name) {
    lane.stations[name].state = 'running';
    return;
  }
  leave(lane, at);
  lane.current = name;
  lane.enteredAt = at;
  lane.stations[name].state = 'running';
}

function countEntry(lane, event, station) {
  const { type, data } = event;
  const isWork = (type === 'call.started' && !data.retry && !data.resultRepair) || type === 'checks.finished';
  if (!isWork || !data.stepId || !station) {
    return;
  }
  const key = `${station}|${data.stepId}`;
  lane.stations[station].entries += 1;
  if (lane.seenWork.has(key) || data.stepId === 'review-fix') {
    lane.stations[station].rework += 1;
  }
  lane.seenWork.add(key);
}

export function usageOf(data) {
  const number = (v) => (Number.isFinite(v) ? v : null);
  return { inputTokens: number(data.inputTokens), outputTokens: number(data.outputTokens), costUsd: number(data.cost) };
}

function callKind(data) {
  if (data.resultRepair) {
    return 'format-retry';
  }
  return data.retry ? 'retry' : null;
}

function openCall(lane) {
  const call = lane.calls[lane.calls.length - 1];
  return call && call.endedAt === null ? call : null;
}

function applyCall(lane, event, station, at) {
  const { type, data } = event;
  if (type === 'call.started') {
    lane.calls.push({ seq: event.seq, station, role: data.role, agent: aliasOf(lane.aliases, data.role, data.agentId), agentName: data.agentId || null, stepId: data.stepId, attempt: data.attempt, kind: callKind(data), startedAt: at, endedAt: null, durationMs: null, status: 'running', result: null, usage: null });
    return;
  }
  const call = openCall(lane);
  if (type === 'agent.output' && call) {
    call.usage = usageOf(data);
  }
  if ((type === 'call.finished' || type === 'call.failed') && call) {
    call.endedAt = at;
    call.durationMs = at - call.startedAt;
    call.status = type === 'call.finished' ? 'done' : 'failed';
  }
  if (type === 'role.result' && lane.calls.length > 0) {
    lane.calls[lane.calls.length - 1].result = ROLE_RESULTS.includes(data.status) ? data.status : null;
  }
}

function applyChecks(lane, event, at) {
  const { type, data } = event;
  if (type === 'checks.finished') {
    const failed = data.results.filter((r) => r.exitCode !== 0).length;
    lane.checks.push({ seq: event.seq, at, stepId: data.stepId, total: data.results.length, failed, names: data.results.filter((r) => r.exitCode !== 0).map((r) => r.id) });
    if (failed > 0) {
      lane.stations.check.state = 'redo';
    }
  }
}

function closeOpenCall(lane, at) {
  const call = openCall(lane);
  if (call) {
    call.endedAt = at;
    call.durationMs = at - call.startedAt;
    call.status = 'no-result';
  }
}

function applyStatus(lane, event, at) {
  const { state } = event;
  lane.status = state.status;
  lane.reason = stopCode(state.stopReason);
  const steps = Object.values(state.steps || {});
  lane.steps = { done: steps.filter((s) => s.status === 'SUCCEEDED').length, total: steps.length };
  lane.lastError = steps.map((s) => s.lastError).filter(Boolean).pop() || null;
  lane.failureStreak = state.budget?.failureStreak?.count || 0;
  if (state.status === 'RUNNING' || state.status === 'PLANNED') {
    return;
  }
  closeOpenCall(lane, at);
  if (state.status !== 'SUCCEEDED') {
    leave(lane, at, state.status.toLowerCase());
    return;
  }
  leave(lane, at);
  for (const station of Object.values(lane.stations)) {
    if (station.state === 'redo') {
      station.state = 'done';
    }
  }
}

export function publicEvent(lane, event, station) {
  const { type, data, state } = event;
  const call = /^(call\.|agent\.|role\.)/.test(type) ? lane.calls[lane.calls.length - 1] : null;
  return {
    v: 1,
    id: `${lane.id}:${event.seq}`,
    source: 'workflow',
    runId: lane.id,
    laneId: lane.id,
    seq: event.seq,
    at: new Date(Date.parse(event.at)).toISOString(),
    station: station ? { index: STATIONS.indexOf(station) + 1, id: station } : null,
    agentId: data.role ? aliasOf(lane.aliases, data.role, data.agentId) : null,
    role: ROLE_STATION[data.role] ? data.role : null,
    action: type,
    status: state.status.toLowerCase(),
    attempt: Number.isSafeInteger(data.attempt) ? data.attempt : null,
    durationMs: call && call.endedAt !== null ? call.durationMs : null,
    dwellMs: station === null || lane.current !== station ? null : Date.parse(event.at) - lane.enteredAt,
    usage: type === 'agent.output' ? { ...usageOf(data), scope: 'unknown' } : null,
    error: data.reason ? { code: stopCode(data.reason) } : null,
    payload: null,
  };
}

export function applyEvent(lane, event) {
  const at = Date.parse(event.at);
  const { type, data } = event;
  const station = stationOf(event);
  if (type === 'run.created') {
    lane.createdAt = at;
    lane.stations.plan.state = 'done';
    lane.stations.plan.entries = 1;
  }
  if (type === 'run.acquired') {
    lane.owner = { pid: data.pid, hostname: data.hostname, processStart: null };
  }
  if (type === 'run.released') {
    lane.owner = null;
  }
  if (station && ENTERS.test(type)) {
    enter(lane, station, at);
  }
  countEntry(lane, event, station);
  applyCall(lane, event, station, at);
  applyChecks(lane, event, at);
  if (type === 'review.changes-requested' && station) {
    lane.stations[station].state = 'redo';
  }
  applyStatus(lane, event, at);
  lane.lastSeq = event.seq;
  lane.updatedAt = at;
  lane.events.push(publicEvent(lane, event, station));
  return lane;
}

export function applyPlanning(lane, trace) {
  if (!Array.isArray(trace)) {
    return;
  }
  const calls = trace.filter((e) => e && e.type === 'call.finished');
  lane.planCalls = calls.map((e) => ({ station: ROLE_STATION[e.role] || 'plan', role: ROLE_STATION[e.role] ? e.role : 'planner', agent: aliasOf(lane.aliases, ROLE_STATION[e.role] ? e.role : 'planner', e.agentId), agentName: e.agentId || null, stepId: 'plan', attempt: Number.isSafeInteger(e.attempt) ? e.attempt : null, kind: null, startedAt: null, endedAt: null, durationMs: Number.isFinite(e.elapsedMs) ? e.elapsedMs : null, status: e.exitCode === 0 ? 'done' : 'failed', result: null, usage: usageOf(e) }));
  const measured = lane.planCalls.filter((c) => c.durationMs !== null);
  lane.stations.plan.dwellMs = measured.reduce((sum, c) => sum + c.durationMs, 0);
}
