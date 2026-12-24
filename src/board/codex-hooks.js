import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { firstLine } from '../util/proc.js';
import { hookCommand } from './hook-command.js';
import { toolLogDir } from './source.js';

const HOOK_EVENTS = ['PreToolUse', 'PostToolUse', 'SubagentStart', 'SubagentStop', 'Stop'];
const QUERY_TIMEOUT_MS = 10000;
const EXIT_WAIT_MS = 2000;
const HOOK_SETTING = /^\s*["']?(hooks\b|features["']?\s*(\.\s*["']?hooks\b|=.*\bhooks\b))/;

export function codexLauncher(command, args) {
  const name = path.win32.basename(command);
  if (/^codex(\.exe)?$/i.test(name)) {
    return { command, prefix: [] };
  }
  return /^node(\.exe)?$/i.test(name) && /(^|[\\/])codex\.js$/i.test(args[0] || '') ? { command, prefix: [args[0]] } : null;
}

function mentionsCodex({ command, argLists }) {
  return /^codex\b/i.test(path.win32.basename(command)) || argLists.some((args) => /(^|[\\/])codex(\.\w+)?$/i.test(args[0] || ''));
}

export function hookSetting(args) {
  return args.find((arg, i) => {
    const before = args[i - 1];
    if (before === '-c' || before === '--config') {
      return HOOK_SETTING.test(arg);
    }
    const joined = /^(?:--config=|-c=?)(.+)$/s.exec(arg);
    return joined ? HOOK_SETTING.test(joined[1]) : arg === '--disable=hooks' || (before === '--disable' && arg === 'hooks');
  }) ?? null;
}

export function codexHookCommand(ctx, platform = process.platform) {
  const command = hookCommand(ctx, 'codex');
  return platform === 'win32' ? `& ${command}` : command;
}

function hookArgs(command) {
  return HOOK_EVENTS.flatMap((name) => ['-c', `hooks.${name}=[{hooks=[{type="command",command=${JSON.stringify(command)},timeout=10}]}]`]);
}

function listHooks({ command, prefix }, args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...prefix, ...args, '-c', 'features.plugins=false', 'app-server'], { cwd: os.tmpdir(), env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    let text = '';
    let outcome = null;
    const settle = () => (outcome.error ? reject(outcome.error) : resolve(outcome.hooks));
    const finish = (error, hooks) => {
      if (outcome) {
        return;
      }
      outcome = { error, hooks };
      clearTimeout(timer);
      child.stdin.end();
      timer = setTimeout(() => {
        child.kill();
        settle();
      }, EXIT_WAIT_MS);
    };
    let timer = setTimeout(() => finish(new Error('it did not answer in time')), QUERY_TIMEOUT_MS);
    const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
    const read = (message) => {
      if (message.error) {
        finish(new Error(firstLine(String(message.error.message))));
      } else if (message.id === 1) {
        send({ method: 'initialized' });
        send({ id: 2, method: 'hooks/list', params: { cwds: [] } });
      } else if (message.id === 2) {
        finish(null, message.result.data.flatMap((entry) => entry.hooks));
      }
    };
    child.on('error', (err) => {
      finish(err);
      clearTimeout(timer);
      settle();
    });
    child.on('exit', () => {
      finish(new Error('it ended without an answer'));
      clearTimeout(timer);
      settle();
    });
    child.stdin.on('error', finish);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      const lines = (text + chunk).split('\n');
      text = lines.pop();
      try {
        lines.filter((line) => line.trim() !== '').forEach((line) => read(JSON.parse(line)));
      } catch (err) {
        finish(err);
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'agent-layers', version: '1' } } });
  });
}

async function trustedArgs(ctx, launcher, env) {
  const command = codexHookCommand(ctx);
  const args = hookArgs(command);
  const own = (await listHooks(launcher, args, env)).filter((h) => h.source === 'sessionFlags' && h.command === command && h.enabled !== false);
  const known = own.filter((h) => typeof h.key === 'string' && /^sha256:[0-9a-f]{64}$/.test(h.currentHash));
  if (known.length !== HOOK_EVENTS.length) {
    throw new Error('it did not accept the hooks of the board');
  }
  const state = known.map((h) => `${JSON.stringify(h.key)}={trusted_hash=${JSON.stringify(h.currentHash)}}`).join(',');
  return [...args, '-c', `hooks.state={${state}}`];
}

function launcherKey({ command, prefix }) {
  return JSON.stringify([command, ...prefix]);
}

export function describeCodex(ctx, profiles) {
  return profiles.some((p) => p.argLists.some((args) => codexLauncher(p.command, args) && hookSetting(args) === null))
    ? `board: records tool names, times and masked summaries of the Codex calls in ${toolLogDir(ctx)}, by adding its hooks to them with -c and trusting only those hooks, for that call only; --no-board turns it off`
    : null;
}

export async function connectCodex(ctx, profiles) {
  const notes = [];
  const added = new Map();
  for (const profile of profiles) {
    const { command, argLists, env } = profile;
    if (mentionsCodex(profile) && argLists.some((args) => codexLauncher(command, args) === null)) {
      notes.push(`the board gets no tool records from ${command}, because the policy starts Codex in a way agent-layers does not know`);
    }
    for (const args of argLists) {
      const launcher = codexLauncher(command, args);
      if (!launcher) {
        continue;
      }
      if (hookSetting(args) !== null) {
        notes.push(`the board gets no tool records from ${command} calls whose args set hooks themselves`);
        continue;
      }
      const key = launcherKey(launcher);
      if (added.has(key)) {
        continue;
      }
      try {
        added.set(key, await trustedArgs(ctx, launcher, env));
      } catch (err) {
        added.set(key, null);
        notes.push(`the board gets no tool records from ${command}, because its hooks could not be prepared: ${err.message}`);
      }
    }
  }
  return {
    notes,
    callArgs(command, args) {
      const launcher = codexLauncher(command, args);
      const more = launcher && hookSetting(args) === null ? added.get(launcherKey(launcher)) : null;
      return more ? [...launcher.prefix, ...more, ...args.slice(launcher.prefix.length)] : args;
    },
  };
}
