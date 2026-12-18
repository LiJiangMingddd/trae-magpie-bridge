import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOG_DIR = path.join(__dirname, 'logs', 'exchanges');
fs.mkdirSync(LOG_DIR, { recursive: true });
const INDEX = path.join(__dirname, 'logs', 'index.jsonl');

const UPSTREAM_HOST = 'a0ai.marscode.cn';
const LISTEN_PORT = Number(process.env.BRIDGE_PORT || 8787);
let seq = 0;

function saveExchange(rec, reqBody, resBody) {
  const id = String(++seq).padStart(5, '0');
  const base = path.join(LOG_DIR, id);
  fs.writeFileSync(base + '.req', reqBody);
  fs.writeFileSync(base + '.res', resBody);
  const meta = { id, ...rec, reqFile: id + '.req', resFile: id + '.res' };
  fs.appendFileSync(INDEX, JSON.stringify(meta) + '\n');
  return id;
}

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const reqBody = Buffer.concat(chunks);
    const started = Date.now();
    const headers = { ...req.headers };
    delete headers['host'];
    headers['host'] = UPSTREAM_HOST;
    delete headers['connection'];
    delete headers['proxy-connection'];

    const up = https.request(
      {
        host: UPSTREAM_HOST,
        servername: UPSTREAM_HOST,
        method: req.method,
        path: req.url,
        headers,
        timeout: 0,
      },
      (upRes) => {
        const resChunks = [];
        const resHeaders = { ...upRes.headers };
        delete resHeaders['transfer-encoding'];
        delete resHeaders['connection'];
        delete resHeaders['keep-alive'];
        res.writeHead(upRes.statusCode || 502, resHeaders);
        upRes.on('data', (c) => {
          resChunks.push(c);
          if (!res.write(c)) upRes.pause();
        });
        res.on('drain', () => upRes.resume());
        upRes.on('end', () => {
          const resBody = Buffer.concat(resChunks);
          const id = saveExchange(
            {
              t: new Date().toISOString(),
              method: req.method,
              url: req.url,
              reqHeaders: req.headers,
              reqLen: reqBody.length,
              status: upRes.statusCode,
              resHeaders: upRes.headers,
              resLen: resBody.length,
              ms: Date.now() - started,
            },
            reqBody,
            resBody,
          );
          console.log(`${id} ${req.method} ${req.url} -> ${upRes.statusCode} req=${reqBody.length} res=${resBody.length} ${Date.now() - started}ms`);
          res.end();
        });
      },
    );
    up.on('error', (err) => {
      const id = saveExchange(
        {
          t: new Date().toISOString(),
          method: req.method,
          url: req.url,
          reqHeaders: req.headers,
          reqLen: reqBody.length,
          status: 0,
          error: String(err && err.message || err),
          ms: Date.now() - started,
        },
        reqBody,
        Buffer.alloc(0),
      );
      console.error(`${id} ${req.method} ${req.url} ERROR ${err && err.message}`);
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: -1, message: 'bridge upstream error' }));
    });
    if (reqBody.length) up.write(reqBody);
    up.end();
  });
});

server.requestTimeout = 0;
server.headersTimeout = 0;
server.listen(LISTEN_PORT, '127.0.0.1', () => console.log(`bridge listening 127.0.0.1:${LISTEN_PORT} -> https://${UPSTREAM_HOST}`));
