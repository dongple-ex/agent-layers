export const STATIONS = ['plan', 'prepare', 'code', 'check', 'review', 'audit'];
export const ROLE_STATION = { planner: 'plan', environment: 'prepare', coder: 'code', arbiter: 'code', reviewer: 'review', auditor: 'audit' };
export const ENDED = ['SUCCEEDED', 'FAILED', 'CANCELLED'];

export const RULES = {
  loopRiskFailures: 2,
  slowCallShare: 0.5,
  planLinkSeconds: 60,
  planLinkSecondsWithoutEnd: 600,
  planGoneSeconds: 3,
  planStaleMinutes: 30,
  planForgetHours: 24,
  relayQuietSeconds: 30,
  hideAfterHours: 24,
};

export const STOP_CODES = new Set([
  'maxAgentCalls', 'runTimeoutSeconds', 'transport', 'role-blocked', 'timeout', 'invalid-result', 'input-invalid',
  'baseline-failed', 'setup-failed', 'repair-limit', 'same-failure', 'policy-violation', 'finding-out-of-scope',
  'preflight-changed-files', 'baseline-unexpected', 'interrupted', 'process-left', 'process-unconfirmed',
]);

const TOOL_KINDS = {
  read: ['Read', 'NotebookRead'],
  edit: ['Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'apply_patch'],
  search: ['Grep', 'Glob', 'LS', 'ToolSearch', 'WebSearch', 'WebFetch'],
  run: ['Bash', 'PowerShell', 'BashOutput', 'KillShell'],
  delegate: ['Agent', 'Task'],
};
const KIND_OF = new Map(Object.entries(TOOL_KINDS).flatMap(([kind, names]) => names.map((name) => [name, kind])));

export function toolKind(name) {
  return KIND_OF.get(name) || 'other';
}
