import { TraeIdeaProvider, __testing } from '../magpie-provider/trae-idea-provider.mjs';import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { decryptBody } from '../lib/crypto.mjs';
import {
  normalizeToolChoice,
  normalizeTools,
  filterToolsForChoice,
  buildToolDirectives,
  applyOutputLimits,
  classifyToolResult,
} from '../magpie-provider/lib/request-policy.mjs';
import { extractToolCallsFromMarkup, containsToolMarkup, extractBalancedJsonObject } from '../magpie-provider/lib/content-filter.mjs';
import { extractWorkDirFromMessages } from '../magpie-provider/lib/session-state.mjs';

const MODELS = JSON.parse(fs.readFileSync(new URL('../magpie-provider/lib/static-models.json', import.meta.url), 'utf8'));

function sseResponse(events) {
  const body = events.map((e, i) => `id:${i + 1}\nevent:${e.event}\ndata:${JSON.stringify(e.data)}\n\n`).join('');
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function historyAssistant(text, runId = 'run-x', convId = 'conv-x', hid = 'h-' + Math.random().toString(36).slice(2)) {
  return {
    event: 'history',
    data: {
      agent_run_id: runId,
      history_data: {
        history_id: hid,
        conversation_id: convId,
        source: 'llm_default',
        messages: JSON.stringify({ raw_messages: [{ role: 'assistant', content: [{ type: 'text', text }] }] }),
      },
    },
  };
}

function toolCallEvent(id, toolName, args, runId = 'run-x') {
  return {
    event: 'tool_call',
    data: { toolcall_id: id, tool_name: toolName, arguments: typeof args === 'string' ? args : JSON.stringify(args), agent_run_id: runId, require_local_execution: true },
  };
}

async function mockProvider(t, handler) {
  const origFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    const body = JSON.parse(decryptBody(init.body, init.headers['x-request-pin'], init.headers['x-requested-at']).toString('utf8'));
    requests.push({ url: u, endpoint: u.split('/').pop(), body });
    return handler({ url: u, endpoint: u.split('/').pop(), body }, requests);
  };
  t.after(() => { globalThis.fetch = origFetch; });
  const p = await TraeIdeaProvider();
  const ctx = await p.auth.loader.call(p.auth, async () => ({ key: 'idea', type: 'api' }));
  const call = async (body, headers = {}) => {
    const res = await ctx.fetch('https://mock.local/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
    const ct = res.headers.get('content-type') || '';
    const data = ct.includes('json') ? await res.json() : await res.text();
    return { status: res.status, headers: res.headers, data };
  };
  return { requests, call };
}

test('static models: disabled model hidden from config hook and obsolete notes removed', async () => {
  assert.equal(MODELS.find((m) => m.id === 'Doubao_1_6').disabled, true);
  assert.equal(MODELS.find((m) => m.id === 'minimax-m2.5').note, undefined);
  assert.equal(MODELS.find((m) => m.id === 'minimax-m2.1').note, undefined);
  const p = await TraeIdeaProvider();
  const cfg = {};
  await p.config(cfg);
  assert.equal(cfg.provider['trae-idea'].models['Doubao_1_6'], undefined);
  assert.ok(cfg.provider['trae-idea'].models['minimax-m2.5']);
});

test('nativeBody vars include workdir fields, finish_tool_name=finish, response_can_be_text and parallel flag', async (t) => {
  let captured;
  const { call } = await mockProvider(t, ({ body }) => {
    if (body.config_name || body.user_input) captured = body;
    return sseResponse([{ event: 'task_created', data: { task_id: 't', agent_run_id: 'r1' } }, historyAssistant('Hello')]);
  });
  const r = await call({
    model: 'DeepSeek-V4-Flash',
    stream: false,
    parallel_tool_calls: false,
    messages: [{ role: 'system', content: 'Primary working directory: E:\\Code\\api-automation-framework' }, { role: 'user', content: 'hi' }],
  });
  assert.equal(r.status, 200);
  const vars = JSON.parse(captured.render_context.variables);
  assert.equal(vars.workspace_folder, 'E:\\Code\\api-automation-framework');
  assert.equal(vars.workspace_folders, 'E:\\Code\\api-automation-framework');
  assert.equal(vars.workspace_path, 'E:\\Code\\api-automation-framework');
  assert.equal(vars.finish_tool_name, 'finish');
  assert.equal(vars.response_can_be_text, true);
  assert.equal(vars.enable_parallel_tool_calling, false);
});

test('forced tool_choice retries on plain-text response then returns required tool call', async (t) => {
  let attempt = 0;
  const { call, requests } = await mockProvider(t, () => {
    attempt++;
    if (attempt === 1) {
      return sseResponse([{ event: 'thought', data: { thought: 'Sure, hello there!' } }]);
    }
    return sseResponse([
      toolCallEvent('tc_real_1', 'mcp_client_Read', { file_path: 'E:\\a.txt' }),
      historyAssistant('', 'run-x', 'conv-x', 'h-tc'),
    ]);
  });
  const tools = [
    { type: 'function', function: { name: 'Read', description: 'Read', parameters: { type: 'object', properties: { file_path: { type: 'string' } } } } },
    { type: 'function', function: { name: 'Bash', description: 'Bash', parameters: {} } },
  ];
  const r = await call({ model: 'DeepSeek-V4-Flash', stream: false, tool_choice: { type: 'function', function: { name: 'Read' } }, tools, messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(r.status, 200);
  assert.equal(attempt, 2, 'retried once after non-compliant plain text');
  const tcs = r.data.choices[0].message.tool_calls;
  assert.equal(tcs.length, 1);
  assert.equal(tcs[0].function.name, 'Read');
  assert.equal(JSON.parse(tcs[0].function.arguments).file_path, 'E:\\a.txt');
  // Upstream first request tool list was narrowed to Read only
  const firstCreate = requests.find((x) => x.endpoint === 'create_agent_task');
  assert.deepEqual(firstCreate.body.available_tool_list, ['mcp_client_Read']);
});

test('forced tool_choice works for stream:true by collecting internally and emitting valid SSE tool_calls', async (t) => {
  const { call } = await mockProvider(t, () => sseResponse([
    toolCallEvent('tc_s1', 'run_mcp', { server_name: 'mcp_client', tool_name: 'mcp_client_StructuredOutput', args: { type: 'final', answer: 'ok' } }),
    toolCallEvent('tc_fin', 'finish', { message: 'done' }),
  ]));
  const tools = [{ type: 'function', function: { name: 'StructuredOutput', parameters: { type: 'object', properties: { type: {}, answer: {} }, required: ['type', 'answer'] } } }];
  const r = await call({ model: 'DeepSeek-V4-Flash', stream: true, tool_choice: { type: 'tool', name: 'StructuredOutput' }, tools, messages: [{ role: 'user', content: 'go' }] });
  assert.equal(r.status, 200);
  const raw = r.data;
  assert.ok(raw.includes('data: [DONE]'));
  const payloads = raw.split('\n').filter((l) => l.startsWith('data: ') && l !== 'data: [DONE]').map((l) => JSON.parse(l.slice(6)));
  const tcChunks = payloads.flatMap((p) => (p.choices || []).flatMap((c) => c.delta?.tool_calls || []));
  assert.equal(tcChunks.length, 1);
  assert.equal(tcChunks[0].function.name, 'StructuredOutput');
  assert.deepEqual(JSON.parse(tcChunks[0].function.arguments), { type: 'final', answer: 'ok' });
  const lastFinish = payloads.map((p) => p.choices?.[0]?.finish_reason).filter(Boolean).pop();
  assert.equal(lastFinish, 'tool_calls');
});

test('interrupt and partial tool results via mock state: transcript fallback on interrupt, skipped failure on partial commit', async (t) => {
  // Custom sequence mock
  const origFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = origFetch; });
  const calls = [];
  let createIdx = 0;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    const body = JSON.parse(decryptBody(init.body, init.headers['x-request-pin'], init.headers['x-requested-at']).toString('utf8'));
    calls.push({ endpoint: u.split('/').pop(), body });
    if (u.endsWith('commit_toolcall_result')) {
      return sseResponse([
        { event: 'thought', data: { thought: 'Processed tool results.' } },
        historyAssistant('Processed tool results.', 'run-c', body.conversation_id),
      ]);
    }
    createIdx++;
    if (createIdx === 1) {
      return sseResponse([
        { event: 'task_created', data: { task_id: 'task-1', agent_run_id: 'run-1' } },
        toolCallEvent('call_A', 'mcp_client_Bash', { command: 'echo A' }),
        toolCallEvent('call_B', 'mcp_client_Bash', { command: 'echo B' }),
      ]);
    }
    const lastText = 'RESUME_OK';
    return sseResponse([
      { event: 'task_created', data: { task_id: 'task-' + createIdx, agent_run_id: 'run-' + createIdx } },
      { event: 'thought', data: { thought: lastText } },
      historyAssistant(lastText, 'run-' + createIdx, body.conversation_id),
    ]);
  };
  const p = await TraeIdeaProvider();
  const ctx = await p.auth.loader.call(p.auth, async () => ({ key: 'idea', type: 'api' }));
  const send = (messages, extra = {}) => ctx.fetch('https://mock/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-magpie-session': 'mock-int-1' },
    body: JSON.stringify({ model: 'DeepSeek-V4-Flash', stream: false, messages, tools: [{ type: 'function', function: { name: 'Bash', parameters: {} } }], ...extra }),
  }).then((r) => r.json());

  const u = { role: 'user', content: 'run two commands' };
  const r1 = await send([u]);
  const tcs = r1.choices[0].message.tool_calls;
  assert.equal(tcs.length, 2);
  const assistantTurn = { role: 'assistant', content: r1.choices[0].message.content, tool_calls: tcs };

  // Pure partial commit (1 of 2) with no new user text -> commit with 2 results (1 success + 1 skipped failed)
  const r2 = await send([u, assistantTurn, { role: 'tool', tool_call_id: tcs[0].id, content: 'out A' }]);
  assert.equal(r2.choices[0].message.content, 'Processed tool results.');
  const commitCall = calls.find((c) => c.endpoint === 'commit_toolcall_result');
  assert.ok(commitCall, 'pure partial results used commit');
  assert.equal(commitCall.body.toolcall_results.length, 2);
  assert.equal(commitCall.body.toolcall_results[0].toolcall_status, 'success');
  assert.equal(commitCall.body.toolcall_results[1].toolcall_status, 'failed');
  assert.match(commitCall.body.toolcall_results[1].toolcall_error_message, /skipped/i);

});

