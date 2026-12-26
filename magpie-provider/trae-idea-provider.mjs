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
import {
  normalizeToolChoice,
  disableParallel,
  normalizeTools,
  applyToolChoiceToResponse,
  satisfiesToolChoice,
  buildToolDirectives,
  filterToolsForChoice,
  readMaxTokens,
  readStopSequences,
  applyOutputLimits,
  buildCommitToolResult,
  buildTranscriptPrompt,
} from './lib/request-policy.mjs';
import {
  createThinkState,
  pushThinkText,
  absorbThoughtContent,
  absorbHistoryText,
  flushPendingThoughtTags,
  extractToolCallsFromMarkup,
  stripToolMarkupText,
} from './lib/content-filter.mjs';
import { partText, partImages } from './lib/message-utils.mjs';
import { toolsSignature, isToolRoutingError, buildToolRoutingFallbackText, toUpstreamToolName, fromUpstreamToolName } from './lib/tool-routing.mjs';
import {
  getHeaderValue,
  resolveWorkDir,
  sessionIdentityOf,
  findCompatibleState,
  hashMessageList,
  fullMessageFingerprint,
} from './lib/session-state.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROVIDER = 'trae-idea';
const BASE = 'https://a0ai.marscode.cn';
const HOME = process.env.USERPROFILE || process.env.HOME || os.homedir();
const HOME_SESSION_FILE = path.join(HOME, '.trae-magpie-bridge', 'idea-session.json');
const REPO_SESSION_FILE = path.resolve(__dirname, '..', 'data', 'idea-session.json');
const MAGPIE_AUTH_FILES = [
  path.resolve(__dirname, '..', '..', 'magpie', 'data', 'plugin-auth.json'),
  path.resolve(__dirname, '..', '..', '..', 'magpie', 'data', 'plugin-auth.json'),
  'D:\\github\\magpie\\data\\plugin-auth.json',
  path.join(HOME, '.config', 'magpie', 'plugin-auth.json'),
];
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

function normalizeExpiry(value, token) {
  let exp = Number(value) || 0;
  if (exp > 0 && exp < 1e12) exp *= 1000;
  return exp || expiresOf(token);
}

