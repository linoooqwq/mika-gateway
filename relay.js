// Mika remote relay (reimplementation of wangzan101/Mika companions/relay protocol).
// Phone pairs with a one-time code, then holds an outbound WebSocket to /device.
// Clients call /mcp or /api/v1/* here; requests are tunneled to the phone,
// which authenticates them itself with its LAN access token.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { acceptWebSocket } = require('./ws');

const SUBPROTOCOL = 'mika-relay.v2';
const MAX_BODY = 1 << 20;
const REQUEST_TIMEOUT_MS = 65000;
const STATE_FILE = path.join(__dirname, 'relay-state.json');

let state = { deviceHash: '' };
try { state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch {}
function saveState() { fs.writeFile(STATE_FILE, JSON.stringify(state), () => {}); }

const digest = s => crypto.createHash('sha256').update(String(s)).digest('hex');
function matches(value, hash) {
  if (!value || !hash) return false;
  const a = Buffer.from(digest(value)), b = Buffer.from(hash);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const secret = () => crypto.randomBytes(32).toString('base64url');

let pairHash = '', pairUntil = 0;
let device = null; // { conn, pending: Map, pingTimer }
const limits = new Map();

function limited(key, count) {
  const now = Date.now();
  for (const [k, v] of limits) if (now >= v.until) limits.delete(k);
  if (limits.size >= 1024) return true;
  const v = limits.get(key) || { count: 0, until: now + 60000 };
  v.count += 1;
  limits.set(key, v);
  return v.count > count;
}

function clientId(req) {
  const xff = req.headers['x-forwarded-for'];
  if (xff) return String(xff).split(',').pop().trim();
  return req.socket.remoteAddress || '';
}

function bearer(req) {
  const auth = req.headers['authorization'] || '';
  return auth.startsWith('Bearer ') ? auth.slice(7) : '';
}

function readBody(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', c => { size += c.length; if (size > limit) reject(new Error('too large')); else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const REQUEST_HEADERS = new Set(['authorization', 'origin', 'x-mika-client', 'content-type', 'accept', 'mcp-protocol-version', 'mcp-method', 'mcp-name', 'mcp-session-id', 'last-event-id']);
const RESPONSE_HEADERS = new Set(['content-type', 'allow', 'retry-after', 'www-authenticate', 'mcp-protocol-version']);

function createPairingCode() {
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  let code = '';
  for (const b of crypto.randomBytes(8)) code += alphabet[b % alphabet.length];
  pairHash = digest(code);
  pairUntil = Date.now() + 5 * 60 * 1000;
  return code;
}

function disconnectDevice() {
  if (device) { clearInterval(device.pingTimer); try { device.conn.destroy(); } catch {} device = null; }
}

async function handleRelayHttp(req, res, url, sendJson, { gatewayKey, baseUrl }) {
  // Admin endpoints (owner = gateway key holder)
  if (url.pathname.startsWith('/relay/admin/')) {
    if (!gatewayKey || bearer(req) !== gatewayKey) return sendJson(res, 401, { error: { message: 'unauthorized' } });
    if (url.pathname === '/relay/admin/pair-code' && req.method === 'POST') {
      if (state.deviceHash) return sendJson(res, 409, { error: { message: 'already paired; revoke first' } });
      return sendJson(res, 200, { code: createPairingCode(), expiresInSeconds: 300 });
    }
    if (url.pathname === '/relay/admin/revoke' && req.method === 'POST') {
      state.deviceHash = ''; saveState(); pairHash = ''; disconnectDevice();
      return sendJson(res, 200, { ok: true });
    }
    if (url.pathname === '/relay/admin/status' && req.method === 'GET') {
      return sendJson(res, 200, { paired: Boolean(state.deviceHash), deviceOnline: Boolean(device) });
    }
    return sendJson(res, 404, { error: { message: 'not found' } });
  }

  if (url.pathname === '/relay-admin' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(ADMIN_PAGE);
  }

  if (url.pathname === '/pair') {
    if (req.method !== 'POST') return sendJson(res, 405, { error: { code: 'method_not_allowed' } });
    if (req.headers.origin || limited('pair:' + clientId(req), 5)) return sendJson(res, 403, { error: { code: 'access_denied' } });
    let input = {};
    try { input = JSON.parse((await readBody(req, 65536)).toString('utf8') || '{}'); } catch {}
    if (Date.now() >= pairUntil || !matches(input.code, pairHash)) {
      return sendJson(res, 403, { error: { code: 'invalid_pairing_code' } });
    }
    if (state.deviceHash) return sendJson(res, 409, { error: { code: 'pairing_unavailable' } });
    const deviceToken = secret();
    state.deviceHash = digest(deviceToken); saveState();
    pairHash = '';
    console.log('relay: phone paired');
    return sendJson(res, 200, { deviceToken, mcpUrl: baseUrl + '/mcp' });
  }

  if (url.pathname === '/mcp' || url.pathname === '/api/v1' || url.pathname.startsWith('/api/v1/')) {
    return proxyToPhone(req, res, url, sendJson);
  }

  return sendJson(res, 404, { error: { code: 'not_found' } });
}

async function proxyToPhone(req, res, url, sendJson) {
  const fail = (status, code) => {
    if (url.pathname === '/mcp') return sendJson(res, status, { error: { code, message: code } });
    return sendJson(res, status, { error: { code, message: code } });
  };
  if (limited('relay:' + clientId(req), 240)) { res.setHeader('Retry-After', '60'); return fail(429, 'rate_limited'); }
  if (!['GET', 'POST', 'DELETE'].includes(req.method)) { res.setHeader('Allow', 'GET, POST, DELETE'); return fail(405, 'method_not_allowed'); }
  let body;
  try { body = await readBody(req); } catch { return fail(413, 'body_too_large'); }
  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (REQUEST_HEADERS.has(k.toLowerCase())) headers[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : v;
  }
  if (!device) return fail(503, 'device_offline');
  if (device.pending.size >= 8) return fail(429, 'device_busy');
  const id = secret();
  const frame = {
    type: 'request', id, method: req.method, path: url.pathname,
    query: url.search ? url.search.slice(1) : '', headers,
    body: body.length ? body.toString('base64') : undefined,
    client: clientId(req),
  };
  const result = await new Promise(resolve => {
    const timer = setTimeout(() => {
      device.pending.delete(id);
      try { device.conn.sendText(JSON.stringify({ type: 'cancel', id })); } catch {}
      resolve({ timeout: true });
    }, REQUEST_TIMEOUT_MS);
    device.pending.set(id, f => { clearTimeout(timer); resolve({ frame: f }); });
    try { device.conn.sendText(JSON.stringify(frame)); }
    catch { clearTimeout(timer); device.pending.delete(id); resolve({ error: true }); }
  });
  if (result.timeout) return fail(504, 'delivery_unknown');
  if (result.error || !result.frame) return fail(502, 'delivery_unknown');
  const f = result.frame;
  for (const [k, v] of Object.entries(f.headers || {})) {
    if (RESPONSE_HEADERS.has(k.toLowerCase())) res.setHeader(k, v);
  }
  res.writeHead(f.status, { 'Content-Type': (f.headers && (f.headers['content-type'] || f.headers['Content-Type'])) || 'application/json' });
  res.end(f.body ? Buffer.from(f.body, 'base64') : undefined);
}

function handleDeviceUpgrade(req, socket) {
  if (req.headers.origin || !matches(bearer(req), state.deviceHash)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n'); socket.destroy(); return;
  }
  const offered = String(req.headers['sec-websocket-protocol'] || '').split(',').map(s => s.trim());
  if (!offered.includes(SUBPROTOCOL)) {
    socket.write('HTTP/1.1 426 Upgrade Required\r\nContent-Length: 0\r\n\r\n'); socket.destroy(); return;
  }
  const conn = acceptWebSocket(req, socket, { subprotocol: SUBPROTOCOL, maxMessage: 2 * MAX_BODY });
  if (!conn) return;
  disconnectDevice();
  const link = { conn, pending: new Map(), pingTimer: null };
  device = link;
  console.log('relay: phone connected');
  link.pingTimer = setInterval(() => { try { conn.ping(); } catch {} }, 25000);
  conn.onMessage(text => {
    let f;
    try { f = JSON.parse(text); } catch { conn.destroy(); return; }
    if (f.type !== 'response' || !f.id || !(f.status >= 200 && f.status <= 599)) { conn.destroy(); return; }
    const cb = link.pending.get(f.id);
    if (cb) { link.pending.delete(f.id); cb(f); }
  });
  conn.onClose(() => {
    clearInterval(link.pingTimer);
    if (device === link) device = null;
    for (const cb of link.pending.values()) cb(null);
    link.pending.clear();
    console.log('relay: phone disconnected');
  });
}

const ADMIN_PAGE = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Mika 中继管理</title>
<body style="font-family:sans-serif;max-width:480px;margin:40px auto;padding:0 16px">
<h2>Mika 远程中继</h2>
<p>输入网关密码，生成配对码后在 Mika 的「设置 → 连接电脑 → 远程」里填入本地址和配对码。</p>
<input id="key" type="password" placeholder="网关密码" style="width:100%;padding:10px;font-size:16px">
<p><button id="pair" style="padding:10px 20px;font-size:16px">生成配对码</button>
<button id="status" style="padding:10px 20px;font-size:16px">查看状态</button>
<button id="revoke" style="padding:10px 20px;font-size:16px">解除配对</button></p>
<pre id="out" style="background:#f4f4f4;padding:12px;white-space:pre-wrap"></pre>
<script>
const out=document.getElementById('out');
async function call(path,method){const r=await fetch(path,{method,headers:{Authorization:'Bearer '+document.getElementById('key').value}});
out.textContent=path+' -> '+r.status+'\\n'+await r.text();}
document.getElementById('pair').onclick=()=>call('/relay/admin/pair-code','POST');
document.getElementById('status').onclick=()=>call('/relay/admin/status','GET');
document.getElementById('revoke').onclick=()=>call('/relay/admin/revoke','POST');
</script></body>`;

module.exports = { handleRelayHttp, handleDeviceUpgrade };
