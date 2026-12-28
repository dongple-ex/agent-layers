import path from 'node:path';
import { error, info } from '../util/log.js';
import { boardCommandLine, canOpenWindow, openWindow } from './open.js';
import { detailHead, headerLines, laneBlock, timelineLines } from './render.js';
import { runScreen } from './screen.js';
import { createSource } from './source.js';
import { paintLine } from './text.js';
import { detailView, itemId, listView, summaryView } from './view.js';

const OPTIONS = new Set(['private', 'all', 'once', 'open', 'json', 'limit', 'worktree-root', 'home', 'source', 'quiet', 'q']);
const PLAIN_WIDTH = 100;

function resolveRun(source, prefix) {
  const found = source.find(prefix);
  if (found.length === 1) {
    return found[0];
  }
  error(found.length === 0 ? `no workflow run or relay job starts with "${prefix}"` : `"${prefix}" matches ${found.length} records; use more characters`);
  return null;
}

async function openBoard(ctx, flags, id) {
  const value = (name, v) => (v === undefined ? [] : [`--${name}`, v]);
  const folder = (name) => value(name, typeof flags[name] === 'string' ? path.resolve(flags[name]) : undefined);
  const args = [...(id === null ? [] : [id]), ...(flags.private === true ? ['--private'] : []), ...(flags.all === true ? ['--all'] : []), ...value('limit', flags.limit === undefined ? undefined : String(Number(flags.limit))), ...folder('worktree-root'), ...folder('home')];
  const manual = `run this in a terminal instead: ${boardCommandLine(args)}`;
  if (!canOpenWindow()) {
    error(`board --open works only on a local Windows desktop; ${manual}`);
    return 1;
  }
  try {
    await openWindow(ctx.nodePath || process.execPath, args);
  } catch (err) {
    error(`the window could not be opened: ${err.message}; ${manual}`);
    return 1;
  }
  info('asked Windows to open the board in a new window; press q there to close it');
  return 0;
}

export async function boardCommand(ctx, flags, positional) {
  const unknown = Object.keys(flags).find((name) => !OPTIONS.has(name));
  if (unknown) {
    error(`unknown option --${unknown} for "board"`);
    return 2;
  }
  if (positional.length > 1) {
    error('board takes at most one run ID');
    return 2;
  }
  if (flags.open && (flags.once || flags.json)) {
    error('--open cannot be used with --once or --json');
    return 2;
  }
  const showAll = flags.all === true;
  const limit = flags.limit === undefined ? (showAll ? Infinity : 20) : Number(flags.limit);
  if (flags.limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) {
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
  if (flags.open) {
    return openBoard(ctx, flags, id);
  }
  const color = process.stdout.isTTY && !process.env.NO_COLOR && process.env.TERM !== 'dumb' && process.stdout.getColorDepth();
  const now = Date.now();
  if (!flags.once && !flags.json && process.stdin.isTTY && process.stdout.isTTY) {
    return runScreen(source, { isPrivate, showAll, open: id, color });
  }
  const item = id === null ? null : source.lanes(now).find((i) => itemId(i) === id);
  if (id !== null && !item) {
    error(`run ${id} has no readable events`);
    return 1;
  }
  const { lanes, hidden } = listView(source, { now, isPrivate, showAll: showAll || flags.json === true });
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
    lines = [...headerLines(summaryView(lanes), { now, isPrivate, hidden }), ...lanes.flatMap((lane) => laneBlock(lane, { width, selected: false, frame: 0 }))];
    if (lanes.length === 0) {
      lines.push([['no workflow runs or relay jobs here', 'dim']]);
    }
  }
  info(lines.map((l) => paintLine(l, width, color)).join('\n'));
  return 0;
}
