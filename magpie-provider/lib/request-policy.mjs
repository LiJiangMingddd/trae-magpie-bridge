import { partText, partImages } from './message-utils.mjs';
import { extractForcedArgsFromText, stripToolMarkupText } from './content-filter.mjs';

export function normalizeToolChoice(chat = {}) {
  const tc = chat?.tool_choice ?? chat?.toolChoice;
  if (tc === undefined || tc === null || tc === '') return 'auto';
  if (typeof tc === 'string') {
    const v = tc.trim().toLowerCase();
    if (v === 'none') return 'none';
    if (v === 'required' || v === 'any') return 'required';
    return 'auto';
  }
  if (typeof tc === 'object') {
    const t = String(tc.type || '').toLowerCase();
    if (t === 'none') return 'none';
    if (t === 'any' || t === 'required') return 'required';
    if (t === 'tool' && tc.name) return { name: String(tc.name) };
    if (t === 'function' && tc.function?.name) return { name: String(tc.function.name) };
    if (!t && tc.name) return { name: String(tc.name) };
    if (!t && tc.function?.name) return { name: String(tc.function.name) };
  }
  return 'auto';
}

export function disableParallel(chat = {}) {
  return chat?.parallel_tool_calls === false
    || chat?.parallelToolCalls === false
    || chat?.tool_choice?.disable_parallel_tool_use === true
    || chat?.toolChoice?.disable_parallel_tool_use === true;
}

export function normalizeTools(tools) {
  if (!Array.isArray(tools) || !tools.length) return [];
  const out = [];
  for (const t of tools) {
    const f = t?.function ?? t;
    if (!f || !f.name) continue;
    let p = f.parameters ?? f.input_schema;
    out.push({
      name: String(f.name),
      description: String(f.description ?? ''),
      parameters: typeof p === 'string' ? p : JSON.stringify(p ?? {}),
    });
  }
  return out;
}

export function toolNamesOf(chat) {
  return new Set(normalizeTools(chat?.tools).map((t) => t.name));
}

export function filterUpstreamToolCalls(toolCalls, clientToolNames, chat = {}) {
  const choice = normalizeToolChoice(chat);
  if (choice === 'none') return [];
  let list = (toolCalls || []).filter((tc) => {
    const name = String(tc?.name || '');
    if (!name || name === 'finish' || name === 'ReplyUser' || name === 'NotifyUser' || name === 'run_mcp' || name === 'unknown_tool') return false;
    if (clientToolNames && clientToolNames.size) return clientToolNames.has(name);
    return false;
  });
  if (choice && typeof choice === 'object' && choice.name) {
    const named = list.filter((tc) => tc.name === choice.name);
    if (named.length) list = named;
  }
  if (disableParallel(chat)) list = list.slice(0, 1);
  return list;
}

export function satisfiesToolChoice(toolCalls, content, chat, clientToolNames, allTools = []) {
  const choice = normalizeToolChoice(chat);
  if (choice === 'none') return (toolCalls || []).length === 0;
  if (choice === 'required') return (toolCalls || []).some((tc) => clientToolNames.has(tc.name));
  if (typeof choice === 'object' && choice.name) {
    const want = choice.name;
    if ((toolCalls || []).some((tc) => tc.name === want)) return true;
    const names = clientToolNames || new Set(allTools.map((t) => t.name));
    return !!extractForcedArgsFromText(content || '', want, allTools.length ? allTools : [...names].map((n) => ({ name: n })));
  }
  return true;
}

export function applyToolChoiceToResponse(acc, chat, allTools = []) {
  const clientTools = normalizeTools(chat?.tools);
  const allNormalized = allTools.length ? allTools : clientTools;
  const names = new Set(clientTools.map((t) => t.name));
  const choice = normalizeToolChoice(chat);
  if (choice === 'none') {
    acc.toolCalls = [];
    if (acc.content && /<\/?tool_call\b|<\/?[｜|]DSML[｜|]|<\/?tool_operation\b/i.test(acc.content)) {
      acc.content = stripToolMarkupText(acc.content)
        .replace(/<\/?tool_operation[^>]*>/gi, '')
        .replace(/<｜DSML｜[^>]*>/g, '')
        .trim();
      acc.contentCleaned = true;
    }
  }
  else {
    acc.toolCalls = filterUpstreamToolCalls(acc.toolCalls, names, chat);
    if (typeof choice === 'object' && choice.name) {
      if (!acc.toolCalls.some((tc) => tc.name === choice.name)) {
        const forcedArgs = extractForcedArgsFromText(acc.content || '', choice.name, allNormalized);
        if (forcedArgs !== null) {
          acc.toolCalls = [{ id: `call_${Date.now().toString(36)}${Math.random().toString(16).slice(2, 8)}`, nativeId: '', nativeName: choice.name, name: choice.name, arguments: forcedArgs }];
          acc.content = '';
        }
      } else {
        acc.toolCalls = acc.toolCalls.filter((tc) => tc.name === choice.name);
      }
    }
    if (disableParallel(chat)) acc.toolCalls = acc.toolCalls.slice(0, 1);
  }
  if (acc.toolCalls.length) {
    acc.finish = 'tool_calls';
  } else {
    acc.finish = 'stop';
  }
  return acc;
}

