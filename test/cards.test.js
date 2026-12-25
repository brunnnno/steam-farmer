'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const { estimateCardBatchNet, fetchSellableCards, parseCraftableBadges, craftSteamBadge } = require('../lib/steam-data');

function ui(t, responder) {
  const dom = new JSDOM(fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8'), { url: 'https://panel.example', runScripts: 'outside-only' });
  t.after(() => dom.window.close());
  const w = dom.window;
  w.AbortSignal = AbortSignal;
  w.AbortController = AbortController;
  w.intervals = [];
  w.setInterval = (callback, delay) => { w.intervals.push({ callback, delay }); return w.intervals.length; };
  w.confirm = () => true;
  w.fetch = async (url, opts) => ({ ok: true, status: 200, json: async () => responder(url, opts) });
  w.eval(fs.readFileSync(path.join(__dirname, '../public/achievement-rarity.js'), 'utf8'));
  w.eval(fs.readFileSync(path.join(__dirname, '../public/achievement-availability.js'), 'utf8'));
  w.eval(fs.readFileSync(path.join(__dirname, '../public/draft-settings.js'), 'utf8'));
  w.eval(fs.readFileSync(path.join(__dirname, '../public/achievement-live.js'), 'utf8'));
  w.eval(fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8') + `\nwindow.testUI={load:loadStatus,authenticate:()=>{csrf='test';},select:id=>{activeAccountId=id;},activate:a=>{active=a;}};`);
  w.testUI.select('a');
  return w;
}

test('el inventario de cromos pagina, rechaza respuestas inválidas y solo marca sets con 5 cromos distintos', async () => {
  const pages = [];
  const inv = await fetchSellableCards('76561198000000001', 'sessionid=sess; steamLoginSecure=1', {
    request: async url => {
      pages.push(url);
      if (url.includes('start_assetid=2')) {
        return { body: JSON.stringify({
          success: 1,
          assets: [{ assetid: '3', classid: '30', instanceid: '0', amount: 1 }],
          descriptions: [{ classid: '30', instanceid: '0', marketable: 1, name: 'Cromo C', market_hash_name: '730-C', type: 'Cromo', market_fee_app: 730 }]
        }) };
      }
      return { body: JSON.stringify({
        success: 1,
        more_items: 1,
        last_assetid: '2',
        assets: [
          { assetid: '1', classid: '10', instanceid: '0', amount: 1 },
          { assetid: '2', classid: '20', instanceid: '0', amount: 1 }
        ],
        descriptions: [
          { classid: '10', instanceid: '0', marketable: 1, name: 'Cromo A', market_hash_name: '730-A', type: 'Cromo', market_fee_app: 730 },
          { classid: '20', instanceid: '0', marketable: 1, name: 'Cromo B', market_hash_name: '730-B', type: 'Trading Card', market_fee_app: 730 }
        ]
      }) };
    }
  });
  assert.equal(pages.length, 2);
  assert.equal(inv.totalCards, 3);
  assert.equal(inv.craftableSets.length, 0, 'three distinct cards are not a complete badge');

  await assert.rejects(
    () => fetchSellableCards('76561198000000001', 'sessionid=sess', { request: async () => ({ body: '<html>login</html>' }) }),
    /inventario de cromos/
  );
  await assert.rejects(
    () => fetchSellableCards('76561198000000001', 'sessionid=sess', { request: async () => ({ body: JSON.stringify({ success: false, Error: 'inventario privado' }) }) }),
    /inventario privado/
  );

  const fiveSame = estimateCardBatchNet(Array.from({ length: 5 }, () => ({ appid: 730, name: 'Cromo A', marketHashName: '730-A', buyerCents: 10 })));
  assert.equal(fiveSame.craftableSets.length, 0);
  const fiveDistinct = estimateCardBatchNet(['A', 'B', 'C', 'D', 'E'].map(name => ({ appid: 730, name, marketHashName: '730-' + name, buyerCents: 10 })));
  assert.equal(fiveDistinct.craftableSets.length, 1);
});

test('el parser de insignias reconoce sets listos en inglés y en español', () => {
  const english = '<div class="badge_row"><a class="badge_row_overlay" href="https://steamcommunity.com/my/gamecards/730/"></a><div class="badge_title">Counter-Strike 2</div><div class="badge_craft_button">Ready to craft</div></div>';
  const spanish = '<div class="badge_row"><a class="badge_row_overlay" href="https://steamcommunity.com/my/gamecards/440/"></a><div class="badge_title">Team Fortress 2</div><span>Listo para fabricar</span></div>';
  assert.deepEqual(parseCraftableBadges(english).map(b => b.appid), [730]);
  assert.deepEqual(parseCraftableBadges(spanish).map(b => b.appid), [440]);
});

test('fabricar una insignia informa el resultado real de Steam en español', async () => {
  const ok = await craftSteamBadge('76561198000000001', 'sessionid=sess123; steamLoginSecure=1', {
    appid: 730,
    request: async () => ({ body: JSON.stringify({ success: 1, Badge: { title: 'CS2', xp: 100 }, playerlevel: 12, rgDroppedItems: [] }) })
  });
  assert.equal(ok.success, true);
  assert.match(ok.message, /Insignia fabricada/);
  const fail = await craftSteamBadge('76561198000000001', 'sessionid=sess123; steamLoginSecure=1', {
    appid: 730,
    request: async () => ({ body: JSON.stringify({ success: 0 }) })
  });
  assert.equal(fail.success, false);
  assert.match(fail.message, /No se pudo fabricar/);
});

test('el panel de cromos muestra el escaneo, las insignias listas y no vende sin revisar el inventario', async t => {
  const calls = [];
  const account = {
    id: 'a', name: 'Owner', games: [220], gameNames: { 220: 'Manual' }, connected: true, webSessionReady: true,
    cardFarming: true, cardsReady: true, isFarming: true, runningGames: [240],
    cardDropGames: [{ appid: 240, name: 'Counter-Strike: Source', remaining: 3 }],
    craftableBadges: [{ appid: 730, name: 'Counter-Strike 2', craftable: true }],
    badgePagesScanned: 2, cardScanAt: '2026-10-13T16:00:00Z',
    sleepMode: { enabled: false, start: 3, end: 8 }
  };
  const w = ui(t, (url, opts) => {
    calls.push({ url, body: opts?.body ? JSON.parse(opts.body) : null });
    if (url === '/api/status') return { accounts: [account], presets: [], timezone: 'UTC' };
    if (url.startsWith('/api/cards/inventory')) {
      return {
        totalCards: 1,
        cards: [{ assetid: '9001', name: 'Cromo A', type: 'Cromo' }],
        estimate: { formattedNetUsd: '$0.08', formattedGrossUsd: '$0.10', valveFeeCents: 1, developerFeeCents: 1 },
        craftableSets: []
      };
    }
    if (url === '/api/cards/sell') return { soldCount: 1, processedCount: 1, message: 'Se publicó 1 cromo en el Mercado de Steam.' };
    if (url === '/api/badges/craft') return { success: true, message: 'Insignia fabricada para el AppID 730.' };
    if (url === '/api/cards/rescan') return { success: true, cardDropGames: account.cardDropGames, badgePagesScanned: 2, cardError: '' };
    return {};
  });
  w.testUI.authenticate();
  await w.testUI.load();
  const panel = w.document.getElementById('cardsPanel');
  panel.open = true;
  assert.match(w.document.getElementById('cardsSummary').textContent, /1 juego · 3 pendientes/);
  assert.match(w.document.getElementById('cardsUpdated').textContent, /Último escaneo/);
  assert.doesNotMatch(w.document.getElementById('cardsPanel').textContent, /Last scan|pending drops|Quick-Sell/);
  assert.equal(w.document.getElementById('craftableBadgesCount').textContent, '1 lista');
  assert.match(w.document.getElementById('craftableBadgesList').textContent, /Counter-Strike 2/);
  assert.equal(w.document.getElementById('quickSellCardsBtn').disabled, true);

  w.document.getElementById('quickSellCardsBtn').disabled = false;
  w.document.getElementById('quickSellCardsBtn').click();
  await new Promise(r => setImmediate(r));
  assert.equal(calls.some(c => c.url === '/api/cards/sell'), false, 'selling without an inventory review is blocked');

  w.document.getElementById('loadInventoryCardsBtn').click();
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.equal(w.document.getElementById('quickSellCardsBtn').disabled, false);
  assert.match(w.document.getElementById('marketCardsList').textContent, /Cromo A/);
  assert.match(w.document.getElementById('marketEarningsEstimate').textContent, /Ganancia neta estimada/);

  w.document.getElementById('quickSellCardsBtn').click();
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.ok(calls.some(c => c.url === '/api/cards/sell'));

  w.document.querySelector('#craftableBadgesList button').click();
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.ok(calls.some(c => c.url === '/api/badges/craft' && c.body?.appid === 730));
});

test('salud de la cuenta usa una grilla de tres columnas y el resumen no incluye automatización', async t => {
  const css = fs.readFileSync(path.join(__dirname, '../public/style.css'), 'utf8');
  assert.match(css, /\.health-checks \{ display: grid; grid-template-columns: repeat\(3, minmax\(0, 1fr\)\)/);
  const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
  assert.match(html, /id="healthRefreshBtn"/);
  assert.doesNotMatch(html, /id="automationsPanel"/);
  assert.doesNotMatch(html, /Centro de Tareas/);
  const htmlDom = new JSDOM(html);
  t.after(() => htmlDom.window.close());
  assert.equal(htmlDom.window.document.getElementById('langSelect'), null);
  assert.ok(htmlDom.window.document.querySelector('#healthPanel #healthRefreshBtn'));
  assert.equal(htmlDom.window.document.querySelector('#healthPanel .sam-row-actions #healthRefreshBtn'), null);
});
