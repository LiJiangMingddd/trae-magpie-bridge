import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decryptBody, encryptBody } from './lib/crypto.mjs';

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

const EFFORT_DIRECTIVES = {
  none: 'Answer directly and concisely. Do not add extra deliberation or commentary unless the task requires it.',
  minimal: 'Think briefly, then answer directly and concisely. Skip exhaustive analysis and unnecessary detail.',
  low: 'Think briefly, then answer directly and concisely. Skip exhaustive analysis and unnecessary detail.',
  medium: 'Analyze the request briefly, then give a clear, accurate answer. Check the important constraints and edge cases.',
  high: 'Before answering, carefully understand the task and all constraints, reason through the key steps, consider edge cases and alternatives, and verify the result against the request before giving your final answer.',
  xhigh: 'Work through the task thoroughly: restate the goal and constraints to yourself, plan the solution, examine alternatives and edge cases, reason step by step, and verify every requirement before giving your final answer.',
  max: 'Work through the task thoroughly and methodically. Restate the goal and constraints to yourself, plan the solution, consider alternatives and edge cases, reason step by step, and verify the result against every requirement before giving your final answer. Take extra care with correctness; do not rush.',
};
function effortDirective(level) {
  const text = EFFORT_DIRECTIVES[level];
  if (!text) return undefined;
  return `<reasoning_effort level="${level}">\n${text}\n</reasoning_effort>`;
}

const HOME_DIR = path.join(process.env.USERPROFILE || process.env.HOME || __dirname, '.trae-magpie-bridge');
const IDEA_SESSION_FILE = path.join(HOME_DIR, 'idea-session.json');
const LOG_DIR = path.join(__dirname, 'logs', 'exchanges');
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

let seq = 0;

function upstreamHeaders(reqHeaders, bodyLength, stripEncoding = false) {
  const headers = { ...reqHeaders };
  delete headers['connection'];
  delete headers['proxy-connection'];
  delete headers['keep-alive'];
  delete headers['transfer-encoding'];
  if (stripEncoding) delete headers['accept-encoding'];
  headers['host'] = UPSTREAM_HOST;
  if (bodyLength != null) headers['content-length'] = String(bodyLength);
  return headers;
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

function rewriteModelConfigJson(j) {
  if (!j || typeof j !== 'object') return false;
  let changed = false;
  if (typeof j.prompt_max_tokens === 'number') {
    const target = Math.max(0, CONTEXT_WINDOW - (Number(j.max_tokens) || 0));
    if (j.prompt_max_tokens !== target) {
      j.prompt_max_tokens = target;
      changed = true;
    }
  }
  return changed;
}

function transformSseFrame(frame) {
  if (!/(?:^|\n)event:\s*model_config\s*(?:\r?\n)/.test(frame)) return frame;
  return frame.replace(/(^|\n)(data:\s?)([^\r\n]*)/g, (m, lead, prefix, payload) => {
    try {
      const j = JSON.parse(payload);
      if (rewriteModelConfigJson(j)) return `${lead}${prefix}${JSON.stringify(j)}`;
    } catch {}
    return m;
  });
}

function findSseBoundary(buf) {
  const i1 = buf.indexOf('\n\n');
  const i2 = buf.indexOf('\r\n\r\n');
  if (i1 < 0 && i2 < 0) return -1;
  if (i1 < 0) return i2 + 4;
  if (i2 < 0) return i1 + 2;
  return Math.min(i1 + 2, i2 + 4);
}

function injectEffort(dec) {
  const ui = dec && dec.user_input;
  const msgs = ui && Array.isArray(ui.messages) ? ui.messages : [];
  const textParts = msgs.filter((m) => !m || !m.type || m.type === 'text');
  const userText = textParts
    .map((m) => m.text_content || m.text || '')
    .filter(Boolean)
    .join('\n');
  const effort = resolveTurnEffort(userText);
  const directive = effortDirective(effort);
  if (directive && msgs.length) {
    let target = null;
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (m && (!m.type || m.type === 'text')) {
        target = m;
        break;
      }
    }
    if (target) {
      if (typeof target.text_content === 'string' || target.text_content == null) {
        target.text_content = `${target.text_content || ''}\n\n${directive}`;
      } else {
        target.text = `${target.text || ''}\n\n${directive}`;
      }
    } else {
      msgs.push({ type: 'text', text_content: directive });
    }
  }
  return { effort, directive };
}

