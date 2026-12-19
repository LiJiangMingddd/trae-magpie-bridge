import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { decryptBody } from './lib/crypto.mjs';
import { buildTools, resolveTraeToolCall } from './lib/tools.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.BRIDGE_PORT || 8787);
const UPSTREAM_HOST = 'a0ai.marscode.cn';

const AGENT_CONFIG_FILE = path.join(process.env.USERPROFILE || process.env.HOME || __dirname, '.trae-magpie-bridge', 'config.json');
function loadAgentConfig() {
  try {
    if (fs.existsSync(AGENT_CONFIG_FILE)) return JSON.parse(fs.readFileSync(AGENT_CONFIG_FILE, 'utf8'));
  } catch (e) {
    console.error('agent config load failed:', e.message);
  }
  return {};
}
const agentConfig = loadAgentConfig();
const MAGPIE_BASE = (process.env.MAGPIE_BASE || agentConfig.baseURL || 'http://127.0.0.1:3425/v1').replace(/\/+$/, '');
const MAGPIE_KEY = process.env.MAGPIE_KEY || agentConfig.apiKey || 'magpie';
const MAGPIE_MODEL = process.env.MAGPIE_MODEL || agentConfig.model || 'group/all-deepseek-v4.1-flash';
const CONTEXT_WINDOW = Number(process.env.TRAE_IDEA_CONTEXT_WINDOW || agentConfig.contextWindow || 1000000);
const EFFORT_LEVELS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const AGENT_EFFORT = (() => {
  const v = String(process.env.TRAE_AGENT_EFFORT || agentConfig.agentEffort || 'high').trim().toLowerCase();
  return EFFORT_LEVELS.has(v) ? v : 'high';
})();
function resolveTurnEffort(text) {
  const s = String(text || '');
  const m = s.match(/\[effort:(none|minimal|low|medium|high|xhigh|max)\]|\/effort\s+(none|minimal|low|medium|high|xhigh|max)/i);
  if (m) return (m[1] || m[2]).toLowerCase();
  if (/ultrathink|think harder|think hard|深入思考|仔细思考|深度思考|深入分析|仔细分析/i.test(s)) return 'max';
  if (/简单回答|简要回答|简短回答|直接回答|一句话回答|low effort|quick answer|be brief/i.test(s)) return 'low';
  return AGENT_EFFORT;
}

const AGENT_TYPE = 'builder_with_mcp_v3';
const AGENT_ID = 'builder_with_mcp_v3';
const AGENT_NAME = 'Builder with MCP';

