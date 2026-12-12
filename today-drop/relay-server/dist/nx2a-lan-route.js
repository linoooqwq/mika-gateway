"use strict";
// /nx2a-lan WebSocket route for the Altare gateway.
//
// The gateway already owns its HTTPS port and a single `upgrade` listener, so
// this module only adds a branch for the nx2a-lan path: no extra port, no extra
// process, no extra server. It adapts `ws` sockets to the transport interface
// that relay.ts expects and keeps the relay session bound to the socket.
//
// Mounting (inside the existing `server.on('upgrade', ...)` in index.js):
//
//   const { isNx2aLanUpgrade, handleNx2aLanUpgrade } = require('./today-drop/relay-server/dist/nx2a-lan-route');
//   server.on('upgrade', (req, socket, head) => {
//     const url = new URL(req.url, 'http://localhost');
//     if (url.pathname === '/device') return handleDeviceUpgrade(req, socket);
//     if (isNx2aLanUpgrade(req)) return handleNx2aLanUpgrade(req, socket, head);
//     socket.destroy();
//   });
Object.defineProperty(exports, "__esModule", { value: true });
exports.createNx2aLanRoute = createNx2aLanRoute;
exports.getNx2aLanRoute = getNx2aLanRoute;
exports.isNx2aLanUpgrade = isNx2aLanUpgrade;
exports.handleNx2aLanUpgrade = handleNx2aLanUpgrade;
exports.closeNx2aLanRoute = closeNx2aLanRoute;
const relay_1 = require("./relay");
const relay_protocol_1 = require("./relay-protocol");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const wsModule = require('ws');
function pathnameOf(req) {
    const raw = req.url || '/';
    const query = raw.indexOf('?');
    return query === -1 ? raw : raw.slice(0, query);
}
function rejectUpgrade(socket, status, body) {
    try {
        socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
    }
    catch {
        /* socket already gone */
    }
    socket.destroy();
}
function remoteAddressOf(socket, req) {
    const direct = socket.remoteAddress;
    return direct ?? req.socket?.remoteAddress ?? null;
}
/** Wrap a `ws` socket in the minimal transport the relay talks to. */
function adaptSocket(ws) {
    return {
        sendText(text) {
            ws.send(text, err => {
                if (err)
                    ws.terminate();
            });
        },
        sendBinary(frame) {
            ws.send(frame, err => {
                if (err)
                    ws.terminate();
            });
        },
        close(code, reason) {
            try {
                ws.close(code, reason);
            }
            catch {
                ws.terminate();
            }
        },
    };
}
function createNx2aLanRoute(options = {}) {
    const path = options.path ?? relay_protocol_1.NX2A_LAN_PATH;
    const maxPayloadBytes = options.maxPayloadBytes ?? 64 * 1024;
    const relay = options.relay ?? new relay_1.RelayServer();
    const server = new wsModule.WebSocketServer({
        noServer: true,
        perMessageDeflate: false,
        maxPayload: maxPayloadBytes,
    });
    server.on('error', () => {
        /* listener keeps an emit from throwing; failures are per-socket */
    });
    let started = false;
    return {
        relay,
        path,
        matches(req) {
            return pathnameOf(req) === path;
        },
        handleUpgrade(req, socket, head) {
            if (!started) {
                relay.start();
                started = true;
            }
            try {
                server.handleUpgrade(req, socket, head ?? Buffer.alloc(0), (ws) => {
                    const session = relay.connect(adaptSocket(ws), {
                        remoteAddress: remoteAddressOf(socket, req),
                    });
                    ws.on('message', (data, isBinary) => {
                        try {
                            relay.receive(session, isBinary ? data : data.toString('utf8'));
                        }
                        catch {
                            // A single malformed frame must never take the gateway down.
                            ws.terminate();
                        }
                    });
                    ws.on('close', () => {
                        relay.disconnect(session, 'socket_closed');
                    });
                    ws.on('error', () => {
                        relay.disconnect(session, 'error');
                        ws.terminate();
                    });
                });
            }
            catch {
                rejectUpgrade(socket, '400 Bad Request', 'nx2a-lan: handshake failed\n');
            }
        },
        close() {
            relay.stop();
            try {
                server.close();
            }
            catch {
                /* already closed */
            }
        },
    };
}
// ---------------------------------------------------------------------------
// Process-wide singleton, used by the gateway's upgrade handler
// ---------------------------------------------------------------------------
let singleton = null;
function getNx2aLanRoute() {
    if (!singleton)
        singleton = createNx2aLanRoute();
    return singleton;
}
function isNx2aLanUpgrade(req) {
    return pathnameOf(req) === relay_protocol_1.NX2A_LAN_PATH;
}
/** Drop-in branch for the gateway's `upgrade` listener. */
function handleNx2aLanUpgrade(req, socket, head) {
    const route = getNx2aLanRoute();
    if (!route.matches(req)) {
        rejectUpgrade(socket, '404 Not Found', 'nx2a-lan: unknown path\n');
        return;
    }
    route.handleUpgrade(req, socket, head);
}
/** Tear-down hook for tests and for graceful shutdown. */
function closeNx2aLanRoute() {
    if (!singleton)
        return;
    singleton.close();
    singleton = null;
}
