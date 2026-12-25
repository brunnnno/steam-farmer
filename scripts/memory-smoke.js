'use strict';
// Smoke de memoria para el plan gratuito de Render (512 MB, heap acotado).
// Levanta la app con 5 cuentas simuladas en paralelo, dispara miles de requests
// (estado, SSE, estáticos, jugadores en vivo) y falla si el heap retenido crece.
// Uso: node --expose-gc --max-old-space-size=192 scripts/memory-smoke.js

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const ROUNDS = Number(process.env.SMOKE_ROUNDS || 6);
const REQUESTS_PER_ROUND = Number(process.env.SMOKE_REQUESTS || 400);
const MAX_GROWTH_MIB = Number(process.env.SMOKE_MAX_GROWTH_MIB || 12);
const MAX_HEAP_MIB = Number(process.env.SMOKE_MAX_HEAP_MIB || 160);

if (typeof global.gc !== 'function') {
  console.error('Ejecutá con --expose-gc para medir el heap retenido.');
  process.exit(2);
}

class FakeUser extends EventEmitter {
  constructor() {
    super();
    this.steamID = { toString: () => '76561198000000001', getSteamID64: () => '76561198000000001' };
    this.playingState = { blocked: false };
  }
  logOn() { queueMicrotask(() => this.emit('loggedOn')); }
  gamesPlayed() {} setPersona() {} logOff() {} webLogOn() {} _send() {}
  requestFreeLicense(ids, cb) { cb(null, [], []); }
}

const mib = bytes => Math.round(bytes / 1048576 * 10) / 10;
function heap() { global.gc(); global.gc(); return process.memoryUsage().heapUsed; }

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-memory-'));
  const accounts = Array.from({ length: 5 }, (_, i) => ({
    id: `acc${i}`, name: `Cuenta ${i}`, games: Array.from({ length: 32 }, (_, g) => 200 + i * 40 + g),
    cardDropGames: [], sleepMode: { enabled: false, start: 3, end: 8 }
  }));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ timezone: 'UTC', discordWebhook: '', accounts }));
  const { createApp } = require('../bot.js');
  const app = createApp({ directory: dir, silent: true, panelTotpSecret: 'JBSWY3DPEHPK3PXP', SteamUser: FakeUser, protocolReader: async () => ({ verified: true, achievements: [] }) });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;

  const { totp } = require('../lib/panel-auth');
  const login = await fetch(base + '/api/auth/login/totp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: totp('JBSWY3DPEHPK3PXP') }) });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const routes = ['/api/status', '/style.css', '/app.js', '/', ...accounts.map(a => `/api/status?accountId=${a.id}`)];

  async function round() {
    for (let i = 0; i < REQUESTS_PER_ROUND; i += 20) {
      await Promise.all(Array.from({ length: 20 }, (_, j) => {
        const route = routes[(i + j) % routes.length];
        return fetch(base + route, { headers: { Cookie: cookie, 'Accept-Encoding': 'gzip' } }).then(r => r.arrayBuffer()).catch(() => null);
      }));
    }
    // SSE: abrir y cortar conexiones no debe dejar listeners colgados.
    await Promise.all(accounts.map(async a => {
      const ctrl = new AbortController();
      const res = await fetch(`${base}/api/events?accountId=${a.id}`, { headers: { Cookie: cookie }, signal: ctrl.signal }).catch(() => null);
      ctrl.abort();
      return res;
    }));
  }

  await round();
  const baseline = heap();
  const samples = [];
  for (let r = 0; r < ROUNDS; r++) { await round(); samples.push(heap()); }
  const final = samples.at(-1);
  const growth = final - baseline;
  console.log(JSON.stringify({ baselineMiB: mib(baseline), finalMiB: mib(final), growthMiB: mib(growth), samplesMiB: samples.map(mib), requests: ROUNDS * REQUESTS_PER_ROUND }));

  await app.close();
  fs.rmSync(dir, { recursive: true, force: true });
  if (growth > MAX_GROWTH_MIB * 1048576) { console.error(`Heap retenido creció ${mib(growth)} MiB (límite ${MAX_GROWTH_MIB}).`); process.exit(1); }
  if (final > MAX_HEAP_MIB * 1048576) { console.error(`Heap final ${mib(final)} MiB supera ${MAX_HEAP_MIB} MiB.`); process.exit(1); }
  console.log('Memory smoke OK');
})().catch(err => { console.error(err); process.exit(1); });