const DATA_DIR = path.join(__dirname, 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const HOME_DIR = path.join(process.env.USERPROFILE || process.env.HOME || __dirname, '.trae-magpie-bridge');
const IDEA_SESSION_FILE = path.join(HOME_DIR, 'idea-session.json');
const LOG_DIR = path.join(__dirname, 'logs', 'exchanges');
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(HOME_DIR, { recursive: true });
fs.mkdirSync(LOG_DIR, { recursive: true });

let lastSessionSave = 0;
function captureIdeaSession(headers) {
  try {
    const token = headers['x-ide-token'];
    if (!token) return;
    let prev = {};
    try {
      if (fs.existsSync(IDEA_SESSION_FILE)) prev = JSON.parse(fs.readFileSync(IDEA_SESSION_FILE, 'utf8'));
    } catch {}
    const now = Date.now();
    if (prev.token === token && now - lastSessionSave < 60000) return;
    const next = {
      token,
      deviceId: headers['x-device-id'] || prev.deviceId || '0',
      appId: headers['x-app-id'] || prev.appId || 'a4c6c500-6846-45b6-94f6-1b231eb53742',
      appVersion: headers['x-app-version'] || prev.appVersion || 'default',
      ideVersion: headers['x-ide-version'] || prev.ideVersion || '1.7.0.6',
      ideVersionCode: headers['x-ide-version-code'] || prev.ideVersionCode || '1007000006',
      appVersionCode: headers['x-app-version-code'] || prev.appVersionCode || '1007000006',
      pluginChannel: headers['x-plugin-channel'] || prev.pluginChannel || 'jetbrain',
      ideVersionType: headers['x-ide-version-type'] || prev.ideVersionType || 'stable',
      trafficType: headers['request-traffic-type'] || prev.trafficType || 'prod',
      updatedAt: now,
    };
    fs.writeFileSync(IDEA_SESSION_FILE, JSON.stringify(next, null, 1));
    lastSessionSave = now;
  } catch (e) {
    console.error('capture idea session failed:', e.message);
  }
}

const modelConfigTemplate = JSON.parse(fs.readFileSync(path.join(__dirname, 'templates', 'model_config.json'), 'utf8'));

let state = { conversations: {}, tasks: {} };
try {
  if (fs.existsSync(STATE_FILE)) state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  if (!state.conversations) state.conversations = {};
  if (!state.tasks) state.tasks = {};
} catch (e) {
  console.error('state load failed:', e.message);
}
function saveState() {
  fs.writeFileSync(STATE_FILE, JSON.stringify(state));
}

function parseJsonSafe(s, fallback = {}) {
  if (s && typeof s === 'object') return s;
  try {
    return JSON.parse(s);
  } catch {
    return fallback;
  }
}

function ideaAuthHeaders(reqHeaders) {
  const headers = { 'content-type': 'application/json', accept: 'application/json' };
  for (const k of ['x-ide-token', 'x-app-id', 'x-app-version', 'x-ide-version', 'x-ide-version-code', 'x-app-version-code', 'x-plugin-channel', 'x-device-id', 'x-ide-version-type', 'request-traffic-type', 'user-agent']) {
    if (reqHeaders && reqHeaders[k]) headers[k] = reqHeaders[k];
  }
  if (!headers['x-ide-token']) {
    try {
      const s = JSON.parse(fs.readFileSync(IDEA_SESSION_FILE, 'utf8'));
      if (s && s.token) {
        headers['x-ide-token'] = s.token;
        headers['x-app-id'] ||= s.appId;
        headers['x-app-version'] ||= s.appVersion;
        headers['x-ide-version'] ||= s.ideVersion;
        headers['x-ide-version-code'] ||= s.ideVersionCode;
        headers['x-app-version-code'] ||= s.appVersionCode;
        headers['x-plugin-channel'] ||= s.pluginChannel;
        headers['x-device-id'] ||= s.deviceId;
        headers['x-ide-version-type'] ||= s.ideVersionType;
        headers['request-traffic-type'] ||= s.trafficType;
      }
    } catch {}
  }
  if (!headers['x-ide-token']) {
    try {
      const authFile = path.join(process.env.USERPROFILE || process.env.HOME || '', '.config', 'magpie', 'plugin-auth.json');
      const auth = JSON.parse(fs.readFileSync(authFile, 'utf8'));
      const entry = Object.entries(auth).find(([k, v]) => /^trae-cn#/.test(k) && v && v.access);
      if (entry) headers['x-ide-token'] = entry[1].access;
    } catch {}
  }
  headers['x-app-id'] ||= 'a4c6c500-6846-45b6-94f6-1b231eb53742';
  headers['x-app-version'] ||= 'default';
  headers['x-ide-version'] ||= '1.7.0.10';
  headers['x-ide-version-code'] ||= '1007000010';
  headers['x-app-version-code'] ||= '1007000010';
  headers['x-plugin-channel'] ||= 'jetbrain';
  headers['x-device-id'] ||= '0';
  headers['x-ide-version-type'] ||= 'stable';
  headers['request-traffic-type'] ||= 'prod';
  headers['user-agent'] ||= 'TraeClient/TTNet';
  return headers;
}

async function resolveIdeaImageDataUrl(imageId, reqHeaders) {
  if (!imageId || typeof imageId !== 'string') return null;
  if (/^data:image\//i.test(imageId)) return imageId;
  if (/^https?:\/\//i.test(imageId)) {
    const ir = await fetch(imageId);
    if (!ir.ok) throw new Error(`image download HTTP ${ir.status}`);
    const buf = Buffer.from(await ir.arrayBuffer());
    const ct = (ir.headers.get('content-type') || 'image/png').split(';')[0].trim() || 'image/png';
    return `data:${ct};base64,${buf.toString('base64')}`;
  }
  const headers = ideaAuthHeaders(reqHeaders);
  const r = await fetch(`https://${UPSTREAM_HOST}/api/ide/v1/get_resource_url`, { method: 'POST', headers, body: JSON.stringify({ uri_list: [imageId] }) });
  if (!r.ok) throw new Error(`get_resource_url HTTP ${r.status}`);
  const j = await r.json();
  const url = j && j.url_map && j.url_map[imageId];
  if (!url) throw new Error('get_resource_url returned no url');
  const ir = await fetch(url);
  if (!ir.ok) throw new Error(`image download HTTP ${ir.status}`);
  const buf = Buffer.from(await ir.arrayBuffer());
  const ct = (ir.headers.get('content-type') || 'image/png').split(';')[0].trim() || 'image/png';
  return `data:${ct};base64,${buf.toString('base64')}`;
}

function buildSystemPrompt(task) {
  const ws = task.workspaceFolder || '';
  return [
    `You are ${AGENT_NAME}, an autonomous AI coding agent running inside IntelliJ IDEA on Windows via the TRAE plugin.`,
    ws ? `Workspace folder: ${ws}` : '',
    `Current date: ${new Date().toISOString().slice(0, 10)}`,
    '',
    'You interact with the user\'s machine through the provided tools:',
    '- Use LS, Glob, Grep and Read to explore the codebase before answering or editing.',
    '- Use Edit, MultiEdit and Write to modify files. Always read a file before editing it and prefer minimal, targeted changes.',
    '- Use Shell or RunCommand to run builds, tests, git or other commands. Prefer non-interactive commands and specify a timeout when useful.',
    '- Use TodoWrite / update_plan to track multi-step work.',
    '- Use run_mcp or the mcp__* tools to call the user\'s configured MCP servers when relevant.',
    '- Use WebSearch / WebFetch when up-to-date external information is needed.',
    '',
    'Rules:',
    '- Paths may be absolute Windows paths or relative to the workspace folder.',
    '- Do not claim you changed or ran something unless you actually called the tool and saw the result.',
    '- When a tool fails, inspect the error and adapt.',
    '- Reply in the same language as the user\'s latest message.',
    '- When the task is done, give a concise summary of what you did and any remaining issues.',
  ]
    .filter(Boolean)
    .join('\n');
}

function toMagpieMessages(task, conv) {
  const out = [{ role: 'system', content: buildSystemPrompt(task) }];
  for (const m of conv.messages) {
    if (m.role === 'user') out.push({ role: 'user', content: m.content });
    else if (m.role === 'assistant') {
      const msg = { role: 'assistant', content: m.content || '' };
      if (m.tool_calls && m.tool_calls.length) {
        msg.tool_calls = m.tool_calls.map((tc) => ({ id: tc.id, type: 'function', function: { name: tc.function.name, arguments: tc.function.arguments } }));
      }
      if (m.reasoning_content) msg.reasoning_content = m.reasoning_content;
      out.push(msg);
    } else if (m.role === 'tool') {
      out.push({ role: 'tool', tool_call_id: m.tool_call_id, content: m.content || '' });
    }
  }
  return out;
}

async function callMagpieStream(messages, tools, handlers, effort) {
  const body = {
    model: MAGPIE_MODEL,
    messages,
    stream: true,
    stream_options: { include_usage: true },
  };
  if (effort && EFFORT_LEVELS.has(effort)) body.reasoning_effort = effort;
  if (tools && tools.length) {
    body.tools = tools;
    body.tool_choice = 'auto';
  }
  const resp = await fetch(`${MAGPIE_BASE}/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${MAGPIE_KEY}`,
      'x-magpie-caller-agent': 'trae-idea',
      'x-magpie-caller-name': encodeURIComponent('Trae (JetBrains IDEA)'),
    },
    body: JSON.stringify(body),
  });
  if (!resp.ok) {
    const t = await resp.text().catch(() => '');
    throw new Error(`magpie ${resp.status}: ${t.slice(0, 500)}`);
  }
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let content = '';
  let reasoning = '';
  let finishReason = null;
  let usage = null;
  const toolCalls = new Map();
  let done = false;
  while (!done) {
    const { value, done: rd } = await reader.read();
    if (rd) break;
    buf += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') {
        done = true;
        break;
      }
      let j;
      try {
        j = JSON.parse(data);
      } catch {
        continue;
      }
      if (j.usage) usage = j.usage;
      const ch = j.choices && j.choices[0];
      if (!ch) continue;
      const d = ch.delta || {};
      if (typeof d.reasoning_content === 'string' && d.reasoning_content.length) {
        reasoning += d.reasoning_content;
        if (handlers.onReasoning) handlers.onReasoning(d.reasoning_content);
      }
      if (typeof d.content === 'string' && d.content.length) {
        content += d.content;
        if (handlers.onContent) handlers.onContent(d.content);
      }
      if (Array.isArray(d.tool_calls)) {
        for (const tc of d.tool_calls) {
          const k = tc.index ?? toolCalls.size;
          let cur = toolCalls.get(k);
          if (!cur) {
            cur = { id: tc.id || 'call_' + crypto.randomBytes(12).toString('hex'), name: '', arguments: '' };
            toolCalls.set(k, cur);
          }
          if (tc.id) cur.id = tc.id;
          if (tc.function && tc.function.name) cur.name += tc.function.name;
          if (tc.function && typeof tc.function.arguments === 'string') cur.arguments += tc.function.arguments;
        }
      }
      if (ch.finish_reason) finishReason = ch.finish_reason;
    }
  }
  return {
    content,
    reasoning,
    toolCalls: [...toolCalls.entries()].sort((a, b) => a[0] - b[0]).map((e) => e[1]),
    usage,
    finishReason,
  };
}

