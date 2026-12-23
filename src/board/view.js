import { STATIONS, toolKind } from './rules.js';
import { maskText } from './tool-row.js';

const MAX_ERROR = 400;

function toolView(tool, isPrivate) {
  return {
    kind: toolKind(tool.name),
    status: tool.status,
    at: new Date(tool.startedAt).toISOString(),
    durationMs: tool.durationMs,
    sub: tool.sub,
    name: isPrivate ? tool.name : null,
    summary: isPrivate ? tool.summary : null,
  };
}

function callView(call, isPrivate) {
  return {
    station: call.station,
    role: call.role,
    agent: call.agent,
    attempt: call.attempt,
    kind: call.kind,
    status: call.status,
    result: call.result,
    startedAt: call.startedAt === null ? null : new Date(call.startedAt).toISOString(),
    durationMs: call.durationMs,
    usage: call.usage,
    stepId: isPrivate ? call.stepId : null,
    agentName: isPrivate ? call.agentName : null,
    tools: call.tools.length > 0 ? call.tools.map((t) => toolView(t, isPrivate)) : null,
  };
}

export function usageTotals(calls) {
  const total = { calls: calls.length, costReported: 0, costUsd: null, outputTokens: null };
  for (const { usage } of calls) {
    if (!usage) {
      continue;
    }
    if (usage.costUsd !== null) {
      total.costReported += 1;
      total.costUsd = (total.costUsd || 0) + usage.costUsd;
    }
    if (usage.outputTokens !== null) {
      total.outputTokens = (total.outputTokens || 0) + usage.outputTokens;
    }
  }
  return total;
}

function planView(item, now, isPrivate) {
  const failed = item.status === 'PLAN FAILED';
  const stations = Object.fromEntries(STATIONS.map((s) => [s, { state: 'waiting', dwellMs: 0, entries: 0, rework: 0 }]));
  const dwellMs = Math.max(0, (item.endedAt || now) - item.startedAt);
  stations.plan = { state: failed ? 'failed' : 'running', dwellMs, entries: 1, rework: 0 };
  return { id: item.id, kind: 'plan', status: item.status, reason: null, alerts: item.alerts, steps: { done: 0, total: 0 }, current: 'plan', stations, rework: 0, totalMs: dwellMs, createdAt: new Date(item.startedAt).toISOString(), updatedAt: new Date(item.endedAt || item.startedAt).toISOString(), usage: usageTotals([]), lastTool: item.lastTool ? toolView(item.lastTool, isPrivate) : null };
}

export function laneView(item, { now, isPrivate = false }) {
  if (item.kind === 'plan') {
    return planView(item, now, isPrivate);
  }
  const { lane } = item;
  const live = lane.status === 'RUNNING' && !item.alerts.includes('owner-lost');
  const stations = Object.fromEntries(STATIONS.map((name) => {
    const s = lane.stations[name];
    const open = lane.current === name && live ? Math.max(0, now - lane.enteredAt) : 0;
    return [name, { state: s.state === 'running' && !live ? 'interrupted' : s.state, dwellMs: s.dwellMs + open, entries: s.entries, rework: s.rework }];
  }));
  return {
    id: lane.id,
    kind: 'run',
    status: item.alerts.includes('unreadable') ? 'UNREADABLE' : item.alerts.includes('owner-lost') ? 'LOST' : lane.status,
    reason: lane.reason,
    alerts: item.alerts,
    steps: lane.steps,
    current: lane.current,
    stations,
    rework: STATIONS.reduce((sum, name) => sum + stations[name].rework, 0),
    totalMs: STATIONS.reduce((sum, name) => sum + stations[name].dwellMs, 0),
    createdAt: lane.createdAt === null ? null : new Date(lane.createdAt).toISOString(),
    updatedAt: lane.updatedAt === null ? null : new Date(lane.updatedAt).toISOString(),
    usage: usageTotals([...(lane.planCalls || []), ...lane.calls]),
    lastTool: item.lastTool ? toolView(item.lastTool, isPrivate) : null,
  };
}

export function detailView(item, timeline, { now, isPrivate = false }) {
  const view = laneView(item, { now, isPrivate });
  const lane = item.kind === 'run' ? item.lane : null;
  return {
    ...view,
    calls: timeline.calls.map((c) => callView(c, isPrivate)),
    checks: lane ? lane.checks.map((c) => ({ at: new Date(c.at).toISOString(), total: c.total, failed: c.failed, names: isPrivate ? c.names : null })) : [],
    outsideTools: timeline.outside.map((t) => toolView(t, isPrivate)),
    toolSource: timeline.source,
    toolRowsUnreadable: timeline.damaged,
    lastError: isPrivate && lane && lane.lastError ? maskText(lane.lastError).slice(0, MAX_ERROR) : null,
    events: lane ? lane.events : [],
  };
}

export function summaryView(lanes) {
  const count = (fn) => lanes.filter(fn).length;
  const usage = lanes.reduce((t, l) => ({ calls: t.calls + l.usage.calls, costReported: t.costReported + l.usage.costReported, costUsd: l.usage.costUsd === null ? t.costUsd : (t.costUsd || 0) + l.usage.costUsd }), { calls: 0, costReported: 0, costUsd: null });
  return {
    running: count((l) => l.status === 'RUNNING' || l.status === 'PLANNING'),
    alerts: count((l) => l.alerts.length > 0),
    rework: count((l) => l.rework > 0),
    stopped: count((l) => ['BLOCKED', 'INTERRUPTED', 'LOST', 'UNREADABLE'].includes(l.status)),
    failed: count((l) => ['FAILED', 'PLAN FAILED'].includes(l.status)),
    usage,
  };
}

export const TABS = {
  all: () => true,
  active: (l) => ['RUNNING', 'PLANNING', 'PLANNED'].includes(l.status),
  stopped: (l) => ['BLOCKED', 'INTERRUPTED', 'LOST', 'UNREADABLE', 'FAILED', 'PLAN FAILED', 'CANCELLED'].includes(l.status),
  done: (l) => l.status === 'SUCCEEDED',
};

const LIVE_FIRST = ['PLANNING', 'RUNNING'];

export function sortLanes(lanes) {
  const rank = (l) => (LIVE_FIRST.includes(l.status) ? 0 : 1);
  return [...lanes].sort((a, b) => rank(a) - rank(b) || String(b.updatedAt).localeCompare(String(a.updatedAt)));
}
