// Unit tests for the nx2a-lan relay: rooms, virtual IPs, frame forwarding,
// P2P signalling and heartbeat/reservation timing.
//
// No sockets, no real timers: the relay takes an injected clock and random
// source, and a fake transport records what would have gone on the wire.
//
//   npx tsc --outDir dist ...   &&   node --test dist/relay.test.js

import { createHash } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';

import { RelayServer } from './relay';
import type { RelayServerOptions, RelaySession, RelayTransport } from './relay';
import {
  BROADCAST_VIRTUAL_IP,
  CHALLENGE_BYTES,
  FRAME_HEADER_BYTES,
  GAME_DATA_PORT,
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_TIMEOUT_MS,
  HOST_VIRTUAL_IP,
  MAX_ROOM_MEMBERS,
  MAX_UDP_PAYLOAD_BYTES,
  RESERVATION_MS,
  computeProof,
  computeProofForPassword,
  createChallenge,
  decodeChallenge,
  decodeFrame,
  encodeFrame,
  generateRoomCode,
  hashPassword,
  isRoomCode,
  verifyProof,
  virtualIpAt,
  virtualIpOctet,
} from './relay-protocol';
import type { ServerMessage } from './relay-protocol';

// ---------------------------------------------------------------------------
// Harness: fake transport, injected clock, seeded randomness
// ---------------------------------------------------------------------------

class FakeTransport implements RelayTransport {
  texts: string[] = [];
  binaries: Buffer[] = [];
  closed: { code?: number; reason?: string } | null = null;

  sendText(text: string): void {
    this.texts.push(text);
  }

  sendBinary(frame: Buffer): void {
    this.binaries.push(Buffer.from(frame));
  }

  close(code?: number, reason?: string): void {
    this.closed = { code, reason };
  }

  messages(): ServerMessage[] {
    return this.texts.map(text => JSON.parse(text) as ServerMessage);
  }

  frames(): ReturnType<typeof decodeFrame>[] {
    return this.binaries.map(frame => decodeFrame(frame));
  }
}

let clock = 1_000_000;

function makeRelay(options: RelayServerOptions = {}): RelayServer {
  return new RelayServer({
    now: () => clock,
    randomBytes: seeded(7),
    ...options,
  });
}

function advance(ms: number): void {
  clock += ms;
}

function seeded(seed: number): (size: number) => Buffer {
  let state = seed >>> 0;
  return (size: number) => {
    const out = Buffer.alloc(size);
    for (let i = 0; i < size; i += 1) {
      state = (state * 1664525 + 1013904223) >>> 0;
      out[i] = (state >>> 24) & 0xff;
    }
    return out;
  };
}

function connect(relay: RelayServer, remoteAddress = '203.0.113.10'): {
  transport: FakeTransport;
  session: RelaySession;
} {
  const transport = new FakeTransport();
  const session = relay.connect(transport, { remoteAddress });
  return { transport, session };
}

function expectMessage<T extends ServerMessage['type']>(
  transport: FakeTransport,
  type: T,
): Extract<ServerMessage, { type: T }> {
  const found = transport.messages().filter(message => message.type === type).pop();
  assert.ok(found, `expected a ${type} message, wire log was: ${transport.texts.join(' | ')}`);
  return found as Extract<ServerMessage, { type: T }>;
}

interface RoomHandle {
  code: string;
  password: string;
  transport: FakeTransport;
  session: RelaySession;
}

function createRoom(relay: RelayServer, username = 'host', password = 'pw-host', lcVersion?: number, randomHex?: string, sessionHex?: string): RoomHandle {
  const { transport, session } = connect(relay);
  relay.receive(
    session,
    JSON.stringify({
      type: 'CREATE',
      username,
      passwordHash: hashPassword(password),
      challenge: session.challenge,
      roomName: 'EXE test room',
      ...(lcVersion !== undefined ? { lcVersion } : {}),
      ...(randomHex !== undefined ? { randomHex } : {}),
      ...(sessionHex !== undefined ? { sessionHex } : {}),
    }),
  );
  const ok = expectMessage(transport, 'CREATE_OK');
  return { code: ok.roomCode, password, transport, session };
}

function joinRoom(
  relay: RelayServer,
  room: RoomHandle,
  username: string,
  password?: string,
  lcVersion?: number,
): { transport: FakeTransport; session: RelaySession } {
  const { transport, session } = connect(relay);
  relay.receive(
    session,
    JSON.stringify({
      type: 'JOIN',
      roomCode: room.code,
      username,
      proof: computeProofForPassword(password ?? room.password, session.challenge),
      ...(lcVersion !== undefined ? { lcVersion } : {}),
    }),
  );
  return { transport, session };
}

function heartbeat(relay: RelayServer, session: RelaySession, seq = 1): void {
  relay.receive(session, JSON.stringify({ type: 'HEARTBEAT', seq }));
}

function gameFrame(sourceIp: string, destinationIp: string, payload = Buffer.alloc(MAX_UDP_PAYLOAD_BYTES, 0x5a)): Buffer {
  return encodeFrame(
    {
      type: 0x01,
      protocol: 0x11,
      sourceIp,
      destinationIp,
      sourcePort: GAME_DATA_PORT,
      destinationPort: GAME_DATA_PORT,
    },
    payload,
  );
}

