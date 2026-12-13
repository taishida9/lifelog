// バックアップの書き出しと読み込み。
// 書き出し: ZIP（data.json + photos/*.jpg + thumbs/*.jpg）。写真を文字列化しないので大量でも書き出せる。
// 読み込み: 上記 ZIP と、初版の JSON 形式の両方。中身はすべて検査し、想定外の値は捨てる。

import { db } from './db.js';
import { makeZip, readZip } from './zip.js';

const MAX_TEXT = 20000;
const MAX_PHOTO_BYTES = 15 * 1024 * 1024;
const SOURCES = ['history', 'osm', 'address', 'manual'];

// ================================================================ validation

const isStr = (v, max = 200) => typeof v === 'string' && v.length > 0 && v.length <= max;
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function cleanLatLng(lat, lng) {
  lat = num(lat);
  lng = num(lng);
  if (lat == null || lng == null || Math.abs(lat) > 90 || Math.abs(lng) > 180) return [null, null];
  return [lat, lng];
}

function cleanPlace(p) {
  if (!p || typeof p !== 'object' || !isStr(p.name, 200) || !p.name.trim()) return null;
  const [lat, lng] = cleanLatLng(p.lat, p.lng);
  return { name: p.name.trim(), lat, lng, source: SOURCES.includes(p.source) ? p.source : 'manual' };
}

function cleanGeo(g) {
  if (!g || typeof g !== 'object') return null;
  const [lat, lng] = cleanLatLng(g.lat, g.lng);
  return lat == null ? null : { lat, lng, acc: Math.max(0, Math.round(num(g.acc) || 0)) };
}

function cleanEntry(e) {
  if (!e || typeof e !== 'object' || !isStr(e.id, 64)) return null;
  const at = num(e.at);
  if (at == null || at < 0) return null;
  return {
    id: e.id,
    text: typeof e.text === 'string' ? e.text.slice(0, MAX_TEXT) : '',
    at,
    tagIds: Array.isArray(e.tagIds) ? [...new Set(e.tagIds.filter((t) => isStr(t, 64)))] : [],
    place: cleanPlace(e.place),
    geo: cleanGeo(e.geo),
    photoIds: Array.isArray(e.photoIds) ? e.photoIds.filter((t) => isStr(t, 64)).slice(0, 3) : [],
    createdAt: num(e.createdAt) ?? at,
    updatedAt: num(e.updatedAt) ?? at,
  };
}

function cleanTag(t, i) {
  if (!t || typeof t !== 'object' || !isStr(t.id, 64) || !isStr(t.name, 60) || !t.name.trim()) return null;
  return { id: t.id, name: t.name.trim().slice(0, 30), order: num(t.order) ?? i };
}

function cleanHistory(p) {
  if (!p || typeof p !== 'object' || !isStr(p.key, 300) || !isStr(p.name, 200)) return null;
  const [lat, lng] = cleanLatLng(p.lat, p.lng);
  if (lat == null) return null;
  return {
    key: p.key,
    name: p.name.trim(),
    lat,
    lng,
    count: Math.max(0, Math.min(1e6, Math.round(num(p.count) || 0))),
    lastUsed: num(p.lastUsed) || 0,
  };
}

/** 中身が本当に画像か（先頭バイト）を確かめる */
async function asImage(blob) {
  if (!blob || blob.size === 0 || blob.size > MAX_PHOTO_BYTES) return null;
  const head = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
  let type = null;
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) type = 'image/jpeg';
  else if (head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) type = 'image/png';
  else if (head[0] === 0x52 && head[1] === 0x49 && head[8] === 0x57 && head[9] === 0x45) type = 'image/webp';
  return type ? new Blob([blob], { type }) : null;
}

/** 初版 JSON の data URL。外部 URL などは受け付けない（fetch しない） */
function dataUrlToBlob(s) {
  if (typeof s !== 'string' || s.length > MAX_PHOTO_BYTES * 1.4) return null;
  const m = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(s);
  if (!m) return null;
  try {
    const bin = atob(m[2]);
    const u = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    return new Blob([u]);
  } catch {
    return null;
  }
}

