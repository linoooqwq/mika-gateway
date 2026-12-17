// Room manager + frame relay for nx2a-lan (remote local-play for the Switch
// emulator app). Lives inside the existing Altare gateway process and is driven
// by nx2a-lan-route.ts, which owns the WebSocket handshake.
//
// Responsibilities
//   * rooms: create / join / leave, 6-character room codes, ephemeral password
//     (only sha1(password) is ever received or stored)
//   * virtual IPs: 10.114.0.1 - 10.114.0.8, the creator always gets .1
//   * game-data forwarding: 14-byte header frames, unicast or broadcast
//   * heartbeats: 10s cadence, a silent seat is lost after 30s and its slot
//     stays reserved for another 30s so a reconnecting player gets the same IP
//   * P2P signalling: remembers each member's public endpoint, forwards
//     ENDPOINT / PUNCH_* between members, and keeps relaying when punching fails
//
// The class is transport agnostic (anything with sendText/sendBinary/close) and
// takes an injectable clock, so the tests need no sockets and no real timers.

import { randomBytes as nodeRandomBytes } from 'node:crypto';
import {
  BROADCAST_VIRTUAL_IP,
  CHALLENGE_BYTES,
  CHALLENGE_TTL_MS,
  FRAME_TYPE_DATA,
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_TIMEOUT_MS,
  HOST_VIRTUAL_IP,
  MAX_ROOM_MEMBERS,
  MAX_ROOMS,
  MAX_UDP_PAYLOAD_BYTES,
  RESERVATION_MS,
  VIRTUAL_IP_MAX_INDEX,
  decodeIncoming,
  encodeChallenge,
  encodeFrame,
  generateRoomCode,
  isBroadcastIp,
  normalizeAdvHex,
  parseClientMessage,
  verifyProof,
  virtualIpAt,
} from './relay-protocol';
import type {
  ClientMessage,
  GameFrame,
  JoinFailCode,
  JoinFailPhase,
  MemberLeftMessage,
  MemberLeftReason,
  PeerEndpoint,
  PeerEndpointMessage,
  RoomMemberView,
  RoomSummary,
  ServerMessage,
  SyncStateMessage,
} from './relay-protocol';

// ---------------------------------------------------------------------------
// Transport + session types
// ---------------------------------------------------------------------------

/** What the relay needs from a WebSocket; nx2a-lan-route.ts adapts `ws` to it. */
export interface RelayTransport {
  sendText(text: string): void;
  sendBinary(frame: Buffer): void;
  close(code?: number, reason?: string): void;
}

export interface RelaySession {
  readonly id: string;
  readonly connectedAt: number;
  remoteAddress: string | null;
  transport: RelayTransport | null;
  /** Base64 challenge handed out right after the upgrade. */
  challenge: string;
  challengeIssuedAt: number;
  lastSeenAt: number;
  roomCode: string | null;
  username: string | null;
}

export interface RelayServerOptions {
  /** Injectable clock (tests pass a fake one). */
  now?: () => number;
  /** Injectable randomness (tests pass a deterministic one). */
  randomBytes?: (size: number) => Buffer;
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
  reservationMs?: number;
  challengeTtlMs?: number;
  maxRooms?: number;
  log?: (level: 'info' | 'warn', message: string) => void;
}

export interface RoomSnapshot {
  code: string;
  name: string;
  hostUsername: string;
  createdAt: number;
  members: Array<{
    username: string;
    virtualIp: string;
    isHost: boolean;
    online: boolean;
    endpoint: PeerEndpoint | null;
    reservedUntil: number;
  }>;
}

export interface RelayStats {
  rooms: number;
  members: number;
  onlineMembers: number;
  framesRelayed: number;
  framesDropped: number;
  broadcasts: number;
  joins: number;
  rejections: number;
}

// ---------------------------------------------------------------------------
// Internal state
// ---------------------------------------------------------------------------

interface Member {
  /** lowercased username, the key inside a room */
  key: string;
  username: string;
  virtualIp: string;
  isHost: boolean;
  online: boolean;
  session: RelaySession | null;
  joinedAt: number;
  lastSeenAt: number;
  /** Non-zero while the seat is being held open after a disconnect. */
  reservedUntil: number;
  endpoint: PeerEndpoint | null;
  observedHost: string | null;
  candidates: PeerEndpoint[];
  /** Latest advertise payload this member sent (lowercase hex, '' when none). */
  advHex: string;
  /** Local-communication version this member reported (0 when none). */
  lcVersion: number;
}

