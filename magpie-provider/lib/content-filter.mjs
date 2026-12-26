// Pure content post-processing helpers for the Trae IDEA provider:
// - streaming-safe <think>...</think> splitting inside thought text
// - current-turn history vs thought text reconciliation (no dup / no loss)
// - <tool_call> / DSML markup cleanup and structured call extraction

export function createThinkState() {
  return { inThink: false, pending: '' };
}

function indexOfIgnoreCase(haystack, needle, from = 0) {
  return haystack.toLowerCase().indexOf(needle, from);
}

function partialSuffixLength(text, tag) {
  const max = Math.min(text.length, tag.length - 1);
  for (let len = max; len >= 1; len--) {
    if (tag.startsWith(text.slice(text.length - len).toLowerCase())) return len;
  }
  return 0;
}

// Feed a chunk of `thought` text; returns { content, reasoning } pieces to emit.
export function pushThinkText(state, chunk) {
  const buf = (state.pending || '') + String(chunk || '');
  state.pending = '';
  let content = '';
  let reasoning = '';
  let i = 0;
  while (i < buf.length) {
    const rest = buf.slice(i);
    if (!state.inThink) {
      const idx = indexOfIgnoreCase(rest, '<think>');
      if (idx === 0) {
        state.inThink = true;
        i += 7;
        continue;
      }
      if (idx > 0) {
        content += rest.slice(0, idx);
        i += idx;
        continue;
      }
      const hold = partialSuffixLength(rest, '<think>');
      content += rest.slice(0, rest.length - hold);
      state.pending = rest.slice(rest.length - hold);
      return { content, reasoning };
    }
    const idx = indexOfIgnoreCase(rest, '</think>');
    if (idx === 0) {
      state.inThink = false;
      i += 8;
      continue;
    }
    if (idx > 0) {
      reasoning += rest.slice(0, idx);
      i += idx;
      continue;
    }
    const hold = partialSuffixLength(rest, '</think>');
    reasoning += rest.slice(0, rest.length - hold);
    state.pending = rest.slice(rest.length - hold);
    return { content, reasoning };
  }
  return { content, reasoning };
}

export function flushThinkText(state) {
  const tail = state.pending || '';
  state.pending = '';
  return state.inThink ? { content: '', reasoning: tail } : { content: tail, reasoning: '' };
}

// Record a clean (non-think-tag) thought text chunk on acc and emit only what
// has not already been emitted via thought or history.
export function absorbThoughtContent(acc, text, handlers = {}) {
  if (!text) return;
  acc.thoughtContent = (acc.thoughtContent || '') + text;
  const emitContent = (delta) => {
    if (!delta) return;
    acc.emittedText = (acc.emittedText || '') + delta;
    handlers.onContent?.(delta);
  };
  // If authoritative history already arrived and covers everything thought so
  // far, do not re-emit the same characters a second time.
  if (acc.historyText && acc.historyText.startsWith(acc.thoughtContent)) return;
  if (acc.historyText && acc.thoughtContent.startsWith(acc.historyText)) {
    const delta = acc.thoughtContent.slice(acc.historyText.length);
    acc.content += delta;
    emitContent(delta);
    return;
  }
  acc.content += text;
  emitContent(text);
}

// Merge authoritative current-turn assistant text from history without
// duplicating text already streamed via thought, and emit any missing tail.
export function absorbHistoryText(acc, text, handlers = {}) {
  if (!text) return;
  acc.historyText = text;
  const emitHist = (delta) => {
    if (!delta) return;
    acc.emittedText = (acc.emittedText || '') + delta;
    handlers.onHistoryText?.(delta);
  };
  if (!acc.content) {
    acc.content = text;
    emitHist(text);
    return;
  }
  if (text.startsWith(acc.content)) {
    const delta = text.slice(acc.content.length);
    if (delta) {
      acc.content += delta;
      emitHist(delta);
    }
    return;
  }
  // Diverging text: keep history for final assembly; do not double-send body
  // when content already covers history.
  if (!text.startsWith(acc.content) && acc.content.startsWith(text)) return;
}

export function finalContentOf(acc) {
  if (!acc) return '';
  if (acc.historyText && !acc.thoughtContent) return acc.historyText;
  if (acc.historyText && (acc.historyText === acc.thoughtContent || acc.thoughtContent.startsWith(acc.historyText))) return acc.thoughtContent || acc.historyText;
  if (acc.historyText && acc.historyText.startsWith(acc.thoughtContent || '')) return acc.historyText;
  return acc.content || acc.historyText || '';
}

export function flushPendingThoughtTags(acc, handlers = {}) {
  if (!acc.thinkState) return;
  const tail = flushThinkText(acc.thinkState);
  if (tail.reasoning) {
    acc.reasoning += tail.reasoning;
    handlers.onReasoning?.(tail.reasoning);
  }
  if (tail.content) absorbThoughtContent(acc, tail.content, handlers);
}

const INTERNAL_MARKUP_TOOL_NAMES = new Set(['finish', 'run_mcp', 'unknown_tool', '']);

