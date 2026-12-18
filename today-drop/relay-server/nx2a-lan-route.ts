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

import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { RelayServer } from './relay';
import type { RelaySession, RelayTransport } from './relay';
import { NX2A_LAN_PATH } from './relay-protocol';

// `ws` ships no type declarations unless @types/ws is installed, and we do not
// want a second dependency just for that, so describe the sliver we use.
interface WsSocket {
  send(data: string | Buffer, cb?: (err?: Error) => void): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
  on(event: string, cb: (...args: any[]) => void): void;
}

interface WsServer {
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, cb: (ws: WsSocket) => void): void;
  close(cb?: () => void): void;
  on(event: string, cb: (...args: any[]) => void): void;
}

interface WsModule {
  WebSocketServer: new (options: Record<string, unknown>) => WsServer;
}

// eslint-disable-next-line @typescript-eslint/no-var-requires
const wsModule = require('ws') as WsModule;

export interface Nx2aLanRouteOptions {
  /** Share a relay instance (the gateway keeps one per process). */
  relay?: RelayServer;
  /** Path to claim; defaults to /nx2a-lan. */
  path?: string;
  /** Largest single WebSocket message accepted, in bytes. */
  maxPayloadBytes?: number;
}

export interface Nx2aLanRoute {
  readonly relay: RelayServer;
  readonly path: string;
  /** True for requests that belong to this route. */
  matches(req: { url?: string }): boolean;
  /** Complete the handshake and start relaying for this socket. */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head?: Buffer): void;
  /** Stop the sweeper and refuse further upgrades. */
  close(): void;
}

function pathnameOf(req: { url?: string }): string {
  const raw = req.url || '/';
  const query = raw.indexOf('?');
  return query === -1 ? raw : raw.slice(0, query);
}

function rejectUpgrade(socket: Duplex, status: string, body: string): void {
  try {
    socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  } catch {
    /* socket already gone */
  }
  socket.destroy();
}

function remoteAddressOf(socket: Duplex, req: IncomingMessage): string | null {
  const direct = (socket as { remoteAddress?: string }).remoteAddress;
  return direct ?? req.socket?.remoteAddress ?? null;
}

/** Wrap a `ws` socket in the minimal transport the relay talks to. */
function adaptSocket(ws: WsSocket): RelayTransport {
  return {
    sendText(text: string): void {
      ws.send(text, err => {
        if (err) ws.terminate();
      });
    },
    sendBinary(frame: Buffer): void {
      ws.send(frame, err => {
        if (err) ws.terminate();
      });
    },
    close(code?: number, reason?: string): void {
      try {
        ws.close(code, reason);
      } catch {
        ws.terminate();
      }
    },
  };
}

export function createNx2aLanRoute(options: Nx2aLanRouteOptions = {}): Nx2aLanRoute {
  const path = options.path ?? NX2A_LAN_PATH;
  const maxPayloadBytes = options.maxPayloadBytes ?? 64 * 1024;
  const relay = options.relay ?? new RelayServer();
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

    matches(req: { url?: string }): boolean {
      return pathnameOf(req) === path;
    },

    handleUpgrade(req: IncomingMessage, socket: Duplex, head?: Buffer): void {
      /* Disable Nagle on the raw TCP socket: the relay carries tiny 60-76 B
         game packets and Nagle would delay each send by up to ~200 ms. */
      (socket as { setNoDelay?: (noDelay: boolean) => void }).setNoDelay?.(true);
      if (!started) {
        relay.start();
        started = true;
      }
      try {
        server.handleUpgrade(req, socket, head ?? Buffer.alloc(0), (ws: WsSocket) => {
          const session: RelaySession = relay.connect(adaptSocket(ws), {
            remoteAddress: remoteAddressOf(socket, req),
          });
          ws.on('message', (data: Buffer, isBinary: boolean) => {
            try {
              relay.receive(session, isBinary ? data : data.toString('utf8'));
            } catch {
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
      } catch {
        rejectUpgrade(socket, '400 Bad Request', 'nx2a-lan: handshake failed\n');
      }
    },

    close(): void {
      relay.stop();
      try {
        server.close();
      } catch {
        /* already closed */
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Process-wide singleton, used by the gateway's upgrade handler
// ---------------------------------------------------------------------------

let singleton: Nx2aLanRoute | null = null;

export function getNx2aLanRoute(): Nx2aLanRoute {
  if (!singleton) singleton = createNx2aLanRoute();
  return singleton;
}

export function isNx2aLanUpgrade(req: { url?: string }): boolean {
  return pathnameOf(req) === NX2A_LAN_PATH;
}

/** Drop-in branch for the gateway's `upgrade` listener. */
export function handleNx2aLanUpgrade(req: IncomingMessage, socket: Duplex, head?: Buffer): void {
  const route = getNx2aLanRoute();
  if (!route.matches(req)) {
    rejectUpgrade(socket, '404 Not Found', 'nx2a-lan: unknown path\n');
    return;
  }
  route.handleUpgrade(req, socket, head);
}

/** Tear-down hook for tests and for graceful shutdown. */
export function closeNx2aLanRoute(): void {
  if (!singleton) return;
  singleton.close();
  singleton = null;
}