// ---------------------------------------------------------------------------
// Protocol
// ---------------------------------------------------------------------------

test('protocol: 64-byte challenge, proof is sha1(sha1(password) + challenge)', () => {
  const challenge = createChallenge(seeded(1));
  assert.equal(decodeChallenge(challenge).length, CHALLENGE_BYTES);
  assert.equal(CHALLENGE_BYTES, 64);

  const passwordHash = hashPassword('s3cret-room');
  assert.equal(passwordHash.length, 40);

  const proof = computeProof(passwordHash, challenge);
  const expected = createHash('sha1')
    .update(Buffer.from(passwordHash, 'hex'))
    .update(decodeChallenge(challenge))
    .digest('hex');
  assert.equal(proof, expected);

  assert.equal(verifyProof(proof, passwordHash, challenge), true);
  assert.equal(verifyProof(proof, hashPassword('other-room'), challenge), false);
  assert.equal(verifyProof(proof, passwordHash, createChallenge(seeded(2))), false);
  // The plaintext password must not be recoverable from the proof.
  assert.equal(proof.includes('s3cret-room'), false);
});

test('protocol: 14-byte header round trip, broadcast address, 76-byte payload limit', () => {
  const payload = Buffer.alloc(MAX_UDP_PAYLOAD_BYTES, 0xab);
  const encoded = gameFrame('10.114.0.2', BROADCAST_VIRTUAL_IP, payload);

  assert.equal(FRAME_HEADER_BYTES, 14);
  assert.equal(encoded.length, FRAME_HEADER_BYTES + MAX_UDP_PAYLOAD_BYTES);
  assert.equal(BROADCAST_VIRTUAL_IP, '10.114.255.255');
  assert.equal(GAME_DATA_PORT, 12345);

  const decoded = decodeFrame(encoded);
  assert.equal(decoded.type, 0x01);
  assert.equal(decoded.protocol, 0x11);
  assert.equal(decoded.sourceIp, '10.114.0.2');
  assert.equal(decoded.destinationIp, BROADCAST_VIRTUAL_IP);
  assert.equal(decoded.sourcePort, GAME_DATA_PORT);
  assert.equal(decoded.destinationPort, GAME_DATA_PORT);
  assert.equal(decoded.payload.length, MAX_UDP_PAYLOAD_BYTES);
  assert.deepEqual(decoded.payload, payload);

  assert.throws(() => gameFrame('10.114.0.2', '10.114.0.1', Buffer.alloc(MAX_UDP_PAYLOAD_BYTES + 1)));
  assert.throws(() => decodeFrame(Buffer.alloc(13)));
});

test('protocol: virtual IPs span 10.114.0.1 - 10.114.0.8 and room codes are 6 characters', () => {
  assert.equal(virtualIpAt(1), '10.114.0.1');
  assert.equal(virtualIpAt(8), '10.114.0.8');
  assert.equal(virtualIpAt(1), HOST_VIRTUAL_IP);
  assert.throws(() => virtualIpAt(0));
  assert.throws(() => virtualIpAt(9));
  assert.equal(virtualIpOctet('10.114.0.8'), 8);
  assert.equal(virtualIpOctet('10.114.0.9'), null);
  assert.equal(virtualIpOctet('10.114.1.1'), null);

  const codes = new Set<string>();
  for (let i = 0; i < 64; i += 1) {
    const code = generateRoomCode(seeded(i + 1));
    assert.equal(code.length, 6);
    assert.equal(isRoomCode(code), true);
    codes.add(code);
  }
  assert.ok(codes.size > 60, 'room codes should not repeat over and over');
});

// ---------------------------------------------------------------------------
// Rooms and virtual IPs
// ---------------------------------------------------------------------------

test('create: the room creator always gets 10.114.0.1 and a 6-character code', () => {
  clock = 1_000_000;
  const relay = makeRelay();
  const host = createRoom(relay);

  assert.match(host.code, /^[A-Z0-9]{6}$/);
  const ok = expectMessage(host.transport, 'CREATE_OK');
  assert.equal(ok.virtualIp, HOST_VIRTUAL_IP);
  assert.equal(ok.virtualIp, '10.114.0.1');
  assert.equal(ok.broadcastIp, BROADCAST_VIRTUAL_IP);
  assert.equal(ok.members.length, 1);
  assert.equal(ok.members[0].isHost, true);

  // Timeline the gateway promises the client.
  assert.equal(ok.heartbeatIntervalMs, HEARTBEAT_INTERVAL_MS);
  assert.equal(ok.heartbeatIntervalMs, 10_000);
  assert.equal(ok.reservationMs, RESERVATION_MS);
  assert.equal(ok.reservationMs, 30_000);
  assert.equal(HEARTBEAT_TIMEOUT_MS, 30_000);

  // The very first message on the socket is the challenge, not a room state.
  assert.equal(host.transport.messages()[0].type, 'CHALLENGE');
  assert.equal(decodeChallenge(expectMessage(host.transport, 'CHALLENGE').challenge).length, 64);

  assert.equal(relay.roomCodes().length, 1);
  assert.equal(relay.stats().rooms, 1);
});