test('user interrupt while pending creates fresh conversation with transcript containing STOPPED and no old commit', async (t) => {
  const origFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = origFetch; });
  const calls = [];
  let createIdx = 0;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    const body = JSON.parse(decryptBody(init.body, init.headers['x-request-pin'], init.headers['x-requested-at']).toString('utf8'));
    calls.push({ endpoint: u.split('/').pop(), body });
    if (u.endsWith('commit_toolcall_result')) return sseResponse([{ event: 'thought', data: { thought: 'BAD_COMMIT' } }]);
    createIdx++;
    if (createIdx === 1) {
      return sseResponse([toolCallEvent('call_old_1', 'mcp_client_Bash', { command: 'echo dangerous' })]);
    }
    return sseResponse([
      { event: 'thought', data: { thought: 'STOPPED' } },
      historyAssistant('STOPPED', 'run-new', body.conversation_id),
    ]);
  };
  const p = await TraeIdeaProvider();
  const ctx = await p.auth.loader.call(p.auth, async () => ({ key: 'idea', type: 'api' }));
  const post = (body) => ctx.fetch('https://mock/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-magpie-session': 'int-unique-abc' },
    body: JSON.stringify({ model: 'DeepSeek-V4-Flash', stream: false, ...body }),
  }).then((r) => r.json());
  const tools = [{ type: 'function', function: { name: 'Bash', parameters: {} } }];
  const u = { role: 'user', content: 'Run echo dangerous with Bash' };
  const r1 = await post({ messages: [u], tools });
  const tcs = r1.choices[0].message.tool_calls;
  const r2 = await post({
    messages: [u, { role: 'assistant', content: null, tool_calls: tcs }, { role: 'user', content: 'Stop! Do not run it. Reply STOPPED only.' }],
    tools,
    tool_choice: 'none',
  });
  assert.equal(r2.choices[0].message.content, 'STOPPED');
  assert.equal(r2.choices[0].message.tool_calls, undefined);
  assert.ok(!calls.some((c) => c.endpoint === 'commit_toolcall_result'), 'interrupt must not commit old pending');
  const lastCreate = [...calls].reverse().find((c) => c.endpoint === 'create_agent_task');
  const txt = lastCreate.body.user_input.messages[0].text_content;
  assert.ok(txt.includes('Stop! Do not run it. Reply STOPPED only.'));
  assert.ok(txt.includes('cancelled'));
  assert.equal(lastCreate.body.history_id_list.length, 0, 'fresh conversation for interrupted branch');
});

