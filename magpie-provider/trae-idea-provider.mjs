// Trae (JetBrains IDEA plugin) provider for magpie.
// The model calls go to Trae's own llm_utils_chat endpoint, encrypted the same
// way the IDEA plugin encrypts them (AES-256-GCM, see ../lib/crypto.mjs).
//
// No credential is stored in this repository. The Cloud-IDE-JWT is read at
// request time, in this order, from the first source that holds a usable one:
//   1. TRAE_IDEA_TOKEN (environment variable)
//   2. magpie's own Trae sign-in (~/.config/magpie/plugin-auth.json, keys
//      "trae-cn" / "trae-cn#*"), which magpie keeps refreshed
//   3. the IDEA plugin session captured at runtime by agent-bridge.mjs into
//      ~/.trae-magpie-bridge/idea-session.json (or <repo>/data/idea-session.json)

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { encryptBody } from '../lib/crypto.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROVIDER = 'trae-idea';
const BASE = 'https://a0ai.marscode.cn';
const HOME = process.env.USERPROFILE || process.env.HOME || os.homedir();
const HOME_SESSION_FILE = path.join(HOME, '.trae-magpie-bridge', 'idea-session.json');
const REPO_SESSION_FILE = path.resolve(__dirname, '..', 'data', 'idea-session.json');
const MAGPIE_AUTH_FILE = path.join(HOME, '.config', 'magpie', 'plugin-auth.json');
const STATIC_MODELS = JSON.parse(fs.readFileSync(path.join(__dirname, 'lib', 'static-models.json'), 'utf8'));
const CHAT_FUNCTION = 'chat_v3';
const USER_AGENT = 'TraeClient/TTNet';

// Public client profile the IDEA plugin sends (not credentials).
const CLIENT = {
  appId: 'a4c6c500-6846-45b6-94f6-1b231eb53742',
  appVersion: 'default',
  ideVersion: '1.7.0.6',
  ideVersionCode: '1007000006',
  appVersionCode: '1007000006',
  pluginChannel: 'jetbrain',
  ideVersionType: 'stable',
  trafficType: 'prod',
};

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function expiresOf(token) {
  try {
    const payload = JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8'));
    return Number(payload.exp) * 1000 || 0;
  } catch {
    return 0;
  }
}

function readCapturedSession() {
  for (const file of [HOME_SESSION_FILE, REPO_SESSION_FILE]) {
    const s = readJson(file);
    if (s && s.token) return s;
  }
  return null;
}