function magpieTraeTokens() {
  const out = [];
  const seen = new Set();
  const candidates = [...(process.env.MAGPIE_AUTH_FILE ? [process.env.MAGPIE_AUTH_FILE] : []), ...MAGPIE_AUTH_FILES];
  for (const file of candidates) {
    if (!file) continue;
    const auth = readJson(file);
    if (!auth || typeof auth !== 'object') continue;
    for (const [key, v] of Object.entries(auth)) {
      if (!/^trae-cn(#|$)/.test(key) || !v || !v.access) continue;
      const tok = String(v.access);
      if (seen.has(tok)) continue;
      seen.add(tok);
      out.push({ token: tok, uid: v.uid ?? v.accountId, expires: normalizeExpiry(v.expires, tok), source: `magpie:${key}` });
    }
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

const randomHex24 = () => randomBytes(12).toString('hex');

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
const INTERNAL_NATIVE_TOOLS = new Set(['finish', 'agent_finish', 'ReplyUser', 'NotifyUser', 'response_to_user']);

function trimStates() {
  while (STATE.size > MAX_STATES) {
    const first = STATE.keys().next().value;
    STATE.delete(first);
  }
}

function toolsPrompt(tools) {
  if (!tools || !tools.length) return '';
  return [
    'You have access to the client tools provided in your function/tool list.',
    'Call them directly via native function/tool calls using their exact names (for example Bash or mcp__codegraph__codegraph_explore).',
    'Use only tool names that exist in your current function/tool list; do not prefix names with mcp_client_ and do not use run_mcp as a wrapper.',
    'Never output raw tool markup such as <tool_call> or DSML tags as plain text.',
  ].join('\n');
}

function buildPrompt(chat, { hasHistory, tools, mode = 'create' } = {}) {
  const messages = Array.isArray(chat.messages) ? chat.messages : [];
  const systems = messages.filter((m) => m?.role === 'system' || m?.role === 'developer').map((m) => partText(m.content)).filter(Boolean);
  const lastUserIdx = messages.map((m) => m?.role).lastIndexOf('user');
  let prompt = '';
  let transcriptFallback = false;
  let imageUrls = [];
  if (mode === 'history' && hasHistory && lastUserIdx >= 0) {
    prompt = partText(messages[lastUserIdx].content);
    if (!prompt) prompt = '(empty message)';
    imageUrls = partImages(messages[lastUserIdx].content);
  } else if (mode === 'transcript' || messages.some((m) => m?.role === 'assistant' || m?.role === 'tool')) {
    transcriptFallback = true;
    const tr = buildTranscriptPrompt(messages);
    prompt = tr.prompt;
    imageUrls = tr.imageUrls;
  } else {
    const users = messages.filter((m) => m?.role === 'user').map((m) => partText(m.content)).filter((x) => x !== '');
    const userText = users.length ? users[users.length - 1] : partText(messages[messages.length - 1]?.content);
    const sysText = systems.join('\n\n');
    prompt = [sysText, userText].filter(Boolean).join('\n\n') || '(empty message)';
    imageUrls = lastUserIdx >= 0 ? partImages(messages[lastUserIdx].content) : [];
  }
  const tp = toolsPrompt(tools);
  if (tp) prompt = `${tp}\n\n---\n\n${prompt}`;
  const effortRaw = chat.reasoning_effort ?? chat.reasoningEffort ?? (chat.reasoning && typeof chat.reasoning === 'object' ? chat.reasoning.effort : undefined);
  const directive = effortDirective(normalizeEffort(effortRaw));
  if (directive) prompt = `${prompt}\n\n${directive}`;
  const policyDir = buildToolDirectives(chat, tools);
  if (policyDir) prompt = `${prompt}\n\n${policyDir}`;
  return { prompt, transcriptFallback, imageUrls };
}

function nativeBody({ session, chat, model, prompt, tools, historyIds, conversationId, sessionId, requestSeq, images = [], workspace }) {
  const withTools = tools.length > 0;
  const agentType = withTools ? 'builder_with_mcp_v3' : 'chat_v3';
  const agentName = withTools ? 'Builder with MCP' : 'Chat';
  const now = new Date();
  const date = now.toISOString().slice(0, 10);
  const noParallel = disableParallel(chat);
  const vars = {
    raw_input: prompt,
    input: prompt,
    workspace_folder: workspace,
    workspace_folders: workspace,
    workspace_path: workspace,
    work_dir: workspace,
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
    finish_tool_name: 'finish',
    response_can_be_text: true,
    enable_parallel_tool_calling: !noParallel,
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
    available_tool_list: withTools ? tools.map((t) => toUpstreamToolName(t.name)) : [],
    mcp_tool_name: withTools ? { client: tools.map((t) => toUpstreamToolName(t.name)) } : undefined,
    mcp_tool_list: withTools
      ? [{ server_name: 'client', defer_loading_server_name: 'mcp_client', description: '', tools: tools.map((t) => { const un = toUpstreamToolName(t.name); return { name: un, full_label: un, description: t.description || '', input_schema: t.parameters }; }) }]
      : undefined,
    render_context: { variables: JSON.stringify(vars), references: {} },
    request_seq: requestSeq || 1,
    queue_id: null,
    custom_agent_list: [],
    agent_version: 'v3',
    ab_info: null,
    mode_type: 0,
    custom_subagent_info: {},
    extra_config: { use_legacy_agent: false, support_native_tool: true, ...(noParallel ? { disable_parallel_agent: true } : {}) },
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
  const maxTok = readMaxTokens(chat);
  if (maxTok !== undefined) body.max_tokens = maxTok;
  if (!withTools && typeof chat.temperature === 'number') body.temperature = chat.temperature;
  return body;
}

class IdleWatchdog {
  constructor(ms = 90000, externalSignal) {
    this.ms = ms;
    this.controller = new AbortController();
    this.timedOut = false;
    this.timer = null;
    this.externalSignal = externalSignal;
    this.onExternal = () => { this.stopTimer(); try { this.controller.abort(externalSignal?.reason); } catch { /* ignore */ } };
    if (externalSignal) {
      if (externalSignal.aborted) this.onExternal();
      else externalSignal.addEventListener('abort', this.onExternal, { once: true });
    }
    this.touch();
  }
  get signal() { return this.controller.signal; }
  stopTimer() { if (this.timer) { clearTimeout(this.timer); this.timer = null; } }
  touch() {
    if (this.controller.signal.aborted) return;
    this.stopTimer();
    if (this.ms > 0) {
      this.timer = setTimeout(() => {
        this.timedOut = true;
        try { this.controller.abort(); } catch { /* ignore */ }
      }, this.ms);
      if (typeof this.timer.unref === 'function') this.timer.unref();
    }
  }
  clear() {
    this.stopTimer();
    this.externalSignal?.removeEventListener?.('abort', this.onExternal);
  }
}

const idleTimeoutMs = () => Number(process.env.TRAE_IDEA_IDLE_TIMEOUT_MS || 90000);

async function postNative(endpoint, body, session, signal, watchdog) {
  const wd = watchdog || new IdleWatchdog(idleTimeoutMs(), signal);
  let enc;
  try {
    enc = encryptBody(JSON.stringify(body));
  } catch (e) {
    wd.clear();
    return { error: { status: 500, message: `encrypt failed: ${e?.message ?? e}` } };
  }
  const headers = headersFor(session, true);
  headers['x-request-pin'] = enc.requestPin;
  headers['x-requested-at'] = enc.requestedAt;
  let res;
  try {
    res = await fetch(`${BASE}/api/agent/v3/${endpoint}`, { method: 'POST', headers, body: enc.bodyBase64, signal: wd.signal });
  } catch (e) {
    const timedOut = wd.timedOut;
    wd.clear();
    if (timedOut) return { error: { status: 504, message: 'Trae upstream idle timeout before response headers' } };
    return { error: { status: 502, message: `Trae unreachable: ${e?.message ?? e}` } };
  }
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    wd.clear();
    let msg = t.slice(0, 300);
    try { const j = JSON.parse(t); msg = j.message || j.msg || j.Message || msg; } catch { /* ignore */ }
    const status = res.status === 401 || res.status === 403 ? 401 : res.status === 429 ? 429 : 502;
    return { error: { status, message: `Trae HTTP ${res.status}: ${msg}`, signIn: res.status === 401 ? 'expired' : undefined } };
  }
  const ct = res.headers.get('content-type') || '';
  if (ct.includes('json') && !ct.includes('event-stream')) {
    const t = await res.text();
    wd.clear();
    let msg = t.slice(0, 300);
    try { const j = JSON.parse(t); msg = j.message || j.msg || j.Message || msg; } catch { /* ignore */ }
    return { error: { status: 502, message: `Trae answered JSON: ${msg}` } };
  }
  wd.touch();
  return { res, watchdog: wd };
}

async function peekNative(res, watchdog) {
  const reader = res.body.getReader();
  const td = new TextDecoder();
  const dec = new SoloDecoder();
  const chunks = [];
  let events = [];
  let bytes = 0;
  for (;;) {
    watchdog?.touch();
    let done, value;
    try {
      ({ done, value } = await reader.read());
    } catch (e) {
      if (watchdog?.timedOut) {
        watchdog.clear();
        return { error: { code: 504, message: 'Trae upstream idle timeout while opening stream' } };
      }
      throw e;
    }
    watchdog?.touch();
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
    watchdog?.clear();
    return { error: { code: d.code ?? d.Code, message: d.message || d.msg || d.Message || `Trae error ${d.code ?? ''}`.trim() } };
  }
  const body = new ReadableStream({
    start(controller) {
      for (const c of chunks) { try { controller.enqueue(c); } catch { /* ignore */ } }
      (async () => {
        try {
          for (;;) {
            watchdog?.touch();
            const { done, value } = await reader.read();
            if (done) break;
            controller.enqueue(value);
          }
          watchdog?.clear();
          controller.close();
        } catch (e) {
          watchdog?.clear();
          try { controller.error(e); } catch { /* ignore */ }
        }
      })();
    },
    cancel(reason) { watchdog?.clear(); try { reader.cancel(reason); } catch { /* ignore */ } },
  });
  return { body };
}

function newAccumulator() {
  return {
    content: '',
    reasoning: '',
    thoughtContent: '',
    historyText: '',
    emittedText: '',
    thinkState: createThinkState(),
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
    // Subagent histories belong to a different agent_run_id: never mix their tool
    // calls or assistant text into the foreground run.
    const evRunId = String(d.agent_run_id || hd.agent_run_id || '');
    if (acc.agentRunId && evRunId && evRunId !== acc.agentRunId) return;
    const source = String(hd.source || d.source || '');
    applyHistoryToolCalls(acc, parsed.raw, evRunId);
    // Only take assistant text AFTER the latest user/tool boundary (i.e. produced
    // in this run, not echoed history from previous turns).
    let lastBoundaryIdx = -1;
    for (let i = parsed.raw.length - 1; i >= 0; i--) {
      const role = parsed.raw[i]?.role;
      if (role && role !== 'assistant') { lastBoundaryIdx = i; break; }
    }
    let lastAssistant = null;
    for (let i = parsed.raw.length - 1; i > lastBoundaryIdx; i--) {
      const m = parsed.raw[i];
      if (m?.role === 'assistant' && m.agent_run_id !== undefined && evRunId && String(m.agent_run_id) !== evRunId) continue;
      if (m?.role === 'assistant') { lastAssistant = m; break; }
    }
    if (lastAssistant && source !== 'user_input') {
      const t = assistantTextOfMessage(lastAssistant);
      // If tool_calls exist for this turn and history assistant text is only
      // pre-tool narration, keep it (valid assistant message content).
      if (t) absorbHistoryText(acc, t, handlers);
    }
    return;
  }
  if (ev.event === 'tool_call') {
    const tc = nativeToolCallOf(d);
    if (!tc) return;
    // Never surface native control tools to the client (except run_mcp wrapper
    // which resolveToolCallView unwraps into its inner client tool name).
    const rawToolName = String(tc.nativeName || tc.name || '').trim();
    if (INTERNAL_NATIVE_TOOLS.has(rawToolName) || INTERNAL_NATIVE_TOOLS.has(tc.name)) {
      dbg('skip-internal-tool', { name: rawToolName, id: tc.id });
      return;
    }
    if (isRunMcpName(rawToolName) && (tc.name === 'unknown_tool' || INTERNAL_NATIVE_TOOLS.has(tc.name))) {
      // Incomplete run_mcp fragment: keep buffering raw fragments so later pieces
      // and history can recover the inner client tool name, but hold unknown IDs
      // from client exposure (final filter handles exposure).
      dbg('hold-unresolved-run_mcp', { id: tc.id, argsLen: (tc.rawArguments || '').length });
    }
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
      // minimax-m2.7 and some models embed <think>...</think> inside thought body.
      const split = pushThinkText(acc.thinkState, content);
      if (split.reasoning) {
        acc.reasoning += split.reasoning;
        handlers.onReasoning?.(split.reasoning);
      }
      if (split.content) absorbThoughtContent(acc, split.content, handlers);
    }
  }
}

function finalizeAccumulator(acc, handlers = {}) {
  flushPendingThoughtTags(acc, handlers);
  if (!acc.content && acc.historyText) acc.content = acc.historyText;
  return acc;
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

async function collectNative(res, acc = newAccumulator(), watchdog, earlyStop) {
  const dec = new SoloDecoder();
  const td = new TextDecoder();
  const reader = res.body.getReader();
  const consume = (events) => {
    for (const raw of events) {
      absorbEvent(acc, raw);
      if (!acc.error && !acc.toolCalls.length && earlyStop?.(acc)) {
        acc.earlyStoppedByLimit = true;
        return;
      }
    }
  };
  try {
    for (;;) {
      watchdog?.touch();
      const { done, value } = await reader.read();
      if (done) break;
      watchdog?.touch();
      consume(dec.push(td.decode(value, { stream: true })));
      if (acc.error || acc.earlyStoppedByLimit) break;
    }
    if (!acc.error && !acc.earlyStoppedByLimit) consume(dec.end());
  } catch (e) {
    if (watchdog?.timedOut) {
      acc.error = 'Trae upstream idle timeout during stream (no data received)';
      acc.errorCode = 504;
    } else {
      acc.error = e?.message ?? String(e);
      acc.errorCode = acc.errorCode ?? 0;
    }
  } finally {
    try { await reader.cancel(); } catch { /* ignore */ }
    watchdog?.clear();
  }
  finalizeAccumulator(acc);
  if (acc.toolCalls.length) acc.finish = 'tool_calls';
  return acc;
}

function streamBufferedResult({ id, model, created, includeUsage, acc, chat, finalize }) {
  const enc = new TextEncoder();
  const pieceSize = 48;
  return new ReadableStream({
    start(controller) {
      const send = (obj) => { try { controller.enqueue(enc.encode(`data: ${JSON.stringify(obj)}\n\n`)); } catch { /* ignore */ } };
      const chunk = (delta, finishReason) => send({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: delta || {}, finish_reason: finishReason ?? null }] });
      if (acc.reasoning) {
        for (let i = 0; i < acc.reasoning.length; i += 200) chunk({ reasoning_content: acc.reasoning.slice(i, i + 200) });
      }
      if (acc.content) {
        for (let i = 0; i < acc.content.length; i += pieceSize) chunk({ content: acc.content.slice(i, i + pieceSize) });
      }
      if (acc.toolCalls.length) {
        chunk({ tool_calls: acc.toolCalls.map((tc, i) => ({ index: i, id: tc.id, type: 'function', function: { name: tc.name, arguments: tc.arguments || '{}' } })) });
      }
      chunk({}, acc.finish || 'stop');
      if (includeUsage && acc.usage) send({ id, object: 'chat.completion.chunk', created, model, choices: [], usage: acc.usage });
      try { finalize?.(acc); } catch { /* ignore */ }
      try { controller.enqueue(enc.encode('data: [DONE]\n\n')); } catch { /* ignore */ }
      controller.close();
    },
  });
}

function streamNative(res, { id, model, created, includeUsage, acc, chat, finalize, watchdog }) {
  const decoder = new SoloDecoder();
  const td = new TextDecoder();
  const enc = new TextEncoder();
  let reader;
  let closed = false;
  let emittedToolCalls = false;
  const stops = readStopSequences(chat);
  const maxTokens = readMaxTokens(chat);
  const charLimit = maxTokens === undefined ? null : Math.max(8, Math.floor(maxTokens * 1.6));
  let deferredContent = '';
  let sentText = '';
  let sentChars = 0;
  let pendingFinish = null;

  const onTextDelta = (text, chunkFn) => {
    if (!text || pendingFinish) return;
    // Never stream raw tool-call markup tags to client while streaming.
    if (/<[｜|]DSML[｜|]|<\/?tool_call\b/i.test(deferredContent + text)) {
      deferredContent += text;
      // If markup is huge or stream ends, cleaned at finalize; do not emit raw tags.
      if (deferredContent.length > 20000) deferredContent = stripToolMarkupText(deferredContent);
      return;
    }
    if (stops.length || charLimit !== null) {
      deferredContent += text;
      let cut = -1;
      for (const s of stops) {
        const idx = deferredContent.indexOf(s);
        if (idx >= 0 && (cut < 0 || idx < cut)) cut = idx;
      }
      if (cut >= 0) {
        const sendPart = deferredContent.slice(0, cut);
        if (sendPart) {
          const capped = charLimit !== null ? sendPart.slice(0, Math.max(0, charLimit - sentChars)) : sendPart;
          chunkFn({ content: capped });
          sentChars += capped.length;
          sentText += capped;
        }
        deferredContent = '';
        pendingFinish = 'stop';
        return;
      }
      if (charLimit !== null && sentChars + deferredContent.length > charLimit) {
        const keep = Math.max(0, charLimit - sentChars);
        const sendPart = deferredContent.slice(0, keep);
        chunkFn({ content: sendPart });
        sentChars += sendPart.length;
        sentText += sendPart;
        deferredContent = '';
        pendingFinish = 'length';
        return;
      }
      // Flush safely except a suffix that might still complete a stop sequence.
      let hold = 0;
      for (const s of stops) {
        for (let k = 1; k < s.length && k <= deferredContent.length; k++) {
          if (deferredContent.endsWith(s.slice(0, k))) hold = Math.max(hold, k);
        }
      }
      if (deferredContent.length > hold) {
        const sendPart = deferredContent.slice(0, deferredContent.length - hold);
        deferredContent = deferredContent.slice(deferredContent.length - hold);
        chunkFn({ content: sendPart });
        sentChars += sendPart.length;
        sentText += sendPart;
      }
    } else {
      chunkFn({ content: text });
      sentText += text;
      sentChars += text.length;
    }
  };

  return new ReadableStream({
    async start(controller) {
      const send = (obj) => { if (!closed) { try { controller.enqueue(enc.encode(`data: ${JSON.stringify(obj)}\n\n`)); } catch { closed = true; } } };
      const sendDone = () => { if (!closed) { try { controller.enqueue(enc.encode('data: [DONE]\n\n')); } catch { closed = true; } } };
      const chunk = (delta, finishReason) => send({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: delta || {}, finish_reason: finishReason ?? null }] });
      const handlers = {
        onContent: (text) => onTextDelta(text, chunk),
        onHistoryText: (text) => {
          // Only stream what has not already been streamed via onContent.
          onTextDelta(text, chunk);
        },
        onReasoning: (text) => chunk({ reasoning_content: text }),
      };
      const emit = (events) => {
        for (const raw of events) {
          if (closed) return;
          watchdog?.touch();
          absorbEvent(acc, raw, handlers);
          if (acc.error) break;
        }
      };
      try {
        reader = res.getReader();
        for (;;) {
          watchdog?.touch();
          const { done, value } = await reader.read();
          if (done) break;
          if (closed) return;
          watchdog?.touch();
          emit(decoder.push(td.decode(value, { stream: true })));
          if (acc.error) break;
        }
        if (!acc.error && !closed) emit(decoder.end());
      } catch (e) {
        if (!closed) {
          if (watchdog?.timedOut) { acc.error = 'Trae upstream idle timeout (no response)'; acc.errorCode = 504; }
          else acc.error = e?.message ?? String(e);
        }
      } finally {
        watchdog?.clear();
      }
      if (!closed) {
        if (acc.error) {
          send({ error: { message: acc.error, type: [4008, 1005, 4011].includes(Number(acc.errorCode)) ? 'rate_limit_error' : 'api_error', code: acc.errorCode ?? null } });
        } else {
          finalizeAccumulator(acc, {
            onContent: (text) => onTextDelta(text, chunk),
            onHistoryText: (text) => onTextDelta(text, chunk),
            onReasoning: (text) => chunk({ reasoning_content: text }),
          });
          applyToolChoiceToResponse(acc, chat, normalizeTools(chat.tools));
          if (!pendingFinish && !acc.toolCalls.length) {
            let remaining = sentText.length < acc.content.length && acc.content.startsWith(sentText) ? acc.content.slice(sentText.length) : deferredContent;
            if (remaining && !/<[｜|]DSML[｜|]|<\/?tool_call\b/i.test(remaining)) {
              for (const s of stops) {
                const idx = remaining.indexOf(s);
                if (idx >= 0) {
                  remaining = remaining.slice(0, idx);
                  pendingFinish = 'stop';
                  break;
                }
              }
              if (!pendingFinish && charLimit !== null && sentChars + remaining.length > charLimit) {
                remaining = remaining.slice(0, Math.max(0, charLimit - sentChars));
                pendingFinish = 'length';
              }
              if (remaining) {
                chunk({ content: remaining });
                sentText += remaining;
              }
            }
          }
          deferredContent = '';
          if (acc.toolCalls.length) {
            const calls = acc.toolCalls.map((tc, i) => ({ index: i, id: tc.id, type: 'function', function: { name: tc.name, arguments: tc.arguments || '{}' } }));
            chunk({ tool_calls: calls });
            emittedToolCalls = true;
          }
          const finishReason = acc.toolCalls.length ? 'tool_calls' : (pendingFinish || 'stop');
          acc.content = sentText;
          acc.finish = finishReason;
          chunk({}, finishReason);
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
      models: Object.fromEntries(STATIC_MODELS.filter((m) => !m.disabled).map((m) => [m.id, { name: m.name, limit: { context: m.context || 116000, output: m.output || 16000 }, tool_call: true, reasoning: true, modalities: { input: m.images ? ['text', 'image'] : ['text'], output: ['text'] } }])),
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
          const modelMeta = STATIC_MODELS.find((m) => m.id === model);
          const choice = normalizeToolChoice(chat);
          const allClientTools = normalizeTools(chat.tools);
          const clientNames = new Set(allClientTools.map((t) => t.name));
          const effectiveTools = filterToolsForChoice(allClientTools, chat);
          const msgs = Array.isArray(chat.messages) ? chat.messages : [];
          const workspace = resolveWorkDir(chat, req, init);
          const imageInAllMsgs = msgs.some((m) => partImages(m?.content).length > 0);
          if (imageInAllMsgs && modelMeta?.images === false) {
            return jsonError(400, `Model ${model} does not support image inputs`);
          }
          const allStates = [...STATE.values()].filter((s) => s.model === model);
          const match = findCompatibleState(allStates, { chat, req, init, model });
          let state = match.state;
          const bucketKey = match.bucketKey;
          const fp = match.fingerprint;
          const msgsHashes = hashMessageList(msgs);
          // Tool requests are collected internally before emitting SSE so dynamic
          // tool-list changes and upstream routing errors can be retried safely
          // without ever sending a fatal non-200 error to Claude Code.
          const currentToolsSig = toolsSignature(effectiveTools);
          const needsCollectFirst = effectiveTools.length > 0 || choice !== 'auto' || disableParallel(chat) || readStopSequences(chat).length > 0 || (readMaxTokens(chat) ?? 999999) <= 1024 || choice === 'none';

          dbg('request', { model, stream: wantsStream, messages: msgs.length, tools: effectiveTools.length, choice: typeof choice === 'object' ? choice.name : choice, mode: match.mode, reason: match.reason, useCommit: match.mode === 'commit' });

          // Persistent state entry for this conversation branch. Exact retries or
          // divergent forks get their own branch slot so they never truncate or
          // overwrite an existing live conversation's historyIds/pending.
          let branchSlot = null;
          if (match.isNewBranch) {
            // Fresh branch object: never overwrite an existing branch's
            // historyIds/pending on an identical retry or a divergent fork.
            branchSlot = {
              model,
              bucketKey,
              sessionHeader: match.ident.sessionHeader,
              conversationId: '',
              historyIds: match.mode === 'retry' && state?.historyIds ? [...state.historyIds] : [],
              pending: new Map(),
              lastFingerprint: '',
              lastMsgCount: 0,
              msgHashes: [],
              lastAssistantText: '',
              lastToolCallIds: [],
              toolsSig: '',
              updatedAt: 0,
            };
          } else if (state) {
            branchSlot = state;
          } else {
            branchSlot = {
              model,
              bucketKey,
              sessionHeader: match.ident.sessionHeader,
              conversationId: '',
              historyIds: [],
              pending: new Map(),
              lastFingerprint: '',
              lastMsgCount: 0,
              msgHashes: [],
              lastAssistantText: '',
              lastToolCallIds: [],
              toolsSig: '',
              updatedAt: 0,
            };
          }

          // Keep a separate STATE slot keyed by conversationId for multi-branch
          // buckets; the primary pointer in STATE map is also indexed by branchSlot key.
          const slotKey = (st) => `s:${st.slotId}`;
          if (!branchSlot.slotId) branchSlot.slotId = randomUUID();
          const commitState = (acc, extra = {}) => {
            if (acc.error) {
              // Do not overwrite a healthy state's history/pending on failed runs.
              return;
            }
            const st = branchSlot;
            if (extra.freshConversation || !st.conversationId) st.historyIds = [];
            if (acc.conversationId) st.conversationId = acc.conversationId;
            else if (!st.conversationId) st.conversationId = randomHex24();
            if (acc.taskId) st.taskId = acc.taskId;
            if (acc.agentRunId) st.agentRunId = acc.agentRunId;
            for (const hid of acc.historyIds) if (!st.historyIds.includes(hid)) st.historyIds.push(hid);
            // Pending returned to client drives turn classification; upstreamPending
            // remembers any extra native tool calls we suppressed (e.g. parallel cap
            // or named-tool filtering) so they get explicitly closed on commit.
            const clientToolIds = new Set((acc.toolCalls || []).map((t) => t.id));
            if (extra.nativeToolCalls?.length || acc.rawToolCalls?.length) {
              const allNative = acc.rawToolCalls || extra.nativeToolCalls || [];
              st.upstreamPending = allNative.map((t) => ({
                ...t,
                returnedToClient: clientToolIds.has(t.id),
              }));
            } else {
              st.upstreamPending = (acc.toolCalls || []).map((t) => ({ ...t, returnedToClient: true }));
            }
            if (acc.toolCalls.length) {
              st.pending = new Map(acc.toolCalls.map((tc) => [tc.id, tc]));
            } else {
              st.pending = new Map();
            }
            st.lastAssistantText = acc.content || '';
            st.lastToolCallIds = acc.toolCalls.map((t) => t.id);
            if (Array.isArray(extra.usedTools)) {
              st.toolsSig = toolsSignature(extra.usedTools);
              st.toolsList = extra.usedTools.map((t) => t.name);
            }
            st.lastFingerprint = fp;
            st.lastMsgCount = msgs.length;
            st.msgHashes = msgsHashes;
            st.updatedAt = Date.now();
            STATE.delete(st.slotId);
            STATE.set(st.slotId, st);
            trimStates();
          };

          const executeCommit = async (stateToCommit, turnInfo, extraPromptHint = '') => {
            // Pure tool-result continuation: submit matched results AND explicitly
            // mark any skipped/unanswered pending tools as failed/skipped so upstream
            // never thinks they were interrupted and re-runs already-answered tools.
            const allOpen = (stateToCommit.upstreamPending?.length ? stateToCommit.upstreamPending : turnInfo.pending).map((p) => ({ ...p }));
            const answeredById = new Map(turnInfo.pendingToolResults.map((x) => [x.pending.id, x.tm]));
            const toolcallResults = allOpen.map((p) => buildCommitToolResult(
              { ...p, agentRunId: p.agentRunId || stateToCommit.agentRunId || '' },
              answeredById.get(p.id) || null,
              'skipped',
            ));
            const commitBody = {
              conversation_id: stateToCommit.conversationId,
              task_id: stateToCommit.taskId || '',
              user_id: String(session.uid || ''),
              toolcall_results: toolcallResults,
              extra_context: extraPromptHint ? { prompt: extraPromptHint } : null,
              request_seq: 1,
              queue_id: null,
              access_type: 0,
              is_remote_req: false,
            };
            dbg('commit-request', { conv: stateToCommit.conversationId, results: toolcallResults.map((r) => ({ id: r.toolcall_id, status: r.toolcall_status })) });
            const wd = new IdleWatchdog(idleTimeoutMs(), init?.signal);
            const posted = await postNative('commit_toolcall_result', commitBody, session, init?.signal, wd);
            if (posted.error) { wd.clear(); return posted; }
            // Committing consumed all pending calls on upstream.
            stateToCommit.pending = new Map();
            stateToCommit.upstreamPending = [];
            return posted;
          };

          const executeCreate = async (stateForHistory, modeOverride, extraDirective = '', toolsOverride) => {
            const toolsForBody = toolsOverride ?? effectiveTools;
            const useHistory = modeOverride === 'history' && stateForHistory && stateForHistory.historyIds.length > 0;
            const mode = modeOverride || (useHistory ? 'history' : 'transcript');
            const { prompt, imageUrls } = buildPrompt(chat, { hasHistory: useHistory, tools: toolsForBody, mode });
            const finalPrompt = extraDirective ? `${prompt}\n\n${extraDirective}` : prompt;
            let images = [];
            if (imageUrls.length) {
              try {
                images = await resolveImages(imageUrls);
              } catch (e) {
                return jsonError(400, `image input failed: ${e?.message ?? e}`);
              }
            }
            const conversationId = useHistory ? stateForHistory.conversationId : randomHex24();
            const historyIds = useHistory ? [...stateForHistory.historyIds] : [];
            if (!useHistory && stateForHistory) {
              // New native conversation on this branch: detach from old upstream history.
              stateForHistory.historyIds = [];
            }
            const body = nativeBody({
              session,
              chat,
              model,
              prompt: finalPrompt,
              tools: toolsForBody,
              historyIds,
              conversationId,
              sessionId: randomHex24(),
              requestSeq: 1,
              images,
              workspace,
            });
            dbg('native-request', { endpoint: 'create_agent_task', model, agent_type: body.agent_type, tools: toolsForBody.length, history: historyIds.length, promptChars: finalPrompt.length, workspace });
            const wd = new IdleWatchdog(idleTimeoutMs(), init?.signal);
            const posted = await postNative('create_agent_task', body, session, init?.signal, wd);
            if (posted.error) { wd.clear(); return posted; }
            return { ...posted, freshConversation: !useHistory };
          };

          const postProcess = (rawAcc, { isFinal = true } = {}) => {
            const acc = rawAcc;
            if (acc.error) return acc;
            // Snapshot native tool calls before parallel truncation / tool_choice
            // filtering so we can close skipped native calls on commit.
            // Translate upstream-facing tool names (e.g. reserved alias ct_ToolSearch)
            // back to exact client tool names before filtering by clientNames.
            // Keep nativeName/nativeId as the upstream names for commit_toolcall_result.
            for (const tc of acc.toolCalls) {
              const mapped = fromUpstreamToolName(tc.name, clientNames);
              const canonical = clientNames.has(mapped) ? mapped : matchClientToolName(mapped, allClientTools);
              if (canonical) tc.name = canonical;
            }
            acc.rawToolCalls = acc.toolCalls.map((tc) => ({ ...tc }));
            const allowMarkupRecovery = choice !== 'none';
            if (allowMarkupRecovery && (!acc.toolCalls.length || typeof choice === 'object')) {
              const markupCalls = extractToolCallsFromMarkup(acc.content || '', clientNames);
              if (markupCalls.length) {
                if (typeof choice === 'object') {
                  const wanted = markupCalls.filter((c) => c.name === choice.name);
                  if (wanted.length) {
                    acc.toolCalls = wanted.map((c, i) => ({ ...c, nativeId: '', nativeName: choice.name, index: i }));
                    acc.content = '';
                  }
                } else if (!acc.toolCalls.length) {
                  acc.toolCalls = markupCalls.map((c, i) => ({ ...c, nativeId: '', nativeName: c.name, index: i }));
                  acc.content = stripToolMarkupText(acc.content);
                }
              }
            }
            applyToolChoiceToResponse(acc, chat, allClientTools);
            applyOutputLimits(acc, chat);
            // When tool_calls exist and content was cleaned/only tool markup, avoid
            // echoing raw markup in message.content.
            if (acc.toolCalls.length && acc.content && /<tool_call|<[｜|]DSML[｜|]/i.test(acc.content)) {
              acc.content = stripToolMarkupText(acc.content);
            }
            if (acc.toolCalls.length) acc.finish = 'tool_calls';
            if (isFinal) finalizeAccumulator(acc);
            return acc;
          };

          let resultAcc = null;
          let lastStreamInfo = null;
          let usedToolsForState = effectiveTools;
          const toolSetChanged = !!branchSlot.toolsSig && branchSlot.toolsSig !== currentToolsSig;
          const dynamicToolsDirective = toolSetChanged
            ? `<dynamic_tools_update>\nThe client tool list has been updated and now includes newly loaded tools registered directly in your current function/tool list (under their exact names, e.g. mcp__...). Continue the user's task NOW by emitting native function/tool calls to the needed tools (do NOT merely describe in text that tools are loaded or about to be called). Do not re-run tool calls whose results are already present above.\n</dynamic_tools_update>`
            : '';

          if (match.mode === 'commit' && branchSlot.toolsSig === currentToolsSig) {
            // Try commit; if upstream lost state / rejected it, fall back to a fresh
            // transcript that still contains tool results + latest user intent.
            const committed = await executeCommit(branchSlot, match.turn);
            if (committed.error) {
              dbg('commit-failed-fallback-transcript', { status: committed.error.status, message: committed.error.message });
              const created = await executeCreate(null, 'transcript', '', effectiveTools);
              if (created.error) return jsonError(created.error.status, created.error.message, created.error.signIn);
              lastStreamInfo = { res: created.res, watchdog: created.watchdog, fresh: true, mode: 'transcript' };
              usedToolsForState = effectiveTools;
            } else {
              lastStreamInfo = { res: committed.res, watchdog: committed.watchdog, fresh: false, mode: 'commit' };
              usedToolsForState = effectiveTools;
            }
          } else {
            // Tool-set changes (ToolSearch loaded new tools, tools added/removed,
            // or tool_choice narrowed the list) must start a fresh create_agent_task
            // because upstream commit_toolcall_result cannot update registered tools.
            if (toolSetChanged || match.mode === 'commit') {
              branchSlot.historyIds = [];
              branchSlot.conversationId = '';
            }
            let createMode = (!toolSetChanged && match.mode !== 'commit' && (match.mode === 'history' || match.mode === 'create' || match.mode === 'same-count') && branchSlot.historyIds.length > 0)
              ? 'history'
              : 'transcript';
            if (match.mode === 'create' && !branchSlot.historyIds.length) createMode = 'create';
            const created = await executeCreate(branchSlot, createMode, dynamicToolsDirective, effectiveTools);
            if (created.error) return jsonError(created.error.status, created.error.message, created.error.signIn);
            lastStreamInfo = { res: created.res, watchdog: created.watchdog, fresh: !!created.freshConversation, mode: createMode };
            usedToolsForState = effectiveTools;
          }

          const id = `chatcmpl-${Date.now()}${Math.floor(Math.random() * 1000)}`;
          const created = Math.floor(Date.now() / 1000);
          const earlyCharLimit = readMaxTokens(chat) !== undefined ? Math.max(8, Math.floor(readMaxTokens(chat) * 1.6)) : null;
          const runFromRes = async (res, wd) => collectNative(res, newAccumulator(), wd, earlyCharLimit !== null && choice === 'auto'
            ? (a) => a.thoughtContent.length > earlyCharLimit
            : null);

          // Buffered path: required for tool_choice constraints (filter + retry +
          // JSON wrapping), parallel control, stop sequences, and small max_tokens.
          if (needsCollectFirst || !wantsStream) {
            resultAcc = await runFromRes(lastStreamInfo.res, lastStreamInfo.watchdog);
            let freshForRetry = lastStreamInfo.fresh;
            if (!resultAcc.error) {
              postProcess(resultAcc);
              // Retry up to 2 times for unmet required / named tool_choice when we
              // have not yet emitted anything to the client.
              for (let attempt = 0; attempt < 2 && !resultAcc.error; attempt++) {
                const ok = satisfiesToolChoice(resultAcc.toolCalls, resultAcc.content, chat, clientNames, allClientTools);
                if (ok) break;
                const prevText = resultAcc.content || (resultAcc.toolCalls[0] ? `Wrong tool attempted: ${resultAcc.toolCalls[0].name}` : '');
                const hardDirective = typeof choice === 'object'
                  ? `<critical_tool_call_requirement attempt="${attempt + 2}">\nYour previous response did not satisfy the caller's mandatory tool constraint (it returned: ${JSON.stringify(prevText.slice(0, 300))}).\nYou MUST respond with a native function/tool call to client tool "${choice.name}" using exact name="${choice.name}" and valid JSON arguments matching its schema. Do NOT call Bash or any other tool. Do NOT output plain text.\n</critical_tool_call_requirement>`
                  : `<critical_tool_call_requirement attempt="${attempt + 2}">\nYour previous response returned plain text instead of a tool call. You MUST call at least one of the provided client tools directly via a native function/tool call using its exact name from your tool list immediately. Never answer with plain text only.\n</critical_tool_call_requirement>`;
                // Retry in a fresh conversation from full client transcript + prior wrong attempt.
                const retryChat = {
                  ...chat,
                  messages: [...msgs, { role: 'assistant', content: prevText || '(wrong output)' }, { role: 'user', content: 'Ignore your previous non-compliant attempt. Follow the tool_choice requirement strictly now.' }],
                };
                const savedMsgs = chat.messages;
                chat.messages = retryChat.messages;
                const retried = await executeCreate(null, 'transcript', hardDirective, effectiveTools);
                chat.messages = savedMsgs;
                if (retried.error) break;
                resultAcc = await runFromRes(retried.res, retried.watchdog);
                freshForRetry = true;
                if (!resultAcc.error) postProcess(resultAcc);
              }
            }
            // Recovery for upstream tool-name routing failures (e.g. "consecutive
            // invalid tool call 5 times" or "not available in given tool list"):
            // never leak these as HTTP errors to Claude Code; retry once on a clean
            // native conversation with the full current tool list, and fall back
            // to a graceful stop message if it still fails.
            if (isToolRoutingError(resultAcc) && effectiveTools.length > 0) {
              dbg('tool-routing-retry', { message: resultAcc.error });
              const routingDirective = `<tool_routing_recovery>\nThe previous attempt failed because a tool name could not be matched in the current upstream session. This is a brand new session with the full current tool list registered. Call tools DIRECTLY using their exact function names as listed in your current tool list (do not invent names, do not add mcp_client_ prefixes, and do not retry any tool whose result already appears in the transcript). Complete the user's task now.\n</tool_routing_recovery>`;
              const recovered = await executeCreate(null, 'transcript', routingDirective, allClientTools.length ? allClientTools : effectiveTools);
              if (!recovered.error) {
                const retryAcc = await runFromRes(recovered.res, recovered.watchdog);
                if (!retryAcc.error) {
                  postProcess(retryAcc);
                  if (!isToolRoutingError(retryAcc)) {
                    resultAcc = retryAcc;
                    freshForRetry = true;
                    usedToolsForState = allClientTools.length ? allClientTools : effectiveTools;
                  }
                }
              }
              if (isToolRoutingError(resultAcc)) {
                resultAcc = {
                  ...newAccumulator(),
                  content: buildToolRoutingFallbackText(),
                  reasoning: '',
                  toolCalls: [],
                  finish: 'stop',
                };
                freshForRetry = false;
              }
            }
            if (resultAcc.error) {
              branchSlot.pending = new Map();
              dbg('nonstream-error', { code: resultAcc.errorCode, message: resultAcc.error });
              return jsonError(traeErrorStatus(resultAcc.errorCode), resultAcc.error, undefined, resultAcc.errorCode);
            }
            commitState(resultAcc, { freshConversation: freshForRetry, usedTools: usedToolsForState });

            if (!wantsStream) {
              const message = { role: 'assistant', content: resultAcc.toolCalls.length ? (resultAcc.content || null) : resultAcc.content };
              if (resultAcc.reasoning) message.reasoning_content = resultAcc.reasoning;
              if (resultAcc.toolCalls.length) {
                message.tool_calls = resultAcc.toolCalls.map((tc) => ({ id: tc.id, type: 'function', function: { name: tc.name, arguments: tc.arguments || '{}' } }));
              }
              return new Response(JSON.stringify({
                id,
                object: 'chat.completion',
                created,
                model,
                choices: [{ index: 0, message, finish_reason: resultAcc.finish || 'stop' }],
                ...(resultAcc.usage ? { usage: resultAcc.usage } : {}),
              }), { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8' } });
            }
            return new Response(streamBufferedResult({
              id,
              model,
              created,
              includeUsage,
              acc: resultAcc,
              chat,
            }), { status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store' } });
          }

          // Live streaming path (auto tool_choice, no stop sequences, normal max_tokens).
          const peeked = await peekNative(lastStreamInfo.res, lastStreamInfo.watchdog);
          if (peeked.error) {
            dbg('stream-open-error', { code: peeked.error.code, message: peeked.error.message });
            return jsonError(traeErrorStatus(peeked.error.code), peeked.error.message, undefined, peeked.error.code);
          }
          const acc2 = newAccumulator();
          const finalize = (finishedAcc) => {
            // Reconstruct what is actually sent to client (after filtering internal
            // names / parallel limits) before recording pending.
            const viewAcc = {
              ...finishedAcc,
              content: finishedAcc.content || '',
              toolCalls: filterClientView(finishedAcc.toolCalls, clientNames),
              rawToolCalls: [...finishedAcc.toolCalls],
            };
            commitState(viewAcc, { freshConversation: lastStreamInfo.fresh });
          };
          return new Response(streamNative(peeked.body, { id, model, created, includeUsage, acc: acc2, chat, finalize, watchdog: lastStreamInfo.watchdog }), { status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store' } });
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

function filterClientView(toolCalls, names) {
  return (toolCalls || []).filter((t) => names.has(t.name));
}

function matchClientToolName(name, allClientTools) {
  if (!name || !allClientTools?.length) return null;
  const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const target = norm(name);
  if (!target) return null;
  const exact = allClientTools.filter((t) => norm(t.name) === target);
  if (exact.length === 1) return exact[0].name;
  // Strip legacy mcp_client_ wrapper noise and retry unique match
  const stripped = norm(name.replace(/^mcp_client_/, ''));
  const bySuffix = allClientTools.filter((t) => norm(t.name) === stripped);
  return bySuffix.length === 1 ? bySuffix[0].name : null;
}

// Plain namespace object (not a plugin function / no .server) so magpie's
// plugin host ignores it when iterating exported plugin factories.
export const __testing = {
  newAccumulator,
  absorbEvent,
  finalizeAccumulator,
  collectNative,
  nativeToolCallOf,
  mergeToolArguments,
  resolveToolCallView,
  nativeBody,
  buildPrompt,
  resolveWorkDir,
  normalizeToolChoice,
  magpieTraeTokens,
  normalizeExpiry,
};
