import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ADAPTERS } from '../adapters/registry.js';
import { exists, listFiles, readText, writeTextAtomic } from '../util/fsx.js';
import { error, info, printable, table, warn } from '../util/log.js';
import { run } from '../util/proc.js';
import { RELAY_AGENTS } from './agents.js';
import { applyPatch } from './apply.js';
import { bundleMissing, localGit, localRepo } from './bundle.js';
import { openProgress, progressFile } from './progress.js';
import { defaultKey, ensureKey, registrationLine } from './setup.js';
import { call, callAgain, followAgain, relayError, sleep } from './transport.js';

const EXIT_CODES = { E_RELAY_INPUT: 2, E_RELAY_CONNECTION: 4 };
const COMMON = { json: 'switch', quiet: 'switch', q: 'switch', home: 'value', source: 'value' };
const COMMANDS = {
  add: { run: cmdAdd, args: [1, 1], flags: { host: 'value', port: 'value', key: 'value', node: 'value', codex: 'value', agents: 'value' }, usage: 'relay add <name> --host <user@address> [--port <n>] [--key <file>] [--node <path>] [--agents <id>=<path>,...]' },
  list: { run: cmdList, args: [0, 0], flags: {}, usage: 'relay list [--json]' },
  remove: { run: cmdRemove, args: [1, 1], flags: {}, usage: 'relay remove <name>' },
  send: { run: cmdSend, args: [1, 2], flags: { repo: 'value', dir: 'value', write: 'switch', continue: 'value', agent: 'value', model: 'value', 'prompt-file': 'value', 'no-wait': 'switch', 'max-minutes': 'value' }, usage: 'relay send <name> [<prompt>] [--agent <id>] [--prompt-file <file>] [--repo <remote repo> [--write] | --dir <remote folder> | --continue <job> [--write]] [--model <m>] [--max-minutes <n>] [--no-wait] [--json]' },
  result: { run: cmdResult, args: [1, 1], flags: { 'no-wait': 'switch' }, usage: 'relay result <job> [--no-wait] [--json]' },
  patch: { run: cmdPatch, args: [1, 1], flags: { last: 'switch', out: 'value', apply: 'switch' }, usage: 'relay patch <job> [--last] [--out <file> | --apply]' },
  cancel: { run: cmdCancel, args: [1, 1], flags: {}, usage: 'relay cancel <job>' },
  clean: { run: cmdClean, args: [1, 1], flags: { local: 'switch' }, usage: 'relay clean <job> [--local]' },
};
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const JOB_RE = /^[0-9a-z][0-9a-z-]{0,63}$/;
const TARGET_RE = /^(?:[A-Za-z_][A-Za-z0-9._-]*@)?[A-Za-z0-9][A-Za-z0-9.:-]*$/;
const REMOTE_COMMAND_RE = /^[A-Za-z0-9/~][A-Za-z0-9._/~+-]*$/;
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/;
const SENDING_MS = 60 * 60000;
const MAY_HAVE_STARTED = new Set(['E_RELAY_CONNECTION', 'E_RELAY_REMOTE', 'E_RELAY_NOT_STARTED']);
const PROGRESS_WIDTH = 160;
const DEFAULT_MINUTES = 60;
const MAX_MINUTES = 1440;

function inputError(message) {
  return relayError('input', message);
}

function flagProblem(flags, kinds) {
  for (const [key, value] of Object.entries(flags)) {
    const kind = Object.prototype.hasOwnProperty.call(kinds, key) ? kinds[key] : null;
    if (kind === null) {
      return `unknown option --${key}`;
    }
    if (kind === 'switch' && value !== true) {
      return `--${key} takes no value`;
    }
    if (kind === 'value' && (typeof value !== 'string' || !value)) {
      return `--${key} needs a value`;
    }
  }
  return null;
}

export async function relayCommand(ctx, flags, positional) {
  const [sub, ...args] = positional;
  if (!Object.prototype.hasOwnProperty.call(COMMANDS, sub)) {
    error(`${sub ? `unknown relay command "${sub}"` : 'missing relay command'}. Run "agent-layers help".`);
    return 2;
  }
  const command = COMMANDS[sub];
  const issue = args.length < command.args[0] || args.length > command.args[1] ? 'wrong number of arguments' : flagProblem(flags, { ...COMMON, ...command.flags });
  if (issue) {
    error(`${issue}. usage: agent-layers ${command.usage}`);
    return 2;
  }
  try {
    return await command.run(ctx, flags, ...args);
  } catch (err) {
    if (!String(err.code).startsWith('E_RELAY_')) {
      throw err;
    }
    error(printable(err.message));
    return EXIT_CODES[err.code] || 1;
  }
}

