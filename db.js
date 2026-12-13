// IndexedDB の薄いラッパー。データはこの端末のブラウザ内だけに保存される。
//
// stores:
//   entries : { id, text, at, tagIds[], place, geo, photoIds[], createdAt, updatedAt }
//   photos  : { id, entryId, blob, thumb, w, h }
//   tags    : { id, name, order }
//   places  : { key, name, lat, lng, count, lastUsed }   … 一度選んだ場所の履歴
//   deleted : { key, type: 'entry'|'tag', id, at }      … 削除の記録（バックアップから復元しても消したものが戻らないように）
//   kv      : { key, value }                            … 設定（自動バックアップの保存先フォルダなど）

const DB_NAME = 'lifelog';
const DB_VERSION = 2;
let dbPromise = null;

// 同じ端末で開いている他の画面（ホーム画面アプリと Chrome のタブなど）に変更を知らせる
const channel = 'BroadcastChannel' in self ? new BroadcastChannel('lifelog') : null;
const listeners = new Set();
export function onExternalChange(fn) {
  listeners.add(fn);
}
if (channel) channel.onmessage = (e) => { if (e.data === 'changed') for (const fn of listeners) fn(); };
const notify = () => channel?.postMessage('changed');

function open() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('entries')) {
        const s = db.createObjectStore('entries', { keyPath: 'id' });
        s.createIndex('at', 'at');
      }
      if (!db.objectStoreNames.contains('photos')) {
        const s = db.createObjectStore('photos', { keyPath: 'id' });
        s.createIndex('entryId', 'entryId');
      }
      if (!db.objectStoreNames.contains('tags')) db.createObjectStore('tags', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('places')) db.createObjectStore('places', { keyPath: 'key' });
      // v2
      if (!db.objectStoreNames.contains('deleted')) db.createObjectStore('deleted', { keyPath: 'key' });
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv', { keyPath: 'key' });
    };
    req.onsuccess = () => {
      const db = req.result;
      // 新しい版のアプリが DB を更新しようとしたら、こちらは閉じて読み直す（更新を止めない）
      db.onversionchange = () => {
        db.close();
        location.reload();
      };
      resolve(db);
    };
    req.onerror = () => {
      dbPromise = null; // 次回また開き直せるように
      reject(req.error);
    };
    req.onblocked = () => console.warn('DB の更新待ち：他の画面を閉じてください');
  });
  return dbPromise;
}

