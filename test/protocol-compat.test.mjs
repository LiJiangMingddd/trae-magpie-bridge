import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeToolChoice,
  disableParallel,
  normalizeTools,
  filterUpstreamToolCalls,
  applyToolChoiceToResponse,
  satisfiesToolChoice,
  buildToolDirectives,
  filterToolsForChoice,
  readMaxTokens,
  applyStopSequences,
  applyOutputLimits,
  classifyToolResult,
  buildCommitToolResult,
  buildTranscriptPrompt,
} from '../magpie-provider/lib/request-policy.mjs';
import {
  createThinkState,
  pushThinkText,
  flushThinkText,
  extractToolCallsFromMarkup,
  stripToolMarkupText,
  extractForcedArgsFromText,
} from '../magpie-provider/lib/content-filter.mjs';
import {
  resolveWorkDir,
  sessionIdentityOf,
  findCompatibleState,
  hashMessageList,
} from '../magpie-provider/lib/session-state.mjs';
import { __testing } from '../magpie-provider/trae-idea-provider.mjs';

const { newAccumulator, absorbEvent } = __testing;

const TOOLS = [
  { type: 'function', function: { name: 'Read', description: 'Read a file', parameters: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] } } },
  { type: 'function', function: { name: 'Bash', description: 'Run shell command', parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } } },
  { type: 'function', function: { name: 'StructuredOutput', description: 'Return structured result', parameters: { type: 'object', properties: { type: { type: 'string' }, answer: { type: 'string' } }, required: ['type', 'answer'] } } },
];

test('normalizeToolChoice handles strings, OpenAI and Anthropic objects', () => {
  assert.equal(normalizeToolChoice({}), 'auto');
  assert.equal(normalizeToolChoice({ tool_choice: 'auto' }), 'auto');
  assert.equal(normalizeToolChoice({ tool_choice: 'none' }), 'none');
  assert.equal(normalizeToolChoice({ tool_choice: { type: 'none' } }), 'none');
  assert.equal(normalizeToolChoice({ tool_choice: 'required' }), 'required');
  assert.equal(normalizeToolChoice({ tool_choice: { type: 'any' } }), 'required');
  assert.deepEqual(normalizeToolChoice({ tool_choice: { type: 'tool', name: 'Read' } }), { name: 'Read' });
  assert.deepEqual(normalizeToolChoice({ tool_choice: { type: 'function', function: { name: 'Bash' } } }), { name: 'Bash' });
  assert.deepEqual(normalizeToolChoice({ tool_choice: { name: 'StructuredOutput' } }), { name: 'StructuredOutput' });
});

test('disableParallel reads both top-level and tool_choice.disable_parallel_tool_use', () => {
  assert.equal(disableParallel({ parallel_tool_calls: false }), true);
  assert.equal(disableParallel({ parallel_tool_calls: true }), false);
  assert.equal(disableParallel({ tool_choice: { type: 'auto', disable_parallel_tool_use: true } }), true);
});

test('tool_choice:none filters out upstream tool calls and never exposes internal names', () => {
  const upstream = [
    { id: 'call_1', name: 'Read', arguments: '{"file_path":"a"}' },
    { id: 'call_2', name: 'finish', arguments: '{}' },
    { id: 'call_3', name: 'Shell', arguments: '{}' },
    { id: 'call_4', name: 'run_mcp', arguments: '{}' },
  ];
  assert.deepEqual(filterUpstreamToolCalls(upstream, new Set(['Read', 'Bash']), { tool_choice: 'none' }), []);
  const acc = { toolCalls: upstream, content: 'ok', finish: 'tool_calls' };
  applyToolChoiceToResponse(acc, { tools: TOOLS, tool_choice: 'none' });
  assert.equal(acc.toolCalls.length, 0);
  assert.equal(acc.finish, 'stop');
  const allowed = filterUpstreamToolCalls(upstream, new Set(['Read', 'Bash']), { tool_choice: 'auto' });
  assert.deepEqual(allowed.map((t) => t.name), ['Read']);
});

