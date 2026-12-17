// Home-line relay entry, merged into the mika gateway (2026-12-15).
//
// VLESS-over-WebSocket -> URnetwork residential exit (Houston, AT&T).
// Replaces the planned standalone Altare app "home-line-entry": the free
// plan has 1 app slot, already used by mika, so the entry lives here.
//
// Wire-up (index.js): server 'upgrade' on any path /ws-<id> (e.g. /ws-us,
// /ws-hk); the line is looked up by request path in the fetched config.
// FlClash node: server mika.go.altare.global, port 443, network ws,
// path /ws-us, tls true, uuid = the line uuid in the config.
//
// Config: JSON fetched from process.env.HOME_LINE_CONFIG_URL at boot and
// every 5 min, same shape as the standalone relay-entry CONFIG_URL:
// {"lines": {id: {uuid, path, ur_host, ur_port}}}. No URL set, or the
// fetch failing, -> the route refuses upgrades and the rest of the
// gateway is unaffected. The URL and everything it serves are
// credentials: never log them, never put them in git (they live in the
// Altare app .env only).
//
// Auth: the VLESS UUID must equal the line's uuid from the config.
// Dial: TLS to ur_host:ur_port + HTTP CONNECT to the target.
// Fail-safe: dial failures only drop that one connection. Nothing here
// ever exits or restarts the process; the gateway must stay up for /v1,
// /health and /vpngate. (The standalone entry's self-heal watchdog,
// hedged dials, warm pool and self-probe were deliberately NOT ported:
// they exist to restart a disposable relay process, which would be
// catastrophic here.)

const https = require('https');
const http = require('http');
const tls = require('tls');
const { acceptWebSocket } = require('./ws');
const { parseVless } = require('./vpngate');

const CONFIG_URL = process.env.HOME_LINE_CONFIG_URL || '';
const DIAL_TIMEOUT_MS = Number(process.env.HOME_LINE_DIAL_TIMEOUT_MS) || 45000;
const FETCH_TIMEOUT_MS = 15000;
const CONFIG_BODY_CAP = 1024 * 1024;
const REFRESH_MS = 5 * 60 * 1000;

let LINES = {}; // path -> {uuidBuf, ur_host, ur_port, id}
let sessions = 0;
let bytesUp = 0;
let bytesDown = 0;
let lastFetchOk = false;
let lastFetchAt = null;
let fetchFailures = 0;
let fetchTimer = null;

function uuidBytes(u) {
  const hex = String(u).replace(/-/g, '');
  if (!/^[0-9a-f]{32}$/i.test(hex)) return null;
  return Buffer.from(hex, 'hex');
}

function scheduleFetch(delayMs) {
  if (fetchTimer) clearTimeout(fetchTimer);
  fetchTimer = setTimeout(fetchConfig, delayMs);
  if (fetchTimer.unref) fetchTimer.unref();
}

function fetchFailed(reason) {
  // Keep serving the last good LINES; retry soon, then back off to the
  // regular 5-minute cycle.
  fetchFailures += 1;
  console.log('homeline config fetch failed:', reason,
    `(consecutive failures: ${fetchFailures})`);
  scheduleFetch(fetchFailures < 3 ? 30 * 1000 : REFRESH_MS);
}