function createSse(res) {
  let id = 0;
  let text = '';
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  if (res.flushHeaders) res.flushHeaders();
  return {
    send(event, data) {
      id++;
      const frame = `id:${id}\nevent:${event}\ndata:${JSON.stringify(data)}\n\n`;
      text += frame;
      if (!res.writableEnded) res.write(frame);
    },
    text() {
      return text;
    },
    end() {
      if (!res.writableEnded) res.end();
    },
  };
}

function rawTextContent(text) {
  return [{ type: 'text', text: text || '', image_url: null, cache_control: null, video_url: null, tool_name: null }];
}
function rawUserMessage(text) {
  return { role: 'user', content: rawTextContent(text), name: null, tool_call_id: null, tool_calls: null, extra_info: null };
}
function rawAssistantMessage(text, reasoning, toolCalls) {
  return {
    role: 'assistant',
    content: rawTextContent(text || ''),
    name: null,
    tool_call_id: null,
    tool_calls: (toolCalls || []).map((tc, i) => ({
      index: i,
      id: tc.id,
      type: 'function',
      function_call: { name: tc.name, arguments: tc.arguments, partial_arguments: null, namespace: null },
    })),
    extra_info: {
      model: MAGPIE_MODEL,
      model_name: MAGPIE_MODEL,
      version: 1,
      content: JSON.stringify({ reasoning_content: reasoning || '' }),
      input_token: 0,
      expire_time: Date.now() + 86400000,
    },
  };
}
function rawToolMessage(toolcallId, text) {
  return { role: 'tool', content: rawTextContent(text), name: null, tool_call_id: toolcallId, tool_calls: null, extra_info: null };
}

