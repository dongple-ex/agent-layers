import crypto from 'node:crypto';
import { validateRoleResult, learnedConstraintsIssue, addWritePathsIssue, normalizeRelativePath, pathCovers, blockedRulingLimit, scopeWideningLimit, resultRepairLimit, isUnreadableResult, baselineMatches, RESULT_STATUSES } from './schema.js';
import { downstreamOf, REVIEW_STEP_ID, AUDIT_STEP_ID } from './graph.js';
import { assignedAgent } from './assignment.js';
import {
  readRun, commitRun, writeArtifact, readArtifact, chargeAgentCall, addActiveSeconds, addRepairAttempt,
  recordFailure, clearFailure, remainingBudget, sanitizeEventData, addedWritePaths, addStepWritePaths, REVIEW_FIX_TARGET,
} from './store.js';

const TERMINAL_RUN_STATUSES = ['SUCCEEDED', 'FAILED', 'CANCELLED'];
const ROLE_RESULT_STATUSES = {
  coder: ['completed', 'blocked'],
  reviewer: ['completed', 'needs_changes', 'blocked'],
  auditor: ['completed', 'needs_changes', 'blocked'],
  arbiter: ['completed', 'needs_changes', 'blocked'],
};
const REVIEW_ROLES = [[REVIEW_STEP_ID, 'reviewer'], [AUDIT_STEP_ID, 'auditor']];
const ACTIVE_STEP_STATUSES = ['RUNNING', 'VERIFYING'];
const STREAK_KINDS = ['check', 'review'];
const RECOVERY_REASONS = ['interrupted', 'process-left', 'process-unconfirmed'];
const PREFLIGHT_STOPS = ['setup-failed', 'preflight-changed-files', 'baseline-failed', 'baseline-unexpected'];
const BUDGET_STOPS = ['maxAgentCalls', 'runTimeoutSeconds'];
const REQUIRED_CHECKS_ROLE = 'required-checks';
const SEAL_STALE = 'stale';
const VERIFIER_METHODS = ['run', 'setup', 'baseline', 'seal'];
const MAX_RECORDED_CHANGES = 20;
const RESULT_REPAIR_ROLES = ['coder', 'reviewer', 'auditor'];
const MAX_ANSWER_CHARS = 64 * 1024;

export function wasInterrupted(state) {
  return state.status === 'INTERRUPTED'
    || state.order.some((id) => state.steps[id].status === 'INTERRUPTED')
    || (state.status === 'BLOCKED' && RECOVERY_REASONS.includes(state.stopReason));
}

export async function runWorkflow(handle, { provider, verifier, clock = Date.now, resume = false, recovery = null } = {}) {
  if (!provider || typeof provider.call !== 'function') {
    throw new Error('runWorkflow: provider.call(request) is required');
  }
  for (const method of VERIFIER_METHODS) {
    if (!verifier || typeof verifier[method] !== 'function') {
      throw new Error(`runWorkflow: verifier.${method}(request) is required`);
    }
  }
  const { plan, policy } = readRun(handle.ctx, handle.runId);
  const byId = new Map(plan.steps.map((s) => [s.id, s]));
  const rt = {
    handle,
    provider,
    verifier,
    clock,
    plan,
    policy,
    limits: policy.limits,
    work: handle.state.order.filter((id) => byId.has(id)).map((id) => byId.get(id)),
    byId,
    nodes: plan.steps.map((s) => ({ id: s.id, dependsOn: s.dependsOn })),
    stepIds: plan.steps.map((s) => s.id),
    index: new Map(handle.state.order.map((id, i) => [id, i])),
    inflight: null,
    recovery,
  };
  try {
    if (TERMINAL_RUN_STATUSES.includes(handle.state.status) || !prepare(rt, resume) || !(await preflight(rt))) {
      return handle.state;
    }
    for (const step of rt.work) {
      if (!(await runWorkStep(rt, step))) {
        return handle.state;
      }
    }
    for (;;) {
      if (!rt.handle.state.reviewFix && rt.handle.state.steps[REVIEW_STEP_ID].status !== 'SUCCEEDED' && !(await requiredGate(rt))) {
        return handle.state;
      }
      if ((await reviewCycle(rt)) !== SEAL_STALE) {
        return handle.state;
      }
    }
  } catch (err) {
    throw interruptOnError(rt, err);
  }
}

function withCleanupError(err, commitErr) {
  if (err instanceof Error && Object.isExtensible(err)) {
    try {
      err.cleanupErrors = [...(err.cleanupErrors || []), commitErr];
      return err;
    } catch (assignErr) {
      commitErr = new AggregateError([commitErr, assignErr], 'recording the interruption failed');
    }
  }
  const wrapped = new Error(`workflow run stopped by ${err instanceof Error ? err.message : String(err)}; recording the interruption also failed`, { cause: err });
  wrapped.cleanupErrors = [commitErr];
  return wrapped;
}

function interruptOnError(rt, err) {
  if (rt.handle.broken) {
    return err;
  }
  const seconds = rt.inflight === null ? 0 : elapsedSeconds(rt, rt.inflight);
  const status = err && err.cancelled ? 'CANCELLED' : 'INTERRUPTED';
  try {
    commit(rt, `run.${status.toLowerCase()}`, { error: clean(err && err.message ? err.message : err) }, (n) => {
      addActiveSeconds(n, seconds);
      if (n.status === 'RUNNING') {
        n.status = status;
      }
      for (const id of n.order) {
        if (ACTIVE_STEP_STATUSES.includes(n.steps[id].status)) {
          n.steps[id].status = status;
        }
      }
    });
  } catch (commitErr) {
    return withCleanupError(err, commitErr);
  }
  return err;
}

function commit(rt, type, data, mutate = null) {
  return commitRun(rt.handle, type, data, mutate);
}

function clean(text) {
  return sanitizeEventData(String(text));
}

function elapsedSeconds(rt, started) {
  return Math.max(0, (rt.clock() - started) / 1000);
}

