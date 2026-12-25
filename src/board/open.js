import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const BIN = fileURLToPath(new URL('../../bin/agent-layers.js', import.meta.url));
const COLOR_ENV = ['NO_COLOR', 'TERM'];

export function canOpenWindow(platform = process.platform, env = process.env) {
  return platform === 'win32' && !env.SSH_CONNECTION;
}

export function boardCommandLine(args) {
  return ['agent-layers', 'board', ...args.map((a) => (process.platform === 'win32' ? a.replace(/\\/g, '/') : a)).map((a) => (/\s/.test(a) ? `"${a}"` : a))].join(' ');
}

export function startLine(nodePath, args) {
  const parts = [nodePath, BIN, 'board', ...args].map((a) => a.replace(/\\/g, '/'));
  const unsafe = parts.find((p) => /["%&^!\r\n]/.test(p));
  if (unsafe) {
    throw new Error(`cmd.exe would change this value: ${unsafe}`);
  }
  return `start "agent-layers board" ${parts.map((p) => `"${p}"`).join(' ')}`;
}

export function windowEnv(env = process.env) {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !COLOR_ENV.includes(name.toUpperCase())));
}

export function openWindow(nodePath, args) {
  const line = startLine(nodePath, args);
  return new Promise((resolve, reject) => {
    const child = spawn('cmd.exe', ['/d', '/s', '/c', `"${line}"`], { env: windowEnv(), windowsVerbatimArguments: true, windowsHide: true, detached: true, stdio: 'ignore' });
    child.on('error', reject);
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`cmd.exe ended with ${code}`))));
  });
}
