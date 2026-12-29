import { buddyLines } from './buddy.js';
import { RULES, STATIONS } from './rules.js';
import { clock, dayClock, duration, money, pad, wrapLine } from './text.js';

const LOOK = {
  waiting: { word: 'waiting', style: 'dim', bulb: ' \u2810\u2812\u2802', mini: '\u2812' },
  running: { word: 'running', style: 'yellow', bulb: ' \u28be\u28ff\u2877', mini: '\u28be\u28ff\u2877' },
  done: { word: 'done', style: 'green', bulb: ' \u28be\u28ff\u2877', mini: '\u28ff' },
  redo: { word: 'redo', style: 'magenta', bulb: ' \u28ba\u28ed\u2857', mini: '\u28ed' },
  blocked: { word: 'blocked', style: 'red', bulb: ' \u28ba\u28c9\u2857', mini: '\u28c9' },
  failed: { word: 'failed', style: 'red', bulb: ' \u2895\u28bf\u286a', mini: '\u2895' },
  interrupted: { word: 'stopped', style: 'red', bulb: ' \u28ba\u28c9\u2857', mini: '\u28c9' },
  cancelled: { word: 'cancelled', style: 'dim', bulb: ' \u28ba\u28c9\u2857', mini: '\u28c9' },
};
const PULSE = [' \u28be\u28ff\u2877', ' \u2810\u28ff\u2802'];
const WIRE = '\u2809\u2812\u2824\u2824\u2812\u2809';
const STATUS_STYLE = { RUNNING: 'yellow', PLANNING: 'yellow', SUCCEEDED: 'green', PLANNED: 'cyan', 'NOT WATCHED': 'dim' };
const ALERT_TEXT = { 'loop-risk': 'same failure repeats', slow: 'slow AI call', 'owner-lost': 'process is gone', 'check-planning': 'planning for over 30m, check it', unreadable: 'records cannot be read' };
const TOOL_STYLE = { ok: 'green', ended: null, failed: 'red', running: 'yellow', 'no-result': 'dim' };
export const BUDDY_MIN_WIDTH = 70;
const MIN_COLUMN = 11;
const MAX_COLUMN = 18;

function columnWidth(width) {
  return Math.max(MIN_COLUMN, Math.min(MAX_COLUMN, Math.floor((width - 4) / STATIONS.length)));
}

export function lightLines(lane, width, frame, buddy = false) {
  const col = columnWidth(width);
  const wire = Array.from({ length: col * STATIONS.length }, (_, i) => WIRE[i % WIRE.length]).join('');
  const cells = (fn) => [['    ', null], ...STATIONS.map((name) => {
    const s = lane.stations[name];
    const [text, style] = fn(s, name);
    return [pad(text, col), style];
  })];
  const { actor } = lane;
  return [
    ...(buddy && actor && width >= BUDDY_MIN_WIDTH ? buddyLines(actor, { width, left: 4 + STATIONS.indexOf(actor.station) * col, frame }) : []),
    [['    ', null], [wire, 'dim']],
    cells((s) => [s.state === 'running' ? PULSE[frame % PULSE.length] : LOOK[s.state].bulb, LOOK[s.state].style]),
    cells((s, name) => [name, s.state === 'waiting' ? 'dim' : 'bold']),
    cells((s) => [s.state === 'waiting' ? '-' : LOOK[s.state].word, LOOK[s.state].style]),
    cells((s) => [s.dwellMs > 0 ? duration(s.dwellMs) : '', LOOK[s.state].style]),
    ...(lane.rework > 0 ? [cells((s) => [s.rework > 0 ? `loop x${s.rework}` : '', 'magenta'])] : []),
  ];
}

function relayLines(lane, width, frame, buddy) {
  const lines = buddy && lane.actor && width >= BUDDY_MIN_WIDTH ? buddyLines(lane.actor, { width, left: 4, frame }) : [];
  if (lane.status === 'NOT WATCHED') {
    lines.push(...wrapLine([[`    no news since ${clock(lane.updatedAt)}: nobody waits for it on this PC, or the connection is down`, 'dim']], width));
  }
  if (lane.title) {
    lines.push([['    prompt ', 'dim'], [lane.title, null]]);
  }
  if (lane.lastMessage) {
    lines.push([['    codex says ', 'dim'], [lane.lastMessage, null]]);
  }
  return lines;
}

function bodyLines(lane, width, frame, buddy) {
  return (lane.kind === 'relay' ? relayLines : lightLines)(lane, width, frame, buddy);
}