test('join: second player gets 10.114.0.2 and the host is told about it', () => {
  clock = 1_000_000;
  const relay = makeRelay();
  const host = createRoom(relay);
  const guest = joinRoom(relay, host, 'guest');

  const ok = expectMessage(guest.transport, 'JOIN_OK');
  assert.equal(ok.virtualIp, '10.114.0.2');
  assert.equal(ok.members.length, 2);
  assert.deepEqual(ok.members.map(member => member.virtualIp), ['10.114.0.1', '10.114.0.2']);

  const joined = expectMessage(host.transport, 'MEMBER_JOINED');
  assert.equal(joined.member.username, 'guest');
  assert.equal(joined.member.virtualIp, '10.114.0.2');
  assert.equal(joined.member.online, true);

  const snapshot = relay.describeRoom(host.code);
  assert.ok(snapshot);
  assert.equal(snapshot.members.length, 2);
  assert.equal(snapshot.hostUsername, 'host');
});

test('join: a wrong password is rejected and nothing is allocated', () => {
  clock = 1_000_000;
  const relay = makeRelay();
  const host = createRoom(relay);
  const attacker = joinRoom(relay, host, 'mallory', 'not-the-password');

  const fail = expectMessage(attacker.transport, 'JOIN_FAIL');
  assert.equal(fail.code, 'auth_failed');
  assert.equal(fail.phase, 'JOIN');

  const snapshot = relay.describeRoom(host.code);
  assert.ok(snapshot);
  assert.equal(snapshot.members.length, 1);
  assert.equal(relay.stats().rejections, 1);
  assert.equal(attacker.transport.texts.includes(host.password), false);
});

test('join: unknown room code reports room_not_found', () => {
  clock = 1_000_000;
  const relay = makeRelay();
  const { transport, session } = connect(relay);
  relay.receive(
    session,
    JSON.stringify({
      type: 'JOIN',
      roomCode: 'ZZZZ99',
      username: 'guest',
      proof: computeProofForPassword('whatever', session.challenge),
    }),
  );
  const fail = expectMessage(transport, 'JOIN_FAIL');
  assert.equal(fail.code, 'room_not_found');
});

test('virtual IPs: eight seats, the ninth player is refused, the lowest free seat is reused', () => {
  clock = 1_000_000;
  const relay = makeRelay();
  const host = createRoom(relay);

  const seats: string[] = [];
  let second: { transport: FakeTransport; session: RelaySession } | null = null;
  for (let index = 2; index <= MAX_ROOM_MEMBERS; index += 1) {
    const player = joinRoom(relay, host, `player${index}`);
    seats.push(expectMessage(player.transport, 'JOIN_OK').virtualIp);
    if (index === 2) second = player;
  }
  assert.deepEqual(seats, ['10.114.0.2', '10.114.0.3', '10.114.0.4', '10.114.0.5', '10.114.0.6', '10.114.0.7', '10.114.0.8']);
  assert.equal(MAX_ROOM_MEMBERS, 8);

  const overflow = joinRoom(relay, host, 'player9');
  const fail = expectMessage(overflow.transport, 'JOIN_FAIL');
  assert.equal(fail.code, 'room_full');

  // Free the .2 seat, then a new player should get exactly that address back.
  assert.ok(second);
  relay.receive(second.session, JSON.stringify({ type: 'LEAVE' }));
  const left = expectMessage(host.transport, 'MEMBER_LEFT');
  assert.equal(left.username, 'player2');

  const refill = joinRoom(relay, host, 'player10');
  assert.equal(expectMessage(refill.transport, 'JOIN_OK').virtualIp, '10.114.0.2');
});

test('leave: the room announces MEMBER_LEFT and a repeated join is refused while seated', () => {
  clock = 1_000_000;
  const relay = makeRelay();
  const host = createRoom(relay);
  const guest = joinRoom(relay, host, 'guest');
  const guestIp = expectMessage(guest.transport, 'JOIN_OK').virtualIp;

  // Same name, second connection: the first seat still owns the name.
  const duplicate = joinRoom(relay, host, 'guest');
  assert.equal(expectMessage(duplicate.transport, 'JOIN_FAIL').code, 'name_taken');

  relay.receive(guest.session, JSON.stringify({ type: 'LEAVE' }));
  const left = expectMessage(host.transport, 'MEMBER_LEFT');
  assert.equal(left.username, 'guest');
  assert.equal(left.virtualIp, guestIp);
  assert.equal(left.reason, 'left');
  assert.equal(left.reserved, undefined);

  const snapshot = relay.describeRoom(host.code);
  assert.ok(snapshot);
  assert.equal(snapshot.members.length, 1);
});

test('leave: when the host leaves the whole room closes for everyone', () => {
  clock = 1_000_000;
  const relay = makeRelay();
  const host = createRoom(relay);
  const guest = joinRoom(relay, host, 'guest');

  relay.receive(host.session, JSON.stringify({ type: 'LEAVE' }));

  const closed = expectMessage(guest.transport, 'MEMBER_LEFT');
  assert.equal(closed.username, 'host');
  assert.equal(closed.roomClosed, true);
  assert.equal(guest.transport.closed?.code, 4001);
  assert.equal(relay.roomCodes().length, 0);
});

