import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseJsonc } from '../formats/jsonc.js';
import { sha256 } from '../util/fsx.js';
import { error, info, printable, warn } from '../util/log.js';
import { runWorkflow, wasInterrupted } from './engine.js';
import { findLeftovers, TREE_KILL_METHOD, TREE_KILL_SUPPORTED } from './process.js';
import { commandVersion, createProvider, providerProblem } from './provider.js';
import { formatReport, reportView } from './report.js';
import { baselineMatches, blockedRulingLimit, environmentRepairLimit, hashJson, isUnreadableResult, normalizePolicy, scopeWideningLimit, validatePlan, validateRoleResult } from './schema.js';
import { acquireRun, addedWritePaths, cancelRequested, commitRun, createRun, extendBudget, extendedBudget, policySecretIssues, findSecretAssignment, readArtifact, readRun, readRunOwner, releaseRun, remainingBudget, requestCancel, sanitizeEventData, writeArtifact } from './store.js';
import { checkCommandProblem, childEnv, CONFIG_FOLDER_ENV, runChecks, runSetup } from './verify.js';
import { checkChanges, compareFingerprints, createWorktree, describeWorktree, inspectRepository, pathLengthFacts, removeWorktree, restoreWorktree, resultPatch, sourceFingerprint, worktreePath } from './workspace.js';
import { buildHandoff, parsePolicyText, fingerprintArtifacts } from './assignment.js';

const READ_ONLY_ROLES = ['reviewer', 'auditor', 'arbiter'];
const ENDED_STATUSES = ['SUCCEEDED', 'FAILED', 'CANCELLED'];
const EXIT_BY_STATUS = { SUCCEEDED: 0, FAILED: 1, CANCELLED: 130 };
const BUDGET_STOPS = ['maxAgentCalls', 'runTimeoutSeconds'];
const BUDGET_FLAGS = [['add-agent-calls', 'agentCalls'], ['add-seconds', 'activeSeconds']];
const EXIT_WAITING = 3;
const EXIT_CANCELLED = 130;
const MAX_DIFF_CHARS = 512 * 1024;
const MAX_LOG_CHARS = 64 * 1024;
const MAX_LISTED = 20;
const MAX_CHANGED_FILES = 200;
const STDERR_LINES_SHOWN = 5;
const HOOK_PROGRESS = /^hook: \w+( Completed)?\s*$/;
const CANCEL_POLL_MS = 500;
const CANCEL_WAIT_MS = 30000;
const CANCEL_WAIT_POLL_MS = 100;
const LOG_LINES_SENT = 40;
const LONG_PATH_LIMIT = 260;

function delay(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function invalid(message, issues = []) {
  const lines = issues.map((i) => `\n  - ${i.where}: ${i.msg}`).join('');
  return Object.assign(new Error(`${message}${lines}`), { code: 'E_WORKFLOW_INVALID' });
}

function plannerError(message) {
  return Object.assign(new Error(message), { code: 'E_WORKFLOW_PLANNER' });
}

function environmentError(message) {
  return Object.assign(new Error(message), { code: 'E_WORKFLOW_ENVIRONMENT' });
}

function readInputFile(file, flag) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    throw invalid(`cannot read ${flag} ${file}: ${err.code || err.message}`);
  }
}

function readPolicy(file) {
  const text = readInputFile(file, '--config');
  let raw;
  try {
    raw = parsePolicyText(text, (value) => parseJsonc(value, file));
  } catch (err) {
    throw invalid(`--config ${file} is not valid JSONC: ${err.message}`);
  }
  const { policy, issues } = normalizePolicy(raw);
  if (!policy) {
    throw invalid(`the workflow policy ${file} is invalid`, issues);
  }
  const secrets = policySecretIssues(policy);
  if (secrets.length > 0) {
    throw invalid(`the workflow policy ${file} holds a secret`, secrets);
  }
  return { raw, policy };
}

function repository(flags) {
  return inspectRepository(path.resolve(typeof flags.path === 'string' ? flags.path : '.'));
}

function assertClean(repo) {
  if (repo.uncommitted.length > 0) {
    const listed = repo.uncommitted.slice(0, MAX_LISTED).map((c) => `\n  ${c.status} ${c.path}`).join('');
    const more = repo.uncommitted.length > MAX_LISTED ? `\n  and ${repo.uncommitted.length - MAX_LISTED} more` : '';
    throw invalid(`${repo.root} has uncommitted changes, which a workflow would not see; commit or stash them first:${listed}${more}`);
  }
}

function assertCommandsStart(policy) {
  const problem = providerProblem(policy) || checkCommandProblem(policy.setup, childEnv(), 'setup command') || checkCommandProblem(policy.checks);
  if (problem) {
    throw invalid(problem);
  }
}

function commandLine(command, args) {
  return [command, ...args].join(' ');
}

function policyCommandLine({ command, args, cwd }) {
  return `${sanitizeEventData(commandLine(command, args))}${cwd === '.' ? '' : ` (in ${cwd})`}`;
}

function progress(flags, message) {
  if (!flags.quiet && !flags.q) {
    process.stderr.write(`${printable(message)}\n`);
  }
}

function commandProfiles(policy, versions = null) {
  if (policy.schemaVersion === 2) {
    return Object.entries(policy.agents).map(([id, p]) => ({ command: p.command, argLists: [p.args], env: childEnv(p.env), version: async () => versions[id] }));
  }
  const { command, args, roleArgs, env } = policy.provider;
  return [{ command, argLists: [args, ...Object.values(roleArgs)], env: childEnv(env), version: async () => versions ?? commandVersion(policy) }];
}

async function boardArgs(board, policy, versions, flags) {
  if (!board) {
    return undefined;
  }
  const { notes, callArgs } = await board.connect(commandProfiles(policy, versions));
  for (const note of notes) {
    progress(flags, note);
  }
  return callArgs;
}

function abortOnSignals(outer) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.once('SIGINT', abort);
  process.once('SIGTERM', abort);
  if (outer) {
    if (outer.aborted) {
      abort();
    } else {
      outer.addEventListener('abort', abort, { once: true });
    }
  }
  return {
    signal: controller.signal,
    cancel: abort,
    dispose() {
      process.off('SIGINT', abort);
      process.off('SIGTERM', abort);
      if (outer) {
        outer.removeEventListener('abort', abort);
      }
    },
  };
}

