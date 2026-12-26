// Helpers to reassemble Trae native tool_call arguments.
// Upstream emits locally-closed JSON fragments per toolcall_id and puts the
// authoritative complete tool_calls in the final history event.

export function parsePlainObject(value) {
  let v = value;
  if (typeof v === 'string') {
    const s = v.trim();
    if (!s.startsWith('{')) return null;
    try { v = JSON.parse(s); } catch { return null; }
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  return v;
}

export function stripMcpPrefix(name) {
  return String(name || '').replace(/^mcp_client_/, '');
}

export function isRunMcpName(name) {
  const n = String(name || '').trim();
  return n === 'run_mcp' || n.endsWith('run_mcp');
}

function mergeStringValue(prevVal, nextVal) {
  if (!prevVal) return nextVal;
  if (!nextVal) return prevVal;
  if (nextVal.startsWith(prevVal)) return nextVal;
  if (prevVal.startsWith(nextVal)) return prevVal;
  return prevVal + nextVal;
}

function isUsableFallback(name) {
  return !!name && name !== 'run_mcp' && !isRunMcpName(name) && name !== 'unknown_tool';
}

export function mergeObjects(prevObj, nextObj) {
  const out = { ...prevObj };
  for (const [key, nextVal] of Object.entries(nextObj)) {
    if (nextVal === undefined) continue;
    const prevVal = prevObj[key];
    if (prevVal === undefined) {
      out[key] = nextVal;
    } else if (typeof prevVal === 'string' && typeof nextVal === 'string') {
      out[key] = mergeStringValue(prevVal, nextVal);
    } else if (prevVal && nextVal && typeof prevVal === 'object' && typeof nextVal === 'object' && !Array.isArray(prevVal) && !Array.isArray(nextVal)) {
      out[key] = mergeObjects(prevVal, nextVal);
    } else {
      out[key] = nextVal;
    }
  }
  return out;
}

// Merge two locally-closed JSON argument fragments for the same tool call.
// Handles cumulative snapshots vs pure increments, preserves keys that only
// appear in earlier fragments (e.g. Write file_path), and merges run_mcp inner args.
export function mergeToolArguments(prev, next) {
  const prevStr = prev == null ? '' : typeof prev === 'string' ? prev : JSON.stringify(prev);
  const nextStr = next == null ? '' : typeof next === 'string' ? next : JSON.stringify(next);
  const nextTrim = nextStr.trim();
  if (!prevStr || prevStr.trim() === '{}') return nextStr || '{}';
  if (!nextTrim || nextTrim === '{}') return prevStr;

  const prevObj = parsePlainObject(prevStr);
  const nextObj = parsePlainObject(nextStr);
  if (nextObj) {
    if (!prevObj) return nextStr;
    const nextIsBareInner = (prevObj.args && typeof prevObj.args === 'object') || prevObj.tool_name || prevObj.toolName;
    const nextHasEnvelope = ['tool_name', 'toolName', 'name', 'server_name', 'args', 'arguments'].some((k) => k in nextObj);
    if (nextIsBareInner && !nextHasEnvelope) {
      const out = { ...prevObj };
      if (prevObj.args && typeof prevObj.args === 'object' && !Array.isArray(prevObj.args)) {
        out.args = mergeObjects(prevObj.args, nextObj);
      } else if (prevObj.arguments && typeof prevObj.arguments === 'object' && !Array.isArray(prevObj.arguments)) {
        out.arguments = mergeObjects(prevObj.arguments, nextObj);
      } else {
        out.args = mergeObjects({}, nextObj);
      }
      return JSON.stringify(out);
    }
    return JSON.stringify(mergeObjects(prevObj, nextObj));
  }
  return prevStr;
}

// Map upstream native name + (possibly merged raw) arguments to client-facing
// name and arguments. Keeps run_mcp fragments from resetting the inner tool name.
export function resolveToolCallView({ nativeName, fallbackName, rawArguments }) {
  const rawArgs = typeof rawArguments === 'string' ? rawArguments : JSON.stringify(rawArguments ?? {});
  const obj = parsePlainObject(rawArgs);
  const prevFallback = isUsableFallback(fallbackName) ? stripMcpPrefix(fallbackName) : '';
  if (isRunMcpName(nativeName) || (!nativeName && obj && (obj.tool_name || obj.toolName))) {
    let clientName = prevFallback;
    let args = rawArgs || '{}';
    if (obj) {
      const inner = String(obj.tool_name || obj.toolName || obj.name || '').trim();
      if (inner && !isRunMcpName(inner)) clientName = stripMcpPrefix(inner);
      const innerArgs = obj.args ?? obj.arguments;
      if (innerArgs !== undefined) args = typeof innerArgs === 'string' ? innerArgs : JSON.stringify(innerArgs);
    } else {
      // Even if a fragment was cut mid-string, recover the inner tool_name.
      const m = /"(?:tool_name|toolName)"\s*:\s*"([^"]+)"/.exec(rawArgs);
      const inner = m ? m[1].trim() : '';
      if (inner && !isRunMcpName(inner)) clientName = stripMcpPrefix(inner);
    }
    return { name: clientName || 'unknown_tool', arguments: args || '{}' };
  }
  const clientName = stripMcpPrefix(nativeName) || prevFallback;
  return { name: clientName || 'unknown_tool', arguments: rawArgs || '{}' };
}

// Normalize a tool_calls entry from history raw_messages.
export function historyToolCallOf(item) {
  if (!item || typeof item !== 'object') return null;
  const fn = item.function_call || item.function || {};
  const rawName = String(fn.name ?? item.name ?? item.tool_name ?? '').trim();
  const partial = fn.partial_arguments ?? item.partial_arguments ?? null;
  let rawA = fn.arguments ?? item.arguments ?? fn.args ?? item.args;
  if ((!rawA || rawA === '{}') && partial) rawA = partial;
  if (rawA === undefined || rawA === null || rawA === '') rawA = '{}';
  const rawArgs = typeof rawA === 'string' ? rawA : JSON.stringify(rawA ?? {});
  const id = String(item.id || item.toolcall_id || '').trim();
  const index = Number.isInteger(item.index) ? item.index : undefined;
  if (!id && !rawName) return null;
  return { id, rawName, rawArgs, partial, index };
}

// Extract only the current turn's final assistant tool_calls from raw_messages,
// never earlier rounds echoed before a later user/tool message.
export function currentTurnHistoryToolCalls(rawMessages) {
  if (!Array.isArray(rawMessages) || !rawMessages.length) return [];
  let lastNonAssistantIdx = -1;
  for (let i = rawMessages.length - 1; i >= 0; i--) {
    const role = rawMessages[i]?.role;
    if (role && role !== 'assistant') { lastNonAssistantIdx = i; break; }
  }
  for (let i = rawMessages.length - 1; i > lastNonAssistantIdx; i--) {
    const m = rawMessages[i];
    if (m?.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      const list = m.tool_calls.map(historyToolCallOf).filter(Boolean);
      return list.sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    }
  }
  return [];
}
