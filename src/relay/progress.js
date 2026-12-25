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

function readRows(file) {
  return (readText(file)?.text || '').split('\n').filter(Boolean).flatMap((line) => {
    try {
      return [JSON.parse(line)];
    } catch {
      return [];
    }
  });
}

export function openProgress(jobsDir, { id, sentAt }) {
  const file = progressFile(jobsDir, id);
  const stored = readRows(file);
  const seen = { last: Math.max(0, ...stored.map((row) => row.n || 0)), started: stored.length > 0, ended: stored.some((row) => row.phase === 'end') };
  let broken = false;
  const write = (fn) => {
    if (broken) {
      return;
    }
    try {
      fn();
    } catch (err) {
      broken = true;
      warn(`the board cannot show this job, because its progress was not saved: ${err.message}`);
    }
  };
  const append = (row) => write(() => fs.appendFileSync(file, `${JSON.stringify(row)}\n`, { mode: 0o600 }));
  const accepted = () => {
    if (!seen.started) {
      append({ phase: 'accepted', at: Date.parse(sentAt) });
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
      if (view.state === 'running' || seen.ended) {
        return;
      }
      accepted();
      append({ phase: 'end', at: Date.now(), state: view.state, seconds: view.seconds ?? null, outputTokens: view.usage?.output_tokens ?? null });
      seen.ended = true;
    },
  };
}