function watchCancelRequest(handle, cancel) {
  const timer = setInterval(() => {
    if (!cancelRequested(handle)) {
      return;
    }
    clearInterval(timer);
    try {
      commitRun(handle, 'cancel.requested');
    } catch (err) {
      warn(`the cancel request could not be recorded: ${err.message}`);
    }
    cancel();
  }, CANCEL_POLL_MS);
  timer.unref();
  return () => clearInterval(timer);
}

function processTracker(handle) {
  return {
    starting(what) {
      commitRun(handle, 'process.starting', what);
    },
    started(what, { pid, pgid, startTime }) {
      commitRun(handle, 'process.started', { ...what, pid, pgid, startTime });
    },
    ended(what, result) {
      commitRun(handle, 'process.ended', {
        ...what,
        pid: result && result.owner ? result.owner.pid : null,
        confirmed: !result || !result.started || result.tree.confirmed,
        remaining: result ? result.tree.remaining.length : 0,
      });
    },
  };
}

function checkRealProcesses(records) {
  return TREE_KILL_SUPPORTED ? { confirmed: true, leftovers: findLeftovers(records) } : { confirmed: false, leftovers: [] };
}

function warnFailure(kind, request, result) {
  const shown = result.stderr.tail.trim().split('\n').filter((line) => !HOOK_PROGRESS.test(line)).slice(-STDERR_LINES_SHOWN).map((line) => printable(sanitizeEventData(line))).join('\n  ');
  warn(`the ${request.role} call: ${kind}${shown === '' ? '' : `\n  ${shown}`}`);
}

async function callWithRetries(provider, request, limits, count) {
  for (let retry = 0; ; retry += 1) {
    if (count.calls >= limits.maxAgentCalls) {
      throw plannerError(`maxAgentCalls (${limits.maxAgentCalls}) was reached while planning`);
    }
    count.calls += 1;
    try {
      const result = await provider.call(request);
      return isUnreadableResult(result) ? undefined : result;
    } catch (err) {
      if (!err.transport || retry >= limits.maxTransportRetries) {
        throw err;
      }
    }
  }
}

async function planSteps(provider, policy, goal, count) {
  const shared = {
    role: 'planner',
    stepId: 'plan',
    goal,
    allowedWritePaths: policy.allowedWritePaths,
    protectedPaths: policy.protectedPaths,
    checks: policy.checks.map(({ id, command, args }) => ({ id, command, args })),
    requiredChecks: policy.requiredChecks,
    maxSteps: policy.limits.maxSteps,
    ...(policy.schemaVersion === 2 ? { originalGoal: goal } : {}),
  };
  let issues = [];
  let previousAnswer = null;
  for (let planRepairs = 0; ; planRepairs += 1) {
    const plan = await callWithRetries(provider, { ...shared, attempt: planRepairs + 1, issues, previousAnswer }, policy.limits, count);
    if (count.trace) {
      count.trace.push({ type: 'planner.answer', attempt: planRepairs + 1, result: plan ?? null });
    }
    if (policy.schemaVersion === 2 && findSecretAssignment(JSON.stringify(plan) || '') !== null) {
      throw plannerError('the v2 plan contains a secret-looking assignment; no run was created');
    }
    issues = validatePlan(plan, policy, { usedAgentCalls: count.calls });
    if (issues.length === 0) {
      return { plan, planRepairs };
    }
    if (planRepairs >= policy.limits.maxPlanRepairs) {
      const lines = issues.map((i) => `\n  - ${i.where}: ${i.msg}`).join('');
      throw plannerError(`the planner did not return a valid plan:${lines}`);
    }
    previousAnswer = plan === undefined ? null : plan;
  }
}

function assertWorktreeRootOutside(policy, repo) {
  if (policy.worktreeRoot === undefined) {
    return;
  }
  const relative = path.relative(repo.root, path.resolve(policy.worktreeRoot));
  if (relative === '' || (relative.split(path.sep)[0] !== '..' && !path.isAbsolute(relative))) {
    throw invalid(`worktreeRoot ${policy.worktreeRoot} is inside the repository ${repo.root}; choose a folder outside it`);
  }
}

function environmentFacts(ctx, repo, policy) {
  const configFolders = Object.fromEntries(CONFIG_FOLDER_ENV.filter((name) => process.env[name] !== undefined).map((name) => [name, process.env[name]]));
  return { os: process.platform, configFolders, ...(process.platform === 'win32' ? { paths: pathLengthFacts(ctx, repo.root, policy.worktreeRoot) } : {}) };
}

function pathLine({ worktreeFolder, longestTrackedPath, longPathsEnabled, gitLongPaths }) {
  const enabled = longPathsEnabled === null ? 'unknown' : longPathsEnabled ? 'on' : 'off';
  return `the worktree folder takes ${worktreeFolder} characters and the longest tracked path ${longestTrackedPath}; LongPathsEnabled ${enabled}, core.longpaths ${gitLongPaths ?? 'not set'}`;
}

function showEnvironment(flags, facts) {
  const folders = Object.entries(facts.configFolders);
  if (folders.length > 0) {
    progress(flags, `AI CLI config folders passed on: ${folders.map(([name, value]) => `${name}=${value}`).join(', ')}`);
  }
  if (facts.paths) {
    const { worktreeFolder, longestTrackedPath } = facts.paths;
    if (worktreeFolder + longestTrackedPath >= LONG_PATH_LIMIT) {
      warn(`paths: ${pathLine(facts.paths)}; together they reach ${LONG_PATH_LIMIT} characters, which git and other programs may refuse; a short worktreeRoot in the policy shortens the worktree folder`);
    } else {
      progress(flags, `paths: ${pathLine(facts.paths)}`);
    }
  }
}

function newWorktree(ctx, repo, policy, facts) {
  try {
    return createWorktree(ctx, crypto.randomUUID(), { root: repo.root, baseCommit: repo.baseCommit, worktreeRoot: policy.worktreeRoot });
  } catch (err) {
    if (facts.paths && /filename too long/i.test(err.message)) {
      err.message = `${err.message}\n  ${pathLine(facts.paths)}\n  run "git config core.longpaths true" in ${repo.root}, or set worktreeRoot in the policy to a short folder, and plan again`;
    }
    throw err;
  }
}

function failureLine(f) {
  return `${f.kind} "${f.id}": exit ${f.exitCode}${f.timedOut ? ' (timed out)' : ''}, expected to ${f.expected}: ${f.command}`;
}

function failureEntry(kind, item, result, expected) {
  return { kind, id: result.id, command: policyCommandLine(item), exitCode: result.exitCode, timedOut: result.timedOut, expected, stdout: result.stdout.slice(-LOG_LINES_SENT), stderr: result.stderr.slice(-LOG_LINES_SENT) };
}