test('transcript fallback preserves images from all history messages', async (t) => {
  const origFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = origFetch; });
  let capturedBody = null;
  globalThis.fetch = async (url, init) => {
    capturedBody = JSON.parse(decryptBody(init.body, init.headers['x-request-pin'], init.headers['x-requested-at']).toString('utf8'));
    return sseResponse([{ event: 'thought', data: { thought: 'saw images' } }]);
  };
  const p = await TraeIdeaProvider();
  const ctx = await p.auth.loader.call(p.auth, async () => ({ key: 'idea', type: 'api' }));
  const res = await ctx.fetch('https://mock/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'qwen-3.6-plus',
      stream: false,
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'first image' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,' + Buffer.from('img1data-for-testing-purposes-0000000000000000000000000000000000').toString('base64') } }] },
        { role: 'assistant', content: 'I see image 1' },
        { role: 'user', content: [{ type: 'text', text: 'second image' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,' + Buffer.from('img2data-for-testing-purposes-1111111111111111111111111111111111').toString('base64') } }] },
      ],
    }),
  });
  assert.equal(res.status, 200);
  const imgs = capturedBody.user_input.messages.filter((m) => m.type === 'image');
  assert.equal(imgs.length, 2);
  assert.ok(capturedBody.user_input.messages[0].text_content.includes('[image attached]'));
});

