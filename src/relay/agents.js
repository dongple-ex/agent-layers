const GRANTED = 'auto';

function claudeText(message) {
  const blocks = Array.isArray(message?.content) ? message.content : [];
  return blocks.filter((block) => block.type === 'text').map((block) => block.text).join('');
}

function firstString(args) {
  const { command, CommandLine, file_path: filePath, path, Path, pattern, query, url } = args || {};
  return [command, CommandLine, filePath, path, Path, pattern, query, url].find((value) => typeof value === 'string') ?? null;
}

function parsed(text) {
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

const codexEvents = {
  read(event, seen) {
    if (event.type === 'thread.started') {
      seen.session = event.thread_id;
    } else if (event.type === 'turn.completed') {
      seen.usage = event.usage || null;
    } else if (event.type === 'turn.failed' || event.type === 'error') {
      seen.error = event.error?.message || event.message || null;
    }
  },
  rows(event) {
    const item = event.item || {};
    if (item.type === 'agent_message') {
      return event.type === 'item.completed' ? [{ phase: 'say', text: item.text }] : [];
    }
    const [tool, summary] = {
      command_execution: ['Bash', String(item.command ?? '').replace(/^\S*sh -l?c (['"]?)([\s\S]*)\1$/, '$2')],
      file_change: ['apply_patch', (Array.isArray(item.changes) ? item.changes : []).map((c) => c.path).join(', ')],
      web_search: ['WebSearch', item.query],
      mcp_tool_call: [`${item.server}.${item.tool}`, null],
    }[item.type] || [];
    if (!tool) {
      return [];
    }
    if (event.type === 'item.started') {
      return [{ phase: 'start', id: item.id, tool, summary }];
    }
    return event.type === 'item.completed' ? [{ phase: ['failed', 'declined'].includes(item.status) || item.exit_code > 0 ? 'failed' : 'ok', id: item.id, tool, summary }] : [];
  },
};

const claudeEvents = {
  read(event, seen) {
    if (event.session_id) {
      seen.session = event.session_id;
    }
    if (event.type === 'assistant' && !event.parent_tool_use_id && claudeText(event.message)) {
      seen.answer = claudeText(event.message);
    } else if (event.type === 'result') {
      seen.usage = event.usage ? { ...event.usage, output_tokens: event.usage.output_tokens ?? event.usage.outputTokens } : null;
      if (event.is_error || (event.subtype && event.subtype !== 'success')) {
        seen.error = event.result || event.error || (event.errors || []).join('; ') || event.subtype;
      } else {
        seen.answer = seen.answer || event.result;
      }
    }
  },
  rows(event) {
    if (event.type === 'tool_call') {
      const [kind, call = {}] = Object.entries(event.tool_call || {})[0] || [];
      const args = kind === 'function' ? parsed(call.arguments) : call.args;
      const tool = kind === 'function' ? call.name : { shellToolCall: 'Bash', readToolCall: 'Read' }[kind] || String(kind).replace(/ToolCall$/, '');
      const row = { id: event.call_id, tool, summary: firstString(args) };
      if (event.subtype === 'started') {
        return [{ phase: 'start', ...row }];
      }
      return event.subtype === 'completed' ? [{ phase: call.result?.success ? 'ok' : 'failed', ...row }] : [];
    }
    const blocks = Array.isArray(event.message?.content) ? event.message.content : [];
    if (event.type === 'assistant') {
      return blocks.flatMap((block) => {
        if (block.type === 'text') {
          return [{ phase: 'say', text: block.text }];
        }
        return block.type === 'tool_use' ? [{ phase: 'start', id: block.id, tool: block.name, summary: firstString(block.input) }] : [];
      });
    }
    return event.type === 'user' ? blocks.filter((block) => block.type === 'tool_result').map((block) => ({ phase: block.is_error ? 'failed' : 'ok', id: block.tool_use_id })) : [];
  },
};

const agyEvents = {
  read(event, seen) {
    const step = event.step_update;
    if (event.conversation_id || step?.conversation_id) {
      seen.session = event.conversation_id || step.conversation_id;
    }
    if (event.event === 'result') {
      const { status, response, error, usage } = event.result || {};
      seen.usage = usage || null;
      if (status === 'SUCCESS') {
        seen.answer = response;
      } else {
        seen.error = error || status || 'no status';
      }
    }
  },
  rows(event) {
    const step = event.step_update;
    if (step?.step_type !== 'tool') {
      return [];
    }
    const row = { id: `step-${step.step_index}`, tool: step.tool_name, summary: firstString(step.tool_info?.parameters) };
    if (step.state === 'ACTIVE') {
      return [{ phase: 'start', ...row }];
    }
    return [{ phase: step.state === 'DONE' && !/^Command exited with code [1-9]/.test(step.tool_info?.output || '') ? 'ok' : 'failed', ...row }];
  },
};

const geminiEvents = {
  read(event, seen) {
    if (event.type === 'init') {
      seen.session = event.session_id;
    } else if (event.type === 'message' && event.role === 'assistant') {
      seen.answer = event.delta ? (seen.answer || '') + event.content : event.content;
    } else if (event.type === 'tool_use') {
      seen.answer = null;
    } else if (event.type === 'result') {
      seen.usage = event.stats || null;
      seen.error = event.status === 'error' ? event.error?.message || 'unknown error' : null;
    }
  },
  rows(event) {
    if (event.type === 'tool_use') {
      return [{ phase: 'start', id: event.tool_id, tool: event.tool_name, summary: firstString(event.parameters) }];
    }
    return event.type === 'tool_result' ? [{ phase: event.status === 'error' ? 'failed' : 'ok', id: event.tool_id }] : [];
  },
};

const copilotEvents = {
  read(event, seen) {
    if (event.type === 'assistant.message' && event.data.content) {
      seen.answer = event.data.content;
    } else if (event.type === 'session.error') {
      seen.error = event.data.message || 'unknown error';
    } else if (event.type === 'result') {
      seen.session = event.sessionId;
    }
  },
  rows({ type, data }) {
    if (type === 'assistant.message' && data.content) {
      return [{ phase: 'say', text: data.content }];
    }
    if (type === 'tool.execution_start') {
      return [{ phase: 'start', id: data.toolCallId, tool: data.toolName, summary: firstString(data.arguments) }];
    }
    return type === 'tool.execution_complete' ? [{ phase: data.success ? 'ok' : 'failed', id: data.toolCallId }] : [];
  },
};

const kimiEvents = {
  read(event, seen) {
    if (event.type === 'session.resume_hint') {
      seen.session = event.session_id;
    } else if (event.role === 'assistant' && event.content && !event.tool_calls?.length) {
      seen.answer = claudeText(event) || String(event.content);
    }
  },
  rows(event) {
    if (event.role === 'assistant') {
      const text = claudeText(event) || event.content;
      const calls = (event.tool_calls || []).map((call) => ({ phase: 'start', id: call.id, tool: call.function?.name, summary: firstString(parsed(call.function?.arguments)) }));
      return [...(typeof text === 'string' && text ? [{ phase: 'say', text }] : []), ...calls];
    }
    return event.role === 'tool' ? [{ phase: 'ok', id: event.tool_call_id }] : [];
  },
};

const opencodeEvents = {
  read(event, seen) {
    if (event.sessionID) {
      seen.session = event.sessionID;
    }
    if (event.type === 'text') {
      seen.answer = event.part.text;
    } else if (event.type === 'error') {
      seen.error = event.error?.data?.message || event.error?.message || event.error?.name || 'unknown error';
    }
  },
  rows({ type, part }) {
    if (type === 'text') {
      return [{ phase: 'say', text: part.text }];
    }
    return type === 'tool_use' ? [{ phase: part.state?.status === 'error' ? 'failed' : 'ok', id: part.callID || part.id, tool: part.tool, summary: firstString(part.state?.input) }] : [];
  },
};

const gooseEvents = {
  read(event, seen) {
    if (event.type === 'message' && event.message?.role === 'assistant') {
      const text = claudeText(event.message);
      const isSame = seen.messageId && seen.messageId === event.message.id;
      seen.answer = text ? (isSame ? seen.answer || '' : '') + text : seen.answer;
      seen.messageId = event.message.id;
    } else if (event.type === 'error') {
      seen.error = event.error || 'unknown error';
    }
  },
  rows(event) {
    const blocks = Array.isArray(event.message?.content) ? event.message.content : [];
    return blocks.flatMap((block) => {
      if (block.type === 'toolRequest') {
        const call = block.toolCall?.value || {};
        return [{ phase: 'start', id: block.id, tool: call.name, summary: firstString(call.arguments) }];
      }
      return block.type === 'toolResponse' ? [{ phase: block.toolResult?.status === 'error' ? 'failed' : 'ok', id: block.id }] : [];
    });
  },
};

const clineEvents = {
  read(event, seen) {
    if (event.type === 'run_start') {
      seen.session = event.sessionId;
    } else if (event.type === 'run_result') {
      seen.answer = event.text;
      seen.error = event.finishReason === 'error' ? event.text || 'unknown error' : null;
    } else if (event.type === 'error') {
      seen.error = event.message || 'unknown error';
    }
  },
  rows: () => [],
};

const junieEvents = {
  read(event, seen) {
    if ('result' in event || 'errors' in event) {
      seen.session = event.sessionId || null;
      seen.answer = event.result || null;
      seen.error = (event.errors || []).join('; ') || null;
    }
  },
  rows: () => [],
};

export const RELAY_AGENTS = {
  codex: {
    label: 'Codex',
    commands: ['codex'],
    hasOwnSandbox: true,
    login: ['login', 'status'],
    events: codexEvents,
    args: (job, files) => [
      'exec',
      ...(job.session ? ['resume', job.session] : []),
      '--skip-git-repo-check',
      '-c', 'approval_policy="never"',
      '-c', `sandbox_mode="${job.write ? 'workspace-write' : 'read-only'}"`,
      ...(job.model ? ['-m', job.model] : []),
      '--json',
      '-o', files.answer,
      '-',
    ],
  },
  claude: {
    label: 'Claude Code',
    commands: ['claude'],
    state: ['.claude', '.claude.json'],
    login: ['auth', 'status'],
    events: claudeEvents,
    args: (job) => [
      '--print', '--verbose',
      '--output-format', 'stream-json',
      '--permission-mode', GRANTED,
      ...(job.session ? ['--resume', job.session] : []),
      ...(job.model ? ['--model', job.model] : []),
    ],
  },
  antigravity: {
    label: 'Antigravity',
    commands: ['agy'],
    state: ['.gemini'],
    login: ['login', '--status'],
    events: agyEvents,
    input: (prompt) => `${JSON.stringify({ event: 'user', message: { role: 'user', content: prompt } })}\n`,
    args: (job) => [
      '--no-server',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--mode', 'accept-edits',
      ...(job.session ? [`--conversation=${job.session}`] : []),
      ...(job.model ? ['--model', job.model] : []),
      '--print=',
    ],
  },
  grok: {
    label: 'Grok Build',
    commands: ['grok'],
    state: ['.grok'],
    events: claudeEvents,
    args: (job, files) => [
      '--prompt-file', files.prompt,
      '--output-format', 'stream-json',
      '--permission-mode', GRANTED,
      '--no-auto-update',
      '--leader-socket', '/tmp/grok-leader.sock',
      ...(job.session ? ['--resume', job.session] : []),
      ...(job.model ? ['--model', job.model] : []),
    ],
  },
  gemini: {
    label: 'Gemini CLI',
    commands: ['gemini'],
    state: ['.gemini'],
    events: geminiEvents,
    args: (job) => [
      '--output-format', 'stream-json',
      '--approval-mode', 'auto_edit',
      '--skip-trust',
      ...(job.session ? ['--resume', job.session] : []),
      ...(job.model ? ['--model', job.model] : []),
    ],
  },
  copilot: {
    label: 'GitHub Copilot',
    commands: ['copilot'],
    state: ['.copilot'],
    events: copilotEvents,
    args: (job) => [
      '--output-format', 'json',
      '--no-ask-user',
      '--no-auto-update',
      '--allow-tool=write',
      '--allow-tool=shell',
      ...(job.session ? [`--resume=${job.session}`] : []),
      ...(job.model ? ['--model', job.model] : []),
    ],
  },
  cursor: {
    label: 'Cursor',
    commands: ['cursor-agent'],
    state: ['.cursor', '.config/cursor'],
    login: ['status'],
    events: claudeEvents,
    promptIsArgument: true,
    args: (job, files) => [
      '--print',
      '--output-format', 'stream-json',
      '--trust',
      ...(job.session ? ['--resume', job.session] : []),
      ...(job.model ? ['--model', job.model] : []),
      '--', files.text,
    ],
  },
  opencode: {
    label: 'OpenCode',
    commands: ['opencode'],
    state: ['.config/opencode', '.local/share/opencode', '.local/state/opencode', '.cache/opencode'],
    events: opencodeEvents,
    args: (job) => [
      'run', '--standalone',
      '--format', 'json',
      ...(job.session ? ['--session', job.session] : []),
      ...(job.model ? ['--model', job.model] : []),
    ],
  },
  junie: {
    label: 'Junie',
    commands: ['junie'],
    state: ['.junie'],
    events: junieEvents,
    isOneDocument: true,
    args: (job) => [
      '--output-format', 'json',
      ...(job.session ? ['--session-id', job.session] : []),
      ...(job.model ? ['--model', job.model] : []),
    ],
  },
  kiro: {
    label: 'Kiro',
    commands: ['kiro-cli'],
    state: ['.kiro', '.local/share/kiro-cli'],
    login: ['whoami'],
    isPlainText: true,
    args: (job) => [
      'chat', '--no-interactive',
      '--trust-tools=fs_read,fs_write,execute_bash',
      ...(job.model ? ['--model', job.model] : []),
    ],
  },
  amp: {
    label: 'Amp',
    commands: ['amp'],
    state: ['.config/amp', '.local/share/amp', '.cache/amp'],
    events: claudeEvents,
    args: (job) => [
      ...(job.session ? ['threads', 'continue', job.session] : []),
      '--execute', '--stream-json',
      ...(job.model ? ['--model', job.model] : []),
    ],
  },
  factory: {
    label: 'Factory Droid',
    commands: ['droid'],
    state: ['.factory'],
    events: claudeEvents,
    isOneDocument: true,
    args: (job, files) => [
      'exec', '--output-format', 'json',
      ...(job.write ? ['--auto', 'medium'] : []),
      '--file', files.prompt,
      ...(job.session ? ['--session-id', job.session] : []),
      ...(job.model ? ['--model', job.model] : []),
    ],
  },
  devin: {
    label: 'Devin CLI',
    commands: ['devin'],
    state: ['.config/devin', '.local/share/devin'],
    isPlainText: true,
    args: (job, files) => [
      '--print',
      '--prompt-file', files.prompt,
      '--permission-mode', 'accept-edits',
      '--respect-workspace-trust', 'false',
      ...(job.model ? ['--model', job.model] : []),
    ],
  },
  qwen: {
    label: 'Qwen Code',
    commands: ['qwen'],
    state: ['.qwen'],
    events: claudeEvents,
    args: (job) => [
      '--output-format', 'stream-json',
      '--approval-mode', 'auto-edit',
      '--allowed-tools', 'run_shell_command',
      ...(job.session ? ['--resume', job.session] : []),
      ...(job.model ? ['--model', job.model] : []),
    ],
  },
  cline: {
    label: 'Cline',
    commands: ['cline'],
    state: ['.cline'],
    env: { CLINE_SESSION_BACKEND_MODE: 'local', CLINE_TRUST_WORKSPACE: '1' },
    events: clineEvents,
    args: (job) => [
      '--json', '--verbose',
      ...(job.session ? ['--id', job.session] : []),
      ...(job.model ? ['--model', job.model] : []),
    ],
  },
  goose: {
    label: 'Goose',
    commands: ['goose'],
    state: ['.config/goose', '.local/share/goose', '.local/state/goose'],
    events: gooseEvents,
    ownSession: true,
    args: (job, files) => [
      'run', '--instructions', files.prompt,
      '--output-format', 'stream-json',
      '--name', job.session || job.id,
      ...(job.session ? ['--resume'] : []),
      ...(job.model ? ['--model', job.model] : []),
    ],
  },
  kimi: {
    label: 'Kimi Code',
    commands: ['kimi'],
    state: ['.kimi-code'],
    events: kimiEvents,
    args: (job) => [
      '--prompt', '--stdin',
      '--output-format', 'stream-json',
      ...(job.session ? ['--session', job.session] : []),
      ...(job.model ? ['--model', job.model] : []),
    ],
  },
};