export function buildToolDirectives(chat, effectiveTools) {
  const directives = [];
  const choice = normalizeToolChoice(chat);
  if (choice === 'none') {
    directives.push('<tool_choice mode="none">\nDo NOT call any tools in this response. Reply directly in plain natural-language text. Never emit <tool_call>, <｜DSML｜...>, JSON tool envelopes, or tool names.\n</tool_choice>');
  } else if (choice === 'required') {
    directives.push('<tool_choice mode="required">\nYou MUST call at least one of the provided client tools using a native function/tool call in this response, using its exact name from your function/tool list. Do NOT answer with plain text only and do NOT call `finish` without calling a client tool.\n</tool_choice>');
  } else if (typeof choice === 'object' && choice.name) {
    directives.push(`<tool_choice mode="required">\nYou MUST call the client tool named "${choice.name}" directly using a native function/tool call in this response, with name="${choice.name}" and arguments matching its schema. It is forbidden to call any other tool (including finish, Bash, Shell, etc.), forbidden to run any command instead of calling "${choice.name}", and forbidden to reply with plain text only.\n</tool_choice>`);
  }
  if (disableParallel(chat)) {
    directives.push('<parallel_tool_calling disabled="true">\nDo NOT make parallel tool calls. Call at most ONE tool per turn, then wait for its result.\n</parallel_tool_calling>');
  }
  const maxTok = readMaxTokens(chat);
  if (maxTok !== undefined && maxTok <= 64) {
    // Do not mention token counts (models tend to write meta-refusals about
    // token budgets); simply ask for immediate minimal deliberation and direct
    // text output so upstream finishes quickly before output-side truncation.
    directives.push(
      '<brief_mode>\nSkip planning and analysis. Output the text directly without thinking first.\n</brief_mode>',
    );
  }
  return directives.join('\n\n');
}

export function filterToolsForChoice(tools, chat) {
  const choice = normalizeToolChoice(chat);
  if (choice === 'none') return [];
  if (typeof choice === 'object' && choice.name) {
    return tools.filter((t) => t.name === choice.name);
  }
  return tools;
}

export function readMaxTokens(chat = {}) {
  const raw = chat.max_tokens ?? chat.maxTokens ?? chat.max_completion_tokens ?? chat.maxCompletionTokens;
  if (raw === undefined || raw === null || raw === '') return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return Math.min(Math.max(1, Math.floor(n)), 32000);
}

export function readStopSequences(chat = {}) {
  const raw = chat.stop ?? chat.stop_sequences ?? chat.stopSequences;
  if (typeof raw === 'string' && raw) return [raw];
  if (Array.isArray(raw)) return raw.filter((s) => typeof s === 'string' && s.length > 0);
  return [];
}

export function applyStopSequences(text, stops = []) {
  let best = -1;
  for (const s of stops) {
    if (!s) continue;
    const idx = String(text || '').indexOf(s);
    if (idx >= 0 && (best < 0 || idx < best)) best = idx;
  }
  if (best >= 0) return { text: String(text).slice(0, best), stopped: true };
  return { text: String(text || ''), stopped: false };
}

// Conservative output-side cap so finish_reason:'length' / stop_reason:max_tokens
// is honored even though upstream agent loop ignores max_tokens. Never touches
// tool_calls.arguments JSON.
export function maxTextCharsForTokens(maxTokens) {
  if (maxTokens === undefined || maxTokens === null) return null;
  return Math.max(8, Math.floor(maxTokens * 1.6));
}

