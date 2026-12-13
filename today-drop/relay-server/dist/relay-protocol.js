"use strict";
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
Object.defineProperty(exports, "__esModule", { value: true });
exports.SERVER_MESSAGE_TYPES = exports.CLIENT_MESSAGE_TYPES = exports.RelayProtocolError = exports.MAX_ADV_HEX_CHARS = exports.MAX_ROOM_NAME_LENGTH = exports.MAX_USERNAME_LENGTH = exports.MAX_ROOMS = exports.MAX_CONTROL_MESSAGE_BYTES = exports.ROOM_CODE_ALPHABET = exports.ROOM_CODE_LENGTH = exports.CHALLENGE_TTL_MS = exports.CHALLENGE_BYTES = exports.RESERVATION_MS = exports.HEARTBEAT_TIMEOUT_MS = exports.HEARTBEAT_INTERVAL_MS = exports.FRAME_PROTOCOL_UDP = exports.FRAME_TYPE_DATA = exports.MAX_FRAME_BYTES = exports.FRAME_HEADER_BYTES = exports.MAX_UDP_PAYLOAD_BYTES = exports.GAME_DATA_PORT = exports.BROADCAST_VIRTUAL_IP = exports.HOST_VIRTUAL_IP = exports.MAX_ROOM_MEMBERS = exports.VIRTUAL_IP_MAX_INDEX = exports.VIRTUAL_IP_MIN_INDEX = exports.VIRTUAL_SUBNET_PREFIX = exports.NX2A_LAN_PATH = void 0;
exports.parseIpv4 = parseIpv4;
exports.ipv4ToBuffer = ipv4ToBuffer;
exports.bufferToIpv4 = bufferToIpv4;
exports.virtualIpAt = virtualIpAt;
exports.virtualIpOctet = virtualIpOctet;
exports.isRelayVirtualIp = isRelayVirtualIp;
exports.isBroadcastIp = isBroadcastIp;
exports.encodeFrame = encodeFrame;
exports.decodeFrame = decodeFrame;
exports.looksLikeControlMessage = looksLikeControlMessage;
exports.decodeIncoming = decodeIncoming;
exports.serializeMessage = serializeMessage;
exports.normalizeUsername = normalizeUsername;
exports.isSha1Hex = isSha1Hex;
exports.normalizeSha1Hex = normalizeSha1Hex;
exports.isAdvHex = isAdvHex;
exports.isRandomHex = isRandomHex;
exports.normalizeAdvHex = normalizeAdvHex;
exports.isRoomCode = isRoomCode;
exports.normalizeRoomCode = normalizeRoomCode;
exports.parsePeerEndpoint = parsePeerEndpoint;
exports.parseClientMessage = parseClientMessage;
exports.encodeChallenge = encodeChallenge;
exports.decodeChallenge = decodeChallenge;
exports.createChallenge = createChallenge;
exports.hashPassword = hashPassword;
exports.computeProof = computeProof;
exports.computeProofForPassword = computeProofForPassword;
exports.verifyProof = verifyProof;
exports.buildJoinResponse = buildJoinResponse;
exports.generateRoomCode = generateRoomCode;
const node_crypto_1 = require("node:crypto");
// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------
/** WebSocket path the relay listens on (shares the gateway's HTTPS port). */
exports.NX2A_LAN_PATH = '/nx2a-lan';
/** Virtual subnet handed out per room: 10.114.0.1 - 10.114.0.8. */
exports.VIRTUAL_SUBNET_PREFIX = '10.114.0.';
exports.VIRTUAL_IP_MIN_INDEX = 1;
exports.VIRTUAL_IP_MAX_INDEX = 8;
/** One address per player, so a room seats eight. */
exports.MAX_ROOM_MEMBERS = exports.VIRTUAL_IP_MAX_INDEX - exports.VIRTUAL_IP_MIN_INDEX + 1;
/** The room creator always gets the first address. */
exports.HOST_VIRTUAL_IP = '10.114.0.1';
/** Destination that fans a frame out to every member of the room. */
exports.BROADCAST_VIRTUAL_IP = '10.114.255.255';
/** Game UDP port (both sides listen here in local-play mode). */
exports.GAME_DATA_PORT = 12345;
/** Largest UDP payload the game produces; anything bigger is dropped. */
exports.MAX_UDP_PAYLOAD_BYTES = 1472;
exports.FRAME_HEADER_BYTES = 14;
exports.MAX_FRAME_BYTES = exports.FRAME_HEADER_BYTES + exports.MAX_UDP_PAYLOAD_BYTES;
exports.FRAME_TYPE_DATA = 0x01;
exports.FRAME_PROTOCOL_UDP = 0x11;
/** Clients send HEARTBEAT every 10s; silence for 30s marks the seat lost. */
exports.HEARTBEAT_INTERVAL_MS = 10_000;
exports.HEARTBEAT_TIMEOUT_MS = exports.HEARTBEAT_INTERVAL_MS * 3;
/** A lost seat (virtual IP + room slot) stays reserved this long for a rejoin. */
exports.RESERVATION_MS = 30_000;
exports.CHALLENGE_BYTES = 64;
exports.CHALLENGE_TTL_MS = 30_000;
exports.ROOM_CODE_LENGTH = 6;
/** No 0/O/1/I/L so codes survive being read out loud. */
exports.ROOM_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
exports.MAX_CONTROL_MESSAGE_BYTES = 8 * 1024;
exports.MAX_ROOMS = 64;
exports.MAX_USERNAME_LENGTH = 24;
exports.MAX_ROOM_NAME_LENGTH = 32;
/** Advertise data (LDN SetAdvertiseData payload, at most 384 bytes) as hex. */
exports.MAX_ADV_HEX_CHARS = 768;
// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------
class RelayProtocolError extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.name = 'RelayProtocolError';
        this.code = code;
    }
}
exports.RelayProtocolError = RelayProtocolError;
// ---------------------------------------------------------------------------
// IPv4 / virtual-IP helpers
// ---------------------------------------------------------------------------
function parseIpv4(value) {
    const parts = value.split('.');
    if (parts.length !== 4)
        return null;
    const octets = [];
    for (const part of parts) {
        if (!/^\d{1,3}$/.test(part))
            return null;
        const n = Number(part);
        if (n > 255)
            return null;
        octets.push(n);
    }
    return octets;
}
function ipv4ToBuffer(value) {
    const octets = parseIpv4(value);
    if (!octets)
        throw new RelayProtocolError('bad_ip', `not an IPv4 address: ${value}`);
    return Buffer.from(octets);
}
function bufferToIpv4(buf, offset = 0) {
    if (buf.length < offset + 4)
        throw new RelayProtocolError('bad_ip', 'buffer too short for an IPv4 address');
    return `${buf[offset]}.${buf[offset + 1]}.${buf[offset + 2]}.${buf[offset + 3]}`;
}
/** Index 1..8 -> 10.114.0.1 .. 10.114.0.8. */
function virtualIpAt(index) {
    if (!Number.isInteger(index) || index < exports.VIRTUAL_IP_MIN_INDEX || index > exports.VIRTUAL_IP_MAX_INDEX) {
        throw new RangeError(`virtual IP index out of range: ${index}`);
    }
    return `${exports.VIRTUAL_SUBNET_PREFIX}${index}`;
}
/** 10.114.0.N -> N, or null when the address is outside the relay range. */
function virtualIpOctet(ip) {
    if (!ip.startsWith(exports.VIRTUAL_SUBNET_PREFIX))
        return null;
    const rest = ip.slice(exports.VIRTUAL_SUBNET_PREFIX.length);
    if (!/^\d{1,3}$/.test(rest))
        return null;
    const n = Number(rest);
    return n >= exports.VIRTUAL_IP_MIN_INDEX && n <= exports.VIRTUAL_IP_MAX_INDEX ? n : null;
}
function isRelayVirtualIp(ip) {
    return virtualIpOctet(ip) !== null;
}
function isBroadcastIp(ip) {
    return ip === exports.BROADCAST_VIRTUAL_IP;
}
function assertPort(port, field) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new RelayProtocolError('bad_port', `${field} is not a valid UDP port: ${port}`);
    }
}
function encodeFrame(header, payload = Buffer.alloc(0)) {
    if (payload.length > exports.MAX_UDP_PAYLOAD_BYTES) {
        throw new RelayProtocolError('payload_too_large', `payload is ${payload.length} bytes, max is ${exports.MAX_UDP_PAYLOAD_BYTES}`);
    }
    assertPort(header.sourcePort, 'sourcePort');
    assertPort(header.destinationPort, 'destinationPort');
    const frame = Buffer.alloc(exports.FRAME_HEADER_BYTES + payload.length);
    frame[0] = header.type & 0xff;
    frame[1] = header.protocol & 0xff;
    ipv4ToBuffer(header.sourceIp).copy(frame, 2);
    ipv4ToBuffer(header.destinationIp).copy(frame, 6);
    frame.writeUInt16BE(header.sourcePort, 10);
    frame.writeUInt16BE(header.destinationPort, 12);
    payload.copy(frame, exports.FRAME_HEADER_BYTES);
    return frame;
}
function decodeFrame(raw) {
    if (raw.length < exports.FRAME_HEADER_BYTES) {
        throw new RelayProtocolError('short_frame', `frame is ${raw.length} bytes, header alone needs ${exports.FRAME_HEADER_BYTES}`);
    }
    return {
        type: raw[0],
        protocol: raw[1],
        sourceIp: bufferToIpv4(raw, 2),
        destinationIp: bufferToIpv4(raw, 6),
        sourcePort: raw.readUInt16BE(10),
        destinationPort: raw.readUInt16BE(12),
        payload: raw.subarray(exports.FRAME_HEADER_BYTES),
    };
}
function looksLikeControlMessage(raw) {
    return raw.length > 0 && raw[0] === 0x7b; // "{"
}
/** Classify one WebSocket message, whichever frame type the transport used. */
function decodeIncoming(data) {
    if (typeof data === 'string')
        return { kind: 'control', text: data };
    if (looksLikeControlMessage(data))
        return { kind: 'control', text: data.toString('utf8') };
    return { kind: 'frame', frame: decodeFrame(data) };
}
exports.CLIENT_MESSAGE_TYPES = [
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
exports.SERVER_MESSAGE_TYPES = [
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
function serializeMessage(msg) {
    return JSON.stringify(msg);
}
// ---------------------------------------------------------------------------
// Control message parsing (server side: defensive, throws on bad input)
// ---------------------------------------------------------------------------
function readString(obj, key, maxLength, required) {
    const value = obj[key];
    if (value === undefined || value === null) {
        if (required)
            throw new RelayProtocolError('bad_message', `missing field: ${key}`);
        return undefined;
    }
    if (typeof value !== 'string')
        throw new RelayProtocolError('bad_message', `field ${key} must be a string`);
    if (value.length > maxLength)
        throw new RelayProtocolError('bad_message', `field ${key} is longer than ${maxLength}`);
    return value;
}
function readNumber(obj, key, min, max, required) {
    const value = obj[key];
    if (value === undefined || value === null) {
        if (required)
            throw new RelayProtocolError('bad_message', `missing field: ${key}`);
        return undefined;
    }
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new RelayProtocolError('bad_message', `field ${key} must be a number`);
    }
    if (value < min || value > max)
        throw new RelayProtocolError('bad_message', `field ${key} is out of range`);
    return value;
}
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
function normalizeUsername(value) {
    const name = value.trim();
    if (name.length === 0 || name.length > exports.MAX_USERNAME_LENGTH) {
        throw new RelayProtocolError('bad_username', `username must be 1-${exports.MAX_USERNAME_LENGTH} characters`);
    }
    if (CONTROL_CHARS.test(name))
        throw new RelayProtocolError('bad_username', 'username contains control characters');
    return name;
}
function isSha1Hex(value) {
    return /^[0-9a-f]{40}$/.test(value);
}
function normalizeSha1Hex(value) {
    const lower = value.toLowerCase();
    if (!isSha1Hex(lower))
        throw new RelayProtocolError('bad_hash', 'expected 40 hex characters');
    return lower;
}
/** Advertise payload as hex: even length, at most MAX_ADV_HEX_CHARS chars. */
function isAdvHex(value) {
    return value.length <= exports.MAX_ADV_HEX_CHARS && value.length % 2 === 0 && /^[0-9a-f]*$/i.test(value);
}
/** LDN random bytes as hex: exactly 32 lowercase hex chars (16 bytes). */
function isRandomHex(value) {
    return /^[0-9a-f]{32}$/.test(value);
}
/** Lowercase a valid advertise hex string, or null when it is not one. */
function normalizeAdvHex(value) {
    if (!isAdvHex(value))
        return null;
    return value.toLowerCase();
}
function isRoomCode(value) {
    return new RegExp(`^[A-Z0-9]{${exports.ROOM_CODE_LENGTH}}$`).test(value);
}
function normalizeRoomCode(value) {
    return value.trim().toUpperCase();
}
function parsePeerEndpoint(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new RelayProtocolError('bad_endpoint', 'endpoint must be an object');
    }
    const obj = value;
    const host = readString(obj, 'host', 64, true);
    if (!/^[A-Za-z0-9.\-:]{1,64}$/.test(host))
        throw new RelayProtocolError('bad_endpoint', 'endpoint host looks invalid');
    const port = readNumber(obj, 'port', 1, 65535, true);
    if (!Number.isInteger(port))
        throw new RelayProtocolError('bad_endpoint', 'endpoint port must be an integer');
    const endpoint = { host, port };
    const family = readString(obj, 'family', 8, false);
    if (family === 'ipv4' || family === 'ipv6')
        endpoint.family = family;
    const natType = readString(obj, 'natType', 32, false);
    if (natType)
        endpoint.natType = natType;
    return endpoint;
}
function parseClientMessage(text) {
    if (text.length > exports.MAX_CONTROL_MESSAGE_BYTES) {
        throw new RelayProtocolError('message_too_large', `control message exceeds ${exports.MAX_CONTROL_MESSAGE_BYTES} bytes`);
    }
    let raw;
    try {
        raw = JSON.parse(text);
    }
    catch {
        throw new RelayProtocolError('bad_json', 'control message is not valid JSON');
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new RelayProtocolError('bad_message', 'control message must be a JSON object');
    }
    const obj = raw;
    const type = obj.type;
    if (typeof type !== 'string')
        throw new RelayProtocolError('bad_message', 'control message needs a string type');
    switch (type) {
        case 'CREATE': {
            const msg = {
                type: 'CREATE',
                username: normalizeUsername(readString(obj, 'username', exports.MAX_USERNAME_LENGTH, true)),
                passwordHash: normalizeSha1Hex(readString(obj, 'passwordHash', 40, true)),
                challenge: readString(obj, 'challenge', 512, true),
            };
            const roomName = readString(obj, 'roomName', exports.MAX_ROOM_NAME_LENGTH, false);
            if (roomName !== undefined)
                msg.roomName = roomName.trim();
            const lcVersion = readNumber(obj, 'lcVersion', 0, 0x7fffffff, false);
            if (lcVersion !== undefined)
                msg.lcVersion = Math.floor(lcVersion);
            const randomHex = readString(obj, 'randomHex', 32, false);
            if (randomHex !== undefined && isRandomHex(randomHex.toLowerCase()))
                msg.randomHex = randomHex.toLowerCase();
            const sessionHex = readString(obj, 'sessionHex', 32, false);
            if (sessionHex !== undefined && isRandomHex(sessionHex.toLowerCase()))
                msg.sessionHex = sessionHex.toLowerCase();
            return msg;
        }
        case 'JOIN': {
            const roomCode = normalizeRoomCode(readString(obj, 'roomCode', 16, true));
            if (!isRoomCode(roomCode))
                throw new RelayProtocolError('bad_message', `room code must be ${exports.ROOM_CODE_LENGTH} characters`);
            const msg = {
                type: 'JOIN',
                roomCode,
                username: normalizeUsername(readString(obj, 'username', exports.MAX_USERNAME_LENGTH, true)),
                proof: normalizeSha1Hex(readString(obj, 'proof', 40, true)),
            };
            const challenge = readString(obj, 'challenge', 512, false);
            if (challenge !== undefined)
                msg.challenge = challenge;
            const lcVersion = readNumber(obj, 'lcVersion', 0, 0x7fffffff, false);
            if (lcVersion !== undefined)
                msg.lcVersion = Math.floor(lcVersion);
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
            const msg = { type: 'CONNECT' };
            const targetIp = readString(obj, 'targetIp', 64, false);
            if (targetIp)
                msg.targetIp = targetIp;
            const targetUsername = readString(obj, 'targetUsername', exports.MAX_USERNAME_LENGTH, false);
            if (targetUsername)
                msg.targetUsername = targetUsername.trim();
            if (!msg.targetIp && !msg.targetUsername) {
                throw new RelayProtocolError('bad_message', 'CONNECT needs targetIp or targetUsername');
            }
            return msg;
        }
        case 'SYNC':
            return { type: 'SYNC', lastSeq: readNumber(obj, 'lastSeq', 0, Number.MAX_SAFE_INTEGER, false) };
        case 'ENDPOINT': {
            const msg = {
                type: 'ENDPOINT',
                endpoint: parsePeerEndpoint(obj.endpoint),
            };
            if (obj.candidates !== undefined) {
                if (!Array.isArray(obj.candidates))
                    throw new RelayProtocolError('bad_endpoint', 'candidates must be an array');
                if (obj.candidates.length > 8)
                    throw new RelayProtocolError('bad_endpoint', 'too many candidates');
                msg.candidates = obj.candidates.map(parsePeerEndpoint);
            }
            return msg;
        }
        case 'PUNCH_OK': {
            const msg = { type: 'PUNCH_OK' };
            const peerUsername = readString(obj, 'peerUsername', exports.MAX_USERNAME_LENGTH, false);
            if (peerUsername)
                msg.peerUsername = peerUsername.trim();
            const peerIp = readString(obj, 'peerIp', 64, false);
            if (peerIp)
                msg.peerIp = peerIp;
            const rttMs = readNumber(obj, 'rttMs', 0, 60_000, false);
            if (rttMs !== undefined)
                msg.rttMs = rttMs;
            const mode = readString(obj, 'mode', 16, false);
            if (mode === 'p2p' || mode === 'relay')
                msg.mode = mode;
            return msg;
        }
        case 'PUNCH_FAIL': {
            const msg = { type: 'PUNCH_FAIL' };
            const peerUsername = readString(obj, 'peerUsername', exports.MAX_USERNAME_LENGTH, false);
            if (peerUsername)
                msg.peerUsername = peerUsername.trim();
            const peerIp = readString(obj, 'peerIp', 64, false);
            if (peerIp)
                msg.peerIp = peerIp;
            const reason = readString(obj, 'reason', 64, false);
            if (reason)
                msg.reason = reason;
            return msg;
        }
        case 'ADV': {
            // Deliberately lenient: a malformed ADV must be ignored by the
            // handler, never answered with a failure. Only a string is kept.
            const msg = { type: 'ADV' };
            if (typeof obj.dataHex === 'string')
                msg.dataHex = obj.dataHex;
            return msg;
        }
        default:
            throw new RelayProtocolError('unknown_type', `unsupported control message type: ${type}`);
    }
}
// ---------------------------------------------------------------------------
// Challenge / response authentication
// ---------------------------------------------------------------------------
function encodeChallenge(bytes) {
    return bytes.toString('base64');
}
function decodeChallenge(challenge) {
    const bytes = Buffer.from(challenge, 'base64');
    if (bytes.length !== exports.CHALLENGE_BYTES) {
        throw new RelayProtocolError('bad_challenge', `challenge must decode to ${exports.CHALLENGE_BYTES} bytes`);
    }
    return bytes;
}
function createChallenge(random = node_crypto_1.randomBytes) {
    return encodeChallenge(random(exports.CHALLENGE_BYTES));
}
/** sha1(password) as hex: what the host sends on CREATE and the server stores. */
function hashPassword(password) {
    if (password.length === 0)
        throw new RelayProtocolError('bad_password', 'room password must not be empty');
    return (0, node_crypto_1.createHash)('sha1').update(password, 'utf8').digest('hex');
}
/** proof = sha1( sha1(password)_raw || challenge_bytes ), hex. */
function computeProof(passwordHashHex, challenge) {
    const inner = Buffer.from(normalizeSha1Hex(passwordHashHex), 'hex');
    const outer = (0, node_crypto_1.createHash)('sha1').update(inner).update(decodeChallenge(challenge)).digest();
    return outer.toString('hex');
}
function computeProofForPassword(password, challenge) {
    return computeProof(hashPassword(password), challenge);
}
/** Constant-time check of a client proof against the room's stored hash. */
function verifyProof(proofHex, passwordHashHex, challenge) {
    let expected;
    try {
        expected = computeProof(passwordHashHex, challenge);
    }
    catch {
        return false;
    }
    const given = Buffer.from(proofHex.toLowerCase(), 'utf8');
    const want = Buffer.from(expected, 'utf8');
    if (given.length !== want.length)
        return false;
    return (0, node_crypto_1.timingSafeEqual)(given, want);
}
/**
 * Client-side helper: the "sha1(sha1(password)+challenge)+username" answer,
 * split into two JSON fields so a username can never be cut in half.
 */
function buildJoinResponse(username, password, challenge) {
    return { username: normalizeUsername(username), proof: computeProofForPassword(password, challenge) };
}
// ---------------------------------------------------------------------------
// Room codes
// ---------------------------------------------------------------------------
function generateRoomCode(random = node_crypto_1.randomBytes) {
    let code = '';
    while (code.length < exports.ROOM_CODE_LENGTH) {
        for (const byte of random(exports.ROOM_CODE_LENGTH * 2)) {
            // Rejection sampling keeps the code uniform over the alphabet.
            if (byte >= 256 - (256 % exports.ROOM_CODE_ALPHABET.length))
                continue;
            code += exports.ROOM_CODE_ALPHABET[byte % exports.ROOM_CODE_ALPHABET.length];
            if (code.length === exports.ROOM_CODE_LENGTH)
                break;
        }
    }
    return code;
}
