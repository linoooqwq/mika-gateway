// Private OpenAI-compatible gateway for Mika, with upstream failover + usage stats.
// Auth: Authorization: Bearer <GATEWAY_KEY>
// Upstreams via env: UPSTREAM_BASE/UPSTREAM_KEY (primary),
// UPSTREAM2_BASE/UPSTREAM2_KEY (optional fallback),
// UPSTREAM_MODEL_MAP / UPSTREAM2_MODEL_MAP="modelA=modelB,modelC=modelD"
// (optional rename per upstream).
//
// Main-model rotation: Mika asks for deepseek-v4.1-flash-1017, but a single
// free-quota model (~1M tokens) can be burned by one big Mika task, so the
// gateway walks a chain of equivalent models per upstream and moves to the
// next one on quota/auth/not-found/rate-limit/server errors. The built-in
// chain wins over the env model maps for this model (the deployed
// UPSTREAM2_MODEL_MAP still points it at the exhausted hy4-flash); env maps
// still apply to every other model.
require('./envload');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { handleTools } = require('./tools');
const { handleRelayHttp, handleDeviceUpgrade } = require('./relay');
const BASE_URL = process.env.BASE_URL || 'https://mika.go.altare.global';

const PORT = process.env.PORT || process.env.SERVER_PORT || 3000;
const GATEWAY_KEY = process.env.GATEWAY_KEY || '';
// Idle (no-data) timeout per upstream attempt, not a total-duration cap:
// a long streaming generation may run for many minutes as long as chunks
// keep arriving. Reset on response headers and on every body chunk.
const UPSTREAM_IDLE_TIMEOUT_MS = Number(process.env.UPSTREAM_IDLE_TIMEOUT_MS) || 300000;

function parseModelMap(raw) {
  const modelMap = {};
  for (const pair of (raw || '').split(',')) {
    const [a, b] = pair.split('=').map(s => (s || '').trim());
    if (a && b) modelMap[a] = b;
  }
  return modelMap;
}

// Requested model -> ordered candidates per upstream (see header comment).
// Fast flash models first: glm-5.4 led the chain briefly on 2026-12-11 but
// its deep-thinking generations took 2+ minutes, Mika's client disconnected
// waiting, and task steps stayed at 0. Slow flagship models sit at the back
// as quota backstops only.
const MODEL_ROTATION = {
  'deepseek-v4.1-flash-1017': {
    primary: ['qwen3-coder-flash-2025-07-28', 'qwen3-vl-flash', 'kimi-k3.1-pro', 'glm-5.4', 'deepseek-v4-pro-0813', 'qwen3.7-max-2026-06-08'],
    fallback: ['minimax-m3.1-flash', 'mimo-v2.6-flash', 'hy4', 'step-5', 'minimax-m4', 'glm-5.3'],
  },
};

const UPSTREAMS = [];
if (process.env.UPSTREAM_BASE) {
  UPSTREAMS.push({ name: 'primary', base: process.env.UPSTREAM_BASE.replace(/\/$/, ''), key: process.env.UPSTREAM_KEY || '', modelMap: parseModelMap(process.env.UPSTREAM_MODEL_MAP) });
}
if (process.env.UPSTREAM2_BASE) {
  UPSTREAMS.push({ name: 'fallback', base: process.env.UPSTREAM2_BASE.replace(/\/$/, ''), key: process.env.UPSTREAM2_KEY || '', modelMap: parseModelMap(process.env.UPSTREAM2_MODEL_MAP) });
}

// Ordered list of actual models to try on one upstream for a request.
function candidatesFor(up, model) {
  const chain = model && MODEL_ROTATION[model] && MODEL_ROTATION[model][up.name];
  if (chain && chain.length) return chain;
  if (model && up.modelMap[model]) return [up.modelMap[model]];
  return [model];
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
  // Never write headers twice: a mid-stream upstream failure must not turn
  // into ERR_HTTP_HEADERS_SENT and take the whole process down.
  if (res.writableEnded) return;
  if (res.headersSent) { try { res.end(); } catch {} return; }
  try {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
  } catch { try { res.end(); } catch {} }
}

function authorized(req) {
  if (!GATEWAY_KEY) return true;
  return (req.headers['authorization'] || '') === `Bearer ${GATEWAY_KEY}`;
}

// 402 included: TokenHub reports exhausted free quota as 402.
const FAILOVER_STATUSES = new Set([401, 402, 403, 404, 429]);

