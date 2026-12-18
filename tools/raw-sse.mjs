import fs from 'node:fs';
const base = new URL('../logs/exchanges/', import.meta.url);
for (const id of ['00007','00009']) {
  const raw = fs.readFileSync(base + id + '.res', 'utf8');
  console.log(`===== ${id} raw first 900 =====`);
  console.log(raw.slice(0, 900));
  if (id === '00007') {
    const i = raw.indexOf('event:tool_call');
    console.log('--- tool_call raw ---');
    console.log(raw.slice(i - 10, i + 900));
  }
}
