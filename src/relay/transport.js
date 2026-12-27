import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { invocation, run } from '../util/proc.js';

const REPLY_MARK = '@@agent-layers-relay@@';
const source = (name) => fs.readFileSync(new URL(name, import.meta.url), 'utf8');
const SOURCE = `${source('./agents.js')}\n${source('./remote.js').replace("import { RELAY_AGENTS } from './agents.js';", '')}`;
const SILENT_MS = 60000;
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

function program(request) {
  return `${SOURCE}\nawait handle(${JSON.stringify(request)});\n`;
}

function lostReply(code, detail) {
  return relayError(code > 0 && code < 255 ? 'remote' : 'connection', (detail || `ssh ended with code ${code}`).slice(-2000));
}

function openReply(reply) {
  if (!reply.ok) {
    throw relayError(reply.code, reply.message);
  }
  return reply.value;
}

export function call(host, request, { timeoutSeconds = 60 } = {}) {
  const body = request.op === 'start' ? { ...request, source: SOURCE } : request;
  const r = run('ssh', sshArgs(host), { input: program(body), timeout: timeoutSeconds * 1000 });
  if (r.error?.code === 'ENOBUFS') {
    throw relayError('too_large', 'the reply is larger than 32 MB');
  }
  const [line, ...after] = r.stdout.split('\n').slice(r.stdout.split('\n').findIndex((l) => l.startsWith(REPLY_MARK)));
  if (!line?.startsWith(REPLY_MARK) || after.length === 0) {
    throw lostReply(r.code, r.stderr.trim() || r.error?.message);
  }
  return openReply(JSON.parse(line.slice(REPLY_MARK.length)));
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

function follow(host, request, onMessage) {
  const { file, args, verbatim } = invocation('ssh', sshArgs(host));
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { windowsHide: true, windowsVerbatimArguments: verbatim });
    let reply = null;
    let problem = '';
    let silent = null;
    const giveUp = (err) => {
      clearTimeout(silent);
      child.stdout.removeAllListeners('data');
      child.kill('SIGKILL');
      child.stdout.destroy();
      child.stderr.destroy();
      reject(err);
    };
    const listen = () => {
      clearTimeout(silent);
      silent = setTimeout(() => giveUp(relayError('connection', 'the other PC stopped answering')), SILENT_MS);
    };
    listen();
    child.on('error', (err) => {
      clearTimeout(silent);
      reject(relayError('connection', err.message));
    });
    child.stdin.on('error', () => {});
    child.stderr.setEncoding('utf8').on('data', (text) => {
      problem = `${problem}${text}`.slice(-4000);
    });
    const readLine = (line) => {
      if (!line.startsWith(REPLY_MARK)) {
        return;
      }
      listen();
      const message = JSON.parse(line.slice(REPLY_MARK.length));
      if ('ok' in message) {
        reply = message;
      } else {
        onMessage(message);
      }
    };
    let rest = '';
    child.stdout.setEncoding('utf8').on('data', (text) => {
      const lines = `${rest}${text}`.split('\n');
      rest = lines.pop();
      try {
        lines.forEach(readLine);
      } catch (err) {
        giveUp(err instanceof SyntaxError ? relayError('connection', 'the other PC sent a damaged reply') : err);
      }
    });
    child.on('close', (code) => {
      clearTimeout(silent);
      try {
        if (!reply) {
          throw lostReply(code, problem.trim());
        }
        resolve(openReply(reply));
      } catch (err) {
        reject(err);
      }
    });
    child.stdin.end(program({ op: 'follow', ...request }));
  });
}

export async function followAgain(host, { id, after }, { onMessage, onRetry }) {
  let last = after;
  let failures = 0;
  for (;;) {
    const connectedAt = Date.now();
    try {
      return await follow(host, { id, after: last }, (message) => {
        if (message.row) {
          failures = 0;
          last = message.row.n;
        }
        onMessage(message);
      });
    } catch (err) {
      if (Date.now() - connectedAt > SILENT_MS * 2) {
        failures = 0;
      }
      if (err.code !== 'E_RELAY_CONNECTION' || failures === RETRY_SECONDS.length) {
        throw err;
      }
      onRetry(err, RETRY_SECONDS[failures]);
      await sleep(RETRY_SECONDS[failures] * 1000);
      failures += 1;
    }
  }
}
