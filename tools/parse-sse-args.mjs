import fs from 'node:fs';
const base = new URL('../logs/exchanges/', import.meta.url);
for (const id of process.argv.slice(2)) {
  const raw = fs.readFileSync(base + id + '.res', 'utf8');
  const blocks = raw.split(/\n\n+/).filter(Boolean);
  console.log(`\n########## ${id} blocks=${blocks.length} len=${raw.length} ##########`);
  for (const b of blocks) {
    let eid = '', ev = '', data = '';
    for (const l of b.split(/\n/)) {
      if (l.startsWith('id:')) eid = l.slice(3).trim();
      else if (l.startsWith('event:')) ev = l.slice(6).trim();
      else if (l.startsWith('data:')) data += l.slice(5).trim();
    }
    let s = data;
    try {
      const j = JSON.parse(data);
      s = JSON.stringify(j);
    } catch {}
    console.log(`#${eid} [${ev}] ${s.slice(0, 520)}`);
  }
}
