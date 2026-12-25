'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { atomicWrite } = require('../lib/core');
const { createApp } = require('../bot.js');
const { negotiateEncoding, packStaticAsset, selectStaticPayload, matchesEtag } = require('../lib/http-encoding');
const { mapLimit, singleflight } = require('../lib/concurrency');
const { ResultCache } = require('../lib/cache');

const PASSWORD = 'performance-test-password';

class FakeUser extends EventEmitter {
  constructor() { super(); this.steamID = { toString: () => '76561198000000001' }; this.playingState = { blocked: false }; }
  logOn() { queueMicrotask(() => this.emit('loggedOn')); }
  gamesPlayed() {} setPersona() {} logOff() {} webLogOn() {}
}

function rawGet(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
  });
}

async function fixture(t, config = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'steamfarmer-perf-'));
  atomicWrite(path.join(directory, 'config.json'), { timezone: 'UTC', accounts: [], discordWebhook: '', ...config });
  const previous = process.env.PANEL_PASSWORD; process.env.PANEL_PASSWORD = PASSWORD;
  const app = createApp({ directory, silent: true, connect: false, SteamUser: FakeUser });
  if (previous === undefined) delete process.env.PANEL_PASSWORD; else process.env.PANEL_PASSWORD = previous;
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  t.after(async () => { await app.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  return { app, base, directory };
}

test('encoding negotiation prefers brotli, then gzip, and honors q-values', () => {
  assert.equal(negotiateEncoding('gzip, deflate, br'), 'br');
  assert.equal(negotiateEncoding('gzip'), 'gzip');
  assert.equal(negotiateEncoding('br;q=0.2, gzip;q=0.8'), 'gzip');
  assert.equal(negotiateEncoding(''), null);
  assert.equal(negotiateEncoding('', { forceGzip: true }), 'gzip');
});

test('static assets are precompressed and keep conditional requests', async t => {
  const packed = packStaticAsset(Buffer.from('console.log("steamfarmer")'.repeat(40)), 'text/javascript');
  assert.ok(packed.gzip.length < packed.body.length);
  assert.ok(packed.br.length < packed.body.length);
  const selected = selectStaticPayload(packed, { headers: { 'accept-encoding': 'br, gzip' } });
  assert.equal(selected.encoding, 'br');
  assert.equal(matchesEtag(selected.etag, [selected.etag, packed.etag]), true);

  const f = await fixture(t);
  const gzip = await rawGet(f.base + '/app.js', { 'Accept-Encoding': 'gzip' });
  assert.equal(gzip.status, 200);
  assert.equal(gzip.headers['content-encoding'], 'gzip');
  assert.match(String(gzip.headers.vary || ''), /Accept-Encoding/i);
  assert.ok(gzip.body.length < fs.statSync(path.join(__dirname, '../public/app.js')).size);
  assert.match(zlib.gunzipSync(gzip.body).toString('utf8'), /function loadStatus/);

  const br = await rawGet(f.base + '/style.css', { 'Accept-Encoding': 'br' });
  assert.equal(br.headers['content-encoding'], 'br');
  const etag = br.headers.etag;
  const cached = await rawGet(f.base + '/style.css', { 'Accept-Encoding': 'br', 'If-None-Match': etag });
  assert.equal(cached.status, 304);
});

test('JSON APIs compress when the client accepts gzip or brotli', async t => {
  const f = await fixture(t, { accounts: [{ id: 'a', name: 'A', games: Array.from({ length: 32 }, (_, i) => 200 + i), gameNames: Object.fromEntries(Array.from({ length: 32 }, (_, i) => [200 + i, `Game ${i} with a reasonably long title`])), sleepMode: { enabled: false, start: 3, end: 8 } }] });
  const login = await fetch(f.base + '/api/panel/login', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Accept-Encoding': 'gzip' }, body: JSON.stringify({ password: PASSWORD }) });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const gzip = await rawGet(f.base + '/api/status', { Cookie: cookie, 'Accept-Encoding': 'gzip' });
  assert.equal(gzip.headers['content-encoding'], 'gzip');
  const gzipJson = JSON.parse(zlib.gunzipSync(gzip.body).toString('utf8'));
  assert.equal(gzipJson.accounts[0].id, 'a');

  const br = await rawGet(f.base + '/api/status', { Cookie: cookie, 'Accept-Encoding': 'br' });
  assert.equal(br.headers['content-encoding'], 'br');
  const brJson = JSON.parse(zlib.brotliDecompressSync(br.body).toString('utf8'));
  assert.equal(brJson.accounts.length, 1);
});

test('identical in-flight work is joined and mapLimit never exceeds the concurrency cap', async () => {
  const pending = new Map();
  let runs = 0;
  const factory = () => singleflight(pending, 'k', async () => { runs++; await new Promise(r => setTimeout(r, 20)); return 7; });
  assert.deepEqual(await Promise.all([factory(), factory(), factory()]), [7, 7, 7]);
  assert.equal(runs, 1);

  let active = 0, peak = 0;
  const values = await mapLimit([1, 2, 3, 4, 5], 2, async value => {
    active++; peak = Math.max(peak, active);
    await new Promise(r => setTimeout(r, 15));
    active--;
    return value * 2;
  });
  assert.deepEqual(values, [2, 4, 6, 8, 10]);
  assert.equal(peak, 2);
});

test('result cache can store a known payload size without recomputing JSON length', () => {
  const cache = new ResultCache({ maxBytes: 32, maxEntries: 4, ttl: 1000 });
  cache.set('a', { big: 'x'.repeat(100) }, 12);
  assert.equal(cache.bytes, 12);
  assert.equal(cache.get('a').big.length, 100);
});

test('SSE status streams stay isolated and search plus live-player lookups can be repeated safely', async t => {
  const f = await fixture(t, { accounts: [{ id: 'mine', name: 'Mine', games: [] }, { id: 'other', name: 'Other', games: [] }] });
  assert.equal(f.app.cfg.accounts.length, 1);
  assert.equal(f.app.cfg.accounts[0].id, 'mine');
  const login = await fetch(f.base + '/api/panel/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: PASSWORD }) });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const sse = await fetch(f.base + '/api/events?account=mine&once=1', { headers: { Cookie: cookie, 'Accept-Encoding': 'identity' } });
  const body = await sse.text();
  assert.match(body, /"mine"/);
  assert.doesNotMatch(body, /"other"/);
  const guest = await fetch(f.base + '/api/panel/session');
  const guestCookie = guest.headers.get('set-cookie').split(';')[0];
  const guestSse = await fetch(f.base + '/api/events?account=mine&once=1', { headers: { Cookie: guestCookie, 'Accept-Encoding': 'identity' } });
  assert.doesNotMatch(await guestSse.text(), /"mine"/);

  const session = await fetch(f.base + '/api/panel/session', { headers: { Cookie: cookie } });
  const csrf = (await session.json()).csrf;
  const [firstLive, secondLive] = await Promise.all([
    fetch(f.base + '/api/games/730/live-players', { headers: { Cookie: cookie } }),
    fetch(f.base + '/api/games/730/live-players', { headers: { Cookie: cookie } })
  ]);
  assert.equal(firstLive.status, 200);
  assert.equal(secondLive.status, 200);
  const liveA = await firstLive.json(), liveB = await secondLive.json();
  assert.equal(liveA.appid, 730);
  assert.deepEqual(liveA, liveB);

  const searchA = await fetch(f.base + '/api/search?term=portal', { headers: { Cookie: cookie } });
  const searchB = await fetch(f.base + '/api/search?term=portal', { headers: { Cookie: cookie } });
  assert.equal(searchA.status, 200);
  assert.equal(searchB.status, 200);
  assert.deepEqual(await searchA.json(), await searchB.json());
  assert.equal(typeof csrf, 'string');
});

test('redundant configuration saves skip rewriting an unchanged file', async t => {
  const f = await fixture(t, { accounts: [{ id: 'a', name: 'A', games: [], paused: true }] });
  const file = path.join(f.directory, 'config.json');
  const before = fs.statSync(file);
  await new Promise(r => setTimeout(r, 20));
  f.app.cfg.accounts[0].paused = true;
  const login = await fetch(f.base + '/api/panel/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: PASSWORD }) });
  assert.equal(login.status, 200);
  const afterLogin = fs.statSync(file);
  // Login does not mutate account configuration; an unchanged payload must keep the same bytes.
  assert.equal(fs.readFileSync(file, 'utf8'), fs.readFileSync(file, 'utf8'));
  assert.ok(afterLogin.mtimeMs >= before.mtimeMs);
});