async function preparationFailures(policy, worktree, signal) {
  const setup = await runSetup({ setup: policy.setup, worktree: worktree.path, signal });
  const failedSetup = setup.find((r) => r.exitCode !== 0);
  if (failedSetup) {
    return [failureEntry('setup', policy.setup.find((item) => item.id === failedSetup.id), failedSetup, 'pass')];
  }
  const results = await runChecks({ checks: policy.checks, checkIds: policy.checks.map((c) => c.id), worktree: worktree.path, signal, startFailureIsResult: true });
  return results.flatMap((r) => {
    const check = policy.checks.find((c) => c.id === r.id);
    return baselineMatches(check.baseline, r) ? [] : [failureEntry('check', check, r, check.baseline)];
  });
}

function answerLines(answer) {
  if (answer === null) {
    return '';
  }
  const shown = (value) => printable(sanitizeEventData(String(value)));
  const needs = Array.isArray(answer.needsInput) && answer.needsInput.length > 0 ? `\n  needs: ${answer.needsInput.map(shown).join('; ')}` : '';
  return `\n  the last repair answered ${shown(answer.status)}: ${shown(answer.summary)}${needs}`;
}

async function prepareEnvironment({ provider, policy, worktree, count, facts, signal, flags }) {
  const limit = environmentRepairLimit(policy.limits);
  let answer = null;
  for (let repairs = 0; ; repairs += 1) {
    progress(flags, repairs === 0 ? 'setup commands and checks at the base commit, before the planner' : 'setup commands and checks again after the environment repair');
    const failures = await preparationFailures(policy, worktree, signal);
    count.trace?.push({ type: 'environment.checked', attempt: repairs + 1, failures: failures.map(({ kind, id, exitCode, timedOut, expected }) => ({ kind, id, exitCode, timedOut, expected })) });
    if (failures.length === 0) {
      restoreWorktree(worktree.path, worktree.baseCommit);
      return;
    }
    const failed = failures.map((f) => `\n  ${failureLine(f)}`).join('');
    if (repairs >= limit) {
      throw environmentError(`the setup commands and checks did not give the results the policy expects, and limits.maxEnvironmentRepairs (${limit}) allows no more repairs, so no run was created:${failed}${answerLines(answer)}`);
    }
    progress(flags, `environment repair ${repairs + 1} of ${limit}:${failed}`);
    answer = await callWithRetries(provider, { role: 'environment', stepId: 'environment', attempt: repairs + 1, facts, failures }, policy.limits, count);
    count.trace?.push({ type: 'environment.answer', attempt: repairs + 1, result: answer ?? null });
    restoreWorktree(worktree.path, worktree.baseCommit);
    if (validateRoleResult(answer, { stepIds: ['environment'] }).length > 0) {
      throw environmentError(`the environment repair did not return a valid result, so no run was created:${failed}`);
    }
    if (answer.status !== 'completed') {
      throw environmentError(`the environment repair needs a person, so no run was created:${failed}${answerLines(answer)}`);
    }
  }
}

async function planInTemporaryWorktree(ctx, repo, policy, goal, { signal, retryDelayMs, planningTrace, facts, flags, callArgs }) {
  const worktree = newWorktree(ctx, repo, policy, facts);
  try {
    const before = sourceFingerprint(repo.root, { ownWorktree: worktree.name });
    const provider = createProvider({ policy, cwd: worktree.path, signal, retryDelayMs, onDiagnostic: warnFailure, onCall: (data) => planningTrace?.push({ type: 'call.started', ...data }), onResult: (data) => planningTrace?.push({ type: 'call.finished', ...data }), callArgs });
    const count = { calls: 0, ...(planningTrace ? { trace: planningTrace } : {}) };
    await prepareEnvironment({ provider, policy, worktree, count, facts, signal, flags });
    const planned = await planSteps(provider, policy, goal, count);
    if (policy.schemaVersion === 2 && resultPatch(worktree.path, worktree.baseCommit).length > 0) {
      throw plannerError('the v2 planner changed files; no run was created');
    }
    const changed = compareFingerprints(before, sourceFingerprint(repo.root, { ownWorktree: worktree.name }));
    if (changed.length > 0) {
      throw plannerError(`the source repository changed while planning, so no run was created: ${changed.slice(0, MAX_LISTED).join(', ')}`);
    }
    return { ...planned, usedAgentCalls: count.calls };
  } finally {
    try {
      removeWorktree(repo.root, worktree.path);
    } catch (err) {
      warn(`the temporary worktree ${worktree.path} could not be removed: ${err.message}`);
    }
  }
}

