// Minimal RFC6455 WebSocket server (no dependencies).
// Handles: handshake with subprotocol selection, text/binary messages (incl.
// fragmented), ping->pong, close. Client frames are masked per spec.
const crypto = require('crypto');

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function acceptWebSocket(req, socket, { subprotocol = null, maxMessage = 2 * 1024 * 1024 } = {}) {
  const key = req.headers['sec-websocket-key'];
  if (!key) { socket.destroy(); return null; }
  const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
  let head = 'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n`;
  if (subprotocol) head += `Sec-WebSocket-Protocol: ${subprotocol}\r\n`;
  head += '\r\n';
  socket.write(head);
  socket.setNoDelay(true);

  const handlers = { message: null, close: null, pong: null };
  let buffer = Buffer.alloc(0);
  let fragments = [];
  let fragmentBytes = 0;
  // Opcode of the first fragment of the message being assembled (0x1 text,
  // 0x2 binary); continuations (0x0) keep it. Text is delivered as a string
  // (as before), binary as a Buffer so arbitrary bytes round-trip intact.
  let fragmentOpcode = 0x1;
  let closed = false;

  function sendFrame(opcode, payload) {
    if (closed) return;
    const len = payload.length;
    let header;
    if (len < 126) { header = Buffer.alloc(2); header[1] = len; }
    else if (len < 65536) { header = Buffer.alloc(4); header[1] = 126; header.writeUInt16BE(len, 2); }
    else { header = Buffer.alloc(10); header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2); }
    header[0] = 0x80 | opcode;
    socket.write(Buffer.concat([header, payload]));
  }

  const conn = {
    sendText(text) { sendFrame(0x1, Buffer.from(text, 'utf8')); },
    sendBinary(payload) { sendFrame(0x2, Buffer.isBuffer(payload) ? payload : Buffer.from(payload)); },
    ping() { sendFrame(0x9, Buffer.alloc(0)); },
    close(code, reason) {
      if (closed) return;
      try {
        let payload = Buffer.alloc(0);
        if (typeof code === 'number') {
          const r = reason ? Buffer.from(String(reason), 'utf8') : Buffer.alloc(0);
          payload = Buffer.alloc(2 + r.length);
          payload.writeUInt16BE(code, 0);
          r.copy(payload, 2);
        }
        sendFrame(0x8, payload);
      } catch {}
      socket.end();
    },
    destroy() { socket.destroy(); },
    onMessage(fn) { handlers.message = fn; },
    onClose(fn) { handlers.close = fn; },
    onPong(fn) { handlers.pong = fn; },
    get closed() { return closed; },
  };

  function emitClose() {
    if (closed) return;
    closed = true;
    if (handlers.close) handlers.close();
  }

  socket.on('data', chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    while (true) {
      if (buffer.length < 2) return;
      const b0 = buffer[0], b1 = buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) { if (buffer.length < 4) return; len = buffer.readUInt16BE(2); offset = 4; }
      else if (len === 127) {
        if (buffer.length < 10) return;
        const big = buffer.readBigUInt64BE(2);
        if (big > BigInt(maxMessage)) { conn.destroy(); return; }
        len = Number(big); offset = 10;
      }
      let mask = null;
      if (masked) { if (buffer.length < offset + 4) return; mask = buffer.subarray(offset, offset + 4); offset += 4; }
      if (buffer.length < offset + len) return;
      let payload = buffer.subarray(offset, offset + len);
      buffer = buffer.subarray(offset + len);
      if (mask) {
        payload = Buffer.from(payload);
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
      }
      if (opcode === 0x9) { sendFrame(0xA, payload); continue; }        // ping -> pong
      if (opcode === 0xA) { if (handlers.pong) handlers.pong(); continue; }
      if (opcode === 0x8) { conn.close(); emitClose(); return; }        // close
      if (opcode === 0x1 || opcode === 0x2 || opcode === 0x0) {
        if (opcode !== 0x0) fragmentOpcode = opcode;
        fragments.push(payload);
        fragmentBytes += payload.length;
        if (fragmentBytes > maxMessage) { conn.destroy(); return; }
        if (fin) {
          const msg = Buffer.concat(fragments);
          fragments = []; fragmentBytes = 0;
          if (handlers.message) handlers.message(fragmentOpcode === 0x2 ? msg : msg.toString('utf8'));
        }
        continue;
      }
      conn.destroy(); return; // unknown opcode
    }
  });
  socket.on('close', emitClose);
  socket.on('error', emitClose);
  return conn;
}

module.exports = { acceptWebSocket };
