'use strict';
// Puntos de restauración por juego: una foto compacta del estado personal (stats crudos + CRC + hash
// del esquema) guardada antes de cada cambio. Se puede comparar y restaurar con verificación.
const crypto = require('node:crypto');
const fs = require('node:fs');
const { atomicWrite } = require('./core');
const { parseSnapshot, getParsedSchema, noteAchievementWrites } = require('./steam-protocol');
const { uint } = require('./achievement-compatibility');
const { decodeFloat } = require('./float-progress');

const fail = (message, status = 409) => Object.assign(new Error(message), { status });
const SQL = `
CREATE TABLE IF NOT EXISTS steamfarmer_restore_points (
  id UUID PRIMARY KEY,
  steam_id TEXT NOT NULL,
  appid BIGINT NOT NULL CHECK (appid > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reason TEXT NOT NULL,
  summary JSONB NOT NULL,
  payload JSONB NOT NULL
);
CREATE INDEX IF NOT EXISTS steamfarmer_restore_points_game_idx ON steamfarmer_restore_points (steam_id, appid, created_at DESC);
`;
const MAX_STATS = 4096;

const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const rawStatsOf = snapshot => (Array.isArray(snapshot?._rawStats) ? snapshot._rawStats : snapshot?.stats || []);

function pointFromSnapshot(snapshot, appid, { reason = 'Punto manual', source = 'auto', now = Date.now() } = {}) {
  if (!snapshot?.schema?.length || !Object.hasOwn(snapshot, 'crc_stats')) throw fail('Steam no devolvió un estado completo para guardar el punto.');
  const stats = rawStatsOf(snapshot)
    .filter(s => uint(s.stat_id) && uint(s.stat_value))
    .map(s => [Number(s.stat_id), Number(s.stat_value) >>> 0])
    .sort((a, b) => a[0] - b[0]);
  if (stats.length > MAX_STATS) throw fail('Este juego excede el tamaño acotado de un punto de restauración.');
  const view = parseSnapshot({ ...snapshot, stats: stats.map(([stat_id, stat_value]) => ({ stat_id, stat_value })) }, appid);
  return {
    id: crypto.randomUUID(),
    appid: Number(appid),
    createdAt: new Date(now).toISOString(),
    reason: String(reason).slice(0, 120),
    source: source === 'manual' ? 'manual' : 'auto',
    summary: {
      unlocked: view.achievements.filter(a => a.unlocked === true).length,
      total: view.achievements.length,
      statCount: stats.length,
      statsHash: sha(JSON.stringify(stats)),
      crc: Number(snapshot.crc_stats) >>> 0
    },
    payload: { schemaHash: sha(Buffer.from(snapshot.schema)), stats }
  };
}

