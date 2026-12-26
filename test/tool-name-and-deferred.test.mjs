import test from 'node:test';
import assert from 'node:assert/strict';
import { TraeIdeaProvider, __testing } from '../magpie-provider/trae-idea-provider.mjs';
import { decryptBody } from '../lib/crypto.mjs';
import { resolveToolCallView } from '../magpie-provider/lib/tool-merge.mjs';
import { toolsSignature, isToolRoutingError, buildToolRoutingFallbackText } from '../magpie-provider/lib/tool-routing.mjs';
import { toUpstreamToolName, fromUpstreamToolName } from '../magpie-provider/lib/tool-routing.mjs';

function sseResponse(events) {
  const body = events.map((e) => `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`).join('');
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function toolEv(id, name, args) {
  return { event: 'tool_call', data: { toolcall_id: id, tool_name: name, arguments: JSON.stringify(args), agent_run_id: 'run-1' } };
}

function historyAssistant(text, runId = 'run-1', convId = 'conv-1', histId = 'h-1', toolCalls = null) {
  const msgs = [{ role: 'user', content: [{ type: 'text', text: 'u' }] }];
  msgs.push({
    role: 'assistant',
    agent_run_id: runId,
    content: [{ type: 'text', text }],
    ...(toolCalls ? { tool_calls: toolCalls.map((t, i) => ({ index: i, id: t.id, type: 'function', function_call: { name: t.name, arguments: JSON.stringify(t.args), partial_arguments: null } })) } : {}),
  });
  return {
    event: 'history',
    data: {
      agent_run_id: runId,
      history_data: { history_id: histId, conversation_id: convId, messages: JSON.stringify({ raw_messages: msgs }) },
    },
  };
}

async function makeCaller(t, handler) {
  const origFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = origFetch; });
  const requests = [];
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (!u.includes('a0ai.marscode.cn/api/agent/v3/')) return origFetch(url, init);
    const body = JSON.parse(decryptBody(init.body, init.headers['x-request-pin'], init.headers['x-requested-at']).toString('utf8'));
    const endpoint = u.split('/').pop();
    requests.push({ endpoint, body });
    return handler({ endpoint, body, index: requests.length - 1 });
  };
  const p = await TraeIdeaProvider();
  const ctx = await p.auth.loader.call(p.auth, async () => ({ key: 'idea', type: 'api' }));
  const call = async (payload, sessionId = 'test-sess-' + Math.random().toString(36).slice(2)) => {
    const res = await ctx.fetch('https://x/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-magpie-session': sessionId },
      body: JSON.stringify(payload),
    });
    const text = await res.text();
    return { status: res.status, text, data: res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text };
  };
  return { call, requests };
}

const baseTools = [
  { type: 'function', function: { name: 'Bash', description: 'Run bash', parameters: { type: 'object', properties: { command: { type: 'string' } } } } },
  { type: 'function', function: { name: 'ToolSearch', description: 'Load tools', parameters: { type: 'object', properties: { query: { type: 'string' } } } } },
];
const mcpTool = { type: 'function', function: { name: 'mcp__git__git_status', description: 'Git status', parameters: { type: 'object', properties: { repo_path: { type: 'string' } } } } };

test('nativeBody uses unprefixed tool names in available_tool_list and full_label', () => {
  const b = __testing.nativeBody({
    session: { uid: '1', deviceId: '0', pluginChannel: 'jetbrain', ideVersion: '1.7.0.10' },
    chat: { messages: [{ role: 'user', content: 'hi' }] },
    model: 'DeepSeek-V4-Flash',
    prompt: 'hi',
    tools: [
      { name: 'Bash', description: 'b', parameters: '{}' },
      { name: 'mcp__git__git_status', description: 'g', parameters: '{}' },
    ],
    historyIds: [],
    conversationId: 'c1',
    sessionId: 's1',
    requestSeq: 1,
    workspace: 'E:\\Code',
  });
  assert.deepEqual(b.available_tool_list, ['Bash', 'mcp__git__git_status']);
  assert.deepEqual(b.mcp_tool_name, { client: ['Bash', 'mcp__git__git_status'] });
  for (const t of b.mcp_tool_list[0].tools) {
    assert.equal(t.full_label, t.name);
    assert.ok(!t.full_label.startsWith('mcp_client_'));
  }
});

test('prompts and retry directives instruct direct native calls without run_mcp / mcp_client_ wrapper guidance', () => {
  const { prompt } = __testing.buildPrompt(
    { messages: [{ role: 'user', content: 'run git status' }] },
    { hasHistory: false, tools: [{ name: 'Bash', description: 'b', parameters: '{"command":"x"}' }] },
    { mode: 'create' },
  );
  assert.ok(!prompt.includes('"server_name":"mcp_client"'));
  assert.ok(!prompt.includes('tool_name":"mcp_client_'));
  assert.ok(!prompt.includes('through the native `run_mcp`'));
  // Schemas are already in mcp_tool_list; toolsPrompt must not duplicate parameters JSON
  assert.ok(!prompt.includes('parameters: {"command":"x"}'));
});

