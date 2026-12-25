import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run } from '../util/proc.js';
import { relayError } from './transport.js';

const MAX_BUNDLE_BYTES = 20 * 1024 * 1024;

export function localGit(cwd, args, options = {}) {
  const r = run('git', args, { cwd, timeout: 120000, ...options });
  if (r.code !== 0) {
    throw relayError('git', `git ${args[0]} failed: ${(r.stderr || r.error?.message || '').trim()}`);
  }
  return r.stdout.trim();
}

export function localRepo(cwd) {
  const r = run('git', ['rev-parse', '--show-toplevel'], { cwd });
  if (r.code !== 0) {
    throw relayError('input', `${cwd} is not a git repository. Run this command in your copy of the repository`);
  }
  return path.resolve(r.stdout.replace(/\r?\n$/, ''));
}

export function bundleMissing(repo, base, remoteCommits) {
  const listed = localGit(repo, ['cat-file', '--batch-check=%(objectname) %(objecttype)'], { input: `${remoteCommits.join('\n')}\n` });
  const known = listed.split(/\r?\n/).filter((l) => l.endsWith(' commit')).map((l) => `^${l.split(' ')[0]}`);
  const count = (revisions) => Number(localGit(repo, ['rev-list', '--count', '--stdin'], { input: `${revisions.join('\n')}\n` }));
  const missing = count([base, ...known]);
  if (!known.length || missing === count([base])) {
    throw relayError('no_base', 'this repository and the remote one share no commit that could be found (relay looks at the latest 5000 there), so there is nothing to build on. Check --repo, or run git fetch in both');
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-layers-relay-'));
  try {
    const file = path.join(dir, 'base.bundle');
    localGit(repo, ['bundle', 'create', '--quiet', file, '--stdin'], { input: `${['HEAD', ...known].join('\n')}\n` });
    if (localGit(repo, ['bundle', 'list-heads', file]).split(' ')[0] !== base) {
      throw relayError('moved', 'the current commit of this repository changed while it was being sent, so nothing was started. Run the command again');
    }
    if (fs.statSync(file).size > MAX_BUNDLE_BYTES) {
      throw relayError('too_large', 'the commits missing on the remote are larger than 20 MB; push them or fetch them there first');
    }
    return { commits: missing, data: fs.readFileSync(file).toString('base64') };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