test('forced tool_choice narrows upstream tool list and emits strong prompt directive', () => {
  const normalized = normalizeTools(TOOLS);
  const narrowed = filterToolsForChoice(normalized, { tool_choice: { type: 'function', function: { name: 'Read' } } });
  assert.deepEqual(narrowed.map((t) => t.name), ['Read']);
  const dir = buildToolDirectives({ tool_choice: { type: 'tool', name: 'Read' } }, narrowed);
  assert.match(dir, /"Read"/);
  assert.match(dir, /forbidden to call any other tool/i);
  assert.equal(filterToolsForChoice(normalized, { tool_choice: 'none' }).length, 0);
  assert.equal(filterToolsForChoice(normalized, { tool_choice: 'required' }).length, 3);
  assert.match(buildToolDirectives({ tool_choice: 'required' }), /MUST call at least one/i);
});

test('parallel_tool_calls:false truncates toolCalls to one and adds prompt rule', () => {
  const acc = {
    toolCalls: [
      { id: 'c1', name: 'Read', arguments: '{"file_path":"a"}' },
      { id: 'c2', name: 'Bash', arguments: '{"command":"ls"}' },
      { id: 'c3', name: 'Read', arguments: '{"file_path":"b"}' },
    ],
    content: '',
  };
  applyToolChoiceToResponse(acc, { tools: TOOLS, parallel_tool_calls: false });
  assert.equal(acc.toolCalls.length, 1);
  assert.equal(acc.toolCalls[0].id, 'c1');
  assert.equal(acc.finish, 'tool_calls');
  assert.match(buildToolDirectives({ parallel_tool_calls: false }), /at most ONE tool per turn/i);
});

test('forced tool fallback wraps JSON text into StructuredOutput tool_calls', () => {
  const chat = { tools: TOOLS, tool_choice: { type: 'tool', name: 'StructuredOutput' } };
  const content = 'Here is the result:\n```json\n{"type":"final","answer":"42"}\n```';
  const allNorm = normalizeTools(TOOLS);
  assert.equal(satisfiesToolChoice([], content, chat, new Set(allNorm.map((t) => t.name)), allNorm), true);
  const acc = { toolCalls: [{ id: 'x', name: 'Bash', arguments: '{"command":"ls"}' }], content };
  applyToolChoiceToResponse(acc, chat);
  assert.equal(acc.toolCalls.length, 1);
  assert.equal(acc.toolCalls[0].name, 'StructuredOutput');
  assert.deepEqual(JSON.parse(acc.toolCalls[0].arguments), { type: 'final', answer: '42' });
  assert.equal(extractForcedArgsFromText('{"foo":1}', 'StructuredOutput', allNorm), null);
});

test('streaming <think> state machine handles tags split across arbitrary chunk boundaries', () => {
  const pieces = ['Before <th', 'ink>inner rea', 'son</thi', 'nk> after', ' more'];
  const st = createThinkState();
  let content = '';
  let reasoning = '';
  for (const p of pieces) {
    const r = pushThinkText(st, p);
    content += r.content;
    reasoning += r.reasoning;
  }
  const tail = flushThinkText(st);
  content += tail.content;
  reasoning += tail.reasoning;
  assert.equal(content, 'Before  after more');
  assert.equal(reasoning, 'inner reason');
});

test('absorbEvent strips <think> inside thought body from content into reasoning', () => {
  const acc = newAccumulator();
  absorbEvent(acc, { event: 'thought', data: { thought: 'visible <th' } });
  absorbEvent(acc, { event: 'thought', data: { thought: 'ink>secret</think> rest' } });
  absorbEvent(acc, { event: 'thought', data: { thought: ' done' } });
  __testing.finalizeAccumulator(acc, {});
  assert.equal(acc.reasoning, 'secret');
  assert.equal(acc.content, 'visible  rest done');
});