test('resolveToolCallView preserves raw mcp__ names and still unwraps legacy mcp_client_ and run_mcp names', () => {
  const v1 = resolveToolCallView({ nativeName: 'mcp__git__git_status', rawArguments: '{"repo_path":"E:/Code"}' });
  assert.equal(v1.name, 'mcp__git__git_status');
  assert.deepEqual(JSON.parse(v1.arguments), { repo_path: 'E:/Code' });

  const v2 = resolveToolCallView({ nativeName: 'mcp_client_mcp__git__git_status', rawArguments: '{"repo_path":"E:/Code"}' });
  assert.equal(v2.name, 'mcp__git__git_status');

  const v3 = resolveToolCallView({ nativeName: 'run_mcp', rawArguments: '{"server_name":"client","tool_name":"mcp_client_mcp__git__git_status","args":{"repo_path":"E:/Code"}}' });
  assert.equal(v3.name, 'mcp__git__git_status');
  assert.deepEqual(JSON.parse(v3.arguments), { repo_path: 'E:/Code' });
});

test('ToolSearch dynamic tool change rebuilds create_agent_task with full current tools instead of commit_toolcall_result', async (t) => {
  const seenToolSets = [];
  const { call } = await makeCaller(t, ({ endpoint, body }) => {
    if (endpoint === 'commit_toolcall_result') {
      return sseResponse([{ event: 'thought', data: { thought: 'unexpected commit' } }]);
    }
    seenToolSets.push(body.available_tool_list);
    const names = body.available_tool_list || [];
    if (names.includes('mcp__git__git_status')) {
      return sseResponse([
        { event: 'task_created', data: { task_id: 't2', agent_run_id: 'r2' } },
        toolEv('call_git_1', 'mcp__git__git_status', { repo_path: 'E:\\Code\\api-automation-framework' }),
        historyAssistant('', 'run-1', body.conversation_id, 'h-r2', [{ id: 'call_git_1', name: 'mcp__git__git_status', args: { repo_path: 'E:\\Code\\api-automation-framework' } }]),
      ]);
    }
    return sseResponse([
      { event: 'task_created', data: { task_id: 't1', agent_run_id: 'r1' } },
      toolEv('call_ts_1', 'ToolSearch', { query: 'select:mcp__git__git_status' }),
      historyAssistant('', 'run-1', body.conversation_id, 'h-r1', [{ id: 'call_ts_1', name: 'ToolSearch', args: { query: 'select:mcp__git__git_status' } }]),
    ]);
  });
  const sid = 'deferred-dynamic-test';
  const userMsg = { role: 'user', content: 'Load git_status via ToolSearch and check status.' };
  const r1 = await call({ model: 'DeepSeek-V4-Flash', stream: true, messages: [userMsg], tools: baseTools }, sid);
  assert.equal(r1.status, 200);
  assert.ok(r1.text.includes('ToolSearch'));

  const m1 = { role: 'assistant', content: null, tool_calls: [{ id: 'call_ts_1', type: 'function', function: { name: 'ToolSearch', arguments: JSON.stringify({ query: 'select:mcp__git__git_status' }) } }] };
  const r2 = await call({
    model: 'DeepSeek-V4-Flash',
    stream: true,
    messages: [userMsg, m1, { role: 'tool', tool_call_id: 'call_ts_1', content: 'Loaded: mcp__git__git_status. Call it directly now.' }],
    tools: [...baseTools, mcpTool],
  }, sid);
  assert.equal(r2.status, 200);
  assert.ok(r2.text.includes('"name":"mcp__git__git_status"'), 'expected native mcp__git__git_status tool call, got: ' + r2.text.slice(0, 300));
  assert.equal(seenToolSets.length, 2, 'second turn must call create_agent_task, not commit');
  assert.deepEqual(seenToolSets[1], ['Bash', 'ct_ToolSearch', 'mcp__git__git_status']);

  // Third turn with unchanged tools after answering git_status can use commit again
  const m2 = { role: 'assistant', content: null, tool_calls: [{ id: 'call_git_1', type: 'function', function: { name: 'mcp__git__git_status', arguments: '{"repo_path":"E:\\\\Code\\\\api-automation-framework"}' } }] };
  const r3 = await call({
    model: 'DeepSeek-V4-Flash',
    stream: true,
    messages: [userMsg, m1, { role: 'tool', tool_call_id: 'call_ts_1', content: 'Loaded' }, m2, { role: 'tool', tool_call_id: 'call_git_1', content: 'On branch ljm-dev' }],
    tools: [...baseTools, mcpTool],
  }, sid);
  assert.equal(r3.status, 200);
});

