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
const os = require('os');
const path = require('path');
const { handleTools } = require('./tools');
const auto = require('./auto');
const { handleRelayHttp, handleDeviceUpgrade } = require('./relay');
const { acceptWebSocket } = require('./ws');
const { handleHomelineUpgrade, homelineStatus } = require('./homeline');
const { handleConnect, connectStatus } = require('./connect-proxy');
const { RelayServer } = require('./today-drop/relay-server/dist/relay');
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
function recordStat(upstreamName, model, usage, outcome, failReason) {
  const day = new Date().toISOString().slice(0, 10);
  stats[day] = stats[day] || {};
  const k = `${upstreamName}:${model || 'unknown'}`;
  const s = stats[day][k] = stats[day][k] || { requests: 0, promptTokens: 0, completionTokens: 0, success: 0, failed: 0, failReasons: {} };
  s.success = s.success || 0; s.failed = s.failed || 0; s.failReasons = s.failReasons || {};
  s.requests += 1;
  if (outcome === 'success') s.success += 1;
  if (outcome === 'failed') {
    s.failed += 1;
    const r = failReason || 'unknown';
    s.failReasons[r] = (s.failReasons[r] || 0) + 1;
  }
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

// ---- process resource metrics (for /health) ----
// CPU % is computed from process.cpuUsage() deltas: the average since
// process start, plus a recent-window value since the previous /health call
// (the poll interval, e.g. 30 s, is a good averaging window).
const CPU_START = process.cpuUsage();
const TIME_START = Date.now();
let lastCpuSample = null;
function resourceMetrics() {
  const mem = process.memoryUsage();
  const now = Date.now();
  const cpuNow = process.cpuUsage();
  const totalCpuUs = (cpuNow.user - CPU_START.user) + (cpuNow.system - CPU_START.system);
  const wallMs = Math.max(now - TIME_START, 1);
  const cpuAvg = totalCpuUs / 1000 / wallMs * 100;
  let cpuRecent = cpuAvg;
  if (lastCpuSample) {
    const dCpuUs = (cpuNow.user - lastCpuSample.cpu.user) + (cpuNow.system - lastCpuSample.cpu.system);
    const dWallMs = now - lastCpuSample.time;
    if (dWallMs >= 500) cpuRecent = dCpuUs / 1000 / dWallMs * 100;
  }
  lastCpuSample = { cpu: cpuNow, time: now };
  const out = {
    uptimeSec: Math.round(process.uptime()),
    cpuPercent: Math.round(cpuRecent * 10) / 10,
    cpuPercentAvg: Math.round(cpuAvg * 10) / 10,
    memory: {
      rssMB: Math.round(mem.rss / 1048576 * 10) / 10,
      heapUsedMB: Math.round(mem.heapUsed / 1048576 * 10) / 10,
      heapTotalMB: Math.round(mem.heapTotal / 1048576 * 10) / 10,
      externalMB: Math.round(mem.external / 1048576 * 10) / 10,
    },
    loadAvg: os.loadavg().map(v => Math.round(v * 100) / 100),
  };
  // Disk usage of the app filesystem (best effort; statfs needs Node >= 18.15).
  try {
    if (typeof fs.statfsSync === 'function') {
      const st = fs.statfsSync(__dirname);
      const total = st.blocks * st.bsize;
      const free = st.bavail * st.bsize;
      out.disk = {
        totalGB: Math.round(total / 1073741824 * 10) / 10,
        usedGB: Math.round((total - free) / 1073741824 * 10) / 10,
        freeGB: Math.round(free / 1073741824 * 10) / 10,
      };
    }
  } catch {}
  // Container memory limit from cgroup (best effort; Altare runs containers).
  try {
    const max = fs.readFileSync('/sys/fs/cgroup/memory.max', 'utf8').trim();
    if (max && max !== 'max') out.memory.limitMB = Math.round(Number(max) / 1048576);
  } catch {}
  try {
    if (!out.memory.limitMB) {
      const n = Number(fs.readFileSync('/sys/fs/cgroup/memory/memory.limit_in_bytes', 'utf8').trim());
      if (n && n < 1e15) out.memory.limitMB = Math.round(n / 1048576);
    }
  } catch {}
  return out;
}

// 402 included: TokenHub reports exhausted free quota as 402.
const FAILOVER_STATUSES = new Set([401, 402, 403, 404, 429]);

// Reasoning models attach `reasoning_content` (sometimes `reasoning`) to
// their assistant messages; the next turn echoes those messages back, and
// strict upstreams reject the unknown property with a 400
// ("property 'reasoning_content' is unsupported"). The thinking trace is
// never needed by the next model, so drop it before forwarding.
function stripReasoningFields(parsed) {
  const msgs = parsed && parsed.messages;
  if (!Array.isArray(msgs)) return false;
  let stripped = false;
  for (const m of msgs) {
    if (!m || m.role !== 'assistant') continue;
    if ('reasoning_content' in m) { delete m.reasoning_content; stripped = true; }
    if ('reasoning' in m) { delete m.reasoning; stripped = true; }
  }
  return stripped;
}

async function handleProxy(req, res, url) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  let rawBody = Buffer.concat(chunks);
  let parsed = null;
  try { parsed = JSON.parse(rawBody.toString('utf8')); } catch {}
  if (stripReasoningFields(parsed)) rawBody = Buffer.from(JSON.stringify(parsed));
  const model = (parsed && parsed.model) || null;
  const isAuto = model === 'auto' || model === 'auto-vision';

  // Attempt list: auto walks the free-quota candidate chain; every other
  // model keeps the legacy Mika rotation / model-map behaviour untouched.
  let attempts;
  if (isAuto) {
    attempts = auto.autoAttempts(model, parsed || {});
  } else {
    attempts = [];
    for (const up of UPSTREAMS) {
      for (const actualModel of candidatesFor(up, model)) {
        attempts.push({ provider: up.name, label: up.name, base: up.base, key: up.key, actualModel });
      }
    }
  }

  const tried = [];
  let lastError = null;
  for (let idx = 0; idx < attempts.length; idx++) {
    const att = attempts[idx];
    const actualModel = att.actualModel;
    const isLastAttempt = idx === attempts.length - 1;
    let body = rawBody;
    try {
      const p = JSON.parse(rawBody.toString('utf8'));
      let changed = false;
      if (model && actualModel && actualModel !== model) { p.model = actualModel; changed = true; }
      // Provider-specific body tweaks (e.g. Kado's safety_identifier).
      const prepared = auto.prepareBody(att.provider, p);
      if (prepared !== p) changed = true;
      if (changed) body = Buffer.from(JSON.stringify(prepared));
    } catch {}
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
      const upstream = await fetch(att.base + url.pathname.slice(3) + url.search, {
        method: req.method,
        headers: {
          'Content-Type': req.headers['content-type'] || 'application/json',
          ...(att.key ? { Authorization: `Bearer ${att.key}` } : {}),
        },
        body: ['GET', 'HEAD'].includes(req.method) ? undefined : body,
        signal: controller.signal,
      });
      armIdleTimer();
      console.log(`${req.method} ${url.pathname} -> ${att.label} ${actualModel || '-'} ${upstream.status}`);
      // Auto: classify every error status, including 400. Provider-side
      // failures (quota, region block, model rejecting a parameter, ...)
      // move to the next candidate; a true client/parameter 400 is
      // returned as-is instead of being masked by retries. Total failure
      // becomes 502 + tried[].
      if (isAuto && upstream.status >= 400) {
        let errText = '';
        try { errText = await upstream.text(); } catch {}
        const cls = auto.classifyFailure(att.provider, upstream.status, errText.slice(0, 2000), upstream.headers);
        recordStat(att.label, actualModel || model, null, 'failed', cls.reason);
        if (!cls.failover) {
          if (!res.writableEnded && !res.headersSent) {
            res.writeHead(upstream.status, { 'Content-Type': upstream.headers.get('content-type') || 'application/json' });
            res.end(errText);
          }
          return;
        }
        if (!cls.noTrip) auto.tripCircuit(att.provider, actualModel, cls.cooldownMs, cls.reason, cls);
        tried.push({ provider: att.provider, model: actualModel, status: upstream.status, reason: cls.reason });
        lastError = new Error(`${att.label} ${actualModel || '-'} returned ${upstream.status}`);
        continue;
      }
      const failed = FAILOVER_STATUSES.has(upstream.status) || upstream.status >= 500;
      // Legacy: the last attempt's response passes through as-is.
      if (failed && !isLastAttempt) {
        let errText = '';
        try { errText = (await upstream.text()).slice(0, 2000); } catch {}
        const cls = auto.classifyFailure(att.provider, upstream.status, errText, upstream.headers);
        if (isAuto) auto.tripCircuit(att.provider, actualModel, cls.cooldownMs, cls.reason, cls);
        recordStat(att.label, actualModel || model, null, 'failed', cls.reason);
        tried.push({ provider: att.provider, model: actualModel, status: upstream.status, reason: cls.reason });
        lastError = new Error(`${att.label} ${actualModel || '-'} returned ${upstream.status}`);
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
        if (isAuto && upstream.status < 400) auto.clearCircuit(att.provider, actualModel);
        try { recordStat(att.label, actualModel || model, JSON.parse(buf.toString('utf8')).usage, upstream.status < 400 ? 'success' : 'failed', upstream.status < 400 ? null : `http_${upstream.status}`); }
        catch { recordStat(att.label, actualModel || model, null, upstream.status < 400 ? 'success' : 'failed', upstream.status < 400 ? null : `http_${upstream.status}`); }
        if (!res.writableEnded && !res.headersSent) {
          res.writeHead(upstream.status, { 'Content-Type': contentType });
          res.end(buf);
        }
      } else {
        // Streaming (e.g. text/event-stream): once headers go out, this
        // attempt is committed — a mid-stream error ends the response,
        // it never retries another model/upstream (see catch below).
        if (isAuto && upstream.status < 400) auto.clearCircuit(att.provider, actualModel);
        recordStat(att.label, actualModel || model, null, upstream.status < 400 ? 'success' : 'failed', upstream.status < 400 ? null : `http_${upstream.status}`);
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
      console.log(`${req.method} ${url.pathname} -> ${att.label} ${actualModel || '-'} error: ${e.message} cause=${e.cause ? (e.cause.code || e.cause.message) : ''}`);
      if (res.headersSent || res.writableEnded) {
        // Already committed to the client: finish what we have and stop.
        // Retrying here is what crashed the process on 2026-12-11
        // (ERR_HTTP_HEADERS_SENT after a mid-stream timeout).
        try { res.end(); } catch {}
        return;
      }
      if (res.destroyed) return; // client gone; retrying only burns quota
      const cls = auto.classifyNetworkError();
      if (isAuto) auto.tripCircuit(att.provider, actualModel, cls.cooldownMs, cls.reason, cls);
      recordStat(att.label, actualModel || model, null, 'failed', cls.reason);
      tried.push({ provider: att.provider, model: actualModel, status: null, reason: cls.reason });
      lastError = e;
      if (isLastAttempt) break;
    } finally {
      clearTimeout(idleTimer);
      res.removeListener('close', onClientClose);
    }
  }
  if (isAuto) {
    return sendJson(res, 502, { error: { message: 'all auto candidates exhausted', tried } });
  }
  sendJson(res, 502, { error: { message: 'all upstreams failed: ' + (lastError ? lastError.message : 'none configured') } });
}

