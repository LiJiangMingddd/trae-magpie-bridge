import test from 'node:test';
import assert from 'node:assert/strict';
import { __testing, TraeIdeaProvider } from '../magpie-provider/trae-idea-provider.mjs';
import { decryptBody } from '../lib/crypto.mjs';

const { newAccumulator, absorbEvent, mergeToolArguments } = __testing;

function toolEv(toolcallId, toolName, args, extra = {}) {
  return { event: 'tool_call', data: { toolcall_id: toolcallId, tool_name: toolName, arguments: typeof args === 'string' ? args : JSON.stringify(args), agent_run_id: 'run-1', ...extra } };
}

function historyEv(rawMessages, historyId = 'h-new', extra = {}) {
  return {
    event: 'history',
    data: {
      agent_run_id: 'run-1',
      history_data: {
        history_id: historyId,
        conversation_id: 'conv-1',
        messages: JSON.stringify({ raw_messages: rawMessages }),
        ...extra,
      },
    },
  };
}

function fc(name, args, id, index = 0, extra = {}) {
  return { index, id, type: 'function', function_call: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args), partial_arguments: null, namespace: null, ...extra } };
}

function assistantMsg(toolCalls, content = '') {
  return { role: 'assistant', content: [{ type: 'text', text: content }], tool_calls: toolCalls };
}

function feed(acc, events) {
  for (const e of events) absorbEvent(acc, e);
  return acc;
}

test('real Bash pipe fragment sequence is restored by authoritative history', () => {
  const fullArgs = '{"command":"ls -la E:/Code/api-automation-framework/docs | head -80","description":"List docs directory"}';
  const acc = feed(newAccumulator(), [
    toolEv('call_gC07gHvdjyMgQTHWDVGJIbc1', 'mcp_client_Bash', '{}'),
    toolEv('call_gC07gHvdjyMgQTHWDVGJIbc1', 'mcp_client_Bash', '{"command":"ls -la E:/Code/api-automation-framework/docs |"}'),
    toolEv('call_gC07gHvdjyMgQTHWDVGJIbc1', 'mcp_client_Bash', '{"command":" head -80","description":"List docs directory"}'),
    historyEv([assistantMsg([fc('mcp_client_Bash', fullArgs, 'call_gC07gHvdjyMgQTHWDVGJIbc1')])]),
  ]);
  assert.equal(acc.toolCalls.length, 1);
  assert.equal(acc.toolCalls[0].name, 'Bash');
  assert.equal(acc.toolCalls[0].nativeId, 'call_gC07gHvdjyMgQTHWDVGJIbc1');
  assert.equal(acc.toolCalls[0].nativeName, 'mcp_client_Bash');
  const parsed = JSON.parse(acc.toolCalls[0].arguments);
  assert.equal(parsed.command, 'ls -la E:/Code/api-automation-framework/docs | head -80');
  assert.equal(parsed.description, 'List docs directory');
});

test('Windows backslash path broken after backslash is restored by history', () => {
  const full = 'cat "C:\\Users\\86137\\.claude\\skills\\code-nav\\SKILL.md"';
  const acc = feed(newAccumulator(), [
    toolEv('call_zVGq', 'mcp_client_Bash', '{"command":"cat \\"C:\\\\Users\\\\86137\\\\.claude\\\\skills\\\\code-nav"}'),
    toolEv('call_zVGq', 'mcp_client_Bash', '{"command":"\\\\SKILL.md\\"","description":"Read the code-nav skill file"}'),
    historyEv([assistantMsg([fc('mcp_client_Bash', { command: full, description: 'Read the code-nav skill file' }, 'call_zVGq')])]),
  ]);
  assert.equal(acc.toolCalls.length, 1);
  const parsed = JSON.parse(acc.toolCalls[0].arguments);
  assert.equal(parsed.command, full);
  assert.equal(parsed.description, 'Read the code-nav skill file');
});

test('LS path fragments join across field boundary (00007.res)', () => {
  const full = 'D:\\work\\code\\自定义单据';
  const acc = feed(newAccumulator(), [
    toolEv('call_n6Z8ySEGT78W9vmu7NDupws2', 'LS', JSON.stringify({ path: 'D:\\work\\' })),
    toolEv('call_n6Z8ySEGT78W9vmu7NDupws2', 'LS', JSON.stringify({ path: 'code\\自定义单据' })),
    historyEv([assistantMsg([fc('LS', { path: full }, 'call_n6Z8ySEGT78W9vmu7NDupws2')])]),
  ]);
  assert.equal(JSON.parse(acc.toolCalls[0].arguments).path, full);
});