function fetchConfig(url, redirectsLeft) {
  if (!CONFIG_URL) return;
  const target = url || CONFIG_URL;
  const hops = redirectsLeft === undefined ? 3 : redirectsLeft;
  const mod = target.startsWith('http://') ? http : https;
  let settled = false;
  const fail = (reason) => { if (!settled) { settled = true; fetchFailed(reason); } };
  const req = mod.get(target, { headers: { 'User-Agent': 'homeline-relay' } }, (res) => {
    const status = res.statusCode || 0;
    if (status >= 300 && status < 400 && res.headers.location) {
      res.resume();
      if (hops <= 0) return fail(`too many redirects (last status ${status})`);
      let nextUrl;
      try { nextUrl = new URL(res.headers.location, target).href; }
      catch { return fail(`bad redirect location (status ${status})`); }
      settled = true;
      return fetchConfig(nextUrl, hops - 1);
    }
    let body = '';
    res.on('data', (d) => {
      body += d;
      if (body.length > CONFIG_BODY_CAP) { req.destroy(); fail('config body too large'); }
    });
    res.on('end', () => {
      if (settled) return;
      if (status !== 200) return fail(`status ${status}`);
      try {
        const cfg = JSON.parse(body);
        const next = {};
        for (const [id, l] of Object.entries(cfg.lines || {})) {
          const ub = uuidBytes(l.uuid);
          if (ub && l.path && l.ur_host && l.ur_port) {
            next[l.path] = { uuidBuf: ub, ur_host: l.ur_host, ur_port: l.ur_port, id };
          }
        }
        if (Object.keys(next).length) {
          settled = true;
          LINES = next;
          fetchFailures = 0;
          lastFetchOk = true;
          lastFetchAt = new Date().toISOString();
          console.log('homeline config loaded:', Object.keys(next).join(','));
          scheduleFetch(REFRESH_MS);
        } else {
          fail('no usable lines in config');
        }
      } catch (e) {
        fail('parse error');
      }
    });
  });
  req.setTimeout(FETCH_TIMEOUT_MS, () => { req.destroy(); fail('request timeout'); });
  req.on('error', (e) => fail(`network error: ${e.message}`));
}
fetchConfig();

