// 現在地と、近くの施設名の候補。
// 候補の出どころ（優先順）:
//   1. 過去に自分が選んだ場所（150m 以内、よく使う順）… 通信なし・即時
//   2. OpenStreetMap（Overpass API）の名前つき施設 … 無料・キー不要
//   3. 住所（Nominatim の逆ジオコーディング）… 施設が見つからないときの保険
// 外部に送るのは「丸めた現在地（約10m 単位）」と、店名検索のときの検索語だけ。送り先は OpenStreetMap の2サーバーのみ。

import { db } from './db.js';

const OVERPASS = ['https://overpass-api.de/api/interpreter'];
const NOMINATIM = 'https://nominatim.openstreetmap.org';
const RADIUS_M = 150;


// 外部データの文字列は制御文字を除き、長さを制限する（表示は常にテキストとして扱う）
function clean(v) {
  if (typeof v !== 'string') return '';
  return v.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 120);
}

export function distance(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(lat2 - lat1);
  const dLng = rad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

export function formatDistance(m) {
  return m < 1000 ? `${Math.round(m)}m` : `${(m / 1000).toFixed(1)}km`;
}

let lastPos = null; // { lat, lng, acc, time }

/** 現在地。2分以内に取った位置があればそれを返す */
export function getPosition({ maxAgeMs = 120000, timeoutMs = 10000 } = {}) {
  if (lastPos && Date.now() - lastPos.time < maxAgeMs) return Promise.resolve(lastPos);
  return new Promise((resolve, reject) => {
    if (!('geolocation' in navigator)) return reject(new Error('位置情報が使えません'));
    navigator.geolocation.getCurrentPosition(
      (p) => {
        lastPos = { lat: p.coords.latitude, lng: p.coords.longitude, acc: p.coords.accuracy, time: Date.now() };
        resolve(lastPos);
      },
      (err) => reject(new Error(err.code === 1 ? '位置情報が許可されていません' : '現在地を取得できませんでした')),
      { enableHighAccuracy: true, timeout: timeoutMs, maximumAge: 60000 },
    );
  });
}

async function fetchJson(url, options = {}, timeoutMs = 8000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/** 過去に選んだ場所のうち近いもの */
export async function historyNear(pos) {
  const all = await db.getAll('places');
  return all
    .map((p) => ({ ...p, dist: distance(pos.lat, pos.lng, p.lat, p.lng) }))
    .filter((p) => p.dist <= RADIUS_M)
    .sort((a, b) => b.count - a.count || a.dist - b.dist)
    .map((p) => ({ name: p.name, lat: p.lat, lng: p.lng, dist: p.dist, source: 'history' }));
}

function osmName(tags) {
  const name = clean(tags['name:ja'] || tags.name);
  if (!name) return null;
  // 日本の OSM ではチェーン店の店舗名が branch に入っていることが多い（例: スターバックス + 行徳店）
  const branch = clean(tags.branch);
  if (branch && !name.includes(branch)) return `${name} ${branch}`.slice(0, 120);
  return name;
}

/** OpenStreetMap の近くの名前つき施設 */
const round4 = (v) => Math.round(v * 1e4) / 1e4;

export async function osmNear(pos) {
  const a = `around:${RADIUS_M},${round4(pos.lat)},${round4(pos.lng)}`;
  const q = `[out:json][timeout:8];(
    nwr(${a})["name"]["amenity"];
    nwr(${a})["name"]["shop"];
    nwr(${a})["name"]["leisure"];
    nwr(${a})["name"]["tourism"];
    nwr(${a})["name"]["office"];
    nwr(${a})["name"]["healthcare"];
    nwr(${a})["name"]["railway"="station"];
    nwr(${a})["name"]["public_transport"="station"];
    nwr(${a})["name"]["building"]["building"!~"^(yes|house|residential|apartments|detached)$"];
  );out center 60;`;
  let lastErr;
  for (const endpoint of OVERPASS) {
    try {
      const json = await fetchJson(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'data=' + encodeURIComponent(q),
      });
      const seen = new Set();
      return (json.elements || [])
        .map((el) => {
          const name = osmName(el.tags || {});
          const lat = el.lat ?? el.center?.lat;
          const lng = el.lon ?? el.center?.lon;
          if (!name || !Number.isFinite(lat) || !Number.isFinite(lng)) return null;
          return { name, lat, lng, dist: distance(pos.lat, pos.lng, lat, lng), source: 'osm' };
        })
        .filter(Boolean)
        .sort((x, y) => x.dist - y.dist)
        .filter((p) => (seen.has(p.name) ? false : seen.add(p.name)))
        .slice(0, 15);
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('施設を取得できませんでした');
}

/** 住所（例: 市川市 行徳駅前） */
export async function addressAt(pos) {
  const url = `${NOMINATIM}/reverse?format=jsonv2&lat=${round4(pos.lat)}&lon=${round4(pos.lng)}&zoom=17&accept-language=ja`;
  const json = await fetchJson(url);
  const ad = json.address || {};
  const city = clean(ad.city || ad.town || ad.village || ad.county);
  const area = clean(ad.suburb || ad.quarter || ad.neighbourhood || ad.city_district);
  const name = [city, area].filter(Boolean).join(' ') || clean(json.display_name);
  return name ? { name, lat: pos.lat, lng: pos.lng, dist: 0, source: 'address' } : null;
}

/** 以前の版で保存していた Google の API キーなどを消す（機能は廃止） */
export async function forgetGoogleSettings() {
  for (const k of ['places.googleKey', 'places.googleCount', 'places.googleError']) {
    if ((await db.getSetting(k)) != null) await db.setSetting(k, null);
  }
}

/** 店名で探す（OpenStreetMap）。現在地があればその近くを優先する */
export async function searchByName(query, pos) {
  query = clean(query).slice(0, 80);
  if (!query) return [];
  const params = new URLSearchParams({ q: query, format: 'jsonv2', 'accept-language': 'ja', limit: '10', countrycodes: 'jp' });
  if (pos) {
    const d = 0.05; // 約5km 四方を優先
    params.set('viewbox', `${pos.lng - d},${pos.lat + d},${pos.lng + d},${pos.lat - d}`);
  }
  const list = await fetchJson(`${NOMINATIM}/search?${params}`);
  return (Array.isArray(list) ? list : [])
    .map((r) => {
      const lat = Number(r.lat);
      const lng = Number(r.lon);
      const name = clean(r.name) || clean(r.display_name).split(',')[0];
      if (!name || !Number.isFinite(lat) || !Number.isFinite(lng)) return null;
      return { name, lat, lng, address: clean(r.display_name), dist: pos ? distance(pos.lat, pos.lng, lat, lng) : null, source: 'osm' };
    })
    .filter(Boolean)
    .sort((a, b) => (a.dist ?? 0) - (b.dist ?? 0));
}

// ================================================================ まとめ

/**
 * 候補一覧。履歴 → OSM → 住所 の順に並べる（重複名は除く）。
 * 失敗しても例外は投げず、取れた分だけ返す。
 */
export async function suggest(pos, { skipNetwork = false } = {}) {
  const out = [];
  const add = (list) => {
    for (const p of list || []) if (p && !out.some((o) => o.name === p.name)) out.push(p);
  };
  add(await historyNear(pos).catch(() => []));
  if (!skipNetwork) {
    add(await osmNear(pos).catch(() => []));
    if (out.length < 2) add([await addressAt(pos).catch(() => null)]);
  }
  return out;
}

/** 場所を選んだことを記録（次回から優先して出す） */
export async function remember(place) {
  if (!place || place.lat == null || !place.name) return;
  const key = `${place.name}@${place.lat.toFixed(3)},${place.lng.toFixed(3)}`;
  const cur = await db.get('places', key);
  await db.put('places', {
    key,
    name: place.name,
    lat: place.lat,
    lng: place.lng,
    count: (cur?.count || 0) + 1,
    lastUsed: Date.now(),
  });
}