interface Room {
  code: string;
  name: string;
  passwordHash: string;
  createdAt: number;
  hostUsername: string;
  members: Map<string, Member>;
  /** Local-communication version the host reported on CREATE (0 when none). */
  lcVersion: number;
  /** LDN random bytes the host reported on CREATE (32 lowercase hex chars, '' when none). */
  randomHex: string;
  /** LDN session ID the host reported on CREATE (32 lowercase hex chars, '' when none). */
  sessionHex: string;
}

type PairMode = 'p2p' | 'relay';

interface PairState {
  mode: PairMode;
  updatedAt: number;
  rttMs: number | null;
}

const CLOSE_HEARTBEAT_TIMEOUT = 4000;
const CLOSE_ROOM_CLOSED = 4001;

// ---------------------------------------------------------------------------
// RelayServer
// ---------------------------------------------------------------------------

export class RelayServer {
  readonly heartbeatIntervalMs: number;
  readonly heartbeatTimeoutMs: number;
  readonly reservationMs: number;
  readonly challengeTtlMs: number;

  private readonly now: () => number;
  private readonly randomBytes: (size: number) => Buffer;
  private readonly maxRooms: number;
  private readonly log: (level: 'info' | 'warn', message: string) => void;

  private readonly rooms = new Map<string, Room>();
  private readonly sessions = new Map<string, RelaySession>();
  /** "ipA>ipB" (sorted) -> last punch result, used to pick p2p vs relay. */
  private readonly pairs = new Map<string, PairState>();

  private counters = { framesRelayed: 0, framesDropped: 0, broadcasts: 0, joins: 0, rejections: 0 };
  private timer: ReturnType<typeof setInterval> | null = null;
  private sessionSeq = 0;

  constructor(options: RelayServerOptions = {}) {
    this.now = options.now ?? Date.now;
    this.randomBytes = options.randomBytes ?? nodeRandomBytes;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS;
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? HEARTBEAT_TIMEOUT_MS;
    this.reservationMs = options.reservationMs ?? RESERVATION_MS;
    this.challengeTtlMs = options.challengeTtlMs ?? CHALLENGE_TTL_MS;
    this.maxRooms = options.maxRooms ?? MAX_ROOMS;
    this.log = options.log ?? (() => {});
  }

  // -- connection lifecycle -------------------------------------------------

  /** Register a freshly upgraded socket and hand it its 64-byte challenge. */
  connect(transport: RelayTransport, info: { remoteAddress?: string | null } = {}): RelaySession {
    this.sessionSeq += 1;
    const now = this.now();
    const session: RelaySession = {
      id: `s${this.sessionSeq}`,
      connectedAt: now,
      remoteAddress: normalizeObservedHost(info.remoteAddress ?? null),
      transport,
      challenge: encodeChallenge(this.randomBytes(CHALLENGE_BYTES)),
      challengeIssuedAt: now,
      lastSeenAt: now,
      roomCode: null,
      username: null,
    };
    this.sessions.set(session.id, session);
    this.send(session, {
      type: 'CHALLENGE',
      challenge: session.challenge,
      bytes: CHALLENGE_BYTES,
      ttlMs: this.challengeTtlMs,
    });
    return session;
  }

  /** Socket went away. The seat survives for reservationMs so a rejoin keeps its IP. */
  disconnect(session: RelaySession, reason: 'socket_closed' | 'error' = 'socket_closed'): void {
    this.sessions.delete(session.id);
    const room = this.roomOf(session);
    if (room) {
      const member = this.memberOf(room, session);
      if (member && member.online) {
        this.log('info', `nx2a-lan: ${member.username} ${reason} in ${room.code}, seat held ${this.reservationMs}ms`);
        this.holdSeat(room, member, 'disconnected');
      }
    }
    session.roomCode = null;
    session.username = null;
    session.transport = null;
  }

