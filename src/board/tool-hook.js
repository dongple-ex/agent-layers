import fs from 'node:fs';
import path from 'node:path';
import { hookRow } from './tool-row.js';

async function main() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  const row = hookRow(JSON.parse(Buffer.concat(chunks).toString('utf8')), Date.now(), process.argv[3]);
  if (row === null) {
    return;
  }
  const folder = process.argv[2];
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  fs.appendFileSync(path.join(folder, `${row.runId}.jsonl`), `${JSON.stringify(row)}\n`, { mode: 0o600 });
}

main().catch(() => {}).finally(() => {
  process.exitCode = 0;
});
