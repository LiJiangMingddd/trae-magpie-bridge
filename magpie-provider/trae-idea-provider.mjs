// Trae (JetBrains IDEA plugin) provider for magpie.
// Model calls use Trae's native agent endpoint (create_agent_task / chat_v3),
// encrypted the same way the IDEA plugin encrypts them (AES-256-GCM).
//
// No credential is stored in this repository. The Cloud-IDE-JWT is read at
// request time; each source is paired with its own client profile:
//   1. the IDEA plugin session captured at runtime by agent-bridge.mjs into
//      ~/.trae-magpie-bridge/idea-session.json (or <repo>/data/idea-session.json)
//   2. TRAE_IDEA_TOKEN (environment variable)
//   3. magpie's own Trae sign-in (~/.config/magpie/plugin-auth.json, keys
//      "trae-cn" / "trae-cn#*"), which magpie keeps refreshed

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { encryptBody } from '../lib/crypto.mjs';
import { mergeToolArguments, resolveToolCallView, currentTurnHistoryToolCalls, isRunMcpName } from './lib/tool-merge.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROVIDER = 'trae-idea';
const BASE = 'https://a0ai.marscode.cn';
const HOME = process.env.USERPROFILE || process.env.HOME || os.homedir();
const HOME_SESSION_FILE = path.join(HOME, '.trae-magpie-bridge', 'idea-session.json');
const REPO_SESSION_FILE = path.resolve(__dirname, '..', 'data', 'idea-session.json');
const MAGPIE_AUTH_FILE = path.join(HOME, '.config', 'magpie', 'plugin-auth.json');
const STATIC_MODELS = JSON.parse(fs.readFileSync(path.join(__dirname, 'lib', 'static-models.json'), 'utf8'));
const USER_AGENT = 'TraeClient/TTNet';

