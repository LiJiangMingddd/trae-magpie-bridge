import { createHash } from 'node:crypto';
import { partText, partImages } from './message-utils.mjs';

export function getHeaderValue(req, init, name) {
  const lower = String(name || '').toLowerCase();
  const h = init?.headers;
  if (h) {
    if (typeof h.get === 'function') {
      const v = h.get(name) || h.get(lower);
      if (v) return String(v);
    } else {
      for (const k of Object.keys(h)) {
        if (k.toLowerCase() === lower && h[k] !== undefined && h[k] !== null) return String(h[k]);
      }
    }
  }
  const rh = req?.headers;
  if (rh) {
    if (typeof rh.get === 'function') return rh.get(name) || rh.get(lower) || '';
    for (const k of Object.keys(rh)) if (k.toLowerCase() === lower) return String(rh[k] ?? '');
  }
  return '';
}

function cleanDirCandidate(raw) {
  if (!raw) return '';
  let s = String(raw).trim();
  // Strip surrounding quotes / backticks / markdown wrappers and trailing punctuation.
  s = s.replace(/^[`"'([<{]+/, '').replace(/[`"',;]+$/g, '').trim();
  s = s.replace(/[.。]+$/, '').trim();
  if (!s) return '';
  // Must look like a Windows drive / UNC path or POSIX absolute path.
  if (!/^(?:[A-Za-z]:[\\/]|\\\\|\/)/.test(s)) return '';
  // Cut at common trailing prose delimiters (keep spaces that belong to real dir names
  // unless followed by obvious prose after newline/comma).
  s = s.split(/\r?\n/)[0].trim();
  return s;
}

export function extractWorkDirFromMessages(messages = []) {
  const ordered = [
    ...messages.filter((m) => m?.role === 'system' || m?.role === 'developer'),
    ...messages.filter((m) => m?.role === 'user'),
  ];
  const patterns = [
    /Primary working directory\s*:\s*([^\r\n<>]+)/i,
    /<cwd>\s*([\s\S]*?)\s*<\/cwd>/i,
    /(?:Current\s+)?Working directory\s*:\s*([^\r\n<>]+)/i,
    /(?:^|\n)\s*[-*]?\s*cwd\s*[:=]\s*([^\r\n<>]+)/i,
  ];
  for (const m of ordered) {
    const text = partText(m?.content);
    if (!text) continue;
    for (const re of patterns) {
      const hit = re.exec(text);
      if (!hit) continue;
      const cleaned = cleanDirCandidate(hit[1]);
      if (cleaned) return cleaned;
    }
  }
  return '';
}

export function resolveWorkDir(chat, req, init, opts = {}) {
  const env = opts.env ?? process.env;
  const cwd = opts.cwd ?? (() => process.cwd());
  const headerFn = opts.getHeader || getHeaderValue;
  const rawHeader = String(headerFn(req, init, 'x-magpie-work-dir') || '').trim();
  if (rawHeader) {
    let decoded = rawHeader;
    if (rawHeader.includes('%')) {
      try { decoded = decodeURIComponent(rawHeader); } catch { decoded = rawHeader; }
    }
    const cleaned = cleanDirCandidate(decoded) || decoded;
    if (cleaned) return cleaned;
  }
  const msgs = Array.isArray(chat?.messages) ? chat.messages : [];
  const fromPrompt = extractWorkDirFromMessages(msgs);
  if (fromPrompt) return fromPrompt;
  return String(env.TRAE_IDEA_WORKSPACE || cwd() || '');
}

function sha256(s) {
  return createHash('sha256').update(String(s)).digest('hex');
}

export function hashClientMessage(m) {
  if (!m || typeof m !== 'object') return sha256('null');
  const role = String(m.role || '');
  let text = partText(m.content);
  const tcIds = [];
  if (Array.isArray(m.content)) {
    for (const p of m.content) {
      if (p?.type === 'tool_result') {
        text += `\n[tr:${p.tool_use_id || ''}:${p.is_error ? 'E' : 'S'}]` + partText(p.content);
      }
    }
  }
  const calls = Array.isArray(m.tool_calls)
    ? m.tool_calls.map((tc) => {
        const fn = tc?.function || tc || {};
        const args = typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {});
        return `${tc?.id || ''}:${fn.name || ''}:${args}`;
      })
    : [];
  const imgs = partImages(m.content).map((u) => u.slice(0, 64));
  const toolCallId = m.tool_call_id || '';
  const isErr = m.is_error === true ? '1' : '0';
  return sha256(JSON.stringify([role, text, toolCallId, isErr, calls, imgs.length]));
}

export function hashMessageList(messages = []) {
  return (messages || []).map(hashClientMessage);
}

export function fullMessageFingerprint(messages = []) {
  return sha256(JSON.stringify(messages || []));
}

export function sessionIdentityOf(chat, req, init, model) {
  const headerFn = getHeaderValue;
  const sessionHeader = String(
    headerFn(req, init, 'x-magpie-session')
    || headerFn(req, init, 'x-magpie-trae-session')
    || headerFn(req, init, 'x-claude-code-session-id')
    || '',
  ).trim();
  const subagent = String(headerFn(req, init, 'x-magpie-subagent') || '').trim();
  const parentSubagent = String(headerFn(req, init, 'x-magpie-parent-subagent') || '').trim();
  const msgs = Array.isArray(chat?.messages) ? chat.messages : [];
  const sysText = msgs.filter((m) => m?.role === 'system' || m?.role === 'developer').map((m) => partText(m.content)).join('\n');
  const firstUser = msgs.find((m) => m?.role === 'user');
  const firstUserText = partText(firstUser?.content);
  const prefixHash = sha256(`${model || ''}|sys:${sysText}|user:${firstUserText}`);
  const subSuffix = subagent ? `|sub:${subagent}|parent:${parentSubagent}` : (parentSubagent ? `|parent:${parentSubagent}` : '');
  const bucketKey = sessionHeader
    ? sha256(`session|${model || ''}|${sessionHeader}${subSuffix}`)
    : sha256(`prefix|${prefixHash}${subSuffix}`);
  return { sessionHeader, subagent, parentSubagent, prefixHash, bucketKey, explicit: !!sessionHeader };
}

export function findLastToolAssistantIndex(messages, pendingIds = [], lastToolCallIds = []) {
  const wanted = new Set([...(lastToolCallIds || []), ...pendingIds].filter(Boolean).map(String));
  if (!wanted.size) return -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== 'assistant' || !Array.isArray(m.tool_calls)) continue;
    for (const tc of m.tool_calls) {
      if (tc?.id && wanted.has(String(tc.id))) return i;
    }
  }
  return -1;
}

