// バックアップの書き出しと読み込み。
// 書き出し: ZIP（data.json + photos/*.jpg + thumbs/*.jpg）。写真を文字列化しないので大量でも書き出せる。
// 読み込み: 上記 ZIP と、初版の JSON 形式の両方。中身はすべて検査し、想定外の値は捨てる。

import { db } from './db.js';
import { makeZip, readZip } from './zip.js';

const MAX_TEXT = 1_000_000; // 本文はほぼ無制限（長文も切らない）
const MAX_NAME = 500;
const MAX_DATA_JSON = 300 * 1024 * 1024;
const MAX_PHOTO_BYTES = 15 * 1024 * 1024;
const SOURCES = ['history', 'google', 'osm', 'address', 'manual'];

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
  if (!p || typeof p !== 'object' || !isStr(p.name, MAX_NAME) || !p.name.trim()) return null;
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
  if (!p || typeof p !== 'object' || !isStr(p.key, MAX_NAME + 100) || !isStr(p.name, MAX_NAME)) return null;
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

function cleanTomb(d) {
  if (!d || typeof d !== 'object' || !['entry', 'tag'].includes(d.type) || !isStr(d.id, 64)) return null;
  const at = num(d.at);
  return at == null || at < 0 ? null : { type: d.type, id: d.id, at };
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

/**
 * バックアップを作る。
 * kind: 'full'（全部）| 'diff'（since より後に変わった記録だけ。タグ・場所・削除の記録は毎回全部入れる）
 * 戻り値: { blob, entries, photos, empty }（empty: 差分が何もない）
 */
export async function exportBackup({ kind = 'full', since = 0 } = {}) {
  const [allEntries, tags, places, deleted] = await Promise.all([
    db.getAll('entries'),
    db.getAll('tags'),
    db.getAll('places'),
    db.getAll('deleted'),
  ]);
  const entries = kind === 'diff' ? allEntries.filter((e) => (e.updatedAt || 0) > since) : allEntries;
  const tombs = deleted.map((d) => ({ type: d.type, id: d.id, at: d.at }));
  const empty = kind === 'diff' && !entries.length && !deleted.some((d) => d.at > since);

  // 写真: 全体なら全部、差分なら変わった記録の写真だけ
  let photos;
  if (kind === 'diff') {
    photos = [];
    for (const e of entries) {
      for (const id of e.photoIds || []) {
        const p = await db.get('photos', id);
        if (p) photos.push(p);
      }
    }
  } else {
    photos = await db.getAll('photos');
  }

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
    version: 3,
    kind,
    since: kind === 'diff' ? since : 0,
    exportedAt: new Date().toISOString(),
    entries,
    tags,
    places,
    deleted: tombs,
    photos: photoMeta,
  };
  files.unshift({ name: 'data.json', data: JSON.stringify(data, null, 1) });
  // タグの名前・並び順の変更は記録の更新日時に出ないので、署名で比べる
  const tagsSig = JSON.stringify([...tags].sort((a, b) => (a.id < b.id ? -1 : 1)).map((t) => [t.id, t.name, t.order]));
  return { blob: await makeZip(files), entries: entries.length, photos: photos.length, empty, tagsSig };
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
    if (dataBlob.size > MAX_DATA_JSON) throw new Error('data.json が大きすぎます');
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
  const deleted = (Array.isArray(json.deleted) ? json.deleted : []).map(cleanTomb).filter(Boolean);
  const exportedAt = Date.parse(json.exportedAt) || 0;

  return { entries, photos, tags, places, deleted, skippedEntries, skippedPhotos, kind: json.kind === 'diff' ? 'diff' : 'full', exportedAt };
}

/** 複数ファイルの読み込み結果を1つにまとめる（同じ記録は更新日時が新しい方） */
export function mergeParsed(list) {
  const newer = (a, b) => ((b.updatedAt || 0) > (a.updatedAt || 0) ? b : a);
  const entries = new Map();
  const photos = new Map();
  const tags = new Map();
  const places = new Map();
  const deleted = new Map();
  let skippedEntries = 0;
  let skippedPhotos = 0;
  // 古いファイルから順に重ねる（タグ名・場所の回数などは新しいファイルの値が残る）
  for (const p of [...list].sort((a, b) => a.exportedAt - b.exportedAt)) {
    for (const e of p.entries) entries.set(e.id, entries.has(e.id) ? newer(entries.get(e.id), e) : e);
    for (const x of p.photos) photos.set(x.id, x);
    for (const x of p.tags) tags.set(x.id, x);
    for (const x of p.places) places.set(x.key, x);
    for (const d of p.deleted) {
      const k = `${d.type}:${d.id}`;
      if (!deleted.has(k) || deleted.get(k).at < d.at) deleted.set(k, d);
    }
    skippedEntries += p.skippedEntries;
    skippedPhotos += p.skippedPhotos;
  }
  return {
    entries: [...entries.values()],
    photos: [...photos.values()],
    tags: [...tags.values()],
    places: [...places.values()],
    deleted: [...deleted.values()],
    skippedEntries,
    skippedPhotos,
  };
}

/** 戻り値: { keptLocal, removed } */
export async function applyBackup(parsed) {
  return db.importAll(parsed);
}