// Public client profile the IDEA plugin sends (not credentials).
const CLIENT = {
  appId: 'a4c6c500-6846-45b6-94f6-1b231eb53742',
  appVersion: '1.7.0.10',
  ideVersion: '1.7.0.10',
  ideVersionCode: '1007000010',
  appVersionCode: '1007000010',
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

function tokenPayload(token) {
  try {
    return JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

function expiresOf(token) {
  const payload = tokenPayload(token);
  return Number(payload?.exp) * 1000 || 0;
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
    out.push({ token: String(v.access), uid: v.uid ?? v.accountId, expires: Number(v.expires) || expiresOf(v.access), source: `magpie:${key}` });
  }
  return out;
}

function clientProfile(captured) {
  return {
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

// pickSession returns a usable Cloud-IDE-JWT and the client headers to send
// with it. Returns null when nothing usable is available.
function pickSession() {
  const captured = readCapturedSession();
  const candidates = [];
  const envTok = String(process.env.TRAE_IDEA_TOKEN || '').trim();
  if (envTok) candidates.push({ token: envTok, expires: expiresOf(envTok), source: 'env:TRAE_IDEA_TOKEN', profile: clientProfile() });
  for (const t of magpieTraeTokens()) candidates.push({ ...t, profile: clientProfile() });
  if (captured) candidates.push({ token: captured.token, expires: expiresOf(captured.token), source: 'idea-session', profile: clientProfile(captured) });
  const now = Date.now();
  const usable = candidates.filter((c) => c.token && c.expires > now + 60000);
  // The bridge-captured IDEA token is paired with the captured device id and
  // is the identity the native agent endpoint accepts best.
  const capturedUsable = usable.find((c) => c.source === 'idea-session');
  const chosen = capturedUsable || usable.sort((a, b) => b.expires - a.expires)[0] || candidates.sort((a, b) => (b.expires || 0) - (a.expires || 0))[0];
  if (!chosen) return null;
  const payload = tokenPayload(chosen.token);
  return {
    token: chosen.token,
    expires: chosen.expires || 0,
    source: chosen.source,
    uid: String(chosen.uid || payload?.data?.id || payload?.user_id || payload?.id || payload?.sub || ''),
    ...chosen.profile,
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
  if (c === 4001 || c === 400 || c === 5100000) return 400;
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

const randomHex24 = () => randomBytes(12).toString('hex');

function imageUrlFromPart(p) {
  const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const objUrl = (v) => {
    if (typeof v === 'string') return str(v);
    if (v && typeof v === 'object') return str(v.url) || str(v.image_url) || str(v.image_id) || str(v.imageId);
    return null;
  };
  const bare = (v, media) => {
    const s = str(v);
    if (!s) return null;
    if (/^(data:|https?:\/\/)/i.test(s)) return s;
    if (/^[A-Za-z0-9+/=\s]+$/.test(s) && s.length > 64) return `data:${media || 'image/png'};base64,${s.replace(/\s+/g, '')}`;
    return null;
  };
  if (p.source && typeof p.source === 'object') {
    const src = p.source;
    if (src.type === 'base64' && str(src.data)) {
      return `data:${src.media_type || src.mediaType || 'image/png'};base64,${String(src.data).replace(/\s+/g, '')}`;
    }
    if (str(src.url)) return str(src.url);
  }
  const direct = objUrl(p.image_url) || objUrl(p.imageUrl) || objUrl(p.url) || objUrl(p.image_id) || objUrl(p.imageId);
  if (direct) return direct;
  if (str(p.data)) return bare(p.data, p.media_type || p.mediaType || p.mime_type || p.mimeType);
  if (typeof p.image_url === 'string' || typeof p.image_url === 'object') return null;
  return null;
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
      const url = imageUrlFromPart(p);
      if (url) out.push({ type: 'image', url });
      continue;
    }
    if (!type && typeof p.text === 'string' && p.text) out.push({ type: 'text', text: p.text });
  }
  return out;
}

const partText = (content) => normalizeContent(content).filter((p) => p.type === 'text').map((p) => p.text).join('');
const partImages = (content) => normalizeContent(content).filter((p) => p.type === 'image').map((p) => p.url);

async function resolveImageUrl(raw) {
  let u = String(raw || '').trim();
  if (!u) return null;
  if (/^data:/i.test(u)) {
    if (!/^data:image\//i.test(u)) throw new Error('unsupported image data URL');
    if (/;base64,/i.test(u)) {
      const comma = u.indexOf(',');
      return `${u.slice(0, comma + 1)}${u.slice(comma + 1).replace(/\s+/g, '')}`;
    }
    return u;
  }
  if (/^https?:\/\//i.test(u)) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 20000);
    try {
      const r = await fetch(u, { signal: ac.signal, redirect: 'follow' });
      if (!r.ok) throw new Error(`download failed HTTP ${r.status}`);
      const ctRaw = (r.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      const buf = Buffer.from(await r.arrayBuffer());
      if (!buf.length) throw new Error('empty image');
      if (buf.length > 20 * 1024 * 1024) throw new Error('image exceeds 20MB');
      const mime = /^image\//.test(ctRaw) ? ctRaw : 'image/png';
      return `data:${mime};base64,${buf.toString('base64')}`;
    } finally {
      clearTimeout(timer);
    }
  }
  if (/^[A-Za-z0-9+/=\s]{64,}$/.test(u)) {
    u = u.replace(/\s+/g, '');
    return `data:image/png;base64,${u}`;
  }
  throw new Error(`unsupported image URL: ${u.slice(0, 80)}`);
}

async function resolveImages(list) {
  const out = [];
  for (const raw of list || []) {
    const v = await resolveImageUrl(raw);
    if (v) out.push(v);
  }
  return out;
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

function normalizeTools(tools) {
  if (!Array.isArray(tools) || !tools.length) return [];
  const out = [];
  for (const t of tools) {
    const f = t?.function ?? t;
    if (!f || !f.name) continue;
    let p = f.parameters;
    out.push({ name: String(f.name), description: String(f.description ?? ''), parameters: typeof p === 'string' ? p : JSON.stringify(p ?? {}) });
  }
  return out;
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

const MAX_CONTINUATIONS = Number(process.env.TRAE_IDEA_MAX_CONTINUATIONS || 2);
const DEBUG = /^(1|true|on|yes)$/i.test(String(process.env.TRAE_IDEA_DEBUG || ''));
const DEBUG_FILE = path.join(os.tmpdir(), 'trae-idea-debug.jsonl');

function dbg(tag, extra) {
  if (!DEBUG) return;
  try { fs.appendFileSync(DEBUG_FILE, JSON.stringify({ t: new Date().toISOString(), tag, ...extra }) + '\n'); } catch {}
}

function headerValue(req, init, name) {
  const lower = name.toLowerCase();
  const h = init?.headers;
  if (h) {
    if (typeof h.get === 'function') {
      const v = h.get(name) || h.get(lower);
      if (v) return String(v);
    } else {
      for (const k of Object.keys(h)) if (k.toLowerCase() === lower) return String(h[k] ?? '');
    }
  }
  return req?.headers?.get?.(name) || req?.headers?.get?.(lower) || '';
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

function parseEvent(ev) {
  if (!ev.data || typeof ev.data !== 'object') return { event: ev.event, data: ev.data };
  const name = ev.event || String(ev.data.event || ev.data.type || '').toLowerCase();
  return { event: name, data: ev.data };
}

function parseHistoryData(d) {
  try {
    const m = typeof d.messages === 'string' ? JSON.parse(d.messages) : d.messages;
    const raw = Array.isArray(m?.raw_messages) ? m.raw_messages : Array.isArray(m) ? m : [];
    return { raw, historyId: d.history_id || '', conversationId: d.conversation_id || '' };
  } catch {
    return { raw: [], historyId: d?.history_id || '', conversationId: d?.conversation_id || '' };
  }
}

function assistantTextOfMessage(m) {
  if (!m || m.role !== 'assistant') return '';
  return partText(m.content);
}

function nativeToolCallOf(d) {
  if (!d || typeof d !== 'object') return null;
  const rawName = String(d.tool_name || d.name || '').trim();
  const rawArgs = typeof d.arguments === 'string' ? d.arguments : JSON.stringify(d.arguments ?? {});
  if (!rawName && !rawArgs) return null;
  let name = rawName;
  let args = rawArgs || '{}';
  const view = resolveToolCallView({ nativeName: rawName, rawArguments: rawArgs });
  name = view.name;
  args = view.arguments;
  const toolcallId = String(d.toolcall_id || d.id || '').trim();
  return {
    id: toolcallId ? (toolcallId.startsWith('call_') ? toolcallId : `call_${toolcallId}`) : `call_${randomHex24()}`,
    nativeId: toolcallId,
    agentRunId: String(d.agent_run_id || ''),
    nativeName: rawName,
    rawArguments: rawArgs || '{}',
    name: name || 'unknown_tool',
    arguments: args,
    requireLocalExecution: d.require_local_execution !== false,
  };
}

const STATE = new Map();
const MAX_STATES = 200;

function trimStates() {
  while (STATE.size > MAX_STATES) {
    const first = STATE.keys().next().value;
    STATE.delete(first);
  }
}

function stateKeyOf(req, init, chat, model) {
  const header = headerValue(req, init, 'x-magpie-session') || headerValue(req, init, 'x-magpie-trae-session');
  const msgs = Array.isArray(chat.messages) ? chat.messages : [];
  const sys = msgs.find((m) => m?.role === 'system' || m?.role === 'developer');
  const firstUser = msgs.find((m) => m?.role === 'user');
  const base = `${model}|${String(header || '').slice(0, 128)}|${partText(sys?.content).slice(0, 300)}|${partText(firstUser?.content).slice(0, 800)}`;
  return uuidOf(base);
}

function fingerprintOf(chat) {
  return createHash('sha1').update(JSON.stringify(chat.messages || [])).digest('hex');
}

function toolsPrompt(tools) {
  if (!tools || !tools.length) return '';
  const lines = tools.map((t) => `- ${t.name}: ${t.description || '(no description)'}\n  parameters: ${t.parameters}`);
  return [
    'The client tools below are available through the native `run_mcp` tool.',
    'To call one, invoke `run_mcp` with JSON arguments: {"server_name":"mcp_client","tool_name":"mcp_client_<name>","args":{...}}.',
    'Only use tools from this list; use the exact "<name>" from the list as tool_name after the mcp_client_ prefix.',
    'Tools:',
    ...lines,
  ].join('\n');
}

function buildPrompt(chat, { hasHistory, tools }) {
  const messages = Array.isArray(chat.messages) ? chat.messages : [];
  const systems = messages.filter((m) => m?.role === 'system' || m?.role === 'developer').map((m) => partText(m.content)).filter(Boolean);
  const lastUserIdx = messages.map((m) => m?.role).lastIndexOf('user');
  let prompt = '';
  let transcriptFallback = false;
  if (hasHistory && lastUserIdx >= 0) {
    prompt = partText(messages[lastUserIdx].content);
    if (!prompt) prompt = '(empty message)';
  } else {
    const hasComplex = messages.some((m) => m?.role === 'assistant' || m?.role === 'tool');
    if (hasComplex) {
      transcriptFallback = true;
      const parts = [];
      for (const m of messages) {
        if (!m) continue;
        if (m.role === 'system' || m.role === 'developer') parts.push(`[system]\n${partText(m.content)}`);
        else if (m.role === 'user') parts.push(`[user]\n${partText(m.content)}`);
        else if (m.role === 'assistant') {
          const txt = partText(m.content);
          const calls = Array.isArray(m.tool_calls) ? `\n[tool_calls] ${JSON.stringify(m.tool_calls)}` : '';
          parts.push(`[assistant]\n${txt}${calls}`);
        } else if (m.role === 'tool') parts.push(`[tool result ${m.tool_call_id || ''}]\n${partText(m.content)}`);
      }
      prompt = `Continue this conversation from the transcript below. Reply to the latest message using the available tools if needed.\n\n${parts.join('\n\n')}`;
    } else {
      const users = messages.filter((m) => m?.role === 'user').map((m) => partText(m.content)).filter((x) => x !== '');
      const userText = users.length ? users.join('\n\n') : partText(messages[messages.length - 1]?.content);
      const sysText = systems.join('\n\n');
      prompt = [sysText, userText].filter(Boolean).join('\n\n') || '(empty message)';
    }
  }
  const tp = toolsPrompt(tools);
  if (tp) prompt = `${tp}\n\n---\n\n${prompt}`;
  const effortRaw = chat.reasoning_effort ?? chat.reasoningEffort ?? (chat.reasoning && typeof chat.reasoning === 'object' ? chat.reasoning.effort : undefined);
  const directive = effortDirective(normalizeEffort(effortRaw));
  if (directive) prompt = `${prompt}\n\n${directive}`;
  const imageUrls = lastUserIdx >= 0 ? partImages(messages[lastUserIdx].content) : [];
  return { prompt, transcriptFallback, imageUrls };
}

function nativeBody({ session, chat, model, prompt, tools, historyIds, conversationId, sessionId, requestSeq, images = [] }) {
  const withTools = tools.length > 0;
  const agentType = withTools ? 'builder_with_mcp_v3' : 'chat_v3';
  const agentName = withTools ? 'Builder with MCP' : 'Chat';
  const now = new Date();
  const date = now.toISOString().slice(0, 10);
  const workspace = process.env.TRAE_IDEA_WORKSPACE || process.cwd();
  const vars = {
    raw_input: prompt,
    input: prompt,
    workspace_folder: workspace,
    agent_name: agentName,
    agent_type: agentType,
    powered_by: model,
    date,
    locale: 'zh-cn',
    language_settings: 'zh-cn',
    os_version: process.platform === 'win32' ? 'Windows 10 Pro' : os.platform(),
    system_type: process.platform === 'win32' ? 'Windows' : process.platform,
    current_time: now.toISOString().replace('T', ' ').slice(0, 19),
    home_dir: HOME,
    user_data_dir: path.join(HOME, '.marscode'),
    unique_user_id: String(session.uid || ''),
    finish_tool_name: withTools ? '' : 'finish',
    brand: 'trae',
    language: 'zh-cn',
    enable_terminal_tool: 'false',
    enable_plan_mode: 'false',
  };
  const body = {
    function: withTools ? 'builder_v3' : 'chat_v3',
    agent_type: agentType,
    agent_id: agentType,
    tunnel_id: '',
    is_custom_model: false,
    provider: '',
    conversation_id: conversationId,
    session_id: sessionId,
    plugin_channel: session.pluginChannel,
    user_id: String(session.uid || ''),
    device_id: session.deviceId,
    config_name: model,
    model_name: model,
    ide_version: session.ideVersion,
    config_source: 1,
    user_input: {
      id: randomHex24(),
      messages: [
        { type: 'text', text_content: prompt },
        ...images.map((dataUrl) => ({ type: 'image', image_id: dataUrl, context_id: randomUUID() })),
      ],
    },
    history_id_list: historyIds || [],
    missing_history: null,
    available_tool_list: withTools ? tools.map((t) => `mcp_client_${t.name}`) : [],
    mcp_tool_name: withTools ? { client: tools.map((t) => t.name) } : undefined,
    mcp_tool_list: withTools
      ? [{ server_name: 'client', defer_loading_server_name: 'mcp_client', description: '', tools: tools.map((t) => ({ name: t.name, full_label: `mcp_client_${t.name}`, description: t.description || '', input_schema: t.parameters })) }]
      : undefined,
    render_context: { variables: JSON.stringify(vars), references: {} },
    request_seq: requestSeq || 1,
    queue_id: null,
    custom_agent_list: [],
    agent_version: 'v3',
    ab_info: null,
    mode_type: 0,
    custom_subagent_info: {},
    extra_config: { use_legacy_agent: false, support_native_tool: true },
    skill_list: [],
    skill_list_changed: true,
    agent_dsl: null,
    agent_static_dsl_name: '',
    access_type: 0,
    is_remote_req: false,
    cached_tool_groups: withTools ? { [model]: [] } : {},
    enable_decouple_model_extra_config: true,
    history_message_limit: 400,
    raw_rules: [],
    message_source: 'manual',
    session_type: 'side_chat',
    is_im_group_chat: false,
  };
  if (chat.max_tokens && Number.isFinite(Number(chat.max_tokens))) body.max_tokens = Math.min(Math.max(1, Math.floor(Number(chat.max_tokens))), 32000);
  if (!withTools && typeof chat.temperature === 'number') body.temperature = chat.temperature;
  return body;
}

async function postNative(endpoint, body, session, signal) {
  let enc;
  try {
    enc = encryptBody(JSON.stringify(body));
  } catch (e) {
    return { error: { status: 500, message: `encrypt failed: ${e?.message ?? e}` } };
  }
  const headers = headersFor(session, true);
  headers['x-request-pin'] = enc.requestPin;
  headers['x-requested-at'] = enc.requestedAt;
  let res;
  try {
    res = await fetch(`${BASE}/api/agent/v3/${endpoint}`, { method: 'POST', headers, body: enc.bodyBase64, ...(signal ? { signal } : {}) });
  } catch (e) {
    return { error: { status: 502, message: `Trae unreachable: ${e?.message ?? e}` } };
  }
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    let msg = t.slice(0, 300);
    try { const j = JSON.parse(t); msg = j.message || j.msg || j.Message || msg; } catch { /* ignore */ }
    const status = res.status === 401 || res.status === 403 ? 401 : res.status === 429 ? 429 : 502;
    return { error: { status, message: `Trae HTTP ${res.status}: ${msg}`, signIn: res.status === 401 ? 'expired' : undefined } };
  }
  const ct = res.headers.get('content-type') || '';
  if (ct.includes('json') && !ct.includes('event-stream')) {
    const t = await res.text();
    let msg = t.slice(0, 300);
    try { const j = JSON.parse(t); msg = j.message || j.msg || j.Message || msg; } catch { /* ignore */ }
    return { error: { status: 502, message: `Trae answered JSON: ${msg}` } };
  }
  return { res };
}

async function peekNative(res) {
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
    const decided = events.some((raw) => { const ev = parseEvent(raw); return ev.event === 'error' || ['task_created', 'model_config', 'thought', 'history'].includes(ev.event); });
    if (decided || bytes >= 131072) break;
  }
  const errIdx = events.findIndex((raw) => parseEvent(raw).event === 'error');
  const okIdx = events.findIndex((raw) => ['task_created', 'model_config', 'thought', 'history'].includes(parseEvent(raw).event));
  if (errIdx >= 0 && (okIdx < 0 || errIdx < okIdx)) {
    const d = parseEvent(events[errIdx]).data || {};
    try { await reader.cancel(); } catch { /* ignore */ }
    return { error: { code: d.code ?? d.Code, message: d.message || d.msg || d.Message || `Trae error ${d.code ?? ''}`.trim() } };
  }
  const body = new ReadableStream({
    start(controller) {
      for (const c of chunks) { try { controller.enqueue(c); } catch { /* ignore */ } }
      (async () => {
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            controller.enqueue(value);
          }
          controller.close();
        } catch (e) {
          try { controller.error(e); } catch { /* ignore */ }
        }
      })();
    },
    cancel(reason) { try { reader.cancel(reason); } catch { /* ignore */ } },
  });
  return { body };
}

function newAccumulator() {
  return {
    content: '',
    reasoning: '',
    toolCalls: [],
    toolCallMap: new Map(),
    historyIds: [],
    conversationId: '',
    taskId: '',
    agentRunId: '',
    usage: undefined,
    error: null,
    errorCode: undefined,
    finish: 'stop',
    modelConfig: null,
  };
}

function absorbEvent(acc, rawEv, handlers = {}) {
  const ev = parseEvent(rawEv);
  const d = ev.data;
  if (!d || typeof d !== 'object') return;
  if (ev.event === 'error') {
    acc.error = d.message || d.msg || d.Message || `Trae error ${d.code ?? d.Code ?? ''}`.trim();
    acc.errorCode = d.code ?? d.Code;
    return;
  }
  if (ev.event === 'task_created') {
    acc.taskId = d.task_id || acc.taskId;
    acc.agentRunId = d.agent_run_id || acc.agentRunId;
    return;
  }
  if (ev.event === 'model_config') {
    acc.modelConfig = d;
    return;
  }
  if (ev.event === 'token_usage' || ev.event === 'usage') {
    acc.usage = usageOf(d);
    return;
  }
  if (ev.event === 'history') {
    const hd = d.history_data || {};
    const parsed = parseHistoryData(hd);
    if (parsed.historyId && !acc.historyIds.includes(parsed.historyId)) acc.historyIds.push(parsed.historyId);
    if (parsed.conversationId) acc.conversationId = parsed.conversationId;
    applyHistoryToolCalls(acc, parsed.raw, String(d.agent_run_id || hd.agent_run_id || ''));
    const lastAssistant = [...parsed.raw].reverse().find((m) => m?.role === 'assistant');
    if (lastAssistant) {
      const t = assistantTextOfMessage(lastAssistant);
      if (t && !acc.content) {
        // Some chat_v3 variants only put the final text in history.
        if (handlers.onHistoryText) handlers.onHistoryText(t);
        else acc.content = t;
      }
    }
    return;
  }
  if (ev.event === 'tool_call') {
    const tc = nativeToolCallOf(d);
    if (!tc) return;
    const key = tc.nativeId || tc.id;
    const existing = (tc.nativeId ? acc.toolCallMap.get(key) : null)
      || acc.toolCalls.find((t) => (tc.nativeId && t.nativeId === tc.nativeId) || t.id === tc.id);
    if (existing) {
      const mergedRaw = mergeToolArguments(existing.rawArguments ?? existing.arguments, tc.rawArguments ?? tc.arguments);
      existing.rawArguments = mergedRaw;
      if ((!existing.nativeName || existing.nativeName === 'unknown_tool') && tc.nativeName) existing.nativeName = tc.nativeName;
      if (!existing.agentRunId && tc.agentRunId) existing.agentRunId = tc.agentRunId;
      const view = resolveToolCallView({ nativeName: existing.nativeName, fallbackName: existing.name, rawArguments: mergedRaw });
      if (view.name !== 'unknown_tool' || existing.name === 'unknown_tool') existing.name = view.name;
      existing.arguments = view.arguments;
      dbg('native-tool-call-merge', { id: existing.id, nativeId: existing.nativeId, name: existing.name, args: existing.arguments.slice(0, 300) });
      return;
    }
    const stored = { ...tc, index: acc.toolCalls.length };
    acc.toolCalls.push(stored);
    if (tc.nativeId) acc.toolCallMap.set(tc.nativeId, stored);
    acc.toolCallMap.set(stored.id, stored);
    dbg('native-tool-call', { id: stored.id, nativeId: stored.nativeId, nativeName: stored.nativeName, name: stored.name, args: stored.arguments.slice(0, 300) });
    return;
  }
  if (ev.event === 'thought' || ev.event === 'output' || ev.event === 'message' || ev.event === 'delta' || ev.event === 'content' || ev.event === 'text' || ev.event === 'answer') {
    const reasoning = typeof d.reasoning_content === 'string' ? d.reasoning_content : '';
    const content = typeof d.thought === 'string' ? d.thought : typeof d.content === 'string' ? d.content : typeof d.response === 'string' ? d.response : typeof d.text === 'string' ? d.text : '';
    if (reasoning) {
      acc.reasoning += reasoning;
      handlers.onReasoning?.(reasoning);
    }
    if (content) {
      acc.content += content;
      handlers.onContent?.(content);
    }
  }
}

function applyHistoryToolCalls(acc, rawMessages, agentRunId = '') {
  const hcs = currentTurnHistoryToolCalls(rawMessages);
  if (!hcs.length) return;
  acc.historyAppliedIds ??= new Set();
  const planned = hcs.map((hc) => {
    const normId = hc.id ? (hc.id.startsWith('call_') ? hc.id : `call_${hc.id}`) : '';
    let target = null;
    if (hc.id) {
      target = acc.toolCalls.find((t) => t.nativeId === hc.id || t.id === hc.id || t.id === normId) || acc.toolCallMap.get(hc.id) || null;
    }
    return { hc, target };
  });
  const claimed = new Set(planned.map((p) => p.target).filter(Boolean));
  for (const item of planned) {
    if (item.target) continue;
    if (acc.toolCalls.length) {
      const byPos = item.hc.index !== undefined ? acc.toolCalls[item.hc.index] : undefined;
      if (byPos && !claimed.has(byPos) && (!byPos.nativeId || !item.hc.id || byPos.nativeId === item.hc.id) && !byPos.historyAuthoritative) {
        item.target = byPos;
        claimed.add(byPos);
        continue;
      }
    }
    // hcs comes only from the last current-turn assistant message with tool_calls.
    // Missing streamed events for those calls are backfilled, never duplicated by id.
    const dedupeKey = item.hc.id || `pos:${item.hc.index}:${item.hc.rawName}`;
    if (!acc.historyAppliedIds.has(dedupeKey)) {
      item.addNew = true;
      acc.historyAppliedIds.add(dedupeKey);
    }
  }

  for (const { hc, target, addNew } of planned) {
    if (!target && !addNew) continue;
    const nativeName = hc.rawName || target?.nativeName || '';
    const existingRaw = target ? (target.rawArguments ?? target.arguments) : '';
    const mergedRaw = mergeToolArguments(existingRaw, hc.rawArgs);
    // history arguments are authoritative when they parse as a complete JSON object
    // (or run_mcp envelope whose inner args parse completely).
    const authoritative = isCompleteToolArgs(hc.rawArgs, nativeName) && hc.partial == null;
    const finalRaw = authoritative ? hc.rawArgs : mergedRaw;
    const finalView = resolveToolCallView({ nativeName, fallbackName: target?.name, rawArguments: finalRaw });
    if (target) {
      if (!target.nativeId && hc.id) target.nativeId = hc.id;
      if (nativeName) target.nativeName = nativeName;
      if (finalView.name !== 'unknown_tool' || target.name === 'unknown_tool') target.name = finalView.name;
      target.arguments = finalView.arguments || '{}';
      target.rawArguments = finalRaw || '{}';
      target.historyAuthoritative = authoritative;
      if (hc.id) acc.toolCallMap.set(target.nativeId || hc.id, target);
      acc.toolCallMap.set(target.id, target);
    } else {
      const toolcallId = hc.id || '';
      const id = toolcallId ? (toolcallId.startsWith('call_') ? toolcallId : `call_${toolcallId}`) : `call_${randomHex24()}`;
      const stored = {
        id,
        nativeId: toolcallId,
        agentRunId,
        nativeName: nativeName || finalView.name,
        rawArguments: finalRaw || '{}',
        name: finalView.name,
        arguments: finalView.arguments || '{}',
        requireLocalExecution: true,
        historyAuthoritative: authoritative,
        index: acc.toolCalls.length,
      };
      acc.toolCalls.push(stored);
      if (stored.nativeId) acc.toolCallMap.set(stored.nativeId, stored);
      acc.toolCallMap.set(stored.id, stored);
    }
  }
}

function isCompleteToolArgs(rawArgs, nativeName) {
  try {
    const obj = JSON.parse(rawArgs || '{}');
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
    if (isRunMcpName(nativeName) || obj.tool_name || obj.toolName) {
      const inner = obj.args ?? obj.arguments;
      if (inner === undefined) return true;
      if (typeof inner === 'string') { JSON.parse(inner || '{}'); return true; }
      return !!inner && typeof inner === 'object';
    }
    return true;
  } catch {
    return false;
  }
}

async function collectNative(res) {
  const acc = newAccumulator();
  const dec = new SoloDecoder();
  const td = new TextDecoder();
  const reader = res.body.getReader();
  const consume = (events) => { for (const raw of events) absorbEvent(acc, raw); };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      consume(dec.push(td.decode(value, { stream: true })));
      if (acc.error) break;
    }
    if (!acc.error) consume(dec.end());
  } catch (e) {
    acc.error = e?.message ?? String(e);
    acc.errorCode = acc.errorCode ?? 0;
  } finally {
    try { await reader.cancel(); } catch { /* ignore */ }
  }
  if (acc.toolCalls.length) acc.finish = 'tool_calls';
  return acc;
}

function streamNative(res, { id, model, created, includeUsage, acc, finalize }) {
  const decoder = new SoloDecoder();
  const td = new TextDecoder();
  const enc = new TextEncoder();
  let reader;
  let closed = false;
  let emittedToolCalls = false;
  return new ReadableStream({
    async start(controller) {
      const send = (obj) => { if (!closed) { try { controller.enqueue(enc.encode(`data: ${JSON.stringify(obj)}\n\n`)); } catch { closed = true; } } };
      const sendDone = () => { if (!closed) { try { controller.enqueue(enc.encode('data: [DONE]\n\n')); } catch { closed = true; } } };
      const chunk = (delta, finishReason) => send({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: delta || {}, finish_reason: finishReason ?? null }] });
      const handlers = {
        onContent: (text) => chunk({ content: text }),
        onReasoning: (text) => chunk({ reasoning_content: text }),
      };
      const emit = (events) => {
        for (const raw of events) {
          if (closed) return;
          absorbEvent(acc, raw, handlers);
          if (acc.error) break;
        }
      };
      try {
        reader = res.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (closed) return;
          emit(decoder.push(td.decode(value, { stream: true })));
          if (acc.error) break;
        }
        if (!acc.error && !closed) emit(decoder.end());
      } catch (e) {
        if (!closed) acc.error = e?.message ?? String(e);
      }
      if (!closed) {
        if (acc.error) {
          send({ error: { message: acc.error, type: [4008, 1005, 4011].includes(Number(acc.errorCode)) ? 'rate_limit_error' : 'api_error', code: acc.errorCode ?? null } });
        } else {
          if (acc.toolCalls.length) {
            const calls = acc.toolCalls.map((tc, i) => ({ index: i, id: tc.id, type: 'function', function: { name: tc.name, arguments: tc.arguments || '{}' } }));
            chunk({ tool_calls: calls });
            emittedToolCalls = true;
          }
          chunk({}, emittedToolCalls ? 'tool_calls' : 'stop');
          if (includeUsage && acc.usage) send({ id, object: 'chat.completion.chunk', created, model, choices: [], usage: acc.usage });
        }
        try { finalize?.(acc); } catch { /* ignore */ }
        if (acc.error) {
          // error event already sent
        }
        sendDone();
        if (!closed) { try { controller.close(); } catch { /* ignore */ } }
      }
    },
    async cancel(reason) {
      closed = true;
      try { await reader?.cancel(reason); } catch { /* ignore */ }
    },
  });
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
          const model = String(chat.model || 'qwen-3.6-plus').trim();
          const tools = chat.tool_choice === 'none' ? [] : normalizeTools(chat.tools);
          const msgs = Array.isArray(chat.messages) ? chat.messages : [];
          const key = stateKeyOf(req, init, chat, model);
          let state = STATE.get(key);
          const fp = fingerprintOf(chat);
          if (state && state.model !== model) state = null;
          if (state && state.lastFingerprint === fp && !msgs.some((m) => m?.role === 'tool')) {
            // identical retry: start a fresh native conversation for clean output
            state = null;
          }
          const toolMessages = msgs.filter((m) => m?.role === 'tool');
          const pendingEntries = state?.pending ? [...state.pending.values()] : [];
          const matchedToolResults = [];
          if (pendingEntries.length) {
            for (const p of pendingEntries) {
              const tm = toolMessages.find((m) => String(m.tool_call_id || '') === p.id);
              if (tm) matchedToolResults.push({ pending: p, content: partText(tm.content) });
            }
          }
          const useCommit = !!(state && matchedToolResults.length);
          dbg('request', { model, stream: wantsStream, messages: msgs.length, tools: tools.length, effort: chat.reasoning_effort ?? chat.reasoningEffort, useCommit, hasState: !!state, stateHist: state?.historyIds?.length || 0 });

          const applyAcc = (acc) => {
            if (!state) {
              state = { model, conversationId: acc.conversationId || randomHex24(), historyIds: [], pending: new Map(), lastFingerprint: fp, lastMsgCount: msgs.length };
              STATE.set(key, state);
              trimStates();
            }
            if (acc.conversationId) state.conversationId = acc.conversationId;
            if (acc.taskId) state.taskId = acc.taskId;
            if (acc.agentRunId) state.agentRunId = acc.agentRunId;
            for (const hid of acc.historyIds) if (!state.historyIds.includes(hid)) state.historyIds.push(hid);
            if (acc.toolCalls.length) {
              state.pending = new Map();
              for (const tc of acc.toolCalls) state.pending.set(tc.id, tc);
            } else {
              state.pending = new Map();
            }
            state.lastFingerprint = fp;
            state.lastMsgCount = msgs.length;
            return state;
          };

          let upstreamRes;
          let acc;
          if (useCommit) {
            const toolcallResults = matchedToolResults.map(({ pending, content }) => ({
              agent_run_id: pending.agentRunId || state.agentRunId || '',
              toolcall_id: pending.nativeId,
              toolcall_name: pending.nativeName || 'run_mcp',
              toolcall_resp: content || '(no output)',
              toolcall_status: 'success',
              toolcall_error_message: '',
              is_truncated: null,
            }));
            const commitBody = {
              conversation_id: state.conversationId,
              task_id: state.taskId || '',
              user_id: String(session.uid || ''),
              toolcall_results: toolcallResults,
              extra_context: null,
              request_seq: 1,
              queue_id: null,
              access_type: 0,
              is_remote_req: false,
            };
            const posted = await postNative('commit_toolcall_result', commitBody, session, init?.signal);
            if (posted.error) return jsonError(posted.error.status, posted.error.message, posted.error.signIn);
            upstreamRes = posted.res;
            // remove answered pending entries; keep others if a multi-call batch was split
            const answeredIds = new Set(matchedToolResults.map((x) => x.pending.id));
            for (const pid of answeredIds) state.pending.delete(pid);
          } else {
            const hasHistory = !!(state && state.historyIds.length > 0 && msgs.some((m) => m?.role === 'user'));
            const { prompt, transcriptFallback, imageUrls } = buildPrompt(chat, { hasHistory, tools });
            let images = [];
            if (imageUrls.length) {
              try {
                images = await resolveImages(imageUrls);
              } catch (e) {
                return jsonError(400, `image input failed: ${e?.message ?? e}`);
              }
            }
            if (transcriptFallback && state) {
              // stale state cannot continue this transcript shape; start fresh
              state = null;
            }
            const conversationId = state?.conversationId || randomHex24();
            const historyIds = state?.historyIds ? [...state.historyIds] : [];
            const body = nativeBody({
              session,
              chat,
              model,
              prompt,
              tools,
              historyIds,
              conversationId,
              sessionId: randomHex24(),
              requestSeq: 1,
              images,
            });
            dbg('native-request', { endpoint: 'create_agent_task', model, agent_type: body.agent_type, tools: tools.length, history: historyIds.length, promptChars: prompt.length, promptHead: prompt.slice(0, 180) });
            const posted = await postNative('create_agent_task', body, session, init?.signal);
            if (posted.error) return jsonError(posted.error.status, posted.error.message, posted.error.signIn);
            upstreamRes = posted.res;
          }

          const id = `chatcmpl-${Date.now()}${Math.floor(Math.random() * 1000)}`;
          const created = Math.floor(Date.now() / 1000);

          if (!wantsStream) {
            acc = await collectNative(upstreamRes);
            if (acc.error) {
              dbg('nonstream-error', { code: acc.errorCode, message: acc.error });
              return jsonError(traeErrorStatus(acc.errorCode), acc.error, undefined, acc.errorCode);
            }
            applyAcc(acc);
            if (!acc.content && !acc.toolCalls.length && acc.reasoning) acc.content = '';
            const message = { role: 'assistant', content: acc.toolCalls.length ? (acc.content || null) : acc.content };
            if (acc.reasoning) message.reasoning_content = acc.reasoning;
            if (acc.toolCalls.length) message.tool_calls = acc.toolCalls.map((tc) => ({ id: tc.id, type: 'function', function: { name: tc.name, arguments: tc.arguments || '{}' } }));
            return new Response(JSON.stringify({ id, object: 'chat.completion', created, model, choices: [{ index: 0, message, finish_reason: acc.toolCalls.length ? 'tool_calls' : 'stop' }], ...(acc.usage ? { usage: acc.usage } : {}) }), { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8' } });
          }

          const peeked = await peekNative(upstreamRes);
          if (peeked.error) {
            dbg('stream-open-error', { code: peeked.error.code, message: peeked.error.message });
            return jsonError(traeErrorStatus(peeked.error.code), peeked.error.message, undefined, peeked.error.code);
          }
          const acc2 = newAccumulator();
          const finalize = (finishedAcc) => {
            applyAcc(finishedAcc);
          };
          return new Response(streamNative(peeked.body, { id, model, created, includeUsage, acc: acc2, finalize }), { status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store' } });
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

// Plain namespace object (not a plugin function / no .server) so magpie's
// plugin host ignores it when iterating exported plugin factories.
export const __testing = { newAccumulator, absorbEvent, collectNative, nativeToolCallOf, mergeToolArguments, resolveToolCallView };
