import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOG = path.join(__dirname, 'logs', 'probe.jsonl');
fs.mkdirSync(path.dirname(LOG), { recursive: true });

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks);
    const rec = {
      t: new Date().toISOString(),
      method: req.method,
      url: req.url,
      headers: req.headers,
      bodyLen: body.length,
      bodyText: body.length <= 200000 ? body.toString('utf8') : body.subarray(0, 200000).toString('utf8'),
    };
    fs.appendFileSync(LOG, JSON.stringify(rec) + '\n');
    console.log(`${rec.t} ${req.method} ${req.url} body=${body.length}`);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ code: 0, message: 'success', data: {} }));
  });
});
server.listen(8787, '127.0.0.1', () => console.log('probe listening 127.0.0.1:8787'));