  /** Feed one WebSocket message (text or binary) into the relay. */
  receive(session: RelaySession, data: string | Buffer): void {
    session.lastSeenAt = this.now();
    const room = this.roomOf(session);
    const member = room ? this.memberOf(room, session) : undefined;
    if (member) member.lastSeenAt = session.lastSeenAt;

    let incoming: ReturnType<typeof decodeIncoming>;
    try {
      incoming = decodeIncoming(data);
    } catch (err) {
      this.counters.framesDropped += 1;
      this.fail(session, 'bad_message', err instanceof Error ? err.message : 'unreadable frame', 'JOIN');
      return;
    }

    if (incoming.kind === 'control') {
      let message: ClientMessage;
      try {
        message = parseClientMessage(incoming.text);
      } catch (err) {
        this.counters.rejections += 1;
        this.fail(session, 'bad_message', err instanceof Error ? err.message : 'invalid control message', 'JOIN');
        return;
      }
      this.handleControl(session, message);
      return;
    }

    this.handleFrame(session, incoming.frame);
  }

  // -- background sweeper ---------------------------------------------------

  /** One sweep: heartbeat timeouts, expired reservations, empty rooms. */
  tick(now: number = this.now()): void {
    for (const room of [...this.rooms.values()]) {
      for (const member of [...room.members.values()]) {
        if (member.online) {
          if (now - member.lastSeenAt > this.heartbeatTimeoutMs) {
            this.log('warn', `nx2a-lan: ${member.username} missed heartbeats in ${room.code}`);
            this.holdSeat(room, member, 'timeout');
            continue;
          }
        } else if (member.reservedUntil > 0 && now >= member.reservedUntil) {
          this.expireSeat(room, member);
        }
      }
      if (this.rooms.get(room.code) === room && room.members.size === 0) {
        this.rooms.delete(room.code);
        this.log('info', `nx2a-lan: room ${room.code} empty, dropped`);
      }
    }
  }

