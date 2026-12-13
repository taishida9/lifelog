// 毎日の自動バックアップ。
// その日最初にアプリを開いたときに実行する（Web アプリはアプリを閉じている間は動けないため）。
//   - 保存先: 自分で選んだフォルダ（File System Access）。使えない端末ではダウンロードフォルダ
//   - 7日に1回は「全体」、それ以外の日は前回からの「差分」だけ（ファイルを小さく保つ）
//   - フォルダ保存では、全体バックアップを2世代残し、それより古いファイルは自動で消す
// 復元は、フォルダ内のファイルをまとめて読み込めばよい（どの順番で読んでも同じ結果になる）。

import { db } from './db.js';
import { exportBackup } from './backup.js';

const FULL_EVERY_MS = 7 * 86400000;
const KEEP_FULLS = 2;
const FILE_RE = /^lifelog-(full|diff)-(\d{8}-\d{6})\.zip$/;
const K = {
  enabled: 'ab.enabled',
  mode: 'ab.mode', // 'folder' | 'download'
  dir: 'ab.dir',
  lastAt: 'ab.lastAt', // 差分の起点（前回バックアップ開始時刻）
  lastDay: 'ab.lastDay',
  lastFullAt: 'ab.lastFullAt',
  forceFull: 'ab.forceFull',
  result: 'ab.result', // { at, kind, entries, photos, file, error, needsPermission, noChanges }
  tagsSig: 'ab.tagsSig', // 前回バックアップ時のタグ一覧（名前変更の検出用）
  written: 'ab.written', // この端末が書いたファイル名（整理で消してよいのはこれだけ）
};

