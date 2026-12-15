// VLESS-over-WebSocket -> raw TCP relay (vpngate front, Altare edition).
//
// Replaces the Cloudflare Worker front (form 4). The Worker can open an
// outbound TCP socket and write to it, but its readable stream never
// delivers data back (0 bytes for google/example/gopher, "Stream was
// cancelled" on explicit read, on this Free account) -- so a Worker front
// can never relay VPN traffic. Node's net.connect works both ways, so the
// front lives here on the Altare gateway instead.
//
// Wire-up (index.js): server 'upgrade' on path /vpngate.
// FlClash FRONT node: server mika.go.altare.global, port 443, network ws,
// path /vpngate, tls true, uuid = VPNGATE_UUID (same UUID as the old Worker
// front, so existing configs only change server + path).
//
// Auth: the VLESS UUID must equal process.env.VPNGATE_UUID. No UUID set ->
// refuse everything. The UUID is the chain password; never log it, and
// never put it in git (it lives in the Altare app .env only).

const net = require('net');
const { acceptWebSocket } = require('./ws');

const UUID = (process.env.VPNGATE_UUID || '').toLowerCase();

let sessions = 0;
let bytesUp = 0;
let bytesDown = 0;

function parseVless(buf, expectedUuidBuf) {
  // Returns { host, port, payload } or null on bad input / bad UUID.
  // expectedUuidBuf (a 16-byte Buffer) overrides the VPNGATE_UUID check
  // so other routes (e.g. /ws-us) can reuse this parser with their own
  // UUID; without it the behaviour is exactly as before.
  if (!buf || buf.length < 24 || buf[0] !== 0) return null;
  if (expectedUuidBuf) {
    if (!buf.subarray(1, 17).equals(expectedUuidBuf)) return null;
  } else {
    const hb = [...buf.subarray(1, 17)].map(b => b.toString(16).padStart(2, '0')).join('');
    const uuid = hb.slice(0, 8) + '-' + hb.slice(8, 12) + '-' + hb.slice(12, 16) + '-' + hb.slice(16, 20) + '-' + hb.slice(20);
    if (!UUID || uuid.toLowerCase() !== UUID) return null;
  }
  let idx = 17;
  const addonLen = buf[idx]; idx += 1 + addonLen;
  const cmd = buf[idx]; idx += 1;
  const port = (buf[idx] << 8) | buf[idx + 1]; idx += 2;
  const atype = buf[idx]; idx += 1;
  let host = '';
  if (atype === 1) { host = [...buf.subarray(idx, idx + 4)].join('.'); idx += 4; }
  else if (atype === 2) { const l = buf[idx]; idx += 1; host = buf.subarray(idx, idx + l).toString('utf8'); idx += l; }
  else if (atype === 3) {
    const parts = [];
    for (let i = 0; i < 8; i++) parts.push(((buf[idx + i * 2] << 8) | buf[idx + i * 2 + 1]).toString(16));
    host = parts.join(':'); idx += 16;
  } else return null;
  if (cmd !== 1 || idx > buf.length) return null;
  return { host, port, payload: buf.subarray(idx) };
}

function handleVpngateUpgrade(req, socket, head) {
  // Bytes Node already read past the upgrade headers belong to the first
  // WebSocket frame; hand them back so ws.js sees them.
  if (head && head.length) socket.unshift(head);
  const conn = acceptWebSocket(req, socket, { maxMessage: 1024 * 1024 });
  if (!conn) return;
  sessions += 1;
  let tcp = null;
  let closed = false;
  let firstMessage = true;
  let closeTimer = null;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    sessions -= 1;
    if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; }
    if (tcp) { try { tcp.destroy(); } catch {} tcp = null; }
    try { conn.close(); } catch {}
  };

  // When the upstream TCP ends, the response bytes are still in flight
  // through the edge proxy. Closing the WebSocket at once makes the proxy
  // drop the queued data frames (the client only ever saw the [0,0]
  // header). Wait briefly so the data lands, then close.
  const closeSoon = () => {
    if (closed || closeTimer) return;
    closeTimer = setTimeout(cleanup, 500);
    if (closeTimer.unref) closeTimer.unref();
  };

  conn.onMessage(data => {
    if (closed) return;
    // VLESS is binary only.
    if (!Buffer.isBuffer(data)) { cleanup(); return; }
    if (firstMessage) {
      firstMessage = false;
      const parsed = parseVless(data);
      if (!parsed) { cleanup(); return; }
      tcp = net.connect({ host: parsed.host, port: parsed.port });
      tcp.setNoDelay(true);
      tcp.on('data', chunk => {
        if (closed) return;
        bytesDown += chunk.length;
        try { conn.sendBinary(chunk); } catch { cleanup(); }
      });
      tcp.on('close', closeSoon);
      tcp.on('error', err => {
        console.log('vpngate tcp error:', err && err.code ? err.code : String(err));
        closeSoon();
      });
      // VLESS response header [version, addon_len=0], then the payload.
      // net.Socket buffers the payload write until the TCP connect lands.
      try { conn.sendBinary(Buffer.from([data[0], 0])); } catch { cleanup(); return; }
      if (parsed.payload.length > 0) {
        bytesUp += parsed.payload.length;
        try { tcp.write(parsed.payload); } catch { cleanup(); }
      }
      return;
    }
    // Subsequent messages are raw stream bytes for the TCP socket.
    if (!tcp) { cleanup(); return; }
    bytesUp += data.length;
    try { tcp.write(data); } catch { cleanup(); }
  });
  conn.onClose(cleanup);
}

function vpngateStatus() {
  return { uuidConfigured: !!UUID, sessions, bytesUp, bytesDown };
}

module.exports = { handleVpngateUpgrade, vpngateStatus, parseVless };
