// HTTP CONNECT proxy for the OpenVPN app (and any client that speaks HTTP
// proxy). The tablet cannot reach VPN Gate nodes directly (blocked), and the
// OpenVPN app does not speak VLESS, so it cannot use the /vpngate relay.
// This gives it a plain CONNECT tunnel through the gateway instead:
//
//   OpenVPN app --CONNECT mika.go.altare.global:443--> gateway --TCP--> node
//
// The .ovpn uses: http-proxy mika.go.altare.global 443
// (the app opens a TLS session to the gateway domain first, then CONNECTs).
//
// Security: CONNECT is allow-listed to VPN Gate node IPs only (the fresh
// JP/KR pool). Anything else gets 403. No auth header is required because
// the target set is already narrow, but the list is the whole protection --
// do not open it up to arbitrary hosts.

const net = require('net');

// Fresh JP/KR pool (2026-12-15 08:12 snapshot, build_clash top-8 each).
// Format: "ip:port".
const ALLOW = new Set([
  '219.100.37.213:443', // JP-01
  '219.100.37.183:443', // JP-02
  '219.100.37.112:443', // JP-03
  '219.100.37.182:443', // JP-04
  '219.100.37.58:443',  // JP-05
  '219.100.37.211:443', // JP-06
  '36.14.180.163:1679', // JP-07
  '112.68.252.129:1205',// JP-08
  '222.234.186.190:1979',// KR-01
  '183.106.84.223:1418',// KR-02
  '220.92.176.236:995', // KR-03
  '59.7.79.215:995',    // KR-04
  '180.65.115.39:995',  // KR-05
  '222.116.131.2:995',  // KR-06
  '221.144.30.91:1545', // KR-07
  '58.76.160.111:1471', // KR-08
]);

let sessions = 0;
let bytesUp = 0;
let bytesDown = 0;

function connectStatus() {
  return { allowlisted: ALLOW.size, sessions, bytesUp, bytesDown };
}

function handleConnect(req, socket, head) {
  // req.url for CONNECT is "host:port".
  const target = (req.url || '').trim();
  const m = /^([^:\[\]]+|\[[^\]]+\]):(\d+)$/.exec(target);
  if (!m) {
    socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
    socket.destroy();
    return;
  }
  const host = m[1].replace(/^\[|\]$/g, '');
  const port = Number(m[2]);
  const key = `${host}:${port}`;
  if (!ALLOW.has(key)) {
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    socket.destroy();
    return;
  }
  const upstream = net.connect(port, host, () => {
    sessions += 1;
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head && head.length) upstream.write(head);
    socket.pipe(upstream);
    upstream.pipe(socket);
    socket.on('data', (c) => { bytesUp += c.length; });
    upstream.on('data', (c) => { bytesDown += c.length; });
  });
  const cleanup = () => {
    try { socket.destroy(); } catch (_) {}
    try { upstream.destroy(); } catch (_) {}
  };
  upstream.on('error', cleanup);
  socket.on('error', cleanup);
  socket.on('close', () => { sessions = Math.max(0, sessions - 1); try { upstream.destroy(); } catch (_) {} });
  upstream.on('close', () => { try { socket.destroy(); } catch (_) {} });
}

module.exports = { handleConnect, connectStatus };