test('image:false model returns HTTP 400 on image input instead of silently dropping images', async (t) => {
  const { call } = await mockProvider(t, () => sseResponse([{ event: 'thought', data: { thought: 'no' } }]));
  const r = await call({
    model: 'DeepSeek-V4-Flash',
    stream: false,
    messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] }],
  });
  assert.equal(r.status, 400);
  assert.match(r.data.error.message, /does not support image/i);
});

test('non-forced streamNative streams history-only text deltas once via SSE', async (t) => {
  const { call } = await mockProvider(t, () => sseResponse([
    { event: 'task_created', data: { task_id: 't1', agent_run_id: 'run-s' } },
    historyAssistant('Hello streamed world', 'run-s', 'conv-s', 'h-s1'),
  ]));
  const r = await call({ model: 'DeepSeek-V4-Flash', stream: true, messages: [{ role: 'user', content: 'say hi' }] });
  assert.equal(r.status, 200);
  const payloads = r.data.split('\n').filter((l) => l.startsWith('data: ') && l !== 'data: [DONE]').map((l) => JSON.parse(l.slice(6)));
  const texts = payloads.map((p) => p.choices?.[0]?.delta?.content || '').join('');
  assert.equal(texts, 'Hello streamed world');
  const lastFinish = payloads.map((p) => p.choices?.[0]?.finish_reason).filter(Boolean).last || payloads.map((p) => p.choices?.[0]?.finish_reason).filter(Boolean).pop();
  assert.equal(lastFinish, 'stop');
});

