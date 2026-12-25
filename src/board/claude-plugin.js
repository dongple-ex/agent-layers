import fs from 'node:fs';
import path from 'node:path';
import { stringifyJson } from '../formats/jsonc.js';
import { readTextOr, writeTextAtomic } from '../util/fsx.js';
import { hookCommand } from './hook-command.js';
import { toolLogDir } from './source.js';

const HOOK_EVENTS = ['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PostToolBatch', 'SubagentStart', 'SubagentStop', 'Stop'];
const MANIFEST = { name: 'agent-layers-board', version: '1.0.0', description: 'Records tool calls for agent-layers board' };
const MIN_VERSION = [2, 1, 119];
const HOOKLESS_OPTIONS = ['--bare', '--safe-mode'];

export function hookSettings(ctx) {
  const command = hookCommand(ctx);
  return { hooks: Object.fromEntries(HOOK_EVENTS.map((name) => [name, [{ hooks: [{ type: 'command', command, timeout: 10 }] }]])) };
}

export function pluginDir(ctx) {
  return path.join(ctx.paths.stateDir, 'board', 'claude-plugin');
}

export function writePlugin(ctx) {
  const dir = pluginDir(ctx);
  for (const [name, value] of [['.claude-plugin/plugin.json', MANIFEST], ['hooks/hooks.json', hookSettings(ctx)]]) {
    const file = path.join(dir, name);
    const text = stringifyJson(value);
    if (readTextOr(file, null) !== text) {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      writeTextAtomic(file, text);
    }
  }
  return dir;
}

export function isClaudeCommand(command) {
  return /^claude(\.exe)?$/i.test(path.win32.basename(command));
}

function runsClaudeScript({ command, argLists }) {
  return !isClaudeCommand(command) && argLists.some((args) => /[\\/]claude(-code)?([\\/]|\.|$)/i.test(args[0] || ''));
}

function hooklessOption(args) {
  return HOOKLESS_OPTIONS.find((name) => args.includes(name)) || null;
}

export function versionProblem(version) {
  const m = /^(\d+)\.(\d+)\.(\d+) \(Claude Code\)/.exec(String(version));
  if (!m) {
    return 'its version could not be read';
  }
  const at = MIN_VERSION.findIndex((n, i) => Number(m[i + 1]) !== n);
  return at >= 0 && Number(m[at + 1]) < MIN_VERSION[at] ? `it is ${m.slice(1, 4).join('.')} and ${MIN_VERSION.join('.')} or later is needed` : null;
}

export function describeClaude(ctx, profiles) {
  return profiles.some((p) => isClaudeCommand(p.command) && p.argLists.some((args) => hooklessOption(args) === null))
    ? `board: records tool names, times and masked summaries of the Claude Code calls in ${toolLogDir(ctx)}, by adding --plugin-dir ${pluginDir(ctx)} to them; --no-board turns it off`
    : null;
}

export async function connectClaude(ctx, profiles) {
  const notes = profiles.filter(runsClaudeScript).map((p) => `the board gets no tool records from ${p.command}, because the policy starts Claude Code through another program`);
  const linked = new Set();
  let dir = null;
  for (const { command, argLists, version } of profiles.filter((p) => isClaudeCommand(p.command))) {
    for (const option of new Set(argLists.map(hooklessOption).filter(Boolean))) {
      notes.push(`the board gets no tool records from ${command} calls with ${option}, which turns hooks off`);
    }
    const problem = versionProblem(await version());
    if (problem) {
      notes.push(`the board gets no tool records from ${command}: ${problem}`);
      continue;
    }
    try {
      dir ||= writePlugin(ctx).replace(/\\/g, '/');
      linked.add(command);
    } catch (err) {
      notes.push(`the board gets no tool records from ${command}, because its hook could not be written: ${err.message}`);
      break;
    }
  }
  return { notes, callArgs: (command, args) => (linked.has(command) && hooklessOption(args) === null ? ['--plugin-dir', dir, ...args] : args) };
}
