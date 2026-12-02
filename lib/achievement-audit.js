'use strict';
// Auditor de residuos: analiza el estado personal de logros de un juego, sin escribir nada.
//
// - Fecha residual: el bit del logro está en 0 pero Steam conserva una fecha de desbloqueo en
//   achievement_blocks. Si además el contador del perfil (Player.GetAchievementsProgress) cuenta más
//   logros que el bitmask, el perfil probablemente lo sigue mostrando: es un residuo real.
// - Contador del perfil distinto del estado real (bitmask).
// - Riesgo de re-desbloqueo: logro bloqueado cuyo contador ya alcanzó la meta; el juego puede
//   volver a desbloquearlo la próxima vez que se abra.
const { parseSnapshot } = require('./steam-protocol');
const { uint } = require('./achievement-compatibility');

const MAX_LISTED = 32;

function auditSnapshot(snapshot, id, { suppressKeys = new Set() } = {}) {
  // Siempre sobre los valores reales: nunca sobre los "reconciliados" con el resumen de biblioteca.
  const raw = Array.isArray(snapshot?._rawStats) ? { ...snapshot, stats: snapshot._rawStats } : snapshot;
  const view = parseSnapshot(raw, id);
  const times = new Map((snapshot.achievement_blocks || []).map(b => [Number(b.achievement_id), b.unlock_time || []]));
  const residual = [], risks = [];
  let statsUnlocked = 0;
  for (const row of view.achievements) {
    if (row.unlocked === true) { statsUnlocked++; continue; }
    if (row.unlocked !== false) continue;
    const unlockTime = Number(times.get(row.statId)?.[row.bitIndex] || 0);
    if (unlockTime > 0) {
      residual.push({
        apiname: row.apiname, name: row.name, statId: row.statId, bitIndex: row.bitIndex,
        unlockTime, recentPanelRemoval: suppressKeys.has(`${row.statId}:${row.bitIndex}`),
        canClean: !row.serverControlled
      });
    }
    const p = row.progressDetails;
    if (p?.interpreted && Number.isFinite(p.currentValue) && Number.isFinite(p.maximum) && p.maximum > 0 && p.currentValue >= p.maximum) {
      risks.push({ apiname: row.apiname, name: row.name, statName: p.statName, current: p.currentValue, goal: p.maximum });
    }
  }
  const summary = snapshot.librarySummary;
  const libraryUnlocked = uint(summary?.unlocked) && uint(summary?.total) ? Number(summary.unlocked) : null;
  const libraryExtra = libraryUnlocked === null ? null : libraryUnlocked - statsUnlocked;
  const recent = residual.filter(r => r.recentPanelRemoval).length;
  // Evidencia: el perfil cuenta más logros que el bitmask y hay fechas residuales que lo explican.
  const profileShowsResidue = libraryExtra !== null && libraryExtra > 0 && residual.length > 0;
  const pendingLibraryUpdate = libraryExtra !== null && libraryExtra > 0 && libraryExtra <= recent && recent === residual.length;
  let status = 'clean';
  if (residual.length && !pendingLibraryUpdate && (profileShowsResidue || libraryUnlocked === null)) status = 'residue';
  else if (pendingLibraryUpdate) status = 'pending';
  else if (risks.length || (libraryExtra !== null && libraryExtra !== 0)) status = 'warning';
  return {
    appid: Number(id),
    total: view.achievements.length,
    statsUnlocked,
    libraryUnlocked,
    libraryMismatch: libraryExtra !== null && libraryExtra !== 0,
    profileShowsResidue,
    pendingLibraryUpdate,
    verifiedByLibrary: libraryUnlocked !== null,
    residualCount: residual.length,
    residual: residual.slice(0, MAX_LISTED),
    cleanable: residual.filter(r => r.canClean).map(r => r.apiname).slice(0, 8192),
    reunlockRiskCount: risks.length,
    reunlockRisks: risks.slice(0, 16),
    status
  };
}

function auditListedGames(acc) {
  const ids = new Set();
  for (const raw of acc?.games || []) { const n = Number(raw); if (Number.isInteger(n) && n > 0) ids.add(n); }
  for (const item of acc?.platinumBacklog || []) { const n = Number(item?.appid ?? item); if (Number.isInteger(n) && n > 0) ids.add(n); }
  return [...ids].slice(0, 64).map(appid => ({ appid, name: acc?.gameNames?.[appid] || `AppID ${appid}` }));
}

// Escanea un lote acotado (para no bloquear el servidor ni gastar RAM en Render).
async function auditBatch(client, games, cursor, { read, suppressKeysFor = () => new Set(), batchSize = 6, timeoutMs = 2500 } = {}) {
  if (!Number.isInteger(cursor) || cursor < 0 || cursor > games.length) throw Object.assign(new Error('Invalid audit position.'), { status: 400 });
  const identity = client?.steamID?.toString();
  const current = () => { if (!identity || client.steamID?.toString() !== identity) throw Object.assign(new Error('Steam changed during the audit.'), { status: 409 }); };
  const results = [];
  for (const game of games.slice(cursor, cursor + batchSize)) {
    current();
    try {
      const snapshot = await read(client, game.appid, { timeoutMs, skipReconcile: true });
      current();
      results.push({ name: game.name, readable: true, ...auditSnapshot(snapshot, game.appid, { suppressKeys: suppressKeysFor(game.appid) }) });
    } catch (err) {
      current();
      const noAchievements = /schema|achievement definitions|no achievement/i.test(String(err?.message || ''));
      results.push({ appid: game.appid, name: game.name, readable: false, status: noAchievements ? 'no_achievements' : 'unreadable', message: noAchievements ? 'Sin logros o sin esquema de Steam.' : 'Steam no respondió la lectura de este juego.' });
    }
  }
  const nextCursor = cursor + results.length;
  return { cursor, nextCursor, totalGames: games.length, complete: nextCursor >= games.length, games: results, checkedAt: new Date().toISOString(), writesSent: 0 };
}

module.exports = { auditSnapshot, auditListedGames, auditBatch };
