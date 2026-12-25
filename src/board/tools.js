import fs from 'node:fs';
import path from 'node:path';
import { readNewLines } from './tail.js';
import { normalizeRoot, toolSummary } from './tool-row.js';

const CALL_SLACK_MS = 1000;

export function newToolLog(source) {
  return { source, ai: 'claude', tools: new Map(), subs: new Map(), firstAt: null, lastAt: null, endedAt: null, root: null, damaged: 0 };
}

function subAlias(log, id) {
  if (!id) {
    return null;
  }
  if (!log.subs.has(id)) {
    log.subs.set(id, `sub-${log.subs.size + 1}`);
  }
  return log.subs.get(id);
}

function touch(log, at) {
  log.firstAt = log.firstAt === null ? at : Math.min(log.firstAt, at);
  log.lastAt = log.lastAt === null ? at : Math.max(log.lastAt, at);
}

function startTool(log, { id, name, at, sub, summary }) {
  log.tools.set(id, { id, name, summary, startedAt: at, endedAt: null, durationMs: null, status: 'running', sub: subAlias(log, sub) });
}

function endTool(log, { id, at, status, durationMs }) {
  const tool = log.tools.get(id);
  if (!tool) {
    return;
  }
  tool.endedAt = at;
  tool.durationMs = durationMs === null ? at - tool.startedAt : durationMs;
  tool.status = status;
}

function endBatch(log, ids) {
  for (const id of ids) {
    const tool = log.tools.get(id);
    if (tool && tool.status === 'running') {
      tool.status = 'no-result';
    }
  }
}

export function applyHookRow(log, row) {
  const at = Date.parse(row.at);
  if (row.v !== 1 || Number.isNaN(at)) {
    log.damaged += 1;
    return;
  }
  log.root = row.root || log.root;
  log.ai = row.ai === 'codex' ? 'codex' : 'claude';
  touch(log, at);
  if (row.phase === 'session-end') {
    log.endedAt = at;
  } else if (row.phase === 'agent-start') {
    subAlias(log, row.sub);
  } else if (row.phase === 'batch-end' && Array.isArray(row.ids)) {
    endBatch(log, row.ids);
  } else if (row.phase === 'start' && row.id) {
    startTool(log, { id: row.id, name: row.tool, at, sub: row.sub, summary: row.summary ?? null });
  } else if (['ok', 'failed', 'ended'].includes(row.phase) && row.id) {
    endTool(log, { id: row.id, at, status: row.phase, durationMs: row.durationMs ?? null });
  }
}

export function readHookLog(entry) {
  const { lines, reset } = readNewLines(entry.tail);
  if (reset) {
    entry.log = newToolLog('hook');
  }
  for (const line of lines) {
    try {
      applyHookRow(entry.log, JSON.parse(line));
    } catch {
      entry.log.damaged += 1;
    }
  }
  return entry.log;
}

function applySessionRow(log, row, worktree) {
  if (!['assistant', 'user'].includes(row.type) || !row.timestamp || !Array.isArray(row.message?.content)) {
    return;
  }
  const at = Date.parse(row.timestamp);
  touch(log, at);
  for (const block of row.message.content) {
    if (block.type === 'tool_use') {
      startTool(log, { id: block.id, name: block.name, at, sub: row.isSidechain ? row.agentId || 'sidechain' : null, summary: toolSummary(block.input, { worktree }) });
    } else if (block.type === 'tool_result') {
      endTool(log, { id: block.tool_use_id, at, status: block.is_error === true ? 'failed' : 'ok', durationMs: null });
    }
  }
}

function sessionFiles(folder) {
  return fs.readdirSync(folder, { withFileTypes: true }).flatMap((e) => {
    const file = path.join(folder, e.name);
    if (e.isDirectory()) {
      return sessionFiles(file);
    }
    return e.isFile() && e.name.endsWith('.jsonl') ? [file] : [];
  });
}

export function listSessionFolders(claudeHome) {
  try {
    return fs.readdirSync(path.join(claudeHome, 'projects'));
  } catch (err) {
    if (err.code === 'ENOENT') {
      return [];
    }
    throw err;
  }
}

export function readSessionLogs(claudeHome, folder, worktree, cache) {
  const root = path.join(claudeHome, 'projects', folder);
  const files = sessionFiles(root).map((file) => ({ file, stat: fs.statSync(file) }));
  const signature = files.map((f) => `${f.file}:${f.stat.size}`).join('|');
  const known = cache.get(folder);
  if (known && known.signature === signature) {
    return known.log;
  }
  const rows = [];
  let damaged = 0;
  for (const { file } of files) {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line.includes('"tool_use') && !line.includes('"tool_result') && !line.includes('"assistant"')) {
        continue;
      }
      try {
        rows.push(JSON.parse(line));
      } catch {
        damaged += 1;
      }
    }
  }
  const log = newToolLog('claude-session');
  log.damaged = damaged;
  for (const row of rows) {
    applySessionRow(log, row, worktree);
  }
  log.endedAt = log.lastAt;
  cache.set(folder, { signature, log });
  return log;
}

function callIndexAt(calls, at, slackMs) {
  let index = -1;
  calls.forEach((call, i) => {
    const end = call.endedAt === null ? Infinity : call.endedAt;
    if (call.startedAt !== null && at >= call.startedAt - slackMs && at <= end + slackMs) {
      index = i;
    }
  });
  return index;
}

export function attachTools(calls, log) {
  const byCall = calls.map(() => []);
  const outside = [];
  const tools = [...log.tools.values()].sort((a, b) => a.startedAt - b.startedAt);
  for (const tool of tools) {
    const exact = callIndexAt(calls, tool.startedAt, 0);
    const index = exact < 0 ? callIndexAt(calls, tool.startedAt, CALL_SLACK_MS) : exact;
    if (index < 0) {
      outside.push(tool);
      continue;
    }
    const ended = calls[index].endedAt !== null;
    byCall[index].push(tool.status === 'running' && ended ? { ...tool, status: 'no-result' } : tool);
  }
  return { byCall, outside };
}

export function pickPlanLog(candidates, { root, createdAt, linkMs, linkWithoutEndMs }) {
  const fits = candidates.filter((log) => {
    if (log.lastAt === null || log.root === null || normalizeRoot(log.root) !== normalizeRoot(root)) {
      return false;
    }
    const end = log.endedAt === null ? log.lastAt : log.endedAt;
    const gap = createdAt - end;
    return gap >= 0 && gap <= (log.endedAt === null ? linkWithoutEndMs : linkMs);
  });
  const endOf = (log) => (log.endedAt === null ? log.lastAt : log.endedAt);
  const latest = fits.sort((a, b) => endOf(b) - endOf(a))[0];
  const overlaps = fits.some((log) => log !== latest && endOf(log) > latest.firstAt);
  return latest && !overlaps ? latest : null;
}