function relayDir(ctx) {
  return path.join(ctx.paths.stateDir, 'relay');
}

function readStored(file, fallback) {
  const stored = readText(file);
  return stored ? JSON.parse(stored.text) : fallback;
}

function writeStored(file, value) {
  writeTextAtomic(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

function loadHosts(ctx) {
  return readStored(path.join(relayDir(ctx), 'hosts.json'), {});
}

function keepPrivate(ctx) {
  for (const dir of [relayDir(ctx), jobsDir(ctx)]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
  }
}

function saveHosts(ctx, hosts) {
  keepPrivate(ctx);
  writeStored(path.join(relayDir(ctx), 'hosts.json'), hosts);
}

function getHost(ctx, name) {
  const hosts = loadHosts(ctx);
  if (!Object.prototype.hasOwnProperty.call(hosts, name)) {
    throw inputError(`no relay PC named "${name}". Known: ${Object.keys(hosts).join(', ') || 'none'}. Add one with: agent-layers relay add <name> --host <user@address>`);
  }
  return hosts[name];
}

function jobsDir(ctx) {
  return path.join(relayDir(ctx), 'jobs');
}

function jobFile(ctx, id) {
  if (!JOB_RE.test(id)) {
    throw inputError(`bad job id: ${id}`);
  }
  return path.join(jobsDir(ctx), `${id}.json`);
}

function getJob(ctx, id) {
  const job = readStored(jobFile(ctx, id), null);
  if (!job) {
    throw inputError(`this PC did not send a job ${id}. See: agent-layers relay list`);
  }
  return job;
}

function matching(value, pattern, label) {
  if (value !== undefined && !pattern.test(value)) {
    throw inputError(`cannot use ${label}: ${value}`);
  }
  return value;
}

function numberIn(value, min, max, label) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw inputError(`${label} must be a whole number from ${min} to ${max}`);
  }
  return n;
}

function remoteFolder(value, label) {
  if (value !== undefined && (/^[A-Za-z]:[\\/]/.test(value) || value.includes('\\'))) {
    throw inputError(`${label} must be a folder on the other PC, but it is a Windows path: ${value}. Git Bash rewrites paths that start with "/"; give the path relative to the remote home folder instead, for example work/my-repo`);
  }
  return value;
}

function agentId(value) {
  if (!Object.prototype.hasOwnProperty.call(RELAY_AGENTS, value)) {
    const known = ADAPTERS.find((adapter) => adapter.id === value);
    throw inputError(`${known ? `${known.name} has no command that answers one prompt and ends, so it cannot receive jobs` : `unknown agent "${value}"`}. Can receive: ${Object.keys(RELAY_AGENTS).join(', ')}`);
  }
  return value;
}

function agentPaths(flags) {
  const paths = flags.codex ? { codex: flags.codex } : {};
  for (const entry of flags.agents?.split(',') || []) {
    const at = entry.indexOf('=');
    if (at < 1 || at === entry.length - 1) {
      throw inputError('--agents needs <id>=<path>, for example claude=.local/bin/claude');
    }
    paths[agentId(entry.slice(0, at))] = entry.slice(at + 1);
  }
  return paths;
}