function parseJsonLoose(raw) {
  if (typeof raw !== 'string') return null;
  let s = raw.trim();
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  try {
    const v = JSON.parse(s);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

function unwrapCallObject(obj) {
  if (!obj || typeof obj !== 'object') return null;
  if (Array.isArray(obj)) return obj.map(unwrapCallObject).filter(Boolean);
  const fn = obj.function && typeof obj.function === 'object' ? obj.function : null;
  const name = String(fn?.name ?? obj.name ?? obj.tool_name ?? obj.toolName ?? '').trim();
  if (!name) return null;
  let args = fn ? (fn.arguments ?? fn.parameters ?? {}) : (obj.arguments ?? obj.parameters ?? obj.args ?? {});
  if (typeof args === 'string') {
    try { args = JSON.parse(args || '{}'); } catch { /* keep string */ }
  }
  return [{ name, args: args && typeof args === 'object' && !Array.isArray(args) ? args : { value: args } }];
}

export function extractToolCallsFromMarkup(text, clientToolNames) {
  const allowed = clientToolNames instanceof Set ? clientToolNames : new Set(clientToolNames || []);
  const src = String(text || '');
  const out = [];
  const pushCandidate = (item) => {
    if (!item || INTERNAL_MARKUP_TOOL_NAMES.has(item.name)) return;
    if (!allowed.has(item.name)) return;
    out.push({
      id: `call_${Math.random().toString(16).slice(2, 14)}${out.length}`,
      name: item.name,
      arguments: JSON.stringify(item.args ?? {}),
    });
  };

  for (const m of src.matchAll(/<tool_call>\s*([\s\S]*?)\s*(?:<\/tool_call>|$)/gi)) {
    const parsed = parseJsonLoose(m[1]);
    const calls = unwrapCallObject(parsed);
    if (Array.isArray(calls)) for (const c of calls) pushCandidate(c);
  }

  for (const m of src.matchAll(/<[｜|]DSML[｜|]invoke\s+name=["']([^"']+)["'][^>]*>([\s\S]*?)(?:<\/[｜|]DSML[｜|]invoke>|$)/gi)) {
    const name = m[1].trim();
    const body = m[2] || '';
    const args = {};
    let sawParam = false;
    for (const p of body.matchAll(/<[｜|]DSML[｜|]parameter\s+name=["']([^"']+)["'][^>]*>([\s\S]*?)(?:<\/[｜|]DSML[｜|]parameter>|$)/gi)) {
      sawParam = true;
      const rawVal = p[2].trim();
      const parsedVal = /^(?:\{|\[|true$|false$|null$|-?\d)/.test(rawVal) ? (() => { try { return JSON.parse(rawVal); } catch { return rawVal; } })() : rawVal;
      args[p[1].trim()] = parsedVal;
    }
    if (!sawParam && body.trim().startsWith('{')) {
      const parsedObj = parseJsonLoose(body);
      if (parsedObj && !Array.isArray(parsedObj)) Object.assign(args, parsedObj);
    }
    pushCandidate({ name, args });
  }
  return out;
}

export function containsToolMarkup(text) {
  return /<tool_call\b|<\/?[｜|]DSML[｜|]/i.test(String(text || ''));
}

export function stripToolMarkupText(text) {
  let s = String(text || '');
  s = s.replace(/<[｜|]DSML[｜|]tool_calls>[\s\S]*?(?:<\/[｜|]DSML[｜|]tool_calls>|$)/gi, '');
  s = s.replace(/<[｜|]DSML[｜|]invoke\b[\s\S]*?(?:<\/[｜|]DSML[｜|]invoke>|$)/gi, '');
  s = s.replace(/<tool_call>[\s\S]*?(?:<\/tool_call>|$)/gi, (block) => {
    if (!/<\/tool_call>/i.test(block) && !/[{"]/.test(block)) return '';
    return '';
  });
  s = s.replace(/<\/?[｜|]DSML[｜|][^>]*>/gi, '');
  return s.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function extractBalancedJsonObject(text) {
  const s = String(text || '');
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidates = [];
  if (fenced) candidates.push(fenced[1]);
  candidates.push(s);
  for (const cand of candidates) {
    const trimmed = cand.trim();
    const direct = parseJsonLoose(trimmed);
    if (direct && !Array.isArray(direct)) return direct;
    const start = trimmed.indexOf('{');
    if (start < 0) continue;
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = start; i < trimmed.length; i++) {
      const ch = trimmed[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) {
          const obj = parseJsonLoose(trimmed.slice(start, i + 1));
          if (obj && !Array.isArray(obj)) return obj;
          break;
        }
      }
    }
  }
  return null;
}

export function extractForcedArgsFromText(text, toolName, clientTools = []) {
  const clean = stripToolMarkupText(text);
  const candidateSources = [String(text || ''), clean];
  const toolDef = (clientTools || []).find((t) => t?.name === toolName);
  let requiredKeys = [];
  if (toolDef) {
    try {
      const schema = typeof toolDef.parameters === 'string' ? JSON.parse(toolDef.parameters || '{}') : (toolDef.parameters || toolDef.input_schema || {});
      if (Array.isArray(schema?.required)) requiredKeys = schema.required;
    } catch { /* ignore */ }
  }
  for (const src of candidateSources) {
    const obj = extractBalancedJsonObject(src);
    if (!obj) continue;
    // If model wrapped args under tool name or arguments key, unwrap it.
    let args = obj;
    if (obj[toolName] && typeof obj[toolName] === 'object') args = obj[toolName];
    else if (obj.arguments && typeof obj.arguments === 'object' && !('name' in obj && obj.name === toolName)) args = obj.arguments;
    else if (obj.name === toolName && (obj.arguments || obj.parameters || obj.args)) args = obj.arguments || obj.parameters || obj.args;
    if (!args || typeof args !== 'object' || Array.isArray(args)) continue;
    if (requiredKeys.length && !requiredKeys.every((k) => k in args)) continue;
    return JSON.stringify(args);
  }
  return null;
}
