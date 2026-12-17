"use strict";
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
Object.defineProperty(exports, "__esModule", { value: true });
exports.RelayServer = void 0;
const node_crypto_1 = require("node:crypto");
const relay_protocol_1 = require("./relay-protocol");
const CLOSE_HEARTBEAT_TIMEOUT = 4000;
const CLOSE_ROOM_CLOSED = 4001;
// ---------------------------------------------------------------------------
// RelayServer
// ---------------------------------------------------------------------------
class RelayServer {
    heartbeatIntervalMs;
    heartbeatTimeoutMs;
    reservationMs;
    challengeTtlMs;
    now;
    randomBytes;
    maxRooms;
    log;
    rooms = new Map();
    sessions = new Map();
    /** "ipA>ipB" (sorted) -> last punch result, used to pick p2p vs relay. */
    pairs = new Map();
    counters = { framesRelayed: 0, framesDropped: 0, broadcasts: 0, joins: 0, rejections: 0 };
    timer = null;
    sessionSeq = 0;
    constructor(options = {}) {
        this.now = options.now ?? Date.now;
        this.randomBytes = options.randomBytes ?? node_crypto_1.randomBytes;
        this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? relay_protocol_1.HEARTBEAT_INTERVAL_MS;
        this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? relay_protocol_1.HEARTBEAT_TIMEOUT_MS;
        this.reservationMs = options.reservationMs ?? relay_protocol_1.RESERVATION_MS;
        this.challengeTtlMs = options.challengeTtlMs ?? relay_protocol_1.CHALLENGE_TTL_MS;
        this.maxRooms = options.maxRooms ?? relay_protocol_1.MAX_ROOMS;
        this.log = options.log ?? (() => { });
    }
    // -- connection lifecycle -------------------------------------------------
    /** Register a freshly upgraded socket and hand it its 64-byte challenge. */
    connect(transport, info = {}) {
        this.sessionSeq += 1;
        const now = this.now();
        const session = {
            id: `s${this.sessionSeq}`,
            connectedAt: now,
            remoteAddress: normalizeObservedHost(info.remoteAddress ?? null),
            transport,
            challenge: (0, relay_protocol_1.encodeChallenge)(this.randomBytes(relay_protocol_1.CHALLENGE_BYTES)),
            challengeIssuedAt: now,
            lastSeenAt: now,
            roomCode: null,
            username: null,
        };
        this.sessions.set(session.id, session);
        this.send(session, {
            type: 'CHALLENGE',
            challenge: session.challenge,
            bytes: relay_protocol_1.CHALLENGE_BYTES,
            ttlMs: this.challengeTtlMs,
        });
        return session;
    }
    /** Socket went away. The seat survives for reservationMs so a rejoin keeps its IP. */
    disconnect(session, reason = 'socket_closed') {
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
    receive(session, data) {
        session.lastSeenAt = this.now();
        const room = this.roomOf(session);
        const member = room ? this.memberOf(room, session) : undefined;
        if (member)
            member.lastSeenAt = session.lastSeenAt;
        let incoming;
        try {
            incoming = (0, relay_protocol_1.decodeIncoming)(data);
        }
        catch (err) {
            this.counters.framesDropped += 1;
            this.fail(session, 'bad_message', err instanceof Error ? err.message : 'unreadable frame', 'JOIN');
            return;
        }
        if (incoming.kind === 'control') {
            let message;
            try {
                message = (0, relay_protocol_1.parseClientMessage)(incoming.text);
            }
            catch (err) {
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
    tick(now = this.now()) {
        for (const room of [...this.rooms.values()]) {
            for (const member of [...room.members.values()]) {
                if (member.online) {
                    if (now - member.lastSeenAt > this.heartbeatTimeoutMs) {
                        this.log('warn', `nx2a-lan: ${member.username} missed heartbeats in ${room.code}`);
                        this.holdSeat(room, member, 'timeout');
                        continue;
                    }
                }
                else if (member.reservedUntil > 0 && now >= member.reservedUntil) {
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
    start() {
        if (this.timer)
            return;
        const period = Math.max(500, Math.floor(this.heartbeatIntervalMs / 2));
        this.timer = setInterval(() => {
            try {
                this.tick();
            }
            catch (err) {
                this.log('warn', `nx2a-lan: tick failed: ${err instanceof Error ? err.message : String(err)}`);
            }
        }, period);
        if (typeof this.timer === 'object' && this.timer && 'unref' in this.timer)
            this.timer.unref();
    }
    stop() {
        if (!this.timer)
            return;
        clearInterval(this.timer);
        this.timer = null;
    }
    // -- introspection (tests + health checks) --------------------------------
    describeRoom(code) {
        const room = this.rooms.get(code.toUpperCase());
        if (!room)
            return null;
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
    roomCodes() {
        return [...this.rooms.keys()];
    }
    sessionCount() {
        return this.sessions.size;
    }
    stats() {
        let members = 0;
        let onlineMembers = 0;
        for (const room of this.rooms.values()) {
            for (const member of room.members.values()) {
                members += 1;
                if (member.online)
                    onlineMembers += 1;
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
    handleControl(session, message) {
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
    handleCreate(session, message) {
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
        const room = {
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
        const host = {
            key: memberKey(message.username),
            username: message.username,
            virtualIp: relay_protocol_1.HOST_VIRTUAL_IP,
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
            broadcastIp: relay_protocol_1.BROADCAST_VIRTUAL_IP,
            heartbeatIntervalMs: this.heartbeatIntervalMs,
            reservationMs: this.reservationMs,
            members: roomMembers(room),
        });
    }
    handleJoin(session, message) {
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
        if (!(0, relay_protocol_1.verifyProof)(message.proof, room.passwordHash, session.challenge)) {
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
        if (!existing && room.members.size >= relay_protocol_1.MAX_ROOM_MEMBERS) {
            this.fail(session, 'room_full', `room already has ${relay_protocol_1.MAX_ROOM_MEMBERS} players`, 'JOIN');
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
                broadcastIp: relay_protocol_1.BROADCAST_VIRTUAL_IP,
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
        const member = {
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
            broadcastIp: relay_protocol_1.BROADCAST_VIRTUAL_IP,
            heartbeatIntervalMs: this.heartbeatIntervalMs,
            reservationMs: this.reservationMs,
            members: roomMembers(room),
            randomHex: room.randomHex ?? '',
            sessionHex: room.sessionHex ?? '',
        });
        this.broadcast(room, { type: 'MEMBER_JOINED', member: memberView(member) }, member.key);
        this.log('info', `nx2a-lan: ${member.username} joined ${room.code} as ${member.virtualIp}`);
    }
    handleLeave(session) {
        const room = this.roomOf(session);
        if (!room) {
            session.roomCode = null;
            return;
        }
        const member = this.memberOf(room, session);
        session.roomCode = null;
        session.username = null;
        if (!member)
            return;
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
    handleHeartbeat(session, seq) {
        session.lastSeenAt = this.now();
        const room = this.roomOf(session);
        if (room) {
            const member = this.memberOf(room, session);
            if (member && member.online)
                member.lastSeenAt = session.lastSeenAt;
        }
        this.send(session, { type: 'HEARTBEAT', seq, serverTime: this.now() });
    }
    handleScan(session) {
        const rooms = [];
        for (const room of this.rooms.values()) {
            const online = [...room.members.values()].filter(m => m.online).length;
            if (online === 0)
                continue;
            const host = [...room.members.values()].find(m => m.isHost);
            rooms.push({
                roomCode: room.code,
                roomName: room.name,
                host: room.hostUsername,
                memberCount: online,
                maxMembers: relay_protocol_1.MAX_ROOM_MEMBERS,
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
    handleConnect(session, message) {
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
    handleSync(session) {
        const room = this.roomOf(session);
        const member = room ? this.memberOf(room, session) : undefined;
        if (!room || !member) {
            this.fail(session, 'not_in_room', 'no room state to sync', 'JOIN');
            return;
        }
        this.send(session, this.syncPayload(room, member));
    }
    /** Build the SYNC payload for a room (same shape handleSync sends). */
    syncPayload(room, member) {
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
    pushSync(room, sender) {
        this.broadcast(room, this.syncPayload(room, sender), sender.key);
    }
    handleEndpoint(session, endpoint, candidates) {
        const room = this.roomOf(session);
        const member = room ? this.memberOf(room, session) : undefined;
        if (!room || !member) {
            this.fail(session, 'not_in_room', 'join a room before reporting an endpoint', 'JOIN');
            return;
        }
        member.endpoint = endpoint;
        member.candidates = candidates;
        member.observedHost = member.observedHost ?? session.remoteAddress;
        const payload = {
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
    handleAdv(session, message) {
        const room = this.roomOf(session);
        const member = room ? this.memberOf(room, session) : undefined;
        if (!room || !member)
            return;
        if (typeof message.dataHex !== 'string')
            return;
        const normalized = (0, relay_protocol_1.normalizeAdvHex)(message.dataHex);
        if (normalized === null)
            return;
        member.advHex = normalized;
        this.pushSync(room, member);
    }
    handlePunchResult(session, message, ok) {
        const room = this.roomOf(session);
        const member = room ? this.memberOf(room, session) : undefined;
        if (!room || !member)
            return;
        const target = message.peerIp
            ? this.memberByIp(room, message.peerIp)
            : message.peerUsername
                ? room.members.get(memberKey(message.peerUsername))
                : undefined;
        if (!target)
            return;
        this.pairs.set(pairKey(member.virtualIp, target.virtualIp), {
            mode: ok ? 'p2p' : 'relay',
            updatedAt: this.now(),
            rttMs: ok && typeof message.rttMs === 'number' ? message.rttMs : null,
        });
        // Both directions hear about it. A PUNCH_FAIL marks the pair "relay" so
        // CONNECT_OK stops advertising p2p; frames keep flowing through the relay
        // either way, which is what makes the fallback automatic.
        const forward = ok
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
    handleFrame(session, frame) {
        const room = this.roomOf(session);
        const member = room ? this.memberOf(room, session) : undefined;
        if (!room || !member || !member.online) {
            this.counters.framesDropped += 1;
            return;
        }
        if (frame.type !== relay_protocol_1.FRAME_TYPE_DATA || frame.payload.length > relay_protocol_1.MAX_UDP_PAYLOAD_BYTES) {
            this.counters.framesDropped += 1;
            return;
        }
        let outbound;
        try {
            outbound = (0, relay_protocol_1.encodeFrame)({
                type: frame.type,
                protocol: frame.protocol,
                // Rewrite the source so nobody can impersonate another player's IP.
                sourceIp: member.virtualIp,
                destinationIp: frame.destinationIp,
                sourcePort: frame.sourcePort,
                destinationPort: frame.destinationPort,
            }, frame.payload);
        }
        catch {
            this.counters.framesDropped += 1;
            return;
        }
        if ((0, relay_protocol_1.isBroadcastIp)(frame.destinationIp)) {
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
    allocateVirtualIp(room) {
        const used = new Set([...room.members.values()].map(m => m.virtualIp));
        for (let index = 2; index <= relay_protocol_1.VIRTUAL_IP_MAX_INDEX; index += 1) {
            const candidate = (0, relay_protocol_1.virtualIpAt)(index);
            if (!used.has(candidate))
                return candidate;
        }
        return null;
    }
    allocateRoomCode() {
        for (let attempt = 0; attempt < 32; attempt += 1) {
            const code = (0, relay_protocol_1.generateRoomCode)(this.randomBytes);
            if (!this.rooms.has(code))
                return code;
        }
        return null;
    }
    /** Hold the seat open for reservationMs after a disconnect or heartbeat loss. */
    holdSeat(room, member, reason) {
        if (!member.online)
            return;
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
        this.broadcast(room, {
            type: 'MEMBER_LEFT',
            username: member.username,
            virtualIp: member.virtualIp,
            reason,
            reserved: true,
        }, member.key);
    }
    /** Grace window over: the seat and its virtual IP go back to the pool. */
    expireSeat(room, member) {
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
    closeRoom(room, reason, hostUsername) {
        const members = [...room.members.values()];
        for (const member of members) {
            member.online = false;
            if (member.session) {
                member.session.roomCode = null;
                member.session.username = null;
            }
        }
        const notice = {
            type: 'MEMBER_LEFT',
            username: hostUsername,
            virtualIp: relay_protocol_1.HOST_VIRTUAL_IP,
            reason,
            roomClosed: true,
        };
        for (const member of members) {
            if (!member.session)
                continue;
            this.send(member.session, notice);
            this.closeTransport(member.session, CLOSE_ROOM_CLOSED, 'room_closed');
        }
        room.members.clear();
        this.rooms.delete(room.code);
        this.log('info', `nx2a-lan: room ${room.code} closed (${reason})`);
    }
    challengeIsFresh(session) {
        return this.now() - session.challengeIssuedAt <= this.challengeTtlMs;
    }
    issueChallenge(session) {
        session.challenge = (0, relay_protocol_1.encodeChallenge)(this.randomBytes(relay_protocol_1.CHALLENGE_BYTES));
        session.challengeIssuedAt = this.now();
        this.send(session, {
            type: 'CHALLENGE',
            challenge: session.challenge,
            bytes: relay_protocol_1.CHALLENGE_BYTES,
            ttlMs: this.challengeTtlMs,
        });
        return session.challenge;
    }
    roomOf(session) {
        return session.roomCode ? this.rooms.get(session.roomCode) : undefined;
    }
    memberOf(room, session) {
        if (!session.username)
            return undefined;
        const member = room.members.get(memberKey(session.username));
        return member && member.session === session ? member : undefined;
    }
    memberByIp(room, ip) {
        for (const member of room.members.values()) {
            if (member.virtualIp === ip)
                return member;
        }
        return undefined;
    }
    pairMode(a, b) {
        const state = this.pairs.get(pairKey(a.virtualIp, b.virtualIp));
        return state ? state.mode : 'p2p';
    }
    fail(session, code, message, phase) {
        this.send(session, { type: 'JOIN_FAIL', code, message, phase });
    }
    send(session, message) {
        if (!session || !session.transport)
            return;
        try {
            session.transport.sendText(JSON.stringify(message));
        }
        catch {
            this.counters.framesDropped += 1;
        }
    }
    sendBinary(member, frame) {
        const transport = member.session?.transport;
        if (!transport)
            return;
        try {
            transport.sendBinary(frame);
        }
        catch {
            this.counters.framesDropped += 1;
        }
    }
    broadcast(room, message, exceptKey) {
        for (const member of room.members.values()) {
            if (!member.online)
                continue;
            if (exceptKey && member.key === exceptKey)
                continue;
            this.send(member.session, message);
        }
    }
    closeTransport(session, code, reason) {
        const transport = session.transport;
        if (!transport)
            return;
        session.transport = null;
        try {
            transport.close(code, reason);
        }
        catch {
            /* socket already gone */
        }
    }
}
exports.RelayServer = RelayServer;
// ---------------------------------------------------------------------------
// Local helpers
// ---------------------------------------------------------------------------
function memberKey(username) {
    return username.trim().toLowerCase();
}
function vIpOrder(ip) {
    const tail = Number(ip.slice(ip.lastIndexOf('.') + 1));
    return Number.isFinite(tail) ? tail : 0;
}
function pairKey(a, b) {
    return a < b ? `${a}>${b}` : `${b}>${a}`;
}
function memberView(member) {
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
function roomMembers(room) {
    return [...room.members.values()]
        .sort((a, b) => vIpOrder(a.virtualIp) - vIpOrder(b.virtualIp))
        .map(memberView);
}
function normalizeObservedHost(value) {
    if (!value)
        return null;
    return value.startsWith('::ffff:') ? value.slice(7) : value;
}
