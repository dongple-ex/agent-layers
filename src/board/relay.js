import fs from 'node:fs';
import path from 'node:path';
import { RULES } from './rules.js';
import { newTail, readNewLines } from './tail.js';

const PROGRESS = '.progress.jsonl';
const CLOCK_STEP_MS = 1000;
const STATUS = { done: 'SUCCEEDED', failed: 'FAILED', timeout: 'FAILED', cancelled: 'CANCELLED', lost: 'LOST' };

function newLog() {
  return { last: 0, tools: new Map(), messages: [], end: null, damaged: 0 };
}

function applyRow(log, row) {
  if (row.phase === 'end') {
    log.end = !log.end || log.end.state === 'lost' ? row : log.end;
    return;
  }
  if (row.phase === 'accepted' || row.n <= log.last) {
    return;
  }
  log.last = row.n;
  if (row.phase === 'say') {
    log.messages.push({ n: row.n, at: row.at, text: row.text });
    return;
  }
  const known = log.tools.get(row.id);
  if (!known) {
    log.tools.set(row.id, { n: row.n, id: row.id, name: row.tool, summary: row.summary ?? null, startedAt: row.at, endedAt: null, durationMs: null, status: row.phase === 'start' ? 'running' : row.phase, sub: null });
  } else if (row.phase !== 'start') {
    const tookMs = row.at - known.startedAt;
    Object.assign(known, { endedAt: row.at, durationMs: tookMs < CLOCK_STEP_MS ? null : tookMs, status: row.phase });
  }
}

export function createRelaySource(ctx, { limit }) {
  const dir = path.join(ctx.paths.stateDir, 'relay', 'jobs');
  const entries = new Map();
  let pastLimit = [];

  function ids() {
    try {
      return fs.readdirSync(dir).filter((name) => name.endsWith(PROGRESS)).map((name) => name.slice(0, -PROGRESS.length)).sort().reverse();
    } catch (err) {
      if (err.code === 'ENOENT') {
        return [];
      }
      throw err;
    }
  }

  function readJob(id) {
    try {
      return JSON.parse(fs.readFileSync(path.join(dir, `${id}.json`), 'utf8'));
    } catch (err) {
      if (err.code === 'ENOENT' || err instanceof SyntaxError) {
        return null;
      }
      throw err;
    }
  }

  function discover(wanted) {
    const all = ids();
    const keep = new Set([...all.slice(0, limit), ...all.filter((id) => id === wanted)]);
    pastLimit = all.filter((id) => !keep.has(id) && fs.existsSync(path.join(dir, `${id}.json`))).map((id) => fs.statSync(path.join(dir, `${id}${PROGRESS}`), { throwIfNoEntry: false })?.mtimeMs).filter((at) => at !== undefined);
    for (const id of entries.keys()) {
      if (!keep.has(id)) {
        entries.delete(id);
      }
    }
    for (const id of keep) {
      const job = entries.has(id) ? null : readJob(id);
      if (job) {
        entries.set(id, { id, job, tail: newTail(path.join(dir, `${id}${PROGRESS}`)), log: newLog(), seenAt: 0 });
      }
    }
  }

  function poll() {
    for (const entry of entries.values()) {
      const { lines, reset } = readNewLines(entry.tail);
      if (reset) {
        entry.log = newLog();
      }
      for (const line of lines) {
        try {
          applyRow(entry.log, JSON.parse(line));
        } catch {
          entry.log.damaged += 1;
        }
      }
      entry.seenAt = fs.statSync(entry.tail.file, { throwIfNoEntry: false })?.mtimeMs ?? entry.seenAt;
    }
  }

  function toolsOf({ log }) {
    return [...log.tools.values()].map((t) => (log.end && t.status === 'running' ? { ...t, status: 'no-result' } : t));
  }

  function items(now) {
    return [...entries.values()].map((entry) => {
      const { job, log } = entry;
      const watched = now - entry.seenAt <= RULES.relayQuietSeconds * 1000;
      const tools = toolsOf(entry);
      return {
        kind: 'relay',
        id: entry.id,
        job,
        status: log.end ? STATUS[log.end.state] || 'FAILED' : watched ? 'RUNNING' : 'NOT WATCHED',
        reason: ['timeout', 'lost'].includes(log.end?.state) ? log.end.state : null,
        startedAt: Date.parse(job.sentAt),
        seenAt: entry.seenAt,
        end: log.end,
        alerts: [],
        lastTool: tools[tools.length - 1] || null,
        openTool: tools.filter((t) => t.status === 'running').pop() || null,
        lastMessage: log.messages[log.messages.length - 1] || null,
      };
    });
  }

  return {
    ids,
    discover,
    poll,
    items,
    pastLimit: () => pastLimit,
    timeline(id) {
      const entry = entries.get(id);
      return entry ? { calls: [], source: 'relay', damaged: entry.log.damaged, outside: toolsOf(entry), messages: entry.log.messages } : null;
    },
  };
}