// GET /v1/models: upstream list (Mika pulls ~197 models from primary) with
// the virtual auto models prepended so clients can pick them. If every
// upstream is down, still list auto/auto-vision rather than erroring.
async function handleModels(req, res) {
  const virtual = ['auto', 'auto-vision'].map(id => ({ id, object: 'model', owned_by: 'mika-gateway' }));
  for (const up of UPSTREAMS) {
    try {
      const r = await fetch(up.base + '/models', {
        headers: { ...(up.key ? { Authorization: `Bearer ${up.key}` } : {}) },
        signal: AbortSignal.timeout(15000),
      });
      if (!r.ok) continue;
      const data = await r.json();
      const list = Array.isArray(data.data) ? data.data : [];
      const ids = new Set(list.map(m => m.id));
      return sendJson(res, 200, { object: 'list', data: [...virtual.filter(v => !ids.has(v.id)), ...list] });
    } catch {}
  }
  return sendJson(res, 200, { object: 'list', data: virtual });
}

// ---- nx2a-lan relay (remote LAN play for nx2androidX) ----
// One RelayServer per process, mounted on the same HTTPS port at /nx2a-lan.
// Uses the built-in ws.js (no new dependency); relay.ts only needs the small
// transport interface, so the compiled dist/ is committed (Altare deploys by
// git pull + restart, no build step). Rebuild with: npm run build:relay
let nx2aLanRelay = null;
function handleNx2aLanUpgrade(req, socket, head) {
  if (!nx2aLanRelay) { nx2aLanRelay = new RelayServer(); nx2aLanRelay.start(); }
  // Bytes Node already read past the upgrade headers belong to the first
  // WebSocket frame; hand them back so ws.js sees them.
  if (head && head.length) socket.unshift(head);
  const conn = acceptWebSocket(req, socket, { maxMessage: 64 * 1024 });
  if (!conn) return;
  const session = nx2aLanRelay.connect({
    sendText: text => conn.sendText(text),
    sendBinary: frame => conn.sendBinary(frame),
    close: (code, reason) => conn.close(code, reason),
  }, { remoteAddress: socket.remoteAddress });
  conn.onMessage(data => {
    try { nx2aLanRelay.receive(session, data); }
    catch { conn.destroy(); }
  });
  conn.onClose(() => nx2aLanRelay.disconnect(session));
}
function lanRelayStatus() {
  if (!nx2aLanRelay) return { rooms: 0, sessions: 0 };
  const s = nx2aLanRelay.stats();
  return { rooms: nx2aLanRelay.roomCodes().length, sessions: nx2aLanRelay.sessionCount(), framesRelayed: s.framesRelayed, framesDropped: s.framesDropped };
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
    const base = {
      ok: true, service: 'mika-gateway',
      upstreamConfigured: UPSTREAMS.length > 0,
      upstreams: UPSTREAMS.map(u => u.name),
      auto: true,
      resources: resourceMetrics(),
      lanRelay: lanRelayStatus(),
      homeline: homelineStatus(),
      connectProxy: connectStatus(),
    };
    // Circuit/provider detail only for authenticated callers.
    if (url.searchParams.get('detail') === '1') {
      if (!authorized(req)) return sendJson(res, 401, { error: { message: 'unauthorized' } });
      base.providers = Object.fromEntries(Object.entries(auto.PROVIDERS)
        .map(([name, p]) => [name, { configured: auto.providerConfigured(p) }]));
      base.circuits = auto.circuitSnapshot();
    }
    return sendJson(res, 200, base);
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
  // Gateway self rate limit: /v1 only, /health above is exempt.
  const rl = auto.checkRateLimit();
  if (!rl.ok) {
    res.setHeader('Retry-After', String(rl.retryAfterSec || 1));
    return sendJson(res, 429, { error: { message: 'gateway rate limit exceeded', retryAfterSec: rl.retryAfterSec } });
  }
  if (UPSTREAMS.length === 0) return sendJson(res, 503, { error: { message: 'upstream not configured' } });
  if (req.method === 'GET' && url.pathname === '/v1/models') return handleModels(req, res);

  await handleProxy(req, res, url);
}

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/device') return handleDeviceUpgrade(req, socket);
  if (url.pathname === '/nx2a-lan') return handleNx2aLanUpgrade(req, socket, head);
  if (url.pathname.startsWith('/ws-')) return handleHomelineUpgrade(req, socket, head);
  socket.destroy();
});

// HTTP CONNECT tunnel for the OpenVPN app (tablet cannot reach VPN Gate
// directly; the app does not speak VLESS). Allow-listed to VPN Gate nodes.
server.on('connect', (req, socket, head) => {
  handleConnect(req, socket, head);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`mika-gateway listening on 0.0.0.0:${PORT}, upstreams: ${UPSTREAMS.map(u => u.name).join(', ') || 'none'}`);
});