// ---------------------------------------------------------------------------
// Frame forwarding
// ---------------------------------------------------------------------------

test('frames: broadcast reaches everyone else, unicast only the target, source IP is rewritten', () => {
  clock = 1_000_000;
  const relay = makeRelay();
  const host = createRoom(relay);
  const guest = joinRoom(relay, host, 'guest');
  const other = joinRoom(relay, host, 'third');

  // Host broadcasts with a spoofed source address.
  relay.receive(host.session, gameFrame('1.2.3.4', BROADCAST_VIRTUAL_IP));
  assert.equal(guest.transport.frames().length, 1);
  assert.equal(other.transport.frames().length, 1);
  assert.equal(host.transport.binaries.length, 0, 'broadcasts are not echoed to the sender');

  const broadcast = guest.transport.frames()[0];
  assert.equal(broadcast.sourceIp, HOST_VIRTUAL_IP, 'source is rewritten to the sender virtual IP');
  assert.equal(broadcast.destinationIp, BROADCAST_VIRTUAL_IP);
  assert.equal(broadcast.destinationPort, GAME_DATA_PORT);
  assert.equal(broadcast.payload.length, MAX_UDP_PAYLOAD_BYTES);
  assert.equal(relay.stats().broadcasts, 1);

  // Unicast to the host only.
  const guestIp = expectMessage(guest.transport, 'JOIN_OK').virtualIp;
  const hostFramesBefore = host.transport.binaries.length;
  const thirdFramesBefore = other.transport.binaries.length;
  relay.receive(guest.session, gameFrame('10.114.0.99', HOST_VIRTUAL_IP, Buffer.alloc(76, 0x11)));
  assert.equal(host.transport.binaries.length, hostFramesBefore + 1);
  assert.equal(other.transport.binaries.length, thirdFramesBefore);
  const unicast = host.transport.frames()[0];
  assert.equal(unicast.sourceIp, guestIp);
  assert.equal(unicast.destinationIp, HOST_VIRTUAL_IP);

  // Destination outside the room is dropped.
  const before = host.transport.binaries.length;
  relay.receive(guest.session, gameFrame(guestIp, '10.114.0.7'));
  assert.equal(host.transport.binaries.length, before);
  assert.equal(relay.stats().framesDropped, 1);
});

test('frames: oversized payloads, unknown frame types and unseated sockets are dropped', () => {
  clock = 1_000_000;
  const relay = makeRelay();
  const host = createRoom(relay);
  const guest = joinRoom(relay, host, 'guest');
  const guestIp = expectMessage(guest.transport, 'JOIN_OK').virtualIp;

  // encodeFrame refuses oversized payloads, so forge the frame by hand.
  const oversized = Buffer.concat([gameFrame(guestIp, BROADCAST_VIRTUAL_IP), Buffer.alloc(1, 0xff)]);
  relay.receive(guest.session, oversized);
  assert.equal(host.transport.binaries.length, 0);
  assert.equal(relay.stats().framesDropped, 1);

  relay.receive(guest.session, gameFrame(guestIp, BROADCAST_VIRTUAL_IP, Buffer.alloc(8)).fill(0x02, 0, 1));
  assert.equal(host.transport.binaries.length, 0);
  assert.equal(relay.stats().framesDropped, 2);

  // A socket that never joined a room cannot inject traffic.
  const lurker = connect(relay);
  relay.receive(lurker.session, gameFrame('10.114.0.2', BROADCAST_VIRTUAL_IP));
  assert.equal(host.transport.binaries.length, 0);
  assert.equal(relay.stats().framesDropped, 3);
});

// ---------------------------------------------------------------------------
// Heartbeats, reservations, cleanup
// ---------------------------------------------------------------------------

test('heartbeat: 10s beats keep a seat alive, 30s of silence hands it to the 30s grace window', () => {
  clock = 1_000_000;
  const relay = makeRelay();
  const host = createRoom(relay);
  const guest = joinRoom(relay, host, 'guest');
  const guestIp = expectMessage(guest.transport, 'JOIN_OK').virtualIp;

  // Host beats every 10s, the guest stays silent.
  advance(10_000);
  heartbeat(relay, host.session, 1);
  assert.equal(expectMessage(host.transport, 'HEARTBEAT').type, 'HEARTBEAT');
  advance(10_000);
  heartbeat(relay, host.session, 2);
  advance(10_000);
  heartbeat(relay, host.session, 3);

  relay.tick();
  let snapshot = relay.describeRoom(host.code);
  assert.ok(snapshot);
  assert.equal(snapshot.members.find(member => member.username === 'guest')?.online, true, 'right on 30s the seat is still live');

  advance(1_000);
  relay.tick();

  snapshot = relay.describeRoom(host.code);
  assert.ok(snapshot);
  const reservedSeat = snapshot.members.find(member => member.username === 'guest');
  assert.ok(reservedSeat);
  assert.equal(reservedSeat.online, false);
  assert.equal(reservedSeat.virtualIp, guestIp, 'the seat keeps its virtual IP while reserved');
  assert.equal(reservedSeat.reservedUntil, clock + RESERVATION_MS);

  const left = expectMessage(host.transport, 'MEMBER_LEFT');
  assert.equal(left.username, 'guest');
  assert.equal(left.reason, 'timeout');
  assert.equal(left.reserved, true);
  assert.equal(guest.transport.closed?.code, 4000);

  // Back inside the window: same seat, same IP, no new address burned.
  advance(15_000);
  const back = joinRoom(relay, host, 'guest');
  const ok = expectMessage(back.transport, 'JOIN_OK');
  assert.equal(ok.virtualIp, guestIp);
  const rejoined = expectMessage(host.transport, 'MEMBER_JOINED');
  assert.equal(rejoined.resumed, true);
  assert.equal(relay.stats().onlineMembers, 2);
});

