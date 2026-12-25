'use strict';

const crypto = require('node:crypto');
const { hashPassword, verifyPassword } = require('./core');

const TOTP_STEP = 30;
const TOTP_DIGITS = 6;
const TOTP_WINDOW = 1;
const RECOVERY_COUNT = 8;
const CHALLENGE_TTL_MS = 2 * 60 * 1000;
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function fail(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

function b64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

function fromB64url(value) {
  if (typeof value !== 'string' || !value || value.length > 8192) throw fail('Invalid binary payload.');
  return Buffer.from(value, 'base64url');
}

function encodeBase32(buf) {
  const bytes = Buffer.from(buf);
  let bits = 0, value = 0, out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

function decodeBase32(input) {
  const text = String(input || '').toUpperCase().replace(/=+$/g, '').replace(/\s+/g, '');
  if (!text || /[^A-Z2-7]/.test(text)) throw fail('Invalid authenticator secret.');
  let bits = 0, value = 0;
  const out = [];
  for (const ch of text) {
    value = (value << 5) | BASE32.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function hotp(secret, counter, digits = TOTP_DIGITS) {
  const key = Buffer.isBuffer(secret) ? secret : decodeBase32(secret);
  const buf = Buffer.alloc(8);
  buf.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
  buf.writeUInt32BE(counter >>> 0, 4);
  const hmac = crypto.createHmac('sha1', key).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const bin = ((hmac[offset] & 0x7f) << 24) | (hmac[offset + 1] << 16) | (hmac[offset + 2] << 8) | hmac[offset + 3];
  const mod = 10 ** digits;
  return String(bin % mod).padStart(digits, '0');
}

function totp(secret, { time = Date.now(), step = TOTP_STEP, digits = TOTP_DIGITS } = {}) {
  return hotp(secret, Math.floor(time / 1000 / step), digits);
}

function verifyTotpCounter(secret, code, { time = Date.now(), step = TOTP_STEP, digits = TOTP_DIGITS, window = TOTP_WINDOW } = {}) {
  if (typeof code !== 'string' || !new RegExp(`^\\d{${digits}}$`).test(code.trim())) return null;
  const token = code.trim();
  const counter = Math.floor(time / 1000 / step);
  for (let i = -window; i <= window; i++) {
    const expected = hotp(secret, counter + i, digits);
    const a = Buffer.from(expected);
    const b = Buffer.from(token);
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) return counter + i;
  }
  return null;
}

function verifyTotp(secret, code, options) {
  return verifyTotpCounter(secret, code, options) !== null;
}

function generateTotpSecret() {
  return encodeBase32(crypto.randomBytes(20));
}

function otpauthUri(secret, { issuer = 'SteamFarmer' } = {}) {
  return `otpauth://totp/${encodeURIComponent(issuer)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}`;
}

function generateRecoveryCodes(count = RECOVERY_COUNT) {
  return Array.from({ length: count }, () => crypto.randomBytes(5).toString('hex').slice(0, 10).toUpperCase().replace(/(.{5})/, '$1-'));
}

function normalizeRecoveryCode(code) {
  return String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function hashRecoveryCodes(codes) {
  return codes.map(code => ({ ...hashPassword(normalizeRecoveryCode(code)), used: false }));
}

function consumeRecoveryCode(records, code) {
  const normalized = normalizeRecoveryCode(code);
  if (normalized.length < 8 || normalized.length > 64 || !Array.isArray(records)) return { ok: false, records };
  let matched = -1;
  for (let i = 0; i < records.length; i++) {
    if (!records[i]?.used && verifyPassword(normalized, records[i])) matched = i;
  }
  if (matched < 0) return { ok: false, records };
  const next = records.map((item, i) => i === matched ? { ...item, used: true } : item);
  return { ok: true, records: next };
}

function verifyRecoveryKey(code, expected) {
  if (!expected || typeof expected !== 'string') return false;
  const a = Buffer.from(normalizeRecoveryCode(code));
  const b = Buffer.from(normalizeRecoveryCode(expected));
  if (!a.length || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function cborEncode(value) {
  if (value === false) return Buffer.from([0xf4]);
  if (value === true) return Buffer.from([0xf5]);
  if (value === null) return Buffer.from([0xf6]);
  if (typeof value === 'number' && Number.isInteger(value)) {
    if (value >= 0) return encodeCborHead(0, value);
    return encodeCborHead(1, -1 - value);
  }
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    const buf = Buffer.from(value);
    return Buffer.concat([encodeCborHead(2, buf.length), buf]);
  }
  if (typeof value === 'string') {
    const buf = Buffer.from(value, 'utf8');
    return Buffer.concat([encodeCborHead(3, buf.length), buf]);
  }
  if (Array.isArray(value)) {
    return Buffer.concat([encodeCborHead(4, value.length), ...value.map(cborEncode)]);
  }
  if (value instanceof Map) {
    const parts = [encodeCborHead(5, value.size)];
    for (const [k, v] of value) parts.push(cborEncode(k), cborEncode(v));
    return Buffer.concat(parts);
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value);
    const parts = [encodeCborHead(5, entries.length)];
    for (const [k, v] of entries) parts.push(cborEncode(k), cborEncode(v));
    return Buffer.concat(parts);
  }
  throw fail('Unsupported CBOR value.');
}

function encodeCborHead(major, length) {
  if (length < 24) return Buffer.from([(major << 5) | length]);
  if (length < 256) return Buffer.from([(major << 5) | 24, length]);
  if (length < 65536) {
    const buf = Buffer.alloc(3);
    buf[0] = (major << 5) | 25;
    buf.writeUInt16BE(length, 1);
    return buf;
  }
  const buf = Buffer.alloc(5);
  buf[0] = (major << 5) | 26;
  buf.writeUInt32BE(length, 1);
  return buf;
}

function cborDecode(input) {
  const buf = Buffer.from(input);
  const state = { buf, offset: 0 };
  const value = readCbor(state);
  return value;
}

function readCbor(state) {
  if (state.offset >= state.buf.length) throw fail('Truncated CBOR.');
  const first = state.buf[state.offset++];
  const major = first >> 5;
  const additional = first & 31;
  if (major === 7) {
    if (additional === 20) return false;
    if (additional === 21) return true;
    if (additional === 22) return null;
    throw fail('Unsupported CBOR simple value.');
  }
  const length = readCborLength(state, additional);
  if (major === 0) return length;
  if (major === 1) return -1 - length;
  if (major === 2) return readCborBytes(state, length);
  if (major === 3) return readCborBytes(state, length).toString('utf8');
  if (major === 4) {
    const arr = [];
    for (let i = 0; i < length; i++) arr.push(readCbor(state));
    return arr;
  }
  if (major === 5) {
    const map = new Map();
    for (let i = 0; i < length; i++) map.set(readCbor(state), readCbor(state));
    return map;
  }
  throw fail('Unsupported CBOR type.');
}

function readCborLength(state, additional) {
  if (additional < 24) return additional;
  if (additional === 24) return readCborBytes(state, 1)[0];
  if (additional === 25) return readCborBytes(state, 2).readUInt16BE(0);
  if (additional === 26) return readCborBytes(state, 4).readUInt32BE(0);
  throw fail('Unsupported CBOR length.');
}

function readCborBytes(state, length) {
  if (length < 0 || state.offset + length > state.buf.length) throw fail('Truncated CBOR payload.');
  const slice = state.buf.subarray(state.offset, state.offset + length);
  state.offset += length;
  return Buffer.from(slice);
}

function coseToJwk(cose) {
  const map = cose instanceof Map ? cose : cborDecode(cose);
  if (!(map instanceof Map)) throw fail('Invalid credential public key.');
  const kty = map.get(1);
  const alg = map.get(3);
  if (kty === 2 && (alg === -7 || alg === undefined)) {
    const crv = map.get(-1), x = map.get(-2), y = map.get(-3);
    if (crv !== 1 || !Buffer.isBuffer(x) || !Buffer.isBuffer(y) || x.length !== 32 || y.length !== 32) throw fail('Unsupported ES256 key.');
    return { alg: 'ES256', jwk: { kty: 'EC', crv: 'P-256', x: b64url(x), y: b64url(y) } };
  }
  if (kty === 3 && (alg === -257 || alg === undefined)) {
    const n = map.get(-1), e = map.get(-2);
    if (!Buffer.isBuffer(n) || !Buffer.isBuffer(e) || n.length < 256) throw fail('Unsupported RS256 key.');
    return { alg: 'RS256', jwk: { kty: 'RSA', n: b64url(n), e: b64url(e) } };
  }
  throw fail('Passkey algorithm is not supported.');
}

function jwkToKey(jwk) {
  return crypto.createPublicKey({ key: jwk, format: 'jwk' });
}

function parseAuthData(authData) {
  const buf = Buffer.from(authData);
  if (buf.length < 37) throw fail('Authenticator data is too short.');
  const rpIdHash = buf.subarray(0, 32);
  const flags = buf[32];
  const signCount = buf.readUInt32BE(33);
  const result = {
    rpIdHash,
    flags,
    signCount,
    userPresent: Boolean(flags & 0x01),
    userVerified: Boolean(flags & 0x04),
    attested: Boolean(flags & 0x40)
  };
  if (result.attested) {
    if (buf.length < 55) throw fail('Attested credential data is truncated.');
    const credLen = buf.readUInt16BE(53);
    const credStart = 55;
    const credEnd = credStart + credLen;
    if (credLen < 16 || credEnd > buf.length) throw fail('Credential id is invalid.');
    result.aaguid = buf.subarray(37, 53);
    result.credentialId = buf.subarray(credStart, credEnd);
    result.credentialPublicKey = buf.subarray(credEnd);
  }
  return result;
}

function parseClientData(clientDataJSON, expectedType, expectedChallenge, expectedOrigin) {
  let parsed;
  try { parsed = JSON.parse(Buffer.from(clientDataJSON).toString('utf8')); }
  catch { throw fail('Client data is not valid JSON.'); }
  if (parsed.type !== expectedType) throw fail('Unexpected WebAuthn ceremony.');
  if (parsed.challenge !== expectedChallenge) throw fail('WebAuthn challenge mismatch.');
  if (parsed.origin !== expectedOrigin) throw fail('WebAuthn origin mismatch.');
  if (parsed.crossOrigin === true) throw fail('Cross-origin WebAuthn is not allowed.');
  return parsed;
}

function rpIdHash(rpId) {
  return crypto.createHash('sha256').update(String(rpId)).digest();
}

function derFromRawEcdsa(signature) {
  const raw = Buffer.from(signature);
  if (raw.length !== 64) return raw;
  const r = raw.subarray(0, 32), s = raw.subarray(32);
  const trim = value => {
    let i = 0;
    while (i < value.length - 1 && value[i] === 0) i++;
    let out = value.subarray(i);
    if (out[0] & 0x80) out = Buffer.concat([Buffer.from([0]), out]);
    return out;
  };
  const rb = trim(r), sb = trim(s);
  return Buffer.concat([Buffer.from([0x30, rb.length + sb.length + 4, 0x02, rb.length]), rb, Buffer.from([0x02, sb.length]), sb]);
}

function verifySignature(alg, jwk, data, signature) {
  const key = jwkToKey(jwk);
  const sig = Buffer.from(signature);
  if (alg === 'ES256') {
    const der = sig[0] === 0x30 ? sig : derFromRawEcdsa(sig);
    return crypto.verify('sha256', data, key, der);
  }
  if (alg === 'RS256') return crypto.verify('RSA-SHA256', data, key, sig);
  return false;
}

function coseFromJwk(jwk, alg) {
  const map = new Map();
  if (alg === 'ES256') {
    map.set(1, 2); map.set(3, -7); map.set(-1, 1);
    map.set(-2, Buffer.from(jwk.x, 'base64url'));
    map.set(-3, Buffer.from(jwk.y, 'base64url'));
  } else {
    map.set(1, 3); map.set(3, -257);
    map.set(-1, Buffer.from(jwk.n, 'base64url'));
    map.set(-2, Buffer.from(jwk.e, 'base64url'));
  }
  return cborEncode(map);
}

function buildAuthData({ rpId, flags, signCount, credentialId, coseKey }) {
  const hash = rpIdHash(rpId);
  const count = Buffer.alloc(4);
  count.writeUInt32BE(signCount >>> 0);
  const head = Buffer.concat([hash, Buffer.from([flags]), count]);
  if (!credentialId) return head;
  const id = Buffer.from(credentialId);
  const len = Buffer.alloc(2);
  len.writeUInt16BE(id.length);
  return Buffer.concat([head, Buffer.alloc(16), len, id, Buffer.from(coseKey)]);
}

function verifyRegistration({ clientDataJSON, attestationObject, challenge, origin, rpId }) {
  parseClientData(clientDataJSON, 'webauthn.create', challenge, origin);
  const attestation = cborDecode(attestationObject);
  if (!(attestation instanceof Map)) throw fail('Invalid attestation object.');
  const fmt = attestation.get('fmt');
  const authData = attestation.get('authData');
  const attStmt = attestation.get('attStmt') || new Map();
  if (!Buffer.isBuffer(authData)) throw fail('Attestation is missing authenticator data.');
  if (fmt !== 'none' && fmt !== 'packed') throw fail('Unsupported attestation format.');
  const parsed = parseAuthData(authData);
  if (!parsed.userPresent) throw fail('Passkey user presence is required.');
  if (!parsed.userVerified) throw fail('Passkey user verification is required.', 401);
  if (!parsed.attested || !parsed.credentialId || !parsed.credentialPublicKey) throw fail('Passkey registration is incomplete.');
  if (!crypto.timingSafeEqual(parsed.rpIdHash, rpIdHash(rpId))) throw fail('WebAuthn rpId mismatch.');
  const cose = coseToJwk(parsed.credentialPublicKey);
  if (fmt === 'packed') {
    const sig = attStmt instanceof Map ? attStmt.get('sig') : attStmt?.sig;
    if (!Buffer.isBuffer(sig)) throw fail('Packed attestation is missing a signature.');
    const clientHash = crypto.createHash('sha256').update(clientDataJSON).digest();
    if (!verifySignature(cose.alg, cose.jwk, Buffer.concat([authData, clientHash]), sig)) throw fail('Packed attestation signature is invalid.');
  }
  return {
    credentialId: b64url(parsed.credentialId),
    publicKey: cose.jwk,
    alg: cose.alg,
    signCount: parsed.signCount
  };
}

function verifyAssertion({ clientDataJSON, authenticatorData, signature, challenge, origin, rpId, credential }) {
  parseClientData(clientDataJSON, 'webauthn.get', challenge, origin);
  const parsed = parseAuthData(authenticatorData);
  if (!parsed.userPresent) throw fail('Passkey user presence is required.');
  if (!parsed.userVerified) throw fail('Passkey user verification is required.', 401);
  if (!crypto.timingSafeEqual(parsed.rpIdHash, rpIdHash(rpId))) throw fail('WebAuthn rpId mismatch.');
  const clientHash = crypto.createHash('sha256').update(clientDataJSON).digest();
  if (!verifySignature(credential.alg, credential.publicKey, Buffer.concat([Buffer.from(authenticatorData), clientHash]), signature)) {
    throw fail('Passkey signature is invalid.', 401);
  }
  if ((credential.signCount > 0 || parsed.signCount > 0) && parsed.signCount <= credential.signCount) {
    throw fail('Passkey sign counter did not increase. The credential may have been cloned.', 401);
  }
  return { signCount: parsed.signCount };
}

function newChallenge() {
  return b64url(crypto.randomBytes(32));
}

function pruneChallenges(store, now = Date.now()) {
  for (const [id, item] of store) if (!item || item.expires <= now) store.delete(id);
}

function createChallenge(store, payload) {
  pruneChallenges(store);
  if (store.size > 64) {
    const oldest = store.keys().next().value;
    if (oldest) store.delete(oldest);
  }
  const id = crypto.randomBytes(16).toString('hex');
  const challenge = newChallenge();
  store.set(id, { ...payload, challenge, expires: Date.now() + CHALLENGE_TTL_MS });
  return { id, challenge };
}

function takeChallenge(store, id) {
  pruneChallenges(store);
  const item = store.get(id);
  store.delete(id);
  if (!item) throw fail('The security challenge expired. Try again.', 401);
  return item;
}

function sessionSecretFrom(vaultKey, extra = '') {
  return crypto.createHash('sha256').update(Buffer.concat([Buffer.from(vaultKey), Buffer.from('sf-panel-session-v2:' + extra)])).digest();
}

function signSessionToken(token, secret, epoch) {
  return crypto.createHmac('sha256', secret).update(`${token}.${epoch}`).digest('base64url');
}

function parseSessionCookie(header, secret, epoch) {
  const match = String(header || '').match(/(?:^|;\s*)sf_session=([a-f0-9]{64})\.([A-Za-z0-9_-]+)(?:;|$)/);
  if (!match) return null;
  const expected = signSessionToken(match[1], secret, epoch);
  const a = Buffer.from(match[2]);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return match[1];
}

function sessionCookie(token, secret, epoch, { secure = false, maxAge = 2592000 } = {}) {
  const value = maxAge > 0 ? `${token}.${signSessionToken(token, secret, epoch)}` : '';
  return `sf_session=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}

function createLockout() {
  const records = new Map();
  function state(ip) {
    const now = Date.now();
    let rec = records.get(ip);
    if (!rec || now - rec.windowStart > 15 * 60000) {
      rec = { count: 0, windowStart: now, lockedUntil: 0, strikes: rec?.strikes || 0 };
      records.set(ip, rec);
    }
    return rec;
  }
  return {
    assert(ip) {
      const rec = state(ip);
      if (rec.lockedUntil > Date.now()) {
        const seconds = Math.ceil((rec.lockedUntil - Date.now()) / 1000);
        throw fail(`Too many failed attempts. Try again in ${seconds} seconds.`, 429);
      }
    },
    fail(ip) {
      const rec = state(ip);
      rec.count += 1;
      if (rec.count >= 5) {
        rec.strikes += 1;
        const cooldown = Math.min(60 * 60000, 60 * 1000 * (2 ** Math.min(rec.strikes - 1, 6)));
        rec.lockedUntil = Date.now() + cooldown;
        rec.count = 0;
      }
    },
    succeed(ip) { records.delete(ip); },
    snapshot(ip) { return { ...state(ip) }; }
  };
}

function publicPasskey(item) {
  return { id: item.id, name: item.name, createdAt: item.createdAt, alg: item.alg };
}

module.exports = {
  TOTP_STEP, TOTP_DIGITS, RECOVERY_COUNT,
  encodeBase32, decodeBase32, hotp, totp, verifyTotp, verifyTotpCounter, generateTotpSecret, otpauthUri,
  generateRecoveryCodes, normalizeRecoveryCode, hashRecoveryCodes, consumeRecoveryCode, verifyRecoveryKey,
  cborEncode, cborDecode, coseToJwk, coseFromJwk, parseAuthData, parseClientData,
  verifyRegistration, verifyAssertion, buildAuthData, rpIdHash,
  newChallenge, createChallenge, takeChallenge, pruneChallenges,
  sessionSecretFrom, signSessionToken, parseSessionCookie, sessionCookie,
  createLockout, publicPasskey, b64url, fromB64url, fail
};