function signatureOf(kind, target, parts) {
  return `${kind}|${target}|${crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16)}`;
}

function checkSignature(target, failures) {
  return signatureOf('check', target, failures.map((f) => JSON.stringify([f.id, [...f.failedTests].sort()])).sort());
}

function clearFailureOf(n, target) {
  const [kind, owner] = String(n.budget.failureStreak.signature).split('|');
  if (STREAK_KINDS.includes(kind) && owner === target) {
    clearFailure(n);
  }
}

function stopOnTime(rt, id, message) {
  if (ACTIVE_STEP_STATUSES.includes(rt.handle.state.steps[id].status)) {
    return stopStep(rt, id, 'BLOCKED', 'runTimeoutSeconds', message);
  }
  return stopRun(rt, 'BLOCKED', 'runTimeoutSeconds', null, { stepId: id });
}

function overrun(rt, id, what) {
  if (remainingBudget(rt.handle.state, rt.limits).activeSeconds >= 0) {
    return false;
  }
  stopOnTime(rt, id, `runTimeoutSeconds passed during ${what}`);
  return true;
}

function limitReached(rt) {
  const rem = remainingBudget(rt.handle.state, rt.limits);
  if (rem.agentCalls < 1) {
    return 'maxAgentCalls';
  }
  if (rem.activeSeconds <= 0) {
    return 'runTimeoutSeconds';
  }
  return null;
}

function stopStatus(reason) {
  return BUDGET_STOPS.includes(reason) ? 'BLOCKED' : 'FAILED';
}

function stopRun(rt, status, reason, mutate = null, data = {}) {
  commit(rt, `run.${status.toLowerCase()}`, { reason, ...data }, (n) => {
    if (mutate) {
      mutate(n);
    }
    n.status = status;
    n.stopReason = reason;
  });
  return false;
}

function stopStep(rt, id, status, reason, message) {
  return stopRun(rt, status, reason, (n) => {
    n.steps[id].status = status;
    n.steps[id].reason = reason;
    n.steps[id].lastError = clean(message);
  }, { stepId: id });
}

function resumeSteps(rt, steps, data = {}) {
  commit(rt, 'run.resumed', { steps, ...data }, (n) => {
    for (const id of steps) {
      n.steps[id].status = 'READY';
      delete n.steps[id].reason;
      delete n.steps[id].lastError;
    }
    n.status = 'RUNNING';
    delete n.stopReason;
  });
  return true;
}

function prepareInterrupted(rt) {
  const s = rt.handle.state;
  const { recovery } = rt;
  const steps = s.order.filter((id) => s.steps[id].status === 'INTERRUPTED' || (s.steps[id].status === 'BLOCKED' && RECOVERY_REASONS.includes(s.steps[id].reason)));
  if (recovery && recovery.passed) {
    return resumeSteps(rt, steps, { recovery: recovery.artifact });
  }
  if (!recovery && s.status === 'BLOCKED' && !s.order.some((id) => s.steps[id].status === 'INTERRUPTED')) {
    return false;
  }
  const { status, reason, message } = recovery || { status: 'BLOCKED', reason: 'interrupted' };
  return stopRun(rt, status, reason, (n) => {
    for (const id of steps) {
      n.steps[id].status = status;
      n.steps[id].reason = reason;
      if (message) {
        n.steps[id].lastError = clean(message);
      }
    }
  }, { steps });
}

function interruptionNote(rt) {
  return rt.recovery && rt.recovery.passed ? { interrupted: true, changedFiles: rt.recovery.changedFiles } : null;
}

function prepare(rt, resume) {
  const s = rt.handle.state;
  if (wasInterrupted(s)) {
    return prepareInterrupted(rt);
  }
  if (s.status === 'BLOCKED') {
    if (resume && PREFLIGHT_STOPS.includes(s.stopReason)) {
      return resumeSteps(rt, []);
    }
    const blocked = s.order.filter((id) => s.steps[id].status === 'BLOCKED');
    if (BUDGET_STOPS.includes(s.stopReason)) {
      if (!resume || limitReached(rt) || blocked.some((id) => !BUDGET_STOPS.includes(s.steps[id].reason))) {
        return false;
      }
      return resumeSteps(rt, blocked);
    }
    const retry = blocked.filter((id) => s.steps[id].reason === 'transport');
    if (!resume || retry.length === 0 || retry.length !== blocked.length) {
      return false;
    }
    return resumeSteps(rt, retry);
  }
  if (s.status !== 'RUNNING') {
    commit(rt, 'run.started', {}, (n) => {
      n.status = 'RUNNING';
    });
  }
  return true;
}

function outOfTime(rt) {
  return remainingBudget(rt.handle.state, rt.limits).activeSeconds < 0;
}

async function runSetup(rt) {
  if (rt.policy.setup.length === 0) {
    return true;
  }
  const started = rt.clock();
  rt.inflight = started;
  const results = (await rt.verifier.setup()).map(({ id, exitCode, timedOut }) => ({ id, exitCode, timedOut: timedOut === true }));
  const seconds = elapsedSeconds(rt, started);
  commit(rt, 'setup.finished', { results }, (n) => {
    addActiveSeconds(n, seconds);
  });
  rt.inflight = null;
  if (outOfTime(rt)) {
    return stopRun(rt, 'BLOCKED', 'runTimeoutSeconds');
  }
  const failed = results.find((r) => r.exitCode !== 0);
  return failed ? stopRun(rt, 'BLOCKED', 'setup-failed', null, { failed: failed.id, exitCode: failed.exitCode }) : true;
}

function baselineResult(rt, reported, id) {
  const r = reportedCheck(reported, id);
  const expected = rt.policy.checks.find((c) => c.id === id).baseline;
  const entry = reported.find((x) => x && x.id === id);
  const matched = baselineMatches(expected, { exitCode: r.exitCode, completed: entry.completed, timedOut: entry.timedOut });
  return { ...r, timedOut: entry.timedOut === true, expected, matched };
}

