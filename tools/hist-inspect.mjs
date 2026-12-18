import fs from 'node:fs';
const base = new URL('../logs/exchanges/', import.meta.url);
function events(id) {
  const raw = fs.readFileSync(base + id + '.res', 'utf8');
  const out = [];
  for (const b of raw.split(/\n\n+/).filter(Boolean)) {
    let eid = '', ev = '', data = '';
    for (const l of b.split(/\n/)) {
      if (l.startsWith('id:')) eid = l.slice(3).trim();
      else if (l.startsWith('event:')) ev = l.slice(6).trim();
      else if (l.startsWith('data:')) data += l.slice(5).trim();
    }
    out.push({ eid, ev, data });
  }
  return out;
}
const e7 = events('00007').find((e) => e.ev === 'history' && e.eid === '14');
const h7 = JSON.parse(e7.data).history_data;
console.log('00007 #14 history_data.messages:', h7.messages.slice(0, 3000));
const e9 = events('00009').find((e) => e.ev === 'history' && e.eid === '1');
const h9 = JSON.parse(e9.data).history_data;
console.log('\n00009 #1 history_data.messages:', h9.messages.slice(0, 2500));
const e9b = events('00009').filter((e) => e.ev === 'history').pop();
console.log('\n00009 last history messages:', JSON.parse(e9b.data).history_data.messages.slice(0, 1500));