function magpieTraeTokens() {
  const auth = readJson(MAGPIE_AUTH_FILE);
  if (!auth || typeof auth !== 'object') return [];
  const out = [];
  for (const [key, v] of Object.entries(auth)) {
    if (!/^trae-cn(#|$)/.test(key) || !v || !v.access) continue;
    out.push({ token: String(v.access), uid: v.uid, accountId: v.accountId, expires: Number(v.expires) || expiresOf(v.access), source: `magpie:${key}` });
  }
  return out;
}

// pickSession returns the freshest usable Cloud-IDE-JWT and the client headers
// to send with it. Returns null when nothing usable is available.
function pickSession() {
  const captured = readCapturedSession();
  const candidates = [];
  const envTok = String(process.env.TRAE_IDEA_TOKEN || '').trim();
  if (envTok) candidates.push({ token: envTok, expires: expiresOf(envTok), source: 'env:TRAE_IDEA_TOKEN' });
  for (const t of magpieTraeTokens()) candidates.push(t);
  if (captured) candidates.push({ token: captured.token, expires: expiresOf(captured.token), source: 'idea-session' });
  const now = Date.now();
  const usable = candidates.filter((c) => c.token && c.expires > now + 60000).sort((a, b) => b.expires - a.expires);
  const chosen = usable[0] || candidates.sort((a, b) => (b.expires || 0) - (a.expires || 0))[0];
  if (!chosen) return null;
  return {
    token: chosen.token,
    expires: chosen.expires || 0,
    source: chosen.source,
    deviceId: (captured && captured.deviceId) || '0',
    appId: (captured && captured.appId) || CLIENT.appId,
    appVersion: (captured && captured.appVersion) || CLIENT.appVersion,
    ideVersion: (captured && captured.ideVersion) || CLIENT.ideVersion,
    ideVersionCode: (captured && captured.ideVersionCode) || CLIENT.ideVersionCode,
    appVersionCode: (captured && captured.appVersionCode) || CLIENT.appVersionCode,
    pluginChannel: (captured && captured.pluginChannel) || CLIENT.pluginChannel,
    ideVersionType: (captured && captured.ideVersionType) || CLIENT.ideVersionType,
    trafficType: (captured && captured.trafficType) || CLIENT.trafficType,
  };
}

function headersFor(session, stream) {
  const trace = randomBytes(16).toString('hex');
  return {
    'Content-Type': 'application/json',
    Accept: stream ? 'text/event-stream' : 'application/json',
    'User-Agent': USER_AGENT,
    'x-app-id': session.appId,
    'x-app-version': session.appVersion,
    'x-ide-version-code': session.ideVersionCode,
    'x-app-version-code': session.appVersionCode,
    'x-plugin-channel': session.pluginChannel,
    'x-custom-trace-id': trace,
    'x-flow-traceparent': `04-${trace}-${randomBytes(8).toString('hex')}-01`,
    'x-device-id': session.deviceId,
    'x-ide-version': session.ideVersion,
    'x-ide-version-type': session.ideVersionType,
    'request-traffic-type': session.trafficType,
    'x-ide-token': session.token,
    'x-trae-request-id': randomUUID(),
    'x-request-id': randomUUID(),
  };
}

function traeErrorStatus(code) {
  const c = Number(code) || 0;
  if (c === 4011 || c === 4008 || c === 1005 || c === 429) return 429;
  if (c === 4001 || c === 400) return 400;
  if (c === 401 || c === 403) return 401;
  return 502;
}

function jsonError(status, message, signIn, code) {
  const headers = { 'content-type': 'application/json' };
  if (signIn) headers['X-Magpie-Sign-In'] = signIn;
  return new Response(JSON.stringify({ error: { message, type: status === 429 ? 'rate_limit_error' : 'api_error', code: code ?? null } }), { status, headers });
}

function uuidOf(s) {
  const b = Buffer.from(createHash('sha256').update(s).digest().subarray(0, 16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function imageUrlOf(part) {
  const v = part?.image_url ?? part?.imageUrl ?? part?.url;
  if (typeof v === 'string') return v;
  if (v && typeof v === 'object' && typeof v.url === 'string') return v.url;
  if (part?.source && part.source.type === 'base64' && part.source.data) {
    return `data:${part.source.media_type || 'image/png'};base64,${part.source.data}`;
  }
  return '';
}

function normalizeContent(content) {
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
  if (!Array.isArray(content)) {
    const s = content == null ? '' : String(content);
    return s ? [{ type: 'text', text: s }] : [];
  }
  const out = [];
  for (const p of content) {
    if (typeof p === 'string') {
      if (p) out.push({ type: 'text', text: p });
      continue;
    }
    if (!p || typeof p !== 'object') continue;
    const type = String(p.type || '').toLowerCase();
    if (type === 'text' || type === 'input_text') {
      const t = typeof p.text === 'string' ? p.text : '';
      if (t) out.push({ type: 'text', text: t });
      continue;
    }
    if (type === 'image_url' || type === 'input_image' || type === 'image') {
      const url = imageUrlOf(p);
      if (url) out.push({ type: 'image_url', image_url: { url } });
      continue;
    }
    if (!type && typeof p.text === 'string' && p.text) out.push({ type: 'text', text: p.text });
  }
  return out;
}

const partText = (content) => {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return content == null ? '' : String(content);
  return content.map((p) => (typeof p === 'string' ? p : typeof p?.text === 'string' ? p.text : '')).join('');
};

function sessionIdOf(req, body) {
  const h = req?.headers;
  const raw = h?.get?.('x-magpie-session') || h?.get?.('x-magpie-trae-session') || '';
  const s = String(raw).trim().slice(0, 128);
  if (s) return uuidOf(`magpie-trae-session|${PROVIDER}|${s}`);
  const first = (Array.isArray(body.messages) ? body.messages : []).find((m) => m?.role === 'user');
  const text = partText(first?.content).trim();
  return text ? uuidOf(`magpie-trae-first|${PROVIDER}|${text}`) : randomUUID();
}

function reasoningOf(m) {
  if (!m || typeof m !== 'object') return '';
  if (typeof m.reasoning_content === 'string') return m.reasoning_content;
  if (typeof m.reasoning === 'string') return m.reasoning;
  let r = '';
  if (Array.isArray(m.content)) {
    for (const p of m.content) {
      if (!p || typeof p !== 'object') continue;
      const t = String(p.type || '').toLowerCase();
      if ((t === 'reasoning' || t === 'thinking') && typeof p.text === 'string') r += p.text;
    }
  }
  return r;
}

function contentOnly(content) {
  if (!Array.isArray(content)) return content;
  return content.filter((p) => !p || typeof p !== 'object' || !['reasoning', 'thinking'].includes(String(p.type || '').toLowerCase()));
}

function normalizeMessages(messages, supportsImages = true, replayReasoning = false) {
  const out = [];
  for (const m of messages || []) {
    if (!m || typeof m !== 'object') continue;
    const role = m.role === 'developer' ? 'system' : m.role;
    const reasoning = role === 'assistant' ? reasoningOf(m) : '';
    const content = normalizeContent(contentOnly(m.content));
    const text = content.filter((c) => c.type === 'text').map((c) => c.text).join('');
    if (role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      const calls = [];
      for (const c of m.tool_calls) {
        const name = String(c.function?.name ?? c.name ?? '').trim();
        if (!name) continue;
        let args = c.function?.arguments ?? c.arguments ?? '{}';
        if (typeof args !== 'string') args = JSON.stringify(args);
        calls.push({ id: String(c.id ?? 'call_' + calls.length), type: 'function', function_call: { name, arguments: args } });
      }
      const msg = { role: 'assistant', content: text ? [{ type: 'text', text }] : null, ...(calls.length ? { tool_calls: calls } : {}) };
      if (reasoning && replayReasoning) msg.reasoning_content = reasoning;
      out.push(msg);
      continue;
    }
    if (role === 'tool') {
      out.push({ role: 'tool', tool_call_id: String(m.tool_call_id ?? ''), content: [{ type: 'text', text: text || '(no output)' }] });
      continue;
    }
    let blocks = role === 'system' ? content.filter((c) => c.type === 'text') : content;
    if (!supportsImages && role !== 'system') {
      const hadImage = blocks.some((c) => c.type === 'image_url');
      blocks = blocks.filter((c) => c.type === 'text');
      if (!blocks.length && hadImage) blocks = [{ type: 'text', text: '[User attached an image; this model does not accept image input.]' }];
    }
    if (!blocks.length) {
      if (role === 'assistant' && reasoning && replayReasoning) {
        // Reasoning-only assistant turn: Trae rejects `content: null`, an empty
        // text block keeps the role in the transcript.
        out.push({ role: 'assistant', content: [{ type: 'text', text: '' }], reasoning_content: reasoning });
      }
      continue;
    }
    const msg = { role: role === 'system' ? 'system' : role === 'assistant' ? 'assistant' : 'user', content: blocks };
    if (role === 'assistant' && reasoning && replayReasoning) msg.reasoning_content = reasoning;
    out.push(msg);
  }
  // Trae takes no two messages of one role in a row (tool results aside).
  const merged = [];
  for (const m of out) {
    const last = merged[merged.length - 1];
    if (last && last.role === m.role && m.role !== 'tool' && m.role !== 'assistant') {
      const allText = [...last.content, ...m.content].every((c) => c.type === 'text');
      if (allText) {
        last.content = [{ type: 'text', text: `${last.content.map((c) => c.text).join('')}\n\n${m.content.map((c) => c.text).join('')}` }];
      } else {
        last.content = [...last.content, ...m.content];
      }
    } else merged.push(m);
  }
  return merged;
}

function normalizeTools(tools) {
  if (!Array.isArray(tools) || !tools.length) return undefined;
  const out = [];
  for (const t of tools) {
    const f = t.function ?? t;
    if (!f || !f.name) continue;
    let p = f.parameters;
    out.push({ type: 'function', function: { name: f.name, description: f.description ?? '', parameters: typeof p === 'string' ? p : JSON.stringify(p ?? {}) } });
  }
  return out.length ? out : undefined;
}

const EFFORT_ALIASES = {
  none: 'none',
  off: 'none',
  minimal: 'minimal',
  light: 'low',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  extra_high: 'xhigh',
  max: 'max',
  ultra: 'max',
};

const EFFORT_DIRECTIVES = {
  none: 'Answer directly and concisely. Do not add extra deliberation or commentary unless the task requires it.',
  minimal: 'Think briefly, then answer directly and concisely. Skip exhaustive analysis and unnecessary detail.',
  low: 'Think briefly, then answer directly and concisely. Skip exhaustive analysis and unnecessary detail.',
  medium: 'Analyze the request briefly, then give a clear, accurate answer. Check the important constraints and edge cases.',
  high: 'Before answering, carefully understand the task and all constraints, reason through the key steps, consider edge cases and alternatives, and verify the result against the request before giving your final answer.',
  xhigh: 'Work through the task thoroughly: restate the goal and constraints to yourself, plan the solution, examine alternatives and edge cases, reason step by step, and verify every requirement before giving your final answer.',
  max: 'Work through the task thoroughly and methodically. Restate the goal and constraints to yourself, plan the solution, consider alternatives and edge cases, reason step by step, and verify the result against every requirement before giving your final answer. Take extra care with correctness; do not rush.',
};

function normalizeEffort(value) {
  if (typeof value !== 'string') return undefined;
  return EFFORT_ALIASES[value.trim().toLowerCase()];
}

function effortDirective(level) {
  const text = EFFORT_DIRECTIVES[level];
  if (!text) return undefined;
  return `<reasoning_effort level="${level}">\n${text}\n</reasoning_effort>`;
}

const WATCHDOG_CHARS = Number(process.env.TRAE_IDEA_REASONING_WATCHDOG_CHARS || 0);
const WATCHDOG_NUDGE = '<reasoning_watchdog>\nYou have already spent a long time thinking without producing any output. Stop reasoning now. Do not continue analyzing, designing or re-checking. Immediately produce the final response: call the required tool with complete arguments, or output the final answer directly.\n</reasoning_watchdog>';
const WATCHDOG_NUDGE_STRONG = '<reasoning_watchdog>\nStop. Do not think any further. Your next tokens must be the final answer or a tool call, with no additional analysis.\n</reasoning_watchdog>';
const WATCHDOG_FALLBACK_TEXT = '（模型在推理阶段耗尽输出预算，没有产出正文或工具调用。已自动中止以避免空转。请压缩会话上下文后重试，或切换到其他模型，例如 trae-idea/DeepSeek-V4-Pro、trae-idea/DeepSeek-V4-Flash。）';
const CONTINUE_NUDGE = 'Previous turn ended unexpectedly. Continue from where you left off. Do not repeat work you already finished; give the final answer or call the next tool.';
const CONTINUE_NUDGE_STRONG = 'Your previous reply was cut off before it produced any visible text or tool call. Do not think any further. Immediately give the final answer or call the tool.';
const MAX_CONTINUATIONS = Number(process.env.TRAE_IDEA_MAX_CONTINUATIONS || 2);
const REPLAY_REASONING = !/^(0|false|off|no)$/i.test(String(process.env.TRAE_IDEA_REPLAY_REASONING || '1'));
const DEBUG = /^(1|true|on|yes)$/i.test(String(process.env.TRAE_IDEA_DEBUG || ''));
const DEBUG_FILE = path.join(os.tmpdir(), 'trae-idea-debug.jsonl');

function dbg(tag, extra) {
  if (!DEBUG) return;
  try { fs.appendFileSync(DEBUG_FILE, JSON.stringify({ t: new Date().toISOString(), tag, ...extra }) + '\n'); } catch {}
}

function appendSystem(messages, text) {
  if (!text) return messages;
  const out = messages.map((m) => ({ ...m, content: Array.isArray(m.content) ? m.content.map((c) => ({ ...c })) : m.content }));
  const sys = out.find((m) => m.role === 'system');
  if (sys && Array.isArray(sys.content) && sys.content[0] && sys.content[0].type === 'text') {
    sys.content[0].text = `${sys.content[0].text}\n\n${text}`;
  } else {
    out.unshift({ role: 'system', content: [{ type: 'text', text }] });
  }
  return out;
}

function appendContinue(messages, text) {
  if (!text) return messages;
  const out = messages.map((m) => ({ ...m, content: Array.isArray(m.content) ? m.content.map((c) => ({ ...c })) : m.content }));
  const last = out[out.length - 1];
  if (last && last.role === 'user' && Array.isArray(last.content) && last.content.every((c) => c.type === 'text')) {
    last.content.push({ type: 'text', text: `\n\n${text}` });
  } else {
    out.push({ role: 'user', content: [{ type: 'text', text }] });
  }
  return out;
}

function buildChatBody(chat, req, session, opts = {}) {
  const model = String(chat.model || 'qwen-3.6-plus').trim();
  const modelInfo = STATIC_MODELS.find((m) => m.id === model);
  const supportsImages = modelInfo ? modelInfo.images === true : true;
  const replayReasoning = opts.replayReasoning ?? REPLAY_REASONING;
  let messages = normalizeMessages(Array.isArray(opts.messages) ? opts.messages : chat.messages, supportsImages, replayReasoning);
  const effortRaw = chat.reasoning_effort ?? chat.reasoningEffort ?? (chat.reasoning && typeof chat.reasoning === 'object' ? chat.reasoning.effort : undefined);
  const directive = effortDirective(normalizeEffort(effortRaw));
  if (directive) messages = appendSystem(messages, directive);
  if (opts.nudge) messages = appendSystem(messages, opts.nudge);
  const body = {
    messages,
    function: CHAT_FUNCTION,
    config_name: model,
    model,
    stream: true,
    request_id: randomUUID(),
    session_id: sessionIdOf(req, chat),
  };
  let maxTokens = Number.isFinite(chat.max_tokens) && chat.max_tokens > 0 ? Math.min(Math.floor(chat.max_tokens), 32000) : 16000;
  if (opts.maxTokens && opts.maxTokens > maxTokens) maxTokens = Math.min(Math.floor(opts.maxTokens), 64000);
  if (maxTokens > 0) body.max_tokens = maxTokens;
  if (typeof chat.temperature === 'number') body.temperature = chat.temperature;
  const tools = normalizeTools(chat.tools);
  if (tools && chat.tool_choice !== 'none') {
    body.tools = tools;
    const c = chat.tool_choice;
    if (c && typeof c === 'object') body.tool_choice = c.function?.name || c.name || 'auto';
    else if (typeof c === 'string') body.tool_choice = c;
  }
  return body;
}

class SoloDecoder {
  constructor() { this.buf = ''; this.event = ''; this.data = ''; }
  line(line) {
    if (line === '') return this.flush();
    if (line.startsWith('event:')) { const prev = this.flush(); this.event = line.slice(6).trim(); return prev; }
    if (line.startsWith('data:')) { this.data += line.slice(5); return null; }
    return null;
  }
  flush() {
    if (!this.event && !this.data) { this.reset(); return null; }
    const ev = { event: this.event.trim().toLowerCase(), raw: this.data };
    this.reset();
    try { ev.data = JSON.parse(ev.raw); } catch { ev.data = null; }
    return ev;
  }
  reset() { this.event = ''; this.data = ''; }
  push(text) {
    this.buf += text;
    const out = [];
    for (;;) {
      const nl = this.buf.indexOf('\n');
      if (nl < 0) break;
      const ev = this.line(this.buf.slice(0, nl).replace(/\r$/, ''));
      this.buf = this.buf.slice(nl + 1);
      if (ev) out.push(ev);
    }
    return out;
  }
  end() {
    const out = [];
    if (this.buf) { const ev = this.line(this.buf.replace(/\r$/, '')); this.buf = ''; if (ev) out.push(ev); }
    const last = this.flush();
    if (last) out.push(last);
    return out;
  }
}

function usageOf(raw) {
  const u = raw || {};
  const prompt = Number(u.prompt_tokens) || 0;
  const completion = Number(u.completion_tokens) || 0;
  const usage = { prompt_tokens: prompt, completion_tokens: completion, total_tokens: Number(u.total_tokens) || prompt + completion };
  const thought = Number(u.reasoning_tokens) || 0;
  if (thought) usage.completion_tokens_details = { reasoning_tokens: thought };
  const read = Number(u.cache_read_input_tokens) || 0;
  const write = Number(u.cache_creation_input_tokens) || 0;
  if (read || write) usage.prompt_tokens_details = { cached_tokens: read, ...(write ? { cache_write_tokens: write } : {}) };
  return usage;
}

class Thoughts {
  constructor() { this.all = ''; this.last = ''; }
  add(piece) {
    const s = String(piece ?? '');
    if (!s) return '';
    if (s === this.last && s.length >= 8) return '';
    this.last = s;
    if (this.all && s.startsWith(this.all)) { const d = s.slice(this.all.length); this.all = s; return d; }
    const tail = this.all.slice(-s.length);
    if (tail && s.length >= 8 && s.startsWith(tail)) { const d = s.slice(tail.length); this.all += d; return d; }
    this.all += s;
    return s;
  }
}

function toolCallsOf(data) {
  const list = data?.tool_calls;
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const c of list) {
    const fn = c.function_call || c.function;
    if (!fn) continue;
    const name = typeof fn.name === 'string' ? fn.name : '';
    const args = typeof fn.arguments === 'string' ? fn.arguments : '';
    if (!name && !args) continue;
    out.push({ ...(c.id ? { id: c.id } : {}), ...(name ? { type: 'function' } : {}), ...(Number.isFinite(c.index) ? { index: c.index } : {}), function: { ...(name ? { name } : {}), arguments: args } });
  }
  return out;
}

const ANSWER_EVENTS = new Set(['output', 'message', 'delta', 'content', 'text', 'answer', 'chunk', 'output_delta', 'message_delta', 'thought', '']);

function parseEvent(ev) {
  if (!ev.data || typeof ev.data !== 'object') return { event: ev.event, data: ev.data };
  const name = ev.event || String(ev.data.event || ev.data.type || '').toLowerCase();
  return { event: name, data: ev.data };
}

function streamOpenAi(upstream, { id, model, created, includeUsage, onContinue, attempt = 0, maxAttempts = MAX_CONTINUATIONS }) {
  const decoder = new SoloDecoder();
  const td = new TextDecoder();
  const thoughts = new Thoughts();
  const enc = new TextEncoder();
  let reader;
  let closed = false;
  return new ReadableStream({
    async start(controller) {
      const send = (obj) => { if (!closed) { try { controller.enqueue(enc.encode(`data: ${JSON.stringify(obj)}\n\n`)); } catch { closed = true; } } };
      const sendDone = () => { if (!closed) { try { controller.enqueue(enc.encode('data: [DONE]\n\n')); } catch { closed = true; } } };
      const chunk = (delta, finishReason) => send({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: delta || {}, finish_reason: finishReason ?? null }] });
      let sawToolCall = false, lastFinish = '', usage, failed = false;
      let watchdogFired = false, sawContent = false;
      let contentChars = 0;
      const watchdogLimit = WATCHDOG_CHARS * Math.pow(2, attempt);
      const emit = (events) => {
        for (const rawEv of events) {
          const ev = parseEvent(rawEv);
          const d = ev.data;
          if (!d || typeof d !== 'object') continue;
          if (ev.event === 'error') {
            failed = true;
            const code = d.code ?? d.Code ?? 0;
            const msg = d.message || d.msg || d.Message || `Trae error ${code}`;
            send({ error: { message: msg, type: code === 4008 || code === 1005 || code === 4011 ? 'rate_limit_error' : 'api_error', code: code || null } });
            continue;
          }
          if (d.usage) usage = usageOf(d.usage);
          if (ev.event === 'token_usage' || ev.event === 'usage') { usage = usageOf(d); continue; }
          if (ev.event === 'done' || ev.event === 'response_done' || ev.event === 'stream_done') {
            lastFinish = d.finish_reason || lastFinish;
            continue;
          }
          if (!ANSWER_EVENTS.has(ev.event)) continue;
          const content = typeof d.response === 'string' ? d.response : (typeof d.content === 'string' ? d.content : '');
          const reasoning = typeof d.reasoning_content === 'string' ? d.reasoning_content : '';
          const calls = toolCallsOf(d);
          if (calls.length) sawToolCall = true;
          if (content) { sawContent = true; contentChars += content.length; }
          const delta = {};
          if (content) delta.content = content;
          if (reasoning) {
            const r = thoughts.add(reasoning);
            if (r) delta.reasoning_content = r;
            if (!watchdogFired && !sawContent && !sawToolCall && watchdogLimit > 0 && thoughts.all.length >= watchdogLimit) {
              watchdogFired = true;
              reader?.cancel().catch(() => {});
              break;
            }
          }
          if (calls.length) delta.tool_calls = calls;
          if (Object.keys(delta).length) chunk(delta);
          if (d.code && !content && !reasoning && !calls.length) { failed = true; send({ error: { message: d.message || `Trae error ${d.code}`, type: 'api_error', code: d.code } }); }
        }
      };
      try {
        reader = upstream.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (closed || watchdogFired) break;
          emit(decoder.push(td.decode(value, { stream: true })));
          if (failed || watchdogFired) break;
        }
        if (!failed && !watchdogFired && !closed) emit(decoder.end());
      } catch (e) {
        if (!closed && !watchdogFired) { failed = true; send({ error: { message: e?.message ?? String(e), type: 'api_error' } }); }
      }
      const reasoningOnly = !failed && !watchdogFired && !sawContent && !sawToolCall && thoughts.all.length > 0;
      dbg('stream-end', { attempt, watchdogFired, watchdogLimit, reasoningOnly, sawContent, sawToolCall, failed, reasoningChars: thoughts.all.length, contentChars, finish: lastFinish });
      if (!failed && !closed && (watchdogFired || reasoningOnly)) {
        let next = null;
        if (onContinue && attempt < maxAttempts) {
          try { next = await onContinue({ reasoning: thoughts.all, attempt: attempt + 1 }); } catch {}
        }
        dbg('continue', { attempt: attempt + 1, requested: !!(onContinue && attempt < maxAttempts), hasBody: !!next?.body });
        if (next && next.body) {
          const r2 = streamOpenAi(next.body, { id, model, created, includeUsage, onContinue, attempt: attempt + 1, maxAttempts });
          const rd = r2.getReader();
          for (;;) {
            const { done, value } = await rd.read();
            if (done) break;
            if (closed) break;
            try { controller.enqueue(value); } catch { closed = true; break; }
          }
          if (!closed) { try { controller.close(); } catch {} }
          return;
        }
        // Continuations exhausted: emit a readable fallback so the client sees a clean finish.
        chunk({ content: WATCHDOG_FALLBACK_TEXT });
        chunk({}, 'stop');
        if (includeUsage && usage) send({ id, object: 'chat.completion.chunk', created, model, choices: [], usage });
        sendDone();
        if (!closed) { try { controller.close(); } catch {} }
        return;
      }
      if (!failed) {
        chunk({}, sawToolCall ? 'tool_calls' : lastFinish || 'stop');
        if (includeUsage && usage) send({ id, object: 'chat.completion.chunk', created, model, choices: [], usage });
      }
      sendDone();
      if (!closed) { try { controller.close(); } catch {} }
    },
    async cancel(reason) { closed = true; try { await reader?.cancel(reason); } catch {} },
  });
}

// Read enough of an upstream SSE body to know whether it opens with an error
// event. Trae answers rate limits with HTTP 200 + `event: error`, so without
// this peek the client only sees a 200 and an error string inside the stream.
async function peekStream(res) {
  const reader = res.body.getReader();
  const td = new TextDecoder();
  const dec = new SoloDecoder();
  const chunks = [];
  let events = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) { events = events.concat(dec.end()); break; }
    chunks.push(value);
    bytes += value.length;
    events = events.concat(dec.push(td.decode(value, { stream: true })));
    const decided = events.some((raw) => { const ev = parseEvent(raw); return ev.event === 'error' || ANSWER_EVENTS.has(ev.event); });
    if (decided || bytes >= 65536) break;
  }
  const errIdx = events.findIndex((raw) => parseEvent(raw).event === 'error');
  const ansIdx = events.findIndex((raw) => ANSWER_EVENTS.has(parseEvent(raw).event));
  if (errIdx >= 0 && (ansIdx < 0 || errIdx < ansIdx)) {
    const d = parseEvent(events[errIdx]).data || {};
    try { await reader.cancel(); } catch {}
    return { error: { code: d.code ?? d.Code, message: d.message || d.msg || d.Message || `Trae error ${d.code ?? ''}`.trim() } };
  }
  const body = new ReadableStream({
    start(controller) {
      for (const c of chunks) { try { controller.enqueue(c); } catch {} }
      (async () => {
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            controller.enqueue(value);
          }
          controller.close();
        } catch (e) {
          try { controller.error(e); } catch {}
        }
      })();
    },
    cancel(reason) { try { reader.cancel(reason); } catch {} },
  });
  return { body };
}