async function baselineChecks(rt) {
  const ids = [...new Set([...rt.work.flatMap((s) => s.checkIds), ...rt.policy.requiredChecks])];
  const started = rt.clock();
  rt.inflight = started;
  const reported = await rt.verifier.baseline({ checkIds: [...ids] });
  const results = ids.map((id) => baselineResult(rt, reported, id));
  const { changed, violations } = rt.verifier.seal();
  const unchanged = changed.length === 0 && violations.length === 0;
  const seconds = elapsedSeconds(rt, started);
  commit(rt, 'checks.baseline', { results, changed: changed.slice(0, MAX_RECORDED_CHANGES), violations: violations.slice(0, MAX_RECORDED_CHANGES) }, (n) => {
    addActiveSeconds(n, seconds);
    if (unchanged && results.every((r) => r.matched)) {
      n.preflightDone = true;
    }
  });
  rt.inflight = null;
  if (outOfTime(rt)) {
    return stopRun(rt, 'BLOCKED', 'runTimeoutSeconds');
  }
  const failed = results.filter((r) => !r.matched);
  if (failed.some((r) => r.expected === 'pass')) {
    return stopRun(rt, 'BLOCKED', 'baseline-failed', null, { failed: failed.map((r) => r.id) });
  }
  if (failed.length > 0) {
    return stopRun(rt, 'BLOCKED', 'baseline-unexpected', null, { failed: failed.map((r) => r.id) });
  }
  return unchanged ? true : stopRun(rt, 'BLOCKED', 'preflight-changed-files');
}

async function preflight(rt) {
  if (rt.handle.state.preflightDone) {
    return true;
  }
  if (remainingBudget(rt.handle.state, rt.limits).activeSeconds <= 0) {
    return stopRun(rt, 'BLOCKED', 'runTimeoutSeconds');
  }
  return (await runSetup(rt)) && baselineChecks(rt);
}

function markReady(rt, id) {
  if (rt.handle.state.steps[id].status !== 'READY') {
    commit(rt, 'step.ready', { stepId: id }, (n) => {
      n.steps[id].status = 'READY';
    });
  }
}

function startStep(rt, id) {
  const attempt = rt.handle.state.steps[id].attempts + 1;
  commit(rt, 'step.started', { stepId: id, attempt }, (n) => {
    n.steps[id].status = 'RUNNING';
    n.steps[id].attempts = attempt;
  });
  return attempt;
}

function succeedStep(rt, id) {
  commit(rt, 'step.succeeded', { stepId: id }, (n) => {
    n.steps[id].status = 'SUCCEEDED';
    delete n.steps[id].reason;
    delete n.steps[id].lastError;
    clearFailureOf(n, id);
  });
}

function resultRepairRequest(rt, req, done, unreadable) {
  const limit = resultRepairLimit(rt.limits);
  if (!RESULT_REPAIR_ROLES.includes(req.role) || limit === 0) {
    return null;
  }
  const lines = sanitizeEventData(unreadable.text.slice(-MAX_ANSWER_CHARS).split('\n'));
  const truncated = unreadable.truncated || unreadable.text.length > MAX_ANSWER_CHARS;
  const empty = unreadable.text.trim() === '';
  const repair = !empty && done < limit ? done + 1 : null;
  const artifact = writeArtifact(rt.handle, `result-unreadable-${rt.handle.state.lastSeq}`, { role: req.role, stepId: req.stepId, attempt: req.attempt, truncated, lines });
  commit(rt, 'result.unreadable', { role: req.role, stepId: req.stepId, attempt: req.attempt, resultRepair: repair, ...(repair === null ? { skipped: empty ? 'empty' : 'limit' } : {}), artifact: artifact.name, sha256: artifact.sha256, lines: lines.length, truncated });
  return repair === null ? null : { role: req.role, stepId: req.stepId, attempt: req.attempt, unreadableAnswer: { repair, lines, truncated } };
}

async function callRole(rt, req) {
  let call = req;
  let retry = 0;
  for (;;) {
    const limit = limitReached(rt);
    if (limit) {
      return stopStep(rt, req.statusId, 'BLOCKED', limit, `${limit} reached before the ${req.role}${call === req ? '' : ' result repair'} call`);
    }
    const tag = { role: req.role, stepId: req.stepId, attempt: req.attempt, retry, ...(call === req ? {} : { resultRepair: call.unreadableAnswer.repair }), ...(rt.policy.schemaVersion === 2 ? { agentId: assignedAgent(rt.policy, req, rt.plan).agentId } : {}) };
    commit(rt, 'call.started', tag, (n) => {
      chargeAgentCall(n);
    });
    const started = rt.clock();
    rt.inflight = started;
    let result;
    try {
      result = await rt.provider.call(structuredClone(call));
    } catch (err) {
      if (!err || (!err.transport && !err.timeout && !err.stop)) {
        throw err;
      }
      const seconds = elapsedSeconds(rt, started);
      if (err.stop) {
        commit(rt, 'call.failed', { ...tag, kind: 'stopped', reason: err.stop.reason }, (n) => {
          addActiveSeconds(n, seconds);
        });
        rt.inflight = null;
        return stopStep(rt, req.statusId, err.stop.status, err.stop.reason, err.message);
      }
      if (err.transport) {
        const code = String(err.code || 'unknown');
        let same = false;
        commit(rt, 'call.failed', { ...tag, kind: 'transport', code }, (n) => {
          addActiveSeconds(n, seconds);
          same = recordFailure(n, `transport:${code}`);
        });
        rt.inflight = null;
        if (same || retry >= rt.limits.maxTransportRetries) {
          return stopStep(rt, req.statusId, 'BLOCKED', 'transport', `transport error ${code}`);
        }
        retry += 1;
        continue;
      }
      commit(rt, 'call.failed', { ...tag, kind: 'timeout' }, (n) => {
        addActiveSeconds(n, seconds);
      });
      rt.inflight = null;
      return stopStep(rt, req.statusId, 'BLOCKED', 'timeout', `the ${req.role} call timed out`);
    }
    const seconds = elapsedSeconds(rt, started);
    commit(rt, 'call.finished', tag, (n) => {
      addActiveSeconds(n, seconds);
      if (String(n.budget.failureStreak.signature).startsWith('transport:')) {
        clearFailure(n);
      }
    });
    rt.inflight = null;
    if (overrun(rt, req.statusId, `the ${req.role} call`)) {
      return false;
    }
    if (!isUnreadableResult(result)) {
      return { result };
    }
    call = resultRepairRequest(rt, req, call === req ? 0 : call.unreadableAnswer.repair, result);
    if (!call) {
      return { result: undefined };
    }
    retry = 0;
  }
}

