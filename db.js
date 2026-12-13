// IndexedDB の薄いラッパー。データはこの端末のブラウザ内だけに保存される。
//
// stores:
//   entries : { id, text, at, tagIds[], place, photoIds[], createdAt, updatedAt }
//   photos  : { id, entryId, blob, thumb, w, h }
//   tags    : { id, name, order }
//   places  : { key, name, lat, lng, count, lastUsed }   … 一度選んだ場所の履歴

const DB_NAME = 'lifelog';
const DB_VERSION = 1;
let dbPromise = null;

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
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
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

export const db = {
  getAll: (store) => tx([store], 'readonly', (t) => wrap(t.objectStore(store).getAll())),
  get: (store, key) => tx([store], 'readonly', (t) => wrap(t.objectStore(store).get(key))),
  put: (store, value) => tx([store], 'readwrite', (t) => wrap(t.objectStore(store).put(value))),
  delete: (store, key) => tx([store], 'readwrite', (t) => wrap(t.objectStore(store).delete(key))),

  /** エントリと写真をまとめて保存（どちらかだけ残ることがないよう1トランザクション） */
  saveEntry: (entry, newPhotos = [], removedPhotoIds = []) =>
    tx(['entries', 'photos'], 'readwrite', (t) => {
      t.objectStore('entries').put(entry);
      for (const p of newPhotos) t.objectStore('photos').put(p);
      for (const id of removedPhotoIds) t.objectStore('photos').delete(id);
    }),

  deleteEntry: (entry) =>
    tx(['entries', 'photos'], 'readwrite', (t) => {
      t.objectStore('entries').delete(entry.id);
      for (const id of entry.photoIds || []) t.objectStore('photos').delete(id);
    }),

  /** 書き出しファイルからの取り込み（同じ id は上書き） */
  importAll: ({ entries = [], photos = [], tags = [], places = [] }) =>
    tx(['entries', 'photos', 'tags', 'places'], 'readwrite', (t) => {
      for (const v of entries) t.objectStore('entries').put(v);
      for (const v of photos) t.objectStore('photos').put(v);
      for (const v of tags) t.objectStore('tags').put(v);
      for (const v of places) t.objectStore('places').put(v);
    }),
};

export function newId() {
  // 時刻順に並ぶ ID（ミリ秒 + 乱数）
  const t = Date.now().toString(36).padStart(9, '0');
  const r = crypto.getRandomValues(new Uint32Array(2));
  return t + r[0].toString(36) + r[1].toString(36);
}