test('heartbeat: an abandoned seat is cleaned up after the grace window and its IP is reusable', () => {
  clock = 1_000_000;
  const relay = makeRelay();
  const host = createRoom(relay);
  const guest = joinRoom(relay, host, 'guest');
  const guestIp = expectMessage(guest.transport, 'JOIN_OK').virtualIp;

  // Socket just goes away (nginx timeout, phone sleeps, ...).
  relay.disconnect(guest.session, 'socket_closed');
  assert.equal(relay.stats().onlineMembers, 1);
  let snapshot = relay.describeRoom(host.code);
  assert.ok(snapshot);
  assert.equal(snapshot.members.length, 2, 'the seat is held, not deleted');

  // Host keeps beating so only the guest seat can expire.
  for (let beat = 0; beat < 3; beat += 1) {
    advance(10_000);
    heartbeat(relay, host.session, beat);
  }
  advance(1_000);
  relay.tick();

  snapshot = relay.describeRoom(host.code);
  assert.ok(snapshot);
  assert.equal(snapshot.members.length, 1);
  assert.equal(snapshot.members[0].username, 'host');
  const expired = expectMessage(host.transport, 'MEMBER_LEFT');
  assert.equal(expired.reason, 'expired');
  assert.equal(expired.reserved, false);

  const late = joinRoom(relay, host, 'latecomer');
  assert.equal(expectMessage(late.transport, 'JOIN_OK').virtualIp, guestIp);
});

test('heartbeat: an empty room is dropped from the registry', () => {
  clock = 1_000_000;
  const relay = makeRelay();
  const host = createRoom(relay);
  relay.disconnect(host.session, 'socket_closed');
  relay.tick();
  assert.equal(relay.stats().rooms, 1, 'host seat is still reserved');

  advance(RESERVATION_MS + 1_000);
  relay.tick();
  assert.equal(relay.stats().rooms, 0);
  assert.equal(relay.roomCodes().length, 0);
});

// ---------------------------------------------------------------------------
// P2P signalling
// ---------------------------------------------------------------------------

test('p2p: endpoints are remembered, forwarded, and a failed punch falls back to the relay', () => {
  clock = 1_000_000;
  const relay = makeRelay();
  const host = createRoom(relay);
  const guest = joinRoom(relay, host, 'guest');
  const guestIp = expectMessage(guest.transport, 'JOIN_OK').virtualIp;

  relay.receive(
    host.session,
    JSON.stringify({ type: 'ENDPOINT', endpoint: { host: '198.51.100.7', port: 45678 }, candidates: [{ host: '192.168.1.20', port: 45678 }] }),
  );
  const toGuest = expectMessage(guest.transport, 'PEER_ENDPOINT');
  assert.equal(toGuest.username, 'host');
  assert.equal(toGuest.virtualIp, HOST_VIRTUAL_IP);
  assert.equal(toGuest.endpoint?.host, '198.51.100.7');
  assert.equal(toGuest.endpoint?.port, 45678);
  assert.equal(toGuest.observedHost, '203.0.113.10');
  assert.equal(toGuest.candidates?.length, 1);

  relay.receive(guest.session, JSON.stringify({ type: 'ENDPOINT', endpoint: { host: '198.51.100.9', port: 50000 } }));
  const toHost = expectMessage(host.transport, 'PEER_ENDPOINT');
  assert.equal(toHost.username, 'guest');
  assert.equal(toHost.virtualIp, guestIp);

  // CONNECT reports the peer endpoint so the client can try a direct punch.
  relay.receive(host.session, JSON.stringify({ type: 'CONNECT', targetIp: guestIp }));
  const connectOk = expectMessage(host.transport, 'CONNECT_OK');
  assert.equal(connectOk.targetUsername, 'guest');
  assert.equal(connectOk.targetIp, guestIp);
  assert.equal(connectOk.targetEndpoint?.port, 50000);
  assert.equal(connectOk.mode, 'p2p');

  // Punch fails: the pair is marked relay-only in both directions.
  relay.receive(guest.session, JSON.stringify({ type: 'PUNCH_FAIL', peerIp: HOST_VIRTUAL_IP, reason: 'timeout' }));
  const punchFail = expectMessage(host.transport, 'PUNCH_FAIL');
  assert.equal(punchFail.peerUsername, 'guest');

  relay.receive(host.session, JSON.stringify({ type: 'CONNECT', targetIp: guestIp }));
  const connects = host.transport.messages().filter(message => message.type === 'CONNECT_OK');
  assert.equal(connects.length, 2);
  assert.equal(connects[1].mode, 'relay', 'after a failed punch the relay is the advertised path');

  // Frames keep flowing through the relay in the meantime.
  relay.receive(guest.session, gameFrame(guestIp, BROADCAST_VIRTUAL_IP));
  assert.equal(host.transport.binaries.length, 1);

  relay.receive(host.session, JSON.stringify({ type: 'PUNCH_OK', peerIp: guestIp, rttMs: 24 }));
  assert.equal(expectMessage(guest.transport, 'PUNCH_OK').rttMs, 24);
});