function resultIssues(rt, req, result) {
  const plain = result !== null && typeof result === 'object' && !Array.isArray(result);
  const learned = rt.policy.schemaVersion === 2 && plain && Object.hasOwn(result, 'learnedConstraints');
  const widen = req.role === 'arbiter' && plain && Object.hasOwn(result, 'addWritePaths');
  const body = learned || widen ? Object.fromEntries(Object.entries(result).filter(([key]) => !(learned && key === 'learnedConstraints') && !(widen && key === 'addWritePaths'))) : result;
  const issues = validateRoleResult(body, { stepIds: rt.stepIds }).map((i) => `${i.where}: ${i.msg}`);
  const learnedIssue = learned ? learnedConstraintsIssue(result.learnedConstraints) : null;
  if (learnedIssue) {
    issues.push(`learnedConstraints: ${learnedIssue}`);
  }
  if (widen) {
    const widenIssue = addWritePathsIssue(result.addWritePaths);
    if (widenIssue) {
      issues.push(`addWritePaths: ${widenIssue}`);
    }
    if (result.status !== 'needs_changes') {
      issues.push('addWritePaths: is allowed only with the status needs_changes');
    }
  }
  if (result !== null && typeof result === 'object' && !Array.isArray(result)) {
    if (result.stepId !== req.stepId) {
      issues.push(`stepId: must be ${req.stepId}`);
    }
    if (result.attempt !== req.attempt) {
      issues.push(`attempt: must be ${req.attempt}`);
    }
    if (RESULT_STATUSES.includes(result.status) && !ROLE_RESULT_STATUSES[req.role].includes(result.status)) {
      issues.push(`status: ${req.role} results must be one of ${ROLE_RESULT_STATUSES[req.role].join(', ')}`);
    }
  }
  return issues;
}

function recordResult(rt, req, result) {
  const issues = resultIssues(rt, req, result);
  const name = `${String(rt.index.get(req.statusId)).padStart(2, '0')}-${req.stepId.replaceAll('.', '_')}-${req.attempt}`;
  const artifact = writeArtifact(rt.handle, name, { role: req.role, stepId: req.stepId, attempt: req.attempt, result: result === undefined ? null : result });
  const valid = issues.length === 0;
  commit(rt, 'role.result', {
    role: req.role,
    stepId: req.stepId,
    attempt: req.attempt,
    valid,
    status: valid ? result.status : null,
    artifact: artifact.name,
    sha256: artifact.sha256,
    findings: valid ? result.findings.map((f) => ({ code: f.code, path: f.path === undefined ? null : f.path })) : [],
    issues,
  });
  return { issues, artifact };
}

function reportedCheck(reported, id) {
  const r = Array.isArray(reported) ? reported.find((x) => x && x.id === id) : undefined;
  if (!r || !Number.isSafeInteger(r.exitCode)) {
    throw new Error(`verifier did not report an integer exitCode for check "${id}"`);
  }
  const failedTests = r.failedTests === undefined ? [] : r.failedTests;
  if (!Array.isArray(failedTests) || failedTests.some((n) => typeof n !== 'string')) {
    throw new Error(`verifier reported failedTests for check "${id}" that is not an array of strings`);
  }
  return { id, exitCode: r.exitCode, failedTests };
}

async function runChecks(rt, statusId, checkIds) {
  const ids = [...new Set(checkIds)];
  if (ids.length === 0) {
    return { failures: [] };
  }
  if (remainingBudget(rt.handle.state, rt.limits).activeSeconds <= 0) {
    return stopOnTime(rt, statusId, 'runTimeoutSeconds reached before the checks');
  }
  const started = rt.clock();
  rt.inflight = started;
  const reported = await rt.verifier.run({ stepId: statusId, checkIds: [...ids] });
  const results = ids.map((id) => reportedCheck(reported, id));
  const seconds = elapsedSeconds(rt, started);
  commit(rt, 'checks.finished', { stepId: statusId, results }, (n) => {
    addActiveSeconds(n, seconds);
  });
  rt.inflight = null;
  if (overrun(rt, statusId, 'the checks')) {
    return false;
  }
  return { failures: results.filter((r) => r.exitCode !== 0) };
}

function failureText(failures) {
  return failures.map((f) => `check ${f.id} exited ${f.exitCode}${f.failedTests.length > 0 ? ` (${f.failedTests.length} failing tests)` : ''}`).join('; ');
}

function lastCheckFailures(rt, id) {
  const last = readRun(rt.handle.ctx, rt.handle.runId).events.findLast((e) => e.type === 'checks.finished' && e.data.stepId === id);
  return last ? last.data.results.filter((r) => r.exitCode !== 0) : [];
}

function resumedFeedback(rt, id) {
  const { attempts, status } = rt.handle.state.steps[id];
  if (attempts === 0 || status === 'SUCCEEDED') {
    return null;
  }
  const failures = lastCheckFailures(rt, id);
  const note = interruptionNote(rt);
  return failures.length > 0 ? { failures, ...note } : note;
}

function stepWritePaths(rt, id) {
  return [...new Set([...rt.byId.get(id).writePaths, ...addedWritePaths(rt.handle.state, id)])];
}