function makeHistoryEvent(task, rawMessages, opts = {}) {
  const now = Math.floor(Date.now() / 1000);
  const hd = {
    history_id: crypto.randomBytes(12).toString('hex'),
    conversation_id: task.conversationId || '',
    session_id: task.sessionId || '',
    task_id: task.taskId || '',
    agent_run_id: task.agentRunId || '',
    messages: JSON.stringify({ raw_messages: rawMessages, mode: 'FunctionCall' }),
    token_usage: opts.tokenUsage || 0,
    summary: '',
    created_at: now,
    updated_at: now,
    source: opts.source || 'llm_default',
    agent_type: AGENT_TYPE,
    item_summary: '',
    item_token_usage: opts.itemTokenUsage || 0,
    history_source: 'server',
    summarized_above: false,
    micro_compacted: false,
    update_history_id: opts.updateHistoryId || null,
    parent_run_id: '',
    micro_compact_strategy: '',
    extra_info: JSON.stringify({
      agent_id: AGENT_ID,
      config_name: task.configName || '',
      workspace_folder: task.workspaceFolder || '',
      workspace_path: task.workspaceFolder || '',
    }),
  };
  return {
    agent_type: AGENT_TYPE,
    agent_id: AGENT_ID,
    agent_name: AGENT_NAME,
    agent_run_id: task.agentRunId,
    parent_agent_run_id: null,
    history_data: hd,
  };
}

function thoughtEvent(task, { reasoning = '', thought = '' }) {
  return {
    agent_type: AGENT_TYPE,
    agent_id: AGENT_ID,
    agent_name: AGENT_NAME,
    agent_run_id: task.agentRunId,
    parent_agent_run_id: null,
    first_data: false,
    reasoning_content: reasoning,
    thought,
  };
}

