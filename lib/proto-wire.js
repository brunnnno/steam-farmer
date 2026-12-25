'use strict';

// Puente entre los mensajes armados a mano (Buffer protobuf wire-format) y steam-user.
//
// steam-user re-codifica con protobufjs el body de todo EMsg que tiene un esquema registrado.
// Si le pasamos un Buffer, `Proto.encode(buffer)` lo trata como objeto vacío y Steam recibe
// 0 bytes. El shim decodifica primero el Buffer con el mismo esquema, así el contenido llega
// intacto. Los EMsg sin esquema (UCM, UFS, LBS, ServiceMethod) siguen viajando en crudo.

const fs = require('node:fs');
const path = require('node:path');

const FALLBACK_SCHEMAS = {
  ClientChangeStatus: 'CMsgClientChangeStatus',
  ClientGamesPlayed: 'CMsgClientGamesPlayed',
  ClientGamesPlayedWithDataBlob: 'CMsgClientGamesPlayed',
  ClientRichPresenceUpload: 'CMsgClientRichPresenceUpload',
  ClientRequestFreeLicense: 'CMsgClientRequestFreeLicense',
  ClientGetNumberOfCurrentPlayersDP: 'CMsgDPGetNumberOfCurrentPlayers'
};

let registryCache = null;

// Lee una sola vez el mapa EMsg → esquema que usa steam-user internamente (≈300 entradas).
function protoRegistry() {
  if (registryCache) return registryCache;
  const map = new Map();
  let EMsg = {};
  let Schema = {};
  try { EMsg = require('steam-user/enums/EMsg'); } catch {}
  try { Schema = require('steam-user/protobufs/generated/_load.js'); } catch {}
  const add = (emsgName, schemaName) => {
    const code = EMsg[emsgName];
    const type = Schema[schemaName];
    if (Number.isInteger(code) && type && typeof type.decode === 'function') map.set(code, type);
  };
  try {
    const file = path.join(path.dirname(require.resolve('steam-user/package.json')), 'components', '03-messages.js');
    const source = fs.readFileSync(file, 'utf8');
    for (const m of source.matchAll(/^protobufs\[EMsg\.(\w+)\]\s*=\s*Schema\.(\w+);/gm)) add(m[1], m[2]);
  } catch {}
  for (const [emsgName, schemaName] of Object.entries(FALLBACK_SCHEMAS)) {
    if (!map.has(EMsg[emsgName])) add(emsgName, schemaName);
  }
  registryCache = map;
  return map;
}

function prepareBody(emsg, body) {
  if (!Buffer.isBuffer(body)) return body;
  const type = protoRegistry().get(Number(emsg));
  if (!type) return body;
  return type.decode(body);
}

function installSendShim(SteamUser) {
  const proto = SteamUser?.prototype;
  if (!proto || typeof proto._send !== 'function' || proto.__sfWireSendShim) return false;
  const original = proto._send;
  proto._send = function (emsgOrHeader, body, callback) {
    const emsg = typeof emsgOrHeader === 'object' && emsgOrHeader ? emsgOrHeader.msg : emsgOrHeader;
    return original.call(this, emsgOrHeader, prepareBody(emsg, body), callback);
  };
  proto.__sfWireSendShim = true;
  return true;
}

// Decodificador mínimo de protobuf wire-format: { campo: [valores] }.
function readVarint(buf, offset) {
  let result = 0n;
  let shift = 0n;
  let pos = offset;
  while (pos < buf.length) {
    const byte = BigInt(buf[pos++]);
    result |= (byte & 0x7fn) << shift;
    if ((byte & 0x80n) === 0n) return { value: result, next: pos };
    shift += 7n;
    if (shift > 70n) break;
  }
  throw new Error('Varint corrupto.');
}

function decodeFields(buf) {
  const fields = {};
  if (!buf || !buf.length) return fields;
  const data = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  let offset = 0;
  while (offset < data.length) {
    const tag = readVarint(data, offset);
    offset = tag.next;
    const field = Number(tag.value >> 3n);
    const wire = Number(tag.value & 7n);
    let value;
    if (wire === 0) {
      const v = readVarint(data, offset);
      offset = v.next;
      value = v.value;
    } else if (wire === 1) {
      if (offset + 8 > data.length) break;
      value = data.readBigUInt64LE(offset);
      offset += 8;
    } else if (wire === 2) {
      const len = readVarint(data, offset);
      offset = len.next;
      const end = offset + Number(len.value);
      if (end > data.length) break;
      value = data.subarray(offset, end);
      offset = end;
    } else if (wire === 5) {
      if (offset + 4 > data.length) break;
      value = BigInt(data.readUInt32LE(offset));
      offset += 4;
    } else {
      throw new Error('Tipo de cable protobuf no soportado.');
    }
    (fields[field] ||= []).push(value);
  }
  return fields;
}

function fieldNumber(fields, n) {
  const v = fields?.[n]?.[0];
  return typeof v === 'bigint' ? Number(v) : 0;
}

function encodeVarint(value) {
  let v = BigInt.asUintN(64, BigInt(value));
  const bytes = [];
  while (v >= 0x80n) { bytes.push(Number((v & 0x7fn) | 0x80n)); v >>= 7n; }
  bytes.push(Number(v));
  return Buffer.from(bytes);
}

function encodeFixed64Field(field, value) {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64LE(BigInt(value));
  return Buffer.concat([encodeVarint((field << 3) | 1), buf]);
}

module.exports = { protoRegistry, prepareBody, installSendShim, decodeFields, fieldNumber, encodeVarint, encodeFixed64Field };
