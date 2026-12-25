'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { createApp } = require('../bot');
const { atomicWrite } = require('../lib/core');
const { verifyChanges, prepareChanges } = require('../lib/achievement-changes');
const { AchievementOperations } = require('../lib/achievement-operations');
const { generateQrSvg } = require('../lib/qr-svg');
const { decodeFields } = require('../lib/proto-wire');
const { remote } = require('../lib/steam-data');
const { writeGameStats } = require('../lib/steam-protocol');
const { AppState } = require('../lib/app-state');
const { safeSteamFetch } = require('../lib/rea-overwatch-2003');

const { totp } = require('../lib/panel-auth');
const TOTP_SECRET = 'JBSWY3DPEHPK3PXP';
const TOKEN_EXPIRY = Math.floor(Date.now() / 1000) + 86400 * 30;
function token() {
  return `test.${Buffer.from(JSON.stringify({ iss: 'steam', sub: '76561198000000001', aud: ['client', 'web'], exp: TOKEN_EXPIRY })).toString('base64url')}.signature`;
}
class FakeUser extends EventEmitter {
  constructor() { super(); this.steamID = { toString: () => '76561198000000001' }; this.playingState = { blocked: false }; }
  logOn() { queueMicrotask(() => this.emit('loggedOn')); }
  gamesPlayed() {} setPersona() {} logOff() {} webLogOn() {}
}
class FakeLogin extends EventEmitter {
  constructor() { super(); this.steamID = { toString: () => '76561198000000099' }; this.accountName = 'guestuser'; this.refreshToken = token(); }
  startWithCredentials() { return Promise.resolve({ actionRequired: true, validActions: [{ type: 1 }] }); }
  startWithQR() { return Promise.resolve({ qrChallengeUrl: 'https://s.team/q/1/test' }); }
  submitSteamGuardCode() { return Promise.resolve(); }
  cancelLoginAttempt() {}
}
async function fixture(t, config = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-fix-'));
  atomicWrite(path.join(directory, 'config.json'), { timezone: 'UTC', accounts: [], discordWebhook: '', ...config });
  const app = createApp({ directory, silent: true, connect: false, SteamUser: FakeUser, LoginSession: FakeLogin, panelTotpSecret: TOTP_SECRET, panelRecoveryKey: 'TEST-PANEL-RECOVERY' });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await app.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  return { app, base: `http://127.0.0.1:${app.server.address().port}` };
}
function cookies(res) { return (res.headers.get('set-cookie') || '').split(',').map(v => v.split(';')[0].trim()).filter(Boolean).join('; '); }
async function session(base) {
  let res = await fetch(base + '/api/auth/login/totp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: totp(TOTP_SECRET) }) });
  if (res.status !== 200) res = await fetch(base + '/api/auth/login/recovery', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: 'TEST-PANEL-RECOVERY' }) });
  return { cookie: cookies(res), csrf: (await res.json()).csrf, res };
}
async function ownerSession(base) {
  return session(base);
}
function kv(obj) {
  const parts = [];
  for (const [k, v] of Object.entries(obj)) parts.push(Buffer.from([typeof v === 'object' ? 0 : 1]), Buffer.from(k + '\0'), typeof v === 'object' ? kv(v) : Buffer.from(String(v) + '\0'));
  parts.push(Buffer.from([8]));
  return Buffer.concat(parts);
}
function schemaFixture({ mask = 0, count = 3 } = {}) {
  return {
    game_id: '550', eresult: 1, crc_stats: 123,
    schema: kv({ '550': { stats: { '7': { type: '4', bits: { '0': { name: 'TARGET' }, '1': { name: 'OTHER' } } }, '9': { name: 'COUNT', type: 'INT', min: '0', max: '100' } } } }),
    stats: [{ stat_id: 7, stat_value: mask }, { stat_id: 9, stat_value: count }]
  };
}

test('forged sf_owned cookies signed with the old object key are rejected', async t => {
  const f = await fixture(t, { accounts: [{ id: 'victim-acc', name: 'Victim', games: [], gameNames: {} }] });
  const key = crypto.createHash('sha256').update('sf-owner-isolation-v1:[object Object]').digest();
  const payload = Buffer.from(JSON.stringify({ ids: ['victim-acc'], adm: true })).toString('base64url');
  const sig = crypto.createHmac('sha256', key).update(payload).digest('base64url');
  const res = await fetch(f.base + '/api/panel/session', { headers: { Cookie: `sf_owned=${payload}.${sig}` } });
  assert.equal(res.status, 401);
  const status = await fetch(f.base + '/api/status', { headers: { Cookie: `sf_owned=${payload}.${sig}` } });
  assert.equal(status.status, 401);
});