function usageEvent(usage) {
  const u = usage || {};
  const prompt = u.prompt_tokens || 0;
  const completion = u.completion_tokens || 0;
  const total = u.total_tokens || prompt + completion;
  const details = u.prompt_tokens_details || {};
  const cdetails = u.completion_tokens_details || {};
  return {
    name: '',
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: total,
    cache_creation_input_tokens: details.cache_write_tokens || 0,
    cache_read_input_tokens: details.cached_tokens || 0,
    reasoning_tokens: cdetails.reasoning_tokens || 0,
    prompt_tokens_total: 0,
    completion_tokens_total: 0,
    total_tokens_total: 0,
    cache_creation_input_tokens_total: 0,
    cache_read_input_tokens_total: 0,
    reasoning_tokens_total: 0,
    cluster: 'normal_context',
  };
}

function timingCostEvent(task, ms, firstTokenMs) {
  return {
    config_name: task.configName || '',
    gateway_preprocess_timing: 0,
    gateway_server_processing_time: ms,
    agent_middleware_timing: 0,
    agent_preprocess_timing: 0,
    agent_postprocess_timing: 0,
    name: 'llm_raw_chat_v2',
    preprocess_timing: 0,
    postprocess_timing: 0,
    queue_timing: 0,
    platform_first_token_timing: firstTokenMs || 0,
    account_type: '',
    is_retry: false,
    middleware_processing_time: 0,
    server_processing_time: ms,
    first_sse_event_time: firstTokenMs || 0,
    preprocessing_detail: {},
    platform_detail: {},
    post_processing_detail: {},
    provider_model_name: MAGPIE_MODEL,
  };
}

function turnCompletion(task, done) {
  return {
    agent_type: AGENT_TYPE,
    agent_id: AGENT_ID,
    agent_name: AGENT_NAME,
    agent_run_id: task.agentRunId,
    parent_agent_run_id: null,
    task_completion: !!done,
  };
}

async function runAgentTurn({ task, conv, sse }) {
  const { tools, mcpMap } = buildTools(task.mcpToolList || []);
  const messages = toMagpieMessages(task, conv);
  const start = Date.now();
  let firstToken = 0;
  sse.send('metadata', {
    model: '',
    session_id: task.sessionId || '',
    prompt_completion_id: 0,
    ab_versions: null,
    app_version: '',
    ide_version: null,
    ide_version_type: null,
    prompt_cache_pool_record: null,
  });
  sse.send('timing_cost', timingCostEvent(task, 0, 0));
  let result;
  try {
    result = await callMagpieStream(messages, tools, {
      onReasoning(chunk) {
        if (!firstToken) firstToken = Date.now() - start;
        sse.send('thought', thoughtEvent(task, { reasoning: chunk }));
      },
      onContent(chunk) {
        if (!firstToken) firstToken = Date.now() - start;
        sse.send('thought', thoughtEvent(task, { thought: chunk }));
      },
    }, task.effort || AGENT_EFFORT);
  } catch (e) {
    console.error('magpie error:', e.message);
    sse.send('thought', thoughtEvent(task, { thought: `\n\n[Magpie 网关错误] ${e.message}` }));
    sse.send('required_context', { contexts: ['pending_message'] });
    sse.send('agent_status', { agents: [{ agent_run_id: task.agentRunId, status: 'completed', run_mode: 'foreground' }] });
    sse.send('turn_completion', turnCompletion(task, true));
    return;
  }
  const ms = Date.now() - start;
  const usage = usageEvent(result.usage);
  if (result.toolCalls.length) {
    conv.messages.push({
      role: 'assistant',
      content: result.content || '',
      reasoning_content: result.reasoning || undefined,
      tool_calls: result.toolCalls.map((tc) => ({ id: tc.id, type: 'function', function: { name: tc.name, arguments: tc.arguments } })),
    });
    for (const tc of result.toolCalls) {
      const mapped = resolveTraeToolCall(tc.name, tc.arguments, mcpMap);
      sse.send('tool_call', {
        agent_type: AGENT_TYPE,
        agent_id: AGENT_ID,
        agent_name: AGENT_NAME,
        agent_run_id: task.agentRunId,
        parent_agent_run_id: null,
        first_data: false,
        toolcall_id: tc.id,
        tool_name: mapped.tool_name,
        arguments: mapped.arguments,
        require_local_execution: true,
        extra: null,
      });
    }
    sse.send('token_usage', usage);
    sse.send('history', makeHistoryEvent(task, [rawAssistantMessage(result.content, result.reasoning, result.toolCalls)], { source: 'llm_default', tokenUsage: usage.total_tokens, itemTokenUsage: usage.completion_tokens }));
    sse.send('required_context', { contexts: ['pending_message'] });
    sse.send('agent_status', { agents: [{ agent_run_id: task.agentRunId, status: 'running', run_mode: 'foreground' }] });
    sse.send('turn_completion', turnCompletion(task, false));
  } else {
    conv.messages.push({ role: 'assistant', content: result.content || '', reasoning_content: result.reasoning || undefined });
    sse.send('token_usage', usage);
    sse.send('history', makeHistoryEvent(task, [rawAssistantMessage(result.content, result.reasoning, [])], { source: 'llm_default', tokenUsage: usage.total_tokens, itemTokenUsage: usage.completion_tokens }));
    sse.send('required_context', { contexts: ['pending_message'] });
    sse.send('agent_status', { agents: [{ agent_run_id: task.agentRunId, status: 'completed', run_mode: 'foreground' }] });
    sse.send('turn_completion', turnCompletion(task, true));
  }
  task.lastTurnAt = Date.now();
  task.lastTurnMs = ms;
  saveState();
}