const pad = (n) => String(n).padStart(2, '0');
const dayKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const stamp = (d) =>
  `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;

export const folderSupported = () => typeof window.showDirectoryPicker === 'function';

export async function getStatus() {
  const [enabled, mode, dir, result, lastFullAt] = await Promise.all([
    db.getSetting(K.enabled),
    db.getSetting(K.mode),
    db.getSetting(K.dir),
    db.getSetting(K.result),
    db.getSetting(K.lastFullAt),
  ]);
  return { enabled: !!enabled, mode: mode || null, dirName: dir?.name || null, result: result || null, lastFullAt: lastFullAt || 0 };
}

/** 保存先フォルダを選ぶ（ボタン操作の中で呼ぶこと） */
export async function chooseFolder() {
  const dir = await window.showDirectoryPicker({ id: 'lifelog-backup', mode: 'readwrite', startIn: 'documents' });
  await db.setSetting(K.dir, dir);
  await db.setSetting(K.mode, 'folder');
  await db.setSetting(K.enabled, true);
  await db.setSetting(K.forceFull, true); // 新しいフォルダには最初に全体を置く
  return dir.name;
}

export async function useDownloads() {
  await db.setSetting(K.mode, 'download');
  await db.setSetting(K.enabled, true);
  await db.setSetting(K.forceFull, true);
}

export async function setEnabled(v) {
  await db.setSetting(K.enabled, !!v);
}

/** 読み込みなどで「差分では拾えない変更」が入ったとき、次回を全体にする */
export const markForceFull = () => db.setSetting(K.forceFull, true);

/** フォルダへの書き込み許可。interactive=true ならボタン操作の中で許可を求める */
export async function ensurePermission(interactive = false) {
  try {
    const dir = await db.getSetting(K.dir);
    if (!dir) return false;
    const opts = { mode: 'readwrite' };
    if ((await dir.queryPermission(opts)) === 'granted') return true;
    if (!interactive) return false;
    return (await dir.requestPermission(opts)) === 'granted';
  } catch (e) {
    console.warn('permission', e);
    return false;
  }
}

async function writeToFolder(dir, name, blob) {
  const fh = await dir.getFileHandle(name, { create: true });
  const w = await fh.createWritable();
  try {
    await w.write(blob);
    await w.close();
  } catch (e) {
    await w.abort?.().catch(() => {});
    throw e;
  }
}

function download(name, blob) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}

/**
 * 全体バックアップを KEEP_FULLS 世代残し、それより古いファイルを消す。
 * 消すのは「この端末が書いたファイル」だけ（機種変更前の端末のバックアップなどは触らない）。
 */
async function cleanup(dir) {
  const written = new Set((await db.getSetting(K.written)) || []);
  const files = [];
  for await (const [name, h] of dir.entries()) {
    const m = h.kind === 'file' && written.has(name) && FILE_RE.exec(name);
    if (m) files.push({ name, kind: m[1], ts: m[2] });
  }
  const fulls = files.filter((f) => f.kind === 'full').sort((a, b) => b.ts.localeCompare(a.ts));
  if (fulls.length <= KEEP_FULLS) return 0;
  const cutoff = fulls[KEEP_FULLS - 1].ts;
  let n = 0;
  for (const f of files) {
    if (f.ts < cutoff) {
      try {
        await dir.removeEntry(f.name);
        written.delete(f.name);
        n++;
      } catch (e) {
        console.warn('cleanup', f.name, e);
      }
    }
  }
  await db.setSetting(K.written, [...written]);
  return n;
}

let running = null;

/**
 * 今日まだ取っていなければバックアップする。
 * force: 今日取っていても取る / interactive: 許可が切れていたらその場で求める（ボタン操作のときだけ）
 * 戻り値: 結果オブジェクト（getStatus().result と同じ形）または null（実行不要）
 */
export function runIfDue({ force = false, interactive = false } = {}) {
  if (running) return running;
  running = (async () => {
    const st = await getStatus();
    if (!st.enabled || !st.mode) return null;
    const now = new Date();
    if (!force && (await db.getSetting(K.lastDay)) === dayKey(now)) return null;

    // 同じ端末の複数の画面で同時に走らないようにする
    const lock = navigator.locks
      ? (fn) => navigator.locks.request('lifelog-autobackup', { ifAvailable: true }, (l) => (l ? fn() : null))
      : (fn) => fn();
    return lock(async () => {
      const startedAt = Date.now();
      const lastAt = (await db.getSetting(K.lastAt)) || 0;
      const lastFullAt = st.lastFullAt;
      const forceFull = await db.getSetting(K.forceFull);
      const kind = forceFull || !lastFullAt || startedAt - lastFullAt >= FULL_EVERY_MS ? 'full' : 'diff';

      let dir = null;
      if (st.mode === 'folder') {
        if (!(await ensurePermission(interactive))) {
          const r = { at: startedAt, needsPermission: true, error: '保存先フォルダへのアクセス許可が切れています' };
          await db.setSetting(K.result, r);
          return r;
        }
        dir = await db.getSetting(K.dir);
      }

      let result;
      let tagsSig = null;
      try {
        const out = await exportBackup({ kind, since: lastAt });
        tagsSig = out.tagsSig;
        if (out.empty && out.tagsSig === (await db.getSetting(K.tagsSig))) {
          result = { at: startedAt, kind, noChanges: true, entries: 0, photos: 0 };
        } else {
          const name = `lifelog-${kind}-${stamp(new Date(startedAt))}.zip`;
          if (dir) {
            await writeToFolder(dir, name, out.blob);
            const written = (await db.getSetting(K.written)) || [];
            await db.setSetting(K.written, [...written, name].slice(-500));
            if (kind === 'full') await cleanup(dir).catch((e) => console.warn(e));
          } else {
            download(name, out.blob);
          }
          result = { at: startedAt, kind, entries: out.entries, photos: out.photos, file: name };
        }
      } catch (e) {
        console.error('autobackup', e);
        result = { at: startedAt, kind, error: e?.message || String(e) };
        await db.setSetting(K.result, result);
        return result;
      }

      await db.setSetting(K.lastAt, startedAt);
      if (tagsSig != null) await db.setSetting(K.tagsSig, tagsSig);
      await db.setSetting(K.lastDay, dayKey(new Date(startedAt)));
      if (kind === 'full' && !result.noChanges) {
        await db.setSetting(K.lastFullAt, startedAt);
        await db.setSetting(K.forceFull, false);
      }
      await db.setSetting(K.result, result);
      return result;
    });
  })().finally(() => {
    running = null;
  });
  return running;
}