test('history text reconciliation covers normal, history-first, and partial-thought orders without duplication', () => {
  const histEv = (text, extra = {}) => ({
    event: 'history',
    data: {
      agent_run_id: 'run-1',
      history_data: {
        history_id: 'h' + Math.random(),
        conversation_id: 'c1',
        source: 'llm_default',
        messages: JSON.stringify({ raw_messages: [{ role: 'assistant', content: [{ type: 'text', text }] }] }),
        ...extra,
      },
    },
  });

  const a1 = newAccumulator();
  let emitted1 = '';
  const h1 = { onContent: (t) => { emitted1 += t; }, onHistoryText: (t) => { emitted1 += t; } };
  absorbEvent(a1, { event: 'task_created', data: { agent_run_id: 'run-1' } });
  absorbEvent(a1, { event: 'thought', data: { thought: 'Hello ' } }, h1);
  absorbEvent(a1, { event: 'thought', data: { thought: 'world' } }, h1);
  absorbEvent(a1, histEv('Hello world'), h1);
  __testing.finalizeAccumulator(a1, h1);
  assert.equal(a1.content, 'Hello world');
  assert.equal(emitted1, 'Hello world');

  const a2 = newAccumulator();
  let emitted2 = '';
  const h2 = { onContent: (t) => { emitted2 += t; }, onHistoryText: (t) => { emitted2 += t; } };
  absorbEvent(a2, { event: 'task_created', data: { agent_run_id: 'run-1' } });
  absorbEvent(a2, histEv('Complete answer text'), h2);
  absorbEvent(a2, { event: 'thought', data: { thought: 'Complete ' } }, h2);
  absorbEvent(a2, { event: 'thought', data: { thought: 'answer text' } }, h2);
  __testing.finalizeAccumulator(a2, h2);
  assert.equal(a2.content, 'Complete answer text');
  assert.equal(emitted2, 'Complete answer text');

  const a3 = newAccumulator();
  let emitted3 = '';
  const h3 = { onContent: (t) => { emitted3 += t; }, onHistoryText: (t) => { emitted3 += t; } };
  absorbEvent(a3, { event: 'task_created', data: { agent_run_id: 'run-1' } });
  absorbEvent(a3, { event: 'thought', data: { thought: 'Hello' } }, h3);
  absorbEvent(a3, histEv('Hello full tail'), h3);
  __testing.finalizeAccumulator(a3, h3);
  assert.equal(a3.content, 'Hello full tail');
  assert.equal(emitted3, 'Hello full tail');
});

test('history from earlier round or user_input echo never overwrites current reply text', () => {
  const acc = newAccumulator();
  let emitted = '';
  const h = { onContent: (t) => { emitted += t; }, onHistoryText: (t) => { emitted += t; } };
  absorbEvent(acc, { event: 'task_created', data: { agent_run_id: 'run-current' } });
  absorbEvent(acc, {
    event: 'history',
    data: {
      agent_run_id: 'run-current',
      history_data: {
        history_id: 'h-old',
        source: 'user_input',
        messages: JSON.stringify({ raw_messages: [{ role: 'assistant', content: [{ type: 'text', text: 'OLD PREVIOUS ASSISTANT TEXT' }] }, { role: 'user', content: 'new prompt' }] }),
      },
    },
  }, h);
  absorbEvent(acc, { event: 'thought', data: { thought: 'NEW ANSWER' } }, h);
  __testing.finalizeAccumulator(acc, h);
  assert.equal(acc.content, 'NEW ANSWER');
  assert.equal(emitted, 'NEW ANSWER');

  const acc2 = newAccumulator();
  absorbEvent(acc2, { event: 'task_created', data: { agent_run_id: 'run-2' } });
  absorbEvent(acc2, {
    event: 'history',
    data: {
      agent_run_id: 'run-previous',
      history_data: {
        history_id: 'h-prev',
        source: 'llm_default',
        messages: JSON.stringify({ raw_messages: [{ role: 'assistant', content: [{ type: 'text', text: 'STALE' }] }] }),
      },
    },
  });
  assert.equal(acc2.historyText, '');
  assert.equal(acc2.content, '');
});