function cmdAdd(ctx, flags, name) {
  matching(name, NAME_RE, 'the name (lowercase letters, digits and "-")');
  if (!flags.host) {
    throw inputError(`missing --host. usage: agent-layers ${COMMANDS.add.usage}`);
  }
  const host = {
    target: matching(flags.host, TARGET_RE, '--host'),
    port: flags.port === undefined ? null : numberIn(flags.port, 1, 65535, '--port'),
    key: flags.key ? path.resolve(flags.key) : defaultKey(ctx),
    node: matching(flags.node, REMOTE_COMMAND_RE, '--node') || 'node',
    agents: agentPaths(flags),
  };
  const known = loadHosts(ctx);
  const old = Object.prototype.hasOwnProperty.call(known, name) ? known[name] : null;
  const left = storedJobs(ctx).filter((j) => j.host === name);
  if (old && left.length && (old.target !== host.target || old.port !== host.port)) {
    throw inputError(`${name} is ${old.target} and still has ${left.length} job(s) there. Use another name, or remove those jobs first with: agent-layers relay clean <job>`);
  }
  if (flags.key ? !exists(host.key) : ensureKey(host.key)) {
    if (flags.key) {
      throw inputError(`no key file at ${host.key}`);
    }
    info(`Created a key for relay only: ${host.key}`);
  }
  let hello;
  try {
    hello = call(host, { op: 'hello', agents: host.agents });
  } catch (err) {
    return explainAddFailure(host, name, err);
  }
  const missing = Object.keys(host.agents).find((id) => !hello.agents.some((agent) => agent.id === id));
  if (!hello.git || missing || !hello.agents.length) {
    throw relayError('setup', `connected to ${hello.host}, but it cannot run ${hello.git ? host.agents[missing] || 'any agent' : 'git'}. ${hello.git ? 'Pass the full path with --agents <id>=<path>' : 'Install git there'}, then run this command again`);
  }
  saveHosts(ctx, { ...loadHosts(ctx), [name]: host });
  if (flags.json) {
    info(JSON.stringify({ name, ...host, hello }, null, 2));
  } else {
    info(printable(`Added ${name}: ${hello.user}@${hello.host} (${hello.platform}), node ${hello.node}, ${hello.git}\nCan receive jobs: ${hello.agents.map((agent) => `${agent.id} (${agent.version})`).join(', ')}`));
  }
  for (const agent of hello.agents.filter((found) => found.loggedIn === false)) {
    warn(`${agent.label} on ${name} is not logged in. Log in there before you send it a job`);
  }
  if (hello.sandboxProblem) {
    warn(`every agent except Codex is refused on ${name}: ${hello.sandboxProblem}`);
  }
  if (hello.platform.startsWith('win32')) {
    warn('a Windows PC as the receiver has not been tested over SSH');
  }
  return 0;
}

function explainAddFailure(host, name, err) {
  const ssh = `ssh ${host.port ? `-p ${host.port} ` : ''}${host.target}`;
  if (/Permission denied/i.test(err.message)) {
    info(`${host.target} does not accept the relay key yet. Paste this line into a terminal on that PC, logged in as that user:\n\n${registrationLine(host)}\n\nThen run the same "relay add ${name}" command again.`);
    return 3;
  }
  if (/Host key verification failed/i.test(err.message)) {
    info(`This PC has not connected to ${host.target} before. Run "${ssh}" once in a terminal, compare the fingerprint, accept it, then run the same command again.`);
    return 3;
  }
  if (/(node|command).*not found|not found.*node/i.test(err.message)) {
    throw relayError('setup', `connected, but ${host.target} cannot find ${host.node}. Install Node.js 18.17 or later there, or pass its full path with --node`);
  }
  throw err;
}

function agentName(job) {
  return job.agent || 'codex';
}

function storedJobs(ctx) {
  return listFiles(jobsDir(ctx), { recursive: false }).filter((f) => f.rel.endsWith('.json')).map((f) => readStored(f.abs, null));
}

function cmdList(ctx, flags) {
  const hosts = loadHosts(ctx);
  const jobs = storedJobs(ctx);
  if (flags.json) {
    info(JSON.stringify({ hosts, jobs }, null, 2));
    return 0;
  }
  if (!Object.keys(hosts).length) {
    info('No relay PC yet. Add one with: agent-layers relay add <name> --host <user@address>');
    return 0;
  }
  table(Object.entries(hosts).map(([name, h]) => [name, `${h.target}${h.port ? `:${h.port}` : ''}`]), ['name', 'host']);
  if (jobs.length) {
    info('');
    table(jobs.map((j) => [j.id, j.host, agentName(j), j.write ? 'write' : 'read-only', j.parent || '-', printable(j.title)]), ['job', 'pc', 'agent', 'access', 'continues', 'prompt']);
  }
  return 0;
}

function cmdRemove(ctx, flags, name) {
  getHost(ctx, name);
  const left = storedJobs(ctx).filter((j) => j.host === name);
  if (left.length) {
    throw inputError(`${name} still has ${left.length} job(s) in the list. Remove them first with: agent-layers relay clean <job>`);
  }
  const hosts = loadHosts(ctx);
  const { key } = hosts[name];
  delete hosts[name];
  saveHosts(ctx, hosts);
  info(`Removed ${name}. The key stays at ${key}; to revoke it, delete the line ending in "agent-layers-relay" from ~/.ssh/authorized_keys on that PC.`);
  return 0;
}

