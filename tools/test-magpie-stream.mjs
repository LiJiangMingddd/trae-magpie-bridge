const res = await fetch('http://127.0.0.1:3425/v1/chat/completions', {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: 'Bearer magpie' },
  body: JSON.stringify({
    model: 'group/all-deepseek-v4.1-flash',
    stream: true,
    stream_options: { include_usage: true },
    messages: [
      { role: 'system', content: 'You are a coding agent. Use tools when needed.' },
      { role: 'user', content: 'List the files in the current project root with the LS tool' },
    ],
    tools: [{ type: 'function', function: { name: 'LS', description: 'List files and directories at a path', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } }],
    tool_choice: 'auto',
  }),
});
console.log('status', res.status, res.headers.get('content-type'));
const reader = res.body.getReader();
const dec = new TextDecoder();
let buf = '', n = 0;
while (true) {
  const { done, value } = await reader.read();
  if (done) break;
  buf += dec.decode(value, { stream: true });
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line || !line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (data === '[DONE]') { console.log('DONE'); continue; }
    if (n++ < 14) console.log(data.slice(0, 300));
  }
}
console.log('lines', n);
