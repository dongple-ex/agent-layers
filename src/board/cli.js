import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stringifyJson } from '../formats/jsonc.js';
import { writeTextAtomic } from '../util/fsx.js';
import { error, info } from '../util/log.js';
import { detailHead, headerLines, laneBlock, timelineLines } from './render.js';
import { runScreen } from './screen.js';
import { createSource, toolLogDir } from './source.js';
import { paintLine } from './text.js';
import { detailView, laneView, sortLanes, summaryView } from './view.js';

const OPTIONS = new Set(['private', 'once', 'json', 'limit', 'worktree-root', 'home', 'source', 'quiet', 'q']);
const HOOK_EVENTS = ['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PostToolBatch', 'SubagentStart', 'SubagentStop', 'Stop'];
const HOOK_SCRIPT = fileURLToPath(new URL('./tool-hook.js', import.meta.url));
const PLAIN_WIDTH = 100;

function shellPath(p) {
  return `"${p.replace(/\\/g, '/')}"`;
}

export function hookSettings(ctx) {
  const command = [ctx.nodePath || process.execPath, HOOK_SCRIPT, toolLogDir(ctx)].map(shellPath).join(' ');
  return { hooks: Object.fromEntries(HOOK_EVENTS.map((name) => [name, [{ hooks: [{ type: 'command', command, timeout: 10 }] }]])) };
}

function writeHook(ctx, flags) {
  const paths = [ctx.nodePath || process.execPath, HOOK_SCRIPT, toolLogDir(ctx)];
  const unsafe = paths.find((p) => /["$`%]/.test(p));
  if (unsafe) {
    error(`this path holds a character a shell would change, so the hook cannot use it: ${unsafe}`);
    return 2;
  }
  const file = path.join(ctx.paths.stateDir, 'board', 'claude-hooks.json');
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeTextAtomic(file, stringifyJson(hookSettings(ctx)));
  const args = ['--settings', file.replace(/\\/g, '/')];
  if (flags.json) {
    info(JSON.stringify({ file, args }, null, 2));
    return 0;
  }
  info(`wrote ${file}`);
  info('Add these two items to the args of each Claude Code command in the workflow policy, then make a new plan:');
  info(`  ${args.map((a) => JSON.stringify(a)).join(', ')}`);
  info('A stored plan keeps its old policy. If the args already have --settings, add the hooks of this file to that settings file instead.');
  info('It records tool names, times and masked summaries on this PC, not tool output. Your own Claude Code settings are not changed.');
  return 0;
}

function resolveRun(source, prefix) {
  const found = source.find(prefix);
  if (found.length === 1) {
    return found[0];
  }
  error(found.length === 0 ? `no workflow run starts with "${prefix}"` : `"${prefix}" matches ${found.length} runs; use more characters`);
  return null;
}

function itemId(item) {
  return item.kind === 'plan' ? item.id : item.lane.id;
}

export async function boardCommand(ctx, flags, positional) {
  const unknown = Object.keys(flags).find((name) => !OPTIONS.has(name));
  if (unknown) {
    error(`unknown option --${unknown} for "board"`);
    return 2;
  }
  if (positional.length > 1) {
    error('board takes at most one run ID, or "hook"');
    return 2;
  }
  if (positional[0] === 'hook') {
    return writeHook(ctx, flags);
  }
  const limit = flags.limit === undefined ? 20 : Number(flags.limit);
  if (!Number.isSafeInteger(limit) || limit < 1) {
    error('--limit must be a whole number of 1 or more');
    return 2;
  }
  if (flags['worktree-root'] === true) {
    error('--worktree-root needs a folder');
    return 2;
  }
  const isPrivate = flags.private === true;
  const source = createSource(ctx, { limit, worktreeRoots: flags['worktree-root'] ? [path.resolve(flags['worktree-root'])] : [] });
  source.poll();
  let id = null;
  if (positional[0]) {
    id = resolveRun(source, positional[0]);
    if (id === null) {
      return 2;
    }
    source.want(id);
    source.poll();
  }
  const color = process.stdout.isTTY && !process.env.NO_COLOR && process.env.TERM !== 'dumb' && process.stdout.getColorDepth();
  const now = Date.now();
  if (!flags.once && !flags.json && process.stdin.isTTY && process.stdout.isTTY) {
    return runScreen(source, { isPrivate, open: id, color });
  }
  const items = source.lanes(now);
  const item = id === null ? null : items.find((i) => itemId(i) === id);
  if (id !== null && !item) {
    error(`run ${id} has no readable events`);
    return 1;
  }
  const lanes = sortLanes(items.map((i) => laneView(i, { now, isPrivate })));
  if (flags.json) {
    info(JSON.stringify(item ? detailView(item, source.timeline(id), { now, isPrivate }) : { summary: summaryView(lanes), lanes }, null, 2));
    return 0;
  }
  const width = process.stdout.columns ? process.stdout.columns - 1 : PLAIN_WIDTH;
  let lines;
  if (item) {
    const detail = detailView(item, source.timeline(id), { now, isPrivate });
    lines = [...detailHead(detail, { width, frame: 0, buddy: color >= 8 }), ...timelineLines(detail)];
  } else {
    lines = [...headerLines(summaryView(lanes), { now, isPrivate }), ...lanes.flatMap((lane) => laneBlock(lane, { width, selected: false, frame: 0 }))];
    if (lanes.length === 0) {
      lines.push([['no workflow runs here', 'dim']]);
    }
  }
  info(lines.map((l) => paintLine(l, width, color)).join('\n'));
  return 0;
}
