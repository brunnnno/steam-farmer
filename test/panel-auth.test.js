'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../bot');
const { atomicWrite } = require('../lib/core');
const panelAuth = require('../lib/panel-auth');

const TOTP_SECRET = 'JBSWY3DPEHPK3PXP';

function cookies(res) {
  return (res.headers.get('set-cookie') || '').split(',').map(v => v.split(';')[0].trim()).filter(Boolean).join('; ');
}

async function fixture(t, { totpSecret = TOTP_SECRET, recoveryKey, config = {} } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-auth-'));
  atomicWrite(path.join(directory, 'config.json'), { timezone: 'UTC', accounts: [], discordWebhook: '', ...config });
  const app = createApp({ directory, silent: true, connect: false, panelTotpSecret: totpSecret, panelRecoveryKey: recoveryKey || 'SESSION-RECOVERY' });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await app.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  return { app, base, directory };
}

async function post(base, route, body, headers = {}) {
  const res = await fetch(base + route, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body || {}) });
  const data = await res.json().catch(() => ({}));
  return { res, data };
}

function makeEs256Authenticator() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return { publicKey, privateKey, jwk: publicKey.export({ format: 'jwk' }), credentialId: crypto.randomBytes(32) };
}

function clientData(type, challenge, origin) {
  return Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
}

function signEs256(privateKey, data) {
  return crypto.sign('sha256', data, privateKey);
}

test('RFC 6238 SHA1 vectors match the authenticator implementation', () => {
  const secret = Buffer.from('12345678901234567890');
  assert.equal(panelAuth.hotp(secret, Math.floor(59 / 30), 8), '94287082');
  assert.equal(panelAuth.hotp(secret, Math.floor(1111111109 / 30), 8), '07081804');
  assert.equal(panelAuth.hotp(secret, Math.floor(1111111111 / 30), 8), '14050471');
  assert.equal(panelAuth.hotp(secret, Math.floor(1234567890 / 30), 8), '89005924');
  assert.equal(panelAuth.hotp(secret, Math.floor(2000000000 / 30), 8), '69279037');
  assert.equal(panelAuth.verifyTotp(panelAuth.encodeBase32(secret), panelAuth.totp(panelAuth.encodeBase32(secret))), true);
  assert.equal(typeof panelAuth.verifyTotpCounter(panelAuth.encodeBase32(secret), panelAuth.totp(panelAuth.encodeBase32(secret))), 'number');
});

test('first-run setup enrolls TOTP, returns hashed recovery codes and opens an owner session', async t => {
  const f = await fixture(t, { totpSecret: '' });
  const status = await fetch(f.base + '/api/auth/status').then(r => r.json());
  assert.equal(status.setupRequired, true);
  assert.equal(status.authenticated, false);
  assert.equal((await fetch(f.base + '/api/status')).status, 401);
  const setupKey = f.app.vault.get('panel-setup-key');
  assert.equal((await post(f.base, '/api/auth/setup/begin', {})).res.status, 401);
  const begin = await post(f.base, '/api/auth/setup/begin', { setupKey });
  assert.equal(begin.res.status, 200);
  assert.equal(begin.data.recoveryCodes.length, 8);
  assert.match(begin.data.qrDataUrl, /^data:image\/svg\+xml;base64,/);
  assert.equal(panelAuth.verifyTotp(begin.data.secret, panelAuth.totp(begin.data.secret)), true);
  const setupCookie = cookies(begin.res);
  const bad = await post(f.base, '/api/auth/setup/confirm', { code: '000000', setupKey }, { Cookie: setupCookie });
  assert.equal(bad.res.status, 401);
  const confirm = await post(f.base, '/api/auth/setup/confirm', { code: panelAuth.totp(begin.data.secret), setupKey }, { Cookie: setupCookie });
  assert.equal(confirm.res.status, 200);
  assert.equal(confirm.data.isAdmin, true);
  const cookie = cookies(confirm.res);
  assert.match(cookie, /sf_session=[a-f0-9]{64}\./);
  assert.match(confirm.res.headers.get('set-cookie'), /HttpOnly/);
  assert.match(confirm.res.headers.get('set-cookie'), /SameSite=Strict/);
  const opened = await fetch(f.base + '/api/status', { headers: { Cookie: cookie } });
  assert.equal(opened.status, 200);
  const disk = fs.readFileSync(path.join(f.directory, 'config.json'), 'utf8');
  for (const code of begin.data.recoveryCodes) assert.equal(disk.includes(code.replace('-', '')), false);
  assert.equal(disk.includes(begin.data.secret), false);
  assert.equal(f.app.vault.get('panel-totp'), begin.data.secret);
});