function wrap(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx(stores, mode, fn) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const t = db.transaction(stores, mode);
    let result;
    Promise.resolve(fn(t)).then((r) => (result = r), reject);
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

const tombKey = (type, id) => `${type}:${id}`;

export const db = {
  getAll: (store) => tx([store], 'readonly', (t) => wrap(t.objectStore(store).getAll())),
  get: (store, key) => tx([store], 'readonly', (t) => wrap(t.objectStore(store).get(key))),
  put: (store, value) => tx([store], 'readwrite', (t) => wrap(t.objectStore(store).put(value))).finally(notify),
  delete: (store, key) => tx([store], 'readwrite', (t) => wrap(t.objectStore(store).delete(key))).finally(notify),

  // 設定（変更通知は出さない）
  getSetting: async (key) => (await tx(['kv'], 'readonly', (t) => wrap(t.objectStore('kv').get(key))))?.value,
  setSetting: (key, value) => tx(['kv'], 'readwrite', (t) => wrap(t.objectStore('kv').put({ key, value }))),

  /** エントリと写真をまとめて保存（どちらかだけ残ることがないよう1トランザクション） */
  saveEntry: (entry, newPhotos = [], removedPhotoIds = []) =>
    tx(['entries', 'photos'], 'readwrite', (t) => {
      t.objectStore('entries').put(entry);
      for (const p of newPhotos) t.objectStore('photos').put(p);
      for (const id of removedPhotoIds) t.objectStore('photos').delete(id);
    }).finally(notify),

  deleteEntry: (entry) =>
    tx(['entries', 'photos', 'deleted'], 'readwrite', (t) => {
      t.objectStore('entries').delete(entry.id);
      for (const id of entry.photoIds || []) t.objectStore('photos').delete(id);
      t.objectStore('deleted').put({ key: tombKey('entry', entry.id), type: 'entry', id: entry.id, at: Date.now() });
    }).finally(notify),

  deleteTag: (id) =>
    tx(['tags', 'deleted'], 'readwrite', (t) => {
      t.objectStore('tags').delete(id);
      t.objectStore('deleted').put({ key: tombKey('tag', id), type: 'tag', id, at: Date.now() });
    }).finally(notify),

  /**
   * バックアップからの取り込み。どの順番で何回読み込んでも同じ結果になるようにする。
   * - 同じ id の記録は「更新日時が新しい方」を残す（古いバックアップで最新の編集を消さない）
   * - 削除の記録は、その記録の最終更新より後に消したものなら削除する
   * - この端末で削除済みのもの（削除の方が新しい）は取り込まない
   * 戻り値: { keptLocal: 端末の方が新しかった件数, removed: 削除を反映した件数 }
   */
  importAll: ({ entries = [], photos = [], tags = [], places = [], deleted = [] }) =>
    tx(['entries', 'photos', 'tags', 'places', 'deleted'], 'readwrite', async (t) => {
      const es = t.objectStore('entries');
      const ps = t.objectStore('photos');
      const ts = t.objectStore('tags');
      const ds = t.objectStore('deleted');
      let keptLocal = 0;
      let removed = 0;

      // 1. 削除の記録をそろえる（新しい方を残す）
      for (const d of deleted) {
        const key = tombKey(d.type, d.id);
        const cur = await wrap(ds.get(key));
        if (!cur || cur.at < d.at) ds.put({ key, type: d.type, id: d.id, at: d.at });
      }
      const tombs = new Map((await wrap(ds.getAll())).map((d) => [d.key, d]));

      // 2. 記録
      for (const v of entries) {
        const tomb = tombs.get(tombKey('entry', v.id));
        if (tomb && tomb.at >= (v.updatedAt || 0)) continue; // 後で消されている
        const cur = await wrap(es.get(v.id));
        if (cur && (cur.updatedAt || 0) > (v.updatedAt || 0)) {
          keptLocal++;
          continue;
        }
        // 置き換える記録から外れた写真は消す（使われない写真を残さない）
        if (cur) for (const id of cur.photoIds || []) if (!(v.photoIds || []).includes(id)) ps.delete(id);
        es.put(v);
      }
      // 3. 削除を反映（端末にある記録の方が新しければ残す）
      for (const d of tombs.values()) {
        if (d.type === 'entry') {
          const cur = await wrap(es.get(d.id));
          if (cur && (cur.updatedAt || 0) <= d.at) {
            es.delete(d.id);
            for (const id of cur.photoIds || []) ps.delete(id);
            removed++;
          }
        } else if (d.type === 'tag') {
          ts.delete(d.id);
        }
      }
      // 4. 写真・タグ・場所
      // 写真は、取り込み後の記録が実際に使っているものだけ入れる
      for (const p of photos) {
        const owner = await wrap(es.get(p.entryId));
        if (owner && (owner.photoIds || []).includes(p.id)) ps.put(p);
      }
      for (const v of tags) if (!tombs.has(tombKey('tag', v.id))) ts.put(v);
      for (const v of places) t.objectStore('places').put(v);
      return { keptLocal, removed };
    }).finally(notify),
};

export function newId() {
  // 時刻順に並ぶ ID（ミリ秒 + 乱数）
  const t = Date.now().toString(36).padStart(9, '0');
  const r = crypto.getRandomValues(new Uint32Array(2));
  return t + r[0].toString(36) + r[1].toString(36);
}