async function handleCreate(req, res, dec, exchangeId) {
  const taskId = crypto.randomUUID();
  const agentRunId = crypto.randomUUID();
  const vars = parseJsonSafe(dec.render_context && dec.render_context.variables, {});
  const convId = dec.conversation_id || crypto.randomUUID();
  if (!state.conversations[convId]) state.conversations[convId] = { messages: [], createdAt: Date.now() };
  const conv = state.conversations[convId];
  const inputParts = dec.user_input && dec.user_input.messages ? dec.user_input.messages : [];
  const userText = inputParts
    .filter((m) => !m || !m.type || m.type === 'text')
    .map((m) => m.text_content || m.text || '')
    .filter(Boolean)
    .join('\n');
  const imageParts = inputParts.filter((m) => m && (m.type === 'image' || m.type === 'attachment'));
  const imageBlocks = [];
  for (const p of imageParts) {
    const imageId = p.image_id || p.tos_oid || p.uri || p.imageId;
    if (!imageId) continue;
    try {
      const dataUrl = await resolveIdeaImageDataUrl(imageId, req.headers);
      if (dataUrl) imageBlocks.push({ type: 'image_url', image_url: { url: dataUrl } });
    } catch (e) {
      console.error(`[${exchangeId}] image resolve failed (${p.type || 'image'} ${imageId}): ${e.message}`);
    }
  }
  const userContent = imageBlocks.length ? [...(userText ? [{ type: 'text', text: userText }] : []), ...imageBlocks] : userText;
  const inputId = dec.user_input && dec.user_input.id;
  if (!conv.lastInputId || conv.lastInputId !== inputId) {
    conv.messages.push({ role: 'user', content: userContent });
    conv.lastInputId = inputId;
  }
  const task = {
    taskId,
    agentRunId,
    conversationId: convId,
    sessionId: dec.session_id || '',
    userId: dec.user_id || '',
    agentType: dec.agent_type || AGENT_TYPE,
    configName: dec.config_name || 'qwen-3.6-plus',
    modelName: dec.model_name || dec.config_name || '',
    workspaceFolder: vars.workspace_folder || vars.workspace_path || '',
    mcpToolList: dec.mcp_tool_list || [],
    effort: resolveTurnEffort(userText),
    createdAt: Date.now(),
  };
  state.tasks[taskId] = task;
  saveState();
  console.log(`[${exchangeId}] create_agent_task task=${taskId} conv=${convId} effort=${task.effort} images=${imageBlocks.length} user=${JSON.stringify(userText.slice(0, 80))} mcp=${(dec.mcp_tool_list || []).length}`);
  const sse = createSse(res);
  sse.send('task_created', { task_id: taskId, agent_run_id: agentRunId });
  const mc = JSON.parse(JSON.stringify(modelConfigTemplate));
  mc.config_name = task.configName;
  mc.model_name = task.modelName || task.configName;
  mc.prompt_max_tokens = Math.max(0, CONTEXT_WINDOW - (Number(mc.max_tokens) || 0));
  sse.send('model_config', mc);
  sse.send('tool_cache_data', { agent_id: AGENT_ID, groups: [] });
  sse.send('agent_status', { agents: [{ agent_run_id: agentRunId, status: 'running', run_mode: 'foreground' }] });
  sse.send('context_usage', { items: [], environment_context_used: true });
  sse.send('history', makeHistoryEvent(task, [rawUserMessage(userText || (imageBlocks.length ? '[图片]' : ''))], { source: 'user_input', itemTokenUsage: 0 }));
  await runAgentTurn({ task, conv, sse });
  sse.end();
  saveExchangeFiles(exchangeId, req, dec, sse.text());
}