test('daily login accepts TOTP, rejects reuse of a recovery code, and stays fail-closed', async t => {
  const f = await fixture(t, { totpSecret: '' });
  const setupKey = f.app.vault.get('panel-setup-key');
  const begin = await post(f.base, '/api/auth/setup/begin', { setupKey });
  const confirm = await post(f.base, '/api/auth/setup/confirm', { code: panelAuth.totp(begin.data.secret), setupKey }, { Cookie: cookies(begin.res) });
  const recovery = begin.data.recoveryCodes[0];
  await post(f.base, '/api/panel/logout', {}, { Cookie: cookies(confirm.res), 'X-CSRF-Token': confirm.data.csrf });
  assert.equal((await fetch(f.base + '/api/status')).status, 401);
  assert.equal((await fetch(f.base + '/api/events?once=1')).status, 401);
  const reusedSetupCode = await post(f.base, '/api/auth/login/totp', { code: panelAuth.totp(begin.data.secret) });
  assert.equal(reusedSetupCode.res.status, 401);
  const totpLogin = await post(f.base, '/api/auth/login/recovery', { code: recovery });
  assert.equal(totpLogin.res.status, 200);
  await post(f.base, '/api/panel/logout', {}, { Cookie: cookies(totpLogin.res), 'X-CSRF-Token': totpLogin.data.csrf });
  const reused = await post(f.base, '/api/auth/login/recovery', { code: recovery });
  assert.equal(reused.res.status, 401);
  const password = await post(f.base, '/api/panel/login', { password: 'anything-long' });
  assert.equal(password.res.status, 410);
});

test('PANEL_TOTP_SECRET and PANEL_RECOVERY_KEY restore access without local enrollment files', async t => {
  const f = await fixture(t, { totpSecret: TOTP_SECRET, recoveryKey: 'RENDER-RECOVERY-KEY' });
  const status = await fetch(f.base + '/api/auth/status').then(r => r.json());
  assert.equal(status.enrolled, true);
  assert.equal(status.setupRequired, false);
  const login = await post(f.base, '/api/auth/login/totp', { code: panelAuth.totp(TOTP_SECRET) });
  assert.equal(login.res.status, 200);
  const recovered = await post(f.base, '/api/auth/login/recovery', { code: 'RENDER-RECOVERY-KEY' });
  assert.equal(recovered.res.status, 200);
  const again = await post(f.base, '/api/auth/login/recovery', { code: 'RENDER-RECOVERY-KEY' });
  assert.equal(again.res.status, 200);
});

