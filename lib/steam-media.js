'use strict';
const { appId } = require('./core');

// Solo hosts oficiales de arte y trailers de Steam. Cualquier otra URL se descarta.
const MEDIA_HOST = /^(?:[a-z0-9-]+\.)*(?:steamstatic\.com|akamaihd\.net)$/i;

function allowedMediaUrl(value) {
  if (typeof value !== 'string' || !value || value.length > 640) return '';
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')) return '';
    if (!MEDIA_HOST.test(url.hostname)) return '';
    return url.href;
  } catch {
    return '';
  }
}

function cdn(id, file) {
  return `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${id}/${file}`;
}

function constructedAssets(id) {
  id = appId(id);
  return {
    libraryHero: cdn(id, 'library_hero.jpg'),
    portrait: cdn(id, 'library_600x900_2x.jpg'),
    logo: cdn(id, 'logo.png'),
    pageBg: cdn(id, 'page_bg_raw.jpg'),
    capsule: cdn(id, 'capsule_616x353.jpg'),
    header: cdn(id, 'header.jpg')
  };
}

function movieFile(movieId, file) {
  const id = Number(movieId);
  if (!Number.isInteger(id) || id < 1 || id > 0xffffffff) return '';
  return `https://cdn.cloudflare.steamstatic.com/steam/apps/${id}/${file}`;
}

function pickMappedUrl(map, keys) {
  if (!map || typeof map !== 'object') return '';
  for (const key of keys) {
    const url = allowedMediaUrl(map[key]);
    if (url) return url;
  }
  return '';
}

function sanitizeMovies(movies) {
  if (!Array.isArray(movies)) return [];
  const out = [];
  for (const movie of movies.slice(0, 8)) {
    const id = Number(movie?.id);
    if (!Number.isInteger(id) || id < 1) continue;
    const mp4 = pickMappedUrl(movie.mp4, ['max', '480']) || movieFile(id, 'movie_max.mp4');
    const webm = pickMappedUrl(movie.webm, ['max', '480']) || movieFile(id, 'movie_max.webm');
    out.push({
      id,
      name: String(movie.name || 'Trailer').slice(0, 120),
      highlight: Boolean(movie.highlight),
      thumbnail: allowedMediaUrl(movie.thumbnail),
      mp4,
      webm,
      previewMp4: movieFile(id, 'movie480.mp4'),
      previewWebm: movieFile(id, 'movie480.webm')
    });
  }
  out.sort((a, b) => Number(b.highlight) - Number(a.highlight));
  return out;
}

function sanitizeScreenshots(shots) {
  if (!Array.isArray(shots)) return [];
  const out = [];
  for (const shot of shots.slice(0, 16)) {
    const full = allowedMediaUrl(shot?.path_full);
    if (!full) continue;
    out.push({ full, thumb: allowedMediaUrl(shot.path_thumbnail) || full });
  }
  return out;
}

function buildGameMedia(id, storeData) {
  id = appId(id);
  const assets = constructedAssets(id);
  const data = storeData && typeof storeData === 'object' ? storeData : {};
  const screenshots = sanitizeScreenshots(data.screenshots);
  const movies = sanitizeMovies(data.movies);
  const pageBg = allowedMediaUrl(data.background_raw) || allowedMediaUrl(data.background) || assets.pageBg;
  return {
    appid: id,
    name: typeof data.name === 'string' ? data.name.slice(0, 256) : '',
    libraryHero: assets.libraryHero,
    portrait: assets.portrait,
    logo: assets.logo,
    pageBg,
    capsule: assets.capsule,
    header: allowedMediaUrl(data.header_image) || assets.header,
    screenshots,
    movies,
    trailer: movies[0] || null
  };
}

async function fetchGameMedia(id, request) {
  id = appId(id);
  let storeData = null;
  try {
    const raw = await request(`https://store.steampowered.com/api/appdetails?appids=${id}&l=english`, { maxBytes: 768 * 1024, timeoutMs: 8000 });
    const parsed = JSON.parse(raw.body);
    if (parsed?.[id]?.success && parsed[id].data && typeof parsed[id].data === 'object') storeData = parsed[id].data;
  } catch {}
  return buildGameMedia(id, storeData);
}

module.exports = { allowedMediaUrl, constructedAssets, buildGameMedia, fetchGameMedia, MEDIA_HOST };