// ---------------------------------------------------------------------------
// Discovery + state sync
// ---------------------------------------------------------------------------

test('scan and sync expose joinable rooms and the current member table', () => {
  clock = 1_000_000;
  const relay = makeRelay();
  const host = createRoom(relay);
  const guest = joinRoom(relay, host, 'guest');
  expectMessage(guest.transport, 'JOIN_OK');

  relay.receive(host.session, JSON.stringify({ type: 'SYNC' }));
  const sync = host.transport.messages().filter(message => message.type === 'SYNC').pop();
  assert.ok(sync && sync.type === 'SYNC');
  assert.equal(sync.roomCode, host.code);
  assert.equal(sync.virtualIp, HOST_VIRTUAL_IP);
  assert.equal(sync.members.length, 2);
  assert.equal(sync.heartbeatIntervalMs, HEARTBEAT_INTERVAL_MS);

  const lurker = connect(relay);
  relay.receive(lurker.session, JSON.stringify({ type: 'SCAN' }));
  const scan = expectMessage(lurker.transport, 'SCAN_RESP');
  assert.equal(scan.rooms.length, 1);
  assert.equal(scan.rooms[0].roomCode, host.code);
  assert.equal(scan.rooms[0].memberCount, 2);
  assert.equal(scan.rooms[0].maxMembers, MAX_ROOM_MEMBERS);
});

test('a control message from a socket outside a room fails cleanly', () => {
  clock = 1_000_000;
  const relay = makeRelay();
  const { transport, session } = connect(relay);
  relay.receive(session, JSON.stringify({ type: 'SYNC' }));
  assert.equal(expectMessage(transport, 'JOIN_FAIL').code, 'not_in_room');
  relay.receive(session, JSON.stringify({ type: 'CONNECT', targetIp: '10.114.0.1' }));
  assert.equal(transport.messages().filter(message => message.type === 'JOIN_FAIL').length, 2);
});

// ---------------------------------------------------------------------------
// Advertise data + version passthrough
// ---------------------------------------------------------------------------

test('random: CREATE with randomHex reports it in SCAN_RESP and SYNC, without it reports empty', () => {
  clock = 1_000_000;
  const relay = makeRelay();
  const randomHex = '0123456789abcdef0123456789abcdef';
  const host = createRoom(relay, 'host', 'pw-host', 8317, randomHex);
  const plain = createRoom(relay, 'host2', 'pw-host2');

  const lurker = connect(relay);
  relay.receive(lurker.session, JSON.stringify({ type: 'SCAN' }));
  const scan = expectMessage(lurker.transport, 'SCAN_RESP');
  assert.equal(scan.rooms.length, 2);

  const withRandom = scan.rooms.find(room => room.roomCode === host.code);
  assert.ok(withRandom);
  assert.equal(withRandom.randomHex, randomHex);
  assert.equal(withRandom.lcVersion, 8317);

  const withoutRandom = scan.rooms.find(room => room.roomCode === plain.code);
  assert.ok(withoutRandom);
  assert.equal(withoutRandom.randomHex, '');
  assert.equal(withoutRandom.lcVersion, 0);

  relay.receive(host.session, JSON.stringify({ type: 'SYNC' }));
  const sync = host.transport.messages().filter(message => message.type === 'SYNC').pop();
  assert.ok(sync && sync.type === 'SYNC');
  assert.equal(sync.randomHex, randomHex);

  // A malformed randomHex is ignored, not a failure.
  const bad = createRoom(relay, 'host3', 'pw-host3', 8317, 'not-hex');
  relay.receive(lurker.session, JSON.stringify({ type: 'SCAN' }));
  const scan2 = expectMessage(lurker.transport, 'SCAN_RESP');
  const badRoom = scan2.rooms.find(room => room.roomCode === bad.code);
  assert.ok(badRoom);
  assert.equal(badRoom.randomHex, '');
});