function headLine(lane, selected, isShort) {
  const statusStyle = STATUS_STYLE[lane.status] || 'red';
  const segments = [[selected ? '> ' : '  ', 'cyan'], [lane.kind === 'relay' ? lane.id : lane.id.slice(0, 8), selected ? 'bold' : null], ['  ', null], [pad(lane.status, 12), statusStyle]];
  if (lane.kind === 'relay') {
    segments.push([` relay to ${lane.agent}${lane.pc ? ` on ${lane.pc}` : ''}${lane.write ? ', may edit' : ''} `, 'cyan']);
  } else if (isShort) {
    segments.push(...STATIONS.flatMap((name) => [[LOOK[lane.stations[name].state].mini, LOOK[lane.stations[name].state].style], [' ', null]]));
  }
  segments.push([` ${dayClock(lane.createdAt)} `, 'dim'], [` ${pad(duration(lane.totalMs || null), 7)}`, null]);
  if (lane.reason) {
    segments.push([`  ${lane.reason}`, 'red']);
  }
  for (const alert of lane.alerts) {
    segments.push([`  ! ${ALERT_TEXT[alert]}`, 'red']);
  }
  if (lane.rework > 0) {
    segments.push([`  loop x${lane.rework}`, 'magenta']);
  }
  if (lane.steps.total > 0) {
    segments.push([`  steps ${lane.steps.done}/${lane.steps.total}`, 'dim']);
  }
  segments.push([lane.usage.costUsd === null ? '' : `  ${money(lane.usage.costUsd)}`, null]);
  return segments;
}

function toolLabel(tool) {
  const detail = tool.name ? `${tool.name}${tool.summary ? ` ${tool.summary}` : ''}` : '';
  return { kind: tool.kind, detail };
}

export function laneBlock(lane, { width, selected, frame, buddy = false }) {
  const open = selected || lane.status === 'RUNNING' || lane.status === 'PLANNING';
  if (!open) {
    return wrapLine(headLine(lane, false, true), width);
  }
  const lines = [...wrapLine(headLine(lane, selected, false), width), ...bodyLines(lane, width, frame, buddy && selected)];
  if (lane.lastTool) {
    const { kind, detail } = toolLabel(lane.lastTool);
    lines.push([['    last tool ', 'dim'], [kind, 'cyan'], [` ${lane.lastTool.status} at ${clock(lane.lastTool.at)} ${detail}`, null]]);
  }
  lines.push([]);
  return lines;
}

export function headerLines(summary, { now, isPrivate, hidden = 0, tabs = null, tab = null }) {
  const { usage } = summary;
  const lines = [[['agent-layers board', 'bold'], [`  ${isPrivate ? 'private: tool names and masked details are shown' : 'public: names, commands and paths are hidden'}`, isPrivate ? 'yellow' : 'dim'], [`  ${clock(new Date(now).toISOString())}`, 'dim']]];
  lines.push([
    ['running ', 'dim'], [String(summary.running), 'yellow'],
    ['   alerts ', 'dim'], [String(summary.alerts), summary.alerts > 0 ? 'red' : null],
    ['   loops ', 'dim'], [String(summary.rework), summary.rework > 0 ? 'magenta' : null],
    ['   stopped ', 'dim'], [String(summary.stopped), null],
    ['   failed ', 'dim'], [String(summary.failed), summary.failed > 0 ? 'red' : null],
    ['   cost ', 'dim'], [money(usage.costUsd), null], [` (${usage.costReported}/${usage.calls} calls report it)`, 'dim'],
  ]);
  if (hidden > 0) {
    lines.push([['hidden ', 'dim'], [String(hidden), null], [`  no update for ${RULES.hideAfterHours}h, add --all to show`, 'dim']]);
  }
  if (tabs) {
    lines.push(tabs.flatMap((name) => [[` ${name} `, name === tab ? 'select' : null], [' ', null]]));
  }
  lines.push([]);
  return lines;
}

function callLine(call) {
  const failed = (call.tools || []).filter((t) => t.status === 'failed').length;
  const tools = call.tools === null ? 'no tool records' : `tools ${call.tools.length}${failed > 0 ? ` (${failed} failed)` : ''}`;
  const style = { done: 'green', failed: 'red', running: 'yellow', 'no-result': 'red' }[call.status];
  const names = [call.kind, call.stepId ? `step ${call.stepId}` : null, call.agentName].filter(Boolean).join(' ');
  return [
    [`${clock(call.startedAt)}  `, 'dim'], [pad(call.station, 8), 'bold'], [`${call.agent} try ${call.attempt ?? '-'}  `, null],
    [call.status, style], [` ${duration(call.durationMs)}`, null],
    [call.result && call.result !== 'completed' ? `  ${call.result}` : '', 'magenta'],
    [call.usage && call.usage.costUsd !== null ? `  ${money(call.usage.costUsd)}` : '', null],
    [`  ${tools}`, 'dim'],
    [names ? `  ${names}` : '', 'dim'],
  ];
}

