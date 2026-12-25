import fs from 'node:fs';
import path from 'node:path';
import { run } from '../util/proc.js';
import { relayError } from './transport.js';

const TAILNET_HOST = /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|\.ts\.net$/;

export function defaultKey(ctx) {
  return path.join(ctx.paths.home, '.ssh', 'agent_relay');
}

function restrictToOwner(file) {
  if (process.platform !== 'win32') {
    fs.chmodSync(file, 0o600);
    return;
  }
  const system32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  const sid = run(path.join(system32, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh']).stdout.match(/S-1-[\d-]+/)?.[0];
  if (!sid) {
    throw relayError('setup', 'cannot find the SID of the current Windows user, so the key file cannot be protected');
  }
  const r = run(path.join(system32, 'icacls.exe'), [file, '/inheritance:r', '/grant:r', `*${sid}:F`, '*S-1-5-18:F']);
  if (r.code !== 0) {
    throw relayError('setup', `cannot restrict access to ${file}: ${(r.stderr || r.stdout).trim()}`);
  }
}

export function ensureKey(file) {
  if (fs.existsSync(file)) {
    return false;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const r = run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'agent-layers-relay', '-f', file]);
  if (r.code !== 0) {
    throw relayError('setup', `ssh-keygen failed: ${(r.stderr || r.error?.message || '').trim()}`);
  }
  try {
    restrictToOwner(file);
  } catch (err) {
    fs.rmSync(file, { force: true });
    fs.rmSync(`${file}.pub`, { force: true });
    throw err;
  }
  return true;
}

function sourceLimit(target) {
  if (!TAILNET_HOST.test(target.split('@').pop())) {
    return '';
  }
  const r = run('tailscale', ['ip', '-4'], { timeout: 10000 });
  const address = r.code === 0 ? r.stdout.trim().split(/\s+/)[0] : '';
  return address ? `from="${address}",` : '';
}

export function registrationLine(host) {
  const publicFile = `${host.key}.pub`;
  if (!fs.existsSync(publicFile)) {
    throw relayError('setup', `no public key at ${publicFile}`);
  }
  const publicKey = fs.readFileSync(publicFile, 'utf8').trim();
  const [type, body] = publicKey.split(/\s+/);
  if (!/^[A-Za-z0-9@.-]+$/.test(type || '') || !/^[A-Za-z0-9+/=]+$/.test(body || '')) {
    throw relayError('setup', `${publicFile} is not an SSH public key`);
  }
  const entry = `${sourceLimit(host.target)}restrict ${type} ${body} agent-layers-relay`;
  return `mkdir -p ~/.ssh && chmod 700 ~/.ssh && { grep -qF '${body}' ~/.ssh/authorized_keys 2>/dev/null || printf '\\n%s\\n' '${entry}' >> ~/.ssh/authorized_keys; } && chmod 600 ~/.ssh/authorized_keys && echo registered for $(whoami)`;
}
