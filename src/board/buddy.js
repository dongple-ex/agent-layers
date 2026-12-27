import path from 'node:path';

const MAKERS = {
  claude: {
    name: 'Claudeman',
    colors: { B: '#d97757', E: '#1c1c1c', M: '#fff4ec' },
    art: ['...............', '..BBBBBBBBBBB..', '..BBBBBBBBBBB..', '..BBEBBBBBEBB..', 'BBBBEBBBBBEBBBB', 'BBBBBBBBBMBBBBB', '..BBBBBMBMBMB..', '..BBBBBBMMMBB..', '..BBBBBMBMBMB..', '..BBBBBBBMBBB..', '...B.B...B.B...', '...B.B...B.B...'],
    step: { 4: '..BBEBBBBBEBB..', 6: 'BBBBBBBMBMBMBBB', 11: '...B.....B.....' },
    shut: { 3: '..BBBBBBBBBBB..' },
    done: { 2: 'BBBBBBBBBBBBBBB', 3: 'BBBBEBBBBBEBBBB', 4: '..BBEBBBBBEBB..', 5: '..BBBBBBBMBBB..' },
  },
  codex: {
    name: 'Codexman',
    colors: { C: '#8fb0ff', B: '#5f86f5', S: '#1d2658', E: '#7df3ff' },
    art: ['....CCC.CCC....', '..CCCCCCCCCCC..', '.CBBBBBBBBBBBC.', 'BBBSSSSSSSSSBBB', 'BBBSESSSSSSSBBB', 'BBBSSESSSSSSBBB', 'BBBSESSEEESSBBB', '.BBSSSSSSSSSBB.', '..BBBBBBBBBBB..', '..B.BBBBBBB.B..', '..B.BBBBBBB.B..', '....BB...BB....'],
    step: { 9: '.BB.BBBBBBB.BB.', 10: '....BBBBBBB....', 11: '.....BB.BB.....' },
    shut: { 4: 'BBBSSSSSSSSSBBB', 5: 'BBBSEESSSEESBBB', 6: 'BBBSSSSSSSSSBBB' },
    done: { 8: 'B.BBBBBBBBBBB.B', 9: '.BB.BBBBBBB.BB.', 10: '....BBBBBBB....' },
  },
  grok: {
    name: 'Grokman',
    colors: { B: '#c8642c', K: '#5b3326', W: '#ffe9d2', E: '#1c1c1c', H: '#d6404a', M: '#ffffff' },
    art: ['.KKK.......KKK.', '.KWKBBBBBBBKWK.', '..BBBBBBBBBBB..', '.BBWWBBBBBWWBB.', '.BBBEBBBBBEBBB.', '.WWBEBWWWBEBWW.', '.WWWBWWKWWBWWW.', '..BBBWWWWWBBB..', '...HHHHHMHHH...', '..BHHHHMHHHHB..', '..BHHHMHHHHHB..', '....KK...KK....'],
    step: { 9: '.BBHHHHMHHHHBB.', 10: '...HHHMHHHHH...', 11: '.....KK.KK.....' },
    shut: { 4: '.BBBBBBBBBBBBB.' },
    done: { 7: 'B.BBBWWWWWBBB.B', 8: '.BBHHHHHMHHHBB.', 9: '...HHHHMHHHH...', 10: '...HHHMHHHHH...' },
  },
  gemini: {
    name: 'Geminiman',
    colors: { B: '#35a7f5', D: '#7d86f2', E: '#10203f', M: '#ffffff', L: '#b9d3ff' },
    art: ['...............', '...BBBBBBBBB...', '..BBBBBBBBBBB..', '..BBEBBBBBEBB..', '..BBEBBBBBEBB..', '..BBBBBBBBBBB..', '.BBBBBBMBBBBBB.', 'B.BBBBLMLBBBB.B', '..DDDMMMMMDDD..', '..DDDDLMLDDDD..', '...DDDDMDDDD...', '...DD.....DD...'],
    step: { 6: 'BBBBBBBMBBBBBBB', 7: '..BBBBLMLBBBB..', 11: '....DD...DD....' },
    shut: { 3: '..BBBBBBBBBBB..' },
    done: { 4: 'B.BBEBBBBBEBB.B', 5: '.BBBBBBBBBBBBB.', 6: '..BBBBBMBBBBB..', 7: '..BBBBLMLBBBB..' },
  },
  ai: {
    name: 'AI',
    colors: { B: '#9b8cf0', E: '#1c1633' },
    art: ['...............', '....BBBBBBB....', '..BBBBBBBBBBB..', '..BBBBBBBBBBB..', '.BBBEBBBBBEBBB.', '.BBBEBBBBBEBBB.', '.BBBBBBBBBBBBB.', '.BBBBBBBBBBBBB.', '.BBBBBBBBBBBBB.', '.BBBBBBBBBBBBB.', '.BBBBBBBBBBBBB.', '.BB..BBB..BBB..'],
    step: { 11: '..BBB..BBB..BB.' },
    shut: { 4: '.BBBBBBBBBBBBB.' },
    done: { 3: 'B.BBBBBBBBBBB.B' },
  },
  bot: {
    name: 'Checkbot',
    colors: { B: '#6fae8f', C: '#b7e4cd', S: '#16332a', E: '#b7ffd9', M: '#ffffff' },
    art: ['.......C.......', '..BBBBBBBBBBB..', '..BSSSSSSSSSB..', '..BSSESSSESSB..', '..BSSESSSESSB..', '..BSSSSSSSSSB..', '..BBBBBBBBBBB..', '....BBBBBMB....', '..BBBMBBMBBBB..', '..B.BBMMBBB.B..', '....BBBBBBB....', '....BB...BB....'],
    step: { 8: '.BBBBMBBMBBBBB.', 9: '....BBMMBBB....', 11: '.....BB.BB.....' },
    shut: { 3: '..BSSSSSSSSSB..' },
    done: { 6: 'B.BBBBBBBBBBB.B', 7: '.BBBBBBBBMBBBB.', 8: '....BMBBMBB....', 9: '....BBMMBBB....' },
  },
};
const MODEL_MAKER = [[/^(claude|opus|sonnet|haiku|fable)/i, 'claude'], [/^(gpt|codex|o\d)/i, 'codex'], [/^grok/i, 'grok'], [/^gemini/i, 'gemini']];
const COMMAND_MAKER = [[/^claude\b/i, 'claude'], [/^codex\b/i, 'codex'], [/^grok\b/i, 'grok'], [/^(gemini|agy)\b/i, 'gemini']];
const AGENT_MAKER = { claude: 'claude', codex: 'codex', grok: 'grok', gemini: 'gemini', antigravity: 'gemini' };
const PROPS = {
  check: ['......a', '.....aa', 'a...aa.', 'aa.aa..', '.aaa...', '..a....'],
  stop: ['..aa...', '..aa...', '..aa...', '..aa...', '.......', '..aa...'],
};
const PROP_COLORS = { y: '#ffd95a', m: '#4df0c6', t: '#27b8c0', g: '#aeb6c2', s: '#14181f', a: '#aeb6c2' };
const EDIT_LETTERS = [
  ['mmm', 'm..', 'mmm', 't..', 'ttt'],
  ['mmy.', 'm..y', 'm..y', 't..t', 'ttt.'],
  ['yyy', '.y.', '.y.', '.t.', 'ttt'],
  ['yyy', '.y.', '.y.', '.t.', '.t.'],
];
const EDIT_TYPED = [0, 1, 2, 3, 4, 3, 2, 1];
const EMPTY_CURSOR = ['ttt', 'tmt', 'tmt', 'tmt', 'tmt', 'tmt', 'ttt'];
const READ_LINES = [16, 12, 16, 9];
const LENS = ['.yyy.', 'y...y', 'y...y', 'y...y', '.yyy.'];
const LENS_AT = [0, 3, 6, 9, 11, 9, 6, 3];
const SEARCH_LINES = ['ttt.tt.tttt.ttt.tt', 'tt.tttt.tt.ttt.ttt'];
const OUTPUT_LINES = [9, 5, 8, 3, 7, 4, 9, 6];
const LOOKS = {
  read: ['reading', null], edit: ['editing', null], search: ['searching', null], run: ['running a command', null],
  delegate: ['asking a helper', 'think'], other: ['using a tool', 'think'], think: ['thinking', 'think'], work: ['working', 'think'],
  setup: ['setting up', null], check: ['running checks', 'check'], done: ['all done', 'check'], stop: ['stopped', 'stop'], ready: ['ready', null],
};
const ACCENT = { done: '#56d364', stop: '#ff7b72' };
const BODY_WIDTH = 15;
const PROP_WIDTH = 7;
const WIDE_WIDTH = 18;
const GAP = 2;

