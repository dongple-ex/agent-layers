import fs from 'node:fs';
import path from 'node:path';
import { lockIsStale, RUN_ID_RE, workflowsDir } from '../workflow/store.js';
import { DEFAULT_LIMITS } from '../workflow/schema.js';
import { applyEvent, applyPlanning, newLane } from './reduce.js';
import { makerOf } from './buddy.js';
import { createRelaySource } from './relay.js';
import { ENDED, RULES } from './rules.js';
import { newTail, readNewLines } from './tail.js';
import { attachTools, listSessionFolders, newToolLog, pickPlanLog, readHookLog, readSessionLogs } from './tools.js';
import { normalizeRoot } from './tool-row.js';

const DISCOVER_MS = 2000;

export function toolLogDir(ctx) {
  return path.join(ctx.paths.stateDir, 'board', 'tools');
}

function readFolders(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && RUN_ID_RE.test(e.name)).map((e) => e.name);
  } catch (err) {
    if (err.code === 'ENOENT') {
      return [];
    }
    throw err;
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT' || err instanceof SyntaxError) {
      return null;
    }
    throw err;
  }
}

function statOrNull(file) {
  try {
    return fs.statSync(file);
  } catch (err) {
    if (err.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

export function createSource(ctx, { limit = 20, worktreeRoots = [] } = {}) {
  const runsDir = workflowsDir(ctx);
  const defaultRoot = path.join(ctx.paths.stateDir, 'worktrees');
  const relays = createRelaySource(ctx, { limit });
  const entries = new Map();
  const planning = new Map();
  const hookLogs = new Map();
  const sessionCache = new Map();
  let discoveredAt = -Infinity;
  let wanted = null;
  let sessionFolders = null;
  let pastLimit = [];

  function openRun(id) {
    const dir = path.join(runsDir, id);
    const policy = readJson(path.join(dir, 'policy.json')) || {};
    entries.set(id, {
      id,
      dir,
      tail: newTail(path.join(dir, 'events.jsonl')),
      lane: newLane(id),
      damaged: false,
      worktreeRoot: policy.worktreeRoot ?? defaultRoot,
      makers: new Map(Object.entries(policy.agents || {}).map(([name, agent]) => [name, makerOf(agent)])),
      defaultMaker: makerOf(policy.provider),
      callLimitMs: (policy.limits?.stepTimeoutSeconds ?? DEFAULT_LIMITS.stepTimeoutSeconds) * 1000,
    });
  }

  function refreshRun(entry) {
    if (entry.damaged) {
      return;
    }
    const { lines, reset } = readNewLines(entry.tail);
    if (reset) {
      entry.lane = newLane(entry.id);
    }
    for (const line of lines) {
      try {
        const event = JSON.parse(line);
        if (event.seq !== entry.lane.lastSeq + 1) {
          throw new Error(`event ${event.seq} follows ${entry.lane.lastSeq}`);
        }
        applyEvent(entry.lane, event);
        if (event.type === 'run.created') {
          applyPlanning(entry.lane, readJson(path.join(entry.dir, 'artifacts', 'planning.json')));
        }
      } catch {
        entry.damaged = true;
        return;
      }
    }
  }

  function discover(now) {
    const ids = readFolders(runsDir);
    const recent = ids.map((id) => ({ id, stat: statOrNull(path.join(runsDir, id, 'events.jsonl')) })).filter((r) => r.stat !== null).sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
    const keep = new Set(recent.slice(0, limit).map((r) => r.id));
    if (wanted !== null && recent.some((r) => r.id === wanted)) {
      keep.add(wanted);
    }
    pastLimit = recent.filter((r) => !keep.has(r.id)).map((r) => r.stat.mtimeMs);
    for (const id of entries.keys()) {
      if (!keep.has(id)) {
        entries.delete(id);
      }
    }
    for (const id of keep) {
      if (!entries.has(id)) {
        openRun(id);
      }
    }
    discoverPlanning(new Set(ids), now);
    for (const id of readToolLogIds()) {
      if (!hookLogs.has(id)) {
        hookLogs.set(id, { tail: newTail(path.join(toolLogDir(ctx), `${id}.jsonl`)), log: newToolLog('hook') });
      }
    }
    relays.discover(wanted);
    sessionFolders = null;
    discoveredAt = now;
  }

  function readToolLogIds() {
    try {
      return fs.readdirSync(toolLogDir(ctx)).filter((name) => name.endsWith('.jsonl')).map((name) => name.slice(0, -'.jsonl'.length)).filter((id) => RUN_ID_RE.test(id));
    } catch (err) {
      if (err.code === 'ENOENT') {
        return [];
      }
      throw err;
    }
  }

  function discoverPlanning(runIds, now) {
    const roots = new Map([defaultRoot, ...worktreeRoots, ...[...entries.values()].map((e) => e.worktreeRoot)].map((root) => [normalizeRoot(root), root]));
    const present = new Set();
    for (const root of roots.values()) {
      for (const id of readFolders(root)) {
        if (runIds.has(id)) {
          continue;
        }
        const stat = statOrNull(path.join(root, id));
        if (stat === null) {
          continue;
        }
        const startedAt = stat.birthtimeMs || stat.mtimeMs;
        if (now - startedAt > RULES.planForgetHours * 3600000) {
          continue;
        }
        present.add(id);
        if (!planning.has(id)) {
          planning.set(id, { id, root, startedAt, goneAt: null });
        }
      }
    }
    for (const plan of planning.values()) {
      if (present.has(plan.id) || plan.goneAt !== null) {
        continue;
      }
      plan.goneAt = now;
    }
  }

  function settlePlanning(now) {
    for (const plan of planning.values()) {
      if (plan.goneAt === null) {
        continue;
      }
      const followed = [...entries.values()].some((e) => e.lane.createdAt !== null && e.lane.createdAt >= plan.startedAt && e.lane.createdAt <= plan.goneAt + RULES.planGoneSeconds * 1000 && normalizeRoot(e.worktreeRoot) === normalizeRoot(plan.root) && e.lane.createdAt >= plan.goneAt - DISCOVER_MS - RULES.planGoneSeconds * 1000);
      if (followed) {
        planning.delete(plan.id);
      } else if (now - plan.goneAt > RULES.planGoneSeconds * 1000) {
        plan.failed = true;
      }
    }
  }

  function poll(now = Date.now()) {
    if (now - discoveredAt >= DISCOVER_MS) {
      discover(now);
    }
    for (const entry of entries.values()) {
      refreshRun(entry);
    }
    for (const log of hookLogs.values()) {
      readHookLog(log);
    }
    relays.poll();
    settlePlanning(now);
  }

  function sessionLog(id, worktree) {
    sessionFolders ||= listSessionFolders(ctx.paths.claudeHome);
    const folder = sessionFolders.find((name) => name.endsWith(id));
    return folder ? { folder, log: readSessionLogs(ctx.paths.claudeHome, folder, worktree, sessionCache) } : null;
  }

  function planLogFor(entry, session) {
    const options = { root: entry.worktreeRoot, createdAt: entry.lane.createdAt, linkMs: RULES.planLinkSeconds * 1000, linkWithoutEndMs: RULES.planLinkSecondsWithoutEnd * 1000 };
    const runIds = new Set(readFolders(runsDir));
    const fromHook = pickPlanLog([...hookLogs.entries()].filter(([id]) => !runIds.has(id)).map(([, h]) => h.log), options);
    if (fromHook || !session) {
      return fromHook;
    }
    const prefix = session.folder.slice(0, -entry.id.length);
    const candidates = sessionFolders.filter((name) => name.startsWith(prefix) && RUN_ID_RE.test(name.slice(prefix.length)) && !runIds.has(name.slice(prefix.length)));
    const logs = candidates.map((name) => {
      const log = readSessionLogs(ctx.paths.claudeHome, name, path.join(entry.worktreeRoot, name.slice(prefix.length)), sessionCache);
      log.root = entry.worktreeRoot;
      return log;
    });
    return pickPlanLog(logs, options);
  }

  function timeline(id) {
    const relay = relays.timeline(id);
    if (relay) {
      return relay;
    }
    const entry = entries.get(id);
    if (!entry) {
      const hook = hookLogs.get(id);
      return { calls: [], source: hook ? hook.log.source : null, damaged: hook ? hook.log.damaged : 0, outside: hook ? [...hook.log.tools.values()] : [] };
    }
    const hook = hookLogs.get(id);
    const session = sessionLog(id, path.join(entry.worktreeRoot, id));
    const log = hook && hook.log.tools.size > 0 ? hook.log : session ? session.log : null;
    const planLog = planLogFor(entry, session);
    const planCalls = (entry.lane.planCalls || []).map((c) => ({ ...c, tools: [] }));
    if (planLog) {
      if (planCalls.length === 0) {
        planCalls.push({ station: 'plan', role: 'planner', agent: 'planner-1', agentName: null, stepId: 'plan', attempt: 1, kind: null, startedAt: null, endedAt: null, durationMs: null, status: 'done', result: null, usage: null, tools: [] });
      }
      const target = planCalls[planCalls.length - 1];
      target.startedAt = planLog.firstAt;
      target.tools = [...planLog.tools.values()].sort((a, b) => a.startedAt - b.startedAt).map((t) => (t.status === 'running' ? { ...t, status: 'no-result' } : t));
    }
    const { byCall, outside } = log ? attachTools(entry.lane.calls, log) : { byCall: [], outside: [] };
    return {
      calls: [...planCalls, ...entry.lane.calls.map((c, i) => ({ ...c, tools: byCall[i] || [] }))],
      source: log ? log.source : planLog ? planLog.source : null,
      damaged: (log ? log.damaged : 0) + (planLog ? planLog.damaged : 0),
      outside,
    };
  }

  function lastTool(id) {
    const hook = hookLogs.get(id);
    return hook ? [...hook.log.tools.values()].pop() || null : null;
  }

  function openTool(id) {
    const last = lastTool(id);
    if (hookLogs.get(id)?.log.ai === 'codex') {
      return last?.status === 'running' ? last : null;
    }
    return last ? [...hookLogs.get(id).log.tools.values()].filter((t) => t.status === 'running').pop() || null : null;
  }

  function lanes(now = Date.now()) {
    const runs = [...entries.values()].filter((e) => e.lane.createdAt !== null || e.damaged).map((e) => {
      const { lane } = e;
      const alerts = [];
      const running = lane.status === 'RUNNING';
      const call = lane.calls[lane.calls.length - 1];
      if (e.damaged) {
        alerts.push('unreadable');
      }
      if (running && lane.owner !== null && lockIsStale(lane.owner)) {
        alerts.push('owner-lost');
      }
      if (!ENDED.includes(lane.status) && lane.failureStreak >= RULES.loopRiskFailures) {
        alerts.push('loop-risk');
      }
      if (running && call && call.endedAt === null && now - call.startedAt > e.callLimitMs * RULES.slowCallShare) {
        alerts.push('slow');
      }
      return { kind: 'run', lane, alerts, lastTool: running ? lastTool(e.id) : null, openTool: running ? openTool(e.id) : null, makerFor: (name) => e.makers.get(name) || e.defaultMaker };
    });
    const plans = [...planning.values()].map((p) => {
      const stale = p.goneAt === null && now - p.startedAt > RULES.planStaleMinutes * 60000;
      return { kind: 'plan', id: p.id, ai: hookLogs.get(p.id)?.log.ai, startedAt: p.startedAt, endedAt: p.goneAt, status: p.failed ? 'PLAN FAILED' : 'PLANNING', alerts: stale ? ['check-planning'] : [], lastTool: p.goneAt === null ? lastTool(p.id) : null, openTool: p.goneAt === null ? openTool(p.id) : null };
    });
    return [...plans, ...runs, ...relays.items(now)];
  }

  return {
    poll,
    lanes,
    countPastLimit: (before) => [...pastLimit, ...relays.pastLimit()].filter((at) => at < before).length,
    timeline,
    want(id) {
      wanted = id;
      discoveredAt = -Infinity;
    },
    find(prefix) {
      const ids = [...new Set([...readFolders(runsDir), ...planning.keys(), ...relays.ids()])];
      return ids.filter((id) => id.startsWith(String(prefix).toLowerCase()));
    },
  };
}
