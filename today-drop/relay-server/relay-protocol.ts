// Wire protocol for the nx2a-lan relay (shared by the server, the app client
// and the unit tests). One WebSocket carries two kinds of payload:
//
//   * JSON control messages  - UTF-8 text frames, always starting with "{"
//   * binary game-data frame - 14-byte header + the raw UDP payload
//
// Game-data header (big endian, 14 bytes):
//   [0]      type           0x01 = LAN game data
//   [1]      protocol       0x11 = UDP (IP protocol number 17)
//   [2..5]   source IP      relay overwrites this with the sender's virtual IP
//   [6..9]   dest IP        10.114.255.255 means "broadcast to the room"
//   [10..11] source port
//   [12..13] dest port      12345 for Mega Man Battle Network Legacy Collection
//
// The room password never crosses the wire. The server issues a 64-byte random
// challenge, the client answers with
//     proof = sha1( sha1(password) || challenge_bytes )
// plus its username; the server only ever stores sha1(password).

import { createHash, randomBytes as nodeRandomBytes, timingSafeEqual } from 'node:crypto';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** WebSocket path the relay listens on (shares the gateway's HTTPS port). */
export const NX2A_LAN_PATH = '/nx2a-lan';

/** Virtual subnet handed out per room: 10.114.0.1 - 10.114.0.8. */
export const VIRTUAL_SUBNET_PREFIX = '10.114.0.';
export const VIRTUAL_IP_MIN_INDEX = 1;
export const VIRTUAL_IP_MAX_INDEX = 8;
/** One address per player, so a room seats eight. */
export const MAX_ROOM_MEMBERS = VIRTUAL_IP_MAX_INDEX - VIRTUAL_IP_MIN_INDEX + 1;
/** The room creator always gets the first address. */
export const HOST_VIRTUAL_IP = '10.114.0.1';
/** Destination that fans a frame out to every member of the room. */
export const BROADCAST_VIRTUAL_IP = '10.114.255.255';

/** Game UDP port (both sides listen here in local-play mode). */
export const GAME_DATA_PORT = 12345;
/** Largest UDP payload the game produces; anything bigger is dropped. */
export const MAX_UDP_PAYLOAD_BYTES = 1472;

export const FRAME_HEADER_BYTES = 14;
export const MAX_FRAME_BYTES = FRAME_HEADER_BYTES + MAX_UDP_PAYLOAD_BYTES;
export const FRAME_TYPE_DATA = 0x01;
export const FRAME_PROTOCOL_UDP = 0x11;

/** Clients send HEARTBEAT every 10s; silence for 30s marks the seat lost. */
export const HEARTBEAT_INTERVAL_MS = 10_000;
export const HEARTBEAT_TIMEOUT_MS = HEARTBEAT_INTERVAL_MS * 3;
/** A lost seat (virtual IP + room slot) stays reserved this long for a rejoin. */
export const RESERVATION_MS = 30_000;

export const CHALLENGE_BYTES = 64;
export const CHALLENGE_TTL_MS = 30_000;

export const ROOM_CODE_LENGTH = 6;
/** No 0/O/1/I/L so codes survive being read out loud. */
export const ROOM_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

export const MAX_CONTROL_MESSAGE_BYTES = 8 * 1024;
export const MAX_ROOMS = 64;
export const MAX_USERNAME_LENGTH = 24;
export const MAX_ROOM_NAME_LENGTH = 32;
/** Advertise data (LDN SetAdvertiseData payload, at most 384 bytes) as hex. */
export const MAX_ADV_HEX_CHARS = 768;

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export class RelayProtocolError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'RelayProtocolError';
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// IPv4 / virtual-IP helpers
// ---------------------------------------------------------------------------

export function parseIpv4(value: string): number[] | null {
  const parts = value.split('.');
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    octets.push(n);
  }
  return octets;
}

export function ipv4ToBuffer(value: string): Buffer {
  const octets = parseIpv4(value);
  if (!octets) throw new RelayProtocolError('bad_ip', `not an IPv4 address: ${value}`);
  return Buffer.from(octets);
}

export function bufferToIpv4(buf: Buffer, offset = 0): string {
  if (buf.length < offset + 4) throw new RelayProtocolError('bad_ip', 'buffer too short for an IPv4 address');
  return `${buf[offset]}.${buf[offset + 1]}.${buf[offset + 2]}.${buf[offset + 3]}`;
}