test('session: CREATE with sessionHex reports it in SCAN_RESP, SYNC and JOIN_OK, without it reports empty', () => {
  clock = 1_000_000;
  const relay = makeRelay();
  const randomHex = '0123456789abcdef0123456789abcdef';
  const sessionHex = 'fedcba9876543210fedcba9876543210';
  const host = createRoom(relay, 'host', 'pw-host', 8317, randomHex, sessionHex);
  const plain = createRoom(relay, 'host2', 'pw-host2');

  const lurker = connect(relay);
  relay.receive(lurker.session, JSON.stringify({ type: 'SCAN' }));
  const scan = expectMessage(lurker.transport, 'SCAN_RESP');
  assert.equal(scan.rooms.length, 2);

  const withSession = scan.rooms.find(room => room.roomCode === host.code);
  assert.ok(withSession);
  assert.equal(withSession.sessionHex, sessionHex);
  assert.equal(withSession.randomHex, randomHex);

  const withoutSession = scan.rooms.find(room => room.roomCode === plain.code);
  assert.ok(withoutSession);
  assert.equal(withoutSession.sessionHex, '');
  assert.equal(withoutSession.randomHex, '');

  relay.receive(host.session, JSON.stringify({ type: 'SYNC' }));
  const sync = host.transport.messages().filter(message => message.type === 'SYNC').pop();
  assert.ok(sync && sync.type === 'SYNC');
  assert.equal(sync.sessionHex, sessionHex);

  // JOIN_OK carries both values, so a guest learns the host session on join.
  const guest = joinRoom(relay, host, 'guest', 'pw-host', 8317);
  const joinOk = expectMessage(guest.transport, 'JOIN_OK');
  assert.equal(joinOk.sessionHex, sessionHex);
  assert.equal(joinOk.randomHex, randomHex);

  // A malformed sessionHex is ignored, not a failure.
  const bad = createRoom(relay, 'host3', 'pw-host3', 8317, randomHex, 'not-hex');
  relay.receive(lurker.session, JSON.stringify({ type: 'SCAN' }));
  const scan2 = expectMessage(lurker.transport, 'SCAN_RESP');
  const badRoom = scan2.rooms.find(room => room.roomCode === bad.code);
  assert.ok(badRoom);
  assert.equal(badRoom.sessionHex, '');
  assert.equal(badRoom.randomHex, randomHex);
});

test('adv: CREATE with lcVersion reports it in SCAN_RESP, without it reports 0', () => {
  clock = 1_000_000;
  const relay = makeRelay();
  const host = createRoom(relay, 'host', 'pw-host', 8317);
  const plain = createRoom(relay, 'host2', 'pw-host2');

  const lurker = connect(relay);
  relay.receive(lurker.session, JSON.stringify({ type: 'SCAN' }));
  const scan = expectMessage(lurker.transport, 'SCAN_RESP');
  assert.equal(scan.rooms.length, 2);

  const withVersion = scan.rooms.find(room => room.roomCode === host.code);
  assert.ok(withVersion);
  assert.equal(withVersion.lcVersion, 8317);
  assert.equal(withVersion.hostAdvHex, '');

  const withoutVersion = scan.rooms.find(room => room.roomCode === plain.code);
  assert.ok(withoutVersion);
  assert.equal(withoutVersion.lcVersion, 0);
  assert.equal(withoutVersion.hostAdvHex, '');
});

test('lcVersion: JOIN with lcVersion reports it in MEMBER_JOINED and SYNC, without it reports 0', () => {
  clock = 1_000_000;
  const relay = makeRelay();
  const host = createRoom(relay, 'host', 'pw-host', 8317);
  const guest = joinRoom(relay, host, 'guest', undefined, 8317);

  const ok = expectMessage(guest.transport, 'JOIN_OK');
  assert.equal(ok.members.length, 2);
  const hostInJoinOk = ok.members.find(member => member.username === 'host');
  assert.ok(hostInJoinOk);
  assert.equal(hostInJoinOk.lcVersion, 8317);
  const guestInJoinOk = ok.members.find(member => member.username === 'guest');
  assert.ok(guestInJoinOk);
  assert.equal(guestInJoinOk.lcVersion, 8317);

  const joined = expectMessage(host.transport, 'MEMBER_JOINED');
  assert.equal(joined.member.username, 'guest');
  assert.equal(joined.member.lcVersion, 8317);

  relay.receive(host.session, JSON.stringify({ type: 'SYNC' }));
  const sync = host.transport.messages().filter(message => message.type === 'SYNC').pop();
  assert.ok(sync && sync.type === 'SYNC');
  assert.equal(sync.members.length, 2);
  assert.equal(sync.members[0].lcVersion, 8317);
  assert.equal(sync.members[1].lcVersion, 8317);

  // A guest that joins without lcVersion reports 0.
  const host2 = createRoom(relay, 'host2', 'pw-host2', 8317);
  const plain = joinRoom(relay, host2, 'guest2');
  const ok2 = expectMessage(plain.transport, 'JOIN_OK');
  const plainGuest = ok2.members.find(member => member.username === 'guest2');
  assert.ok(plainGuest);
  assert.equal(plainGuest.lcVersion, 0);
});