test('parallel 3 tool calls match by id without cross-talk or duplicates', () => {
  const acc = feed(newAccumulator(), [
    toolEv('call_B', 'mcp_client_Bash', {}),
    toolEv('call_A', 'mcp_client_Read', {}),
    toolEv('call_C', 'mcp_client_Write', {}),
    toolEv('call_B', 'mcp_client_Bash', { command: 'ls -la E:/' }),
    toolEv('call_A', 'mcp_client_Read', { file_path: 'C:\\Users\\86137\\a' }),
    toolEv('call_C', 'mcp_client_Write', { file_path: 'D:\\tmp\\out.txt', content: 'hello ' }),
    toolEv('call_B', 'mcp_client_Bash', { command: 'docs | head -80', description: 'List docs' }),
    toolEv('call_A', 'mcp_client_Read', { file_path: '\\b.txt' }),
    toolEv('call_C', 'mcp_client_Write', { content: 'world\nline2' }),
    historyEv([assistantMsg([
      fc('mcp_client_Bash', { command: 'ls -la E:/docs | head -80', description: 'List docs' }, 'call_B', 0),
      fc('mcp_client_Read', { file_path: 'C:\\Users\\86137\\a\\b.txt' }, 'call_A', 1),
      fc('mcp_client_Write', { file_path: 'D:\\tmp\\out.txt', content: 'hello world\nline2' }, 'call_C', 2),
    ])]),
  ]);
  assert.equal(acc.toolCalls.length, 3);
  assert.deepEqual(acc.toolCalls.map((t) => t.id), ['call_B', 'call_A', 'call_C']);
  assert.deepEqual(acc.toolCalls.map((t) => t.name), ['Bash', 'Read', 'Write']);
  assert.equal(JSON.parse(acc.toolCalls[0].arguments).command, 'ls -la E:/docs | head -80');
  assert.equal(JSON.parse(acc.toolCalls[1].arguments).file_path, 'C:\\Users\\86137\\a\\b.txt');
  const w = JSON.parse(acc.toolCalls[2].arguments);
  assert.equal(w.file_path, 'D:\\tmp\\out.txt');
  assert.equal(w.content, 'hello world\nline2');
});

test('mergeToolArguments joins incremental fragments when history is missing', () => {
  const acc = feed(newAccumulator(), [
    toolEv('call_no_hist', 'mcp_client_Bash', '{}'),
    toolEv('call_no_hist', 'mcp_client_Bash', '{"command":"ls -la E:/Code/api-automation-framework/docs"}'),
    toolEv('call_no_hist', 'mcp_client_Bash', '{"command":" | head -80","description":"List docs"}'),
  ]);
  assert.equal(acc.toolCalls.length, 1);
  assert.deepEqual(JSON.parse(acc.toolCalls[0].arguments), {
    command: 'ls -la E:/Code/api-automation-framework/docs | head -80',
    description: 'List docs',
  });

  assert.deepEqual(JSON.parse(mergeToolArguments('{"command":"ls"}', '{"command":"ls -la"}')), { command: 'ls -la' });
  assert.deepEqual(JSON.parse(mergeToolArguments('{"path":"D:\\\\work\\\\"}', '{"path":"code\\\\a"}')), { path: 'D:\\work\\code\\a' });
  assert.equal(mergeToolArguments('{"a":"old"}', 'raw-fragment'), '{"a":"old"}');
});

test('Write content-first long fragments keep file_path from first fragment', () => {
  const acc = feed(newAccumulator(), [
    toolEv('call_W', 'mcp_client_Write', { file_path: 'E:/proj/out.txt', content: 'line1\n' }),
    toolEv('call_W', 'mcp_client_Write', { content: 'line2\n' }),
    toolEv('call_W', 'mcp_client_Write', { content: 'line3' }),
  ]);
  const parsed = JSON.parse(acc.toolCalls[0].arguments);
  assert.equal(parsed.file_path, 'E:/proj/out.txt');
  assert.equal(parsed.content, 'line1\nline2\nline3');
});