/** Index 1..8 -> 10.114.0.1 .. 10.114.0.8. */
export function virtualIpAt(index: number): string {
  if (!Number.isInteger(index) || index < VIRTUAL_IP_MIN_INDEX || index > VIRTUAL_IP_MAX_INDEX) {
    throw new RangeError(`virtual IP index out of range: ${index}`);
  }
  return `${VIRTUAL_SUBNET_PREFIX}${index}`;
}

/** 10.114.0.N -> N, or null when the address is outside the relay range. */
export function virtualIpOctet(ip: string): number | null {
  if (!ip.startsWith(VIRTUAL_SUBNET_PREFIX)) return null;
  const rest = ip.slice(VIRTUAL_SUBNET_PREFIX.length);
  if (!/^\d{1,3}$/.test(rest)) return null;
  const n = Number(rest);
  return n >= VIRTUAL_IP_MIN_INDEX && n <= VIRTUAL_IP_MAX_INDEX ? n : null;
}

export function isRelayVirtualIp(ip: string): boolean {
  return virtualIpOctet(ip) !== null;
}

export function isBroadcastIp(ip: string): boolean {
  return ip === BROADCAST_VIRTUAL_IP;
}

// ---------------------------------------------------------------------------
// Game-data frame codec
// ---------------------------------------------------------------------------

export interface FrameHeader {
  type: number;
  protocol: number;
  sourceIp: string;
  destinationIp: string;
  sourcePort: number;
  destinationPort: number;
}

export interface GameFrame extends FrameHeader {
  payload: Buffer;
}

function assertPort(port: number, field: string): void {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new RelayProtocolError('bad_port', `${field} is not a valid UDP port: ${port}`);
  }
}

export function encodeFrame(header: FrameHeader, payload: Buffer = Buffer.alloc(0)): Buffer {
  if (payload.length > MAX_UDP_PAYLOAD_BYTES) {
    throw new RelayProtocolError('payload_too_large', `payload is ${payload.length} bytes, max is ${MAX_UDP_PAYLOAD_BYTES}`);
  }
  assertPort(header.sourcePort, 'sourcePort');
  assertPort(header.destinationPort, 'destinationPort');
  const frame = Buffer.alloc(FRAME_HEADER_BYTES + payload.length);
  frame[0] = header.type & 0xff;
  frame[1] = header.protocol & 0xff;
  ipv4ToBuffer(header.sourceIp).copy(frame, 2);
  ipv4ToBuffer(header.destinationIp).copy(frame, 6);
  frame.writeUInt16BE(header.sourcePort, 10);
  frame.writeUInt16BE(header.destinationPort, 12);
  payload.copy(frame, FRAME_HEADER_BYTES);
  return frame;
}

export function decodeFrame(raw: Buffer): GameFrame {
  if (raw.length < FRAME_HEADER_BYTES) {
    throw new RelayProtocolError('short_frame', `frame is ${raw.length} bytes, header alone needs ${FRAME_HEADER_BYTES}`);
  }
  return {
    type: raw[0],
    protocol: raw[1],
    sourceIp: bufferToIpv4(raw, 2),
    destinationIp: bufferToIpv4(raw, 6),
    sourcePort: raw.readUInt16BE(10),
    destinationPort: raw.readUInt16BE(12),
    payload: raw.subarray(FRAME_HEADER_BYTES),
  };
}

export function looksLikeControlMessage(raw: Buffer): boolean {
  return raw.length > 0 && raw[0] === 0x7b; // "{"
}

export type IncomingPayload =
  | { kind: 'control'; text: string }
  | { kind: 'frame'; frame: GameFrame };

/** Classify one WebSocket message, whichever frame type the transport used. */
export function decodeIncoming(data: string | Buffer): IncomingPayload {
  if (typeof data === 'string') return { kind: 'control', text: data };
  if (looksLikeControlMessage(data)) return { kind: 'control', text: data.toString('utf8') };
  return { kind: 'frame', frame: decodeFrame(data) };
}

// ---------------------------------------------------------------------------
// Control message types
// ---------------------------------------------------------------------------

export interface PeerEndpoint {
  host: string;
  port: number;
  family?: 'ipv4' | 'ipv6';
  /** Optional NAT classification reported by the client, e.g. "symmetric". */
  natType?: string;
}