test('adv: host ADV shows as hostAdvHex in SCAN_RESP and advHex in SYNC; guest ADV does not touch hostAdvHex', () => {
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
  assert.equal(scan.rooms.length, 1);
  assert.equal(scan.rooms[0].hostAdvHex, hostAdv);
  assert.equal(scan.rooms[0].lcVersion, 8317);

  relay.receive(host.session, JSON.stringify({ type: 'SYNC' }));
  let sync = host.transport.messages().filter(message => message.type === 'SYNC').pop();
  assert.ok(sync && sync.type === 'SYNC');
  assert.equal(sync.members.length, 2);
  assert.equal(sync.members[0].username, 'host');
  assert.equal(sync.members[0].advHex, hostAdv);
  assert.equal(sync.members[1].username, 'guest');
  assert.equal(sync.members[1].advHex, '');

  // The guest's own ADV lands on the guest's member record, never the host's.
  relay.receive(guest.session, JSON.stringify({ type: 'ADV', dataHex: guestAdv }));

  relay.receive(lurker.session, JSON.stringify({ type: 'SCAN' }));
  scan = expectMessage(lurker.transport, 'SCAN_RESP');
  assert.equal(scan.rooms[0].hostAdvHex, hostAdv, 'guest ADV must not change hostAdvHex');

  relay.receive(guest.session, JSON.stringify({ type: 'SYNC' }));
  sync = guest.transport.messages().filter(message => message.type === 'SYNC').pop();
  assert.ok(sync && sync.type === 'SYNC');
  assert.equal(sync.members[0].advHex, hostAdv);
  assert.equal(sync.members[1].advHex, guestAdv);

  // Uppercase hex is accepted and stored lowercase.
  relay.receive(host.session, JSON.stringify({ type: 'ADV', dataHex: 'AB'.repeat(10) }));
  relay.receive(host.session, JSON.stringify({ type: 'SYNC' }));
  sync = host.transport.messages().filter(message => message.type === 'SYNC').pop();
  assert.ok(sync && sync.type === 'SYNC');
  assert.equal(sync.members[0].advHex, 'ab'.repeat(10));
});

test('adv: host ADV pushes a SYNC to the guest with the new advHex, no SYNC request needed', () => {
  clock = 1_000_000;
  const relay = makeRelay();
  const host = createRoom(relay, 'host', 'pw-host', 8317);
  const guest = joinRoom(relay, host, 'guest');
  expectMessage(guest.transport, 'JOIN_OK');

  // The guest has asked for no SYNC yet: nothing pushed so far.
  assert.equal(guest.transport.messages().filter(message => message.type === 'SYNC').length, 0);

  const hostAdv = 'ab'.repeat(372);
  relay.receive(host.session, JSON.stringify({ type: 'ADV', dataHex: hostAdv }));

  // The guest gets a pushed SYNC carrying the host's new adv, unasked.
  const pushed = guest.transport.messages().filter(message => message.type === 'SYNC');
  assert.equal(pushed.length, 1, 'one pushed SYNC must reach the guest after host ADV');
  assert.ok(pushed[0] && pushed[0].type === 'SYNC');
  assert.equal(pushed[0].members.length, 2);
  assert.equal(pushed[0].members[0].username, 'host');
  assert.equal(pushed[0].members[0].advHex, hostAdv);

  // The sender itself is not pushed its own SYNC.
  assert.equal(host.transport.messages().filter(message => message.type === 'SYNC').length, 0);

  // A second ADV (the lobby -> confirmation re-advertise) pushes again
  // with the updated payload: the guest's view tracks every change.
  const hostAdv2 = 'ef'.repeat(372);
  relay.receive(host.session, JSON.stringify({ type: 'ADV', dataHex: hostAdv2 }));
  const pushed2 = guest.transport.messages().filter(message => message.type === 'SYNC');
  assert.equal(pushed2.length, 2);
  assert.equal(pushed2[1].members[0].advHex, hostAdv2);

  // An invalid ADV pushes nothing.
  relay.receive(host.session, JSON.stringify({ type: 'ADV', dataHex: 'abc' }));
  assert.equal(guest.transport.messages().filter(message => message.type === 'SYNC').length, 2);
});

test('adv: invalid ADV messages are ignored silently, no failure reply, no crash', () => {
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
  for (const raw of invalid) relay.receive(host.session, raw);

  assert.equal(
    host.transport.messages().filter(message => message.type === 'JOIN_FAIL').length,
    failsBefore,
    'invalid ADV must not produce a failure reply',
  );

  // ADV from a socket outside any room is ignored the same way.
  const lurker = connect(relay);
  relay.receive(lurker.session, JSON.stringify({ type: 'ADV', dataHex: 'ab'.repeat(10) }));
  assert.equal(
    lurker.transport.messages().filter(message => message.type === 'JOIN_FAIL').length,
    0,
  );

  // Nothing stuck: the room still reports no host advertise data.
  relay.receive(lurker.session, JSON.stringify({ type: 'SCAN' }));
  const scan = expectMessage(lurker.transport, 'SCAN_RESP');
  assert.equal(scan.rooms[0].hostAdvHex, '');

  // And a valid ADV afterwards still lands.
  const good = 'ab'.repeat(372);
  relay.receive(host.session, JSON.stringify({ type: 'ADV', dataHex: good }));
  relay.receive(lurker.session, JSON.stringify({ type: 'SCAN' }));
  const scan2 = expectMessage(lurker.transport, 'SCAN_RESP');
  assert.equal(scan2.rooms[0].hostAdvHex, good);
});
