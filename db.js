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

export const db = {
  getAll: (store) => tx([store], 'readonly', (t) => wrap(t.objectStore(store).getAll())),
  get: (store, key) => tx([store], 'readonly', (t) => wrap(t.objectStore(store).get(key))),
  put: (store, value) => tx([store], 'readwrite', (t) => wrap(t.objectStore(store).put(value))).finally(notify),
  delete: (store, key) => tx([store], 'readwrite', (t) => wrap(t.objectStore(store).delete(key))).finally(notify),

  /** エントリと写真をまとめて保存（どちらかだけ残ることがないよう1トランザクション） */
  saveEntry: (entry, newPhotos = [], removedPhotoIds = []) =>
    tx(['entries', 'photos'], 'readwrite', (t) => {
      t.objectStore('entries').put(entry);
      for (const p of newPhotos) t.objectStore('photos').put(p);
      for (const id of removedPhotoIds) t.objectStore('photos').delete(id);
    }).finally(notify),

  deleteEntry: (entry) =>
    tx(['entries', 'photos'], 'readwrite', (t) => {
      t.objectStore('entries').delete(entry.id);
      for (const id of entry.photoIds || []) t.objectStore('photos').delete(id);
    }).finally(notify),

  /**
   * 書き出しファイルからの取り込み。
   * 同じ id の記録は「更新日時が新しい方」を残す（古いバックアップで最新の編集を消さない）。
   * 戻り値: 端末側が新しかったため取り込まなかった記録の件数
   */
  importAll: ({ entries = [], photos = [], tags = [], places = [] }) =>
    tx(['entries', 'photos', 'tags', 'places'], 'readwrite', async (t) => {
      const store = t.objectStore('entries');
      let keptLocal = 0;
      for (const v of entries) {
        const cur = await wrap(store.get(v.id));
        if (cur && (cur.updatedAt || 0) > (v.updatedAt || 0)) {
          keptLocal++;
          continue;
        }
        store.put(v);
      }
      for (const v of photos) t.objectStore('photos').put(v);
      for (const v of tags) t.objectStore('tags').put(v);
      for (const v of places) t.objectStore('places').put(v);
      return keptLocal;
    }).finally(notify),
};

export function newId() {
  // 時刻順に並ぶ ID（ミリ秒 + 乱数）
  const t = Date.now().toString(36).padStart(9, '0');
  const r = crypto.getRandomValues(new Uint32Array(2));
  return t + r[0].toString(36) + r[1].toString(36);
}