async function handleProxy(req, res, url) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const rawBody = Buffer.concat(chunks);
  let model = null;
  try { model = JSON.parse(rawBody.toString('utf8')).model || null; } catch {}

  let lastError = null;
  for (let i = 0; i < UPSTREAMS.length; i++) {
    const up = UPSTREAMS[i];
    const candidates = candidatesFor(up, model);
    for (let j = 0; j < candidates.length; j++) {
      const actualModel = candidates[j];
      const isLastAttempt = i === UPSTREAMS.length - 1 && j === candidates.length - 1;
      let body = rawBody;
      if (model && actualModel && actualModel !== model) {
        try {
          const parsed = JSON.parse(rawBody.toString('utf8'));
          parsed.model = actualModel;
          body = Buffer.from(JSON.stringify(parsed));
        } catch {}
      }
      const controller = new AbortController();
      let idleTimer = null;
      const armIdleTimer = () => {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(
          () => controller.abort(new Error(`upstream idle timeout after ${UPSTREAM_IDLE_TIMEOUT_MS}ms`)),
          UPSTREAM_IDLE_TIMEOUT_MS);
      };
      // Client went away: stop burning upstream quota on this attempt.
      const onClientClose = () => { if (!res.writableEnded) controller.abort(new Error('client disconnected')); };
      res.once('close', onClientClose);
      try {
        armIdleTimer();
        const upstream = await fetch(up.base + url.pathname.slice(3) + url.search, {
          method: req.method,
          headers: {
            'Content-Type': req.headers['content-type'] || 'application/json',
            ...(up.key ? { Authorization: `Bearer ${up.key}` } : {}),
          },
          body: ['GET', 'HEAD'].includes(req.method) ? undefined : body,
          signal: controller.signal,
        });
        armIdleTimer();
        console.log(`${req.method} ${url.pathname} -> ${up.name} ${actualModel || '-'} ${upstream.status}`);
        if (!isLastAttempt && (FAILOVER_STATUSES.has(upstream.status) || upstream.status >= 500)) {
          try { await upstream.body?.cancel(); } catch {}
          lastError = new Error(`${up.name} ${actualModel || '-'} returned ${upstream.status}`);
          continue;
        }
        const contentType = upstream.headers.get('content-type') || 'application/json';
        if (contentType.includes('application/json')) {
          // Buffer the whole JSON body BEFORE sending headers, so a body
          // read failure can still fail over to the next candidate.
          const parts = [];
          if (upstream.body) {
            for await (const chunk of upstream.body) { armIdleTimer(); parts.push(Buffer.from(chunk)); }
          }
          const buf = Buffer.concat(parts);
          try { recordStat(up.name, actualModel || model, JSON.parse(buf.toString('utf8')).usage); }
          catch { recordStat(up.name, actualModel || model, null); }
          if (!res.writableEnded && !res.headersSent) {
            res.writeHead(upstream.status, { 'Content-Type': contentType });
            res.end(buf);
          }
        } else {
          // Streaming (e.g. text/event-stream): once headers go out, this
          // attempt is committed — a mid-stream error ends the response,
          // it never retries another model/upstream (see catch below).
          recordStat(up.name, actualModel || model, null);
          res.writeHead(upstream.status, { 'Content-Type': contentType });
          if (upstream.body) {
            for await (const chunk of upstream.body) {
              armIdleTimer();
              if (!res.writableEnded) res.write(chunk);
            }
          }
          res.end();
        }
        return;
      } catch (e) {
        console.log(`${req.method} ${url.pathname} -> ${up.name} ${actualModel || '-'} error: ${e.message} cause=${e.cause ? (e.cause.code || e.cause.message) : ''}`);
        if (res.headersSent || res.writableEnded) {
          // Already committed to the client: finish what we have and stop.
          // Retrying here is what crashed the process on 2026-12-11
          // (ERR_HTTP_HEADERS_SENT after a mid-stream timeout).
          try { res.end(); } catch {}
          return;
        }
        if (res.destroyed) return; // client gone; retrying only burns quota
        lastError = e;
        if (isLastAttempt) break;
      } finally {
        clearTimeout(idleTimer);
        res.removeListener('close', onClientClose);
      }
    }
  }
  sendJson(res, 502, { error: { message: 'all upstreams failed: ' + (lastError ? lastError.message : 'none configured') } });
}

const server = http.createServer(async (req, res) => {
  // A single bad request must never take the process down.
  res.on('error', () => {});
  req.on('error', () => {});
  try {
    await handleRequest(req, res);
  } catch (e) {
    console.log(`request error ${req.method} ${req.url}: ${e && e.message}`);
    sendJson(res, 500, { error: { message: 'internal gateway error' } });
  }
});

async function handleRequest(req, res) {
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
}

server.on('upgrade', (req, socket) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/device') return handleDeviceUpgrade(req, socket);
  socket.destroy();
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`mika-gateway listening on 0.0.0.0:${PORT}, upstreams: ${UPSTREAMS.map(u => u.name).join(', ') || 'none'}`);
});