export function truncateCodeUnits(text, maxUnits) {
  if (maxUnits === null || maxUnits === undefined) return String(text || '');
  const s = String(text || '');
  if (s.length <= maxUnits) return s;
  let end = Math.max(0, maxUnits);
  if (end > 0) {
    const code = s.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return s.slice(0, end);
}

export function applyOutputLimits(acc, chat) {
  const stops = readStopSequences(chat);
  const maxTokens = readMaxTokens(chat);
  let lengthTruncated = false;
  let stopMatched = false;

  if (!acc.toolCalls || !acc.toolCalls.length) {
    let text = acc.content || '';
    if (stops.length) {
      const r = applyStopSequences(text, stops);
      text = r.text;
      stopMatched = r.stopped;
    }
    const charLimit = maxTextCharsForTokens(maxTokens);
    if (!stopMatched && !acc.truncatedByLength && charLimit !== null && text.length > charLimit) {
      text = truncateCodeUnits(text, charLimit);
      lengthTruncated = true;
    }
    if (acc.truncatedByLength) lengthTruncated = true;
    acc.content = text;
  } else {
    // Tool calls exist: only cap surrounding narration if extreme, never arguments.
    const charLimit = maxTextCharsForTokens(maxTokens);
    if (charLimit !== null && !acc.truncatedByLength && acc.content && acc.content.length > charLimit) {
      acc.content = truncateCodeUnits(acc.content, charLimit);
      lengthTruncated = true;
    }
    if (acc.truncatedByLength) lengthTruncated = true;
  }
  acc.truncatedByLength = lengthTruncated;
  acc.matchedStopSequence = stopMatched;
  if (acc.toolCalls?.length) acc.finish = 'tool_calls';
  else if (lengthTruncated) acc.finish = 'length';
  else acc.finish = 'stop';
  return acc;
}

// Map a role:'tool' message to commit_toolcall_result status + fields.
export function classifyToolResult(tm) {
  const rawText = partText(tm?.content);
  const trimmed = rawText.trim();
  const explicitError = tm?.is_error === true || tm?.isError === true || tm?.error === true;
  const isErrorPrefix = /^(?:<tool_use_error>|Error\b|error\b|ERROR\b|Tool execution failed|Tool failed|Command failed|Failed\b|failed\b)/.test(trimmed);
  const exitMatch = /(?:^|\n|\s)Exit code[: ]+([1-9]\d*)\b/.exec(trimmed) || /<command_exit_code>([1-9]\d*)<\/command_exit_code>/.exec(trimmed);
  const looksFailedText = /^(?:Permission denied\b|Access denied\b|Operation not permitted\b|File does not exist\b|No such file or directory\b|command not found\b|not recognized as an internal|Traceback \(most recent call last\))/.test(trimmed);
  const failed = explicitError || isErrorPrefix || !!exitMatch || looksFailedText;
  if (failed) {
    const msg = trimmed && trimmed !== '(no output)' ? rawText : 'Tool execution failed with empty error output';
    return { status: 'failed', errorMessage: msg, resp: '', isError: true };
  }
  const resp = rawText === '' ? '(empty output)' : rawText === '(no output)' ? '' : rawText;
  return { status: 'success', errorMessage: '', resp: rawText === '(no output)' ? '(empty output)' : resp, isError: false };
}

export function buildCommitToolResult(pending, tm, skippedMode = 'cancelled') {
  if (!tm) {
    const msg = skippedMode === 'skipped'
      ? 'Tool call skipped / not executed by user (parallel tool calls disabled or partial result returned)'
      : 'User interrupted / cancelled the tool call';
    return {
      agent_run_id: pending.agentRunId || '',
      toolcall_id: pending.nativeId,
      toolcall_name: pending.nativeName || 'run_mcp',
      toolcall_resp: '',
      toolcall_status: 'failed',
      toolcall_error_message: msg,
      is_truncated: null,
    };
  }
  const c = classifyToolResult(tm);
  return {
    agent_run_id: pending.agentRunId || '',
    toolcall_id: pending.nativeId,
    toolcall_name: pending.nativeName || 'run_mcp',
    toolcall_resp: c.status === 'failed' ? '' : c.resp,
    toolcall_status: c.status,
    toolcall_error_message: c.errorMessage,
    is_truncated: null,
  };
}

function toolCallNameAndArgs(tc) {
  const fn = tc?.function || tc || {};
  const name = String(fn.name || tc?.name || 'tool');
  const args = fn.arguments ?? tc?.arguments ?? {};
  return { name, args: typeof args === 'string' ? args : JSON.stringify(args) };
}

// Structured transcript for fresh-conversation fallback (user interrupts, partial
// tool results + new user text, lost upstream state, branches). Clearly records
// what ran, what was cancelled/skipped, and the newest user instruction.
export function buildTranscriptPrompt(messages = [], { cancelNote = 'Tool execution cancelled by user (not executed)' } = {}) {
  const parts = [];
  let collectedImages = [];
  let latestUserText = '';
  for (const m of messages) {
    if (!m) continue;
    const txt = partText(m.content);
    const imgs = partImages(m.content);
    if (m.role === 'system' || m.role === 'developer') {
      parts.push(`[system instructions]\n${txt}`);
    } else if (m.role === 'user') {
      // Note: Anthropic tool_result blocks arrive as role:'user' via some adapters.
      if (Array.isArray(m.content) && m.content.some((p) => p?.type === 'tool_result') && !txt.trim()) {
        for (const p of m.content) {
          if (p?.type !== 'tool_result') continue;
          const body = partText(p.content);
          const isErr = p.is_error === true;
          parts.push(`<tool_results>\n<result tool_call_id="${p.tool_use_id || ''}" status="${isErr ? 'failed' : 'success'}">\n${body || '(empty output)'}\n</result>\n</tool_results>`);
        }
        continue;
      }
      latestUserText = txt;
      const imgNote = imgs.length ? `\n${imgs.map(() => '[image attached]').join('\n')}` : '';
      collectedImages = collectedImages.concat(imgs);
      parts.push(`<user_message>\n${txt}${imgNote}\n</user_message>`);
    } else if (m.role === 'assistant') {
      const calls = Array.isArray(m.tool_calls) ? m.tool_calls.map(toolCallNameAndArgs) : [];
      let block = `<assistant_message>\n${txt || (calls.length ? '(requested tool calls)' : '')}\n`;
      for (let i = 0; i < calls.length; i++) {
        block += `<requested_tool_call id="${m.tool_calls[i].id || `index-${i}`}" name="${calls[i].name}">${calls[i].args}</requested_tool_call>\n`;
      }
      block += '</assistant_message>';
      parts.push(block);
    } else if (m.role === 'tool') {
      const c = classifyToolResult(m);
      const body = c.status === 'failed' ? c.errorMessage : c.resp;
      parts.push(`<tool_results>\n<result tool_call_id="${m.tool_call_id || ''}" status="${c.status}">\n${body || (c.status === 'failed' ? '(failed with no message)' : '(empty output)')}\n</result>\n</tool_results>`);
    }
  }

  // Annotate pending tool calls that never got a matching role:'tool' result.
  const answeredIds = new Set(messages.filter((m) => m?.role === 'tool').map((m) => String(m.tool_call_id || '')));
  const unanswered = [];
  for (const m of messages) {
    if (m?.role !== 'assistant' || !Array.isArray(m.tool_calls)) continue;
    for (const tc of m.tool_calls) {
      if (tc?.id && !answeredIds.has(String(tc.id))) unanswered.push(toolCallNameAndArgs(tc).name + ':' + tc.id);
    }
  }
  if (unanswered.length) {
    parts.push(`<unexecuted_tool_calls note="${cancelNote}">\n${unanswered.join('\n')}\n</unexecuted_tool_calls>`);
  }

  const topRule = 'Continue the conversation described in the transcript below. Each <tool_results> block records a tool call that ALREADY finished (status="success", "failed", or cancelled). Never re-run, retry, or resume any earlier or cancelled/unexecuted tool call unless the newest user message explicitly asks you to do so.';
  // Only point back to latestUserText when the conversation did NOT end on fresh
  // tool results after that user message; otherwise tell the model to use those
  // completed tool results to advance the user's task (critical after ToolSearch
  // rebuilds so the model calls newly loaded tools instead of re-calling ToolSearch).
  let lastNonSysRole = '';
  for (let i = messages.length - 1; i >= 0; i--) {
    const r = messages[i]?.role;
    if (r && r !== 'system' && r !== 'developer') { lastNonSysRole = r; break; }
  }
  const endsOnToolResult = lastNonSysRole === 'tool'
    || (lastNonSysRole === 'user' && messages[messages.length - 1]?.content && Array.isArray(messages[messages.length - 1].content) && messages[messages.length - 1].content.some((p) => p?.type === 'tool_result'));
  const bottomRule = endsOnToolResult
    ? `<completed_tool_results_now>\nAll tool results recorded above are final and already returned. If those results loaded or unlocked other tools (for example ToolSearch), call the loaded tools directly now via native function/tool calls using their exact names. If the user's overall request requires data from other tools, call them now instead of summarizing. Only give a final plain-text answer if the user's overall goal is already fully achieved. Do NOT call discovery/loading tools again when their results are already recorded above.\n</completed_tool_results_now>`
    : (latestUserText.trim()
      ? `<latest_user_instruction>\n${latestUserText}\n</latest_user_instruction>\n\nRespond directly to <latest_user_instruction> now. Do not repeat or resume any earlier tool commands from the transcript.`
      : 'Now respond to the latest user message using the recorded tool results above (a failed tool result means the command FAILED, do not claim it succeeded). Do not re-run failed or cancelled tool calls.');

  const sysAndRest = parts.filter((p) => p.startsWith('[system instructions]')).join('\n\n');
  const historyParts = parts.filter((p) => !p.startsWith('[system instructions]'));
  const promptBody = `${topRule}\n\n${sysAndRest ? sysAndRest + '\n\n' : ''}<conversation_transcript>\n${historyParts.join('\n\n')}\n</conversation_transcript>\n\n${bottomRule}`;
  return { prompt: promptBody, imageUrls: collectedImages };
}
