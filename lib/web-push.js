'use strict';
// Web Push sin dependencias: VAPID (RFC 8292, ES256) + cifrado aes128gcm (RFC 8291 / RFC 8188).
const crypto = require('node:crypto');

const b64u = buf => Buffer.from(buf).toString('base64url');
const fromB64u = str => Buffer.from(String(str || ''), 'base64url');

// Solo servicios push reales: el endpoint lo manda el navegador y nunca debe permitir que el servidor
// haga POST a direcciones arbitrarias (SSRF).
const PUSH_HOSTS = [
  /^fcm\.googleapis\.com$/,
  /^android\.googleapis\.com$/,
  /^updates\.push\.services\.mozilla\.com$/,
  /^push\.services\.mozilla\.com$/,
  /^web\.push\.apple\.com$/,
  /^[a-z0-9-]+\.push\.apple\.com$/,
  /^[a-z0-9-]+\.notify\.windows\.com$/,
  /^[a-z0-9.-]+\.wns\.windows\.com$/
];

function generateVapidKeys() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = privateKey.export({ format: 'jwk' });
  const pub = publicKey.export({ format: 'jwk' });
  return { publicKey: b64u(Buffer.concat([Buffer.from([4]), fromB64u(pub.x), fromB64u(pub.y)])), privateKey: jwk.d };
}

function vapidPrivateKeyObject({ publicKey, privateKey }) {
  const raw = fromB64u(publicKey);
  if (raw.length !== 65 || raw[0] !== 4 || fromB64u(privateKey).length !== 32) throw new Error('Invalid VAPID keys.');
  return crypto.createPrivateKey({ key: { kty: 'EC', crv: 'P-256', d: privateKey, x: b64u(raw.subarray(1, 33)), y: b64u(raw.subarray(33)) }, format: 'jwk' });
}

function vapidAuthorization(endpoint, vapid, { subject, now = Date.now() } = {}) {
  const aud = new URL(endpoint).origin;
  const header = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const claims = b64u(JSON.stringify({ aud, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject || 'mailto:push@steamfarmer.invalid' }));
  const signature = crypto.sign('sha256', Buffer.from(`${header}.${claims}`), { key: vapidPrivateKeyObject(vapid), dsaEncoding: 'ieee-p1363' });
  return `vapid t=${header}.${claims}.${b64u(signature)}, k=${vapid.publicKey}`;
}

function validateSubscription(sub) {
  const endpoint = String(sub?.endpoint || '');
  let url;
  try { url = new URL(endpoint); } catch { throw Object.assign(new Error('Suscripción push inválida.'), { status: 400 }); }
  if (url.protocol !== 'https:' || endpoint.length > 1024 || !PUSH_HOSTS.some(re => re.test(url.hostname))) {
    throw Object.assign(new Error('El servicio de notificaciones de este navegador no está permitido.'), { status: 400 });
  }
  const p256dh = fromB64u(sub?.keys?.p256dh), auth = fromB64u(sub?.keys?.auth);
  if (p256dh.length !== 65 || p256dh[0] !== 4 || auth.length !== 16) throw Object.assign(new Error('Claves de suscripción push inválidas.'), { status: 400 });
  return { endpoint, keys: { p256dh: b64u(p256dh), auth: b64u(auth) } };
}

// RFC 8291: un único registro aes128gcm con el encabezado salt · rs · idlen · keyid.
function encryptPayload(payload, keys, { salt = crypto.randomBytes(16), ecdh = null } = {}) {
  const uaPublic = fromB64u(keys.p256dh), authSecret = fromB64u(keys.auth);
  const server = ecdh || crypto.createECDH('prime256v1');
  if (!ecdh) server.generateKeys();
  const asPublic = server.getPublicKey();
  const shared = server.computeSecret(uaPublic);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', shared, authSecret, keyInfo, 32));
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const body = Buffer.concat([cipher.update(Buffer.concat([Buffer.from(payload), Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const rs = Buffer.alloc(4); rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, body]);
}

async function sendWebPush(subscription, message, { vapid, subject, ttl = 6 * 3600, urgency = 'normal', topic = null, fetchImpl = fetch, timeoutMs = 8000 } = {}) {
  const sub = validateSubscription(subscription);
  const payload = Buffer.from(JSON.stringify(message));
  if (payload.length > 3000) throw new Error('Push payload too large.');
  const headers = {
    'Content-Type': 'application/octet-stream',
    'Content-Encoding': 'aes128gcm',
    TTL: String(Math.max(0, Math.min(86400, Math.trunc(ttl)))),
    Urgency: ['very-low', 'low', 'normal', 'high'].includes(urgency) ? urgency : 'normal',
    Authorization: vapidAuthorization(sub.endpoint, vapid, { subject })
  };
  if (topic && /^[A-Za-z0-9_-]{1,32}$/.test(topic)) headers.Topic = topic;
  const res = await fetchImpl(sub.endpoint, { method: 'POST', headers, body: encryptPayload(payload, sub.keys), signal: AbortSignal.timeout(timeoutMs) });
  // 404/410: la suscripción ya no existe (el usuario la revocó o desinstaló la app).
  return { ok: res.status >= 200 && res.status < 300, status: res.status, gone: res.status === 404 || res.status === 410 };
}

module.exports = { generateVapidKeys, vapidAuthorization, validateSubscription, encryptPayload, sendWebPush, PUSH_HOSTS };