function ownedWritePaths(rt) {
  return rt.work.map((s) => ({ id: s.id, writePaths: stepWritePaths(rt, s.id) }));
}

function scopeChangeOf(rt, id) {
  const added = addedWritePaths(rt.handle.state, id);
  if (added.length === 0) {
    return null;
  }
  const ruled = readRun(rt.handle.ctx, rt.handle.runId).events.findLast((e) => e.type === 'blocked.ruled' && e.data.stepId === id && e.data.ruling === 'widen');
  if (!ruled) {
    throw new Error(`the state adds write paths to step ${id}, but events.jsonl has no widen ruling for it`);
  }
  return { addedWritePaths: added, reason: readArtifact(rt.handle, ruled.data.artifact).result.summary };
}

function widenRefusal(rt, { stepId, writePaths, paths, widenings }) {
  const asked = `the arbiter asked to add ${paths.join(', ')}, but`;
  if (stepId === REVIEW_FIX_TARGET) {
    return { paths, message: `${asked} the write paths of ${REVIEW_FIX_TARGET} are not changed` };
  }
  if (widenings.limit === 0) {
    return { paths, message: `${asked} maxScopeWidenings is 0` };
  }
  if (widenings.used >= widenings.limit) {
    return { paths, message: `${asked} maxScopeWidenings (${widenings.limit}) is used up` };
  }
  if (remainingBudget(rt.handle.state, rt.limits).repairAttempts(stepId) <= 0) {
    return { paths, message: `${asked} maxRepairAttempts is used up` };
  }
  const refused = [];
  for (const p of paths) {
    const why = writePaths.some((w) => pathCovers(w, p)) ? 'the step may already change'
      : rt.policy.protectedPaths.some((b) => pathCovers(b, p)) ? 'is a protected path'
        : rt.policy.checks.some((c) => c.inputs.some((i) => pathCovers(i, p))) ? 'a check lists in its inputs'
          : rt.work.some((s) => s.id !== stepId && s.writePaths.some((w) => pathCovers(w, p))) ? null : 'no other step of this plan may change';
    if (why) {
      refused.push({ path: p, why });
    }
  }
  return refused.length === 0 ? null : { paths: refused.map((r) => r.path), message: `the arbiter asked for ${refused.map((r) => `${r.path}, which ${r.why}`).join('; ')}` };
}

async function ruleOnBlocked(rt, { id, stepId, attempt, instruction, acceptance, writePaths, checkIds, feedback, blocked }) {
  const uphold = (why) => stopStep(rt, id, 'BLOCKED', 'role-blocked', `${stepId === id ? 'the coder' : stepId} needs input (${blocked.needsInput.length} items)${why}`);
  const rulings = readRun(rt.handle.ctx, rt.handle.runId).events.filter((e) => e.type === 'blocked.ruled');
  if (rulings.length >= blockedRulingLimit(rt.limits) || limitReached(rt)) {
    return uphold('');
  }
  const checks = await runChecks(rt, id, checkIds);
  if (!checks) {
    return false;
  }
  const laterSteps = rt.work.filter((s) => s.id !== stepId && rt.handle.state.steps[s.id].status !== 'SUCCEEDED').map((s) => ({ id: s.id, writePaths: stepWritePaths(rt, s.id), acceptance: s.acceptance }));
  const widenings = { used: rulings.filter((e) => e.data.ruling === 'widen').length, limit: scopeWideningLimit(rt.limits) };
  const scope = widenings.limit > 0 ? { stepWritePaths: ownedWritePaths(rt), scopeWidenings: widenings } : {};
  const req = { role: 'arbiter', stepId, statusId: id, attempt, goal: rt.plan.goal, instruction, acceptance, writePaths, blocked: { summary: blocked.summary, findings: blocked.findings, needsInput: blocked.needsInput }, checkFailures: checks.failures, laterSteps, feedback, ...scope };
  const call = await callRole(rt, req);
  if (!call) {
    return false;
  }
  const valid = resultIssues(rt, req, call.result).length === 0;
  const status = valid ? call.result.status : null;
  const asked = valid && Object.hasOwn(call.result, 'addWritePaths') ? [...new Set(call.result.addWritePaths.map(normalizeRelativePath))] : null;
  const refusal = asked ? widenRefusal(rt, { stepId, writePaths, paths: asked, widenings }) : null;
  const ruling = asked ? (refusal ? 'uphold' : 'widen') : status === 'needs_changes' ? 'retry' : status === 'completed' && checks.failures.length === 0 ? 'proceed' : 'uphold';
  const artifact = writeArtifact(rt.handle, `ruling-${rt.handle.state.lastSeq}`, { role: 'arbiter', stepId, attempt, result: call.result === undefined ? null : call.result });
  const widened = !asked ? {} : refusal ? { rejectedWritePaths: refusal.paths, reason: refusal.message } : { addWritePaths: asked };
  commit(rt, 'blocked.ruled', { role: 'arbiter', stepId, attempt, valid, status, ruling, ...widened, artifact: artifact.name, sha256: artifact.sha256 }, ruling === 'widen' ? (n) => {
    addStepWritePaths(n, stepId, asked);
  } : null);
  if (refusal) {
    return uphold(`; ${refusal.message}; see artifacts/${artifact.name}`);
  }
  if (ruling === 'uphold') {
    return uphold(`; ${!valid ? 'the arbiter result was not valid' : status === 'blocked' ? 'the arbiter agreed' : `the arbiter saw the step as done, but ${failureText(checks.failures)}`}; see artifacts/${artifact.name}`);
  }
  if (ruling === 'retry' && remainingBudget(rt.handle.state, rt.limits).repairAttempts(stepId) <= 0) {
    return uphold(`; the arbiter asked for another attempt, but maxRepairAttempts is used up; see artifacts/${artifact.name}`);
  }
  return { ruling, checks, findings: call.result.findings };
}