export function makerOfAgent(id) {
  return Object.prototype.hasOwnProperty.call(AGENT_MAKER, id) ? AGENT_MAKER[id] : 'ai';
}

export function makerOf(agent) {
  if (!agent) {
    return 'ai';
  }
  const find = (table, text) => table.find(([pattern]) => pattern.test(text))?.[1];
  const words = [agent.command, ...(agent.args || []).slice(0, 2)].map((w) => path.win32.basename(String(w || '')));
  return find(MODEL_MAKER, String(agent.model || '')) || words.map((w) => find(COMMAND_MAKER, w)).find(Boolean) || 'ai';
}

function overlay(rows, part, x, y) {
  part.forEach((line, dy) => {
    [...line].forEach((ch, dx) => {
      if (ch !== '.') {
        rows[y + dy][x + dx] = ch;
      }
    });
  });
}

function bodyPixels(maker, action, frame) {
  const look = MAKERS[maker];
  const moving = !['done', 'stop', 'ready'].includes(action);
  const pose = action === 'done' ? look.done : moving && frame % 2 ? look.step : {};
  const shut = action === 'stop' || (moving && frame % 10 === 8) ? look.shut : {};
  return look.art.map((line, y) => [...(shut[y] || pose[y] || line)]);
}

function blank(width) {
  return Array.from({ length: 12 }, () => Array(width).fill('.'));
}