test('native finish / ReplyUser / run_mcp events never become client tool calls', () => {
  const acc = newAccumulator();
  absorbEvent(acc, { event: 'tool_call', data: { toolcall_id: 't_fin', tool_name: 'finish', arguments: '{"message":"done"}' } });
  absorbEvent(acc, { event: 'tool_call', data: { toolcall_id: 't_ru', tool_name: 'ReplyUser', arguments: '{}' } });
  absorbEvent(acc, { event: 'tool_call', data: { toolcall_id: 't_b', tool_name: 'mcp_client_Bash', arguments: '{"command":"ls"}' } });
  assert.deepEqual(acc.toolCalls.map((t) => t.name), ['Bash']);
});

test('max_tokens output truncation sets finish=length and stop sequences truncate cleanly', () => {
  assert.equal(readMaxTokens({ max_tokens: 24 }), 24);
  assert.equal(readMaxTokens({ max_completion_tokens: 16 }), 16);
  const acc1 = { toolCalls: [], content: 'A'.repeat(400) };
  applyOutputLimits(acc1, { max_tokens: 16 });
  assert.equal(acc1.finish, 'length');
  assert.ok(acc1.content.length <= 25 && acc1.content.length >= 8);

  const acc2 = { toolCalls: [], content: 'First sentence. STOP right here' };
  applyOutputLimits(acc2, { stop: ['STOP'] });
  assert.equal(acc2.content, 'First sentence. ');
  assert.equal(acc2.finish, 'stop');
  assert.equal(applyStopSequences('abcENDdef', ['END']).text, 'abc');

  const acc3 = { toolCalls: [{ id: 'c1', name: 'Bash', arguments: '{"command":"echo hello world"}' }], content: '' };
  applyOutputLimits(acc3, { max_tokens: 4 });
  assert.equal(acc3.toolCalls[0].arguments, '{"command":"echo hello world"}');
  assert.equal(acc3.finish, 'tool_calls');
});

test('is_error and error text map to commit toolcall_status=failed with error_message', () => {
  const pending = { agentRunId: 'run-9', nativeId: 'call_native_9', nativeName: 'run_mcp' };
  const c1 = classifyToolResult({ role: 'tool', content: 'Permission denied by user', is_error: true });
  assert.equal(c1.status, 'failed');
  assert.equal(c1.errorMessage, 'Permission denied by user');
  const b1 = buildCommitToolResult(pending, { role: 'tool', content: 'Permission denied by user', is_error: true });
  assert.equal(b1.toolcall_status, 'failed');
  assert.equal(b1.toolcall_error_message, 'Permission denied by user');
  assert.equal(b1.toolcall_resp, '');
  assert.equal(b1.toolcall_id, 'call_native_9');

  const c2 = classifyToolResult({ role: 'tool', content: 'Exit code 1\nsome failure' });
  assert.equal(c2.status, 'failed');
  assert.equal(classifyToolResult({ role: 'tool', content: '<tool_use_error>bad</tool_use_error>' }).status, 'failed');
  assert.equal(classifyToolResult({ role: 'tool', content: 'file contents here' }).status, 'success');
  assert.equal(classifyToolResult({ role: 'tool', content: '' }).resp, '(empty output)');

  const skipped = buildCommitToolResult(pending, null, 'skipped');
  assert.equal(skipped.toolcall_status, 'failed');
  assert.match(skipped.toolcall_error_message, /skipped/i);
});

