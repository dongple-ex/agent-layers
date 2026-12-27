import fs from 'node:fs';
import path from 'node:path';
import { run } from '../util/proc.js';
import { relayError } from './transport.js';

const APPLY_TIMEOUT_MS = 10 * 60000;

function git(repo, args, patch) {
  return run('git', args, { cwd: repo, input: patch, timeout: APPLY_TIMEOUT_MS });
}

function patchedPaths(repo, patch) {
  const listed = git(repo, ['apply', '--numstat', '-z', '-'], patch);
  if (listed.code !== 0) {
    throw relayError('apply', `git cannot read the patch, so nothing was changed:\n${listed.stderr.trim()}`);
  }
  const renamed = [...patch.toString('utf8').matchAll(/^rename from (.+)$/gm)].map((m) => m[1]);
  const paths = [...listed.stdout.split('\0').filter(Boolean).map((row) => row.split('\t').slice(2).join('\t')), ...renamed];
  const unreadable = renamed.find((p) => p.startsWith('"')) || paths.find((p) => p.includes('\ufffd'));
  if (unreadable) {
    throw relayError('apply', `cannot keep a copy of ${unreadable} because of its name, so nothing was changed. Save the patch with --out and apply it yourself`);
  }
  return paths;
}

function statOrNull(read, file) {
  try {
    return read(file);
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') {
      return null;
    }
    throw err;
  }
}

function isBehindLink(repo, file) {
  for (let dir = path.dirname(file); dir.length > repo.length; dir = path.dirname(dir)) {
    if (statOrNull(fs.lstatSync, dir)?.isSymbolicLink()) {
      return true;
    }
  }
  return false;
}

function readEntry(repo, file) {
  const stat = statOrNull(fs.lstatSync, file);
  if (!stat || isBehindLink(repo, file)) {
    return { kind: 'none' };
  }
  if (stat.isSymbolicLink()) {
    return { kind: 'link', target: fs.readlinkSync(file) };
  }
  return stat.isFile() ? { kind: 'file', mode: stat.mode & 0o7777 } : { kind: stat.isDirectory() ? 'dir' : 'other' };
}

function sameEntry({ repo, file, copy, before }) {
  const now = readEntry(repo, file);
  if (now.kind !== before.kind || now.mode !== before.mode || now.target !== before.target) {
    return false;
  }
  return now.kind !== 'file' || fs.readFileSync(file).equals(fs.readFileSync(copy));
}

function isFolder(dir) {
  return Boolean(statOrNull(fs.lstatSync, dir)?.isDirectory());
}

function missingParents(repo, file) {
  const missing = [];
  for (let dir = path.dirname(file); dir.length > repo.length && (!isFolder(dir) || isBehindLink(repo, dir)); dir = path.dirname(dir)) {
    missing.push(dir);
  }
  return missing;
}

function folderModes(repo, file) {
  const modes = [];
  for (let dir = file; dir.length > repo.length; dir = path.dirname(dir)) {
    if (isFolder(dir) && !isBehindLink(repo, dir)) {
      modes.push({ dir, mode: fs.statSync(dir).mode & 0o7777 });
    }
  }
  return modes;
}

function saveCopies(repo, paths, backupDir) {
  fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  const saved = paths.map((name, i) => {
    const file = path.join(repo, name);
    const copy = path.join(backupDir, String(i));
    const before = readEntry(repo, file);
    if (before.kind === 'file') {
      fs.copyFileSync(file, copy);
    }
    return { repo, name, file, copy, before, newDirs: missingParents(repo, file), modes: folderModes(repo, file) };
  });
  fs.writeFileSync(path.join(backupDir, 'files.json'), JSON.stringify({ repo, files: saved.map(({ name, before }, i) => ({ copy: String(i), name, ...before })) }, null, 2), { mode: 0o600 });
  return saved;
}

function putBack(entry) {
  const { repo, file, copy, before } = entry;
  if (sameEntry(entry)) {
    return;
  }
  if (before.kind === 'other') {
    throw new Error('it was not a regular file');
  }
  if (readEntry(repo, file).kind === 'file') {
    fs.copyFileSync(file, `${copy}.replaced`);
  }
  fs.rmSync(file, { force: true });
  if (before.kind === 'none') {
    return;
  }
  if (before.kind === 'dir') {
    fs.mkdirSync(file);
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (before.kind === 'link') {
    fs.symlinkSync(before.target, file);
  } else {
    fs.copyFileSync(copy, file);
    fs.chmodSync(file, before.mode);
  }
  if (!sameEntry(entry)) {
    throw new Error('it still differs from the copy');
  }
}

function putAllBack(saved) {
  const problems = [];
  const attempt = (name, fn) => {
    try {
      fn();
    } catch (err) {
      problems.push(`${name}: ${err.message}`);
    }
  };
  const isFirst = (entry) => ['none', 'dir'].includes(entry.before.kind);
  saved.filter(isFirst).forEach((entry) => attempt(entry.name, () => putBack(entry)));
  const newDirs = [...new Set(saved.flatMap((entry) => entry.newDirs))].sort((a, b) => b.length - a.length);
  for (const dir of newDirs.filter((name) => isFolder(name) && !isBehindLink(saved[0].repo, name))) {
    attempt(dir, () => {
      if (fs.readdirSync(dir).length === 0) {
        fs.rmdirSync(dir);
      }
    });
  }
  saved.filter((entry) => !isFirst(entry)).forEach((entry) => attempt(entry.name, () => putBack(entry)));
  for (const { dir, mode } of saved.flatMap((entry) => entry.modes)) {
    attempt(dir, () => {
      if ((fs.statSync(dir).mode & 0o7777) !== mode) {
        fs.chmodSync(dir, mode);
      }
    });
  }
  return problems;
}

export function applyPatch(repo, patch, backupDir) {
  const paths = patchedPaths(repo, patch);
  const check = git(repo, ['apply', '--check', '--whitespace=nowarn', '-'], patch);
  if (check.code !== 0) {
    throw relayError('no_fit', `the changes do not fit this working tree, so nothing was changed:\n${check.stderr.trim()}`);
  }
  let saved;
  try {
    saved = saveCopies(repo, paths, backupDir);
  } catch (err) {
    fs.rmSync(backupDir, { recursive: true, force: true });
    throw relayError('apply', `cannot keep a copy of the files first, so nothing was changed: ${err.message}`);
  }
  const applied = git(repo, ['apply', '--whitespace=nowarn', '-'], patch);
  if (applied.code !== 0) {
    const reason = applied.stderr.trim() || applied.error?.message || `git ended with code ${applied.code}`;
    const problems = putAllBack(saved);
    if (problems.length > 0) {
      throw relayError('apply', `git stopped halfway:\n${reason}\nThese files could not be put back:\n${problems.join('\n')}\nTheir earlier contents are in ${backupDir} (files.json lists the names). Do not delete that folder before you have them back`);
    }
    const replaced = saved.some((entry) => fs.existsSync(`${entry.copy}.replaced`));
    if (!replaced) {
      fs.rmSync(backupDir, { recursive: true, force: true });
    }
    throw relayError('apply', `git could not write every file, so all of them were put back as they were:\n${reason}${replaced ? `\nWhat was in the changed files before that is kept in ${backupDir}, in case something else saved to them meanwhile. Delete it when you do not need it` : ''}`);
  }
  fs.rmSync(backupDir, { recursive: true, force: true });
  return { links: /^(?:new file mode|new mode|index [0-9a-f]+\.\.[0-9a-f]+) 120000$/m.test(patch.toString('latin1')) };
}