test('extractToolCallsFromMarkup handles markdown-wrapped JSON and ignores unknown tools', () => {
  const calls = extractToolCallsFromMarkup('<tool_call>```json\n{"name":"UnknownTool","arguments":{}}\n```</tool_call>', ['Read']);
  assert.equal(calls.length, 0);
  const wrapped = extractToolCallsFromMarkup('<tool_call>{"tool_name":"Read","args":{"file_path":"x"}}</tool_call>', ['Read']);
  assert.equal(wrapped.length, 1);
  assert.equal(JSON.parse(wrapped[0].arguments).file_path, 'x');
  assert.equal(containsToolMarkup('normal text with <b>bold</b>'), false);
  assert.deepEqual(extractBalancedJsonObject('prefix ```json\n{"a": {"b": "}"}}\n``` suffix'), { a: { b: '}' } });
});

test('extractWorkDirFromMessages supports Codex cwd line and Working directory with trailing quotes', () => {
  assert.equal(extractWorkDirFromMessages([{ role: 'user', content: 'cwd: C:\\work\\proj\nother' }]), 'C:\\work\\proj');
  assert.equal(extractWorkDirFromMessages([{ role: 'system', content: 'Working directory: "/Users/bob/dev/proj"' }]), '/Users/bob/dev/proj');
});

test('parallel_tool_calls false sends disable_parallel flag in commit continuation and truncates extra tool calls', async (t) => {
  const origFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = origFetch; });
  let commitResults = null;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    const body = JSON.parse(decryptBody(init.body, init.headers['x-request-pin'], init.headers['x-requested-at']).toString('utf8'));
    if (u.endsWith('commit_toolcall_result')) {
      commitResults = body.toolcall_results;
      return sseResponse([{ event: 'thought', data: { thought: 'done after one' } }]);
    }
    return sseResponse([
      toolCallEvent('call_p1', 'mcp_client_Read', { file_path: 'a.txt' }),
      toolCallEvent('call_p2', 'mcp_client_Read', { file_path: 'b.txt' }),
    ]);
  };
  const p = await TraeIdeaProvider();
  const ctx = await p.auth.loader.call(p.auth, async () => ({ key: 'idea', type: 'api' }));
  const send = (messages) => ctx.fetch('https://mock/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-magpie-session': 'parallel-false-session-xyz' },
    body: JSON.stringify({ model: 'DeepSeek-V4-Flash', stream: false, parallel_tool_calls: false, messages, tools: [{ type: 'function', function: { name: 'Read', parameters: {} } }] }),
  }).then((r) => r.json());
  const u = { role: 'user', content: 'read both files' };
  const r1 = await send([u]);
  assert.equal(r1.choices[0].message.tool_calls.length, 1);
  const tc = r1.choices[0].message.tool_calls[0];
  const r2 = await send([u, { role: 'assistant', content: null, tool_calls: [tc] }, { role: 'tool', tool_call_id: tc.id, content: 'contents of a' }]);
  assert.equal(r2.choices[0].message.content, 'done after one');
  assert.ok(commitResults);
  assert.equal(commitResults.length, 2, 'both upstream parallel calls closed in commit');
  assert.equal(commitResults[0].toolcall_status, 'success');
  assert.equal(commitResults[1].toolcall_status, 'failed');
});

test('applyOutputLimits never cuts surrogate pair in half', () => {
  const acc = { toolCalls: [], content: '😀'.repeat(100) };
  applyOutputLimits(acc, { max_tokens: 5 });
  // max(8, floor(5*1.6)=8) = 8 code units -> 4 emojis
  assert.equal(acc.content, '😀😀😀😀');
  assert.equal(acc.finish, 'length');
});

