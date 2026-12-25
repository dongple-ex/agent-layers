import path from 'node:path';
import { connectClaude, describeClaude } from './claude-plugin.js';
import { connectCodex, describeCodex } from './codex-hooks.js';
import { boardCommandLine, canOpenWindow } from './open.js';

const UNSUPPORTED = /^(grok|agy|gemini)(\.exe)?$/i;

function unsupportedNotes(profiles) {
  return profiles.filter((p) => UNSUPPORTED.test(path.win32.basename(p.command))).map((p) => `the board gets no tool records from ${p.command}, because agent-layers knows no way to add a hook to its calls without changing your own settings`);
}

export function boardLink(ctx, flags) {
  const off = flags['no-board'] === true;
  const commandLine = (...args) => boardCommandLine([...args, ...(typeof flags.home === 'string' ? ['--home', path.resolve(flags.home)] : [])]);
  return {
    describe(profiles) {
      return off ? [] : [describeClaude(ctx, profiles), describeCodex(ctx, profiles)].filter(Boolean);
    },
    watch(runId) {
      return canOpenWindow()
        ? ['watch it while it runs, from another shell:', `  see it once:   ${commandLine(runId, '--once')}`, `  open a window: ${commandLine(runId, '--open')}`]
        : ['watch it while it runs, from another shell:', `  see it once: ${commandLine(runId, '--once')}`, `  live view:   ${commandLine(runId)}`];
    },
    next(runId) {
      return `watch: ${commandLine(runId, ...(canOpenWindow() ? ['--open'] : []))}`;
    },
    async connect(profiles) {
      if (off) {
        return { notes: [], callArgs: (command, args) => args };
      }
      const claude = await connectClaude(ctx, profiles);
      const codex = await connectCodex(ctx, profiles);
      return {
        notes: [...new Set([...claude.notes, ...codex.notes, ...unsupportedNotes(profiles)])],
        callArgs: (command, args) => codex.callArgs(command, claude.callArgs(command, args)),
      };
    },
  };
}