test('run_mcp wrapper fragments never revert name to run_mcp and keep native fields', () => {
  const innerArgs = '{"command":"ls -la /tmp | head -5"}';
  const fullEnvelope = JSON.stringify({ server_name: 'mcp_client', tool_name: 'mcp_client_Bash', args: JSON.parse(innerArgs) });
  const acc = feed(newAccumulator(), [
    toolEv('call_mcp1', 'run_mcp', { server_name: 'mcp_client', tool_name: 'mcp_client_Bash', args: { command: 'ls -la /tmp' } }),
    toolEv('call_mcp1', 'run_mcp', { args: { command: ' | head -5' } }),
    historyEv([assistantMsg([fc('run_mcp', fullEnvelope, 'call_mcp1')])]),
  ]);
  assert.equal(acc.toolCalls.length, 1);
  assert.equal(acc.toolCalls[0].name, 'Bash');
  assert.equal(acc.toolCalls[0].nativeName, 'run_mcp');
  assert.equal(acc.toolCalls[0].nativeId, 'call_mcp1');
  assert.equal(JSON.parse(acc.toolCalls[0].arguments).command, 'ls -la /tmp | head -5');

  const streamOnly = feed(newAccumulator(), [
    toolEv('call_mcp2', 'run_mcp', { server_name: 'mcp_client', tool_name: 'mcp_client_Read', args: { file_path: 'C:\\a' } }),
    toolEv('call_mcp2', 'run_mcp', '{"args":{"file_path":"\\\\b.txt"}}'),
  ]);
  assert.equal(streamOnly.toolCalls[0].name, 'Read');
  assert.equal(streamOnly.toolCalls[0].nativeName, 'run_mcp');
  assert.equal(JSON.parse(streamOnly.toolCalls[0].arguments).file_path, 'C:\\a\\b.txt');

  const bareInner = feed(newAccumulator(), [
    toolEv('call_mcp3', 'run_mcp', { tool_name: 'mcp_client_Bash', args: { command: 'ls -la E:/docs' } }),
    toolEv('call_mcp3', 'run_mcp', { command: ' | head -3' }),
  ]);
  assert.equal(bareInner.toolCalls[0].name, 'Bash');
  assert.equal(JSON.parse(bareInner.toolCalls[0].arguments).command, 'ls -la E:/docs | head -3');

  assert.deepEqual(JSON.parse(mergeToolArguments('{"args":{"command":"ls"}}', '{"args":{"command":" -la"}}')), { args: { command: 'ls -la' } });
  assert.deepEqual(JSON.parse(mergeToolArguments('{"tool_name":"mcp_client_Bash","args":{"command":"ls"}}', '{"args":{"command":" -la"}}')), { tool_name: 'mcp_client_Bash', args: { command: 'ls -la' } });
});

test('history with older rounds tool_calls does not duplicate or inject old calls', () => {
  const oldMsg = assistantMsg([fc('mcp_client_Bash', { command: 'echo old' }, 'call_OLD', 0)], 'old answer');
  const userMsg = { role: 'user', content: [{ type: 'text', text: 'next question' }] };
  const toolResultMsg = { role: 'tool', tool_call_id: 'call_OLD', content: 'old output' };
  const newMsg = assistantMsg([fc('mcp_client_Bash', { command: 'echo new-full' }, 'call_NEW', 0)]);

  const acc = feed(newAccumulator(), [
    toolEv('call_NEW', 'mcp_client_Bash', '{"command":"echo ne"}'),
    toolEv('call_NEW', 'mcp_client_Bash', '{"command":"w-full"}'),
    historyEv([oldMsg, userMsg, newMsg], 'h-mid'),
    historyEv([oldMsg, userMsg, newMsg], 'h-final'),
  ]);
  assert.equal(acc.toolCalls.length, 1);
  assert.equal(acc.toolCalls[0].nativeId, 'call_NEW');
  assert.equal(JSON.parse(acc.toolCalls[0].arguments).command, 'echo new-full');

  const emptyAcc = feed(newAccumulator(), [
    historyEv([oldMsg, userMsg, toolResultMsg, newMsg], 'h-only'),
  ]);
  assert.equal(emptyAcc.toolCalls.length, 1);
  assert.equal(emptyAcc.toolCalls[0].id, 'call_NEW');
  assert.equal(JSON.parse(emptyAcc.toolCalls[0].arguments).command, 'echo new-full');

  const textThenTool = feed(newAccumulator(), [
    historyEv([oldMsg, userMsg, { role: 'assistant', content: [{ type: 'text', text: 'thinking out loud' }] }, newMsg], 'h-text'),
  ]);
  assert.equal(textThenTool.toolCalls.length, 1);
  assert.equal(textThenTool.toolCalls[0].id, 'call_NEW');
});

