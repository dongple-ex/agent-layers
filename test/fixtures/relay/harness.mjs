import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const BIN = fileURLToPath(new URL('../../../bin/agent-layers.js', import.meta.url));
const FIXTURES = fileURLToPath(new URL('./', import.meta.url));
export const FAKE_CODEX = path.join(FIXTURES, 'fake-codex.mjs');

export function git(cwd, ...args) {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

export function setup(t, { autocrlf = 'false' } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-layers-relay-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const dirs = Object.fromEntries(['home', 'remote', 'bin', 'state'].map((n) => [n, path.join(root, n)]));
  for (const dir of Object.values(dirs)) {
    fs.mkdirSync(dir);
  }
  const fakeSsh = path.join(FIXTURES, 'fake-ssh.mjs');
  fs.writeFileSync(path.join(dirs.bin, 'ssh'), `#!/bin/sh\nexec "${process.execPath}" "${fakeSsh}" "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(dirs.bin, 'ssh.cmd'), `@"${process.execPath}" "${fakeSsh}" %*\r\n`);
  const key = path.join(root, 'key');
  fs.writeFileSync(key, 'not a real key');
  fs.writeFileSync(`${key}.pub`, 'ssh-ed25519 AAAAfake someone@somewhere\n');
  const local = path.join(root, 'local');
  fs.mkdirSync(local);
  git(local, 'init', '-q');
  git(local, 'config', 'core.autocrlf', autocrlf);
  fs.writeFileSync(path.join(local, 'a.txt'), 'one\ntwo\n');
  git(local, 'add', '.');
  git(local, 'commit', '-qm', 'first');
  git(root, 'clone', '-q', local, path.join(dirs.remote, 'repo'));
  const cli = (args, { mode = '', input = '', cwd = local, env = {} } = {}) => {
    const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH');
    const r = spawnSync(process.execPath, [BIN, 'relay', ...args, '--home', dirs.home], {
      cwd,
      input,
      encoding: 'utf8',
      env: { ...process.env, NO_COLOR: '1', AGENT_LAYERS_RELAY_JOB: '', ...env, [pathKey]: `${dirs.bin}${path.delimiter}${process.env[pathKey]}`, FAKE_SSH_MODE: mode, FAKE_SSH_STATE: dirs.state, FAKE_REMOTE_HOME: dirs.remote },
    });
    return { code: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  const send = (args, options) => {
    const r = cli(['send', 'pc', '--json', ...args], options);
    return { ...r, view: r.stdout ? JSON.parse(r.stdout) : null };
  };
  const add = (options) => cli(['add', 'pc', '--host', 'user@pc', '--key', key, '--codex', FAKE_CODEX], options);
  return { ...dirs, root, local, key, cli, send, add, remoteRepo: path.join(dirs.remote, 'repo'), jobs: path.join(dirs.remote, '.agent-layers', 'relay', 'jobs') };
}

export function added(t, options) {
  const env = setup(t, options);
  const r = env.add();
  assert.equal(r.code, 0, r.stderr);
  return env;
}