  /** Drive tick() from a timer; unref'd so it never keeps the process alive. */
  start(): void {
    if (this.timer) return;
    const period = Math.max(500, Math.floor(this.heartbeatIntervalMs / 2));
    this.timer = setInterval(() => {
      try {
        this.tick();
      } catch (err) {
        this.log('warn', `nx2a-lan: tick failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }, period);
    if (typeof this.timer === 'object' && this.timer && 'unref' in this.timer) this.timer.unref();
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  // -- introspection (tests + health checks) --------------------------------

  describeRoom(code: string): RoomSnapshot | null {
    const room = this.rooms.get(code.toUpperCase());
    if (!room) return null;
    return {
      code: room.code,
      name: room.name,
      hostUsername: room.hostUsername,
      createdAt: room.createdAt,
      members: [...room.members.values()]
        .sort((a, b) => vIpOrder(a.virtualIp) - vIpOrder(b.virtualIp))
        .map(m => ({
          username: m.username,
          virtualIp: m.virtualIp,
          isHost: m.isHost,
          online: m.online,
          endpoint: m.endpoint,
          reservedUntil: m.reservedUntil,
        })),
    };
  }

  roomCodes(): string[] {
    return [...this.rooms.keys()];
  }

  sessionCount(): number {
    return this.sessions.size;
  }

  stats(): RelayStats {
    let members = 0;
    let onlineMembers = 0;
    for (const room of this.rooms.values()) {
      for (const member of room.members.values()) {
        members += 1;
        if (member.online) onlineMembers += 1;
      }
    }
    return {
      rooms: this.rooms.size,
      members,
      onlineMembers,
      framesRelayed: this.counters.framesRelayed,
      framesDropped: this.counters.framesDropped,
      broadcasts: this.counters.broadcasts,
      joins: this.counters.joins,
      rejections: this.counters.rejections,
    };
  }

  // -- control messages -----------------------------------------------------

  private handleControl(session: RelaySession, message: ClientMessage): void {
    switch (message.type) {
      case 'CREATE':
        this.handleCreate(session, message);
        return;
      case 'JOIN':
        this.handleJoin(session, message);
        return;
      case 'LEAVE':
        this.handleLeave(session);
        return;
      case 'HEARTBEAT':
        this.handleHeartbeat(session, message.seq);
        return;
      case 'SCAN':
        this.handleScan(session);
        return;
      case 'CONNECT':
        this.handleConnect(session, message);
        return;
      case 'SYNC':
        this.handleSync(session);
        return;
      case 'ENDPOINT':
        this.handleEndpoint(session, message.endpoint, message.candidates ?? []);
        return;
      case 'PUNCH_OK':
        this.handlePunchResult(session, message, true);
        return;
      case 'PUNCH_FAIL':
        this.handlePunchResult(session, message, false);
        return;
      case 'ADV':
        this.handleAdv(session, message);
        return;
      default:
        this.fail(session, 'bad_message', 'unsupported message', 'JOIN');
    }
  }

  private handleCreate(session: RelaySession, message: { username: string; passwordHash: string; challenge: string; roomName?: string; lcVersion?: number; randomHex?: string; sessionHex?: string }): void {
    if (session.roomCode) {
      this.fail(session, 'already_in_room', 'this connection already owns a seat', 'CREATE');
      return;
    }
    if (this.rooms.size >= this.maxRooms) {
      this.fail(session, 'server_busy', 'relay is at capacity, try again in a minute', 'CREATE');
      return;
    }
    if (!this.challengeIsFresh(session)) {
      this.issueChallenge(session);
      this.fail(session, 'challenge_expired', 'challenge expired, a new one was issued', 'CREATE');
      return;
    }
    if (message.challenge !== session.challenge) {
      this.fail(session, 'auth_failed', 'challenge mismatch', 'CREATE');
      return;
    }

    const code = this.allocateRoomCode();
    if (!code) {
      this.fail(session, 'server_busy', 'could not allocate a room code', 'CREATE');
      return;
    }

    const now = this.now();
    const room: Room = {
      code,
      name: message.roomName && message.roomName.length > 0 ? message.roomName : `EXE-${code}`,
      passwordHash: message.passwordHash,
      createdAt: now,
      hostUsername: message.username,
      members: new Map(),
      lcVersion: message.lcVersion ?? 0,
      randomHex: message.randomHex ?? '',
      sessionHex: message.sessionHex ?? '',
    };
    const host: Member = {
      key: memberKey(message.username),
      username: message.username,
      virtualIp: HOST_VIRTUAL_IP,
      isHost: true,
      online: true,
      session,
      joinedAt: now,
      lastSeenAt: now,
      reservedUntil: 0,
      endpoint: null,
      observedHost: session.remoteAddress,
      candidates: [],
      advHex: '',
      lcVersion: message.lcVersion ?? 0,
    };
    room.members.set(host.key, host);
    this.rooms.set(room.code, room);
    session.roomCode = room.code;
    session.username = host.username;
    this.counters.joins += 1;

    this.log('info', `nx2a-lan: room ${room.code} created by ${host.username} (${host.virtualIp})`);
    this.send(session, {
      type: 'CREATE_OK',
      roomCode: room.code,
      roomName: room.name,
      username: host.username,
      virtualIp: host.virtualIp,
      broadcastIp: BROADCAST_VIRTUAL_IP,
      heartbeatIntervalMs: this.heartbeatIntervalMs,
      reservationMs: this.reservationMs,
      members: roomMembers(room),
    });
  }

  private handleJoin(session: RelaySession, message: { roomCode: string; username: string; proof: string; lcVersion?: number }): void {
    if (session.roomCode) {
      this.fail(session, 'already_in_room', 'leave the current room first', 'JOIN');
      return;
    }
    const room = this.rooms.get(message.roomCode);
    if (!room) {
      this.fail(session, 'room_not_found', `no room with code ${message.roomCode}`, 'JOIN');
      return;
    }
    if (!this.challengeIsFresh(session)) {
      this.issueChallenge(session);
      this.fail(session, 'challenge_expired', 'challenge expired, need a new one', 'JOIN');
      return;
    }
    if (!verifyProof(message.proof, room.passwordHash, session.challenge)) {
      this.counters.rejections += 1;
      this.fail(session, 'auth_failed', 'password proof rejected', 'JOIN');
      return;
    }

    const key = memberKey(message.username);
    const existing = room.members.get(key);
    const now = this.now();

    if (existing && existing.online) {
      this.fail(session, 'name_taken', `"${message.username}" is already in this room`, 'JOIN');
      return;
    }
    if (!existing && room.members.size >= MAX_ROOM_MEMBERS) {
      this.fail(session, 'room_full', `room already has ${MAX_ROOM_MEMBERS} players`, 'JOIN');
      return;
    }

    if (existing) {
      // Rejoin inside the grace window: same seat, same virtual IP.
      existing.online = true;
      existing.session = session;
      existing.lastSeenAt = now;
      existing.reservedUntil = 0;
      existing.lcVersion = message.lcVersion ?? existing.lcVersion ?? 0;
      existing.observedHost = session.remoteAddress ?? existing.observedHost;
      session.roomCode = room.code;
      session.username = existing.username;
      this.counters.joins += 1;
      this.send(session, {
        type: 'JOIN_OK',
        roomCode: room.code,
        roomName: room.name,
        username: existing.username,
        virtualIp: existing.virtualIp,
        broadcastIp: BROADCAST_VIRTUAL_IP,
        heartbeatIntervalMs: this.heartbeatIntervalMs,
        reservationMs: this.reservationMs,
        members: roomMembers(room),
        randomHex: room.randomHex ?? '',
        sessionHex: room.sessionHex ?? '',
      });
      this.broadcast(room, { type: 'MEMBER_JOINED', member: memberView(existing), resumed: true }, existing.key);
      this.log('info', `nx2a-lan: ${existing.username} resumed seat ${existing.virtualIp} in ${room.code}`);
      return;
    }

    const virtualIp = this.allocateVirtualIp(room);
    if (!virtualIp) {
      this.fail(session, 'room_full', 'no virtual IP left in 10.114.0.1-8', 'JOIN');
      return;
    }

    const member: Member = {
      key,
      username: message.username,
      virtualIp,
      isHost: false,
      online: true,
      session,
      joinedAt: now,
      lastSeenAt: now,
      reservedUntil: 0,
      endpoint: null,
      observedHost: session.remoteAddress,
      candidates: [],
      advHex: '',
      lcVersion: message.lcVersion ?? 0,
    };
    room.members.set(member.key, member);
    session.roomCode = room.code;
    session.username = member.username;
    this.counters.joins += 1;

    this.send(session, {
      type: 'JOIN_OK',
      roomCode: room.code,
      roomName: room.name,
      username: member.username,
      virtualIp: member.virtualIp,
      broadcastIp: BROADCAST_VIRTUAL_IP,
      heartbeatIntervalMs: this.heartbeatIntervalMs,
      reservationMs: this.reservationMs,
      members: roomMembers(room),
      randomHex: room.randomHex ?? '',
      sessionHex: room.sessionHex ?? '',
    });
    this.broadcast(room, { type: 'MEMBER_JOINED', member: memberView(member) }, member.key);
    this.log('info', `nx2a-lan: ${member.username} joined ${room.code} as ${member.virtualIp}`);
  }

  private handleLeave(session: RelaySession): void {
    const room = this.roomOf(session);
    if (!room) {
      session.roomCode = null;
      return;
    }
    const member = this.memberOf(room, session);
    session.roomCode = null;
    session.username = null;
    if (!member) return;
    if (member.isHost) {
      this.closeRoom(room, 'left', member.username);
      return;
    }
    room.members.delete(member.key);
    this.broadcast(room, {
      type: 'MEMBER_LEFT',
      username: member.username,
      virtualIp: member.virtualIp,
      reason: 'left',
    });
    this.log('info', `nx2a-lan: ${member.username} left ${room.code}`);
  }

  private handleHeartbeat(session: RelaySession, seq: number): void {
    session.lastSeenAt = this.now();
    const room = this.roomOf(session);
    if (room) {
      const member = this.memberOf(room, session);
      if (member && member.online) member.lastSeenAt = session.lastSeenAt;
    }
    this.send(session, { type: 'HEARTBEAT', seq, serverTime: this.now() });
  }

  private handleScan(session: RelaySession): void {
    const rooms: RoomSummary[] = [];
    for (const room of this.rooms.values()) {
      const online = [...room.members.values()].filter(m => m.online).length;
      if (online === 0) continue;
      const host = [...room.members.values()].find(m => m.isHost);
      rooms.push({
        roomCode: room.code,
        roomName: room.name,
        host: room.hostUsername,
        memberCount: online,
        maxMembers: MAX_ROOM_MEMBERS,
        hasPassword: true,
        createdAt: room.createdAt,
        hostAdvHex: host?.advHex ?? '',
        lcVersion: room.lcVersion ?? 0,
        randomHex: room.randomHex ?? '',
        sessionHex: room.sessionHex ?? '',
      });
    }
    rooms.sort((a, b) => b.createdAt - a.createdAt);
    this.send(session, { type: 'SCAN_RESP', rooms: rooms.slice(0, 16) });
  }

  private handleConnect(session: RelaySession, message: { targetIp?: string; targetUsername?: string }): void {
    const room = this.roomOf(session);
    const member = room ? this.memberOf(room, session) : undefined;
    if (!room || !member || !member.online) {
      this.fail(session, 'not_in_room', 'join a room before CONNECT', 'CONNECT');
      return;
    }
    const target = message.targetIp
      ? this.memberByIp(room, message.targetIp)
      : message.targetUsername
        ? room.members.get(memberKey(message.targetUsername))
        : undefined;
    if (!target || !target.online) {
      this.fail(session, 'peer_not_found', 'target player is not online in this room', 'CONNECT');
      return;
    }
    this.send(session, {
      type: 'CONNECT_OK',
      virtualIp: member.virtualIp,
      targetUsername: target.username,
      targetIp: target.virtualIp,
      targetEndpoint: target.endpoint,
      mode: this.pairMode(member, target),
    });
    // Nudge the peer with our endpoint so both sides can start punching.
    this.send(target.session, {
      type: 'PEER_ENDPOINT',
      username: member.username,
      virtualIp: member.virtualIp,
      endpoint: member.endpoint,
      observedHost: member.observedHost ?? session.remoteAddress,
      candidates: member.candidates,
    });
  }

  private handleSync(session: RelaySession): void {
    const room = this.roomOf(session);
    const member = room ? this.memberOf(room, session) : undefined;
    if (!room || !member) {
      this.fail(session, 'not_in_room', 'no room state to sync', 'JOIN');
      return;
    }
    this.send(session, this.syncPayload(room, member));
  }

  /** Build the SYNC payload for a room (same shape handleSync sends). */
  private syncPayload(room: Room, member: Member): SyncStateMessage {
    return {
      type: 'SYNC',
      roomCode: room.code,
      roomName: room.name,
      virtualIp: member.virtualIp,
      heartbeatIntervalMs: this.heartbeatIntervalMs,
      reservationMs: this.reservationMs,
      members: roomMembers(room),
      serverTime: this.now(),
      randomHex: room.randomHex ?? '',
      sessionHex: room.sessionHex ?? '',
    };
  }

  /**
   * Push the room's current member list to every online member except the
   * sender. The client applies the members list (and room random/session)
   * from any SYNC it receives, requested or pushed, so a pushed SYNC
   * refreshes every peer's member table immediately. (The virtualIp in the
   * payload is the sender's; no client code reads it from a SYNC.)
   */
  private pushSync(room: Room, sender: Member): void {
    this.broadcast(room, this.syncPayload(room, sender), sender.key);
  }

  private handleEndpoint(session: RelaySession, endpoint: PeerEndpoint, candidates: PeerEndpoint[]): void {
    const room = this.roomOf(session);
    const member = room ? this.memberOf(room, session) : undefined;
    if (!room || !member) {
      this.fail(session, 'not_in_room', 'join a room before reporting an endpoint', 'JOIN');
      return;
    }
    member.endpoint = endpoint;
    member.candidates = candidates;
    member.observedHost = member.observedHost ?? session.remoteAddress;
    const payload: PeerEndpointMessage = {
      type: 'PEER_ENDPOINT',
      username: member.username,
      virtualIp: member.virtualIp,
      endpoint,
      observedHost: member.observedHost,
      candidates,
    };
    this.broadcast(room, payload, member.key);
  }

  /**
   * Record the sender's latest advertise payload on its member record and
   * push the updated member list to the other room members, so their view
   * of this member (and the guest's g_info.adv) tracks every re-advertise
   * instead of freezing at join time. Silently ignored when the session is
   * not in a room or the payload is not valid advertise hex (wrong chars,
   * odd length, too long): no reply, no failure, and the previous value
   * (if any) is kept.
   */
  private handleAdv(session: RelaySession, message: { dataHex?: string }): void {
    const room = this.roomOf(session);
    const member = room ? this.memberOf(room, session) : undefined;
    if (!room || !member) return;
    if (typeof message.dataHex !== 'string') return;
    const normalized = normalizeAdvHex(message.dataHex);
    if (normalized === null) return;
    member.advHex = normalized;
    this.pushSync(room, member);
  }

  private handlePunchResult(
    session: RelaySession,
    message: { peerIp?: string; peerUsername?: string; rttMs?: number; reason?: string },
    ok: boolean,
  ): void {
    const room = this.roomOf(session);
    const member = room ? this.memberOf(room, session) : undefined;
    if (!room || !member) return;
    const target = message.peerIp
      ? this.memberByIp(room, message.peerIp)
      : message.peerUsername
        ? room.members.get(memberKey(message.peerUsername))
        : undefined;
    if (!target) return;

    this.pairs.set(pairKey(member.virtualIp, target.virtualIp), {
      mode: ok ? 'p2p' : 'relay',
      updatedAt: this.now(),
      rttMs: ok && typeof message.rttMs === 'number' ? message.rttMs : null,
    });

    // Both directions hear about it. A PUNCH_FAIL marks the pair "relay" so
    // CONNECT_OK stops advertising p2p; frames keep flowing through the relay
    // either way, which is what makes the fallback automatic.
    const forward: ServerMessage = ok
      ? {
          type: 'PUNCH_OK',
          peerUsername: member.username,
          peerIp: member.virtualIp,
          rttMs: message.rttMs,
          mode: 'p2p',
        }
      : {
          type: 'PUNCH_FAIL',
          peerUsername: member.username,
          peerIp: member.virtualIp,
          reason: message.reason ?? 'punch_failed',
        };
    this.send(target.session, forward);
  }

  // -- game data frames -----------------------------------------------------

  private handleFrame(session: RelaySession, frame: GameFrame): void {
    const room = this.roomOf(session);
    const member = room ? this.memberOf(room, session) : undefined;
    if (!room || !member || !member.online) {
      this.counters.framesDropped += 1;
      return;
    }
    if (frame.type !== FRAME_TYPE_DATA || frame.payload.length > MAX_UDP_PAYLOAD_BYTES) {
      this.counters.framesDropped += 1;
      return;
    }

    let outbound: Buffer;
    try {
      outbound = encodeFrame(
        {
          type: frame.type,
          protocol: frame.protocol,
          // Rewrite the source so nobody can impersonate another player's IP.
          sourceIp: member.virtualIp,
          destinationIp: frame.destinationIp,
          sourcePort: frame.sourcePort,
          destinationPort: frame.destinationPort,
        },
        frame.payload,
      );
    } catch {
      this.counters.framesDropped += 1;
      return;
    }

    if (isBroadcastIp(frame.destinationIp)) {
      this.counters.broadcasts += 1;
      for (const peer of room.members.values()) {
        if (peer.online && peer.key !== member.key) {
          this.sendBinary(peer, outbound);
          this.counters.framesRelayed += 1;
        }
      }
      return;
    }

    const target = this.memberByIp(room, frame.destinationIp);
    if (!target || !target.online || target.key === member.key) {
      this.counters.framesDropped += 1;
      return;
    }
    this.sendBinary(target, outbound);
    this.counters.framesRelayed += 1;
  }

  // -- seats, rooms, helpers ------------------------------------------------

  private allocateVirtualIp(room: Room): string | null {
    const used = new Set([...room.members.values()].map(m => m.virtualIp));
    for (let index = 2; index <= VIRTUAL_IP_MAX_INDEX; index += 1) {
      const candidate = virtualIpAt(index);
      if (!used.has(candidate)) return candidate;
    }
    return null;
  }

  private allocateRoomCode(): string | null {
    for (let attempt = 0; attempt < 32; attempt += 1) {
      const code = generateRoomCode(this.randomBytes);
      if (!this.rooms.has(code)) return code;
    }
    return null;
  }

  /** Hold the seat open for reservationMs after a disconnect or heartbeat loss. */
  private holdSeat(room: Room, member: Member, reason: MemberLeftReason): void {
    if (!member.online) return;
    member.online = false;
    member.reservedUntil = this.now() + this.reservationMs;
    const session = member.session;
    member.session = null;
    if (session) {
      session.roomCode = null;
      session.username = null;
      this.send(session, {
        type: 'MEMBER_LEFT',
        username: member.username,
        virtualIp: member.virtualIp,
        reason,
        reserved: true,
      });
      this.closeTransport(session, CLOSE_HEARTBEAT_TIMEOUT, 'seat_held');
    }
    this.broadcast(
      room,
      {
        type: 'MEMBER_LEFT',
        username: member.username,
        virtualIp: member.virtualIp,
        reason,
        reserved: true,
      },
      member.key,
    );
  }

  /** Grace window over: the seat and its virtual IP go back to the pool. */
  private expireSeat(room: Room, member: Member): void {
    if (member.isHost) {
      this.closeRoom(room, 'expired', member.username);
      return;
    }
    room.members.delete(member.key);
    this.broadcast(room, {
      type: 'MEMBER_LEFT',
      username: member.username,
      virtualIp: member.virtualIp,
      reason: 'expired',
      reserved: false,
    });
    this.log('info', `nx2a-lan: ${member.username} seat ${member.virtualIp} expired in ${room.code}`);
  }

  private closeRoom(room: Room, reason: MemberLeftReason, hostUsername: string): void {
    const members = [...room.members.values()];
    for (const member of members) {
      member.online = false;
      if (member.session) {
        member.session.roomCode = null;
        member.session.username = null;
      }
    }
    const notice: MemberLeftMessage = {
      type: 'MEMBER_LEFT',
      username: hostUsername,
      virtualIp: HOST_VIRTUAL_IP,
      reason,
      roomClosed: true,
    };
    for (const member of members) {
      if (!member.session) continue;
      this.send(member.session, notice);
      this.closeTransport(member.session, CLOSE_ROOM_CLOSED, 'room_closed');
    }
    room.members.clear();
    this.rooms.delete(room.code);
    this.log('info', `nx2a-lan: room ${room.code} closed (${reason})`);
  }

  private challengeIsFresh(session: RelaySession): boolean {
    return this.now() - session.challengeIssuedAt <= this.challengeTtlMs;
  }

  private issueChallenge(session: RelaySession): string {
    session.challenge = encodeChallenge(this.randomBytes(CHALLENGE_BYTES));
    session.challengeIssuedAt = this.now();
    this.send(session, {
      type: 'CHALLENGE',
      challenge: session.challenge,
      bytes: CHALLENGE_BYTES,
      ttlMs: this.challengeTtlMs,
    });
    return session.challenge;
  }

  private roomOf(session: RelaySession): Room | undefined {
    return session.roomCode ? this.rooms.get(session.roomCode) : undefined;
  }

  private memberOf(room: Room, session: RelaySession): Member | undefined {
    if (!session.username) return undefined;
    const member = room.members.get(memberKey(session.username));
    return member && member.session === session ? member : undefined;
  }

  private memberByIp(room: Room, ip: string): Member | undefined {
    for (const member of room.members.values()) {
      if (member.virtualIp === ip) return member;
    }
    return undefined;
  }

  private pairMode(a: Member, b: Member): PairMode {
    const state = this.pairs.get(pairKey(a.virtualIp, b.virtualIp));
    return state ? state.mode : 'p2p';
  }

  private fail(session: RelaySession, code: JoinFailCode, message: string, phase: JoinFailPhase): void {
    this.send(session, { type: 'JOIN_FAIL', code, message, phase });
  }

  private send(session: RelaySession | null, message: ServerMessage): void {
    if (!session || !session.transport) return;
    try {
      session.transport.sendText(JSON.stringify(message));
    } catch {
      this.counters.framesDropped += 1;
    }
  }

  private sendBinary(member: Member, frame: Buffer): void {
    const transport = member.session?.transport;
    if (!transport) return;
    try {
      transport.sendBinary(frame);
    } catch {
      this.counters.framesDropped += 1;
    }
  }

  private broadcast(room: Room, message: ServerMessage, exceptKey?: string): void {
    for (const member of room.members.values()) {
      if (!member.online) continue;
      if (exceptKey && member.key === exceptKey) continue;
      this.send(member.session, message);
    }
  }

  private closeTransport(session: RelaySession, code: number, reason: string): void {
    const transport = session.transport;
    if (!transport) return;
    session.transport = null;
    try {
      transport.close(code, reason);
    } catch {
      /* socket already gone */
    }
  }
}

// ---------------------------------------------------------------------------
// Local helpers
// ---------------------------------------------------------------------------

function memberKey(username: string): string {
  return username.trim().toLowerCase();
}

function vIpOrder(ip: string): number {
  const tail = Number(ip.slice(ip.lastIndexOf('.') + 1));
  return Number.isFinite(tail) ? tail : 0;
}

function pairKey(a: string, b: string): string {
  return a < b ? `${a}>${b}` : `${b}>${a}`;
}

function memberView(member: Member): RoomMemberView {
  return {
    username: member.username,
    virtualIp: member.virtualIp,
    isHost: member.isHost,
    online: member.online,
    endpoint: member.endpoint,
    advHex: member.advHex ?? '',
    lcVersion: member.lcVersion ?? 0,
  };
}

function roomMembers(room: Room): RoomMemberView[] {
  return [...room.members.values()]
    .sort((a, b) => vIpOrder(a.virtualIp) - vIpOrder(b.virtualIp))
    .map(memberView);
}

function normalizeObservedHost(value: string | null): string | null {
  if (!value) return null;
  return value.startsWith('::ffff:') ? value.slice(7) : value;
}
