import { printable } from '../util/log.js';

const WIDE = /[\u1100-\u115f\u2e80-\u303e\u3041-\u33ff\u3400-\u4dbf\u4e00-\u9fff\ua000-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]|[\u{1f300}-\u{1f64f}\u{1f900}-\u{1f9ff}\u{20000}-\u{3fffd}]/u;
const ZERO = /[\u0300-\u036f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufe00-\ufe0f\ufeff]/;
const CODES = { bold: '1', dim: '90', red: '91', green: '92', yellow: '93', blue: '94', magenta: '95', cyan: '96', select: '30;106' };

export function clean(text) {
  return printable(String(text)).replace(/[\n\t]/g, ' ').replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '');
}

function colorCode(hex, base, depth) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  if (depth >= 24) {
    return `${base};2;${r};${g};${b}`;
  }
  const level = (v) => (v < 48 ? 0 : v < 115 ? 1 : Math.floor((v - 35) / 40));
  return `${base};5;${16 + 36 * level(r) + 6 * level(g) + level(b)}`;
}

function styleCode(style, depth) {
  if (typeof style === 'string') {
    return CODES[style];
  }
  return [colorCode(style.fg, 38, depth), ...(style.bg ? [colorCode(style.bg, 48, depth)] : [])].join(';');
}

function charWidth(ch) {
  return ZERO.test(ch) ? 0 : WIDE.test(ch) ? 2 : 1;
}

export function textWidth(text) {
  let n = 0;
  for (const ch of text) {
    n += charWidth(ch);
  }
  return n;
}

export function clip(text, width) {
  let n = 0;
  let out = '';
  for (const ch of text) {
    n += charWidth(ch);
    if (n > width) {
      return out;
    }
    out += ch;
  }
  return out;
}

export function pad(text, width) {
  const s = clip(text, width);
  return s + ' '.repeat(width - textWidth(s));
}

export function wrapLine(segments, width, indent = 4) {
  const lines = [[]];
  let left = width;
  for (const [raw, style] of segments) {
    let text = clean(raw);
    while (textWidth(text) > left) {
      const part = clip(text, left);
      if (part === '' && left === width - indent) {
        break;
      }
      lines[lines.length - 1].push([part, style]);
      lines.push([[' '.repeat(indent), null]]);
      text = text.slice(part.length);
      left = width - indent;
    }
    lines[lines.length - 1].push([text, style]);
    left -= textWidth(text);
  }
  return lines;
}

export function paintLine(segments, width, color) {
  let left = width;
  let out = '';
  for (const [raw, style] of segments) {
    const text = clip(clean(raw), left);
    left -= textWidth(text);
    if (text === '') {
      continue;
    }
    out += color && style ? `\u001b[${styleCode(style, color)}m${text}\u001b[0m` : text;
  }
  return out;
}

export function duration(ms) {
  if (ms === null || ms === undefined) {
    return '-';
  }
  if (ms < 1000) {
    return `${Math.round(ms)}ms`;
  }
  const s = Math.floor(ms / 1000);
  if (s < 60) {
    return `${s}s`;
  }
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m${String(s % 60).padStart(2, '0')}s` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`;
}

export function clock(iso) {
  if (!iso) {
    return '--:--:--';
  }
  const d = new Date(iso);
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':');
}

export function dayClock(iso) {
  if (!iso) {
    return '--:--'.padStart(11);
  }
  const d = new Date(iso);
  const [month, day, hour, minute] = [d.getMonth() + 1, d.getDate(), d.getHours(), d.getMinutes()].map((n) => String(n).padStart(2, '0'));
  return `${month}-${day} ${hour}:${minute}`;
}

export function money(usd) {
  return usd === null ? '-' : `$${usd.toFixed(2)}`;
}
