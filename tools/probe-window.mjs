import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID, randomBytes } from 'node:crypto';

const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const { encryptBody } = await import(pathToFileURL(path.join(repo, 'lib', 'crypto.mjs')).href);
const auth = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.config', 'magpie', 'plugin-auth.json'), 'utf8'));
const entry = Object.entries(auth).find(([k, v]) => /^trae-cn#/.test(k) && v && v.access);
const token = entry[1].access;
const H = {
  'Content-Type': 'application/json',
  Accept: '*/*',
  'User-Agent': 'TraeClient/TTNet',
  'x-app-id': 'a4c6c500-6846-45b6-94f6-1b231eb53742',
  'x-app-version': 'default',
  'x-ide-version-code': '1007000006',
  'x-app-version-code': '1007000006',
  'x-plugin-channel': 'jetbrain',
  'x-device-id': '0',
  'x-ide-version': '1.7.0.6',
  'x-ide-version-type': 'stable',
  'request-traffic-type': 'prod',
  'x-ide-token': token,
};
const words = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india', 'juliet', 'kilo', 'lima', 'mike', 'november', 'oscar', 'papa'];
const cache = new Map();
function filler(targetPromptTokens) {
  if (cache.has(targetPromptTokens)) return cache.get(targetPromptTokens);
  // measured ratio ~1.87 tokens per word for this generator
  const k = Math.round(targetPromptTokens / 1.875);
  const a = new Array(k);
  for (let i = 0; i < k; i++) a[i] = words[(i * 7 + (i >> 3)) % words.length] + (i % 97);
  const s = a.join(' ');
  cache.set(targetPromptTokens, s);
  return s;
}
async function ask(fn, cfg, targetPromptTokens) {
  const text = filler(targetPromptTokens) + '\nReply with one word: ok';
  const body = {
    messages: [{ role: 'user', content: [{ type: 'text', text }] }],
    function: fn,
    config_name: cfg,
    model: cfg,
    stream: true,
    request_id: randomUUID(),
    session_id: randomUUID(),
    max_tokens: 20,
  };
  const enc = encryptBody(JSON.stringify(body));
  const h = {
    ...H,
    'x-custom-trace-id': randomBytes(16).toString('hex'),
    'x-flow-traceparent': '04-' + randomBytes(16).toString('hex') + '-' + randomBytes(8).toString('hex') + '-01',
    'x-trae-request-id': randomUUID(),
    'x-request-id': randomUUID(),
    'x-request-pin': enc.requestPin,
    'x-requested-at': enc.requestedAt,
  };
  const t0 = Date.now();
  try {
    const r = await fetch('https://a0ai.marscode.cn/api/agent/v3/llm_utils_chat', { method: 'POST', headers: h, body: enc.bodyBase64 });
    const t = await r.text();
    const err = t.match(/event:error\ndata:(\{.*\})/);
    const out = [...t.matchAll(/event:output\ndata:(\{.*\})/g)].map((m) => { try { return JSON.parse(m[1]).response || ''; } catch { return ''; } }).join('');
    const tu = t.match(/event:token_usage\ndata:(\{.*\})/);
    let prompt = 0;
    try { prompt = JSON.parse(tu[1]).prompt_tokens; } catch {}
    return { ms: Date.now() - t0, prompt, text: out.slice(0, 12), err: err ? JSON.parse(err[1]).code + ' ' + JSON.parse(err[1]).message.slice(0, 60) : null };
  } catch (e) {
    return { ms: Date.now() - t0, error: e.message };
  }
}

const plan = String(process.argv[2] || '').split(';').filter(Boolean).map((s) => s.split('|'));
const outFile = process.argv[3];
const results = [];
for (const [fn, model, target] of plan) {
  const r = await ask(fn, model, target);
  const line = `${fn} ${model} ~${target} -> ${JSON.stringify(r)}`;
  console.log(line);
  results.push({ fn, model, target, ...r });
  fs.appendFileSync(outFile, JSON.stringify({ fn, model, target, ...r }) + '\n');
}
