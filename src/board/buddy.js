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
const PROPS = {
  read: ['ppp.ppp', 'pwwpwwp', 'pwwpwwp', 'pwwpwwp', 'ppppppp'],
  edit: ['.....rr', '....yyr', '...yyy.', '..yyy..', '.wyy...', '.gw....'],
  search: ['.ggg...', 'giiig..', 'giiig..', '.ggg...', '....g..', '.....gg'],
  run: ['ggggggg', 'gsssssg', 'gscsssg', 'gsscssg', 'gscsccg', 'ggggggg'],
  check: ['......a', '.....aa', 'a...aa.', 'aa.aa..', '.aaa...', '..a....'],
  stop: ['..aa...', '..aa...', '..aa...', '..aa...', '.......', '..aa...'],
};
const PROP_COLORS = { p: '#7aa2d6', w: '#f4ead9', r: '#e58a8a', y: '#e8c15a', g: '#aeb6c2', i: '#4f7ea8', s: '#14181f', c: '#7ee2a8', a: '#aeb6c2' };
const LOOKS = {
  read: ['reading', 'read'], edit: ['editing', 'edit'], search: ['searching', 'search'], run: ['running a command', 'run'],
  delegate: ['asking a helper', 'think'], other: ['using a tool', 'think'], think: ['thinking', 'think'], work: ['working', 'think'],
  setup: ['setting up', 'run'], check: ['running checks', 'check'], done: ['all done', 'check'], stop: ['stopped', 'stop'], ready: ['ready', null],
};
const ACCENT = { done: '#56d364', stop: '#ff7b72' };
const BODY_WIDTH = 15;
const PROP_WIDTH = 7;
const GAP = 2;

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

function propPixels(action, frame) {
  const name = LOOKS[action][1];
  const rows = Array.from({ length: 12 }, () => Array(PROP_WIDTH).fill('.'));
  if (name === null) {
    return rows;
  }
  const part = name === 'think' ? ['a..a..a'.slice(0, 1 + (frame % 3) * 3)] : PROPS[name];
  const lift = ['read', 'edit', 'search'].includes(name) ? frame % 2 : 0;
  overlay(rows, part, 0, (name === 'think' ? 5 : 3) + lift);
  return rows;
}

export function buddyLines(actor, { width, left, frame }) {
  const look = MAKERS[actor.maker];
  const [text] = LOOKS[actor.action];
  const textWidth = Math.max(look.name.length, text.length);
  const flip = left + BODY_WIDTH + PROP_WIDTH + textWidth + GAP * 2 > width;
  const x = Math.min(left, width - BODY_WIDTH);
  const body = bodyPixels(actor.maker, actor.action, frame);
  const prop = propPixels(actor.action, frame);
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
    const start = flip ? x - GAP * 2 - PROP_WIDTH - textWidth : x;
    lines.push(flip
      ? [[' '.repeat(start), null], [label[0].padStart(textWidth), label[1]], [' '.repeat(GAP), null], ...cells]
      : [[' '.repeat(start), null], ...cells, [' '.repeat(GAP), null], label]);
  }
  return lines;
}