test('resolveWorkDir uses header (with URL encoding), system prompt patterns, then env fallback', () => {
  const req = { headers: new Headers({ 'x-magpie-work-dir': 'E%3A%5Cwork%20dir' }) };
  assert.equal(resolveWorkDir({ messages: [] }, req, {}, { cwd: () => 'D:\\fallback' }), 'E:\\work dir');
  const chatCC = { messages: [{ role: 'system', content: 'You are Claude Code.\nEnvironment:\n - Primary working directory: E:\\Code\\api-automation-framework\n - Platform: win32' }, { role: 'user', content: 'hi' }] };
  assert.equal(resolveWorkDir(chatCC, null, {}, { cwd: () => 'D:\\fallback', env: {} }), 'E:\\Code\\api-automation-framework');
  const chatCodex = { messages: [{ role: 'user', content: '<env>\n<cwd>D:/work/proj</cwd>\n</env>' }] };
  assert.equal(resolveWorkDir(chatCodex, null, {}, { cwd: () => '/fallback', env: {} }), 'D:/work/proj');
  const chatPlain = { messages: [{ role: 'user', content: 'Working directory: /home/alice/project.' }] };
  assert.equal(resolveWorkDir(chatPlain, null, {}, { cwd: () => '/fallback', env: {} }), '/home/alice/project');
  assert.equal(resolveWorkDir({ messages: [] }, null, {}, { cwd: () => 'D:\\cwd', env: { TRAE_IDEA_WORKSPACE: 'D:\\from-env' } }), 'D:\\from-env');
});

test('session identity isolates first-user differences, session headers and subagents', () => {
  const longCommon = 'P'.repeat(1200);
  const chatA = { messages: [{ role: 'system', content: 'You are Claude Code' }, { role: 'user', content: longCommon + ' remember 1111' }] };
  const chatB = { messages: [{ role: 'system', content: 'You are Claude Code' }, { role: 'user', content: longCommon + ' remember 2222' }] };
  const idA = sessionIdentityOf(chatA, null, {}, 'm');
  const idB = sessionIdentityOf(chatB, null, {}, 'm');
  assert.notEqual(idA.prefixHash, idB.prefixHash);
  assert.notEqual(idA.bucketKey, idB.bucketKey);
  const withHdr = sessionIdentityOf(chatA, null, { headers: { 'x-magpie-session': 's1' } }, 'm');
  const withSub = sessionIdentityOf(chatA, null, { headers: { 'x-magpie-session': 's1', 'x-magpie-subagent': 'sub1' } }, 'm');
  assert.notEqual(withHdr.bucketKey, withSub.bucketKey);
});

function fakeState(overrides = {}) {
  return {
    model: 'm',
    bucketKey: 'bk',
    lastMsgCount: 1,
    msgHashes: hashMessageList([{ role: 'user', content: 'hi' }]),
    lastAssistantText: 'reply text',
    lastToolCallIds: [],
    pending: new Map(),
    historyIds: ['h1'],
    updatedAt: Date.now(),
    lastFingerprint: 'fp1',
    ...overrides,
  };
}

test('findCompatibleState: follow-up hits existing state while divergent tail starts new branch', () => {
  const prefix = [{ role: 'system', content: 'sys' }, { role: 'user', content: 'common start' }];
  const hdr = { headers: { 'x-magpie-session': 'same-s' } };
  const bk = sessionIdentityOf({ messages: prefix }, null, hdr, 'm').bucketKey;
  const sA = fakeState({
    bucketKey: bk,
    lastMsgCount: 2,
    msgHashes: hashMessageList(prefix),
    lastAssistantText: 'I remember 1111',
    lastFingerprint: 'fpA',
    updatedAt: 2000,
  });
  const followA = { messages: [...prefix, { role: 'assistant', content: 'I remember 1111' }, { role: 'user', content: 'what number?' }] };
  const resA = findCompatibleState([sA], { chat: followA, req: null, init: { headers: { 'x-magpie-session': 'same-s' } }, model: 'm' });
  assert.equal(resA.mode, 'history');
  assert.equal(resA.state, sA);

  const branchB = { messages: [...prefix, { role: 'assistant', content: 'I remember 2222' }, { role: 'user', content: 'what number?' }] };
  const resB = findCompatibleState([sA], { chat: branchB, req: null, init: { headers: { 'x-magpie-session': 'same-s' } }, model: 'm' });
  assert.equal(resB.mode === 'commit' || resB.mode === 'history', false);
});

