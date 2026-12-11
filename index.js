// Private OpenAI-compatible gateway for Mika, with upstream failover + usage stats.
// Auth: Authorization: Bearer <GATEWAY_KEY>
// Upstreams via env: UPSTREAM_BASE/UPSTREAM_KEY (primary),
// UPSTREAM2_BASE/UPSTREAM2_KEY (optional fallback),
// UPSTREAM2_MODEL_MAP="modelA=modelB,modelC=modelD" (optional rename on fallback).
require('./envload');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { handleTools } = require('./tools');
const { handleRelayHttp, handleDeviceUpgrade } = require('./relay');
const { acceptWebSocket } = require('./ws');
const BASE_URL = process.env.BASE_URL || 'https://mika.go.altare.global';

const PORT = process.env.PORT || process.env.SERVER_PORT || 3000;
const GATEWAY_KEY = process.env.GATEWAY_KEY || '';

const UPSTREAMS = [];
if (process.env.UPSTREAM_BASE) {
  UPSTREAMS.push({ name: 'primary', base: process.env.UPSTREAM_BASE.replace(/\/$/, ''), key: process.env.UPSTREAM_KEY || '', modelMap: {} });
}
if (process.env.UPSTREAM2_BASE) {
  const modelMap = {};
  for (const pair of (process.env.UPSTREAM2_MODEL_MAP || '').split(',')) {
    const [a, b] = pair.split('=').map(s => (s || '').trim());
    if (a && b) modelMap[a] = b;
  }
  UPSTREAMS.push({ name: 'fallback', base: process.env.UPSTREAM2_BASE.replace(/\/$/, ''), key: process.env.UPSTREAM2_KEY || '', modelMap });
}

// ---- usage stats (persisted to stats.json, untracked by git) ----
const STATS_FILE = path.join(__dirname, 'stats.json');
let stats = {};
try { stats = JSON.parse(fs.readFileSync(STATS_FILE, 'utf8')); } catch {}
let statsDirty = false;
function recordStat(upstreamName, model, usage) {
  const day = new Date().toISOString().slice(0, 10);
  stats[day] = stats[day] || {};
  const k = `${upstreamName}:${model || 'unknown'}`;
  const s = stats[day][k] = stats[day][k] || { requests: 0, promptTokens: 0, completionTokens: 0 };
  s.requests += 1;
  if (usage) {
    s.promptTokens += usage.prompt_tokens || 0;
    s.completionTokens += usage.completion_tokens || 0;
  }
  statsDirty = true;
}
setInterval(() => {
  if (!statsDirty) return;
  statsDirty = false;
  fs.writeFile(STATS_FILE, JSON.stringify(stats, null, 2), () => {});
}, 10000).unref();

function sendJson(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

function authorized(req) {
  if (!GATEWAY_KEY) return true;
  return (req.headers['authorization'] || '') === `Bearer ${GATEWAY_KEY}`;
}

const FAILOVER_STATUSES = new Set([401, 403, 404, 429]);

async function handleProxy(req, res, url) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const rawBody = Buffer.concat(chunks);
  let model = null;
  try { model = JSON.parse(rawBody.toString('utf8')).model || null; } catch {}

  let lastError = null;
  for (let i = 0; i < UPSTREAMS.length; i++) {
    const up = UPSTREAMS[i];
    const isLast = i === UPSTREAMS.length - 1;
    let body = rawBody;
    if (model && up.modelMap[model]) {
      try {
        const parsed = JSON.parse(rawBody.toString('utf8'));
        parsed.model = up.modelMap[model];
        body = Buffer.from(JSON.stringify(parsed));
      } catch {}
    }
    try {
      const upstream = await fetch(up.base + url.pathname.slice(3) + url.search, {
        method: req.method,
        headers: {
          'Content-Type': req.headers['content-type'] || 'application/json',
          ...(up.key ? { Authorization: `Bearer ${up.key}` } : {}),
        },
        body: ['GET', 'HEAD'].includes(req.method) ? undefined : body,
        signal: AbortSignal.timeout(120000),
      });
      console.log(`${req.method} ${url.pathname} -> ${up.name} ${upstream.status}`);
      if (!isLast && (FAILOVER_STATUSES.has(upstream.status) || upstream.status >= 500)) {
        try { await upstream.body?.cancel(); } catch {}
        lastError = new Error(`${up.name} returned ${upstream.status}`);
        continue;
      }
      const contentType = upstream.headers.get('content-type') || 'application/json';
      res.writeHead(upstream.status, { 'Content-Type': contentType });
      if (contentType.includes('application/json') && upstream.body) {
        const buf = Buffer.from(await upstream.arrayBuffer());
        try { recordStat(up.name, model, JSON.parse(buf.toString('utf8')).usage); }
        catch { recordStat(up.name, model, null); }
        res.end(buf);
      } else {
        recordStat(up.name, model, null);
        if (upstream.body) for await (const chunk of upstream.body) res.write(chunk);
        res.end();
      }
      return;
    } catch (e) {
      console.log(`${req.method} ${url.pathname} -> ${up.name} error: ${e.message} cause=${e.cause ? (e.cause.code || e.cause.message) : ''}`);
      lastError = e;
      if (isLast) break;
    }
  }
  sendJson(res, 502, { error: { message: 'all upstreams failed: ' + (lastError ? lastError.message : 'none configured') } });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');

  if (url.pathname === '/health' || url.pathname === '/') {
    return sendJson(res, 200, {
      ok: true, service: 'mika-gateway',
      upstreamConfigured: UPSTREAMS.length > 0,
      upstreams: UPSTREAMS.map(u => u.name),
    });
  }

  if (url.pathname === '/stats') {
    if (!authorized(req)) return sendJson(res, 401, { error: { message: 'unauthorized' } });
    return sendJson(res, 200, stats);
  }

  if (url.pathname === '/pair' || url.pathname === '/mcp' || url.pathname === '/api/v1' ||
      url.pathname.startsWith('/api/v1/') || url.pathname === '/relay-admin' ||
      url.pathname.startsWith('/relay/admin/')) {
    return handleRelayHttp(req, res, url, sendJson, { gatewayKey: GATEWAY_KEY, baseUrl: BASE_URL });
  }

  if (url.pathname.startsWith('/tools/')) {
    if (!authorized(req)) return sendJson(res, 401, { error: { message: 'unauthorized' } });
    return handleTools(req, res, url, sendJson);
  }

  if (!url.pathname.startsWith('/v1/')) {
    return sendJson(res, 404, { error: { message: 'not found' } });
  }
  if (!authorized(req)) return sendJson(res, 401, { error: { message: 'unauthorized' } });
  if (UPSTREAMS.length === 0) return sendJson(res, 503, { error: { message: 'upstream not configured' } });

  await handleProxy(req, res, url);
});

server.on('upgrade', (req, socket) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/device') return handleDeviceUpgrade(req, socket);
  if (url.pathname === '/ws-echo') {
    const conn = acceptWebSocket(req, socket, {});
    if (conn) conn.onMessage(t => conn.sendText('echo:' + t));
    return;
  }
  socket.destroy();
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`mika-gateway listening on 0.0.0.0:${PORT}, upstreams: ${UPSTREAMS.map(u => u.name).join(', ') || 'none'}`);
});
