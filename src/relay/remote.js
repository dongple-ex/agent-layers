import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { RELAY_AGENTS } from './agents.js';

const REPLY_MARK = '@@agent-layers-relay@@';
const ID_RE = /^[0-9a-z][0-9a-z-]{0,63}$/;
const SESSION_RE = /^[0-9A-Za-z][0-9A-Za-z-]{0,127}$/;
const COMMIT_RE = /^[0-9a-f]{40,64}$/;
const MAX_PATCH_BYTES = 20 * 1024 * 1024;
const NO_HARD_LINKS = new Set(['EPERM', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP']);
const START_WAIT_MS = 10000;
const CANCEL_WAIT_MS = 15000;
const KILL_GRACE_MS = 3000;
const FOLLOW_MS = 10 * 60000;
const BEAT_MS = 5000;
const COLLECT_MS = 5 * 60000;
const COLLECT_AFTER_CANCEL_MS = 10000;
const MAX_COMMITS = 5000;
const MAX_ROW_TEXT = 4000;
const MAX_ARGUMENT_BYTES = 100 * 1024;
const PRIVATE_FOLDERS = ['.ssh', '.gnupg', '.config/gh'];
const PRIVATE_FILES = ['.git-credentials', '.config/git/credentials', '.netrc'];
const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]/g;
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

function readJson(file, { emptyIsNull = false } = {}) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    return emptyIsNull && text === '' ? null : JSON.parse(text);
  } catch (err) {
    if (err.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

function writeWhole(file, data) {
  fs.writeFileSync(`${file}.tmp`, data, { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
}

function writeJson(file, value) {
  writeWhole(file, JSON.stringify(value, null, 2));
}

function isEmptyFile(file) {
  return fs.statSync(file, { throwIfNoEntry: false })?.size === 0;
}

function readLock(file) {
  return readJson(file, { emptyIsNull: true });
}

function git(cwd, args, { env, allowFailure = false } = {}) {
  const r = spawnSync('git', ['-C', cwd, ...args], { env: { ...process.env, ...env }, maxBuffer: MAX_PATCH_BYTES + 1024 * 1024, windowsHide: true });
  if (r.error) {
    fail(r.error.code === 'ENOBUFS' ? 'too_large' : 'git', r.error.code === 'ENOBUFS' ? 'the change is larger than 20 MB; fetch it from the remote worktree yourself' : `cannot run git: ${r.error.message}`);
  }
  if (r.status !== 0 && !allowFailure) {
    fail('git', `git ${args[0]} failed: ${r.stderr.toString('utf8').trim()}`);
  }
  return { code: r.status, out: r.stdout, text: r.stdout.toString('utf8').trim(), err: r.stderr.toString('utf8').trim() };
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
  return top.out.toString('utf8').replace(/\r?\n$/, '');
}

function hasCommit(repo, commit) {
  return git(repo, ['cat-file', '-e', `${commit}^{commit}`], { allowFailure: true }).code === 0;
}

function userToolDirs(command) {
  return [['.local', 'bin'], [`.${command}`, 'bin'], ['.npm-global', 'bin'], ['bin']].map((parts) => path.join(os.homedir(), ...parts));
}

function resolveTool(command) {
  if (/[\\/]/.test(command) || /\.[cm]?js$/i.test(command)) {
    return path.resolve(os.homedir(), command.replace(/^~[\\/]/, ''));
  }
  for (const dir of [...(process.env.PATH || '').split(path.delimiter), ...userToolDirs(command)].filter((d) => path.isAbsolute(d))) {
    for (const ext of IS_WIN ? ['.exe', ''] : ['']) {
      const file = path.join(dir, command + ext);
      try {
        fs.accessSync(file, fs.constants.X_OK);
        if (fs.statSync(file).isFile()) {
          return file;
        }
      } catch {
        continue;
      }
    }
  }
  return fail('no_agent', `cannot find ${command} on this machine`);
}

function toolInvocation(command) {
  return /\.[cm]?js$/i.test(command) ? { file: process.execPath, prefix: [command] } : { file: command, prefix: [] };
}

function agentOf(id) {
  if (!Object.prototype.hasOwnProperty.call(RELAY_AGENTS, id)) {
    fail('invalid', `relay cannot start ${id}`);
  }
  return RELAY_AGENTS[id];
}

function findAgent(id, command) {
  const names = command ? [command] : agentOf(id).commands;
  for (const name of names) {
    try {
      return resolveTool(name);
    } catch (err) {
      if (err.relayCode !== 'no_agent') {
        throw err;
      }
    }
  }
  return fail('no_agent', `cannot find ${names.join(' or ')} on this machine`);
}

function toolEnv(tool) {
  return { ...process.env, PATH: [process.env.PATH, path.dirname(tool), path.dirname(process.execPath)].filter(Boolean).join(path.delimiter) };
}

function sandboxProblem() {
  if (process.platform !== 'linux') {
    return `only Codex can receive jobs on ${process.platform}: the other agents need bubblewrap, which is for Linux`;
  }
  const r = spawnSync('bwrap', ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--unshare-pid', 'true'], { encoding: 'utf8', timeout: 20000 });
  if (r.error?.code === 'ENOENT') {
    return 'bubblewrap is missing there. It keeps every agent except Codex from writing outside its folder. Install it (Debian and Ubuntu: sudo apt install bubblewrap)';
  }
  return r.status === 0 ? null : `bubblewrap cannot make a sandbox there: ${(r.stderr || r.error?.message || '').trim().slice(-500)}`;
}

function sandboxArgs(job, state) {
  const folder = fs.realpathSync(job.folder);
  const inHome = (names) => names.map((name) => path.join(os.homedir(), name)).filter((file) => fs.existsSync(file)).map((file) => fs.realpathSync(file));
  const own = inHome(state);
  const isInOwn = own.some((file) => folder === file || folder.startsWith(`${file}/`));
  return [
    '--ro-bind', '/', '/',
    '--dev', '/dev',
    '--proc', '/proc',
    '--tmpfs', '/tmp',
    '--tmpfs', '/run',
    ...['/run/systemd/resolve', '/run/current-system'].flatMap((dir) => ['--ro-bind-try', dir, dir]),
    ...[os.homedir(), ...(job.repo ? [job.repo] : []), folder].map((dir) => fs.realpathSync(dir)).flatMap((dir) => ['--ro-bind', dir, dir]),
    ...own.flatMap((file) => ['--bind', file, file]),
    ...inHome(PRIVATE_FOLDERS).flatMap((dir) => ['--tmpfs', dir]),
    ...inHome(PRIVATE_FILES).flatMap((file) => ['--ro-bind', '/dev/null', file]),
    ...(job.write || isInOwn ? [job.write ? '--bind' : '--ro-bind', folder, folder] : []),
    '--unshare-pid',
    '--die-with-parent',
    '--chdir', folder,
  ];
}

function processStart(pid) {
  if (process.platform !== 'linux') {
    return '';
  }
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return fields[0] === 'Z' ? null : fields[19];
  } catch {
    return null;
  }
}

function isAlive(owner) {
  try {
    process.kill(owner.pid, 0);
  } catch {
    return false;
  }
  const bootedAt = Date.now() - os.uptime() * 1000;
  return processStart(owner.pid) === owner.start && bootedAt < owner.startedAt + 60000;
}

function me() {
  return { pid: process.pid, start: processStart(process.pid), startedAt: Date.now() };
}

function isOwnerAlive(dir, name) {
  const owner = readLock(path.join(dir, name));
  return Boolean(owner) && isAlive(owner);
}

function createDirectly(file, value) {
  let fd;
  try {
    fd = fs.openSync(file, 'wx', 0o600);
  } catch (err) {
    if (err.code === 'EEXIST') {
      return false;
    }
    throw err;
  }
  try {
    try {
      fs.writeFileSync(fd, JSON.stringify(value));
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    fs.rmSync(file, { force: true });
    throw err;
  }
  return true;
}

function createJson(file, value) {
  const whole = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(whole, JSON.stringify(value), { mode: 0o600 });
  try {
    fs.linkSync(whole, file);
    return true;
  } catch (err) {
    if (err.code === 'EEXIST') {
      return false;
    }
    if (!NO_HARD_LINKS.has(err.code)) {
      throw err;
    }
    return createDirectly(file, value);
  } finally {
    fs.rmSync(whole, { force: true });
  }
}

function jobState(id) {
  const dir = jobDir(id);
  const job = readJson(path.join(dir, 'job.json'));
  if (!job) {
    fail('not_found', `no job ${id} on this machine`);
  }
  const base = { id, session: job.session || null, write: job.write, folder: job.folder, continuedBy: readLock(path.join(dir, 'continued-by.json'))?.id || null };
  const result = readJson(path.join(dir, 'result.json'));
  if (result) {
    return { ...base, ...result };
  }
  const isStarting = !fs.existsSync(path.join(dir, 'owner.json')) && (isOwnerAlive(dir, 'starting.json') || Date.now() - job.createdAt < START_WAIT_MS * 2);
  if (isStarting || isOwnerAlive(dir, 'owner.json') || isOwnerAlive(dir, 'codex.json')) {
    return { ...base, state: 'running' };
  }
  const late = readJson(path.join(dir, 'result.json'));
  return late ? { ...base, ...late } : { ...base, state: 'lost', reason: 'the job process ended without a result (the machine may have restarted)' };
}

function chainOf(id) {
  let root = id;
  for (let parent = readJson(path.join(jobDir(root), 'job.json'))?.parent; parent && fs.existsSync(jobDir(parent)); parent = readJson(path.join(jobDir(root), 'job.json'))?.parent) {
    root = parent;
  }
  const chain = [];
  for (let next = root; next && fs.existsSync(jobDir(next)); next = readLock(path.join(jobDir(next), 'continued-by.json'))?.id) {
    chain.push(next);
  }
  return chain;
}

function dropGitTraces(repo, id) {
  const removed = git(repo, ['worktree', 'remove', '--force', path.join(jobDir(id), 'tree')], { env: { LC_ALL: 'C' }, allowFailure: true });
  if (removed.code !== 0 && !/is not a working tree/.test(removed.err)) {
    fail('git', `git could not remove the worktree of job ${id}: ${removed.err}`);
  }
  const ref = `refs/agent-layers/relay/${id}`;
  const found = git(repo, ['rev-parse', '--quiet', '--verify', ref], { allowFailure: true });
  if (found.code === 0) {
    git(repo, ['update-ref', '-d', ref]);
  } else if (found.code !== 1) {
    fail('git', `git could not look up ${ref}: ${found.err}`);
  }
}

function lockCleaning(dir) {
  for (;;) {
    const numbers = fs.readdirSync(dir).map((name) => Number(/^cleaning-(\d+)\.json$/.exec(name)?.[1] || 0));
    const latest = Math.max(0, ...numbers);
    if (latest > 0 && isOwnerAlive(dir, `cleaning-${latest}.json`)) {
      fail('busy', `job ${path.basename(dir)} is already being removed`);
    }
    if (createJson(path.join(dir, `cleaning-${latest + 1}.json`), me())) {
      return;
    }
  }
}

function claimChain(id) {
  lockCleaning(jobDir(chainOf(id)[0]));
  for (;;) {
    const chain = chainOf(id);
    const claim = path.join(jobDir(chain[chain.length - 1]), 'continued-by.json');
    if (createJson(claim, { cleaning: true })) {
      return { chain, claim, isNew: true };
    }
    const next = readLock(claim);
    if (next ? !next.id || !fs.existsSync(jobDir(next.id)) : isEmptyFile(claim)) {
      writeJson(claim, { cleaning: true });
      return { chain, claim, isNew: false };
    }
  }
}

function isBusy(id) {
  if (fs.existsSync(path.join(jobDir(id), 'job.json'))) {
    return jobState(id).state === 'running';
  }
  return isOwnerAlive(jobDir(id), 'starting.json');
}

function describeAgent(id, command) {
  const { label, login } = agentOf(id);
  let file;
  try {
    file = findAgent(id, command);
  } catch (err) {
    if (err.relayCode === 'no_agent') {
      return null;
    }
    throw err;
  }
  const tool = toolInvocation(file);
  const probe = (args) => spawnSync(tool.file, [...tool.prefix, ...args], { encoding: 'utf8', timeout: 20000, windowsHide: true, env: toolEnv(file) });
  const version = probe(['--version']);
  if (version.status !== 0) {
    return null;
  }
  return { id, label, version: version.stdout.trim().split('\n')[0], loggedIn: login ? probe(login).status === 0 : null };
}

function opHello(request) {
  const gitVersion = spawnSync('git', ['--version'], { encoding: 'utf8', windowsHide: true });
  const agents = Object.keys(RELAY_AGENTS).map((id) => describeAgent(id, request.agents?.[id])).filter(Boolean);
  return {
    host: os.hostname(),
    user: os.userInfo().username,
    platform: `${process.platform} ${process.arch}`,
    node: process.version,
    git: gitVersion.status === 0 ? gitVersion.stdout.trim() : null,
    agents,
    sandboxProblem: agents.every((agent) => agentOf(agent.id).hasOwnSandbox) ? null : sandboxProblem(),
  };
}

function opRefs(request) {
  const repo = repoRoot(request.repo);
  const refs = git(repo, ['for-each-ref', '--format=%(objectname)']).text.split('\n');
  const head = git(repo, ['rev-parse', 'HEAD'], { allowFailure: true });
  const older = git(repo, ['rev-list', '--all', `--max-count=${MAX_COMMITS}`]).text.split('\n');
  const commits = [...new Set([...(head.code === 0 ? [head.text] : []), ...refs, ...older])].filter((c) => COMMIT_RE.test(c));
  return { repo, hasBase: hasCommit(repo, request.base), commits };
}

function prepareWorktree(request, dir, repo) {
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
  const parent = readJson(path.join(parentDir, 'job.json'));
  const parentAgent = parent.agent || 'codex';
  if (parentAgent !== request.agent) {
    fail('invalid', `job ${request.parent} ran on ${parentAgent}, so only ${parentAgent} can continue it`);
  }
  if (!createJson(path.join(parentDir, 'continued-by.json'), { id: request.id })) {
    const { continuedBy } = jobState(request.parent);
    fail('busy', continuedBy ? `job ${request.parent} was already continued by ${continuedBy}; continue that one` : `job ${request.parent} is being removed`);
  }
  return { parent, session: parentState.session, previousTree: parentState.tree || parent.previousTree || parent.base };
}

function gitDirOf(folder) {
  return git(folder, ['rev-parse', '--absolute-git-dir']).out.toString('utf8').replace(/\r?\n$/, '');
}

async function opStart(request) {
  const dir = jobDir(request.id);
  if (request.parent) {
    jobDir(request.parent);
  }
  if (request.write && !request.repo && !request.parent) {
    fail('invalid', 'write access needs a repository');
  }
  const tool = findAgent(request.agent, request.tool);
  const problem = agentOf(request.agent).hasOwnSandbox ? null : sandboxProblem();
  if (problem) {
    fail('no_sandbox', problem);
  }
  if (agentOf(request.agent).promptIsArgument && Buffer.byteLength(request.prompt) > MAX_ARGUMENT_BYTES) {
    fail('invalid', `${request.agent} takes prompts of up to 100 KB. Put the long part in a file of the repository and name it in the prompt`);
  }
  fs.mkdirSync(jobsRoot(), { recursive: true, mode: 0o700 });
  fs.chmodSync(jobsRoot(), 0o700);
  if (fs.existsSync(dir)) {
    fail('exists', `job ${request.id} already exists on this machine`);
  }
  const repo = request.repo && !request.parent ? repoRoot(request.repo) : null;
  const fresh = path.join(jobsRoot(), `new-${request.id}`);
  fs.mkdirSync(fresh, { mode: 0o700 });
  try {
    writeJson(path.join(fresh, 'starting.json'), { ...me(), repo });
    fs.renameSync(fresh, dir);
  } catch (err) {
    fs.rmSync(fresh, { recursive: true, force: true });
    throw err;
  }
  const job = { id: request.id, write: Boolean(request.write), model: request.model || null, agent: request.agent, tool, maxMinutes: request.maxMinutes, parent: request.parent || null };
  let continued = false;
  try {
    if (request.parent) {
      const from = continueFrom(request);
      continued = true;
      if (request.write && !from.parent.repo) {
        fail('invalid', 'write access needs a job that was started with a repository');
      }
      Object.assign(job, { repo: from.parent.repo, base: from.parent.base, folder: from.parent.folder, session: from.session, previousTree: from.previousTree, gitDir: from.parent.gitDir || (from.parent.repo ? gitDirOf(from.parent.folder) : null) });
    } else if (request.repo) {
      prepareWorktree(request, dir, repo);
      Object.assign(job, { repo, base: request.base, folder: path.join(dir, 'tree'), gitDir: gitDirOf(path.join(dir, 'tree')) });
    } else if (request.dir) {
      job.folder = resolveFolder(request.dir);
    } else {
      job.folder = path.join(dir, 'empty');
      fs.mkdirSync(job.folder, { mode: 0o700 });
    }
    fs.writeFileSync(path.join(dir, 'prompt.md'), request.prompt, { mode: 0o600 });
    fs.writeFileSync(path.join(dir, 'worker.mjs'), `${request.source}\nawait runJob(${JSON.stringify(dir)});\n`, { mode: 0o600 });
    writeJson(path.join(dir, 'job.json'), { ...job, createdAt: Date.now() });
  } catch (err) {
    if (continued) {
      fs.rmSync(path.join(jobDir(request.parent), 'continued-by.json'), { force: true });
    }
    if (repo) {
      try {
        dropGitTraces(repo, request.id);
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
      let stored;
      try {
        stored = JSON.parse(line);
      } catch {
        continue;
      }
      const { at, ...row } = stored;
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
    fail('no_patch', view.patchError || (request.last && view.lastPatchError) || `job ${request.id} has no patch; only jobs started with --write have one`);
  }
  return { patch: fs.readFileSync(file).toString('base64') };
}

async function opCancel(request) {
  if (jobState(request.id).state === 'running') {
    const dir = jobDir(request.id);
    fs.writeFileSync(path.join(dir, 'cancel'), '', { mode: 0o600 });
    for (const until = Date.now() + CANCEL_WAIT_MS; Date.now() < until && jobState(request.id).state === 'running'; await sleep(300)) {
      if (fs.existsSync(path.join(dir, 'owner.json')) && !isOwnerAlive(dir, 'owner.json') && isOwnerAlive(dir, 'codex.json')) {
        killTree(readJson(path.join(dir, 'codex.json')), 'SIGKILL');
      }
    }
  }
  const view = jobState(request.id);
  if (view.state === 'running') {
    fail('still_running', `job ${request.id} did not stop within ${CANCEL_WAIT_MS / 1000} seconds`);
  }
  return view;
}

function opClean(request) {
  const fresh = path.join(jobsRoot(), `new-${request.id}`);
  if (fs.existsSync(fresh) && !isOwnerAlive(fresh, 'starting.json')) {
    fs.rmSync(fresh, { recursive: true, force: true });
  }
  if (!fs.existsSync(jobDir(request.id))) {
    fail('not_found', `no job ${request.id} on this machine`);
  }
  const { chain, claim, isNew } = claimChain(request.id);
  const notes = [];
  const tree = path.join(jobDir(chain[0]), 'tree');
  const hadTree = fs.existsSync(tree);
  try {
    const running = chain.find(isBusy);
    if (running) {
      fail('busy', `job ${running} is still running; cancel it first`);
    }
    const { repo } = readJson(path.join(jobDir(chain[0]), 'job.json')) || readJson(path.join(jobDir(chain[0]), 'starting.json')) || {};
    if (repo && fs.existsSync(repo)) {
      dropGitTraces(repo, chain[0]);
    } else if (repo) {
      notes.push(`${repo} is not there any more, so its worktree entry for job ${chain[0]} was not removed`);
    }
  } catch (err) {
    if (isNew && (!hadTree || fs.existsSync(tree))) {
      fs.rmSync(claim, { force: true });
    }
    throw err;
  }
  for (const id of [...chain].reverse()) {
    fs.rmSync(jobDir(id), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  return { cleaned: chain, notes };
}

function isLeaf(folder, name) {
  const file = path.join(folder, name);
  try {
    for (let dir = path.dirname(file); dir.length > folder.length; dir = path.dirname(dir)) {
      if (fs.lstatSync(dir).isSymbolicLink()) {
        return false;
      }
    }
    return !fs.lstatSync(file).isDirectory();
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') {
      return false;
    }
    throw err;
  }
}

function foldersWithGit(folder, names) {
  const parents = new Set();
  for (const name of names) {
    for (let dir = path.posix.dirname(name); dir !== '.'; dir = path.posix.dirname(dir)) {
      parents.add(dir);
    }
  }
  return [...parents].filter((dir) => fs.existsSync(path.join(folder, dir, '.git')));
}

function splitNames(out) {
  const raw = out.toString('latin1').split('\0').filter(Boolean).map((name) => Buffer.from(name, 'latin1'));
  return raw.filter((name) => Buffer.from(name.toString('utf8')).equals(name)).map((name) => name.toString('utf8'));
}

function watchedGit(job, dir, env, stopReason) {
  return (args, input = '') => new Promise((resolve, reject) => {
    const early = stopReason();
    if (early) {
      reject(Object.assign(new Error(early), { relayCode: 'stopped' }));
      return;
    }
    const child = spawn('git', ['-C', job.folder, '-c', 'core.fsmonitor=false', '-c', `core.hooksPath=${path.join(dir, 'no-hooks')}`, ...args], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: !IS_WIN });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
    const chunks = [];
    let size = 0;
    let errors = '';
    let problem = null;
    const stop = (code, message) => {
      problem ||= Object.assign(new Error(message), { relayCode: code });
      killTree(child, 'SIGKILL');
    };
    const timer = setInterval(() => {
      const reason = stopReason();
      if (reason) {
        stop('stopped', reason);
      }
    }, 300);
    child.stdout.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_PATCH_BYTES) {
        stop('too_large', 'the change is larger than 20 MB; fetch it from the remote worktree yourself');
      } else {
        chunks.push(chunk);
      }
    });
    child.stderr.setEncoding('utf8').on('data', (text) => {
      errors = `${errors}${text}`.slice(-2000);
    });
    child.on('error', (err) => {
      clearInterval(timer);
      reject(err);
    });
    child.on('exit', () => {
      if (problem) {
        clearInterval(timer);
        child.stdout.destroy();
        child.stderr.destroy();
        reject(problem);
      }
    });
    child.on('close', (code) => {
      clearInterval(timer);
      if (problem || code !== 0) {
        reject(problem || new Error(`git ${args[0]} failed: ${errors.trim()}`));
      } else {
        resolve(Buffer.concat(chunks));
      }
    });
  });
}

async function savePatches(job, dir, stopReason) {
  const objects = path.join(path.dirname(job.folder), 'objects');
  fs.mkdirSync(objects, { recursive: true, mode: 0o700 });
  const shared = path.resolve(job.repo, git(job.repo, ['rev-parse', '--git-path', 'objects']).out.toString('utf8').replace(/\r?\n$/, ''));
  const env = { GIT_DIR: job.gitDir, GIT_WORK_TREE: job.folder, GIT_INDEX_FILE: path.join(dir, 'index'), GIT_OBJECT_DIRECTORY: objects, GIT_ALTERNATE_OBJECT_DIRECTORIES: shared };
  const step = watchedGit(job, dir, env, stopReason);
  const hasTree = async (id) => {
    try {
      await step(['cat-file', '-e', `${id}^{tree}`]);
      return true;
    } catch (err) {
      if (err.relayCode) {
        throw err;
      }
      return false;
    }
  };
  try {
    const known = Boolean(job.previousTree) && await hasTree(job.previousTree);
    const previous = known ? job.previousTree : job.base;
    await step(['read-tree', previous]);
    await step(['add', '-A']);
    const changedSinceBase = async (to) => splitNames(await step(['diff', '--name-only', '-z', '--no-renames', job.base, to]));
    const sentFile = path.join(path.dirname(job.folder), 'sent.json');
    const stored = readJson(sentFile);
    const sent = new Set([...(stored || []), ...await changedSinceBase(previous)]);
    for (const id of stored ? [] : chainOf(job.id)) {
      const earlier = readJson(path.join(jobDir(id), 'result.json'))?.tree;
      if (earlier && await hasTree(earlier)) {
        (await changedSinceBase(earlier)).forEach((name) => sent.add(name));
      }
    }
    const suspects = foldersWithGit(job.folder, sent);
    const staged = suspects.length > 0 ? splitNames(await step(['--literal-pathspecs', 'ls-files', '--stage', '-z', '--', ...suspects])) : [];
    const repositories = staged.filter((row) => row.startsWith('160000 ')).map((row) => `${row.slice(row.indexOf('\t') + 1)}/`);
    const madeAgain = [...sent].filter((name) => isLeaf(job.folder, name) && !repositories.some((dir) => name.startsWith(dir)));
    if (madeAgain.length > 0) {
      await step(['--literal-pathspecs', 'add', '-f', '--pathspec-from-file=-', '--pathspec-file-nul'], madeAgain.join('\0'));
    }
    const tree = (await step(['write-tree'])).toString('utf8').trim();
    const diff = (from) => step(['diff', '--binary', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/', from, tree]);
    const all = await diff(job.base);
    let last = null;
    let lastPatchError = 'git no longer has what the earlier job collected, so its changes cannot be left out. Run relay patch without --last';
    if (known || !job.previousTree) {
      try {
        last = await diff(previous);
      } catch (err) {
        if (err.relayCode !== 'too_large') {
          throw err;
        }
        lastPatchError = err.message;
      }
    }
    const names = await changedSinceBase(tree);
    const late = stopReason();
    if (late) {
      throw Object.assign(new Error(late), { relayCode: 'stopped' });
    }
    writeJson(sentFile, [...new Set([...sent, ...names])]);
    writeWhole(path.join(dir, 'all.patch'), all);
    if (last === null) {
      return { tree, patchBytes: all.length, lastPatchError };
    }
    writeWhole(path.join(dir, 'last.patch'), last);
    return { tree, patchBytes: all.length };
  } finally {
    fs.rmSync(env.GIT_INDEX_FILE, { force: true });
    fs.rmSync(`${env.GIT_INDEX_FILE}.lock`, { force: true });
  }
}

function readEvents(file, job) {
  const { events, isPlainText, isOneDocument, ownSession } = agentOf(job.agent);
  const seen = { session: null, usage: null, error: null, answer: null };
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  if (isPlainText) {
    return { ...seen, answer: text.replace(ANSI, '') };
  }
  for (const line of isOneDocument ? [text] : text.split('\n')) {
    let event;
    try {
      event = JSON.parse(line) || {};
    } catch {
      continue;
    }
    events.read(event, seen);
  }
  if (ownSession) {
    seen.session = job.session || job.id;
  }
  return { ...seen, session: SESSION_RE.test(seen.session || '') ? seen.session : null };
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

function newProgress(job, dir) {
  const tail = { file: path.join(dir, 'events.jsonl'), offset: 0 };
  const shorten = (text) => String(text).split(job.folder).join('.').split(os.homedir()).join('~').slice(0, MAX_ROW_TEXT);
  const { events, isPlainText } = agentOf(job.agent);
  const calls = new Map();
  let n = 0;
  return () => {
    if (isPlainText) {
      return;
    }
    const rows = [];
    for (const line of newLines(tail)) {
      let found;
      try {
        found = events.rows(JSON.parse(line));
      } catch {
        continue;
      }
      for (const part of found) {
        if (part.phase === 'start') {
          calls.set(part.id, { tool: part.tool, summary: part.summary });
        }
        const row = { ...calls.get(part.id), ...part };
        if (row.phase !== 'say' && !row.tool) {
          continue;
        }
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

function launch(job, dir) {
  const agent = agentOf(job.agent);
  const tool = toolInvocation(job.tool);
  const command = [tool.file, ...tool.prefix, ...agent.args(job, { answer: path.join(dir, 'answer.md'), prompt: path.join(dir, 'prompt.md'), text: agent.promptIsArgument ? fs.readFileSync(path.join(dir, 'prompt.md'), 'utf8') : null })];
  const [file, ...args] = agent.hasOwnSandbox ? command : ['bwrap', ...sandboxArgs(job, agent.state), '--', ...command];
  return { file, args };
}

export async function runJob(dir) {
  process.on('SIGHUP', () => {});
  const job = readJson(path.join(dir, 'job.json'));
  const startedAt = Date.now();
  writeJson(path.join(dir, 'owner.json'), { ...me(), startedAt });
  const out = fs.openSync(path.join(dir, 'events.jsonl'), 'a', 0o600);
  const err = fs.openSync(path.join(dir, 'stderr.txt'), 'a', 0o600);
  const agent = agentOf(job.agent);
  const { file, args } = launch(job, dir);
  const child = spawn(file, args, {
    cwd: job.folder,
    detached: !IS_WIN,
    windowsHide: true,
    stdio: ['pipe', out, err],
    env: { ...toolEnv(job.tool), ...agent.env, AGENT_LAYERS_RELAY_JOB: job.id },
  });
  if (child.pid) {
    writeJson(path.join(dir, 'codex.json'), { pid: child.pid, start: processStart(child.pid), startedAt: Date.now() });
  }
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
    const prompt = fs.readFileSync(path.join(dir, 'prompt.md'));
    child.stdin.end(agent.input ? agent.input(prompt.toString('utf8')) : prompt);
  });
  clearInterval(watch);
  if (stopped && child.pid) {
    killTree(child, 'SIGKILL');
  }
  fs.closeSync(out);
  fs.closeSync(err);
  saveProgress();
  const events = readEvents(path.join(dir, 'events.jsonl'), job);
  const answerFile = path.join(dir, 'answer.md');
  const answer = fs.existsSync(answerFile) ? fs.readFileSync(answerFile, 'utf8') : events.answer || '';
  const result = { exitCode: ended.exitCode, session: events.session || job.session || null, usage: events.usage, seconds: Math.round((Date.now() - startedAt) / 1000), answer, ...(progressError ? { progressError } : {}) };
  if (stopped) {
    Object.assign(result, { state: stopped, reason: stopped === 'timeout' ? `stopped after ${job.maxMinutes} minutes` : 'cancelled' });
  } else if (ended.exitCode === 0 && answer.trim() && (agent.hasOwnSandbox || !events.error)) {
    result.state = 'done';
  } else {
    const stderrTail = fs.readFileSync(path.join(dir, 'stderr.txt'), 'utf8').trim().slice(-2000);
    const why = ended.exitCode === 0 ? `${job.agent} ended without an answer` : `${job.agent} ended with ${ended.signal || `code ${ended.exitCode}`}`;
    Object.assign(result, { state: 'failed', reason: ended.spawnError ? `cannot start ${file}: ${ended.spawnError}` : [why, events.error || stderrTail].filter(Boolean).join(': ') });
  }
  if (job.repo && (job.write || job.previousTree)) {
    const isCancelled = () => fs.existsSync(path.join(dir, 'cancel'));
    const until = Date.now() + (stopped === 'cancelled' ? COLLECT_AFTER_CANCEL_MS : COLLECT_MS);
    const stopReason = () => {
      if (Date.now() > until || (stopped !== 'cancelled' && isCancelled())) {
        return `collecting the changes was stopped; they are still in ${job.folder}`;
      }
      return null;
    };
    try {
      Object.assign(result, await savePatches(job, dir, stopReason));
    } catch (error) {
      result.patchError = error.message;
      if (error.relayCode === 'stopped' && isCancelled()) {
        Object.assign(result, { state: 'cancelled', reason: 'cancelled' });
      }
    }
  }
  result.seconds = Math.round((Date.now() - startedAt) / 1000);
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