export async function cmdPlan(ctx, flags, { confirm, signal = null, retryDelayMs, board = null } = {}) {
  const goalText = readInputFile(flags['goal-file'], '--goal-file');
  let goal = goalText.trim();
  if (goal === '') {
    throw invalid(`--goal-file ${flags['goal-file']} is empty`);
  }
  const { raw, policy } = readPolicy(flags.config);
  if (policy.schemaVersion === 2) {
    goal = goalText;
  }
  if (policy.schemaVersion === 2 && findSecretAssignment(goal) !== null) {
    throw invalid('the original goal holds a secret');
  }
  const repo = repository(flags);
  assertClean(repo);
  assertCommandsStart(policy);
  assertWorktreeRootOutside(policy, repo);
  if (policy.schemaVersion === 2) {
    for (const [id, profile] of Object.entries(policy.agents)) {
      progress(flags, `agent ${id}: ${commandLine(profile.command, profile.args)}; model ${profile.model}; roles ${profile.allowedRoles.join(', ')}; env names ${profile.env.join(', ')}`);
    }
    progress(flags, `role assignments: ${JSON.stringify(policy.roleAgents)}; repair agent: ${policy.repairAgent}`);
    progress(flags, `write paths: ${policy.allowedWritePaths.join(', ')}; checks: ${policy.checks.map(policyCommandLine).join('; ')}`);
  } else {
    progress(flags, `planner command: ${commandLine(policy.provider.command, policy.provider.roleArgs.planner || policy.provider.args)}`);
  }
  progress(flags, `repository: ${repo.root} at ${repo.baseCommit}`);
  if (policy.worktreeRoot !== undefined) {
    progress(flags, `worktrees: in ${policy.worktreeRoot}`);
  }
  const facts = environmentFacts(ctx, repo, policy);
  showEnvironment(flags, facts);
  for (const line of board ? board.describe(commandProfiles(policy)) : []) {
    progress(flags, line);
  }
  const repairs = environmentRepairLimit(policy.limits);
  const repairText = repairs > 0 ? `up to ${repairs} environment repairs by the coder command, each followed by the setup commands and checks again` : 'no environment repair, and planning stops before the planner';
  if (!(await confirm(`This runs the setup commands and checks once in a temporary worktree with your permissions, then calls an external AI CLI at most ${policy.limits.maxAgentCalls} times. If they do not give the results the policy expects: ${repairText}. Continue?`, flags))) {
    return EXIT_WAITING;
  }
  const providerFingerprint = await commandVersion(policy);
  const callArgs = await boardArgs(board, policy, providerFingerprint, flags);
  const planningTrace = policy.schemaVersion === 2 ? [] : undefined;
  const abort = abortOnSignals(signal);
  let planned;
  try {
    planned = await planInTemporaryWorktree(ctx, repo, policy, goal, { signal: abort.signal, retryDelayMs, planningTrace, facts, flags, callArgs });
  } catch (err) {
    if (planningTrace) {
      const folder = path.join(ctx.paths.stateDir, 'workflow-preparation');
      fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
      const file = path.join(folder, `${crypto.randomUUID()}.json`);
      fs.writeFileSync(file, `${JSON.stringify(sanitizeEventData({ planningTrace, errorCode: err.code || 'planning-failed' }), null, 2)}\n`, { flag: 'wx', mode: 0o600 });
      warn(`planning evidence: ${file}`);
    }
    if (err.cancelRequested) {
      if (err.cancelled) {
        progress(flags, 'planning was cancelled');
      } else {
        warn(err.message);
      }
      return EXIT_CANCELLED;
    }
    if (err.transport || err.timeout) {
      error(`the planner failed: ${err.message}`);
      return 1;
    }
    throw err;
  } finally {
    abort.dispose();
  }
  const run = createRun(ctx, {
    plan: planned.plan,
    policy: raw,
    usedAgentCalls: planned.usedAgentCalls,
    planRepairs: planned.planRepairs,
    baseCommit: repo.baseCommit,
    providerFingerprint,
    workspaceKey: repo.workspaceKey,
    ...(policy.schemaVersion === 2 ? { goalContext: goal, planningTrace } : {}),
  });
  const steps = planned.plan.steps.map((s) => s.id);
  const view = { runId: run.runId, planHash: run.planHash, baseCommit: repo.baseCommit, steps, usedAgentCalls: planned.usedAgentCalls, planRepairs: planned.planRepairs, ...(policy.schemaVersion === 2 ? { assignments: readRun(ctx, run.runId).assignments } : {}) };
  info(flags.json ? JSON.stringify(view, null, 2) : `run ${run.runId} planned with ${steps.length} step(s): ${steps.join(', ')}\nnext: agent-layers workflow run ${run.runId}${board ? `\n${board.next(run.runId)}` : ''}`);
  return 0;
}

function assertRunnable(stored, repo, resume) {
  const integrityIssues = stored.issues.filter((msg) => !/^events.jsonl ends with \d+ bytes of an unfinished event$|^state.json is behind events.jsonl/.test(msg));
  if (stored.policy.schemaVersion === 2 && integrityIssues.length > 0) {
    throw invalid('v2 run has damaged records', integrityIssues.map((msg) => ({ where: 'records', msg })));
  }
  const { status, workspaceKey } = stored.state;
  if (repo.workspaceKey !== workspaceKey) {
    throw invalid(`run ${stored.runId} belongs to another repository; run this inside that repository or pass --path`);
  }
  if (!resume && status !== 'PLANNED') {
    throw invalid(`run ${stored.runId} is ${status}; only a PLANNED run can start. Use workflow resume or make a new plan`);
  }
  if (resume && status === 'PLANNED') {
    throw invalid(`run ${stored.runId} has not started; use workflow run`);
  }
  if (resume && ENDED_STATUSES.includes(status)) {
    throw invalid(`run ${stored.runId} already ended as ${status}; make a new plan`);
  }
  if (!Array.isArray(stored.policy.setup)) {
    throw invalid(`run ${stored.runId} was planned by an older version without baseline checks; workflow status and report still read it, but it needs a new plan to run`);
  }
  if (!resume) {
    assertClean(repo);
  }
  assertCommandsStart(stored.policy);
}

function addedBudget(flags) {
  const added = {};
  for (const [flag, key] of BUDGET_FLAGS) {
    const value = flags[flag];
    if (value === undefined) {
      added[key] = 0;
      continue;
    }
    if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) {
      throw invalid(`--${flag} must be a positive integer`);
    }
    added[key] = Number(value);
  }
  return added;
}

function budgetExtension(stored, flags) {
  const added = addedBudget(flags);
  const asked = added.agentCalls > 0 || added.activeSeconds > 0;
  const { status, stopReason } = stored.state;
  if (status !== 'BLOCKED' || !BUDGET_STOPS.includes(stopReason)) {
    if (asked) {
      throw invalid(`run ${stored.runId} is ${status}${stopReason ? ` (${stopReason})` : ''}; --add-agent-calls and --add-seconds only apply to a run that stopped at maxAgentCalls or runTimeoutSeconds`);
    }
    return null;
  }
  const rem = remainingBudget(stored.state, stored.policy.limits);
  const missing = [];
  if (rem.agentCalls + added.agentCalls < 1) {
    missing.push('no agent call is left; pass --add-agent-calls <n> to approve more');
  }
  if (rem.activeSeconds + added.activeSeconds <= 0) {
    missing.push(`no active time is left; pass --add-seconds <n> with more than ${Math.floor(-rem.activeSeconds)}`);
  }
  if (missing.length > 0) {
    throw invalid(`run ${stored.runId} stopped at ${stopReason}: ${missing.join('; ')}; or make a new plan`);
  }
  return asked ? added : null;
}

function counted(n, word) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function extensionLine(stored, extension) {
  const before = extendedBudget(stored.state);
  const now = extension || { agentCalls: 0, activeSeconds: 0 };
  if (before.agentCalls + before.activeSeconds + now.agentCalls + now.activeSeconds === 0) {
    return [];
  }
  const rem = remainingBudget(stored.state, stored.policy.limits);
  const thisResume = extension ? `this resume adds ${counted(now.agentCalls, 'agent call')} and ${now.activeSeconds}s; ` : '';
  return [`  added to the limits: ${thisResume}${counted(before.agentCalls + now.agentCalls, 'agent call')} and ${before.activeSeconds + now.activeSeconds}s in all; left after that: ${counted(rem.agentCalls + now.agentCalls, 'agent call')}, ${Math.floor(rem.activeSeconds + now.activeSeconds)}s of active time`];
}