test('unauthenticated cluster routes stay fail-closed and the owner can pause every account', async t => {
  const f = await fixture(t, { accounts: [
    { id: 'a1', name: 'One', games: [220], gameNames: {}, paused: false },
    { id: 'a2', name: 'Two', games: [440], gameNames: {}, paused: false }
  ] });
  assert.equal(f.app.cfg.accounts.length, 1);
  assert.equal(f.app.cfg.accounts[0].id, 'a1');
  assert.equal((await fetch(f.base + '/api/cluster/status')).status, 401);
  const owner = await session(f.base);
  const status = await fetch(f.base + '/api/cluster/status', { headers: { Cookie: owner.cookie } });
  const body = await status.json();
  assert.equal(body.totalAccounts, 1);
  const action = await fetch(f.base + '/api/cluster/action', { method: 'POST', headers: { Cookie: owner.cookie, 'Content-Type': 'application/json', 'X-CSRF-Token': owner.csrf }, body: JSON.stringify({ action: 'pause_all' }) });
  assert.equal(action.status, 200);
  assert.equal(f.app.cfg.accounts.every(a => a.paused), true);
});

test('login attempts stay bound to the creating session', async t => {
  const f = await fixture(t);
  const victim = await ownerSession(f.base);
  const attacker = await ownerSession(f.base);
  const start = await fetch(f.base + '/api/steam/login', { method: 'POST', headers: { Cookie: victim.cookie, 'Content-Type': 'application/json', 'X-CSRF-Token': victim.csrf }, body: JSON.stringify({ user: 'victim', password: 'x' }) });
  const started = await start.json();
  const stolen = await fetch(f.base + `/api/steam/login-status?attemptId=${started.attemptId}`, { headers: { Cookie: attacker.cookie } });
  assert.equal(stolen.status, 404);
});

test('unauthenticated Steam re-login is rejected and the owner can target a saved account', async t => {
  const f = await fixture(t, { accounts: [{ id: 'victim-acc', name: 'Victim', games: [], gameNames: {} }] });
  const closed = await fetch(f.base + '/api/steam/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ user: 'attacker', password: 'x', accountId: 'victim-acc' }) });
  assert.equal(closed.status, 401);
  const owner = await session(f.base);
  const start = await fetch(f.base + '/api/steam/login', { method: 'POST', headers: { Cookie: owner.cookie, 'Content-Type': 'application/json', 'X-CSRF-Token': owner.csrf }, body: JSON.stringify({ user: 'attacker', password: 'x', accountId: 'victim-acc' }) });
  assert.equal(start.status, 200);
});

test('missing accounts return 404 and unauthenticated probes stay closed', async t => {
  const f = await fixture(t, { accounts: [{ id: 'owned-by-other', name: 'Other', games: [], gameNames: {} }] });
  assert.equal((await fetch(f.base + '/api/achievements?accountId=owned-by-other&appid=550')).status, 401);
  const owner = await session(f.base);
  const missing = await fetch(f.base + '/api/achievements?accountId=does-not-exist&appid=550', { headers: { Cookie: owner.cookie } });
  assert.equal(missing.status, 404);
  const status = await fetch(f.base + '/api/status', { headers: { Cookie: owner.cookie } });
  const payload = await status.json();
  assert.equal(payload.totalServerAccounts, 1);
});

test('unauthenticated callers cannot change the webhook or timezone; the owner can', async t => {
  const f = await fixture(t, { accounts: [{ id: 'mine', name: 'Mine', games: [], gameNames: {} }] });
  const closed = await fetch(f.base + '/api/set-webhook', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ webhook: 'https://discord.com/api/webhooks/123456789012345678/abcdefghijklmnopqrstuvwxyz' }) });
  assert.equal(closed.status, 401);
  const owner = await session(f.base);
  const webhook = await fetch(f.base + '/api/set-webhook', { method: 'POST', headers: { Cookie: owner.cookie, 'Content-Type': 'application/json', 'X-CSRF-Token': owner.csrf }, body: JSON.stringify({ webhook: '' }) });
  assert.equal(webhook.status, 200);
  const sleep = await fetch(f.base + '/api/set-sleep', { method: 'POST', headers: { Cookie: owner.cookie, 'Content-Type': 'application/json', 'X-CSRF-Token': owner.csrf }, body: JSON.stringify({ accountId: 'mine', enabled: true, start: 1, end: 2, timezone: 'Pacific/Auckland' }) });
  assert.equal(sleep.status, 200);
  assert.equal(f.app.cfg.timezone, 'Pacific/Auckland');
});

test('cards rescan is routed and SSE stays fail-closed without a session', async t => {
  const f = await fixture(t, { accounts: [{ id: 'foreign', name: 'F', games: [], gameNames: {} }] });
  const owner = await session(f.base);
  const rescan = await fetch(f.base + '/api/cards/rescan', { method: 'POST', headers: { Cookie: owner.cookie, 'Content-Type': 'application/json', 'X-CSRF-Token': owner.csrf }, body: JSON.stringify({ accountId: 'foreign' }) });
  assert.notEqual(rescan.status, 404);
  const sse = await fetch(f.base + '/api/events?account=foreign&once=1');
  assert.equal(sse.status, 401);
});

