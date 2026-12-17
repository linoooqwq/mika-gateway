"use strict";
// Unit tests for the nx2a-lan relay: rooms, virtual IPs, frame forwarding,
// P2P signalling and heartbeat/reservation timing.
//
// No sockets, no real timers: the relay takes an injected clock and random
// source, and a fake transport records what would have gone on the wire.
//
//   npx tsc --outDir dist ...   &&   node --test dist/relay.test.js
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const node_crypto_1 = require("node:crypto");
const node_test_1 = __importDefault(require("node:test"));
const strict_1 = __importDefault(require("node:assert/strict"));
const relay_1 = require("./relay");
const relay_protocol_1 = require("./relay-protocol");
// ---------------------------------------------------------------------------
// Harness: fake transport, injected clock, seeded randomness
// ---------------------------------------------------------------------------
class FakeTransport {
    texts = [];
    binaries = [];
    closed = null;
    sendText(text) {
        this.texts.push(text);
    }
    sendBinary(frame) {
        this.binaries.push(Buffer.from(frame));
    }
    close(code, reason) {
        this.closed = { code, reason };
    }
    messages() {
        return this.texts.map(text => JSON.parse(text));
    }
    frames() {
        return this.binaries.map(frame => (0, relay_protocol_1.decodeFrame)(frame));
    }
}
let clock = 1_000_000;
function makeRelay(options = {}) {
    return new relay_1.RelayServer({
        now: () => clock,
        randomBytes: seeded(7),
        ...options,
    });
}
function advance(ms) {
    clock += ms;
}
function seeded(seed) {
    let state = seed >>> 0;
    return (size) => {
        const out = Buffer.alloc(size);
        for (let i = 0; i < size; i += 1) {
            state = (state * 1664525 + 1013904223) >>> 0;
            out[i] = (state >>> 24) & 0xff;
        }
        return out;
    };
}
function connect(relay, remoteAddress = '203.0.113.10') {
    const transport = new FakeTransport();
    const session = relay.connect(transport, { remoteAddress });
    return { transport, session };
}
function expectMessage(transport, type) {
    const found = transport.messages().filter(message => message.type === type).pop();
    strict_1.default.ok(found, `expected a ${type} message, wire log was: ${transport.texts.join(' | ')}`);
    return found;
}
function createRoom(relay, username = 'host', password = 'pw-host', lcVersion, randomHex, sessionHex) {
    const { transport, session } = connect(relay);
    relay.receive(session, JSON.stringify({
        type: 'CREATE',
        username,
        passwordHash: (0, relay_protocol_1.hashPassword)(password),
        challenge: session.challenge,
        roomName: 'EXE test room',
        ...(lcVersion !== undefined ? { lcVersion } : {}),
        ...(randomHex !== undefined ? { randomHex } : {}),
        ...(sessionHex !== undefined ? { sessionHex } : {}),
    }));
    const ok = expectMessage(transport, 'CREATE_OK');
    return { code: ok.roomCode, password, transport, session };
}
function joinRoom(relay, room, username, password, lcVersion) {
    const { transport, session } = connect(relay);
    relay.receive(session, JSON.stringify({
        type: 'JOIN',
        roomCode: room.code,
        username,
        proof: (0, relay_protocol_1.computeProofForPassword)(password ?? room.password, session.challenge),
        ...(lcVersion !== undefined ? { lcVersion } : {}),
    }));
    return { transport, session };
}
function heartbeat(relay, session, seq = 1) {
    relay.receive(session, JSON.stringify({ type: 'HEARTBEAT', seq }));
}
function gameFrame(sourceIp, destinationIp, payload = Buffer.alloc(relay_protocol_1.MAX_UDP_PAYLOAD_BYTES, 0x5a)) {
    return (0, relay_protocol_1.encodeFrame)({
        type: 0x01,
        protocol: 0x11,
        sourceIp,
        destinationIp,
        sourcePort: relay_protocol_1.GAME_DATA_PORT,
        destinationPort: relay_protocol_1.GAME_DATA_PORT,
    }, payload);
}
// ---------------------------------------------------------------------------
// Protocol
// ---------------------------------------------------------------------------
(0, node_test_1.default)('protocol: 64-byte challenge, proof is sha1(sha1(password) + challenge)', () => {
    const challenge = (0, relay_protocol_1.createChallenge)(seeded(1));
    strict_1.default.equal((0, relay_protocol_1.decodeChallenge)(challenge).length, relay_protocol_1.CHALLENGE_BYTES);
    strict_1.default.equal(relay_protocol_1.CHALLENGE_BYTES, 64);
    const passwordHash = (0, relay_protocol_1.hashPassword)('s3cret-room');
    strict_1.default.equal(passwordHash.length, 40);
    const proof = (0, relay_protocol_1.computeProof)(passwordHash, challenge);
    const expected = (0, node_crypto_1.createHash)('sha1')
        .update(Buffer.from(passwordHash, 'hex'))
        .update((0, relay_protocol_1.decodeChallenge)(challenge))
        .digest('hex');
    strict_1.default.equal(proof, expected);
    strict_1.default.equal((0, relay_protocol_1.verifyProof)(proof, passwordHash, challenge), true);
    strict_1.default.equal((0, relay_protocol_1.verifyProof)(proof, (0, relay_protocol_1.hashPassword)('other-room'), challenge), false);
    strict_1.default.equal((0, relay_protocol_1.verifyProof)(proof, passwordHash, (0, relay_protocol_1.createChallenge)(seeded(2))), false);
    // The plaintext password must not be recoverable from the proof.
    strict_1.default.equal(proof.includes('s3cret-room'), false);
});
(0, node_test_1.default)('protocol: 14-byte header round trip, broadcast address, 76-byte payload limit', () => {
    const payload = Buffer.alloc(relay_protocol_1.MAX_UDP_PAYLOAD_BYTES, 0xab);
    const encoded = gameFrame('10.114.0.2', relay_protocol_1.BROADCAST_VIRTUAL_IP, payload);
    strict_1.default.equal(relay_protocol_1.FRAME_HEADER_BYTES, 14);
    strict_1.default.equal(encoded.length, relay_protocol_1.FRAME_HEADER_BYTES + relay_protocol_1.MAX_UDP_PAYLOAD_BYTES);
    strict_1.default.equal(relay_protocol_1.BROADCAST_VIRTUAL_IP, '10.114.255.255');
    strict_1.default.equal(relay_protocol_1.GAME_DATA_PORT, 12345);
    const decoded = (0, relay_protocol_1.decodeFrame)(encoded);
    strict_1.default.equal(decoded.type, 0x01);
    strict_1.default.equal(decoded.protocol, 0x11);
    strict_1.default.equal(decoded.sourceIp, '10.114.0.2');
    strict_1.default.equal(decoded.destinationIp, relay_protocol_1.BROADCAST_VIRTUAL_IP);
    strict_1.default.equal(decoded.sourcePort, relay_protocol_1.GAME_DATA_PORT);
    strict_1.default.equal(decoded.destinationPort, relay_protocol_1.GAME_DATA_PORT);
    strict_1.default.equal(decoded.payload.length, relay_protocol_1.MAX_UDP_PAYLOAD_BYTES);
    strict_1.default.deepEqual(decoded.payload, payload);
    strict_1.default.throws(() => gameFrame('10.114.0.2', '10.114.0.1', Buffer.alloc(relay_protocol_1.MAX_UDP_PAYLOAD_BYTES + 1)));
    strict_1.default.throws(() => (0, relay_protocol_1.decodeFrame)(Buffer.alloc(13)));
});
(0, node_test_1.default)('protocol: virtual IPs span 10.114.0.1 - 10.114.0.8 and room codes are 6 characters', () => {
    strict_1.default.equal((0, relay_protocol_1.virtualIpAt)(1), '10.114.0.1');
    strict_1.default.equal((0, relay_protocol_1.virtualIpAt)(8), '10.114.0.8');
    strict_1.default.equal((0, relay_protocol_1.virtualIpAt)(1), relay_protocol_1.HOST_VIRTUAL_IP);
    strict_1.default.throws(() => (0, relay_protocol_1.virtualIpAt)(0));
    strict_1.default.throws(() => (0, relay_protocol_1.virtualIpAt)(9));
    strict_1.default.equal((0, relay_protocol_1.virtualIpOctet)('10.114.0.8'), 8);
    strict_1.default.equal((0, relay_protocol_1.virtualIpOctet)('10.114.0.9'), null);
    strict_1.default.equal((0, relay_protocol_1.virtualIpOctet)('10.114.1.1'), null);
    const codes = new Set();
    for (let i = 0; i < 64; i += 1) {
        const code = (0, relay_protocol_1.generateRoomCode)(seeded(i + 1));
        strict_1.default.equal(code.length, 6);
        strict_1.default.equal((0, relay_protocol_1.isRoomCode)(code), true);
        codes.add(code);
    }
    strict_1.default.ok(codes.size > 60, 'room codes should not repeat over and over');
});
// ---------------------------------------------------------------------------
// Rooms and virtual IPs
// ---------------------------------------------------------------------------
(0, node_test_1.default)('create: the room creator always gets 10.114.0.1 and a 6-character code', () => {
    clock = 1_000_000;
    const relay = makeRelay();
    const host = createRoom(relay);
    strict_1.default.match(host.code, /^[A-Z0-9]{6}$/);
    const ok = expectMessage(host.transport, 'CREATE_OK');
    strict_1.default.equal(ok.virtualIp, relay_protocol_1.HOST_VIRTUAL_IP);
    strict_1.default.equal(ok.virtualIp, '10.114.0.1');
    strict_1.default.equal(ok.broadcastIp, relay_protocol_1.BROADCAST_VIRTUAL_IP);
    strict_1.default.equal(ok.members.length, 1);
    strict_1.default.equal(ok.members[0].isHost, true);
    // Timeline the gateway promises the client.
    strict_1.default.equal(ok.heartbeatIntervalMs, relay_protocol_1.HEARTBEAT_INTERVAL_MS);
    strict_1.default.equal(ok.heartbeatIntervalMs, 10_000);
    strict_1.default.equal(ok.reservationMs, relay_protocol_1.RESERVATION_MS);
    strict_1.default.equal(ok.reservationMs, 30_000);
    strict_1.default.equal(relay_protocol_1.HEARTBEAT_TIMEOUT_MS, 30_000);
    // The very first message on the socket is the challenge, not a room state.
    strict_1.default.equal(host.transport.messages()[0].type, 'CHALLENGE');
    strict_1.default.equal((0, relay_protocol_1.decodeChallenge)(expectMessage(host.transport, 'CHALLENGE').challenge).length, 64);
    strict_1.default.equal(relay.roomCodes().length, 1);
    strict_1.default.equal(relay.stats().rooms, 1);
});
(0, node_test_1.default)('join: second player gets 10.114.0.2 and the host is told about it', () => {
    clock = 1_000_000;
    const relay = makeRelay();
    const host = createRoom(relay);
    const guest = joinRoom(relay, host, 'guest');
    const ok = expectMessage(guest.transport, 'JOIN_OK');
    strict_1.default.equal(ok.virtualIp, '10.114.0.2');
    strict_1.default.equal(ok.members.length, 2);
    strict_1.default.deepEqual(ok.members.map(member => member.virtualIp), ['10.114.0.1', '10.114.0.2']);
    const joined = expectMessage(host.transport, 'MEMBER_JOINED');
    strict_1.default.equal(joined.member.username, 'guest');
    strict_1.default.equal(joined.member.virtualIp, '10.114.0.2');
    strict_1.default.equal(joined.member.online, true);
    const snapshot = relay.describeRoom(host.code);
    strict_1.default.ok(snapshot);
    strict_1.default.equal(snapshot.members.length, 2);
    strict_1.default.equal(snapshot.hostUsername, 'host');
});
(0, node_test_1.default)('join: a wrong password is rejected and nothing is allocated', () => {
    clock = 1_000_000;
    const relay = makeRelay();
    const host = createRoom(relay);
    const attacker = joinRoom(relay, host, 'mallory', 'not-the-password');
    const fail = expectMessage(attacker.transport, 'JOIN_FAIL');
    strict_1.default.equal(fail.code, 'auth_failed');
    strict_1.default.equal(fail.phase, 'JOIN');
    const snapshot = relay.describeRoom(host.code);
    strict_1.default.ok(snapshot);
    strict_1.default.equal(snapshot.members.length, 1);
    strict_1.default.equal(relay.stats().rejections, 1);
    strict_1.default.equal(attacker.transport.texts.includes(host.password), false);
});
(0, node_test_1.default)('join: unknown room code reports room_not_found', () => {
    clock = 1_000_000;
    const relay = makeRelay();
    const { transport, session } = connect(relay);
    relay.receive(session, JSON.stringify({
        type: 'JOIN',
        roomCode: 'ZZZZ99',
        username: 'guest',
        proof: (0, relay_protocol_1.computeProofForPassword)('whatever', session.challenge),
    }));
    const fail = expectMessage(transport, 'JOIN_FAIL');
    strict_1.default.equal(fail.code, 'room_not_found');
});
(0, node_test_1.default)('virtual IPs: eight seats, the ninth player is refused, the lowest free seat is reused', () => {
    clock = 1_000_000;
    const relay = makeRelay();
    const host = createRoom(relay);
    const seats = [];
    let second = null;
    for (let index = 2; index <= relay_protocol_1.MAX_ROOM_MEMBERS; index += 1) {
        const player = joinRoom(relay, host, `player${index}`);
        seats.push(expectMessage(player.transport, 'JOIN_OK').virtualIp);
        if (index === 2)
            second = player;
    }
    strict_1.default.deepEqual(seats, ['10.114.0.2', '10.114.0.3', '10.114.0.4', '10.114.0.5', '10.114.0.6', '10.114.0.7', '10.114.0.8']);
    strict_1.default.equal(relay_protocol_1.MAX_ROOM_MEMBERS, 8);
    const overflow = joinRoom(relay, host, 'player9');
    const fail = expectMessage(overflow.transport, 'JOIN_FAIL');
    strict_1.default.equal(fail.code, 'room_full');
    // Free the .2 seat, then a new player should get exactly that address back.
    strict_1.default.ok(second);
    relay.receive(second.session, JSON.stringify({ type: 'LEAVE' }));
    const left = expectMessage(host.transport, 'MEMBER_LEFT');
    strict_1.default.equal(left.username, 'player2');
    const refill = joinRoom(relay, host, 'player10');
    strict_1.default.equal(expectMessage(refill.transport, 'JOIN_OK').virtualIp, '10.114.0.2');
});
(0, node_test_1.default)('leave: the room announces MEMBER_LEFT and a repeated join is refused while seated', () => {
    clock = 1_000_000;
    const relay = makeRelay();
    const host = createRoom(relay);
    const guest = joinRoom(relay, host, 'guest');
    const guestIp = expectMessage(guest.transport, 'JOIN_OK').virtualIp;
    // Same name, second connection: the first seat still owns the name.
    const duplicate = joinRoom(relay, host, 'guest');
    strict_1.default.equal(expectMessage(duplicate.transport, 'JOIN_FAIL').code, 'name_taken');
    relay.receive(guest.session, JSON.stringify({ type: 'LEAVE' }));
    const left = expectMessage(host.transport, 'MEMBER_LEFT');
    strict_1.default.equal(left.username, 'guest');
    strict_1.default.equal(left.virtualIp, guestIp);
    strict_1.default.equal(left.reason, 'left');
    strict_1.default.equal(left.reserved, undefined);
    const snapshot = relay.describeRoom(host.code);
    strict_1.default.ok(snapshot);
    strict_1.default.equal(snapshot.members.length, 1);
});
(0, node_test_1.default)('leave: when the host leaves the whole room closes for everyone', () => {
    clock = 1_000_000;
    const relay = makeRelay();
    const host = createRoom(relay);
    const guest = joinRoom(relay, host, 'guest');
    relay.receive(host.session, JSON.stringify({ type: 'LEAVE' }));
    const closed = expectMessage(guest.transport, 'MEMBER_LEFT');
    strict_1.default.equal(closed.username, 'host');
    strict_1.default.equal(closed.roomClosed, true);
    strict_1.default.equal(guest.transport.closed?.code, 4001);
    strict_1.default.equal(relay.roomCodes().length, 0);
});
// ---------------------------------------------------------------------------
// Frame forwarding
// ---------------------------------------------------------------------------
(0, node_test_1.default)('frames: broadcast reaches everyone else, unicast only the target, source IP is rewritten', () => {
    clock = 1_000_000;
    const relay = makeRelay();
    const host = createRoom(relay);
    const guest = joinRoom(relay, host, 'guest');
    const other = joinRoom(relay, host, 'third');
    // Host broadcasts with a spoofed source address.
    relay.receive(host.session, gameFrame('1.2.3.4', relay_protocol_1.BROADCAST_VIRTUAL_IP));
    strict_1.default.equal(guest.transport.frames().length, 1);
    strict_1.default.equal(other.transport.frames().length, 1);
    strict_1.default.equal(host.transport.binaries.length, 0, 'broadcasts are not echoed to the sender');
    const broadcast = guest.transport.frames()[0];
    strict_1.default.equal(broadcast.sourceIp, relay_protocol_1.HOST_VIRTUAL_IP, 'source is rewritten to the sender virtual IP');
    strict_1.default.equal(broadcast.destinationIp, relay_protocol_1.BROADCAST_VIRTUAL_IP);
    strict_1.default.equal(broadcast.destinationPort, relay_protocol_1.GAME_DATA_PORT);
    strict_1.default.equal(broadcast.payload.length, relay_protocol_1.MAX_UDP_PAYLOAD_BYTES);
    strict_1.default.equal(relay.stats().broadcasts, 1);
    // Unicast to the host only.
    const guestIp = expectMessage(guest.transport, 'JOIN_OK').virtualIp;
    const hostFramesBefore = host.transport.binaries.length;
    const thirdFramesBefore = other.transport.binaries.length;
    relay.receive(guest.session, gameFrame('10.114.0.99', relay_protocol_1.HOST_VIRTUAL_IP, Buffer.alloc(76, 0x11)));
    strict_1.default.equal(host.transport.binaries.length, hostFramesBefore + 1);
    strict_1.default.equal(other.transport.binaries.length, thirdFramesBefore);
    const unicast = host.transport.frames()[0];
    strict_1.default.equal(unicast.sourceIp, guestIp);
    strict_1.default.equal(unicast.destinationIp, relay_protocol_1.HOST_VIRTUAL_IP);
    // Destination outside the room is dropped.
    const before = host.transport.binaries.length;
    relay.receive(guest.session, gameFrame(guestIp, '10.114.0.7'));
    strict_1.default.equal(host.transport.binaries.length, before);
    strict_1.default.equal(relay.stats().framesDropped, 1);
});
(0, node_test_1.default)('frames: oversized payloads, unknown frame types and unseated sockets are dropped', () => {
    clock = 1_000_000;
    const relay = makeRelay();
    const host = createRoom(relay);
    const guest = joinRoom(relay, host, 'guest');
    const guestIp = expectMessage(guest.transport, 'JOIN_OK').virtualIp;
    // encodeFrame refuses oversized payloads, so forge the frame by hand.
    const oversized = Buffer.concat([gameFrame(guestIp, relay_protocol_1.BROADCAST_VIRTUAL_IP), Buffer.alloc(1, 0xff)]);
    relay.receive(guest.session, oversized);
    strict_1.default.equal(host.transport.binaries.length, 0);
    strict_1.default.equal(relay.stats().framesDropped, 1);
    relay.receive(guest.session, gameFrame(guestIp, relay_protocol_1.BROADCAST_VIRTUAL_IP, Buffer.alloc(8)).fill(0x02, 0, 1));
    strict_1.default.equal(host.transport.binaries.length, 0);
    strict_1.default.equal(relay.stats().framesDropped, 2);
    // A socket that never joined a room cannot inject traffic.
    const lurker = connect(relay);
    relay.receive(lurker.session, gameFrame('10.114.0.2', relay_protocol_1.BROADCAST_VIRTUAL_IP));
    strict_1.default.equal(host.transport.binaries.length, 0);
    strict_1.default.equal(relay.stats().framesDropped, 3);
});
// ---------------------------------------------------------------------------
// Heartbeats, reservations, cleanup
// ---------------------------------------------------------------------------
(0, node_test_1.default)('heartbeat: 10s beats keep a seat alive, 30s of silence hands it to the 30s grace window', () => {
    clock = 1_000_000;
    const relay = makeRelay();
    const host = createRoom(relay);
    const guest = joinRoom(relay, host, 'guest');
    const guestIp = expectMessage(guest.transport, 'JOIN_OK').virtualIp;
    // Host beats every 10s, the guest stays silent.
    advance(10_000);
    heartbeat(relay, host.session, 1);
    strict_1.default.equal(expectMessage(host.transport, 'HEARTBEAT').type, 'HEARTBEAT');
    advance(10_000);
    heartbeat(relay, host.session, 2);
    advance(10_000);
    heartbeat(relay, host.session, 3);
    relay.tick();
    let snapshot = relay.describeRoom(host.code);
    strict_1.default.ok(snapshot);
    strict_1.default.equal(snapshot.members.find(member => member.username === 'guest')?.online, true, 'right on 30s the seat is still live');
    advance(1_000);
    relay.tick();
    snapshot = relay.describeRoom(host.code);
    strict_1.default.ok(snapshot);
    const reservedSeat = snapshot.members.find(member => member.username === 'guest');
    strict_1.default.ok(reservedSeat);
    strict_1.default.equal(reservedSeat.online, false);
    strict_1.default.equal(reservedSeat.virtualIp, guestIp, 'the seat keeps its virtual IP while reserved');
    strict_1.default.equal(reservedSeat.reservedUntil, clock + relay_protocol_1.RESERVATION_MS);
    const left = expectMessage(host.transport, 'MEMBER_LEFT');
    strict_1.default.equal(left.username, 'guest');
    strict_1.default.equal(left.reason, 'timeout');
    strict_1.default.equal(left.reserved, true);
    strict_1.default.equal(guest.transport.closed?.code, 4000);
    // Back inside the window: same seat, same IP, no new address burned.
    advance(15_000);
    const back = joinRoom(relay, host, 'guest');
    const ok = expectMessage(back.transport, 'JOIN_OK');
    strict_1.default.equal(ok.virtualIp, guestIp);
    const rejoined = expectMessage(host.transport, 'MEMBER_JOINED');
    strict_1.default.equal(rejoined.resumed, true);
    strict_1.default.equal(relay.stats().onlineMembers, 2);
});
(0, node_test_1.default)('heartbeat: an abandoned seat is cleaned up after the grace window and its IP is reusable', () => {
    clock = 1_000_000;
    const relay = makeRelay();
    const host = createRoom(relay);
    const guest = joinRoom(relay, host, 'guest');
    const guestIp = expectMessage(guest.transport, 'JOIN_OK').virtualIp;
    // Socket just goes away (nginx timeout, phone sleeps, ...).
    relay.disconnect(guest.session, 'socket_closed');
    strict_1.default.equal(relay.stats().onlineMembers, 1);
    let snapshot = relay.describeRoom(host.code);
    strict_1.default.ok(snapshot);
    strict_1.default.equal(snapshot.members.length, 2, 'the seat is held, not deleted');
    // Host keeps beating so only the guest seat can expire.
    for (let beat = 0; beat < 3; beat += 1) {
        advance(10_000);
        heartbeat(relay, host.session, beat);
    }
    advance(1_000);
    relay.tick();
    snapshot = relay.describeRoom(host.code);
    strict_1.default.ok(snapshot);
    strict_1.default.equal(snapshot.members.length, 1);
    strict_1.default.equal(snapshot.members[0].username, 'host');
    const expired = expectMessage(host.transport, 'MEMBER_LEFT');
    strict_1.default.equal(expired.reason, 'expired');
    strict_1.default.equal(expired.reserved, false);
    const late = joinRoom(relay, host, 'latecomer');
    strict_1.default.equal(expectMessage(late.transport, 'JOIN_OK').virtualIp, guestIp);
});
(0, node_test_1.default)('heartbeat: an empty room is dropped from the registry', () => {
    clock = 1_000_000;
    const relay = makeRelay();
    const host = createRoom(relay);
    relay.disconnect(host.session, 'socket_closed');
    relay.tick();
    strict_1.default.equal(relay.stats().rooms, 1, 'host seat is still reserved');
    advance(relay_protocol_1.RESERVATION_MS + 1_000);
    relay.tick();
    strict_1.default.equal(relay.stats().rooms, 0);
    strict_1.default.equal(relay.roomCodes().length, 0);
});
// ---------------------------------------------------------------------------
// P2P signalling
// ---------------------------------------------------------------------------
(0, node_test_1.default)('p2p: endpoints are remembered, forwarded, and a failed punch falls back to the relay', () => {
    clock = 1_000_000;
    const relay = makeRelay();
    const host = createRoom(relay);
    const guest = joinRoom(relay, host, 'guest');
    const guestIp = expectMessage(guest.transport, 'JOIN_OK').virtualIp;
    relay.receive(host.session, JSON.stringify({ type: 'ENDPOINT', endpoint: { host: '198.51.100.7', port: 45678 }, candidates: [{ host: '192.168.1.20', port: 45678 }] }));
    const toGuest = expectMessage(guest.transport, 'PEER_ENDPOINT');
    strict_1.default.equal(toGuest.username, 'host');
    strict_1.default.equal(toGuest.virtualIp, relay_protocol_1.HOST_VIRTUAL_IP);
    strict_1.default.equal(toGuest.endpoint?.host, '198.51.100.7');
    strict_1.default.equal(toGuest.endpoint?.port, 45678);
    strict_1.default.equal(toGuest.observedHost, '203.0.113.10');
    strict_1.default.equal(toGuest.candidates?.length, 1);
    relay.receive(guest.session, JSON.stringify({ type: 'ENDPOINT', endpoint: { host: '198.51.100.9', port: 50000 } }));
    const toHost = expectMessage(host.transport, 'PEER_ENDPOINT');
    strict_1.default.equal(toHost.username, 'guest');
    strict_1.default.equal(toHost.virtualIp, guestIp);
    // CONNECT reports the peer endpoint so the client can try a direct punch.
    relay.receive(host.session, JSON.stringify({ type: 'CONNECT', targetIp: guestIp }));
    const connectOk = expectMessage(host.transport, 'CONNECT_OK');
    strict_1.default.equal(connectOk.targetUsername, 'guest');
    strict_1.default.equal(connectOk.targetIp, guestIp);
    strict_1.default.equal(connectOk.targetEndpoint?.port, 50000);
    strict_1.default.equal(connectOk.mode, 'p2p');
    // Punch fails: the pair is marked relay-only in both directions.
    relay.receive(guest.session, JSON.stringify({ type: 'PUNCH_FAIL', peerIp: relay_protocol_1.HOST_VIRTUAL_IP, reason: 'timeout' }));
    const punchFail = expectMessage(host.transport, 'PUNCH_FAIL');
    strict_1.default.equal(punchFail.peerUsername, 'guest');
    relay.receive(host.session, JSON.stringify({ type: 'CONNECT', targetIp: guestIp }));
    const connects = host.transport.messages().filter(message => message.type === 'CONNECT_OK');
    strict_1.default.equal(connects.length, 2);
    strict_1.default.equal(connects[1].mode, 'relay', 'after a failed punch the relay is the advertised path');
    // Frames keep flowing through the relay in the meantime.
    relay.receive(guest.session, gameFrame(guestIp, relay_protocol_1.BROADCAST_VIRTUAL_IP));
    strict_1.default.equal(host.transport.binaries.length, 1);
    relay.receive(host.session, JSON.stringify({ type: 'PUNCH_OK', peerIp: guestIp, rttMs: 24 }));
    strict_1.default.equal(expectMessage(guest.transport, 'PUNCH_OK').rttMs, 24);
});
// ---------------------------------------------------------------------------
// Discovery + state sync
// ---------------------------------------------------------------------------
(0, node_test_1.default)('scan and sync expose joinable rooms and the current member table', () => {
    clock = 1_000_000;
    const relay = makeRelay();
    const host = createRoom(relay);
    const guest = joinRoom(relay, host, 'guest');
    expectMessage(guest.transport, 'JOIN_OK');
    relay.receive(host.session, JSON.stringify({ type: 'SYNC' }));
    const sync = host.transport.messages().filter(message => message.type === 'SYNC').pop();
    strict_1.default.ok(sync && sync.type === 'SYNC');
    strict_1.default.equal(sync.roomCode, host.code);
    strict_1.default.equal(sync.virtualIp, relay_protocol_1.HOST_VIRTUAL_IP);
    strict_1.default.equal(sync.members.length, 2);
    strict_1.default.equal(sync.heartbeatIntervalMs, relay_protocol_1.HEARTBEAT_INTERVAL_MS);
    const lurker = connect(relay);
    relay.receive(lurker.session, JSON.stringify({ type: 'SCAN' }));
    const scan = expectMessage(lurker.transport, 'SCAN_RESP');
    strict_1.default.equal(scan.rooms.length, 1);
    strict_1.default.equal(scan.rooms[0].roomCode, host.code);
    strict_1.default.equal(scan.rooms[0].memberCount, 2);
    strict_1.default.equal(scan.rooms[0].maxMembers, relay_protocol_1.MAX_ROOM_MEMBERS);
});
(0, node_test_1.default)('a control message from a socket outside a room fails cleanly', () => {
    clock = 1_000_000;
    const relay = makeRelay();
    const { transport, session } = connect(relay);
    relay.receive(session, JSON.stringify({ type: 'SYNC' }));
    strict_1.default.equal(expectMessage(transport, 'JOIN_FAIL').code, 'not_in_room');
    relay.receive(session, JSON.stringify({ type: 'CONNECT', targetIp: '10.114.0.1' }));
    strict_1.default.equal(transport.messages().filter(message => message.type === 'JOIN_FAIL').length, 2);
});
// ---------------------------------------------------------------------------
// Advertise data + version passthrough
// ---------------------------------------------------------------------------
(0, node_test_1.default)('random: CREATE with randomHex reports it in SCAN_RESP and SYNC, without it reports empty', () => {
    clock = 1_000_000;
    const relay = makeRelay();
    const randomHex = '0123456789abcdef0123456789abcdef';
    const host = createRoom(relay, 'host', 'pw-host', 8317, randomHex);
    const plain = createRoom(relay, 'host2', 'pw-host2');
    const lurker = connect(relay);
    relay.receive(lurker.session, JSON.stringify({ type: 'SCAN' }));
    const scan = expectMessage(lurker.transport, 'SCAN_RESP');
    strict_1.default.equal(scan.rooms.length, 2);
    const withRandom = scan.rooms.find(room => room.roomCode === host.code);
    strict_1.default.ok(withRandom);
    strict_1.default.equal(withRandom.randomHex, randomHex);
    strict_1.default.equal(withRandom.lcVersion, 8317);
    const withoutRandom = scan.rooms.find(room => room.roomCode === plain.code);
    strict_1.default.ok(withoutRandom);
    strict_1.default.equal(withoutRandom.randomHex, '');
    strict_1.default.equal(withoutRandom.lcVersion, 0);
    relay.receive(host.session, JSON.stringify({ type: 'SYNC' }));
    const sync = host.transport.messages().filter(message => message.type === 'SYNC').pop();
    strict_1.default.ok(sync && sync.type === 'SYNC');
    strict_1.default.equal(sync.randomHex, randomHex);
    // A malformed randomHex is ignored, not a failure.
    const bad = createRoom(relay, 'host3', 'pw-host3', 8317, 'not-hex');
    relay.receive(lurker.session, JSON.stringify({ type: 'SCAN' }));
    const scan2 = expectMessage(lurker.transport, 'SCAN_RESP');
    const badRoom = scan2.rooms.find(room => room.roomCode === bad.code);
    strict_1.default.ok(badRoom);
    strict_1.default.equal(badRoom.randomHex, '');
});
(0, node_test_1.default)('session: CREATE with sessionHex reports it in SCAN_RESP, SYNC and JOIN_OK, without it reports empty', () => {
    clock = 1_000_000;
    const relay = makeRelay();
    const randomHex = '0123456789abcdef0123456789abcdef';
    const sessionHex = 'fedcba9876543210fedcba9876543210';
    const host = createRoom(relay, 'host', 'pw-host', 8317, randomHex, sessionHex);
    const plain = createRoom(relay, 'host2', 'pw-host2');
    const lurker = connect(relay);
    relay.receive(lurker.session, JSON.stringify({ type: 'SCAN' }));
    const scan = expectMessage(lurker.transport, 'SCAN_RESP');
    strict_1.default.equal(scan.rooms.length, 2);
    const withSession = scan.rooms.find(room => room.roomCode === host.code);
    strict_1.default.ok(withSession);
    strict_1.default.equal(withSession.sessionHex, sessionHex);
    strict_1.default.equal(withSession.randomHex, randomHex);
    const withoutSession = scan.rooms.find(room => room.roomCode === plain.code);
    strict_1.default.ok(withoutSession);
    strict_1.default.equal(withoutSession.sessionHex, '');
    strict_1.default.equal(withoutSession.randomHex, '');
    relay.receive(host.session, JSON.stringify({ type: 'SYNC' }));
    const sync = host.transport.messages().filter(message => message.type === 'SYNC').pop();
    strict_1.default.ok(sync && sync.type === 'SYNC');
    strict_1.default.equal(sync.sessionHex, sessionHex);
    // JOIN_OK carries both values, so a guest learns the host session on join.
    const guest = joinRoom(relay, host, 'guest', 'pw-host', 8317);
    const joinOk = expectMessage(guest.transport, 'JOIN_OK');
    strict_1.default.equal(joinOk.sessionHex, sessionHex);
    strict_1.default.equal(joinOk.randomHex, randomHex);
    // A malformed sessionHex is ignored, not a failure.
    const bad = createRoom(relay, 'host3', 'pw-host3', 8317, randomHex, 'not-hex');
    relay.receive(lurker.session, JSON.stringify({ type: 'SCAN' }));
    const scan2 = expectMessage(lurker.transport, 'SCAN_RESP');
    const badRoom = scan2.rooms.find(room => room.roomCode === bad.code);
    strict_1.default.ok(badRoom);
    strict_1.default.equal(badRoom.sessionHex, '');
    strict_1.default.equal(badRoom.randomHex, randomHex);
});
(0, node_test_1.default)('adv: CREATE with lcVersion reports it in SCAN_RESP, without it reports 0', () => {
    clock = 1_000_000;
    const relay = makeRelay();
    const host = createRoom(relay, 'host', 'pw-host', 8317);
    const plain = createRoom(relay, 'host2', 'pw-host2');
    const lurker = connect(relay);
    relay.receive(lurker.session, JSON.stringify({ type: 'SCAN' }));
    const scan = expectMessage(lurker.transport, 'SCAN_RESP');
    strict_1.default.equal(scan.rooms.length, 2);
    const withVersion = scan.rooms.find(room => room.roomCode === host.code);
    strict_1.default.ok(withVersion);
    strict_1.default.equal(withVersion.lcVersion, 8317);
    strict_1.default.equal(withVersion.hostAdvHex, '');
    const withoutVersion = scan.rooms.find(room => room.roomCode === plain.code);
    strict_1.default.ok(withoutVersion);
    strict_1.default.equal(withoutVersion.lcVersion, 0);
    strict_1.default.equal(withoutVersion.hostAdvHex, '');
});
(0, node_test_1.default)('lcVersion: JOIN with lcVersion reports it in MEMBER_JOINED and SYNC, without it reports 0', () => {
    clock = 1_000_000;
    const relay = makeRelay();
    const host = createRoom(relay, 'host', 'pw-host', 8317);
    const guest = joinRoom(relay, host, 'guest', undefined, 8317);
    const ok = expectMessage(guest.transport, 'JOIN_OK');
    strict_1.default.equal(ok.members.length, 2);
    const hostInJoinOk = ok.members.find(member => member.username === 'host');
    strict_1.default.ok(hostInJoinOk);
    strict_1.default.equal(hostInJoinOk.lcVersion, 8317);
    const guestInJoinOk = ok.members.find(member => member.username === 'guest');
    strict_1.default.ok(guestInJoinOk);
    strict_1.default.equal(guestInJoinOk.lcVersion, 8317);
    const joined = expectMessage(host.transport, 'MEMBER_JOINED');
    strict_1.default.equal(joined.member.username, 'guest');
    strict_1.default.equal(joined.member.lcVersion, 8317);
    relay.receive(host.session, JSON.stringify({ type: 'SYNC' }));
    const sync = host.transport.messages().filter(message => message.type === 'SYNC').pop();
    strict_1.default.ok(sync && sync.type === 'SYNC');
    strict_1.default.equal(sync.members.length, 2);
    strict_1.default.equal(sync.members[0].lcVersion, 8317);
    strict_1.default.equal(sync.members[1].lcVersion, 8317);
    // A guest that joins without lcVersion reports 0.
    const host2 = createRoom(relay, 'host2', 'pw-host2', 8317);
    const plain = joinRoom(relay, host2, 'guest2');
    const ok2 = expectMessage(plain.transport, 'JOIN_OK');
    const plainGuest = ok2.members.find(member => member.username === 'guest2');
    strict_1.default.ok(plainGuest);
    strict_1.default.equal(plainGuest.lcVersion, 0);
});
(0, node_test_1.default)('adv: host ADV shows as hostAdvHex in SCAN_RESP and advHex in SYNC; guest ADV does not touch hostAdvHex', () => {
    clock = 1_000_000;
    const relay = makeRelay();
    const host = createRoom(relay, 'host', 'pw-host', 8317);
    const guest = joinRoom(relay, host, 'guest');
    expectMessage(guest.transport, 'JOIN_OK');
    const hostAdv = 'ab'.repeat(372); // 372-byte advertise payload as hex
    const guestAdv = 'cd'.repeat(372);
    relay.receive(host.session, JSON.stringify({ type: 'ADV', dataHex: hostAdv }));
    const lurker = connect(relay);
    relay.receive(lurker.session, JSON.stringify({ type: 'SCAN' }));
    let scan = expectMessage(lurker.transport, 'SCAN_RESP');
    strict_1.default.equal(scan.rooms.length, 1);
    strict_1.default.equal(scan.rooms[0].hostAdvHex, hostAdv);
    strict_1.default.equal(scan.rooms[0].lcVersion, 8317);
    relay.receive(host.session, JSON.stringify({ type: 'SYNC' }));
    let sync = host.transport.messages().filter(message => message.type === 'SYNC').pop();
    strict_1.default.ok(sync && sync.type === 'SYNC');
    strict_1.default.equal(sync.members.length, 2);
    strict_1.default.equal(sync.members[0].username, 'host');
    strict_1.default.equal(sync.members[0].advHex, hostAdv);
    strict_1.default.equal(sync.members[1].username, 'guest');
    strict_1.default.equal(sync.members[1].advHex, '');
    // The guest's own ADV lands on the guest's member record, never the host's.
    relay.receive(guest.session, JSON.stringify({ type: 'ADV', dataHex: guestAdv }));
    relay.receive(lurker.session, JSON.stringify({ type: 'SCAN' }));
    scan = expectMessage(lurker.transport, 'SCAN_RESP');
    strict_1.default.equal(scan.rooms[0].hostAdvHex, hostAdv, 'guest ADV must not change hostAdvHex');
    relay.receive(guest.session, JSON.stringify({ type: 'SYNC' }));
    sync = guest.transport.messages().filter(message => message.type === 'SYNC').pop();
    strict_1.default.ok(sync && sync.type === 'SYNC');
    strict_1.default.equal(sync.members[0].advHex, hostAdv);
    strict_1.default.equal(sync.members[1].advHex, guestAdv);
    // Uppercase hex is accepted and stored lowercase.
    relay.receive(host.session, JSON.stringify({ type: 'ADV', dataHex: 'AB'.repeat(10) }));
    relay.receive(host.session, JSON.stringify({ type: 'SYNC' }));
    sync = host.transport.messages().filter(message => message.type === 'SYNC').pop();
    strict_1.default.ok(sync && sync.type === 'SYNC');
    strict_1.default.equal(sync.members[0].advHex, 'ab'.repeat(10));
});
(0, node_test_1.default)('adv: host ADV pushes a SYNC to the guest with the new advHex, no SYNC request needed', () => {
    clock = 1_000_000;
    const relay = makeRelay();
    const host = createRoom(relay, 'host', 'pw-host', 8317);
    const guest = joinRoom(relay, host, 'guest');
    expectMessage(guest.transport, 'JOIN_OK');
    // The guest has asked for no SYNC yet: nothing pushed so far.
    strict_1.default.equal(guest.transport.messages().filter(message => message.type === 'SYNC').length, 0);
    const hostAdv = 'ab'.repeat(372);
    relay.receive(host.session, JSON.stringify({ type: 'ADV', dataHex: hostAdv }));
    // The guest gets a pushed SYNC carrying the host's new adv, unasked.
    const pushed = guest.transport.messages().filter(message => message.type === 'SYNC');
    strict_1.default.equal(pushed.length, 1, 'one pushed SYNC must reach the guest after host ADV');
    strict_1.default.ok(pushed[0] && pushed[0].type === 'SYNC');
    strict_1.default.equal(pushed[0].members.length, 2);
    strict_1.default.equal(pushed[0].members[0].username, 'host');
    strict_1.default.equal(pushed[0].members[0].advHex, hostAdv);
    // The sender itself is not pushed its own SYNC.
    strict_1.default.equal(host.transport.messages().filter(message => message.type === 'SYNC').length, 0);
    // A second ADV (the lobby -> confirmation re-advertise) pushes again
    // with the updated payload: the guest's view tracks every change.
    const hostAdv2 = 'ef'.repeat(372);
    relay.receive(host.session, JSON.stringify({ type: 'ADV', dataHex: hostAdv2 }));
    const pushed2 = guest.transport.messages().filter(message => message.type === 'SYNC');
    strict_1.default.equal(pushed2.length, 2);
    strict_1.default.equal(pushed2[1].members[0].advHex, hostAdv2);
    // An invalid ADV pushes nothing.
    relay.receive(host.session, JSON.stringify({ type: 'ADV', dataHex: 'abc' }));
    strict_1.default.equal(guest.transport.messages().filter(message => message.type === 'SYNC').length, 2);
});
(0, node_test_1.default)('adv: invalid ADV messages are ignored silently, no failure reply, no crash', () => {
    clock = 1_000_000;
    const relay = makeRelay();
    const host = createRoom(relay);
    const guest = joinRoom(relay, host, 'guest');
    expectMessage(guest.transport, 'JOIN_OK');
    const failsBefore = host.transport.messages().filter(message => message.type === 'JOIN_FAIL').length;
    // Odd length, non-hex chars, over the 768-char cap, wrong type, missing field.
    const invalid = [
        JSON.stringify({ type: 'ADV', dataHex: 'abc' }),
        JSON.stringify({ type: 'ADV', dataHex: 'zz'.repeat(10) }),
        JSON.stringify({ type: 'ADV', dataHex: 'ab'.repeat(400) }),
        JSON.stringify({ type: 'ADV', dataHex: 12345 }),
        JSON.stringify({ type: 'ADV' }),
    ];
    for (const raw of invalid)
        relay.receive(host.session, raw);
    strict_1.default.equal(host.transport.messages().filter(message => message.type === 'JOIN_FAIL').length, failsBefore, 'invalid ADV must not produce a failure reply');
    // ADV from a socket outside any room is ignored the same way.
    const lurker = connect(relay);
    relay.receive(lurker.session, JSON.stringify({ type: 'ADV', dataHex: 'ab'.repeat(10) }));
    strict_1.default.equal(lurker.transport.messages().filter(message => message.type === 'JOIN_FAIL').length, 0);
    // Nothing stuck: the room still reports no host advertise data.
    relay.receive(lurker.session, JSON.stringify({ type: 'SCAN' }));
    const scan = expectMessage(lurker.transport, 'SCAN_RESP');
    strict_1.default.equal(scan.rooms[0].hostAdvHex, '');
    // And a valid ADV afterwards still lands.
    const good = 'ab'.repeat(372);
    relay.receive(host.session, JSON.stringify({ type: 'ADV', dataHex: good }));
    relay.receive(lurker.session, JSON.stringify({ type: 'SCAN' }));
    const scan2 = expectMessage(lurker.transport, 'SCAN_RESP');
    strict_1.default.equal(scan2.rooms[0].hostAdvHex, good);
});