async function readPrompt(flags, inline) {
  if (inline !== undefined && flags['prompt-file']) {
    throw inputError('give the prompt once: as text, with --prompt-file, or on standard input');
  }
  let prompt = inline;
  if (flags['prompt-file']) {
    const stored = readText(path.resolve(flags['prompt-file']), { strict: true });
    if (!stored) {
      throw inputError(`no file at ${flags['prompt-file']}`);
    }
    prompt = stored.text;
  } else if (prompt === undefined) {
    if (process.stdin.isTTY) {
      throw inputError('no prompt. Give it as text, with --prompt-file, or on standard input');
    }
    const chunks = [];
    for await (const chunk of process.stdin) {
      chunks.push(chunk);
    }
    prompt = Buffer.concat(chunks).toString('utf8');
  }
  if (!prompt.trim()) {
    throw inputError('the prompt is empty');
  }
  return prompt;
}

function newJobId() {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  return `${stamp}-${crypto.randomBytes(3).toString('hex')}`;
}

function retryNote(err, seconds) {
  warn(printable(`connection lost, trying again in ${seconds}s: ${err.message.split('\n')[0]}`));
}

function repositoryRequest(ctx, host, flags) {
  const repo = localRepo(ctx.cwd);
  const base = localGit(repo, ['rev-parse', 'HEAD']);
  if (localGit(repo, ['status', '--porcelain'])) {
    warn('uncommitted changes in this repository are not sent; the job works on your last commit');
  }
  const remote = call(host, { op: 'refs', repo: flags.repo, base });
  if (remote.hasBase) {
    return { repo: flags.repo, base };
  }
  const bundle = bundleMissing(repo, base, remote.commits);
  process.stderr.write(`Sending ${bundle.commits} commit(s) that the other PC does not have\n`);
  return { repo: flags.repo, base, bundle: bundle.data };
}

async function startJob(host, request) {
  try {
    return call(host, { op: 'start', ...request }, { timeoutSeconds: 300 });
  } catch (err) {
    if (err.code !== 'E_RELAY_CONNECTION') {
      throw err;
    }
    retryNote(err, 5);
  }
  await sleep(5000);
  try {
    return await callAgain(host, { op: 'status', id: request.id }, { onRetry: retryNote });
  } catch (err) {
    if (err.code === 'E_RELAY_NOT_FOUND') {
      throw relayError('connection', `the connection was lost and the other PC has no job ${request.id} yet`);
    }
    throw err;
  }
}

async function cmdSend(ctx, flags, name, inline) {
  if (process.env.AGENT_LAYERS_RELAY_JOB) {
    throw inputError('this is already a relay job, and a relay job cannot send another one. Put what you need in your answer');
  }
  const host = getHost(ctx, name);
  if ([flags.repo, flags.dir, flags.continue].filter(Boolean).length > 1) {
    throw inputError('use only one of --repo, --dir and --continue');
  }
  if (flags.write && !flags.repo && !flags.continue) {
    throw inputError('--write needs --repo: changes are made only in a separate worktree');
  }
  remoteFolder(flags.repo, '--repo');
  remoteFolder(flags.dir, '--dir');
  matching(flags.model, MODEL_RE, '--model');
  const maxMinutes = flags['max-minutes'] === undefined ? DEFAULT_MINUTES : numberIn(flags['max-minutes'], 1, MAX_MINUTES, '--max-minutes');
  const parent = flags.continue ? getJob(ctx, flags.continue) : null;
  if (parent && parent.host !== name) {
    throw inputError(`job ${parent.id} ran on ${parent.host}, not on ${name}`);
  }
  const agent = agentId(flags.agent || (parent ? agentName(parent) : 'codex'));
  if (parent && agent !== agentName(parent)) {
    throw inputError(`job ${parent.id} ran on ${agentName(parent)}, so only ${agentName(parent)} can continue it`);
  }
  const prompt = await readPrompt(flags, inline);
  const id = newJobId();
  const where = flags.repo ? repositoryRequest(ctx, host, flags) : { dir: flags.dir };
  if (JSON.stringify(getHost(ctx, name)) !== JSON.stringify(host)) {
    throw inputError(`${name} was registered again while this command was waiting, so nothing was sent. Run it again`);
  }
  const base = parent ? parent.base : where.base || null;
  const file = jobFile(ctx, id);
  keepPrivate(ctx);
  const job = { id, host: name, agent, write: Boolean(flags.write), base, parent: parent ? parent.id : null, title: prompt.trim().split('\n')[0].slice(0, 60), sentAt: new Date().toISOString(), senderPid: process.pid };
  writeStored(file, job);
  const { senderPid, ...sent } = job;
  const noteSent = () => {
    if (fs.existsSync(file)) {
      writeStored(file, sent);
    }
  };
  let started;
  try {
    started = await startJob(host, { ...where, id, prompt, write: Boolean(flags.write), parent: parent?.id, model: flags.model, agent, tool: host.agents?.[agent] || (agent === 'codex' ? host.codex : undefined), maxMinutes });
  } catch (err) {
    if (MAY_HAVE_STARTED.has(err.code)) {
      noteSent();
      throw relayError(err.code.slice('E_RELAY_'.length), `${err.message}\nThe job may still have started. Check "agent-layers relay result ${id}" before you send it again`);
    }
    fs.rmSync(file, { force: true });
    throw err;
  }
  noteSent();
  const progress = openProgress(jobsDir(ctx), job);
  progress.accepted();
  if (flags['no-wait']) {
    const { state = 'running', reason } = started;
    progress.end({ ...started, state });
    if (reason) {
      process.stderr.write(`${printable(`Job ${id}: ${state} (${reason})`)}\n`);
    }
    info(flags.json ? JSON.stringify({ id, host: name, state }) : id);
    return ['running', 'done'].includes(state) ? 0 : 1;
  }
  process.stderr.write(`Job ${id} started on ${name}\n`);
  return waitAndPrint(ctx, host, job, flags);
}

