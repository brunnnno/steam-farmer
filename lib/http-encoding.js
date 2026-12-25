'use strict';
const zlib = require('node:zlib');
const { promisify } = require('node:util');

const gzipAsync = promisify(zlib.gzip);
const brotliAsync = promisify(zlib.brotliCompress);
const BROTLI_FAST = { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } };

function parseAcceptEncoding(header = '') {
  const tokens = String(header || '').split(',').map(part => {
    const [name, ...params] = part.trim().split(';');
    const qParam = params.map(value => value.trim()).find(value => value.startsWith('q='));
    const q = qParam ? Number(qParam.slice(2)) : 1;
    return { name: name.trim().toLowerCase(), q: Number.isFinite(q) ? q : 0 };
  }).filter(token => token.name && token.q > 0);
  const quality = name => {
    const exact = tokens.find(token => token.name === name);
    if (exact) return exact.q;
    const star = tokens.find(token => token.name === '*');
    return star ? star.q : 0;
  };
  return { quality, has: name => quality(name) > 0 };
}

function negotiateEncoding(header = '', { forceGzip = false } = {}) {
  const accept = parseAcceptEncoding(header);
  const br = accept.quality('br');
  const gzip = accept.quality('gzip');
  if (br > 0 && br >= gzip) return 'br';
  if (gzip > 0 || forceGzip) return 'gzip';
  return null;
}

function compressSync(buffer, encoding) {
  if (encoding === 'br') return zlib.brotliCompressSync(buffer, BROTLI_FAST);
  if (encoding === 'gzip') return zlib.gzipSync(buffer);
  return buffer;
}

async function compressBuffer(buffer, encoding) {
  if (!encoding) return buffer;
  if (buffer.length < 16384) return compressSync(buffer, encoding);
  if (encoding === 'br') return brotliAsync(buffer, BROTLI_FAST);
  return gzipAsync(buffer);
}

function packStaticAsset(body, type) {
  const raw = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const hash = require('node:crypto').createHash('sha256').update(raw).digest('hex');
  const packed = { body: raw, type, etag: `"${hash}"`, gzip: null, br: null, etagGzip: `"${hash}"`, etagBr: `"${hash}"` };
  if (raw.length >= 256) {
    packed.gzip = compressSync(raw, 'gzip');
    packed.br = compressSync(raw, 'br');
    packed.etagGzip = `"${hash}-gzip"`;
    packed.etagBr = `"${hash}-br"`;
  }
  return packed;
}

function selectStaticPayload(item, req) {
  const encoding = negotiateEncoding(req.headers['accept-encoding'], { forceGzip: req.headers['x-accept-gzip'] === '1' });
  if (encoding === 'br' && item.br) return { body: item.br, encoding: 'br', etag: item.etagBr };
  if (encoding === 'gzip' && item.gzip) return { body: item.gzip, encoding: 'gzip', etag: item.etagGzip };
  return { body: item.body, encoding: null, etag: item.etag };
}

function matchesEtag(header, etags) {
  const wanted = new Set((Array.isArray(etags) ? etags : [etags]).filter(Boolean));
  return String(header || '').split(',').map(value => value.trim().replace(/^W\//, '')).some(value => value === '*' || wanted.has(value));
}

module.exports = { negotiateEncoding, compressSync, compressBuffer, packStaticAsset, selectStaticPayload, matchesEtag };