export interface RoomMemberView {
  username: string;
  virtualIp: string;
  isHost: boolean;
  online: boolean;
  /** Public endpoint the member reported, when it has already done so. */
  endpoint: PeerEndpoint | null;
  /** Latest advertise payload this member sent (lowercase hex, '' when none). */
  advHex: string;
  /** Local-communication version this member reported (0 when none). */
  lcVersion: number;
}

export interface RoomSummary {
  roomCode: string;
  roomName: string;
  host: string;
  memberCount: number;
  maxMembers: number;
  hasPassword: boolean;
  createdAt: number;
  /** Advertise payload of the room's host (lowercase hex, '' when none). */
  hostAdvHex: string;
  /** Local-communication version the host reported on CREATE (0 when none). */
  lcVersion: number;
  /** LDN random bytes the host reported on CREATE (32 lowercase hex chars, '' when none). The game's session keys come from these 16 bytes. */
  randomHex: string;
  /** LDN session ID the host reported on CREATE (32 lowercase hex chars, '' when none). The guest must adopt the host's session verbatim. */
  sessionHex: string;
}

// ---- client -> server ----

export interface CreateMessage {
  type: 'CREATE';
  username: string;
  /** sha1(password) as 40 hex chars. The plaintext password is never sent. */
  passwordHash: string;
  /** Challenge echoed back so a stale CREATE frame cannot be replayed. */
  challenge: string;
  roomName?: string;
  /** Local-communication version of the host's game (e.g. 8317), 0 when absent. */
  lcVersion?: number;
  /** LDN random bytes of the host's network (16 bytes as 32 lowercase hex chars), '' when absent. */
  randomHex?: string;
  /** LDN session ID of the host's network (16 bytes as 32 lowercase hex chars), '' when absent. The guest's NetworkInfo must carry the host's session, not the room code. */
  sessionHex?: string;
}

export interface JoinMessage {
  type: 'JOIN';
  roomCode: string;
  username: string;
  /** sha1( sha1(password) || challenge_bytes ), 40 hex chars. */
  proof: string;
  challenge?: string;
  /** Local-communication version of the joining game (e.g. 8317), 0 when absent. */
  lcVersion?: number;
}

export interface LeaveMessage {
  type: 'LEAVE';
}

export interface HeartbeatMessage {
  type: 'HEARTBEAT';
  seq: number;
  sentAt?: number;
}

export interface ScanMessage {
  type: 'SCAN';
}

export interface ConnectMessage {
  type: 'CONNECT';
  targetIp?: string;
  targetUsername?: string;
}

export interface SyncMessage {
  type: 'SYNC';
  lastSeq?: number;
}

export interface EndpointMessage {
  type: 'ENDPOINT';
  endpoint: PeerEndpoint;
  /** Extra candidates (e.g. local LAN addresses) tried before falling back. */
  candidates?: PeerEndpoint[];
}

export interface PunchOkMessage {
  type: 'PUNCH_OK';
  peerUsername?: string;
  peerIp?: string;
  rttMs?: number;
  mode?: 'p2p' | 'relay';
}

export interface PunchFailMessage {
  type: 'PUNCH_FAIL';
  peerUsername?: string;
  peerIp?: string;
  reason?: string;
}

export interface AdvMessage {
  type: 'ADV';
  /** Advertise payload as hex. The server validates it (hex chars, even
   * length, at most MAX_ADV_HEX_CHARS) and silently ignores bad values. */
  dataHex?: string;
}

export type ClientMessage =
  | CreateMessage
  | JoinMessage
  | LeaveMessage
  | HeartbeatMessage
  | ScanMessage
  | ConnectMessage
  | SyncMessage
  | EndpointMessage
  | PunchOkMessage
  | PunchFailMessage
  | AdvMessage;

export type ClientMessageType = ClientMessage['type'];

export const CLIENT_MESSAGE_TYPES: readonly ClientMessageType[] = [
  'CREATE',
  'JOIN',
  'LEAVE',
  'HEARTBEAT',
  'SCAN',
  'CONNECT',
  'SYNC',
  'ENDPOINT',
  'PUNCH_OK',
  'PUNCH_FAIL',
  'ADV',
];

// ---- server -> client ----

export interface ChallengeMessage {
  type: 'CHALLENGE';
  /** Base64 of CHALLENGE_BYTES random bytes. */
  challenge: string;
  bytes: number;
  ttlMs: number;
}

