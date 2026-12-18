import fs from 'node:fs';
const raw = fs.readFileSync(new URL('../logs/exchanges/00007.res', import.meta.url), 'utf8');
for (const m of raw.matchAll(/event:tool_call\ndata:(.*)/g)) {
  const j = JSON.parse(m[1]);
  console.log('toolcall_id=', j.toolcall_id, 'name=', j.tool_name, 'args=', JSON.stringify(j.arguments), 'len=', j.arguments.length);
}