async function handleCommit(req, res, dec, exchangeId) {
  const task = state.tasks[dec.task_id];
  const sse = createSse(res);
  if (!task) {
    console.error(`[${exchangeId}] commit_toolcall_result for unknown task ${dec.task_id}`);
    sse.send('thought', thoughtEvent({ agentRunId: crypto.randomUUID() }, { thought: '\n\n[Magpie bridge] 任务状态已丢失（桥接服务可能重启过），请重新发送消息。' }));
    sse.send('agent_status', { agents: [{ agent_run_id: crypto.randomUUID(), status: 'completed', run_mode: 'foreground' }] });
    sse.send('turn_completion', { agent_type: AGENT_TYPE, agent_id: AGENT_ID, agent_name: AGENT_NAME, agent_run_id: crypto.randomUUID(), parent_agent_run_id: null, task_completion: true });
    sse.end();
    saveExchangeFiles(exchangeId, req, dec, sse.text());
    return;
  }
  const conv = state.conversations[task.conversationId] || (state.conversations[task.conversationId] = { messages: [] });
  const results = dec.toolcall_results || [];
  const rawTools = [];
  for (const r of results) {
    const status = r.toolcall_status === 'success' ? 'done' : r.toolcall_status || 'done';
    const resp = r.toolcall_resp || '';
    const errMsg = r.toolcall_error_message || '';
    const body = status === 'success' || !errMsg ? resp : `${resp}${resp ? '\n' : ''}Error: ${errMsg}`;
    const text = `<toolcall_status>${status}</toolcall_status>\n<toolcall_result>\n${body}\n</toolcall_result>\n`;
    conv.messages.push({ role: 'tool', tool_call_id: r.toolcall_id, content: body });
    rawTools.push(rawToolMessage(r.toolcall_id, text));
  }
  console.log(`[${exchangeId}] commit_toolcall_result task=${task.taskId} tools=${results.map((r) => `${r.toolcall_name}:${r.toolcall_status}:${(r.toolcall_resp || '').length}`).join(',')}`);
  sse.send('history', makeHistoryEvent(task, rawTools, { source: results[0] ? results[0].toolcall_name : 'tool', itemTokenUsage: 0 }));
  await runAgentTurn({ task, conv, sse });
  sse.end();
  saveExchangeFiles(exchangeId, req, dec, sse.text());
}

let seq = 0;
function saveExchangeFiles(exchangeId, req, dec, sseText) {
  try {
    fs.writeFileSync(path.join(LOG_DIR, exchangeId + '.req.dec.json'), JSON.stringify(dec, null, 1));
    fs.writeFileSync(path.join(LOG_DIR, exchangeId + '.local.res'), sseText);
  } catch {}
}

function proxyRequest(req, res, body) {
  const started = Date.now();
  const id = String(++seq).padStart(5, '0');
  const headers = { ...req.headers };
  delete headers['connection'];
  delete headers['proxy-connection'];
  headers['host'] = UPSTREAM_HOST;
  const urlPath = (req.url || '').split('?')[0];
  const rewriteModelTable = req.method === 'POST' && (urlPath === '/api/ide/v1/batch_get_detail_param' || urlPath === '/api/ide/v1/get_detail_param');
  const up = https.request(
    { host: UPSTREAM_HOST, servername: UPSTREAM_HOST, method: req.method, path: req.url, headers, timeout: 0 },
    (upRes) => {
      const resHeaders = { ...upRes.headers };
      delete resHeaders['transfer-encoding'];
      delete resHeaders['connection'];
      delete resHeaders['keep-alive'];
      if (!rewriteModelTable) {
        res.writeHead(upRes.statusCode || 502, resHeaders);
        upRes.pipe(res);
        upRes.on('end', () => {
          console.log(`P${id} ${req.method} ${req.url} -> ${upRes.statusCode} req=${body.length} ${Date.now() - started}ms`);
        });
        return;
      }
      const chunks = [];
      upRes.on('data', (c) => chunks.push(c));
      upRes.on('end', () => {
        let out = Buffer.concat(chunks);
        const ct = String(upRes.headers['content-type'] || '');
        if ((upRes.statusCode || 0) === 200 && ct.includes('json')) {
          try {
            let text = out;
            const enc = String(upRes.headers['content-encoding'] || '').toLowerCase();
            if (enc === 'gzip') text = zlib.gunzipSync(out);
            else if (enc === 'deflate') text = zlib.inflateSync(out);
            else if (enc === 'br') text = zlib.brotliDecompressSync(out);
            const j = JSON.parse(text.toString('utf8'));
            if (rewriteModelTableJson(j)) {
              out = Buffer.from(JSON.stringify(j), 'utf8');
              delete resHeaders['content-encoding'];
              resHeaders['content-length'] = String(out.length);
              console.log(`P${id} rewrote model table -> context=${CONTEXT_WINDOW}`);
            }
          } catch (e) {
            console.error(`P${id} model table rewrite failed: ${e.message}`);
          }
        }
        res.writeHead(upRes.statusCode || 502, resHeaders);
        res.end(out);
        console.log(`P${id} ${req.method} ${req.url} -> ${upRes.statusCode} req=${body.length} res=${out.length} ${Date.now() - started}ms`);
      });
    },
  );
  up.on('error', (err) => {
    console.error(`P${id} ${req.method} ${req.url} ERROR ${err.message}`);
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ code: -1, message: 'bridge upstream error' }));
  });
  if (body.length) up.write(body);
  up.end();
}

function rewriteModelEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  let changed = false;
  if (entry.context_window_tokens && typeof entry.context_window_tokens === 'object') {
    const cwt = entry.context_window_tokens;
    const keys = Object.keys(cwt);
    if (!keys.length) {
      cwt.dev = CONTEXT_WINDOW;
      changed = true;
    }
    for (const k of keys) {
      if (Number(cwt[k]) !== CONTEXT_WINDOW) {
        cwt[k] = CONTEXT_WINDOW;
        changed = true;
      }
    }
  }
  if (Array.isArray(entry.model_detail_list)) {
    for (const d of entry.model_detail_list) {
      if (!d || typeof d !== 'object') continue;
      const out = Number(d.max_tokens) || 16000;
      const target = Math.max(0, CONTEXT_WINDOW - out);
      if (Number(d.prompt_max_tokens) !== target) {
        d.prompt_max_tokens = target;
        changed = true;
      }
    }
  }
  return changed;
}

function rewriteModelTableJson(j) {
  let changed = false;
  const lists = [];
  if (Array.isArray(j.config_info_list)) lists.push(j.config_info_list);
  if (Array.isArray(j.function_configs)) {
    for (const g of j.function_configs) {
      if (g && Array.isArray(g.config_info_list)) lists.push(g.config_info_list);
    }
  }
  if (j.data) {
    if (Array.isArray(j.data.config_info_list)) lists.push(j.data.config_info_list);
    if (Array.isArray(j.data.function_configs)) {
      for (const g of j.data.function_configs) {
        if (g && Array.isArray(g.config_info_list)) lists.push(g.config_info_list);
      }
    }
  }
  for (const list of lists) {
    for (const entry of list) {
      if (rewriteModelEntry(entry)) changed = true;
    }
  }
  return changed;
}

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', async () => {
    const body = Buffer.concat(chunks);
    captureIdeaSession(req.headers);
    const urlPath = (req.url || '').split('?')[0];
    if (req.method === 'POST' && (urlPath === '/api/agent/v3/create_agent_task' || urlPath === '/api/agent/v3/commit_toolcall_result')) {
      const exchangeId = String(++seq).padStart(5, '0');
      try {
        const plain = decryptBody(body.toString('utf8').trim(), req.headers['x-request-pin'], req.headers['x-requested-at']);
        const dec = JSON.parse(Buffer.isBuffer(plain) ? plain.toString('utf8') : String(plain));
        fs.writeFileSync(path.join(LOG_DIR, exchangeId + '.req.enc'), body);
        if (urlPath === '/api/agent/v3/create_agent_task') await handleCreate(req, res, dec, exchangeId);
        else await handleCommit(req, res, dec, exchangeId);
      } catch (e) {
        console.error(`[${exchangeId}] agent handler error:`, e);
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
        if (!res.writableEnded) res.end(JSON.stringify({ code: -1, message: String(e && e.message || e) }));
      }
    } else {
      proxyRequest(req, res, body);
    }
  });
});

server.requestTimeout = 0;
server.headersTimeout = 0;
server.listen(PORT, '127.0.0.1', () => {
  console.log(`agent-bridge listening 127.0.0.1:${PORT} -> https://${UPSTREAM_HOST}; agent -> ${MAGPIE_BASE} (${MAGPIE_MODEL}, effort=${AGENT_EFFORT})`);
});