class RestorePointStore {
  constructor({ pool = null, file = null, perGame = 20, localPerGame = 10, localGames = 48, localAccounts = 16 } = {}) {
    this.pool = pool;
    this.file = file;
    this.perGame = perGame;
    this.localPerGame = localPerGame;
    this.localGames = localGames;
    this.localAccounts = localAccounts;
    this.schemaReady = null;
    this.chain = Promise.resolve();
  }
  status() { return { mode: this.pool ? 'postgres' : 'local', persistent: Boolean(this.pool), perGame: this.pool ? this.perGame : this.localPerGame }; }
  async ensureSchema() {
    if (!this.pool) return false;
    if (!this.schemaReady) this.schemaReady = this.pool.query(SQL).then(() => true, err => { this.schemaReady = null; throw err; });
    return this.schemaReady;
  }
  _readLocal() {
    if (!this.file || !fs.existsSync(this.file)) return {};
    try { const data = JSON.parse(fs.readFileSync(this.file, 'utf8')); return data && typeof data === 'object' ? data : {}; } catch { return {}; }
  }
  _serial(task) {
    const run = this.chain.catch(() => {}).then(task);
    this.chain = run.catch(() => {});
    return run;
  }
  async latest(steamId, appid) { return (await this.list(steamId, appid))[0] || null; }
  save(steamId, appid, snapshot, { reason, source = 'auto', now = Date.now() } = {}) {
    return this._serial(async () => {
      if (!/^765\d{14}$/.test(String(steamId || ''))) throw fail('Cuenta de Steam inválida para el punto de restauración.');
      const point = pointFromSnapshot(snapshot, appid, { reason, source, now });
      // Sin cambios desde el último punto automático: no se duplica.
      const last = await this._latestRaw(steamId, appid);
      if (source !== 'manual' && last?.summary?.statsHash === point.summary.statsHash) return { ...last, deduplicated: true };
      if (this.pool) {
        await this.ensureSchema();
        await this.pool.query(
          `INSERT INTO steamfarmer_restore_points (id, steam_id, appid, created_at, reason, summary, payload) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb)`,
          [point.id, String(steamId), point.appid, point.createdAt, point.reason, JSON.stringify({ ...point.summary, source: point.source }), JSON.stringify(point.payload)]
        );
        await this.pool.query(
          `DELETE FROM steamfarmer_restore_points WHERE id IN (SELECT id FROM steamfarmer_restore_points WHERE steam_id = $1 AND appid = $2 ORDER BY created_at DESC OFFSET $3)`,
          [String(steamId), point.appid, this.perGame]
        );
        return point;
      }
      if (!this.file) throw fail('No hay almacenamiento para puntos de restauración.', 503);
      const data = this._readLocal();
      const account = (data[steamId] ||= {});
      account[point.appid] = [point, ...(account[point.appid] || [])].slice(0, this.localPerGame);
      // Límites del modo local (sin PostgreSQL): pocos juegos y pocas cuentas, para cuidar disco y RAM.
      const games = Object.entries(account).sort((a, b) => Date.parse(b[1][0]?.createdAt || 0) - Date.parse(a[1][0]?.createdAt || 0));
      for (const [key] of games.slice(this.localGames)) delete account[key];
      const accounts = Object.entries(data).sort((a, b) => latestOf(b[1]) - latestOf(a[1]));
      for (const [key] of accounts.slice(this.localAccounts)) delete data[key];
      atomicWrite(this.file, data);
      return point;
    });
  }
  async _latestRaw(steamId, appid) {
    if (this.pool) {
      await this.ensureSchema();
      const r = await this.pool.query(`SELECT id, appid, created_at, reason, summary FROM steamfarmer_restore_points WHERE steam_id = $1 AND appid = $2 ORDER BY created_at DESC LIMIT 1`, [String(steamId), Number(appid)]);
      return r.rows?.[0] ? rowToPoint(r.rows[0]) : null;
    }
    return this._readLocal()[steamId]?.[Number(appid)]?.[0] || null;
  }
  async list(steamId, appid) {
    if (this.pool) {
      await this.ensureSchema();
      const r = await this.pool.query(`SELECT id, appid, created_at, reason, summary FROM steamfarmer_restore_points WHERE steam_id = $1 AND appid = $2 ORDER BY created_at DESC LIMIT $3`, [String(steamId), Number(appid), this.perGame]);
      return (r.rows || []).map(rowToPoint);
    }
    return (this._readLocal()[steamId]?.[Number(appid)] || []).map(({ payload, ...rest }) => rest);
  }
  async get(steamId, id) {
    if (!/^[0-9a-f-]{36}$/i.test(String(id || ''))) return null;
    if (this.pool) {
      await this.ensureSchema();
      const r = await this.pool.query(`SELECT id, appid, created_at, reason, summary, payload FROM steamfarmer_restore_points WHERE steam_id = $1 AND id = $2`, [String(steamId), String(id)]);
      return r.rows?.[0] ? rowToPoint(r.rows[0], true) : null;
    }
    for (const points of Object.values(this._readLocal()[steamId] || {})) {
      const found = points.find(p => p.id === id);
      if (found) return found;
    }
    return null;
  }
}
function latestOf(account) { return Math.max(0, ...Object.values(account || {}).map(list => Date.parse(list?.[0]?.createdAt || 0) || 0)); }
function rowToPoint(row, withPayload = false) {
  const parse = v => (typeof v === 'string' ? JSON.parse(v) : v);
  const summary = parse(row.summary) || {};
  return {
    id: row.id, appid: Number(row.appid), createdAt: new Date(row.created_at).toISOString(), reason: row.reason,
    source: summary.source || 'auto', summary,
    ...(withPayload ? { payload: parse(row.payload) } : {})
  };
}

