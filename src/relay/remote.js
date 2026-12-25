import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const REPLY_MARK = '@@agent-layers-relay@@';
const ID_RE = /^[0-9a-z][0-9a-z-]{0,63}$/;
const SESSION_RE = /^[0-9A-Za-z][0-9A-Za-z-]{0,127}$/;
const COMMIT_RE = /^[0-9a-f]{40,64}$/;
const MAX_PATCH_BYTES = 20 * 1024 * 1024;
const START_WAIT_MS = 10000;
const CANCEL_WAIT_MS = 15000;
const KILL_GRACE_MS = 3000;
const FOLLOW_MS = 10 * 60000;
const BEAT_MS = 5000;
const MAX_ROW_TEXT = 4000;
const SHELL_WRAPPER = /^\S*sh -l?c (['"]?)([\s\S]*)\1$/;
const IS_WIN = process.platform === 'win32';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function fail(code, message) {
  throw Object.assign(new Error(message), { relayCode: code });
}

function jobsRoot() {
  return path.join(os.homedir(), '.agent-layers', 'relay', 'jobs');
}

function jobDir(id) {
  if (typeof id !== 'string' || !ID_RE.test(id)) {
    fail('invalid', 'bad job id');
  }
  return path.join(jobsRoot(), id);
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

function writeJson(file, value) {
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
}

function git(cwd, args, { env, allowFailure = false } = {}) {
  const r = spawnSync('git', ['-C', cwd, ...args], { env: { ...process.env, ...env }, maxBuffer: MAX_PATCH_BYTES + 1024 * 1024, windowsHide: true });
  if (r.error) {
    fail(r.error.code === 'ENOBUFS' ? 'too_large' : 'git', r.error.code === 'ENOBUFS' ? 'the change is larger than 20 MB; fetch it from the remote worktree yourself' : `cannot run git: ${r.error.message}`);
  }
  if (r.status !== 0 && !allowFailure) {
    fail('git', `git ${args[0]} failed: ${r.stderr.toString('utf8').trim()}`);
  }
  return { code: r.status, out: r.stdout, text: r.stdout.toString('utf8').trim() };
}

function resolveFolder(value) {
  const relative = value === '~' ? '' : value.replace(/^~\//, '');
  const folder = path.resolve(os.homedir(), relative);
  if (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) {
    fail('no_folder', `no such folder on this machine: ${folder}`);
  }
  return folder;
}

function repoRoot(value) {
  const folder = resolveFolder(value);
  const top = git(folder, ['rev-parse', '--show-toplevel'], { allowFailure: true });
  if (top.code !== 0) {
    fail('no_repo', `not a git repository: ${folder}`);
  }
  return top.text;
}

function hasCommit(repo, commit) {
  return git(repo, ['cat-file', '-e', `${commit}^{commit}`], { allowFailure: true }).code === 0;
}

function toolInvocation(command) {
  return /\.[cm]?js$/i.test(command) ? { file: process.execPath, prefix: [command] } : { file: command, prefix: [] };
}

function processStart(pid) {
  if (process.platform !== 'linux') {
    return '';
  }
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
  } catch {
    return null;
  }
}

function isAlive(owner) {
  try {
    process.kill(owner.pid, 0);
  } catch (err) {
    if (err.code !== 'EPERM') {
      return false;
    }
  }
  const bootedAt = Date.now() - os.uptime() * 1000;
  return processStart(owner.pid) === owner.start && bootedAt < owner.startedAt + 60000;
}

function jobState(id) {
  const dir = jobDir(id);
  const job = readJson(path.join(dir, 'job.json'));
  if (!job) {
    fail('not_found', `no job ${id} on this machine`);
  }
  const base = { id, session: job.session || null, write: job.write, folder: job.folder, continuedBy: readJson(path.join(dir, 'continued-by.json'))?.id || null };
  const result = readJson(path.join(dir, 'result.json'));
  if (result) {
    return { ...base, ...result };
  }
  const owner = readJson(path.join(dir, 'owner.json'));
  if (owner ? isAlive(owner) : Date.now() - job.createdAt < START_WAIT_MS * 2) {
    return { ...base, state: 'running' };
  }
  const late = readJson(path.join(dir, 'result.json'));
  return late ? { ...base, ...late } : { ...base, state: 'lost', reason: 'the job process ended without a result (the machine may have restarted)' };
}

function chainOf(id) {
  let root = id;
  for (let parent = readJson(path.join(jobDir(root), 'job.json'))?.parent; parent; parent = readJson(path.join(jobDir(root), 'job.json'))?.parent) {
    root = parent;
  }
  const chain = [];
  for (let next = root; next; next = readJson(path.join(jobDir(next), 'continued-by.json'))?.id) {
    chain.push(next);
  }
  return chain;
}

function removeJobFiles(id) {
  const dir = jobDir(id);
  const job = readJson(path.join(dir, 'job.json'));
  if (job?.repo && !job.parent) {
    git(job.repo, ['worktree', 'remove', '--force', '--force', path.join(dir, 'tree')], { allowFailure: true });
    git(job.repo, ['worktree', 'prune'], { allowFailure: true });
    git(job.repo, ['update-ref', '-d', `refs/agent-layers/relay/${id}`], { allowFailure: true });
  }
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

function opHello(request) {
  const tool = toolInvocation(request.codex || 'codex');
  const probe = (args) => spawnSync(tool.file, [...tool.prefix, ...args], { encoding: 'utf8', timeout: 20000, windowsHide: true });
  const version = probe(['--version']);
  const gitVersion = spawnSync('git', ['--version'], { encoding: 'utf8', windowsHide: true });
  return {
    host: os.hostname(),
    user: os.userInfo().username,
    platform: `${process.platform} ${process.arch}`,
    node: process.version,
    git: gitVersion.status === 0 ? gitVersion.stdout.trim() : null,
    codex: version.status === 0 ? version.stdout.trim() : null,
    codexLoggedIn: version.status === 0 ? probe(['login', 'status']).status === 0 : null,
  };
}

function opRefs(request) {
  const repo = repoRoot(request.repo);
  const refs = git(repo, ['for-each-ref', '--format=%(objectname)']).text.split('\n');
  const head = git(repo, ['rev-parse', 'HEAD'], { allowFailure: true });
  const commits = [...new Set([...(head.code === 0 ? [head.text] : []), ...refs])].filter((c) => COMMIT_RE.test(c));
  return { repo, hasBase: hasCommit(repo, request.base), commits };
}

function prepareWorktree(request, dir) {
  const repo = repoRoot(request.repo);
  if (!COMMIT_RE.test(request.base)) {
    fail('invalid', 'bad base commit');
  }
  if (!hasCommit(repo, request.base) && request.bundle) {
    const file = path.join(dir, 'base.bundle');
    fs.writeFileSync(file, Buffer.from(request.bundle, 'base64'), { mode: 0o600 });
    git(repo, ['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', file, `HEAD:refs/agent-layers/relay/${request.id}`]);
    fs.rmSync(file);
  }
  if (!hasCommit(repo, request.base)) {
    fail('no_base', `commit ${request.base.slice(0, 12)} is not in ${repo}`);
  }
  git(repo, ['worktree', 'add', '--quiet', '--detach', path.join(dir, 'tree'), request.base]);
  return repo;
}

function continueFrom(request) {
  const parentState = jobState(request.parent);
  if (parentState.state === 'running') {
    fail('busy', `job ${request.parent} is still running`);
  }
  if (!parentState.session) {
    fail('no_session', `job ${request.parent} has no conversation to continue`);
  }
  const parentDir = jobDir(request.parent);
  try {
    fs.writeFileSync(path.join(parentDir, 'continued-by.json'), JSON.stringify({ id: request.id }), { flag: 'wx', mode: 0o600 });
  } catch (err) {
    if (err.code === 'EEXIST') {
      fail('busy', `job ${request.parent} was already continued by ${parentState.continuedBy}; continue that one`);
    }
    throw err;
  }
  const parent = readJson(path.join(parentDir, 'job.json'));
  return { parent, session: parentState.session, previousTree: parentState.tree || parent.previousTree || parent.base };
}

async function opStart(request) {
  const dir = jobDir(request.id);
  if (request.parent) {
    jobDir(request.parent);
  }
  if (request.write && !request.repo && !request.parent) {
    fail('invalid', 'write access needs a repository');
  }
  fs.mkdirSync(jobsRoot(), { recursive: true, mode: 0o700 });
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch (err) {
    if (err.code === 'EEXIST') {
      fail('exists', `job ${request.id} already exists on this machine`);
    }
    throw err;
  }
  const job = { id: request.id, createdAt: Date.now(), write: Boolean(request.write), model: request.model || null, codex: request.codex || 'codex', maxMinutes: request.maxMinutes, parent: request.parent || null };
  let continued = false;
  try {
    if (request.parent) {
      const from = continueFrom(request);
      continued = true;
      if (request.write && !from.parent.repo) {
        fail('invalid', 'write access needs a job that was started with a repository');
      }
      Object.assign(job, { repo: from.parent.repo, base: from.parent.base, folder: from.parent.folder, session: from.session, previousTree: from.previousTree });
    } else if (request.repo) {
      const repo = prepareWorktree(request, dir);
      Object.assign(job, { repo, base: request.base, folder: path.join(dir, 'tree') });
    } else if (request.dir) {
      job.folder = resolveFolder(request.dir);
    } else {
      job.folder = path.join(dir, 'empty');
      fs.mkdirSync(job.folder, { mode: 0o700 });
    }
    fs.writeFileSync(path.join(dir, 'prompt.md'), request.prompt, { mode: 0o600 });
    fs.writeFileSync(path.join(dir, 'worker.mjs'), `${request.source}\nawait runJob(${JSON.stringify(dir)});\n`, { mode: 0o600 });
    writeJson(path.join(dir, 'job.json'), job);
  } catch (err) {
    if (continued) {
      fs.rmSync(path.join(jobDir(request.parent), 'continued-by.json'), { force: true });
    }
    if (request.repo) {
      try {
        const repo = repoRoot(request.repo);
        git(repo, ['worktree', 'prune'], { allowFailure: true });
        git(repo, ['update-ref', '-d', `refs/agent-layers/relay/${request.id}`], { allowFailure: true });
      } catch (cleanupError) {
        err.message += ` (cleanup also failed: ${cleanupError.message})`;
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
    throw err;
  }
  const worker = spawn(process.execPath, [path.join(dir, 'worker.mjs')], { cwd: dir, detached: true, stdio: 'ignore', windowsHide: true });
  worker.on('error', () => {});
  worker.unref();
  for (const until = Date.now() + START_WAIT_MS; Date.now() < until; await sleep(50)) {
    if (fs.existsSync(path.join(dir, 'owner.json'))) {
      return { id: request.id, folder: job.folder };
    }
  }
  return fail('not_started', `the job process did not start; see ${dir}`);
}

async function opStatus(request) {
  const until = Date.now() + (request.waitSeconds || 0) * 1000;
  let view = jobState(request.id);
  while (view.state === 'running' && Date.now() < until) {
    await sleep(300);
    view = jobState(request.id);
  }
  return view;
}

async function opFollow(request, emit) {
  const tail = { file: path.join(jobDir(request.id), 'progress.jsonl'), offset: 0 };
  const until = Date.now() + FOLLOW_MS;
  let sent = request.after || 0;
  let spokeAt = Date.now();
  for (;;) {
    const view = jobState(request.id);
    for (const line of newLines(tail)) {
      const { at, ...row } = JSON.parse(line);
      if (row.n > sent) {
        emit({ row: { ...row, age: Math.max(0, Date.now() - at) } });
        sent = row.n;
        spokeAt = Date.now();
      }
    }
    if (view.state !== 'running' || Date.now() > until) {
      return view;
    }
    if (Date.now() - spokeAt > BEAT_MS) {
      emit({ beat: true });
      spokeAt = Date.now();
    }
    await sleep(300);
  }
}

function opPatch(request) {
  const view = jobState(request.id);
  if (view.state === 'running') {
    fail('busy', `job ${request.id} is still running`);
  }
  const file = path.join(jobDir(request.id), request.last ? 'last.patch' : 'all.patch');
  if (!fs.existsSync(file)) {
    fail('no_patch', view.patchError || `job ${request.id} has no patch; only jobs started with --write have one`);
  }
  return { patch: fs.readFileSync(file).toString('base64') };
}

async function opCancel(request) {
  if (jobState(request.id).state === 'running') {
    fs.writeFileSync(path.join(jobDir(request.id), 'cancel'), '', { mode: 0o600 });
  }
  const view = await opStatus({ id: request.id, waitSeconds: CANCEL_WAIT_MS / 1000 });
  if (view.state === 'running') {
    fail('still_running', `job ${request.id} did not stop within ${CANCEL_WAIT_MS / 1000} seconds`);
  }
  return view;
}

function opClean(request) {
  jobState(request.id);
  const chain = chainOf(request.id);
  const running = chain.find((id) => fs.existsSync(path.join(jobDir(id), 'job.json')) && jobState(id).state === 'running');
  if (running) {
    fail('busy', `job ${running} is still running; cancel it first`);
  }
  for (const id of [...chain].reverse()) {
    removeJobFiles(id);
  }
  return { cleaned: chain };
}

function savePatches(job, dir) {
  const env = { GIT_INDEX_FILE: path.join(dir, 'index') };
  git(job.folder, ['read-tree', job.base], { env });
  git(job.folder, ['add', '-A'], { env });
  const tree = git(job.folder, ['write-tree'], { env }).text;
  fs.rmSync(env.GIT_INDEX_FILE, { force: true });
  const diff = (from) => git(job.folder, ['diff', '--binary', '--no-color', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/', from, tree]).out;
  const all = diff(job.base);
  if (all.length > MAX_PATCH_BYTES) {
    fail('too_large', 'the change is larger than 20 MB; fetch it from the remote worktree yourself');
  }
  fs.writeFileSync(path.join(dir, 'all.patch'), all, { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'last.patch'), diff(job.previousTree || job.base), { mode: 0o600 });
  return { tree, patchBytes: all.length };
}

function readEvents(file) {
  const seen = { session: null, usage: null, error: null };
  for (const line of fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n') : []) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event.type === 'thread.started' && SESSION_RE.test(event.thread_id)) {
      seen.session = event.thread_id;
    } else if (event.type === 'turn.completed') {
      seen.usage = event.usage || null;
    } else if (event.type === 'turn.failed' || event.type === 'error') {
      seen.error = event.error?.message || event.message || null;
    }
  }
  return seen;
}

function newLines(tail) {
  if (!fs.existsSync(tail.file)) {
    return [];
  }
  const fd = fs.openSync(tail.file, 'r');
  try {
    const buffer = Buffer.alloc(Math.max(0, fs.fstatSync(fd).size - tail.offset));
    const filled = fs.readSync(fd, buffer, 0, buffer.length, tail.offset);
    const end = buffer.subarray(0, filled).lastIndexOf(10) + 1;
    tail.offset += end;
    return buffer.toString('utf8', 0, end).split('\n').filter(Boolean);
  } finally {
    fs.closeSync(fd);
  }
}

function progressRow(event) {
  const item = event.item || {};
  if (item.type === 'agent_message') {
    return event.type === 'item.completed' ? { phase: 'say', text: item.text } : null;
  }
  const [tool, summary] = {
    command_execution: ['Bash', String(item.command ?? '').replace(SHELL_WRAPPER, '$2')],
    file_change: ['apply_patch', (Array.isArray(item.changes) ? item.changes : []).map((c) => c.path).join(', ')],
    web_search: ['WebSearch', item.query],
    mcp_tool_call: [`${item.server}.${item.tool}`, null],
  }[item.type] || [];
  if (!tool) {
    return null;
  }
  if (event.type === 'item.started') {
    return { phase: 'start', id: item.id, tool, summary };
  }
  return event.type === 'item.completed' ? { phase: ['failed', 'declined'].includes(item.status) || item.exit_code > 0 ? 'failed' : 'ok', id: item.id, tool, summary } : null;
}

function newProgress(job, dir) {
  const tail = { file: path.join(dir, 'events.jsonl'), offset: 0 };
  const shorten = (text) => String(text).split(job.folder).join('.').split(os.homedir()).join('~').slice(0, MAX_ROW_TEXT);
  let n = 0;
  return () => {
    const rows = [];
    for (const line of newLines(tail)) {
      let row;
      try {
        row = progressRow(JSON.parse(line));
      } catch {
        continue;
      }
      if (row) {
        n += 1;
        rows.push(JSON.stringify({ n, at: Date.now(), ...row, ...(row.summary ? { summary: shorten(row.summary) } : {}), ...(row.text ? { text: shorten(row.text) } : {}) }));
      }
    }
    if (rows.length > 0) {
      fs.appendFileSync(path.join(dir, 'progress.jsonl'), `${rows.join('\n')}\n`, { mode: 0o600 });
    }
  };
}

function killTree(child, signal) {
  if (IS_WIN) {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch (err) {
    if (err.code !== 'ESRCH') {
      throw err;
    }
  }
}

function codexArgs(job, dir) {
  const sandbox = job.write ? 'workspace-write' : 'read-only';
  return [
    'exec',
    ...(job.session ? ['resume', job.session] : []),
    '--skip-git-repo-check',
    '-c', 'approval_policy="never"',
    '-c', `sandbox_mode="${sandbox}"`,
    ...(job.model ? ['-m', job.model] : []),
    '--json',
    '-o', path.join(dir, 'answer.md'),
    '-',
  ];
}

export async function runJob(dir) {
  process.on('SIGHUP', () => {});
  const job = readJson(path.join(dir, 'job.json'));
  const startedAt = Date.now();
  writeJson(path.join(dir, 'owner.json'), { pid: process.pid, start: processStart(process.pid), startedAt });
  const out = fs.openSync(path.join(dir, 'events.jsonl'), 'a', 0o600);
  const err = fs.openSync(path.join(dir, 'stderr.txt'), 'a', 0o600);
  const tool = toolInvocation(job.codex);
  const child = spawn(tool.file, [...tool.prefix, ...codexArgs(job, dir)], {
    cwd: job.folder,
    detached: !IS_WIN,
    windowsHide: true,
    stdio: ['pipe', out, err],
    env: { ...process.env, AGENT_LAYERS_RELAY_JOB: job.id },
  });
  const readProgress = newProgress(job, dir);
  let progressError = null;
  const saveProgress = () => {
    if (progressError) {
      return;
    }
    try {
      readProgress();
    } catch (error) {
      progressError = error.message;
    }
  };
  let stopped = null;
  let stoppedAt = 0;
  const watch = setInterval(() => {
    saveProgress();
    if (!stopped && (fs.existsSync(path.join(dir, 'cancel')) || Date.now() - startedAt > job.maxMinutes * 60000)) {
      stopped = fs.existsSync(path.join(dir, 'cancel')) ? 'cancelled' : 'timeout';
      stoppedAt = Date.now();
      killTree(child, 'SIGTERM');
    } else if (stopped && Date.now() - stoppedAt > KILL_GRACE_MS) {
      killTree(child, 'SIGKILL');
    }
  }, 300);
  const ended = await new Promise((resolve) => {
    child.on('error', (error) => resolve({ exitCode: null, spawnError: error.message }));
    child.on('exit', (exitCode, signal) => resolve({ exitCode, signal }));
    child.stdin.on('error', () => {});
    child.stdin.end(fs.readFileSync(path.join(dir, 'prompt.md')));
  });
  clearInterval(watch);
  if (stopped && child.pid) {
    killTree(child, 'SIGKILL');
  }
  fs.closeSync(out);
  fs.closeSync(err);
  saveProgress();
  const events = readEvents(path.join(dir, 'events.jsonl'));
  const answerFile = path.join(dir, 'answer.md');
  const answer = fs.existsSync(answerFile) ? fs.readFileSync(answerFile, 'utf8') : '';
  const result = { exitCode: ended.exitCode, session: events.session || job.session || null, usage: events.usage, seconds: Math.round((Date.now() - startedAt) / 1000), answer, ...(progressError ? { progressError } : {}) };
  if (stopped) {
    Object.assign(result, { state: stopped, reason: stopped === 'timeout' ? `stopped after ${job.maxMinutes} minutes` : 'cancelled' });
  } else if (ended.exitCode === 0 && answer.trim()) {
    result.state = 'done';
  } else {
    const stderrTail = fs.readFileSync(path.join(dir, 'stderr.txt'), 'utf8').trim().slice(-2000);
    const why = ended.exitCode === 0 ? 'codex ended without an answer' : `codex ended with ${ended.signal || `code ${ended.exitCode}`}`;
    Object.assign(result, { state: 'failed', reason: ended.spawnError ? `cannot start ${job.codex}: ${ended.spawnError}` : [why, events.error || stderrTail].filter(Boolean).join(': ') });
  }
  if (job.repo && (job.write || job.previousTree)) {
    try {
      Object.assign(result, savePatches(job, dir));
    } catch (error) {
      result.patchError = error.message;
    }
  }
  writeJson(path.join(dir, 'result.json'), result);
}

const OPERATIONS = { hello: opHello, refs: opRefs, start: opStart, status: opStatus, follow: opFollow, patch: opPatch, cancel: opCancel, clean: opClean };

export async function handle(request) {
  const emit = (message) => process.stdout.write(`\n${REPLY_MARK}${JSON.stringify(message)}\n`);
  let reply;
  try {
    reply = { ok: true, value: await OPERATIONS[request.op](request, emit) };
  } catch (err) {
    reply = { ok: false, code: err.relayCode || 'error', message: err.message };
  }
  emit(reply);
}
