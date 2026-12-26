import fs from 'node:fs';
import path from 'node:path';
import { maskText } from '../board/tool-row.js';
import { readText } from '../util/fsx.js';
import { warn } from '../util/log.js';

const TEXT_FIELDS = ['summary', 'text'];
const MAX_TEXT = 500;

export function progressFile(jobsDir, id) {
  return path.join(jobsDir, `${id}.progress.jsonl`);
}

function readRows(text) {
  return text.split('\n').filter(Boolean).flatMap((line) => {
    try {
      return [JSON.parse(line)];
    } catch {
      return [];
    }
  });
}

export function openProgress(jobsDir, { id, sentAt }) {
  const file = progressFile(jobsDir, id);
  const text = readText(file)?.text || '';
  const stored = readRows(text);
  const seen = { last: Math.max(0, ...stored.map((row) => row.n || 0)), started: stored.length > 0, end: stored.filter((row) => row.phase === 'end').pop()?.state };
  let broken = false;
  const write = (fn) => {
    if (broken) {
      return;
    }
    try {
      fn();
    } catch (err) {
      broken = true;
      if (err.code === 'ENOENT') {
        return;
      }
      warn(`the board cannot show this job, because its progress was not saved: ${err.message}`);
    }
  };
  let gap = text === '' || text.endsWith('\n') ? '' : '\n';
  const append = (row, flag = fs.constants.O_WRONLY | fs.constants.O_APPEND) => write(() => {
    fs.writeFileSync(file, `${gap}${JSON.stringify(row)}\n`, { mode: 0o600, flag });
    gap = '';
  });
  const accepted = () => {
    if (!seen.started && fs.existsSync(path.join(jobsDir, `${id}.json`))) {
      append({ phase: 'accepted', at: Date.parse(sentAt) }, 'a');
      seen.started = true;
    }
  };
  return {
    get last() {
      return seen.last;
    },
    accepted,
    beat() {
      write(() => fs.utimesSync(file, new Date(), new Date()));
    },
    add({ age, ...row }) {
      if (row.n <= seen.last) {
        return null;
      }
      seen.last = row.n;
      const shown = { ...row, at: Date.now() - age };
      for (const name of TEXT_FIELDS) {
        if (shown[name]) {
          shown[name] = maskText(shown[name]).slice(0, MAX_TEXT);
        }
      }
      append(shown);
      return shown;
    },
    end(view) {
      if (seen.end && gap) {
        write(() => fs.writeFileSync(file, gap, { flag: fs.constants.O_WRONLY | fs.constants.O_APPEND }));
        gap = '';
      }
      if (view.state === 'running' || view.state === seen.end || (seen.end && seen.end !== 'lost')) {
        return;
      }
      accepted();
      append({ phase: 'end', at: Date.now(), state: view.state, seconds: view.seconds ?? null, outputTokens: Number.isFinite(view.usage?.output_tokens) ? view.usage.output_tokens : null });
      seen.end = view.state;
    },
  };
}