function writableStatIds(snapshot, id) {
  const root = getParsedSchema(snapshot);
  const definition = root?.[String(id)] || (root?.stats ? root : null);
  const writable = new Map();
  for (const [key, stat] of Object.entries(definition?.stats || {})) {
    if (!/^\d+$/.test(key) || !stat) continue;
    const type = String(stat.type).toUpperCase();
    if (!['1', 'INT', '2', 'FLOAT', '4', 'ACHIEVEMENTS'].includes(type)) continue;
    const trusted = ['1', 'true'].includes(String(stat.bSetByTrustedGS ?? '0').toLowerCase());
    const protectedStat = Boolean(Number(stat.permission || 0) & 2) || trusted;
    writable.set(Number(key), { name: stat.name || `Stat ${key}`, type, protected: protectedStat, achievementBlock: ['4', 'ACHIEVEMENTS'].includes(type), bits: stat.bits || {} });
  }
  return writable;
}

// Diferencias entre el estado actual y un punto: qué logros cambian, qué contadores y qué queda protegido.
function diffRestorePoint(point, current, id) {
  if (!point?.payload?.stats) throw fail('El punto de restauración está incompleto.');
  if (point.payload.schemaHash !== sha(Buffer.from(current.schema || []))) {
    return { conflict: 'schema_changed', message: 'El juego cambió su lista de logros/estadísticas desde este punto. No se puede restaurar con seguridad.', changes: [], protectedStats: [], unlock: [], lock: [], counters: [] };
  }
  const target = new Map(point.payload.stats.map(([k, v]) => [Number(k), Number(v) >>> 0]));
  const now = new Map(rawStatsOf(current).map(s => [Number(s.stat_id), Number(s.stat_value) >>> 0]));
  const defs = writableStatIds(current, id);
  const changes = [], protectedStats = [], counters = [];
  for (const statId of [...new Set([...target.keys(), ...now.keys()])].sort((a, b) => a - b)) {
    const def = defs.get(statId);
    if (!def) continue;
    const before = now.get(statId) ?? 0, after = target.get(statId) ?? 0;
    if (before === after) continue;
    const changedBitsProtected = def.achievementBlock && Object.entries(def.bits).some(([bit, b]) => ((before ^ after) >>> Number(bit)) & 1 && Number(b?.permission || 0) & 2);
    if (def.protected || changedBitsProtected) { protectedStats.push({ statId, name: def.name }); continue; }
    changes.push({ stat_id: statId, stat_value: after });
    if (!def.achievementBlock) {
      const float = ['2', 'FLOAT'].includes(def.type);
      counters.push({ statId, name: def.name, type: float ? 'FLOAT' : 'INT', before: float ? decodeFloat(before) : before | 0, after: float ? decodeFloat(after) : after | 0 });
    }
  }
  const asSnapshot = map => ({ ...current, stats: [...map].map(([stat_id, stat_value]) => ({ stat_id, stat_value })) });
  const effective = new Map(now);
  for (const c of changes) effective.set(c.stat_id, c.stat_value);
  const beforeRows = new Map(parseSnapshot(asSnapshot(now), id).achievements.map(r => [r.apiname, r]));
  const unlock = [], lock = [];
  for (const row of parseSnapshot(asSnapshot(effective), id).achievements) {
    const prev = beforeRows.get(row.apiname);
    if (!prev || prev.unlocked === row.unlocked) continue;
    (row.unlocked ? unlock : lock).push({ apiname: row.apiname, name: row.name, statId: row.statId, bitIndex: row.bitIndex });
  }
  return { conflict: null, changes, protectedStats, unlock, lock, counters };
}