test('magpieTraeTokens reads MAGPIE_AUTH_FILE, portable path, deduplicates and normalizes seconds expiry', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'magpie-auth-test-'));
  const authFile = path.join(tmp, 'plugin-auth.json');
  fs.writeFileSync(authFile, JSON.stringify({
    'trae-cn': { access: 'tok_alpha', uid: 'u1', expires: 1999999999 },
    'trae-cn#2': { access: 'tok_beta', expires: 1798347294650 },
    'other-key': { access: 'ignore_me', expires: 1999999999 },
  }), 'utf8');
  const prev = process.env.MAGPIE_AUTH_FILE;
  process.env.MAGPIE_AUTH_FILE = authFile;
  try {
    const toks = __testing.magpieTraeTokens();
    const alpha = toks.find((x) => x.token === 'tok_alpha');
    const beta = toks.find((x) => x.token === 'tok_beta');
    assert.ok(alpha && beta);
    assert.equal(alpha.expires, 1999999999000, 'seconds converted to milliseconds');
    assert.equal(beta.expires, 1798347294650, 'ms left untouched');
    assert.ok(!toks.some((x) => x.token === 'ignore_me'));
  } finally {
    if (prev === undefined) delete process.env.MAGPIE_AUTH_FILE;
    else process.env.MAGPIE_AUTH_FILE = prev;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('upstream idle timeout aborts hung create_agent_task and returns 504', async (t) => {
  const origFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = origFetch; });
  globalThis.fetch = async (url, init) => new Promise((resolve, reject) => {
    const sig = init.signal;
    if (sig?.aborted) return reject(new Error('aborted'));
    sig?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
  });
  process.env.TRAE_IDEA_IDLE_TIMEOUT_MS = '120';
  try {
    const p = await TraeIdeaProvider();
    const ctx = await p.auth.loader.call(p.auth, async () => ({ key: 'idea', type: 'api' }));
    const r = await ctx.fetch('https://mock/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'DeepSeek-V4-Flash', stream: false, messages: [{ role: 'user', content: 'hang' }] }),
    });
    assert.equal(r.status, 504);
  } finally {
    delete process.env.TRAE_IDEA_IDLE_TIMEOUT_MS;
  }
});

test('non-forced live streaming filters internal finish tool calls and keeps parallel cap on wire', async (t) => {
  const origFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = origFetch; });
  globalThis.fetch = async () => sseResponse([
    { event: 'task_created', data: { task_id: 't1', agent_run_id: 'r1' } },
    toolCallEvent('live_1', 'finish', { message: 'internal' }),
    toolCallEvent('live_2', 'ReplyUser', { text: 'internal' }),
    { event: 'thought', data: { thought: 'plain answer' } },
    historyAssistant('plain answer', 'r1', 'c-live', 'hl-1'),
  ]);
  try {
    const p = await TraeIdeaProvider();
    const ctx = await p.auth.loader.call(p.auth, async () => ({ key: 'idea', type: 'api' }));
    const r = await ctx.fetch('https://mock/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'DeepSeek-V4-Flash', stream: true, messages: [{ role: 'user', content: 'hi' }], tools: [{ type: 'function', function: { name: 'Bash', parameters: {} } }] }),
    });
    const raw = await r.text();
    const payloads = raw.split('\n').filter((l) => l.startsWith('data: ') && l !== 'data: [DONE]').map((l) => JSON.parse(l.slice(6)));
    const text = payloads.map((p) => p.choices?.[0]?.delta?.content || '').join('');
    const toolCalls = payloads.flatMap((p) => (p.choices || []).flatMap((c) => c.delta?.tool_calls || []));
    assert.equal(text, 'plain answer');
    assert.equal(toolCalls.length, 0, 'internal finish and ReplyUser never streamed as tool_calls');
    assert.ok(!raw.includes('"name":"finish"') && !raw.includes('"name":"ReplyUser"'));
  } finally { globalThis.fetch = origFetch; }
});

test('branch retry with identical fingerprint never overwrites existing branch pending or historyIds', async (t) => {
  const origFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = origFetch; });
  let n = 0;
  globalThis.fetch = async () => {
    n++;
    return sseResponse([toolCallEvent('call_retry_' + n, 'mcp_client_Bash', { command: 'echo ' + n })]);
  };
  try {
    const p = await TraeIdeaProvider();
    const ctx = await p.auth.loader.call(p.auth, async () => ({ key: 'idea', type: 'api' }));
    const body = { model: 'DeepSeek-V4-Flash', stream: false, messages: [{ role: 'user', content: 'run cmd' }], tools: [{ type: 'function', function: { name: 'Bash', parameters: {} } }] };
    const send = () => ctx.fetch('https://mock/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
    const r1 = await send();
    const r2 = await send();
    const tc1 = r1.choices[0].message.tool_calls[0].id;
    const tc2 = r2.choices[0].message.tool_calls[0].id;
    assert.notEqual(tc1, tc2);
  } finally { globalThis.fetch = origFetch; }
});