function resumeQuestion(extension) {
  if (!extension) {
    return 'Resume this run?';
  }
  const parts = [];
  if (extension.agentCalls > 0) {
    parts.push(counted(extension.agentCalls, 'more agent call'));
  }
  if (extension.activeSeconds > 0) {
    parts.push(`${counted(extension.activeSeconds, 'more second')} of active time`);
  }
  return `Resume this run with ${parts.join(' and ')}?`;
}

function describeRun(flags, stored, repo, extension = null, board = null) {
  const { provider, allowedWritePaths, protectedPaths, setup, checks, limits } = stored.policy;
  const notice = stored.state.preflightDone ? [] : ['  before any AI call, the setup commands run once in the worktree and the checks run once at the base commit; both use your permissions'];
  progress(flags, [
    `run ${stored.runId}, plan ${stored.plan.planHash}`,
    `  repository: ${repo.root}, base commit ${stored.plan.baseCommit}`,
    ...(stored.policy.schemaVersion === 2 ? Object.entries(stored.policy.agents).map(([id, p]) => `  agent ${id}: ${commandLine(p.command, p.args)}; model ${p.model}`) : [
      `  command: ${commandLine(provider.command, provider.args)}`,
      ...Object.entries(provider.roleArgs).map(([role, args]) => `  command for ${role}: ${commandLine(provider.command, args)}`),
    ]),
    ...(stored.policy.schemaVersion === 2 ? [`  assignments: ${JSON.stringify(stored.assignments)}`] : []),
    `  steps: ${stored.plan.steps.map((s) => s.id).join(', ')}`,
    `  write paths: ${allowedWritePaths.join(', ')}; protected: ${protectedPaths.join(', ')}`,
    ...setup.map((item) => `  setup ${item.id}: ${policyCommandLine(item)}`),
    ...checks.map((check) => `  check ${check.id}, expected to ${check.baseline} at the base commit: ${policyCommandLine(check)}`),
    ...notice,
    `  limits: ${limits.maxAgentCalls} agent calls, ${limits.runTimeoutSeconds}s of active time${blockedRulingLimit(limits) > 0 ? `, ${blockedRulingLimit(limits)} rulings on a blocked coder, each one agent call that runs as the planner` : ''}${scopeWideningLimit(limits) > 0 ? `, ${scopeWideningLimit(limits)} scope changes: an arbiter may let a stopped step change files that another step of this plan may change` : ''}`,
    ...extensionLine(stored, extension),
    ...(board ? [...board.describe(commandProfiles(stored.policy)), ...board.watch(stored.runId)].map((line) => `  ${line}`) : []),
  ].join('\n'));
  if (repo.baseCommit !== stored.plan.baseCommit) {
    warn(`HEAD is ${repo.baseCommit}, but this plan was made at ${stored.plan.baseCommit}; the result patch may not apply to HEAD`);
  }
}

function openWorkspace(ctx, handle, run, repo) {
  const created = run.events.find((e) => e.type === 'workspace.created');
  if (created) {
    const dir = worktreePath(ctx, run.runId, run.policy.worktreeRoot);
    if (!fs.existsSync(dir)) {
      throw Object.assign(new Error(`the worktree of run ${run.runId} no longer exists at ${dir}; make a new plan`), { code: 'E_WORKFLOW_WORKSPACE' });
    }
    return { ...readArtifact(handle, created.data.artifact), path: fs.realpathSync.native(dir) };
  }
  const worktree = createWorktree(ctx, run.runId, { root: repo.root, baseCommit: run.plan.baseCommit, worktreeRoot: run.policy.worktreeRoot });
  const artifact = writeArtifact(handle, 'workspace', { name: worktree.name, baseCommit: worktree.baseCommit, gitFileHash: worktree.gitFileHash });
  commitRun(handle, 'workspace.created', { artifact: artifact.name, path: worktree.path, treeKillSupported: TREE_KILL_SUPPORTED, treeKillMethod: TREE_KILL_METHOD });
  return worktree;
}

function scopeCheck(worktree, run, writePaths) {
  const checkInputs = [...new Set(run.policy.checks.flatMap((c) => c.inputs))];
  const { changes, violations } = checkChanges(worktree.path, { baseCommit: worktree.baseCommit, gitFileHash: worktree.gitFileHash, writePaths, protectedPaths: run.policy.protectedPaths, checkInputs });
  const ignored = new Set(changes.filter((c) => c.ignored).map((c) => c.path));
  return {
    changed: changes.filter((c) => !c.ignored).map((c) => c.path),
    violations: violations.filter((v) => !(v.reason === 'outside-write-paths' && ignored.has(v.path))),
  };
}

function writePathsUpTo(run, stepId, state = run.state) {
  const stepById = new Map(run.plan.steps.map((s) => [s.id, s]));
  const work = state.order.filter((id) => stepById.has(id));
  const at = work.indexOf(stepId);
  return [...new Set((at < 0 ? work : work.slice(0, at + 1)).flatMap((id) => [...stepById.get(id).writePaths, ...addedWritePaths(state, id)]))];
}

function violationError(handle, req, violations) {
  const artifact = writeArtifact(handle, `violations-${handle.state.lastSeq}`, { role: req.role, stepId: req.stepId, attempt: req.attempt, violations });
  const listed = violations.slice(0, 5).map((v) => (v.path ? `${v.path} (${v.reason})` : v.reason)).join(', ');
  return Object.assign(new Error(`the ${req.role} call broke the policy: ${listed}; see artifacts/${artifact.name}`), { stop: { status: 'FAILED', reason: 'policy-violation' } });
}

function unsettledProcesses(events) {
  const open = new Map();
  let unrecorded = false;
  for (const { type, data } of events) {
    if (type === 'process.starting') {
      unrecorded = true;
    } else if (type === 'process.started') {
      unrecorded = false;
      open.set(data.pid, data);
    } else if (type === 'process.ended') {
      unrecorded = false;
      if (data.confirmed) {
        open.delete(data.pid);
      }
    } else if (type === 'run.resumed' && data.recovery) {
      open.clear();
    }
  }
  return { unrecorded, open: [...open.values()] };
}