async function restoreFromPoint(client, id, point, { read, send, timeoutMs = 8000 } = {}) {
  const identity = client?.steamID?.toString();
  if (!identity || typeof client._send !== 'function' || client.playingState?.blocked) throw fail('Se necesita la cuenta de Steam conectada y libre para restaurar.');
  const current = () => { if (client.steamID?.toString() !== identity || client.playingState?.blocked) throw fail('La sesión de Steam cambió durante la restauración.'); };
  const initial = await read(client, id, { timeoutMs, skipLibrarySummary: true });
  current();
  const diff = diffRestorePoint(point, initial, id);
  if (diff.conflict) throw fail(diff.message);
  if (!diff.changes.length) return { outcome: 'already', message: 'El juego ya está en el estado de este punto.', ...summaryOf(diff), mismatches: [] };
  noteAchievementWrites(client, id, [...diff.lock.map(r => ({ ...r, action: 'remove' })), ...diff.unlock.map(r => ({ ...r, action: 'unlock' }))]);
  const target = new Map(diff.changes.map(c => [c.stat_id, c.stat_value]));
  const base = { game_id: String(id), settor_steam_id: identity, settee_steam_id: identity };
  const mismatchesOf = snap => {
    const values = new Map(rawStatsOf(snap).map(s => [Number(s.stat_id), Number(s.stat_value) >>> 0]));
    return [...target].filter(([statId, value]) => (values.get(statId) ?? 0) !== value).map(([statId]) => statId);
  };
  // Fase 1: explicit_reset permite bajar valores y bits. Fase 2 (si hace falta): sube lo que quedó abajo.
  let ack = await send(client, { ...base, crc_stats: initial.crc_stats, explicit_reset: true, stats: diff.changes }, { timeoutMs });
  current();
  let final = await read(client, id, { timeoutMs, skipLibrarySummary: true });
  current();
  let pending = mismatchesOf(final);
  if (pending.length) {
    ack = await send(client, { ...base, crc_stats: final.crc_stats, explicit_reset: false, stats: pending.map(statId => ({ stat_id: statId, stat_value: target.get(statId) })) }, { timeoutMs });
    current();
    final = await read(client, id, { timeoutMs, skipLibrarySummary: true });
    current();
    pending = mismatchesOf(final);
  }
  const clean = Number(ack?.eresult) === 1 && !ack?.stats_out_of_date && !(ack?.stats_failed_validation || []).length;
  const outcome = pending.length ? 'partial' : clean ? 'confirmed' : 'observed';
  return {
    outcome,
    message: outcome === 'confirmed'
      ? 'Steam confirmó la restauración y una lectura nueva coincide con el punto.'
      : outcome === 'observed' ? 'Una lectura nueva coincide con el punto, aunque la respuesta de Steam no fue limpia.'
        : `Steam no aplicó ${pending.length} estadística${pending.length === 1 ? '' : 's'}. Revisá el estado antes de reintentar.`,
    ...summaryOf(diff),
    mismatches: pending
  };
}
function summaryOf(diff) {
  return { unlock: diff.unlock.map(r => r.name), lock: diff.lock.map(r => r.name), counters: diff.counters, changedStats: diff.changes.length, skippedProtected: diff.protectedStats };
}

module.exports = { RestorePointStore, pointFromSnapshot, diffRestorePoint, restoreFromPoint, RESTORE_POINTS_SQL: SQL };