test('bulk verification rejects unexpected stats and rejected writes', () => {
  const initial = schemaFixture({ mask: 0, count: 3 });
  const plan = prepareChanges(initial, 550, [{ apiname: 'TARGET', action: 'unlock' }], new Map(), undefined, { bulk: true, allowRetoggle: true });
  const final = schemaFixture({ mask: 1, count: 99 });
  final.crc_stats = 124;
  const verification = verifyChanges(initial, final, plan, { result: 1, gameId: '550', stale: false, rejectedStats: [{ statId: 9 }] });
  assert.equal(verification.confirmed, false);
});

test('latest history keeps unresolved outcomes', async () => {
  const journal = {
    persistent: true,
    query: async (sql) => {
      if (String(sql).includes('to_regclass')) return { rows: [{ operations: 't', targets: 't', reservations: 't', present: 't' }] };
      if (String(sql).includes('SELECT apiname')) return { rows: [{ apiname: 'TARGET', receipt: { apiname: 'TARGET', outcome: 'unknown', checkedAt: '2026-01-01T00:00:00.000Z' } }] };
      return { rows: [] };
    },
    forGame: async () => new Map()
  };
  const latest = await new AchievementOperations(journal).latest('76561198000000001', 550);
  assert.equal(latest.get('TARGET').outcome, 'unknown');
});

test('resetAll stays unknown when Steam still reports non-zero stats', async () => {
  const client = { steamID: { toString: () => '76561198000000001' }, playingState: { blocked: false }, _send() {}, gamesPlayed() {} };
  const result = await writeGameStats(client, 550, [], {
    resetAll: true,
    read: async () => schemaFixture({ mask: 3, count: 9 }),
    send: async () => ({ eresult: 1, game_id: '550', crc_stats: 200 })
  });
  assert.equal(result.outcome, 'unknown');
});

test('QR encoder rejects oversized payloads and SteamHunters is an allowed host', async () => {
  assert.throws(() => generateQrSvg('x'.repeat(200)), /capacity/);
  await assert.rejects(() => remote('https://evil.example/'), /not allowed/);
  await assert.rejects(() => safeSteamFetch('https://evil.example/'), /not allowed/);
});

test('protobuf decoder rejects unknown wire types', () => {
  assert.throws(() => decodeFields(Buffer.from([0x0b, 0x01])), /protobuf/);
});

test('AppState recovers from a first-insert race', async () => {
  const key = crypto.randomBytes(32).toString('base64');
  let inserted = false;
  let version = 0;
  const pool = {
    query: async (sql, args = []) => {
      if (String(sql).includes('INSERT')) {
        if (inserted) return { rowCount: 0, rows: [] };
        inserted = true; version = 1;
        return { rowCount: 1, rows: [{ version: 1 }] };
      }
      if (String(sql).includes('SELECT version')) return { rows: [{ version }] };
      if (String(sql).includes('UPDATE')) { version += 1; return { rowCount: 1, rows: [{ version }] }; }
      return { rows: [], rowCount: 0 };
    },
    on() {},
    end: async () => {}
  };
  const a = new AppState({ pool, key, id: 'race' });
  const b = new AppState({ pool, key, id: 'race' });
  a.save({ accounts: [], timezone: 'UTC' }, { records: {}, get: () => null });
  await a.flush();
  b.save({ accounts: [], timezone: 'UTC' }, { records: {}, get: () => null });
  await b.flush();
  assert.equal(b.available, true);
});

test('startup keeps APP_DATABASE_URL when autologin is disabled', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8');
  assert.match(src, /if \(process\.env\.ENABLE_ENV_AUTOLOGIN !== '1'\) \{\s*delete process\.env\.STEAM_REFRESH_TOKEN;\s*delete process\.env\.STEAM_ACCOUNT_ID;\s*\}/);
  assert.doesNotMatch(src, /delete process\.env\.APP_DATABASE_URL/);
});

test('unauthenticated callers cannot connect a Steam account on the personal dashboard', async t => {
  const f = await fixture(t);
  const closed = await fetch(f.base + '/api/steam/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ user: 'guest', password: 'x' }) });
  assert.equal(closed.status, 401);
  const qrClosed = await fetch(f.base + '/api/steam/qr', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ qr: true }) });
  assert.equal(qrClosed.status, 401);
  const owner = await session(f.base);
  const start = await fetch(f.base + '/api/steam/login', { method: 'POST', headers: { Cookie: owner.cookie, 'Content-Type': 'application/json', 'X-CSRF-Token': owner.csrf }, body: JSON.stringify({ user: 'owner', password: 'x' }) });
  assert.equal(start.status, 200);
});
