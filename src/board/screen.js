import { detailHead, footerLine, headerLines, laneBlock, timelineLines } from './render.js';
import { paintLine } from './text.js';
import { detailView, itemId, listView, summaryView, TABS } from './view.js';

const TICK_MS = 500;
const LIST_BUDDY_HEIGHT = 24;
const DETAIL_BUDDY_HEIGHT = 30;
const ENTER = '\u001b[?1049h\u001b[?25l';
const EXIT = '\u001b[?25h\u001b[?1049l';
const KEY_PARTS = /\u001b\[[0-9;]*[A-Za-z~]|[\s\S]/g;
const TAB_NAMES = Object.keys(TABS);
const KEYS = {
  '\u001b[A': 'up', k: 'up', '\u001b[B': 'down', j: 'down', '\u001b[C': 'right', '\t': 'right', '\u001b[D': 'left',
  '\u001b[5~': 'pageup', '\u001b[6~': 'pagedown', '\r': 'open', '\n': 'open', '\u001b': 'back', '\u007f': 'back', '\b': 'back', q: 'quit', '\u0003': 'quit',
};

export function newUi(open = null) {
  return { tab: 'all', selected: open, open, scroll: null, frame: 0 };
}

export function pressKey(ui, key, { ids, page, timelineLength }) {
  const name = KEYS[key];
  if (name === 'quit') {
    return false;
  }
  if (ui.open !== null) {
    const last = Math.max(0, timelineLength - page);
    const from = ui.scroll === null ? last : ui.scroll;
    const step = { up: -1, down: 1, pageup: -page, pagedown: page }[name];
    if (name === 'back' || name === 'left') {
      ui.open = null;
      ui.scroll = null;
    } else if (step) {
      const next = Math.max(0, Math.min(last, from + step));
      ui.scroll = next === last ? null : next;
    }
    return true;
  }
  const at = Math.max(0, ids.indexOf(ui.selected));
  const step = { up: -1, down: 1, pageup: -5, pagedown: 5 }[name];
  if (step && ids.length > 0) {
    ui.selected = ids[Math.max(0, Math.min(ids.length - 1, at + step))];
  } else if (name === 'right' || name === 'left') {
    const n = TAB_NAMES.length;
    ui.tab = TAB_NAMES[(TAB_NAMES.indexOf(ui.tab) + (name === 'right' ? 1 : n - 1)) % n];
  } else if (name === 'open' && ids.length > 0) {
    ui.open = ids[at];
    ui.selected = ids[at];
    ui.scroll = null;
  }
  return true;
}

export function listFrame(source, ui, { width, height, now, isPrivate, showAll = false, buddy = false }) {
  const { lanes: all, hidden } = listView(source, { now, isPrivate, showAll });
  const lanes = all.filter(TABS[ui.tab]);
  const ids = lanes.map((l) => l.id);
  const selected = ids.includes(ui.selected) ? ui.selected : ids[0];
  const head = headerLines(summaryView(all), { now, isPrivate, hidden, tabs: TAB_NAMES, tab: ui.tab });
  const blocks = lanes.map((lane) => laneBlock(lane, { width, selected: lane.id === selected, frame: ui.frame, buddy: buddy && height >= LIST_BUDDY_HEIGHT }));
  const room = Math.max(1, height - head.length - 1);
  const index = Math.max(0, ids.indexOf(selected));
  let first = index;
  let used = blocks[index] ? blocks[index].length : 0;
  while (first > 0 && used + blocks[first - 1].length <= room) {
    first -= 1;
    used += blocks[first].length;
  }
  const body = blocks.slice(first).flat().slice(0, room);
  if (lanes.length === 0) {
    body.push([['  no workflow runs or relay jobs here', 'dim']]);
  }
  while (body.length < room) {
    body.push([]);
  }
  return { lines: [...head, ...body, footerLine('up/down select   enter details   left/right tab   q quit')], ids, page: room, timelineLength: 0 };
}

export function detailFrame(source, ui, { width, height, now, isPrivate, showAll = false, buddy = false }) {
  const item = source.lanes(now).find((i) => itemId(i) === ui.open);
  if (!item) {
    ui.open = null;
    ui.scroll = null;
    return listFrame(source, ui, { width, height, now, isPrivate, showAll, buddy });
  }
  const detail = detailView(item, source.timeline(ui.open), { now, isPrivate });
  const head = detailHead(detail, { width, frame: ui.frame, buddy: buddy && height >= DETAIL_BUDDY_HEIGHT });
  const timeline = timelineLines(detail);
  const room = Math.max(1, height - head.length - 1);
  const last = Math.max(0, timeline.length - room);
  const from = ui.scroll === null ? last : Math.min(ui.scroll, last);
  const body = timeline.slice(from, from + room);
  while (body.length < room) {
    body.push([]);
  }
  const place = timeline.length === 0 ? 'nothing yet' : `${from + 1}-${Math.min(timeline.length, from + room)} of ${timeline.length}`;
  return { lines: [...head, ...body, footerLine(`${place}   up/down scroll   esc back   q quit`)], ids: [ui.open], page: room, timelineLength: timeline.length };
}

export function runScreen(source, { isPrivate, showAll = false, open, color, input = process.stdin, output = process.stdout }) {
  const ui = newUi(open);
  let shown = { ids: [], page: 1, timelineLength: 0 };
  return new Promise((resolve, reject) => {
    let timer = null;
    let ended = false;
    const finish = (err) => {
      if (ended) {
        return;
      }
      ended = true;
      clearInterval(timer);
      input.removeListener('data', onData);
      output.removeListener('resize', draw);
      for (const name of ['SIGINT', 'SIGTERM']) {
        process.removeListener(name, onSignal);
      }
      input.setRawMode(false);
      input.pause();
      output.write(EXIT);
      if (err) {
        reject(err);
      } else {
        resolve(0);
      }
    };
    const onSignal = () => finish();
    const guard = (fn) => (...args) => {
      try {
        fn(...args);
      } catch (err) {
        finish(err);
      }
    };
    const draw = guard(() => {
      const width = Math.max(20, (output.columns || 80) - 1);
      const height = Math.max(8, output.rows || 24);
      const size = { width, height, now: Date.now(), isPrivate, showAll, buddy: color >= 8 };
      shown = ui.open === null ? listFrame(source, ui, size) : detailFrame(source, ui, size);
      output.write(`\u001b[H${shown.lines.slice(0, height).map((l) => `${paintLine(l, width, color)}\u001b[K`).join('\r\n')}\u001b[J`);
    });
    const onData = guard((chunk) => {
      for (const key of chunk.match(KEY_PARTS) || []) {
        if (!pressKey(ui, key, shown)) {
          finish();
          return;
        }
      }
      draw();
    });
    const tick = guard(() => {
      ui.frame += 1;
      source.poll();
      draw();
    });
    output.write(ENTER);
    input.setRawMode(true);
    input.setEncoding('utf8');
    input.resume();
    input.on('data', onData);
    output.on('resize', draw);
    for (const name of ['SIGINT', 'SIGTERM']) {
      process.on(name, onSignal);
    }
    draw();
    timer = setInterval(tick, TICK_MS);
  });
}