test('upstream consecutive invalid tool call error auto-recovers via clean session retry', async (t) => {
  let createAttempts = 0;
  const { call } = await makeCaller(t, () => {
    createAttempts++;
    if (createAttempts === 1) {
      return sseResponse([
        { event: 'task_created', data: { task_id: 't-bad', agent_run_id: 'r-bad' } },
        { event: 'error', data: { code: 1001, message: 'consecutive invalid tool call 5 times, last invalid tool: mcp_client_mcp__codegraph__codegraph_status' } },
      ]);
    }
    return sseResponse([
      { event: 'task_created', data: { task_id: 't-good', agent_run_id: 'r-good' } },
      toolEv('call_ok_git', 'mcp__git__git_status', { repo_path: 'E:\\Code' }),
      historyAssistant('', 'run-1', 'c-good', 'h-good', [{ id: 'call_ok_git', name: 'mcp__git__git_status', args: { repo_path: 'E:\\Code' } }]),
    ]);
  });
  const r = await call({
    model: 'DeepSeek-V4-Flash',
    stream: true,
    messages: [{ role: 'user', content: 'Check git status with mcp__git__git_status' }],
    tools: [mcpTool],
  }, 'routing-retry-test');
  assert.equal(r.status, 200, 'must never surface non-200 API error to client');
  assert.equal(createAttempts, 2, 'should retry once with fresh create_agent_task');
  assert.ok(!r.text.includes('consecutive invalid tool call'));
  assert.ok(r.text.includes('mcp__git__git_status'));
});

test('persistent upstream invalid tool call errors degrade gracefully to HTTP 200 stop text instead of crashing client', async (t) => {
  let attempts = 0;
  const { call } = await makeCaller(t, () => {
    attempts++;
    return sseResponse([
      { event: 'task_created', data: { task_id: 't-bad-' + attempts, agent_run_id: 'r-bad' } },
      { event: 'error', data: { code: 1001, message: "Tool's name foo is not available in given tool list; consecutive invalid tool call 5 times" } },
    ]);
  });
  const r = await call({
    model: 'DeepSeek-V4-Flash',
    stream: false,
    messages: [{ role: 'user', content: 'Call git status' }],
    tools: [mcpTool],
  }, 'routing-persist-fail-test');
  assert.equal(r.status, 200);
  assert.equal(attempts, 2);
  assert.equal(r.data.choices[0].finish_reason, 'stop');
  assert.equal(r.data.choices[0].message.content, buildToolRoutingFallbackText());
});

test('toolsSignature and isToolRoutingError helpers behave deterministically', () => {
  assert.equal(toolsSignature([{ name: 'A' }, { name: 'B' }]), toolsSignature([{ name: 'B' }, { name: 'A' }]));
  assert.notEqual(toolsSignature([{ name: 'A' }]), toolsSignature([{ name: 'A' }, { name: 'B' }]));
  assert.ok(isToolRoutingError('API Error: consecutive invalid tool call 5 times'));
  assert.ok(isToolRoutingError({ error: "Tool's name x is not available in given tool list" }));
  assert.ok(!isToolRoutingError('Trae HTTP 429 rate limit'));
});

test('reserved upstream name ToolSearch maps to ct_ToolSearch upstream and back to ToolSearch on wire', async (t) => {
  assert.equal(toUpstreamToolName('ToolSearch'), 'ct_ToolSearch');
  assert.equal(fromUpstreamToolName('ct_ToolSearch', new Set(['ToolSearch'])), 'ToolSearch');
  const { call, requests } = await makeCaller(t, () => sseResponse([
    { event: 'task_created', data: { task_id: 't1', agent_run_id: 'r1' } },
    toolEv('call_ts_ok', 'ct_ToolSearch', { query: 'select:mcp__git__git_status' }),
    historyAssistant('', 'run-1', 'c1', 'h1', [{ id: 'call_ts_ok', name: 'ct_ToolSearch', args: { query: 'select:mcp__git__git_status' } }]),
  ]));
  const r = await call({
    model: 'DeepSeek-V4-Flash',
    stream: false,
    messages: [{ role: 'user', content: 'Use ToolSearch to load mcp__git__git_status' }],
    tools: baseTools,
  }, 'ts-alias-test');
  assert.equal(r.status, 200);
  const tcs = r.data.choices[0].message.tool_calls || [];
  assert.equal(tcs.length, 1);
  assert.equal(tcs[0].function.name, 'ToolSearch', 'client must see original ToolSearch name');
  assert.equal(requests[0].body.available_tool_list.includes('ct_ToolSearch'), true, 'upstream receives alias so it does not self-execute ToolSearch');
  assert.equal(requests[0].body.available_tool_list.includes('ToolSearch'), false);
});