async function runWorkStep(rt, step) {
  const id = step.id;
  let feedback = resumedFeedback(rt, id);
  for (;;) {
    if (rt.handle.state.steps[id].status === 'SUCCEEDED') {
      return true;
    }
    const waiting = step.dependsOn.filter((d) => rt.handle.state.steps[d].status !== 'SUCCEEDED');
    if (waiting.length > 0) {
      throw new Error(`step ${id} was about to start before ${waiting.join(', ')} succeeded`);
    }
    const limit = limitReached(rt);
    if (limit) {
      return stopRun(rt, 'BLOCKED', limit, null, { stepId: id });
    }
    markReady(rt, id);
    const attempt = startStep(rt, id);
    const writePaths = stepWritePaths(rt, id);
    const scope = scopeWideningLimit(rt.limits) > 0 ? { scopeChange: scopeChangeOf(rt, id) } : {};
    const req = { role: 'coder', stepId: id, statusId: id, attempt, goal: rt.plan.goal, instruction: step.instruction, acceptance: step.acceptance, writePaths, ...scope, feedback };
    const call = await callRole(rt, req);
    if (!call) {
      return false;
    }
    const { issues } = recordResult(rt, req, call.result);
    if (issues.length > 0) {
      return stopStep(rt, id, 'BLOCKED', 'invalid-result', `invalid coder result: ${issues.join('; ')}`);
    }
    if (call.result.status === 'blocked') {
      const ruled = await ruleOnBlocked(rt, { id, stepId: id, attempt, instruction: step.instruction, acceptance: step.acceptance, writePaths, checkIds: step.checkIds, feedback, blocked: call.result });
      if (!ruled) {
        return false;
      }
      if (ruled.ruling === 'proceed') {
        succeedStep(rt, id);
        return true;
      }
      commit(rt, 'step.retry', { stepId: id, attempt }, (n) => {
        addRepairAttempt(n, id);
        n.steps[id].status = 'RETRY_PENDING';
      });
      feedback = ruled.checks.failures.length > 0 ? { findings: ruled.findings, failures: ruled.checks.failures } : { findings: ruled.findings };
      continue;
    }
    commit(rt, 'step.verifying', { stepId: id, attempt }, (n) => {
      n.steps[id].status = 'VERIFYING';
    });
    const checks = await runChecks(rt, id, step.checkIds);
    if (!checks) {
      return false;
    }
    if (checks.failures.length === 0) {
      succeedStep(rt, id);
      return true;
    }
    let same = false;
    commit(rt, 'step.check-failed', { stepId: id, attempt, failed: checks.failures.map((f) => f.id) }, (n) => {
      same = recordFailure(n, checkSignature(id, checks.failures));
      n.steps[id].lastError = clean(failureText(checks.failures));
    });
    if (same) {
      return stopStep(rt, id, 'FAILED', 'same-failure', `the same check failure happened 3 times in a row: ${failureText(checks.failures)}`);
    }
    if (remainingBudget(rt.handle.state, rt.limits).repairAttempts(id) <= 0) {
      return stopStep(rt, id, 'FAILED', 'repair-limit', `maxRepairAttempts used up: ${failureText(checks.failures)}`);
    }
    commit(rt, 'step.retry', { stepId: id, attempt }, (n) => {
      addRepairAttempt(n, id);
      n.steps[id].status = 'RETRY_PENDING';
    });
    feedback = { failures: checks.failures };
  }
}

function stopOnViolations(rt, id, violations) {
  const artifact = writeArtifact(rt.handle, `violations-${rt.handle.state.lastSeq}`, { stepId: id, violations });
  const listed = violations.slice(0, 5).map((v) => (v.path ? `${v.path} (${v.reason})` : v.reason)).join(', ');
  return stopStep(rt, id, 'FAILED', 'policy-violation', `the checked result broke the policy: ${listed}; see artifacts/${artifact.name}`);
}

async function gateFix(rt, failures) {
  const id = REVIEW_STEP_ID;
  let stop = null;
  commit(rt, 'gate.check-failed', { stepId: id, failed: failures.map((f) => f.id) }, (n) => {
    const same = recordFailure(n, checkSignature(REVIEW_FIX_TARGET, failures));
    stop = same ? { reason: 'same-failure', message: `the same check failure happened 3 times in a row: ${failureText(failures)}` } : fixStop(rt);
    n.steps[id].lastError = clean(failureText(failures));
    if (!stop) {
      n.steps[id].status = 'RETRY_PENDING';
    }
    if (!stop || BUDGET_STOPS.includes(stop.reason)) {
      n.reviewFix = { stepId: id, role: REQUIRED_CHECKS_ROLE, artifact: null, attempt: null };
    }
  });
  return stop ? stopStep(rt, id, stopStatus(stop.reason), stop.reason, stop.message) : fixLoop(rt, id, REQUIRED_CHECKS_ROLE, [], rt.stepIds, { failures });
}

async function requiredGate(rt) {
  const ids = rt.handle.state.recheckAll ? [...rt.work.flatMap((s) => s.checkIds), ...rt.policy.requiredChecks] : rt.policy.requiredChecks;
  const checks = await runChecks(rt, REVIEW_STEP_ID, ids);
  if (!checks) {
    return false;
  }
  if (checks.failures.length > 0) {
    return gateFix(rt, checks.failures);
  }
  const seal = rt.verifier.seal();
  if (seal.violations.length > 0) {
    return stopOnViolations(rt, REVIEW_STEP_ID, seal.violations);
  }
  commit(rt, 'checks.sealed', { patchSha256: seal.patchSha256 }, (n) => {
    n.sealedPatch = seal.patchSha256;
    delete n.recheckAll;
  });
  return true;
}