function cmdResult(ctx, flags, id) {
  const job = getJob(ctx, id);
  return waitAndPrint(ctx, getHost(ctx, job.host), job, flags);
}

function printRow(row, hasStarted) {
  const name = `${row.tool} ${row.summary || ''}`;
  const text = { start: name, ok: hasStarted ? null : name, failed: `${hasStarted ? row.tool : name} failed`, say: row.text }[row.phase];
  if (text) {
    process.stderr.write(`  ${printable(text).replace(/\s+/g, ' ').slice(0, PROGRESS_WIDTH)}\n`);
  }
}

async function waitAndPrint(ctx, host, job, flags) {
  const { id } = job;
  const progress = openProgress(jobsDir(ctx), job);
  const started = new Set();
  const onMessage = ({ row }) => {
    const added = row ? progress.add(row) : progress.beat();
    if (added && process.stderr.isTTY && !flags.json) {
      printRow(added, started.has(added.id));
      started.add(added.id);
    }
  };
  let view;
  try {
    if (flags['no-wait']) {
      view = await callAgain(host, { op: 'status', id }, { onRetry: retryNote });
    } else {
      progress.accepted();
      do {
        view = await followAgain(host, { id, after: progress.last }, { onMessage, onRetry: retryNote });
      } while (view.state === 'running');
    }
    progress.end(view);
  } catch (err) {
    if (err.code === 'E_RELAY_CONNECTION') {
      throw relayError('connection', `${err.message}\nThe job is not affected. Get its result later with: agent-layers relay result ${id}`);
    }
    throw err;
  }
  if (flags.json) {
    info(JSON.stringify(view, null, 2));
  } else {
    printView(view, RELAY_AGENTS[agentName(job)].label);
  }
  return { done: 0, running: 3 }[view.state] ?? 1;
}

function printView(view, writer) {
  if (view.answer?.trim()) {
    info(printable(view.answer.trimEnd()));
  }
  const notes = [`${view.answer?.trim() ? `The text above was written by ${writer} on the other PC; check it before you rely on it.\n` : ''}Job ${view.id}: ${view.state}${view.seconds === undefined ? '' : ` in ${view.seconds}s`}${view.reason ? ` (${view.reason})` : ''}`];
  if (view.patchBytes) {
    notes.push(`Code changes: ${view.patchBytes} bytes. Review: agent-layers relay patch ${view.id}   Apply here: agent-layers relay patch ${view.id} --apply`);
  }
  if (view.patchError) {
    notes.push(`The code changes could not be collected: ${view.patchError}`);
  }
  if (view.progressError) {
    notes.push(`Live progress stopped early: ${view.progressError}`);
  }
  process.stderr.write(`${printable(notes.join('\n'))}\n`);
}

