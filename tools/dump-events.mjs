import fs from 'node:fs';
const base = new URL('../logs/exchanges/', import.meta.url);
const raw = fs.readFileSync(base + '00005.res', 'utf8');
const blocks = raw.split(/\n\n+/).filter(Boolean);
const events = [];
for (const b of blocks) {
  let id = '', ev = '', data = '';
  for (const l of b.split(/\n/)) {
    if (l.startsWith('id:')) id = l.slice(3).trim();
    else if (l.startsWith('event:')) ev = l.slice(6).trim();
    else if (l.startsWith('data:')) data += l.slice(5).trim();
  }
  events.push({ id, ev, data });
}
const pick = (n) => events.find((e) => e.id === String(n));
for (const n of [2, 6, 14]) {
  const e = pick(n);
  console.log(`\n===== #${n} ${e.ev} =====`);
  try { console.log(JSON.stringify(JSON.parse(e.data), null, 1).slice(0, 6000)); } catch { console.log(e.data.slice(0, 2000)); }
}
console.log('\n===== #4,#5,#15,#16,#17 =====');
for (const n of [4,5,15,16,17]) console.log(`#${n} ${pick(n).ev}: ${pick(n).data}`);
