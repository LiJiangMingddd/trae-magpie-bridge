import fs from 'node:fs';
import { decryptBody } from '../lib/crypto.mjs';
const dir = new URL('../logs/exchanges/', import.meta.url);
const idx = fs.readFileSync(new URL('../logs/index.jsonl', import.meta.url), 'utf8').trim().split('\n').map(JSON.parse);
for (const id of process.argv.slice(2)) {
  const m = idx.find((x) => x.id === id);
  const body = fs.readFileSync(new URL(id + '.req', dir), 'utf8');
  try {
    let plain = decryptBody(body, m.reqHeaders['x-request-pin'], m.reqHeaders['x-requested-at']);
    if (Buffer.isBuffer(plain)) plain = plain.toString('utf8');
    fs.writeFileSync(new URL(id + '.req.dec.json', dir), plain);
    let j; try { j = JSON.parse(plain); } catch {}
    console.log(id, 'OK len=' + plain.length, j ? 'keys=' + Object.keys(j).join(',') : plain.slice(0, 200));
  } catch (e) {
    console.log(id, 'FAIL', e.message);
  }
}