export const TraeIdeaProvider = async () => ({
  config: async (cfg) => {
    cfg.provider ??= {};
    cfg.provider[PROVIDER] ??= {
      name: 'Trae (JetBrains IDEA)',
      npm: '@ai-sdk/openai-compatible',
      api: BASE,
      models: Object.fromEntries(STATIC_MODELS.map((m) => [m.id, { name: m.name, limit: { context: m.context || 116000, output: m.output || 16000 }, tool_call: true, reasoning: true, modalities: { input: m.images ? ['text', 'image'] : ['text'], output: ['text'] } }])),
    };
  },
  auth: {
    provider: PROVIDER,
    single: true,
    methods: [
      {
        type: 'api',
        keyless: true,
        label: 'Trae IDEA plugin sign-in (from the local bridge)',
        placeholder: 'idea',
        async authorize() { return { type: 'success', key: 'idea' }; },
      },
    ],
    async loader(getAuth) {
      return {
        baseURL: BASE,
        apiKey: 'idea',
        async fetch(input, init = {}) {
          const session = pickSession();
          if (!session) return jsonError(401, 'No Trae sign-in found: sign in with magpie (trae-cn), set TRAE_IDEA_TOKEN, or open IntelliJ IDEA with the Trae plugin so the bridge can capture its session.', 'expired');
          if (session.expires && session.expires < Date.now() + 60000) return jsonError(401, 'Trae sign-in has expired: sign in again in magpie (trae-cn), update TRAE_IDEA_TOKEN, or reopen IntelliJ IDEA.', 'expired');
          const req = input instanceof Request ? input : null;
          const text = typeof init.body === 'string' ? init.body : req ? await req.clone().text() : '';
          let chat;
          try { chat = JSON.parse(text); } catch { return jsonError(400, 'only JSON chat/completions requests are supported'); }
          const wantsStream = chat.stream === true;
          const includeUsage = chat?.stream_options?.include_usage === true;
          dbg('request', { model: chat.model, stream: wantsStream, maxTokens: chat.max_tokens, messages: Array.isArray(chat.messages) ? chat.messages.length : 0, lastRoles: (chat.messages || []).slice(-3).map((m) => m?.role), tools: Array.isArray(chat.tools) ? chat.tools.length : 0, effort: chat.reasoning_effort ?? chat.reasoningEffort });
          const body = buildChatBody(chat, req, session);
          let enc;
          try { enc = encryptBody(JSON.stringify(body)); } catch (e) { return jsonError(500, `encrypt failed: ${e?.message ?? e}`); }
          const headers = headersFor(session, true);
          headers['x-request-pin'] = enc.requestPin;
          headers['x-requested-at'] = enc.requestedAt;
          let res;
          try {
            res = await fetch(`${BASE}/api/agent/v3/llm_utils_chat`, { method: 'POST', headers, body: enc.bodyBase64, ...(init?.signal ? { signal: init.signal } : {}) });
          } catch (e) {
            return jsonError(502, `Trae unreachable: ${e?.message ?? e}`);
          }
          if (!res.ok) {
            const t = await res.text().catch(() => '');
            let msg = t.slice(0, 300);
            try { const j = JSON.parse(t); msg = j.message || j.msg || msg; } catch {}
            return jsonError(res.status === 401 || res.status === 403 ? 401 : res.status === 429 ? 429 : 502, `Trae HTTP ${res.status}: ${msg}`, res.status === 401 ? 'expired' : undefined);
          }
          const ct = res.headers.get('content-type') || '';
          if (ct.includes('json') && !ct.includes('event-stream')) {
            const t = await res.text();
            let msg = t.slice(0, 300);
            try { const j = JSON.parse(t); msg = j.message || j.msg || msg; } catch {}
            return jsonError(502, `Trae answered JSON: ${msg}`);
          }
          const id = `chatcmpl-${Date.now()}${Math.floor(Math.random() * 1000)}`;
          const created = Math.floor(Date.now() / 1000);
          const baseMaxTokens = Number.isFinite(chat.max_tokens) && chat.max_tokens > 0 ? Math.min(Math.floor(chat.max_tokens), 32000) : 16000;
          const continuationFor = async (attempt, reasoning, strong) => {
            const msgs = Array.isArray(chat.messages) ? [...chat.messages] : [];
            msgs.push({ role: 'assistant', content: [{ type: 'text', text: '' }], reasoning_content: reasoning || '' });
            msgs.push({ role: 'user', content: [{ type: 'text', text: strong ? CONTINUE_NUDGE_STRONG : CONTINUE_NUDGE }] });
            const bumped = Math.min(baseMaxTokens * Math.pow(2, attempt), 64000);
            return startUpstream({ messages: msgs, maxTokens: bumped });
          };
          const startUpstream = async (opts = {}, signal) => {
            const b = buildChatBody(chat, req, session, opts);
            const e = encryptBody(JSON.stringify(b));
            const h = headersFor(session, true);
            h['x-request-pin'] = e.requestPin;
            h['x-requested-at'] = e.requestedAt;
            const r = await fetch(`${BASE}/api/agent/v3/llm_utils_chat`, { method: 'POST', headers: h, body: e.bodyBase64, ...(signal ? { signal } : {}) });
            if (!r.ok) {
              const t = await r.text().catch(() => '');
              throw new Error(`Trae HTTP ${r.status}: ${t.slice(0, 200)}`);
            }
            return r;
          };
          const collectNonStream = async (r) => {
            const raw = await r.text();
            const dec = new SoloDecoder();
            const events = [...dec.push(raw), ...dec.end()].map(parseEvent);
            const acc = { content: '', reasoning: '', finish: 'stop', u: undefined, toolCalls: [], th: new Thoughts(), error: null };
            for (const ev of events) {
              const d = ev.data;
              if (!d) continue;
              if (ev.event === 'error') { acc.error = d.message || d.msg || `Trae error ${d.code}`; acc.errorCode = d.code ?? d.Code; break; }
              if (d.usage) acc.u = usageOf(d.usage);
              if (ev.event === 'token_usage' || ev.event === 'usage') acc.u = usageOf(d);
              if (ev.event === 'done') { acc.finish = d.finish_reason || acc.finish; continue; }
              if (typeof d.response === 'string') acc.content += d.response;
              if (typeof d.reasoning_content === 'string') { const x = acc.th.add(d.reasoning_content); if (x) acc.reasoning += x; }
              for (const tc of toolCallsOf(d)) {
                const i = Number.isFinite(tc.index) ? tc.index : 0;
                const hit = acc.toolCalls.find((x) => (x.index ?? 0) === i);
                if (!hit) acc.toolCalls.push({ ...tc });
                else { if (tc.id) hit.id = tc.id; if (tc.function?.name) hit.function.name = tc.function.name; hit.function.arguments += tc.function?.arguments ?? ''; }
              }
            }
            return acc;
          };
          if (!wantsStream) {
            let acc = await collectNonStream(res);
            if (acc.error) return jsonError(traeErrorStatus(acc.errorCode), acc.error, undefined, acc.errorCode);
            for (let attempt = 1; attempt <= MAX_CONTINUATIONS && !acc.content && !acc.toolCalls.length && acc.reasoning; attempt++) {
              try {
                const r2 = await startUpstream({ messages: (() => {
                  const msgs = Array.isArray(chat.messages) ? [...chat.messages] : [];
                  msgs.push({ role: 'assistant', content: [{ type: 'text', text: '' }], reasoning_content: acc.reasoning });
                  msgs.push({ role: 'user', content: [{ type: 'text', text: attempt > 1 ? CONTINUE_NUDGE_STRONG : CONTINUE_NUDGE }] });
                  return msgs;
                })(), maxTokens: Math.min(baseMaxTokens * Math.pow(2, attempt), 64000) }, init?.signal);
                const next = await collectNonStream(r2);
                if (next.error) break;
                acc = { ...next, reasoning: acc.reasoning + (next.reasoning || '') };
              } catch { break; }
            }
            if (!acc.content && !acc.toolCalls.length) {
              acc.content = acc.reasoning ? WATCHDOG_FALLBACK_TEXT : '';
            }
            if (acc.toolCalls.length) acc.finish = 'tool_calls';
            const message = { role: 'assistant', content: acc.content || (acc.toolCalls.length ? null : '') };
            if (acc.reasoning) message.reasoning_content = acc.reasoning;
            if (acc.toolCalls.length) message.tool_calls = acc.toolCalls.map((c) => ({ ...(c.id ? { id: c.id } : {}), type: 'function', function: c.function }));
            return new Response(JSON.stringify({ id, object: 'chat.completion', created, model: chat.model || body.model, choices: [{ index: 0, message, finish_reason: acc.finish }], ...(acc.u ? { usage: acc.u } : {}) }), { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8' } });
          }
          const onContinue = async ({ reasoning, attempt }) => {
            try {
              const r2 = await continuationFor(attempt, reasoning, attempt > 1);
              return { body: r2.body };
            } catch (e) {
              dbg('continue-error', { attempt, error: e?.message ?? String(e) });
              return null;
            }
          };
          const peeked = await peekStream(res);
          if (peeked.error) {
            dbg('stream-open-error', { code: peeked.error.code, message: peeked.error.message });
            return jsonError(traeErrorStatus(peeked.error.code), peeked.error.message, undefined, peeked.error.code);
          }
          return new Response(streamOpenAi(peeked.body, { id, model: chat.model || body.model, created, includeUsage, onContinue }), { status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store' } });
        },
      };
    },
    async usage() {
      const s = pickSession();
      if (!s) return { error: 'No Trae sign-in found (magpie trae-cn, TRAE_IDEA_TOKEN, or IDEA plugin session)' };
      return { plan: 'Trae sign-in', user: s.source, resetsAt: s.expires || undefined };
    },
  },
  provider: {
    id: PROVIDER,
    async models(provider) { return provider.models; },
  },
});