export function isAnthropicToolResultUser(m) {
  return m?.role === 'user' && Array.isArray(m.content) && m.content.length > 0 && m.content.every((p) => p?.type === 'tool_result');
}

export function analyzeClientTurn(messages, state) {
  const msgs = Array.isArray(messages) ? messages : [];
  const pending = state?.pending instanceof Map ? [...state.pending.values()] : [];
  const pendingIds = pending.map((p) => p.id);
  const lastToolIdx = state ? findLastToolAssistantIndex(msgs, pendingIds, state.lastToolCallIds || []) : -1;
  const tail = lastToolIdx >= 0 ? msgs.slice(lastToolIdx + 1) : [];
  const toolResultsById = new Map();
  for (const m of msgs) {
    if (m?.role === 'tool' && m.tool_call_id) {
      if (!toolResultsById.has(String(m.tool_call_id))) toolResultsById.set(String(m.tool_call_id), m);
    } else if (isAnthropicToolResultUser(m)) {
      for (const p of m.content) {
        if (p.tool_use_id && !toolResultsById.has(String(p.tool_use_id))) {
          toolResultsById.set(String(p.tool_use_id), { role: 'tool', tool_call_id: p.tool_use_id, content: p.content, is_error: p.is_error === true });
        }
      }
    }
  }
  // Tool results belonging to the current pending round (after lastToolMsgIdx, or
  // anywhere if lastToolMsgIdx was not located but IDs match pending).
  const pendingToolResults = [];
  for (const p of pending) {
    const tm = toolResultsById.get(String(p.id));
    if (tm) pendingToolResults.push({ pending: p, tm });
  }
  const tailNonToolUserTexts = [];
  for (const m of tail) {
    if (m?.role === 'user' && !isAnthropicToolResultUser(m)) {
      const t = partText(m.content).trim();
      if (t) tailNonToolUserTexts.push(t);
    } else if (m?.role === 'user' && isAnthropicToolResultUser(m)) {
      // check any non-tool_result text blocks mixed inside
      for (const p of m.content) if (p?.type === 'text' && String(p.text || '').trim()) tailNonToolUserTexts.push(String(p.text).trim());
    }
  }
  return { pending, pendingIds, lastToolIdx, tail, pendingToolResults, tailNonToolUserTexts, toolResultsById };
}

function prefixMatches(msgs, state) {
  const lastCount = Number(state?.lastMsgCount) || 0;
  if (!Array.isArray(state?.msgHashes) || msgs.length < lastCount) return false;
  for (let i = 0; i < lastCount; i++) {
    if (hashClientMessage(msgs[i]) !== state.msgHashes[i]) return false;
  }
  // If there is a message right after the recorded request messages, it should be
  // the assistant reply this state produced (or tool result referencing it).
  if (msgs.length > lastCount) {
    const next = msgs[lastCount];
    if (next?.role === 'assistant') {
      const ids = (next.tool_calls || []).map((t) => String(t?.id || '')).filter(Boolean);
      if ((state.lastToolCallIds || []).length && ids.some((id) => state.lastToolCallIds.includes(id))) return true;
      if ((state.lastToolCallIds || []).length && !ids.length) return false;
      const txt = partText(next.content);
      if (state.lastAssistantText && (txt === state.lastAssistantText || txt.includes(state.lastAssistantText) || state.lastAssistantText.includes(txt))) return true;
      if (state.lastAssistantText && !txt) return true;
      if (!state.lastAssistantText) return true;
      return false;
    }
    if (next?.role === 'tool') {
      if (!(state.lastToolCallIds || []).includes(String(next.tool_call_id))) return false;
    }
  }
  return true;
}