export type JoinFailPhase = 'JOIN' | 'CREATE' | 'CONNECT';

export type JoinFailCode =
  | 'bad_message'
  | 'auth_failed'
  | 'challenge_expired'
  | 'room_not_found'
  | 'room_full'
  | 'name_taken'
  | 'already_in_room'
  | 'not_in_room'
  | 'peer_not_found'
  | 'server_busy'
  | 'internal_error';

export interface JoinFailMessage {
  type: 'JOIN_FAIL';
  code: JoinFailCode;
  message: string;
  phase: JoinFailPhase;
}

export interface CreateOkMessage {
  type: 'CREATE_OK';
  roomCode: string;
  roomName: string;
  username: string;
  virtualIp: string;
  broadcastIp: string;
  heartbeatIntervalMs: number;
  reservationMs: number;
  members: RoomMemberView[];
}

export interface JoinOkMessage {
  type: 'JOIN_OK';
  roomCode: string;
  roomName: string;
  username: string;
  /** Always 10.114.0.1 for the room creator, 10.114.0.2-8 for joiners. */
  virtualIp: string;
  broadcastIp: string;
  heartbeatIntervalMs: number;
  reservationMs: number;
  members: RoomMemberView[];
  /** LDN random bytes of the room's host network (32 lowercase hex chars, '' when none). */
  randomHex: string;
  /** LDN session ID of the room's host network (32 lowercase hex chars, '' when none). */
  sessionHex: string;
}

export interface MemberJoinedMessage {
  type: 'MEMBER_JOINED';
  member: RoomMemberView;
  /** True when the member reclaimed a seat still inside the 30s grace window. */
  resumed?: boolean;
}

export type MemberLeftReason = 'left' | 'disconnected' | 'timeout' | 'expired' | 'room_closed';

export interface MemberLeftMessage {
  type: 'MEMBER_LEFT';
  username: string;
  virtualIp: string;
  reason: MemberLeftReason;
  /** The seat is kept for RESERVATION_MS, the member may come back. */
  reserved?: boolean;
  /** The whole room is gone, the client should not try to rejoin. */
  roomClosed?: boolean;
}

export interface ScanRespMessage {
  type: 'SCAN_RESP';
  rooms: RoomSummary[];
}

export interface ConnectOkMessage {
  type: 'CONNECT_OK';
  virtualIp: string;
  targetUsername: string;
  targetIp: string;
  targetEndpoint: PeerEndpoint | null;
  /** "p2p" while punching looks possible, "relay" once it has failed. */
  mode: 'p2p' | 'relay';
}

export interface SyncStateMessage {
  type: 'SYNC';
  roomCode: string;
  roomName: string;
  virtualIp: string;
  heartbeatIntervalMs: number;
  reservationMs: number;
  members: RoomMemberView[];
  serverTime: number;
  /** LDN random bytes of the room's host network (32 lowercase hex chars, '' when none). */
  randomHex: string;
  /** LDN session ID of the room's host network (32 lowercase hex chars, '' when none). */
  sessionHex: string;
}

export interface PeerEndpointMessage {
  type: 'PEER_ENDPOINT';
  username: string;
  virtualIp: string;
  endpoint: PeerEndpoint | null;
  /** Public source address the relay saw on the WebSocket, when available. */
  observedHost?: string | null;
  candidates?: PeerEndpoint[];
}

export interface HeartbeatAckMessage {
  type: 'HEARTBEAT';
  seq: number;
  serverTime: number;
}

export type ServerMessage =
  | ChallengeMessage
  | CreateOkMessage
  | JoinOkMessage
  | JoinFailMessage
  | MemberJoinedMessage
  | MemberLeftMessage
  | ScanRespMessage
  | ConnectOkMessage
  | SyncStateMessage
  | PeerEndpointMessage
  | PunchOkMessage
  | PunchFailMessage
  | HeartbeatAckMessage;

export type ServerMessageType = ServerMessage['type'];

export const SERVER_MESSAGE_TYPES: readonly ServerMessageType[] = [
  'CHALLENGE',
  'CREATE_OK',
  'JOIN_OK',
  'JOIN_FAIL',
  'MEMBER_JOINED',
  'MEMBER_LEFT',
  'SCAN_RESP',
  'CONNECT_OK',
  'SYNC',
  'PEER_ENDPOINT',
  'PUNCH_OK',
  'PUNCH_FAIL',
  'HEARTBEAT',
];