test('findCompatibleState: pure partial tool results use commit, partial+user text uses transcript', () => {
  const u = { role: 'user', content: 'run three tools' };
  const bk = sessionIdentityOf({ messages: [u] }, null, {}, 'm').bucketKey;
  const a = { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'Bash', arguments: '{}' } }, { id: 'c2', type: 'function', function: { name: 'Bash', arguments: '{}' } }] };
  const pending = new Map([
    ['c1', { id: 'c1', nativeId: 'n1', nativeName: 'run_mcp' }],
    ['c2', { id: 'c2', nativeId: 'n2', nativeName: 'run_mcp' }],
  ]);
  const st = fakeState({ bucketKey: bk, lastMsgCount: 1, msgHashes: hashMessageList([u]), lastToolCallIds: ['c1', 'c2'], pending });

  const purePartial = findCompatibleState([st], { chat: { messages: [u, a, { role: 'tool', tool_call_id: 'c1', content: 'out1' }] }, req: null, init: {}, model: 'm' });
  assert.equal(purePartial.mode, 'commit');
  assert.equal(purePartial.turn.pendingToolResults.length, 1);
  assert.equal(purePartial.turn.pending.length, 2);

  const withUser = findCompatibleState([st], { chat: { messages: [u, a, { role: 'tool', tool_call_id: 'c1', content: 'out1' }, { role: 'user', content: 'reply ONLY: PINEAPPLE' }] }, req: null, init: {}, model: 'm' });
  assert.equal(withUser.mode, 'transcript');

  const interrupt = findCompatibleState([st], { chat: { messages: [u, a, { role: 'user', content: 'Stop! Reply STOPPED' }] }, req: null, init: {}, model: 'm' });
  assert.equal(interrupt.mode, 'transcript');

  const tp = buildTranscriptPrompt([u, a, { role: 'user', content: 'Stop! Reply STOPPED' }]);
  assert.match(tp.prompt, /Stop! Reply STOPPED/);
  assert.match(tp.prompt, /cancelled by user/);
  assert.match(tp.prompt, /re-run/i);
});

test('transcript includes tool results, is_error flags, image attachments and unexecuted tool notes', () => {
  const msgs = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] },
    { role: 'assistant', content: '', tool_calls: [{ id: 't1', type: 'function', function: { name: 'Bash', arguments: '{"command":"x"}' } }] },
    { role: 'tool', tool_call_id: 't1', content: 'Access denied', is_error: true },
    { role: 'user', content: 'reply with PINEAPPLE' },
  ];
  const { prompt, imageUrls } = buildTranscriptPrompt(msgs);
  assert.equal(imageUrls.length, 1);
  assert.match(prompt, /\[image attached\]/);
  assert.match(prompt, /status="failed"/);
  assert.match(prompt, /Access denied/);
  assert.match(prompt, /reply with PINEAPPLE/);
});

test('markup extractor recovers <tool_call> and DSML calls for client tools and strips them under none', () => {
  const tcText = 'Sure:\n<tool_call>\n{"name":"Read","arguments":{"file_path":"C:/a.txt"}}\n</tool_call>';
  const calls = extractToolCallsFromMarkup(tcText, new Set(['Read', 'Bash']));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'Read');
  assert.equal(JSON.parse(calls[0].arguments).file_path, 'C:/a.txt');
  assert.equal(stripToolMarkupText(tcText), 'Sure:');

  const dsml = '<｜DSML｜invoke name="Bash"><｜DSML｜parameter name="command">ls -la</｜DSML｜parameter></｜DSML｜invoke>';
  const dcalls = extractToolCallsFromMarkup(dsml, ['Bash']);
  assert.equal(dcalls.length, 1);
  assert.deepEqual(JSON.parse(dcalls[0].arguments), { command: 'ls -la' });
  assert.equal(stripToolMarkupText(dsml), '');

  const acc = { toolCalls: [], content: 'Here you go <｜DSML｜tool_calls>garbage</｜DSML｜tool_calls> tail' };
  applyToolChoiceToResponse(acc, { tools: TOOLS, tool_choice: 'none' });
  assert.equal(acc.toolCalls.length, 0);
  assert.doesNotMatch(acc.content, /DSML|tool_call/);
});