function compareSeal(rt, id) {
  const seal = rt.verifier.seal();
  if (seal.violations.length > 0) {
    return stopOnViolations(rt, id, seal.violations);
  }
  const { sealedPatch } = rt.handle.state;
  if (seal.patchSha256 === sealedPatch) {
    return true;
  }
  let same = false;
  commit(rt, 'seal.broken', { stepId: id, sealed: sealedPatch === undefined ? null : sealedPatch, current: seal.patchSha256 }, (n) => {
    same = recordFailure(n, signatureOf('seal', REVIEW_STEP_ID, []));
    if (!same) {
      for (const [rid] of REVIEW_ROLES) {
        n.steps[rid].status = 'PENDING';
      }
      delete n.sealedPatch;
      n.recheckAll = true;
    }
  });
  return same ? stopStep(rt, id, 'FAILED', 'same-failure', 'the result changed after the checks passed, 3 times in a row') : SEAL_STALE;
}

async function reviewCycle(rt) {
  for (;;) {
    let restart = false;
    for (const [id, role] of REVIEW_ROLES) {
      if (rt.handle.state.steps[id].status === 'SUCCEEDED') {
        continue;
      }
      const pending = rt.handle.state.reviewFix;
      if (pending && pending.stepId === id) {
        if (!(await resumeReviewFix(rt, pending))) {
          return false;
        }
        restart = true;
        break;
      }
      const limit = limitReached(rt);
      if (limit) {
        return stopRun(rt, 'BLOCKED', limit, null, { stepId: id });
      }
      const sealed = compareSeal(rt, id);
      if (sealed !== true) {
        return sealed;
      }
      markReady(rt, id);
      const attempt = startStep(rt, id);
      const req = { role, stepId: id, statusId: id, attempt, goal: rt.plan.goal, acceptance: rt.work.flatMap((s) => s.acceptance), writePaths: [], feedback: null };
      const call = await callRole(rt, req);
      if (!call) {
        return false;
      }
      const { issues, artifact } = recordResult(rt, req, call.result);
      if (issues.length > 0) {
        return stopStep(rt, id, 'BLOCKED', 'invalid-result', `invalid ${role} result: ${issues.join('; ')}`);
      }
      if (call.result.status === 'blocked') {
        return stopStep(rt, id, 'BLOCKED', 'role-blocked', `the ${role} needs input (${call.result.needsInput.length} items)`);
      }
      if (call.result.status === 'completed') {
        succeedStep(rt, id);
        continue;
      }
      if (!(await reviewFix(rt, id, role, call.result.findings, artifact.name))) {
        return false;
      }
      restart = true;
      break;
    }
    if (!restart) {
      const sealed = compareSeal(rt, AUDIT_STEP_ID);
      if (sealed !== true) {
        return sealed;
      }
      commit(rt, 'run.succeeded', { patchSha256: rt.handle.state.sealedPatch }, (n) => {
        n.status = 'SUCCEEDED';
        delete n.stopReason;
      });
      return true;
    }
  }
}

function fixStop(rt) {
  if (remainingBudget(rt.handle.state, rt.limits).repairAttempts(REVIEW_FIX_TARGET) <= 0) {
    return { reason: 'repair-limit', message: `maxRepairAttempts for ${REVIEW_FIX_TARGET} used up` };
  }
  const limit = limitReached(rt);
  return limit ? { reason: limit, message: `${limit} reached before ${REVIEW_FIX_TARGET}` } : null;
}

function fixOwners(findings, work) {
  const owners = [];
  for (const f of findings) {
    const own = work.filter((s) => s.writePaths.some((w) => pathCovers(w, f.path)));
    if (own.length === 0) {
      return { outside: f };
    }
    for (const s of own) {
      if (!owners.includes(s.id)) {
        owners.push(s.id);
      }
    }
  }
  return { owners };
}

async function reviewFix(rt, id, role, findings, artifact) {
  const scope = fixOwners(findings, ownedWritePaths(rt));
  if (scope.outside) {
    return stopStep(rt, id, 'BLOCKED', 'finding-out-of-scope', `finding ${scope.outside.code} at ${scope.outside.path} is outside every step's writePaths`);
  }
  let stop = null;
  commit(rt, 'review.changes-requested', { stepId: id, role, findings: findings.map((f) => ({ code: f.code, path: f.path })) }, (n) => {
    const same = recordFailure(n, signatureOf('review', id, [role, findings.map((f) => JSON.stringify([f.code, f.path])).sort()]));
    stop = same ? { reason: 'same-failure', message: `the ${role} asked for the same changes 3 times in a row` } : fixStop(rt);
    if (!stop) {
      n.steps[id].status = 'RETRY_PENDING';
    }
    if (!stop || BUDGET_STOPS.includes(stop.reason)) {
      n.reviewFix = { stepId: id, role, artifact, attempt: null };
    }
  });
  return stop ? stopStep(rt, id, stopStatus(stop.reason), stop.reason, stop.message) : fixLoop(rt, id, role, findings, scope.owners);
}

async function resumeReviewFix(rt, pending) {
  if (pending.artifact === null) {
    return fixLoop(rt, pending.stepId, pending.role, [], rt.stepIds, { failures: lastCheckFailures(rt, pending.stepId), ...interruptionNote(rt) });
  }
  const saved = readArtifact(rt.handle, pending.artifact);
  const findings = saved && saved.result && saved.result.findings;
  if (saved.stepId !== pending.stepId || !Array.isArray(findings)) {
    throw new Error(`artifact ${pending.artifact} does not hold the ${pending.role} findings for ${REVIEW_FIX_TARGET}`);
  }
  const scope = fixOwners(findings, ownedWritePaths(rt));
  if (scope.outside) {
    throw new Error(`artifact ${pending.artifact} has a finding outside every step's writePaths`);
  }
  const { events } = readRun(rt.handle.ctx, rt.handle.runId);
  const from = events.findLastIndex((e) => e.type === 'review.changes-requested' && e.data.stepId === pending.stepId);
  if (from < 0) {
    throw new Error(`events.jsonl has no review.changes-requested event for the pending ${REVIEW_FIX_TARGET} of ${pending.stepId}`);
  }
  const lastChecks = events.slice(from + 1).filter((e) => e.type === 'checks.finished' && e.data.stepId === pending.stepId).at(-1);
  const failures = lastChecks ? lastChecks.data.results.filter((r) => r.exitCode !== 0) : [];
  return fixLoop(rt, pending.stepId, pending.role, findings, scope.owners, { ...(failures.length > 0 ? { findings, failures } : { findings }), ...interruptionNote(rt) });
}