function toolLine(tool) {
  const { kind, detail } = toolLabel(tool);
  return [
    [`${clock(tool.at)}    `, 'dim'], [tool.sub ? `  ${pad(tool.sub, 7)}` : '', 'cyan'], [pad(kind, 9), null],
    [pad(tool.status, 10), TOOL_STYLE[tool.status]], [pad(duration(tool.durationMs), 8), null], [detail, 'dim'],
  ];
}

export function timelineLines(detail) {
  const items = [];
  detail.calls.forEach((call, i) => {
    items.push({ at: call.startedAt ?? '', order: i, lines: [callLine(call), ...(call.tools || []).map(toolLine)] });
  });
  detail.checks.forEach((check, i) => {
    const text = check.failed > 0 ? `${check.failed} of ${check.total} failed` : `${check.total} passed`;
    items.push({ at: check.at, order: i, lines: [[[`${clock(check.at)}  `, 'dim'], [pad('check', 8), 'bold'], [text, check.failed > 0 ? 'red' : 'green'], [check.names && check.names.length > 0 ? `  ${check.names.join(', ')}` : '', 'dim']]] });
  });
  detail.messages.forEach((message) => {
    items.push({ at: message.at, order: message.n, lines: [[[`${clock(message.at)}    `, 'dim'], [pad('says', 9), 'bold'], [message.text ?? '(hidden)', message.text === null ? 'dim' : null]]] });
  });
  if (detail.kind === 'relay') {
    items.push(...detail.outsideTools.map((tool) => ({ at: tool.at, order: tool.n, lines: [toolLine(tool)] })));
  }
  items.sort((a, b) => (detail.kind === 'relay' ? a.order - b.order : 0) || a.at.localeCompare(b.at) || a.order - b.order);
  const lines = items.flatMap((item) => item.lines);
  if (detail.kind !== 'relay' && detail.outsideTools.length > 0) {
    lines.push([['tools outside any recorded call', 'dim']], ...detail.outsideTools.map(toolLine));
  }
  return lines;
}

function toolNote(detail) {
  if (detail.kind === 'relay') {
    return `tool calls: reported by the other PC while this PC waits for the job${detail.toolRowsUnreadable > 0 ? `, ${detail.toolRowsUnreadable} rows unreadable` : ''}`;
  }
  if (detail.toolSource === 'hook') {
    return `tool calls: recorded by the board hook${detail.toolRowsUnreadable > 0 ? `, ${detail.toolRowsUnreadable} rows unreadable` : ''}`;
  }
  if (detail.toolSource === 'claude-session') {
    return 'tool calls: read from the session logs Claude Code keeps on this PC';
  }
  return 'tool calls: none recorded for this run. Only Claude Code and Codex calls are recorded, unless --no-board is given';
}

export function commandLines(lane) {
  if (lane.kind === 'plan') {
    return [];
  }
  const line = (text) => [[`  agent-layers ${lane.kind === 'relay' ? 'relay' : 'workflow'} `, 'dim'], [text, 'cyan']];
  if (lane.kind === 'relay') {
    const isOpen = ['RUNNING', 'NOT WATCHED'].includes(lane.status);
    return [line(`result ${lane.id}`), line(`${isOpen ? 'cancel' : 'clean'} ${lane.id}`)];
  }
  const lines = [line(`report ${lane.id}`)];
  if (lane.status === 'RUNNING') {
    lines.push(line(`cancel ${lane.id}`));
  }
  if (lane.status === 'LOST' || lane.status === 'INTERRUPTED' || lane.status === 'BLOCKED') {
    const add = { maxAgentCalls: ' --add-agent-calls <n>', runTimeoutSeconds: ' --add-seconds <n>' }[lane.reason] || '';
    lines.push(line(`resume ${lane.id}${add}`), [['    check the report first; resume calls the AI again', 'dim']]);
  }
  return lines;
}

export function detailHead(detail, { width, frame, buddy = false }) {
  const lines = [...wrapLine(headLine(detail, true, false), width), ...bodyLines(detail, width, frame, buddy), []];
  if (detail.lastError) {
    lines.push(...wrapLine([['  last error ', 'red'], [detail.lastError, null]], width));
  }
  lines.push(...[...commandLines(detail), [[`  ${toolNote(detail)}`, 'dim']]].flatMap((line) => wrapLine(line, width)), []);
  return lines;
}

export function footerLine(text) {
  return [[text, 'dim']];
}
