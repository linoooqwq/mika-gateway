// Private OpenAI-compatible gateway for Mika.
// Auth: Authorization: Bearer <GATEWAY_KEY>
// Upstream configured via env: UPSTREAM_BASE (e.g. https://example.com/v1), UPSTREAM_KEY
require('./envload');
const http = require('http');

const PORT = process.env.PORT || process.env.SERVER_PORT || 3000;
const GATEWAY_KEY = process.env.GATEWAY_KEY || '';
const UPSTREAM_BASE = (process.env.UPSTREAM_BASE || '').replace(/\/$/, '');
const UPSTREAM_KEY = process.env.UPSTREAM_KEY || '';

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');

  if (url.pathname === '/health' || url.pathname === '/') {
    return sendJson(res, 200, { ok: true, service: 'mika-gateway', upstreamConfigured: Boolean(UPSTREAM_BASE) });
  }

  if (!url.pathname.startsWith('/v1/')) {
    return sendJson(res, 404, { error: { message: 'not found' } });
  }

  if (GATEWAY_KEY) {
    const auth = req.headers['authorization'] || '';
    if (auth !== `Bearer ${GATEWAY_KEY}`) {
      return sendJson(res, 401, { error: { message: 'unauthorized' } });
    }
  }

  if (!UPSTREAM_BASE) {
    return sendJson(res, 503, { error: { message: 'upstream not configured' } });
  }

  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = Buffer.concat(chunks);

  try {
    const upstream = await fetch(UPSTREAM_BASE + url.pathname.slice(3) + url.search, {
      method: req.method,
      headers: {
        'Content-Type': req.headers['content-type'] || 'application/json',
        ...(UPSTREAM_KEY ? { Authorization: `Bearer ${UPSTREAM_KEY}` } : {}),
      },
      body: ['GET', 'HEAD'].includes(req.method) ? undefined : body,
    });
    console.log(`${req.method} ${url.pathname} -> upstream ${upstream.status}`);
    res.writeHead(upstream.status, {
      'Content-Type': upstream.headers.get('content-type') || 'application/json',
    });
    if (upstream.body) {
      for await (const chunk of upstream.body) res.write(chunk);
    }
    res.end();
  } catch (e) {
    console.log(`${req.method} ${url.pathname} -> upstream error: ${e.message} cause=${e.cause ? (e.cause.code || e.cause.message) : ''}`);
    sendJson(res, 502, { error: { message: 'upstream error: ' + e.message } });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`mika-gateway listening on 0.0.0.0:${PORT}`);
});

// Startup egress probes: log which upstream hosts this node can reach.
(async () => {
  const hosts = [
    'https://maas.qianwenaiapi.com/',
    'https://dashscope.aliyuncs.com/',
    'https://tokenhub.tencentmaas.com/',
    'https://api.deepseek.com/',
    'https://openrouter.ai/',
    'https://www.google.com/',
    'https://qianwen-relay.linooo102.workers.dev/__health',
  ];
  for (const h of hosts) {
    const t0 = Date.now();
    try {
      const r = await fetch(h, { method: 'GET', signal: AbortSignal.timeout(8000) });
      console.log(`probe ${h} -> HTTP ${r.status} in ${Date.now() - t0}ms`);
    } catch (e) {
      console.log(`probe ${h} -> error ${e.cause ? (e.cause.code || e.cause.message) : e.message} in ${Date.now() - t0}ms`);
    }
  }
})();