export function serializeMessage(msg: ServerMessage | ClientMessage): string {
  return JSON.stringify(msg);
}

// ---------------------------------------------------------------------------
// Control message parsing (server side: defensive, throws on bad input)
// ---------------------------------------------------------------------------

function readString(obj: Record<string, unknown>, key: string, maxLength: number, required: boolean): string | undefined {
  const value = obj[key];
  if (value === undefined || value === null) {
    if (required) throw new RelayProtocolError('bad_message', `missing field: ${key}`);
    return undefined;
  }
  if (typeof value !== 'string') throw new RelayProtocolError('bad_message', `field ${key} must be a string`);
  if (value.length > maxLength) throw new RelayProtocolError('bad_message', `field ${key} is longer than ${maxLength}`);
  return value;
}

function readNumber(obj: Record<string, unknown>, key: string, min: number, max: number, required: boolean): number | undefined {
  const value = obj[key];
  if (value === undefined || value === null) {
    if (required) throw new RelayProtocolError('bad_message', `missing field: ${key}`);
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RelayProtocolError('bad_message', `field ${key} must be a number`);
  }
  if (value < min || value > max) throw new RelayProtocolError('bad_message', `field ${key} is out of range`);
  return value;
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

export function normalizeUsername(value: string): string {
  const name = value.trim();
  if (name.length === 0 || name.length > MAX_USERNAME_LENGTH) {
    throw new RelayProtocolError('bad_username', `username must be 1-${MAX_USERNAME_LENGTH} characters`);
  }
  if (CONTROL_CHARS.test(name)) throw new RelayProtocolError('bad_username', 'username contains control characters');
  return name;
}

export function isSha1Hex(value: string): boolean {
  return /^[0-9a-f]{40}$/.test(value);
}

export function normalizeSha1Hex(value: string): string {
  const lower = value.toLowerCase();
  if (!isSha1Hex(lower)) throw new RelayProtocolError('bad_hash', 'expected 40 hex characters');
  return lower;
}

/** Advertise payload as hex: even length, at most MAX_ADV_HEX_CHARS chars. */
export function isAdvHex(value: string): boolean {
  return value.length <= MAX_ADV_HEX_CHARS && value.length % 2 === 0 && /^[0-9a-f]*$/i.test(value);
}

/** LDN random bytes as hex: exactly 32 lowercase hex chars (16 bytes). */
export function isRandomHex(value: string): boolean {
  return /^[0-9a-f]{32}$/.test(value);
}

/** Lowercase a valid advertise hex string, or null when it is not one. */
export function normalizeAdvHex(value: string): string | null {
  if (!isAdvHex(value)) return null;
  return value.toLowerCase();
}

export function isRoomCode(value: string): boolean {
  return new RegExp(`^[A-Z0-9]{${ROOM_CODE_LENGTH}}$`).test(value);
}

export function normalizeRoomCode(value: string): string {
  return value.trim().toUpperCase();
}

export function parsePeerEndpoint(value: unknown): PeerEndpoint {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new RelayProtocolError('bad_endpoint', 'endpoint must be an object');
  }
  const obj = value as Record<string, unknown>;
  const host = readString(obj, 'host', 64, true) as string;
  if (!/^[A-Za-z0-9.\-:]{1,64}$/.test(host)) throw new RelayProtocolError('bad_endpoint', 'endpoint host looks invalid');
  const port = readNumber(obj, 'port', 1, 65535, true) as number;
  if (!Number.isInteger(port)) throw new RelayProtocolError('bad_endpoint', 'endpoint port must be an integer');
  const endpoint: PeerEndpoint = { host, port };
  const family = readString(obj, 'family', 8, false);
  if (family === 'ipv4' || family === 'ipv6') endpoint.family = family;
  const natType = readString(obj, 'natType', 32, false);
  if (natType) endpoint.natType = natType;
  return endpoint;
}

