import { fileURLToPath } from 'node:url';
import { toolLogDir } from './source.js';

const HOOK_SCRIPT = fileURLToPath(new URL('./tool-hook.js', import.meta.url));

export function hookCommand(ctx, ...more) {
  const paths = [ctx.nodePath || process.execPath, HOOK_SCRIPT, toolLogDir(ctx)];
  const unsafe = paths.find((p) => /["$`%]/.test(p));
  if (unsafe) {
    throw new Error(`this path holds a character a shell would change: ${unsafe}`);
  }
  return [...paths.map((p) => `"${p.replace(/\\/g, '/')}"`), ...more].join(' ');
}
