'use strict';
// Centro de salud: junta en un solo informe el estado que antes estaba repartido por todo el panel.
// Cada chequeo tiene nivel (ok · info · warn · error), detalle y, si hace falta, qué hacer.
const RANK = { ok: 0, info: 1, warn: 2, error: 3 };

function check(id, label, level, detail, action = null) {
  return { id, label, level, detail, ...(action ? { action } : {}) };
}

function buildHealthReport({ acc = {}, st = {}, journal = null, persistence = null, restorePoints = null, memory = null, timedJobs = [], retryJobs = [], push = null, now = Date.now() } = {}) {
  const checks = [];

  // 1. Conexión con Steam
  if (!st.connected) {
    checks.push(check('steam', 'Conexión con Steam', 'error', st.error || 'La cuenta no está conectada a Steam.', 'Esperá la reconexión automática o volvé a iniciar sesión desde “Opciones de cuenta”.'));
  } else if (st.isCollisionPaused) {
    checks.push(check('steam', 'Conexión con Steam', 'warn', 'Conectada, pero en pausa porque estás jugando en otro dispositivo.', 'Se reanuda sola al cerrar el juego en tu PC.'));
  } else {
    checks.push(check('steam', 'Conexión con Steam', 'ok', 'Conectada y disponible.'));
  }
  if (st.connected && st.tokenAccountMatches === false) {
    checks.push(check('token', 'Identidad de la sesión', 'error', 'El token guardado no corresponde a esta cuenta de Steam.', 'Cerrá sesión de esta cuenta y volvé a vincularla.'));
  }

  // 2. Sesión web (cromos, mercado, insignias, vitrinas)
  if (st.connected) {
    checks.push(st.webCookies
      ? check('web', 'Sesión web de Steam', 'ok', 'Lista para cromos, insignias, mercado y perfil.')
      : check('web', 'Sesión web de Steam', 'warn', 'Todavía no hay sesión web: cromos, mercado e insignias no van a funcionar.', 'Suele resolverse sola en un minuto; si no, tocá “Refrescar sesión de Steam”.'));
  }

  // 3. Farmeo
  const games = Array.isArray(st.playedGames) ? st.playedGames.length : 0;
  if (acc.paused || st.isPaused) checks.push(check('farming', 'Farmeo de horas', 'info', 'En pausa manual.'));
  else if (st.isSleepPaused) checks.push(check('farming', 'Farmeo de horas', 'info', 'En horario de descanso configurado.'));
  else if (st.connected && st.isFarming) checks.push(check('farming', 'Farmeo de horas', 'ok', `Farmeando ${games} juego${games === 1 ? '' : 's'}.`));
  else if (st.connected) checks.push(check('farming', 'Farmeo de horas', 'info', 'Conectado sin juegos en curso.'));

  // 4. Programas automáticos de logros
  const paused = timedJobs.filter(j => j.pauseReason || j.pausedByCollision || j.pausedManually);
  const failed = timedJobs.reduce((n, j) => n + (Number(j.failedCount) || 0), 0) + retryJobs.reduce((n, j) => n + (Number(j.failedCount) || 0), 0);
  if (failed) {
    checks.push(check('scheduler', 'Programas de logros', 'warn', `${failed} logro${failed === 1 ? '' : 's'} programado${failed === 1 ? '' : 's'} fallaron.`, 'Revisalos en “Orden de Desbloqueo” y tocá “Reintentar fallidos”.'));
  } else if (paused.some(j => j.pauseReason === 'offline')) {
    checks.push(check('scheduler', 'Programas de logros', 'warn', 'Hay programas esperando que vuelva la conexión con Steam.', 'Se reanudan solos y corren el plan por el tiempo perdido.'));
  } else if (timedJobs.length) {
    checks.push(check('scheduler', 'Programas de logros', paused.length ? 'info' : 'ok', `${timedJobs.length} programa${timedJobs.length === 1 ? '' : 's'} activo${timedJobs.length === 1 ? '' : 's'}${paused.length ? `, ${paused.length} en pausa` : ''}.`));
  } else {
    checks.push(check('scheduler', 'Programas de logros', 'ok', 'Sin programas activos.'));
  }

  // 5. Persistencia: lo que se pierde si Render reinicia
  if (persistence) {
    checks.push(persistence.available === false
      ? check('config', 'Configuración y sesiones', 'error', 'PostgreSQL no responde: los cambios de configuración no se están guardando.', 'Revisá APP_DATABASE_URL en Render.')
      : check('config', 'Configuración y sesiones', 'ok', 'Guardadas y cifradas en PostgreSQL.'));
  } else {
    checks.push(check('config', 'Configuración y sesiones', 'warn', 'Guardadas en el disco del servidor: en Render gratuito se pierden con cada reinicio o redeploy.', 'Configurá APP_DATABASE_URL y APP_STATE_KEY.'));
  }
  if (journal) {
    if (journal.persistent && journal.available === false) checks.push(check('history', 'Historial de cambios', 'error', 'PostgreSQL del historial no responde: los cambios de logros quedan bloqueados.', 'Revisá ACHIEVEMENT_DATABASE_URL.'));
    else if (journal.persistent) checks.push(check('history', 'Historial de cambios', 'ok', 'Guardado en PostgreSQL.'));
    else checks.push(check('history', 'Historial de cambios', 'warn', 'Local: se pierde si Render reinicia.', 'Configurá ACHIEVEMENT_DATABASE_URL.'));
  }
  if (restorePoints) {
    checks.push(restorePoints.persistent
      ? check('restore', 'Puntos de restauración', 'ok', `En PostgreSQL (últimos ${restorePoints.perGame} por juego).`)
      : check('restore', 'Puntos de restauración', 'warn', `Locales (últimos ${restorePoints.perGame} por juego): se pierden si Render reinicia.`, 'Configurá ACHIEVEMENT_DATABASE_URL.'));
  }

  // 6. Memoria del servidor (plan gratuito: 512 MB)
  if (memory && memory.heapLimit > 0) {
    const ratio = memory.heapUsed / memory.heapLimit;
    const mib = v => Math.round(v / 1048576);
    const detail = `Heap ${mib(memory.heapUsed)} de ${mib(memory.heapLimit)} MiB · RSS ${mib(memory.rss || 0)} MiB.`;
    checks.push(ratio >= 0.85
      ? check('memory', 'Memoria del servidor', 'error', detail, 'Cerrá escaneos grandes o tocá “Optimizar RAM”.')
      : ratio >= 0.7 ? check('memory', 'Memoria del servidor', 'warn', detail, 'Evitá escanear la biblioteca completa en paralelo con otros procesos.')
        : check('memory', 'Memoria del servidor', 'ok', detail));
  }

  // 7. Notificaciones push
  if (push) {
    if (!push.available) checks.push(check('push', 'Notificaciones', 'info', 'No disponibles en este servidor.'));
    else if (push.subscriptions > 0) checks.push(check('push', 'Notificaciones', 'ok', `Activas en ${push.subscriptions} dispositivo${push.subscriptions === 1 ? '' : 's'}.`));
    else checks.push(check('push', 'Notificaciones', 'info', 'Desactivadas.', 'Activálas para enterarte de logros, fallos y pausas sin abrir el panel.'));
  }

  const overall = checks.reduce((worst, c) => (RANK[c.level] > RANK[worst] ? c.level : worst), 'ok');
  const counts = checks.reduce((acc2, c) => { acc2[c.level] = (acc2[c.level] || 0) + 1; return acc2; }, {});
  return { overall, counts, checks, checkedAt: new Date(now).toISOString() };
}

module.exports = { buildHealthReport };