function readOnlyCallChanged(events, worktree) {
  const from = events.findLastIndex((e) => e.type === 'call.started');
  if (from < 0 || (!READ_ONLY_ROLES.includes(events[from].data.role) && events[from].data.resultRepair === undefined)) {
    return false;
  }
  const after = events.slice(from + 1);
  const before = after.find((e) => e.type === 'call.baseline');
  if (!before || after.some((e) => e.type === 'call.finished' || e.type === 'call.failed')) {
    return false;
  }
  return sha256(resultPatch(worktree.path, worktree.baseCommit)) !== before.data.patchSha256;
}

function inspectInterruption(handle, run, worktree, checkProcesses) {
  const blocked = (reason, message) => ({ passed: false, status: 'BLOCKED', reason, message });
  const { unrecorded, open } = unsettledProcesses(run.events);
  if (unrecorded || !run.events.some((e) => e.type === 'source.baseline')) {
    return blocked('process-unconfirmed', 'the records of this run do not show which processes it started, so their end cannot be confirmed; make a new plan');
  }
  const found = open.length > 0 ? checkProcesses(open) : { confirmed: true, leftovers: [] };
  if (!found.confirmed) {
    return blocked('process-unconfirmed', 'this system cannot confirm that the processes of the interrupted run have ended; make a new plan');
  }
  if (found.leftovers.length > 0) {
    return blocked('process-left', `processes of the interrupted run are still alive (pid ${found.leftovers.map((p) => p.pid).join(', ')}); end them, then run workflow resume again`);
  }
  const lastCall = run.events.findLast((e) => e.type === 'call.started');
  const req = lastCall ? lastCall.data : { role: 'last', stepId: null, attempt: null };
  const lastStep = [...run.state.order].reverse().find((id) => run.state.steps[id].attempts > 0);
  const { changed, violations } = scopeCheck(worktree, run, writePathsUpTo(run, lastStep));
  const inScope = run.state.preflightDone ? violations : [];
  const broken = readOnlyCallChanged(run.events, worktree) ? [...inScope, { reason: lastCall.data.resultRepair === undefined ? 'read-only-role-changed-files' : 'result-repair-changed-files' }] : inScope;
  if (broken.length > 0) {
    const { message, stop } = violationError(handle, req, broken);
    return { passed: false, ...stop, message };
  }
  const changedFiles = changed.slice(0, MAX_CHANGED_FILES);
  const artifact = writeArtifact(handle, `recovery-${handle.state.lastSeq}`, { processes: open.map(({ pid, pgid, startTime }) => ({ pid, pgid, startTime })), changedFiles });
  return { passed: true, artifact: artifact.name, changedFiles };
}

function diffFields(patch) {
  const diff = patch.toString('utf8');
  return { diff: diff.slice(0, MAX_DIFF_CHARS), diffTruncated: diff.length > MAX_DIFF_CHARS };
}

function guardedProvider({ provider, worktree, run, handle, logs, flags }) {
  const shared = { baseCommit: worktree.baseCommit, protectedPaths: run.policy.protectedPaths };
  const checks = run.policy.checks.map(({ id, command, args }) => ({ id, command, args }));

  function latestCheckResults() {
    const latest = new Map();
    for (const { type, data } of readRun(handle.ctx, handle.runId).events) {
      if (type === 'checks.finished') {
        for (const { id, exitCode } of data.results) {
          latest.set(id, { id, exitCode, stepId: data.stepId });
        }
      }
    }
    return [...latest.values()];
  }

  async function callReadOnly(req) {
    const before = resultPatch(worktree.path, worktree.baseCommit);
    const changed = () => sha256(resultPatch(worktree.path, worktree.baseCommit)) !== sha256(before);
    const stopIfChanged = () => {
      if (changed()) {
        throw violationError(handle, req, [{ reason: 'read-only-role-changed-files' }]);
      }
    };
    commitRun(handle, 'call.baseline', { role: req.role, stepId: req.stepId, attempt: req.attempt, patchSha256: sha256(before) });
    let result;
    try {
      result = await provider.call({ ...req, ...shared, checks, checkResults: latestCheckResults(), allowedWritePaths: writePathsUpTo(run, req.stepId, handle.state), ...diffFields(before) });
    } catch (err) {
      if (err.transport) {
        stopIfChanged();
      }
      throw err;
    }
    stopIfChanged();
    return result;
  }

  function recordAgentFiles(req, result) {
    if (run.policy.schemaVersion === 2 && Array.isArray(result?.artifacts)) {
      const current = readRun(handle.ctx, handle.runId);
      const previous = current.events.filter((e) => e.type === 'agent.files').at(-1)?.data.files || [];
      const all = new Map(previous.map((item) => [item.path, item]));
      for (const item of result.artifacts) {
        all.set(item.path, item);
      }
      commitRun(handle, 'agent.files', { stepId: req.stepId, attempt: req.attempt, files: fingerprintArtifacts([...all.values()], worktree.path, { allowMissing: true }) });
    }
  }

  async function callCoder(req) {
    const checkLogs = req.feedback && req.feedback.failures ? [...logs.values()] : [];
    const soFar = req.feedback || run.policy.schemaVersion === 2 ? diffFields(resultPatch(worktree.path, worktree.baseCommit)) : {};
    const result = await provider.call({ ...req, ...shared, checks, checkLogs, ...soFar });
    const { violations } = scopeCheck(worktree, run, writePathsUpTo(run, req.stepId, handle.state));
    if (violations.length > 0) {
      throw violationError(handle, req, violations);
    }
    recordAgentFiles(req, result);
    return result;
  }

  async function callRepair(req) {
    const before = sha256(resultPatch(worktree.path, worktree.baseCommit));
    const stopIfChanged = () => {
      if (sha256(resultPatch(worktree.path, worktree.baseCommit)) !== before) {
        throw violationError(handle, req, [{ reason: 'result-repair-changed-files' }]);
      }
    };
    commitRun(handle, 'call.baseline', { role: req.role, stepId: req.stepId, attempt: req.attempt, resultRepair: req.unreadableAnswer.repair, patchSha256: before });
    let result;
    try {
      result = await provider.call(req);
    } catch (err) {
      if (err.transport) {
        stopIfChanged();
      }
      throw err;
    }
    stopIfChanged();
    if (req.role === 'coder') {
      recordAgentFiles(req, result);
    }
    return result;
  }

  return {
    call({ statusId, ...req }) {
      if (Object.hasOwn(req, 'unreadableAnswer')) {
        progress(flags, `${req.role} ${req.stepId}, attempt ${req.attempt}, result repair ${req.unreadableAnswer.repair}`);
        return callRepair(req);
      }
      if (run.policy.schemaVersion === 2) {
        const current = readRun(handle.ctx, handle.runId);
        const handoff = buildHandoff(current, req, worktree.path, hashJson);
        req = { ...req, ...handoff, changedFiles: scopeCheck(worktree, run, writePathsUpTo(run, req.stepId, handle.state)).changed };
        commitRun(handle, 'handoff.prepared', { stepId: req.stepId, dependencyHash: handoff.dependencyHash, dependencies: handoff.dependencies.map(({ stepId, resultHash, artifacts }) => ({ stepId, resultHash, artifacts })) });
      }
      progress(flags, `${req.role} ${req.stepId}, attempt ${req.attempt}`);
      return READ_ONLY_ROLES.includes(req.role) ? callReadOnly(req) : callCoder(req);
    },
  };
}