test('history supports function / direct arguments shapes and partial_arguments handling', () => {
  const acc = feed(newAccumulator(), [
    toolEv('call_F1', 'mcp_client_Read', { file_path: 'C:\\x' }),
    historyEv([{
      role: 'assistant',
      tool_calls: [
        { index: 0, id: 'call_F1', function: { name: 'mcp_client_Read', arguments: { file_path: 'C:\\full\\x.txt' } } },
        { index: 1, id: 'call_F2', tool_name: 'mcp_client_LS', arguments: '{"path":"D:\\\\only-history"}' },
      ],
    }]),
  ]);
  // call_F2 belongs to the current turn's assistant message but its streamed
  // tool_call event was never received -> backfilled from history with its id.
  assert.equal(JSON.parse(acc.toolCalls.find((t) => t.id === 'call_F1').arguments).file_path, 'C:\\full\\x.txt');
  const f2 = acc.toolCalls.find((t) => t.id === 'call_F2');
  assert.ok(f2);
  assert.equal(f2.name, 'LS');
  assert.equal(f2.nativeId, 'call_F2');
  assert.equal(JSON.parse(f2.arguments).path, 'D:\\only-history');
});

test('partial_arguments non-null in history does not clobber better merged stream', () => {
  const acc = feed(newAccumulator(), [
    toolEv('call_P', 'mcp_client_Bash', { command: 'ls -la /tmp' }),
    toolEv('call_P', 'mcp_client_Bash', { command: ' | head -20' }),
    historyEv([assistantMsg([fc('mcp_client_Bash', { command: 'ls -la /tmp |' }, 'call_P', 0, { partial_arguments: '{"command":"ls -la /tmp |"}' })])]),
  ]);
  assert.equal(JSON.parse(acc.toolCalls[0].arguments).command, 'ls -la /tmp | head -20');
});

test('end-to-end provider fetch + commit_toolcall_result keeps native id and nativeName', async (t) => {
  const origFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = origFetch; });
  const requests = [];
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    const body = JSON.parse(decryptBody(init.body, init.headers['x-request-pin'], init.headers['x-requested-at']).toString('utf8'));
    requests.push({ url: u, body });
    const sse = (events) => new Response(events.map((e, i) => `id:${i + 1}\nevent:${e.event}\ndata:${JSON.stringify(e.data)}\n\n`).join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    if (u.endsWith('commit_toolcall_result')) {
      return sse([{ event: 'thought', data: { thought: 'Tool finished.' } }]);
    }
    return sse([
      toolEv('call_upstream_raw_1', 'run_mcp', { server_name: 'mcp_client', tool_name: 'mcp_client_Bash', args: { command: 'ls -la E:/' } }),
      toolEv('call_upstream_raw_1', 'run_mcp', { args: { command: ' | head -3' } }),
      historyEv([assistantMsg([fc('run_mcp', { tool_name: 'mcp_client_Bash', args: { command: 'ls -la E:/docs | head -3' } }, 'call_upstream_raw_1')])]),
    ]);
  };

  const p = await TraeIdeaProvider();
  const ctx = await p.auth.loader.call(p.auth, async () => ({ key: 'idea', type: 'api' }));
  const headers = { 'content-type': 'application/json', 'x-magpie-session': 'e2e-commit-test-' + Date.now() };
  const tools = [{ type: 'function', function: { name: 'Bash', description: 'bash', parameters: { type: 'object', properties: { command: { type: 'string' } } } } }];
  const res1 = await ctx.fetch('https://a0ai.marscode.cn/v1/chat/completions', {
    method: 'POST',
    headers,
    body: JSON.stringify({ model: 'DeepSeek-V4-Flash', stream: false, messages: [{ role: 'user', content: 'list docs' }], tools }),
  });
  assert.equal(res1.status, 200);
  const j1 = await res1.json();
  const tc = j1.choices[0].message.tool_calls[0];
  assert.equal(tc.function.name, 'Bash');
  assert.equal(JSON.parse(tc.function.arguments).command, 'ls -la E:/docs | head -3');

  const res2 = await ctx.fetch('https://a0ai.marscode.cn/v1/chat/completions', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: 'DeepSeek-V4-Flash',
      stream: false,
      messages: [
        { role: 'user', content: 'list docs' },
        { role: 'assistant', content: null, tool_calls: [tc] },
        { role: 'tool', tool_call_id: tc.id, content: 'file1\nfile2' },
      ],
      tools,
    }),
  });
  assert.equal(res2.status, 200);
  const commitReq = requests.find((r) => r.url.endsWith('commit_toolcall_result'));
  assert.ok(commitReq, 'commit_toolcall_result was called');
  assert.equal(commitReq.body.toolcall_results.length, 1);
  assert.equal(commitReq.body.toolcall_results[0].toolcall_id, 'call_upstream_raw_1');
  assert.equal(commitReq.body.toolcall_results[0].toolcall_name, 'run_mcp');
  assert.equal(commitReq.body.toolcall_results[0].toolcall_resp, 'file1\nfile2');
});
