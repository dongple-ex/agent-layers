import os from 'node:os';
import { maskSecretFields } from '../util/redact.js';

const RUN_ID_IN_PATH = /^(.*?)[\\/]([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})(?=[\\/]|$)/i;
const BARE_SECRET = /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|npm_[A-Za-z0-9]{20,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_.-]{10,})/g;
const AUTH_VALUE = /\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const SECRET_OPTION = /(--?[a-z-]*(?:password|passwd|token|secret|api-?key|credential)[a-z-]*)(\s+)("[^"]*"|'[^']*'|\S+)/gi;
const SUMMARY_FIELDS = ['command', 'file_path', 'notebook_path', 'pattern', 'path', 'url', 'description'];
const MAX_SUMMARY = 200;
const MAX_SOURCE = 4000;
const PHASES = { PreToolUse: 'start', PostToolUse: 'ok', PostToolUseFailure: 'failed', PostToolBatch: 'batch-end', SubagentStart: 'agent-start', SubagentStop: 'agent-stop', Stop: 'session-end' };
const PATCH_START = '*** Begin Patch';
const PATCH_FILE = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm;

export function runIdInPath(folder) {
  const m = RUN_ID_IN_PATH.exec(String(folder || ''));
  return m ? { root: m[1], runId: m[2].toLowerCase() } : null;
}

export function normalizeRoot(folder) {
  const s = String(folder).replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? s.toLowerCase() : s;
}

function replaceAllText(text, from, to) {
  if (!from) {
    return text;
  }
  const escaped = from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\\\|\//g, '[\\\\/]+');
  return text.replace(new RegExp(escaped, process.platform === 'win32' ? 'gi' : 'g'), to);
}

export function maskText(text, { worktree = null, home = os.homedir() } = {}) {
  let s = String(text).replace(BARE_SECRET, '***').replace(AUTH_VALUE, '$1 ***').replace(SECRET_OPTION, '$1$2***');
  s = maskSecretFields(s);
  s = replaceAllText(s, worktree, '.');
  return replaceAllText(s, home, '~');
}

export function toolSummary(input, options) {
  if (input === null || typeof input !== 'object') {
    return null;
  }
  const field = SUMMARY_FIELDS.find((name) => typeof input[name] === 'string' && input[name] !== '');
  if (!field) {
    return null;
  }
  const source = input[field];
  const masked = maskText(source.length > MAX_SOURCE ? source.slice(0, MAX_SOURCE) : source, options).replace(/\s+/g, ' ').trim();
  return masked.length > MAX_SUMMARY ? `${masked.slice(0, MAX_SUMMARY)}...` : masked;
}

function codexInput({ tool_name: tool, tool_input: input }) {
  const command = String(input?.command ?? '');
  if (tool !== 'apply_patch' && !command.includes(PATCH_START)) {
    return input;
  }
  return { path: [...command.matchAll(PATCH_FILE)].map((m) => m[1].trim()).join(', ') };
}

function phaseOf(event, ai) {
  return ai === 'codex' && event === 'PostToolUse' ? 'ended' : PHASES[event];
}

export function hookRow(input, now, ai = 'claude') {
  const phase = phaseOf(input.hook_event_name, ai);
  const found = runIdInPath(input.cwd);
  if (!phase || !found) {
    return null;
  }
  const row = { v: 1, at: new Date(now).toISOString(), runId: found.runId, root: normalizeRoot(found.root), ai, phase, session: input.session_id ?? null, sub: input.agent_id ?? null };
  if (phase === 'session-end' || phase.startsWith('agent-')) {
    return row;
  }
  if (phase === 'batch-end') {
    row.ids = (Array.isArray(input.tool_calls) ? input.tool_calls : []).map((t) => t.tool_use_id);
    return row;
  }
  row.id = input.tool_use_id ?? null;
  row.tool = String(input.tool_name || '');
  if (phase === 'start') {
    row.summary = toolSummary(ai === 'codex' ? codexInput(input) : input.tool_input, { worktree: `${found.root}/${found.runId}` });
  } else {
    row.durationMs = Number.isFinite(input.duration_ms) ? input.duration_ms : null;
  }
  return row;
}