// ================================================================ export

export async function exportBackup() {
  const [entries, tags, places, photos] = await Promise.all([
    db.getAll('entries'),
    db.getAll('tags'),
    db.getAll('places'),
    db.getAll('photos'),
  ]);
  const files = [];
  const photoMeta = [];
  for (const p of photos) {
    const meta = { id: p.id, entryId: p.entryId, w: p.w, h: p.h, file: `photos/${p.id}.jpg`, thumb: null };
    files.push({ name: meta.file, data: p.blob });
    if (p.thumb) {
      meta.thumb = `thumbs/${p.id}.jpg`;
      files.push({ name: meta.thumb, data: p.thumb });
    }
    photoMeta.push(meta);
  }
  const data = {
    app: 'lifelog',
    version: 2,
    exportedAt: new Date().toISOString(),
    entries,
    tags,
    places,
    photos: photoMeta,
  };
  files.unshift({ name: 'data.json', data: JSON.stringify(data, null, 1) });
  return { blob: await makeZip(files), entries: entries.length, photos: photos.length };
}

// ================================================================ import

/** ファイルを読んで検査し、取り込める形にする（まだ保存はしない） */
export async function parseBackup(file) {
  const head = new Uint8Array(await file.slice(0, 2).arrayBuffer());
  const isZip = head[0] === 0x50 && head[1] === 0x4b; // "PK"

  let json;
  let zipFiles = null;
  if (isZip) {
    zipFiles = await readZip(file);
    const dataBlob = zipFiles.get('data.json');
    if (!dataBlob) throw new Error('data.json がありません');
    json = JSON.parse(await dataBlob.text());
  } else {
    if (file.size > 2 * 1024 * 1024 * 1024) throw new Error('ファイルが大きすぎます');
    json = JSON.parse(await file.text());
  }
  if (!json || json.app !== 'lifelog' || !Array.isArray(json.entries)) throw new Error('Lifelog のバックアップではありません');

  const photos = [];
  let skippedPhotos = 0;
  for (const p of Array.isArray(json.photos) ? json.photos : []) {
    if (!p || !isStr(p.id, 64) || !isStr(p.entryId, 64)) {
      skippedPhotos++;
      continue;
    }
    let blob;
    let thumb;
    if (zipFiles) {
      blob = isStr(p.file, 300) ? zipFiles.get(p.file) : null;
      thumb = isStr(p.thumb, 300) ? zipFiles.get(p.thumb) : null;
    } else {
      blob = dataUrlToBlob(p.data);
      thumb = dataUrlToBlob(p.thumb);
    }
    blob = await asImage(blob);
    thumb = await asImage(thumb);
    if (!blob) {
      skippedPhotos++;
      continue;
    }
    photos.push({ id: p.id, entryId: p.entryId, w: num(p.w) || 0, h: num(p.h) || 0, blob, thumb: thumb || blob });
  }

  const photoIds = new Set(photos.map((p) => p.id));
  const existingPhotoIds = new Set((await db.getAll('photos')).map((p) => p.id));
  const entries = [];
  let skippedEntries = 0;
  for (const raw of json.entries) {
    const e = cleanEntry(raw);
    if (!e) {
      skippedEntries++;
      continue;
    }
    e.photoIds = e.photoIds.filter((id) => photoIds.has(id) || existingPhotoIds.has(id));
    entries.push(e);
  }
  const tags = (Array.isArray(json.tags) ? json.tags : []).map(cleanTag).filter(Boolean);
  const places = (Array.isArray(json.places) ? json.places : []).map(cleanHistory).filter(Boolean);

  return { entries, photos, tags, places, skippedEntries, skippedPhotos };
}

/** 戻り値: 端末側の方が新しかったため上書きしなかった記録の件数 */
export async function applyBackup(parsed) {
  return db.importAll(parsed);
}