function readPixels(frame) {
  const rows = blank(WIDE_WIDTH);
  const at = frame % READ_LINES.length;
  READ_LINES.forEach((length, i) => {
    overlay(rows, [(i === at ? 'y' : i < at ? 'm' : 't').repeat(length)], 0, 3 + i * 2);
  });
  return rows;
}

function searchPixels(frame) {
  const rows = blank(WIDE_WIDTH);
  const at = LENS_AT[frame % LENS_AT.length];
  SEARCH_LINES.forEach((line, i) => {
    const seen = [...line].map((ch, x) => (ch === 't' && x > at && x < at + 4 ? 'm' : ch)).join('');
    overlay(rows, [seen], 0, 4 + i * 2);
  });
  overlay(rows, LENS, at, 3);
  overlay(rows, ['y.', '.y'], at + 4, 8);
  return rows;
}

function runPixels(frame) {
  const rows = blank(WIDE_WIDTH);
  const edge = 'g'.repeat(WIDE_WIDTH);
  overlay(rows, [edge, ...Array(7).fill(`g${'s'.repeat(WIDE_WIDTH - 2)}g`), edge], 0, 2);
  overlay(rows, ['m.', '.m', 'm.'], 2, 4);
  for (let i = 0; i < 3; i += 1) {
    const length = OUTPUT_LINES[(frame + i) % OUTPUT_LINES.length];
    overlay(rows, [i === 2 ? `${'m'.repeat(length)}y` : 't'.repeat(length)], 6, 4 + i * 2);
  }
  return rows;
}

function editPixels(frame) {
  const rows = blank(WIDE_WIDTH);
  const typed = EDIT_LETTERS.slice(0, EDIT_TYPED[frame % EDIT_TYPED.length]);
  if (typed.length === 0) {
    overlay(rows, EMPTY_CURSOR, 0, 3);
    return rows;
  }
  let x = 0;
  for (const letter of typed) {
    overlay(rows, letter, x, 4);
    x += letter[0].length + 1;
  }
  overlay(rows, Array(7).fill('y'), x, 3);
  return rows;
}

function propPixels(action, frame) {
  const draw = { read: readPixels, edit: editPixels, search: searchPixels, run: runPixels, setup: runPixels }[action];
  if (draw) {
    return draw(frame);
  }
  const name = LOOKS[action][1];
  if (name === 'think') {
    const dots = blank(WIDE_WIDTH);
    overlay(dots, ['a..a..a'.slice(0, 1 + (frame % 3) * 3)], 5, 5);
    return dots;
  }
  const rows = blank(PROP_WIDTH);
  if (name !== null) {
    overlay(rows, PROPS[name], 0, 3);
  }
  return rows;
}

export function buddyLines(actor, { width, left, frame }) {
  const look = MAKERS[actor.maker];
  const [text] = LOOKS[actor.action];
  const textWidth = Math.max(look.name.length, text.length);
  const body = bodyPixels(actor.maker, actor.action, frame);
  const prop = propPixels(actor.action, frame);
  const sideWidth = GAP * 2 + prop[0].length + textWidth;
  const overflows = left + BODY_WIDTH + sideWidth > width;
  const flip = overflows && Math.min(left, width - BODY_WIDTH) >= sideWidth;
  const x = Math.min(left, width - BODY_WIDTH - (flip ? 0 : sideWidth));
  const gap = Array(GAP).fill('.');
  const pixels = body.map((row, y) => (flip ? [...prop[y], ...gap, ...row] : [...row, ...gap, ...prop[y]]));
  const colors = { ...PROP_COLORS, a: ACCENT[actor.action] || PROP_COLORS.a, ...look.colors };
  const lines = [];
  for (let y = 0; y < pixels.length; y += 2) {
    const cells = pixels[y].map((ch, i) => {
      const [up, down] = [colors[ch], colors[pixels[y + 1][i]]];
      if (up && up === down) {
        return ['\u2588', { fg: up, bg: up }];
      }
      return up ? ['\u2580', { fg: up, bg: down }] : down ? ['\u2584', { fg: down }] : [' ', null];
    });
    const label = { 2: [look.name, 'bold'], 4: [text, 'dim'] }[y] || ['', null];
    const start = flip ? x - sideWidth : x;
    lines.push(flip
      ? [[' '.repeat(start), null], [label[0].padStart(textWidth), label[1]], [' '.repeat(GAP), null], ...cells]
      : [[' '.repeat(start), null], ...cells, [' '.repeat(GAP), null], label]);
  }
  return lines;
}