function fixResultStored(rt, attempt) {
  const { events } = readRun(rt.handle.ctx, rt.handle.runId);
  return events.some((e) => (e.type === 'role.result' && e.data.stepId === REVIEW_FIX_TARGET && e.data.attempt === attempt && e.data.valid === true && e.data.status !== 'blocked')
    || (e.type === 'blocked.ruled' && e.data.stepId === REVIEW_FIX_TARGET && e.data.attempt === attempt && e.data.ruling === 'proceed'));
}

function storedBlockedResult(rt, attempt) {
  const { events } = readRun(rt.handle.ctx, rt.handle.runId);
  const stored = events.find((e) => e.type === 'role.result' && e.data.stepId === REVIEW_FIX_TARGET && e.data.attempt === attempt && e.data.valid === true && e.data.status === 'blocked');
  return stored ? readArtifact(rt.handle, stored.data.artifact).result : null;
}

async function fixLoop(rt, id, role, findings, owners, firstFeedback = { findings }) {
  const writePaths = [...new Set(owners.flatMap((o) => rt.byId.get(o).writePaths))];
  const affected = downstreamOf(rt.nodes, owners);
  const checkIds = [...new Set([...affected.flatMap((a) => rt.byId.get(a).checkIds), ...rt.policy.requiredChecks])];
  let feedback = firstFeedback;
  for (;;) {
    let attempt = rt.handle.state.reviewFix.attempt;
    const stored = attempt !== null && fixResultStored(rt, attempt);
    const blockedResult = attempt !== null && !stored ? storedBlockedResult(rt, attempt) : null;
    if (attempt !== null) {
      commit(rt, 'review-fix.resumed', { stepId: id, attempt, ...(stored || blockedResult ? { resultStored: true } : {}) }, (n) => {
        n.steps[id].status = 'RUNNING';
      });
    } else {
      markReady(rt, id);
      commit(rt, 'review-fix.started', { stepId: id, steps: owners }, (n) => {
        addRepairAttempt(n, REVIEW_FIX_TARGET);
        attempt = n.budget.repairAttempts[REVIEW_FIX_TARGET];
        n.reviewFix.attempt = attempt;
        n.steps[id].status = 'RUNNING';
      });
    }
    let checks = null;
    if (!stored) {
      const instruction = findings.length > 0 ? `Apply the ${role} findings` : 'Fix the failing required checks';
      const req = { role: 'coder', stepId: REVIEW_FIX_TARGET, statusId: id, attempt, goal: rt.plan.goal, instruction, acceptance: rt.work.filter((s) => owners.includes(s.id)).flatMap((s) => s.acceptance), writePaths, feedback };
      const call = blockedResult ? { result: blockedResult } : await callRole(rt, req);
      if (!call) {
        return false;
      }
      const issues = blockedResult ? [] : recordResult(rt, req, call.result).issues;
      if (issues.length > 0) {
        return stopStep(rt, id, 'BLOCKED', 'invalid-result', `invalid ${REVIEW_FIX_TARGET} result: ${issues.join('; ')}`);
      }
      if (call.result.status === 'blocked') {
        const ruled = await ruleOnBlocked(rt, { id, stepId: REVIEW_FIX_TARGET, attempt, instruction, acceptance: req.acceptance, writePaths, checkIds, feedback, blocked: call.result });
        if (!ruled) {
          return false;
        }
        if (ruled.ruling === 'retry') {
          commit(rt, 'review-fix.retry', { stepId: id, attempt }, (n) => {
            n.reviewFix.attempt = null;
            n.steps[id].status = 'RETRY_PENDING';
          });
          feedback = ruled.checks.failures.length > 0 ? { findings: [...findings, ...ruled.findings], failures: ruled.checks.failures } : { findings: [...findings, ...ruled.findings] };
          continue;
        }
        checks = ruled.checks;
      }
    }
    if (!checks) {
      commit(rt, 'review-fix.verifying', { stepId: id, attempt }, (n) => {
        n.steps[id].status = 'VERIFYING';
      });
      checks = await runChecks(rt, id, checkIds);
      if (!checks) {
        return false;
      }
    }
    if (checks.failures.length === 0) {
      const seal = rt.verifier.seal();
      if (seal.violations.length > 0) {
        return stopOnViolations(rt, id, seal.violations);
      }
      commit(rt, 'steps.rechecked', { stepId: id, steps: affected, checkIds, patchSha256: seal.patchSha256 }, (n) => {
        for (const [rid] of REVIEW_ROLES) {
          n.steps[rid].status = 'PENDING';
        }
        n.sealedPatch = seal.patchSha256;
        delete n.recheckAll;
        clearFailureOf(n, REVIEW_FIX_TARGET);
        delete n.reviewFix;
      });
      return true;
    }
    let stop = null;
    commit(rt, 'review-fix.check-failed', { stepId: id, attempt, failed: checks.failures.map((f) => f.id) }, (n) => {
      const same = recordFailure(n, checkSignature(REVIEW_FIX_TARGET, checks.failures));
      stop = same ? { reason: 'same-failure', message: `the same check failure happened 3 times in a row: ${failureText(checks.failures)}` } : fixStop(rt);
      n.steps[id].lastError = clean(failureText(checks.failures));
      n.reviewFix.attempt = null;
      if (!stop) {
        n.steps[id].status = 'RETRY_PENDING';
      }
    });
    if (stop) {
      return stopStep(rt, id, stopStatus(stop.reason), stop.reason, stop.message);
    }
    feedback = findings.length > 0 ? { findings, failures: checks.failures } : { failures: checks.failures };
  }
}