export function parseClientMessage(text: string): ClientMessage {
  if (text.length > MAX_CONTROL_MESSAGE_BYTES) {
    throw new RelayProtocolError('message_too_large', `control message exceeds ${MAX_CONTROL_MESSAGE_BYTES} bytes`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new RelayProtocolError('bad_json', 'control message is not valid JSON');
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new RelayProtocolError('bad_message', 'control message must be a JSON object');
  }
  const obj = raw as Record<string, unknown>;
  const type = obj.type;
  if (typeof type !== 'string') throw new RelayProtocolError('bad_message', 'control message needs a string type');

  switch (type) {
    case 'CREATE': {
      const msg: CreateMessage = {
        type: 'CREATE',
        username: normalizeUsername(readString(obj, 'username', MAX_USERNAME_LENGTH, true) as string),
        passwordHash: normalizeSha1Hex(readString(obj, 'passwordHash', 40, true) as string),
        challenge: readString(obj, 'challenge', 512, true) as string,
      };
      const roomName = readString(obj, 'roomName', MAX_ROOM_NAME_LENGTH, false);
      if (roomName !== undefined) msg.roomName = roomName.trim();
      const lcVersion = readNumber(obj, 'lcVersion', 0, 0x7fffffff, false);
      if (lcVersion !== undefined) msg.lcVersion = Math.floor(lcVersion);
      const randomHex = readString(obj, 'randomHex', 32, false);
      if (randomHex !== undefined && isRandomHex(randomHex.toLowerCase())) msg.randomHex = randomHex.toLowerCase();
      const sessionHex = readString(obj, 'sessionHex', 32, false);
      if (sessionHex !== undefined && isRandomHex(sessionHex.toLowerCase())) msg.sessionHex = sessionHex.toLowerCase();
      return msg;
    }
    case 'JOIN': {
      const roomCode = normalizeRoomCode(readString(obj, 'roomCode', 16, true) as string);
      if (!isRoomCode(roomCode)) throw new RelayProtocolError('bad_message', `room code must be ${ROOM_CODE_LENGTH} characters`);
      const msg: JoinMessage = {
        type: 'JOIN',
        roomCode,
        username: normalizeUsername(readString(obj, 'username', MAX_USERNAME_LENGTH, true) as string),
        proof: normalizeSha1Hex(readString(obj, 'proof', 40, true) as string),
      };
      const challenge = readString(obj, 'challenge', 512, false);
      if (challenge !== undefined) msg.challenge = challenge;
      const lcVersion = readNumber(obj, 'lcVersion', 0, 0x7fffffff, false);
      if (lcVersion !== undefined) msg.lcVersion = Math.floor(lcVersion);
      return msg;
    }
    case 'LEAVE':
      return { type: 'LEAVE' };
    case 'HEARTBEAT':
      return {
        type: 'HEARTBEAT',
        seq: readNumber(obj, 'seq', 0, Number.MAX_SAFE_INTEGER, false) ?? 0,
        sentAt: readNumber(obj, 'sentAt', 0, Number.MAX_SAFE_INTEGER, false),
      };
    case 'SCAN':
      return { type: 'SCAN' };
    case 'CONNECT': {
      const msg: ConnectMessage = { type: 'CONNECT' };
      const targetIp = readString(obj, 'targetIp', 64, false);
      if (targetIp) msg.targetIp = targetIp;
      const targetUsername = readString(obj, 'targetUsername', MAX_USERNAME_LENGTH, false);
      if (targetUsername) msg.targetUsername = targetUsername.trim();
      if (!msg.targetIp && !msg.targetUsername) {
        throw new RelayProtocolError('bad_message', 'CONNECT needs targetIp or targetUsername');
      }
      return msg;
    }
    case 'SYNC':
      return { type: 'SYNC', lastSeq: readNumber(obj, 'lastSeq', 0, Number.MAX_SAFE_INTEGER, false) };
    case 'ENDPOINT': {
      const msg: EndpointMessage = {
        type: 'ENDPOINT',
        endpoint: parsePeerEndpoint(obj.endpoint),
      };
      if (obj.candidates !== undefined) {
        if (!Array.isArray(obj.candidates)) throw new RelayProtocolError('bad_endpoint', 'candidates must be an array');
        if (obj.candidates.length > 8) throw new RelayProtocolError('bad_endpoint', 'too many candidates');
        msg.candidates = obj.candidates.map(parsePeerEndpoint);
      }
      return msg;
    }
    case 'PUNCH_OK': {
      const msg: PunchOkMessage = { type: 'PUNCH_OK' };
      const peerUsername = readString(obj, 'peerUsername', MAX_USERNAME_LENGTH, false);
      if (peerUsername) msg.peerUsername = peerUsername.trim();
      const peerIp = readString(obj, 'peerIp', 64, false);
      if (peerIp) msg.peerIp = peerIp;
      const rttMs = readNumber(obj, 'rttMs', 0, 60_000, false);
      if (rttMs !== undefined) msg.rttMs = rttMs;
      const mode = readString(obj, 'mode', 16, false);
      if (mode === 'p2p' || mode === 'relay') msg.mode = mode;
      return msg;
    }
    case 'PUNCH_FAIL': {
      const msg: PunchFailMessage = { type: 'PUNCH_FAIL' };
      const peerUsername = readString(obj, 'peerUsername', MAX_USERNAME_LENGTH, false);
      if (peerUsername) msg.peerUsername = peerUsername.trim();
      const peerIp = readString(obj, 'peerIp', 64, false);
      if (peerIp) msg.peerIp = peerIp;
      const reason = readString(obj, 'reason', 64, false);
      if (reason) msg.reason = reason;
      return msg;
    }
    case 'ADV': {
      // Deliberately lenient: a malformed ADV must be ignored by the
      // handler, never answered with a failure. Only a string is kept.
      const msg: AdvMessage = { type: 'ADV' };
      if (typeof obj.dataHex === 'string') msg.dataHex = obj.dataHex;
      return msg;
    }
    default:
      throw new RelayProtocolError('unknown_type', `unsupported control message type: ${type}`);
  }
}

// ---------------------------------------------------------------------------
// Challenge / response authentication
// ---------------------------------------------------------------------------

export function encodeChallenge(bytes: Buffer): string {
  return bytes.toString('base64');
}

export function decodeChallenge(challenge: string): Buffer {
  const bytes = Buffer.from(challenge, 'base64');
  if (bytes.length !== CHALLENGE_BYTES) {
    throw new RelayProtocolError('bad_challenge', `challenge must decode to ${CHALLENGE_BYTES} bytes`);
  }
  return bytes;
}

export function createChallenge(random: (size: number) => Buffer = nodeRandomBytes): string {
  return encodeChallenge(random(CHALLENGE_BYTES));
}

/** sha1(password) as hex: what the host sends on CREATE and the server stores. */
export function hashPassword(password: string): string {
  if (password.length === 0) throw new RelayProtocolError('bad_password', 'room password must not be empty');
  return createHash('sha1').update(password, 'utf8').digest('hex');
}

/** proof = sha1( sha1(password)_raw || challenge_bytes ), hex. */
export function computeProof(passwordHashHex: string, challenge: string): string {
  const inner = Buffer.from(normalizeSha1Hex(passwordHashHex), 'hex');
  const outer = createHash('sha1').update(inner).update(decodeChallenge(challenge)).digest();
  return outer.toString('hex');
}

export function computeProofForPassword(password: string, challenge: string): string {
  return computeProof(hashPassword(password), challenge);
}

/** Constant-time check of a client proof against the room's stored hash. */
export function verifyProof(proofHex: string, passwordHashHex: string, challenge: string): boolean {
  let expected: string;
  try {
    expected = computeProof(passwordHashHex, challenge);
  } catch {
    return false;
  }
  const given = Buffer.from(proofHex.toLowerCase(), 'utf8');
  const want = Buffer.from(expected, 'utf8');
  if (given.length !== want.length) return false;
  return timingSafeEqual(given, want);
}

/**
 * Client-side helper: the "sha1(sha1(password)+challenge)+username" answer,
 * split into two JSON fields so a username can never be cut in half.
 */
export function buildJoinResponse(
  username: string,
  password: string,
  challenge: string,
): { username: string; proof: string } {
  return { username: normalizeUsername(username), proof: computeProofForPassword(password, challenge) };
}

// ---------------------------------------------------------------------------
// Room codes
// ---------------------------------------------------------------------------

export function generateRoomCode(random: (size: number) => Buffer = nodeRandomBytes): string {
  let code = '';
  while (code.length < ROOM_CODE_LENGTH) {
    for (const byte of random(ROOM_CODE_LENGTH * 2)) {
      // Rejection sampling keeps the code uniform over the alphabet.
      if (byte >= 256 - (256 % ROOM_CODE_ALPHABET.length)) continue;
      code += ROOM_CODE_ALPHABET[byte % ROOM_CODE_ALPHABET.length];
      if (code.length === ROOM_CODE_LENGTH) break;
    }
  }
  return code;
}