async function cmdPatch(ctx, flags, id) {
  if (flags.apply && flags.out) {
    throw inputError('use only one of --apply and --out');
  }
  const job = getJob(ctx, id);
  const repo = flags.apply ? localRepo(ctx.cwd) : null;
  if (repo && run('git', ['cat-file', '-e', `${job.base}^{commit}`], { cwd: repo }).code !== 0) {
    throw inputError(`${repo} does not have the commit this job started from. Run the command in the repository you sent it from`);
  }
  const reply = await callAgain(getHost(ctx, job.host), { op: 'patch', id, last: Boolean(flags.last) }, { onRetry: retryNote });
  const patch = Buffer.from(reply.patch, 'base64');
  if (!patch.length) {
    process.stderr.write('No code changes\n');
    return 0;
  }
  if (flags.out) {
    fs.writeFileSync(path.resolve(flags.out), patch, { flag: 'wx' });
    info(`Saved ${path.resolve(flags.out)}`);
    return 0;
  }
  if (!flags.apply) {
    process.stdout.write(process.stdout.isTTY ? printable(patch.toString('utf8')) : patch);
    return 0;
  }
  let applied;
  try {
    applied = applyPatch(repo, patch, path.join(relayDir(ctx), 'backup', `${id}-${Date.now()}`));
  } catch (err) {
    if (err.code === 'E_RELAY_NO_FIT' && job.parent && !flags.last) {
      err.message += `\nThis patch holds every change since the first job. If you already applied the one from ${job.parent}, use --last`;
    }
    throw err;
  }
  if (applied.links) {
    warn('these changes add a symbolic link. Check where it points before you use it');
  }
  info(`Applied to ${repo} (${job.parent && !flags.last ? 'every change since the first job' : 'the changes of this job'}). Nothing is staged or committed.`);
  return 0;
}

async function cmdCancel(ctx, flags, id) {
  const job = getJob(ctx, id);
  const view = await callAgain(getHost(ctx, job.host), { op: 'cancel', id }, { onRetry: retryNote });
  openProgress(jobsDir(ctx), job).end(view);
  info(flags.json ? JSON.stringify(view, null, 2) : `Job ${id}: ${view.state}`);
  return 0;
}

function connectedJobs(ctx, id) {
  const jobs = storedJobs(ctx);
  const ids = new Set([id]);
  for (const known of ids) {
    for (const job of jobs) {
      if (job.parent === known) {
        ids.add(job.id);
      } else if (job.id === known && job.parent) {
        ids.add(job.parent);
      }
    }
  }
  return [...ids];
}

function isBeingSent(ctx, id) {
  const { senderPid, sentAt } = storedJobs(ctx).find((job) => job.id === id) || {};
  if (!senderPid || Date.now() - Date.parse(sentAt) > SENDING_MS) {
    return false;
  }
  try {
    process.kill(senderPid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

async function cmdClean(ctx, flags, id) {
  const job = getJob(ctx, id);
  const cleaned = new Set();
  const connected = connectedJobs(ctx, id);
  const sending = flags.local ? null : connected.find((next) => isBeingSent(ctx, next));
  if (sending) {
    throw relayError('busy', `job ${sending} is still being sent, so nothing was removed. Try again when the send command has ended`);
  }
  for (const next of connected) {
    if (flags.local || cleaned.has(next)) {
      cleaned.add(next);
      continue;
    }
    try {
      const reply = await callAgain(getHost(ctx, job.host), { op: 'clean', id: next }, { onRetry: retryNote });
      reply.cleaned.forEach((done) => cleaned.add(done));
      reply.notes.forEach((note) => warn(printable(note)));
    } catch (err) {
      if (err.code !== 'E_RELAY_NOT_FOUND') {
        throw err;
      }
    }
    cleaned.add(next);
  }
  for (const done of cleaned) {
    fs.rmSync(jobFile(ctx, done), { force: true });
    fs.rmSync(progressFile(jobsDir(ctx), done), { force: true });
  }
  const ids = [...cleaned];
  if (flags.local) {
    warn(`files of these jobs may remain on ${job.host} in ~/.agent-layers/relay/jobs`);
  }
  info(flags.json ? JSON.stringify({ cleaned: ids }) : `Removed from ${flags.local ? 'this PC only' : job.host}: ${ids.join(', ')}`);
  return 0;
}