test('WebAuthn ES256 registration and login verify challenge, origin, signature and signCount', async t => {
  const f = await fixture(t);
  const login = await post(f.base, '/api/auth/login/totp', { code: panelAuth.totp(TOTP_SECRET) });
  const cookie = cookies(login.res), csrf = login.data.csrf;
  const origin = f.base, rpId = '127.0.0.1';
  const auth = makeEs256Authenticator();
  const begin = await post(f.base, '/api/auth/webauthn/register/begin', { name: 'Mi PC' }, { Cookie: cookie, 'X-CSRF-Token': csrf });
  assert.equal(begin.res.status, 200);
  const createData = clientData('webauthn.create', begin.data.publicKey.challenge, origin);
  const cose = panelAuth.coseFromJwk(auth.jwk, 'ES256');
  const authData = panelAuth.buildAuthData({ rpId, flags: 0x45, signCount: 1, credentialId: auth.credentialId, coseKey: cose });
  const attestationObject = panelAuth.cborEncode(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]]));
  const finish = await post(f.base, '/api/auth/webauthn/register/finish', {
    challengeId: begin.data.challengeId,
    clientDataJSON: createData.toString('base64url'),
    attestationObject: attestationObject.toString('base64url')
  }, { Cookie: cookie, 'X-CSRF-Token': csrf });
  assert.equal(finish.res.status, 200);
  assert.equal(finish.data.passkeys.length, 1);
  assert.equal(finish.data.passkeys[0].name, 'Mi PC');

  await post(f.base, '/api/panel/logout', {}, { Cookie: cookie, 'X-CSRF-Token': csrf });
  const loginBegin = await post(f.base, '/api/auth/webauthn/login/begin', {});
  assert.equal(loginBegin.res.status, 200);
  const getData = clientData('webauthn.get', loginBegin.data.publicKey.challenge, origin);
  const noUv = panelAuth.buildAuthData({ rpId, flags: 0x01, signCount: 2 });
  const noUvSig = signEs256(auth.privateKey, Buffer.concat([noUv, crypto.createHash('sha256').update(getData).digest()]));
  const missingUv = await post(f.base, '/api/auth/webauthn/login/finish', {
    challengeId: loginBegin.data.challengeId,
    id: auth.credentialId.toString('base64url'),
    clientDataJSON: getData.toString('base64url'),
    authenticatorData: noUv.toString('base64url'),
    signature: noUvSig.toString('base64url')
  });
  assert.equal(missingUv.res.status, 401);
  const loginBeginUv = await post(f.base, '/api/auth/webauthn/login/begin', {});
  const getDataUv = clientData('webauthn.get', loginBeginUv.data.publicKey.challenge, origin);
  const assertData = panelAuth.buildAuthData({ rpId, flags: 0x05, signCount: 2 });
  const signature = signEs256(auth.privateKey, Buffer.concat([assertData, crypto.createHash('sha256').update(getDataUv).digest()]));
  const credId = auth.credentialId.toString('base64url');
  const asserted = await post(f.base, '/api/auth/webauthn/login/finish', {
    challengeId: loginBeginUv.data.challengeId,
    id: credId,
    clientDataJSON: getDataUv.toString('base64url'),
    authenticatorData: assertData.toString('base64url'),
    signature: signature.toString('base64url')
  });
  assert.equal(asserted.res.status, 200);
  const opened = await fetch(f.base + '/api/status', { headers: { Cookie: cookies(asserted.res) } });
  assert.equal(opened.status, 200);

  const replayBegin = await post(f.base, '/api/auth/webauthn/login/begin', {});
  const replayData = clientData('webauthn.get', replayBegin.data.publicKey.challenge, origin);
  const stale = panelAuth.buildAuthData({ rpId, flags: 0x05, signCount: 2 });
  const staleSig = signEs256(auth.privateKey, Buffer.concat([stale, crypto.createHash('sha256').update(replayData).digest()]));
  const cloned = await post(f.base, '/api/auth/webauthn/login/finish', {
    challengeId: replayBegin.data.challengeId,
    id: credId,
    clientDataJSON: replayData.toString('base64url'),
    authenticatorData: stale.toString('base64url'),
    signature: staleSig.toString('base64url')
  });
  assert.equal(cloned.res.status, 401);
});

test('closing every session invalidates previous signed cookies immediately', async t => {
  const f = await fixture(t);
  const first = await post(f.base, '/api/auth/login/totp', { code: panelAuth.totp(TOTP_SECRET) });
  const replay = await post(f.base, '/api/auth/login/totp', { code: panelAuth.totp(TOTP_SECRET) });
  assert.equal(replay.res.status, 401);
  const second = await post(f.base, '/api/auth/login/recovery', { code: 'SESSION-RECOVERY' });
  assert.equal((await fetch(f.base + '/api/status', { headers: { Cookie: cookies(first.res) } })).status, 200);
  const revoked = await post(f.base, '/api/auth/sessions/revoke-all', {}, { Cookie: cookies(second.res), 'X-CSRF-Token': second.data.csrf });
  assert.equal(revoked.res.status, 200);
  assert.equal((await fetch(f.base + '/api/status', { headers: { Cookie: cookies(first.res) } })).status, 401);
  assert.equal((await fetch(f.base + '/api/status', { headers: { Cookie: cookies(second.res) } })).status, 401);
  const forged = await fetch(f.base + '/api/status', { headers: { Cookie: 'sf_session=' + 'a'.repeat(64) + '.forged' } });
  assert.equal(forged.status, 401);
});

test('progressive lockout blocks further TOTP guesses after repeated failures', async t => {
  const f = await fixture(t);
  for (let i = 0; i < 4; i++) assert.equal((await post(f.base, '/api/auth/login/totp', { code: '000000' })).res.status, 401);
  assert.equal((await post(f.base, '/api/auth/login/totp', { code: '000000' })).res.status, 429);
  assert.equal((await post(f.base, '/api/auth/login/totp', { code: panelAuth.totp(TOTP_SECRET) })).res.status, 429);
});