function proxyRequest(req, res, body, id) {
  const started = Date.now();
  const headers = upstreamHeaders(req.headers);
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
  res.on('close', () => {
    if (!res.writableEnded) up.destroy();
  });
  if (body.length) up.write(body);
  up.end();
}

function handleCreateAgentTask(req, res, body, id) {
  const started = Date.now();
  let outBody = body;
  let headers = { ...req.headers };
  let meta = '';
  try {
    const plain = decryptBody(body.toString('utf8').trim(), headers['x-request-pin'], headers['x-requested-at']);
    const dec = JSON.parse(Buffer.isBuffer(plain) ? plain.toString('utf8') : String(plain));
    const { effort } = injectEffort(dec);
    const enc = encryptBody(JSON.stringify(dec));
    outBody = Buffer.from(enc.bodyBase64, 'utf8');
    headers['x-request-pin'] = enc.requestPin;
    headers['x-requested-at'] = enc.requestedAt;
    meta = ` model=${dec.config_name || ''} effort=${effort}`;
    try {
      fs.writeFileSync(path.join(LOG_DIR, id + '.req.dec.json'), JSON.stringify(dec, null, 1));
    } catch {}
  } catch (e) {
    console.error(`[${id}] create_agent_task decrypt/inject failed, forward as-is: ${e.message}`);
  }
  const upHeaders = upstreamHeaders(headers, outBody.length, true);
  delete upHeaders['accept-encoding'];
  const up = https.request(
    { host: UPSTREAM_HOST, servername: UPSTREAM_HOST, method: req.method, path: req.url, headers: upHeaders, timeout: 0 },
    (upRes) => {
      const status = upRes.statusCode || 502;
      const ct = String(upRes.headers['content-type'] || '').toLowerCase();
      const isSse = status === 200 && ct.includes('text/event-stream');
      const resHeaders = { ...upRes.headers };
      delete resHeaders['transfer-encoding'];
      delete resHeaders['connection'];
      delete resHeaders['keep-alive'];
      if (!isSse) {
        res.writeHead(status, resHeaders);
        upRes.pipe(res);
        upRes.on('end', () => {
          console.log(`[${id}] create_agent_task -> ${status}${meta} req=${outBody.length} ${Date.now() - started}ms`);
        });
        return;
      }
      delete resHeaders['content-length'];
      delete resHeaders['content-encoding'];
      res.writeHead(status, resHeaders);
      if (res.flushHeaders) res.flushHeaders();
      let buf = '';
      let rewritten = false;
      upRes.setEncoding('utf8');
      upRes.on('data', (chunk) => {
        buf += chunk;
        let end;
        while ((end = findSseBoundary(buf)) > 0) {
          const frame = buf.slice(0, end);
          buf = buf.slice(end);
          const out = transformSseFrame(frame);
          if (out !== frame) rewritten = true;
          res.write(out);
        }
      });
      upRes.on('end', () => {
        if (buf) {
          const out = transformSseFrame(buf);
          if (out !== buf) rewritten = true;
          res.write(out);
        }
        res.end();
        console.log(`[${id}] create_agent_task -> 200${meta}${rewritten ? ' model_config_rewritten' : ''} req=${outBody.length} ${Date.now() - started}ms`);
      });
      upRes.on('error', (err) => {
        console.error(`[${id}] create_agent_task stream error: ${err.message}`);
        if (!res.writableEnded) res.end();
      });
    },
  );
  up.on('error', (err) => {
    console.error(`[${id}] create_agent_task upstream ERROR ${err.message}`);
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ code: -1, message: 'bridge upstream error' }));
  });
  res.on('close', () => {
    if (!res.writableEnded) up.destroy();
  });
  if (outBody.length) up.write(outBody);
  up.end();
}

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', async () => {
    const body = Buffer.concat(chunks);
    captureIdeaSession(req.headers);
    const id = String(++seq).padStart(5, '0');
    const urlPath = (req.url || '').split('?')[0];
    if (req.method === 'POST' && urlPath === '/api/agent/v3/create_agent_task') {
      handleCreateAgentTask(req, res, body, id);
    } else {
      proxyRequest(req, res, body, id);
    }
  });
});

server.requestTimeout = 0;
server.headersTimeout = 0;
server.listen(PORT, '127.0.0.1', () => {
  console.log(`agent-bridge listening 127.0.0.1:${PORT} -> https://${UPSTREAM_HOST} (transparent proxy, context=${CONTEXT_WINDOW}, effort=${AGENT_EFFORT})`);
});