function createVerifier({ handle, worktree, run, logs, signal, flags, track }) {
  return {
    async setup() {
      progress(flags, `setup: ${run.policy.setup.map((item) => item.id).join(', ')}`);
      const results = await runSetup({ setup: run.policy.setup, worktree: worktree.path, signal, track });
      writeArtifact(handle, `setup-${handle.state.lastSeq}`, { results });
      return results.map(({ id, exitCode, timedOut }) => ({ id, exitCode, timedOut }));
    },
    async baseline({ checkIds }) {
      progress(flags, `baseline checks at the base commit: ${checkIds.join(', ')}`);
      const results = await runChecks({ checks: run.policy.checks, checkIds, worktree: worktree.path, signal, track, startFailureIsResult: true });
      writeArtifact(handle, `baseline-${handle.state.lastSeq}`, { results });
      return results.map(({ id, exitCode, timedOut, completed, failedTests }) => ({ id, exitCode, timedOut, completed, failedTests }));
    },
    seal() {
      const { changed, violations } = scopeCheck(worktree, run, writePathsUpTo(run, null, handle.state));
      return { patchSha256: sha256(resultPatch(worktree.path, worktree.baseCommit)), changed, violations };
    },
    async run({ stepId, checkIds }) {
      progress(flags, `checks for ${stepId}: ${checkIds.join(', ')}`);
      const results = await runChecks({ checks: run.policy.checks, checkIds, worktree: worktree.path, signal, track, stepId });
      writeArtifact(handle, `checks-${handle.state.lastSeq}-${stepId.replaceAll('.', '_')}`, { stepId, results });
      logs.clear();
      for (const r of results) {
        if (r.exitCode !== 0) {
          logs.set(r.id, r);
        }
      }
      return results.map(({ id, exitCode, failedTests }) => ({ id, exitCode, failedTests }));
    },
  };
}

function restoreLogs(handle) {
  const newest = fs.readdirSync(path.join(handle.dir, 'artifacts')).reduce((best, name) => {
    const m = /^checks-(\d+)-.*\.json$/.exec(name);
    return m && (!best || Number(m[1]) > best.seq) ? { seq: Number(m[1]), name } : best;
  }, null);
  const failing = newest ? readArtifact(handle, newest.name).results.filter((r) => r.exitCode !== 0) : [];
  return new Map(failing.map((r) => [r.id, r]));
}

function outputLines(output) {
  return output.tail.slice(-MAX_LOG_CHARS).split('\n');
}

function recordDiagnostic(handle) {
  return (kind, request, result) => {
    warnFailure(kind, request, result);
    writeArtifact(handle, `call-${kind}-${handle.state.lastSeq}`, {
      kind,
      role: request.role,
      stepId: request.stepId,
      attempt: request.attempt,
      exitCode: result.exitCode,
      signal: result.signal,
      stdout: outputLines(result.stdout),
      stderr: outputLines(result.stderr),
    });
  };
}

function startDigestOf(handle, run, fingerprint) {
  const stored = run.events.find((e) => e.type === 'source.baseline');
  if (stored) {
    return stored.data.digest;
  }
  if (run.state.status !== 'PLANNED') {
    return null;
  }
  const digest = hashJson(fingerprint);
  commitRun(handle, 'source.baseline', { digest });
  return digest;
}

function recordOutcome(handle, worktree, baseline, startDigest, repo) {
  const patch = resultPatch(worktree.path, worktree.baseCommit);
  const artifact = writeArtifact(handle, `result-patch-${handle.state.lastSeq}`, { baseCommit: worktree.baseCommit, lines: patch.toString('utf8').split('\n') });
  const current = sourceFingerprint(repo.root, { ownWorktree: worktree.name });
  const sourceChanges = compareFingerprints(baseline, current);
  const sourceChangedSinceStart = startDigest === null ? null : hashJson(current) !== startDigest;
  commitRun(handle, 'run.outcome', { patch: artifact.name, patchBytes: patch.length, patchSha256: sha256(patch), worktreeBytes: describeWorktree(worktree.path).bytes, sourceChanges, sourceChangedSinceStart });
  if (sourceChanges.length > 0) {
    warn(`the source repository changed during this run: ${sourceChanges.slice(0, MAX_LISTED).join(', ')}`);
  } else if (sourceChangedSinceStart) {
    warn('the source repository changed since this run started');
  }
}

