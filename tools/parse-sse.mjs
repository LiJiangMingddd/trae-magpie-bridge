import fs from 'node:fs';
const base = new URL('../logs/exchanges/', import.meta.url);
const raw = fs.readFileSync(base + '00005.res', 'utf8');
const blocks = raw.split(/\n\n+/).filter(Boolean);
console.log('blocks=' + blocks.length + ' len=' + raw.length);
for (const b of blocks) {
  const lines = b.split(/\n/);
  let id = '', ev = '', data = '';
  for (const l of lines) {
    if (l.startsWith('id:')) id = l.slice(3).trim();
    else if (l.startsWith('event:')) ev = l.slice(6).trim();
    else if (l.startsWith('data:')) data += l.slice(5).trim();
  }
  let summary = data;
  try {
    const j = JSON.parse(data);
    summary = JSON.stringify(j).slice(0, 420);
  } catch {}
  console.log(`#${id} [${ev}] ${summary}`);
}