// One dial attempt: TLS to the line's UR edge + HTTP CONNECT to the
// target. cb fires exactly once with (null, sock, rest) on success or
// (err) where err.kind is 'refused' | 'error' | 'close' | 'timeout'.
function dialViaProxy(line, host, port, cb) {
  let done = false;
  let sock = null;
  const finish = (err, rest) => {
    if (done) return;
    done = true;
    if (err) { if (sock) sock.destroy(); cb(err); return; }
    sock.removeAllListeners('data');
    cb(null, sock, rest);
  };
  const fail = (kind, msg) => { const e = new Error(msg); e.kind = kind; finish(e); };
  sock = tls.connect(
    { host: line.ur_host, port: line.ur_port, servername: line.ur_host },
    () => {
      if (!done) {
        try {
          sock.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\nProxy-Connection: keep-alive\r\n\r\n`);
        } catch { fail('error', 'connect write failed'); }
      }
    }
  );
  let resp = Buffer.alloc(0);
  sock.on('data', (d) => {
    if (done) return;
    resp = Buffer.concat([resp, d]);
    const idx = resp.indexOf('\r\n\r\n');
    if (idx === -1) { if (resp.length > 8192) fail('error', 'bad proxy resp'); return; }
    const head = resp.subarray(0, idx).toString('latin1');
    if (!/^HTTP\/1\.[01] 200/.test(head)) {
      console.log('homeline proxy refused:', head.split('\r\n')[0]);
      fail('refused', 'proxy refused');
      return;
    }
    finish(null, resp.subarray(idx + 4));
  });
  sock.on('error', (e) => { if (!done) { console.log('homeline dial error:', e.message); fail('error', e.message); } });
  sock.on('close', () => { if (!done) fail('close', 'proxy closed'); });
  sock.setTimeout(DIAL_TIMEOUT_MS, () => { if (!done) { console.log('homeline dial timeout to edge'); fail('timeout', 'proxy timeout'); } });
  return {
    cancel() { if (done) return; done = true; if (sock) sock.destroy(); },
  };
}

function vlessHeaderLength(buf) {
  // Expected total length of the VLESS request header, or -1 when the
  // buffer is too short to tell, or -2 for an invalid address type.
  if (!buf || buf.length < 18) return -1;
  const addonLen = buf[17];
  const base = 18 + addonLen;
  if (buf.length < base + 4) return -1;
  const atype = buf[base + 3];
  if (atype === 1) return base + 8;
  if (atype === 2) {
    if (buf.length < base + 5) return -1;
    return base + 5 + buf[base + 4];
  }
  if (atype === 3) return base + 20;
  return -2;
}

function handleHomelineUpgrade(req, socket, head) {
  const pathname = new URL(req.url, 'http://localhost').pathname;
  const line = LINES[pathname];
  if (!line) {
    console.log('homeline upgrade refused: no line configured for', pathname);
    socket.destroy();
    return;
  }
  // Bytes Node already read past the upgrade headers belong to the first
  // WebSocket frame; hand them back so ws.js sees them.
  if (head && head.length) socket.unshift(head);
  const conn = acceptWebSocket(req, socket, { maxMessage: 1024 * 1024 });
  if (!conn) return;
  sessions += 1;
  let tcp = null;
  let dial = null;
  let closed = false;
  let closeTimer = null;
  let headerBuf = Buffer.alloc(0);
  let headerDone = false;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    sessions -= 1;
    if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; }
    if (dial) { dial.cancel(); dial = null; }
    if (tcp) { try { tcp.destroy(); } catch {} tcp = null; }
    try { conn.close(); } catch {}
  };

  // When the upstream TCP ends, the response bytes are still in flight
  // through the edge proxy. Closing the WebSocket at once makes the proxy
  // drop the queued data frames (same as /vpngate). Wait briefly so the
  // data lands, then close.
  const closeSoon = () => {
    if (closed || closeTimer) return;
    closeTimer = setTimeout(cleanup, 500);
    if (closeTimer.unref) closeTimer.unref();
  };

  conn.onMessage(data => {
    if (closed) return;
    // VLESS is binary only.
    if (!Buffer.isBuffer(data)) { cleanup(); return; }
    if (headerDone) {
      // Subsequent messages are raw stream bytes for the TCP socket.
      if (!tcp) { cleanup(); return; }
      bytesUp += data.length;
      try { tcp.write(data); } catch { cleanup(); }
      return;
    }
    // Buffer until the VLESS header parses (the header may span frames).
    headerBuf = Buffer.concat([headerBuf, data]);
    if (headerBuf.length > 65536) { cleanup(); return; }
    const parsed = parseVless(headerBuf, line.uuidBuf);
    if (!parsed) {
      // Header not yet complete: wait for more frames. Header complete
      // but still unparsable (bad UUID / bad command / bad address):
      // drop promptly instead of hanging.
      const need = vlessHeaderLength(headerBuf);
      if (need === -2) { console.log('homeline bad vless header: invalid address type'); cleanup(); return; }
      if (need > 0 && headerBuf.length >= need) { console.log('homeline bad vless header: parse failed'); cleanup(); return; }
      return;
    }
    headerDone = true;
    dial = dialViaProxy(line, parsed.host, parsed.port, (err, sock, proxyRest) => {
      dial = null;
      if (closed) { if (sock) sock.destroy(); return; }
      if (err) { cleanup(); return; }
      tcp = sock;
      tcp.setNoDelay(true);
      tcp.setTimeout(0);
      tcp.on('data', chunk => {
        if (closed) return;
        bytesDown += chunk.length;
        try { conn.sendBinary(chunk); } catch { cleanup(); }
      });
      tcp.on('close', closeSoon);
      tcp.on('error', err2 => {
        console.log('homeline tcp error:', err2 && err2.code ? err2.code : String(err2));
        closeSoon();
      });
      // VLESS response header [version, addon_len=0], then the payload.
      try { conn.sendBinary(Buffer.from([0, 0])); } catch { cleanup(); return; }
      if (proxyRest && proxyRest.length) {
        try { conn.sendBinary(proxyRest); } catch { cleanup(); return; }
      }
      if (parsed.payload.length > 0) {
        bytesUp += parsed.payload.length;
        try { tcp.write(parsed.payload); } catch { cleanup(); }
      }
    });
  });
  conn.onClose(cleanup);
}

function homelineStatus() {
  return {
    configured: !!CONFIG_URL && Object.keys(LINES).length > 0,
    lines: Object.keys(LINES),
    sessions,
    bytesUp,
    bytesDown,
    lastFetchOk,
    lastFetchAt,
  };
}

module.exports = { handleHomelineUpgrade, homelineStatus };
