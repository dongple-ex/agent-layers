import fs from 'node:fs';
import { run } from '../util/proc.js';

const REPLY_MARK = '@@agent-layers-relay@@';
const SOURCE = fs.readFileSync(new URL('./remote.js', import.meta.url), 'utf8');
const RETRY_SECONDS = [1, 2, 4, 8, 15, 30];

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function relayError(code, message) {
  return Object.assign(new Error(message), { code: `E_RELAY_${code.toUpperCase()}` });
}

export function sshArgs(host) {
  return [
    '-T',
    '-i', host.key,
    ...(host.port ? ['-p', String(host.port)] : []),
    '-o', 'IdentitiesOnly=yes',
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=10',
    '-o', 'ServerAliveInterval=10',
    '-o', 'ServerAliveCountMax=3',
    host.target,
    `${host.node} --input-type=module -`,
  ];
}

export function call(host, request, { timeoutSeconds = 60 } = {}) {
  const body = request.op === 'start' ? { ...request, source: SOURCE } : request;
  const r = run('ssh', sshArgs(host), { input: `${SOURCE}\nawait handle(${JSON.stringify(body)});\n`, timeout: timeoutSeconds * 1000 });
  const line = r.stdout.split('\n').find((l) => l.startsWith(REPLY_MARK));
  if (!line) {
    const detail = (r.stderr.trim() || r.error?.message || `ssh ended with code ${r.code}`).slice(-2000);
    throw relayError(r.code > 0 && r.code < 255 ? 'remote' : 'connection', detail);
  }
  const reply = JSON.parse(line.slice(REPLY_MARK.length));
  if (!reply.ok) {
    throw relayError(reply.code, reply.message);
  }
  return reply.value;
}

export async function callAgain(host, request, { onRetry = () => {}, ...options } = {}) {
  for (const seconds of RETRY_SECONDS) {
    try {
      return call(host, request, options);
    } catch (err) {
      if (err.code !== 'E_RELAY_CONNECTION') {
        throw err;
      }
      onRetry(err, seconds);
      await sleep(seconds * 1000);
    }
  }
  return call(host, request, options);
}