export function findCompatibleState(allStates, { chat, req, init, model }) {
  const msgs = Array.isArray(chat?.messages) ? chat.messages : [];
  const fp = fullMessageFingerprint(msgs);
  const ident = sessionIdentityOf(chat, req, init, model);
  const candidates = (allStates || []).filter((s) => s && s.model === model && s.bucketKey === ident.bucketKey);
  if (!candidates.length) {
    return { state: null, mode: 'fresh', reason: 'no-candidates', bucketKey: ident.bucketKey, ident, fingerprint: fp, turn: analyzeClientTurn(msgs, null) };
  }

  // Exact identical retry: never mutate/overwrite an existing state's historyIds/pending.
  const exact = candidates.filter((s) => s.lastFingerprint === fp);
  if (exact.length && !(exact[0].pending instanceof Map && exact[0].pending.size > 0 && msgs.some((m) => m?.role === 'tool'))) {
    return { state: exact[0], mode: 'retry', reason: 'identical-retry', bucketKey: ident.bucketKey, ident, fingerprint: fp, turn: analyzeClientTurn(msgs, exact[0]), isNewBranch: true };
  }

  const scored = [];
  for (const s of candidates) {
    const turn = analyzeClientTurn(msgs, s);
    const prefixOk = prefixMatches(msgs, s);
    const matchedPending = turn.pendingToolResults.length;
    // Explicit session + state has pending tool calls referenced by client tool
    // messages: even if earlier messages changed, allow commit if pure tool tail.
    if (!prefixOk && !(ident.explicit && matchedPending > 0 && turn.tailNonToolUserTexts.length === 0)) continue;
    if (msgs.length === s.lastMsgCount && turn.tail.length === 0 && matchedPending === 0) {
      // Same prefix, different tail content (edited last user msg): new branch.
      continue;
    }
    let score = (s.updatedAt || 0) / 1e12 + (s.lastMsgCount || 0);
    if (matchedPending > 0) score += 100000;
    if (prefixOk) score += 50000;
    scored.push({ s, turn, score, prefixOk, matchedPending });
  }
  scored.sort((a, b) => b.score - a.score);
  if (!scored.length) {
    // Could be compaction or rewritten history under the same explicit session:
    // pick most recent state only as fallback context for pending check, but do not
    // continue its upstream history; build transcript on a fresh conversation.
    const newest = [...candidates].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
    const turn = analyzeClientTurn(msgs, newest);
    return {
      state: newest,
      mode: 'transcript',
      reason: 'history-rewritten-or-branch',
      bucketKey: ident.bucketKey,
      ident,
      fingerprint: fp,
      turn,
      isNewBranch: !ident.explicit || newest.model !== model,
    };
  }

  const best = scored[0];
  const { s, turn } = best;
  if (turn.pending.length) {
    if (turn.pendingToolResults.length > 0 && turn.tailNonToolUserTexts.length === 0) {
      return { state: s, mode: 'commit', reason: 'pure-tool-results', bucketKey: ident.bucketKey, ident, fingerprint: fp, turn };
    }
    // Interrupt / new user text mixed with partial results / new user without results:
    // abandon upstream pending conversation for this branch and use full transcript
    // so the new user instruction is never dropped and cancelled tools never rerun.
    return { state: s, mode: 'transcript', reason: turn.tailNonToolUserTexts.length ? 'new-user-during-pending' : 'pending-unanswered', bucketKey: ident.bucketKey, ident, fingerprint: fp, turn };
  }

  // No pending tool calls on matched state.
  if (best.matchedPending === 0 && turn.toolResultsById.size > 0 && s.lastMsgCount > 0) {
    // Orphan tool results from an older round -> fold into transcript.
    const lastMsgs = msgs.slice(s.lastMsgCount);
    const hasFreshUser = lastMsgs.some((m) => m?.role === 'user' && partText(m.content).trim());
    if (!hasFreshUser) {
      return { state: s, mode: 'transcript', reason: 'orphan-tool-results', bucketKey: ident.bucketKey, ident, fingerprint: fp, turn };
    }
  }
  const newSlice = msgs.slice(s.lastMsgCount);
  const hasUserAfter = msgs.some((m, idx) => idx >= Math.max(0, s.lastMsgCount - 1) && m?.role === 'user' && partText(m.content).trim());
  if (s.historyIds?.length > 0 && hasUserAfter && newSlice.length >= 0 && msgs.length > s.lastMsgCount) {
    return { state: s, mode: 'history', reason: 'prefix-continuation', bucketKey: ident.bucketKey, ident, fingerprint: fp, turn };
  }
  if (s.historyIds?.length > 0 && msgs.length === s.lastMsgCount) {
    return { state: s, mode: 'history', reason: 'same-count', bucketKey: ident.bucketKey, ident, fingerprint: fp, turn };
  }
  return { state: s, mode: 'transcript', reason: 'fallback-transcript', bucketKey: ident.bucketKey, ident, fingerprint: fp, turn };
}