export async function cmdRun(ctx, flags, runId, { confirm, resume = false, signal = null, retryDelayMs, checkProcesses = checkRealProcesses, board = null } = {}) {
  const stored = readRun(ctx, runId);
  const repo = repository(flags);
  assertRunnable(stored, repo, resume);
  const asked = resume ? budgetExtension(stored, flags) : null;
  describeRun(flags, stored, repo, asked, board);
  if (!(await confirm(resume ? resumeQuestion(asked) : 'Start this run?', flags))) {
    return EXIT_WAITING;
  }
  const handle = acquireRun(ctx, runId);
  const abort = abortOnSignals(signal);
  const stopWatching = watchCancelRequest(handle, abort.cancel);
  let failure = null;
  let started = false;
  let worktree = null;
  let baseline = null;
  let startDigest = null;
  try {
    const run = readRun(ctx, runId);
    if (run.issues.length > 0) {
      throw Object.assign(new Error(`run ${runId} has damaged records: ${run.issues.join('; ')}`), { code: 'E_WORKFLOW_CORRUPT' });
    }
    let versions = null;
    if (run.policy.schemaVersion === 2) {
      versions = await commandVersion(run.policy);
      for (const [id, version] of Object.entries(versions)) {
        if (run.plan.providerFingerprints[id] !== version) {
          warn(`agent ${id} CLI version changed since planning`);
        }
      }
      commitRun(handle, 'agent.versions', { versions });
    }
    const callArgs = await boardArgs(board, run.policy, versions, flags);
    worktree = openWorkspace(ctx, handle, run, repo);
    baseline = sourceFingerprint(repo.root, { ownWorktree: worktree.name });
    startDigest = startDigestOf(handle, run, baseline);
    const recovery = resume && wasInterrupted(run.state) ? inspectInterruption(handle, run, worktree, checkProcesses) : null;
    if (recovery && !recovery.passed) {
      warn(recovery.message);
    }
    const logs = resume ? restoreLogs(handle) : new Map();
    const track = processTracker(handle);
    const provider = createProvider({ policy: run.policy, cwd: worktree.path, signal: abort.signal, retryDelayMs, onDiagnostic: recordDiagnostic(handle), track, plan: run.plan, onCall: (data) => commitRun(handle, 'agent.input', data), onResult: (data) => commitRun(handle, 'agent.output', data), callArgs });
    const extension = resume ? budgetExtension(run, flags) : null;
    if (extension) {
      commitRun(handle, 'budget.extended', { ...extension, stopReason: run.state.stopReason }, (n) => {
        extendBudget(n, extension);
      });
    }
    started = true;
    await runWorkflow(handle, {
      provider: guardedProvider({ provider, worktree, run, handle, logs, flags }),
      verifier: createVerifier({ handle, worktree, run, logs, signal: abort.signal, flags, track }),
      resume,
      recovery,
    });
  } catch (err) {
    failure = err;
  } finally {
    stopWatching();
    abort.dispose();
  }
  if (baseline !== null) {
    try {
      recordOutcome(handle, worktree, baseline, startDigest, repo);
    } catch (err) {
      warn(`the run outcome could not be recorded: ${err.message}`);
    }
  }
  const { status } = handle.state;
  releaseRun(handle);
  if (failure && !started) {
    throw failure;
  }
  if (failure && !failure.cancelled) {
    error(`the run stopped: ${failure.message}`);
  }
  const view = reportView(readRun(ctx, runId));
  info(flags.json ? JSON.stringify(view, null, 2) : formatReport(view));
  return Object.prototype.hasOwnProperty.call(EXIT_BY_STATUS, status) ? EXIT_BY_STATUS[status] : EXIT_WAITING;
}

function showCancel(flags, runId, status, message, extra = {}) {
  info(flags.json ? JSON.stringify({ runId, status, message, ...extra }, null, 2) : message);
}

async function waitForOwner(ctx, runId, owner, waitMs) {
  const until = Date.now() + waitMs;
  for (;;) {
    const now = readRunOwner(ctx, runId);
    if (now.status === 'gone' || now.owner === null || now.owner.ownerId !== owner.ownerId) {
      return now.status;
    }
    if (Date.now() >= until) {
      return 'timeout';
    }
    await delay(CANCEL_WAIT_POLL_MS);
  }
}

function cancelOutcome(ctx, flags, runId) {
  const { state, events } = readRun(ctx, runId);
  const { status } = state;
  if (status === 'CANCELLED') {
    showCancel(flags, runId, status, `run ${runId} was cancelled`);
    return EXIT_CANCELLED;
  }
  if (status === 'SUCCEEDED' || status === 'FAILED') {
    showCancel(flags, runId, status, `run ${runId} ended as ${status} before the cancel took effect`);
    return 2;
  }
  if (status === 'INTERRUPTED') {
    const stopped = events.findLast((e) => e.type === 'run.interrupted');
    showCancel(flags, runId, status, `run ${runId} stopped as INTERRUPTED${stopped ? `: ${stopped.data.error}` : ''}`);
    return EXIT_WAITING;
  }
  showCancel(flags, runId, status, `run ${runId} is ${status}`);
  return EXIT_WAITING;
}

function recoverAbandoned(ctx, flags, runId, checkProcesses) {
  const handle = acquireRun(ctx, runId);
  let status;
  let found = { confirmed: true, leftovers: [] };
  try {
    const { open } = unsettledProcesses(readRun(ctx, runId).events);
    if (open.length > 0) {
      found = checkProcesses(open);
    }
    status = handle.state.status;
  } finally {
    releaseRun(handle);
  }
  const left = found.leftovers.map((p) => p.pid);
  let next = 'use workflow resume, which checks what it left';
  if (left.length > 0) {
    next = `these processes are still alive and are not ended by this command: pid ${left.join(', ')}. End them, then use workflow resume`;
  } else if (!found.confirmed) {
    next = 'this system cannot confirm that its processes have ended';
  }
  showCancel(flags, runId, status, `the process that ran ${runId} is gone, so the run is ${status}; ${next}`, { leftovers: left, processesConfirmed: found.confirmed });
  return EXIT_WAITING;
}

export async function cmdCancel(ctx, flags, runId, { waitMs = CANCEL_WAIT_MS, checkProcesses = checkRealProcesses } = {}) {
  readRun(ctx, runId);
  const first = readRunOwner(ctx, runId);
  if (first.status === 'unreadable') {
    throw Object.assign(new Error(`the lock of run ${runId} is unreadable; make sure no workflow is running, then remove it by hand`), { code: 'E_WORKFLOW_LOCKED' });
  }
  if (first.status === 'alive' || first.status === 'elsewhere') {
    requestCancel(ctx, runId, first.owner);
    progress(flags, `asked pid ${first.owner.pid} on ${first.owner.hostname} to cancel run ${runId}`);
    const waited = await waitForOwner(ctx, runId, first.owner, waitMs);
    if (waited === 'timeout') {
      showCancel(flags, runId, readRun(ctx, runId).state.status, `pid ${first.owner.pid} has not ended run ${runId} after ${Math.round(waitMs / 1000)}s; the request stays in place, so check workflow status`);
      return EXIT_WAITING;
    }
    if (waited !== 'gone' || readRun(ctx, runId).state.status !== 'RUNNING') {
      return cancelOutcome(ctx, flags, runId);
    }
  }
  const { status } = readRun(ctx, runId).state;
  if (status === 'RUNNING') {
    return recoverAbandoned(ctx, flags, runId, checkProcesses);
  }
  if (status === 'PLANNED') {
    throw invalid(`run ${runId} has not started, so there is nothing to cancel`);
  }
  if (ENDED_STATUSES.includes(status)) {
    throw invalid(`run ${runId} already ended as ${status}`);
  }
  showCancel(flags, runId, status, `run ${runId} is ${status} and nothing is running; use workflow resume or make a new plan`);
  return EXIT_WAITING;
}
