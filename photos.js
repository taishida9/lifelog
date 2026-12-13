// 写真を端末内で縮小して保存する（本体: 長辺1600px / サムネ: 長辺360px、JPEG）。

import { newId } from './db.js';

async function resize(bitmap, maxSide, quality) {
  const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
  const w = Math.round(bitmap.width * scale);
  const h = Math.round(bitmap.height * scale);
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, 0, 0, w, h);
  const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', quality));
  return { blob, w, h };
}

/** File → { id, blob, thumb, w, h }（entryId は保存時に入れる） */
export async function preparePhoto(file) {
  // imageOrientation: 'from-image' で撮影時の向き（EXIF）を反映。
  // 大きいファイル（5000万画素級など）は、デコード時点で縮小してメモリ不足を防ぐ。
  const opts = { imageOrientation: 'from-image' };
  if (file.size > 3 * 1024 * 1024) Object.assign(opts, { resizeWidth: 2400, resizeQuality: 'high' });
  const bitmap = await createImageBitmap(file, opts);
  try {
    const full = await resize(bitmap, 1600, 0.82);
    const thumb = await resize(bitmap, 360, 0.75);
    return { id: newId(), blob: full.blob, thumb: thumb.blob, w: full.w, h: full.h };
  } finally {
    bitmap.close?.();
  }
}

// 表示用の URL（同じ Blob に何度も URL を作らない）
const urlCache = new WeakMap();
export function blobUrl(blob) {
  if (!blob) return '';
  let u = urlCache.get(blob);
  if (!u) {
    u = URL.createObjectURL(blob);
    urlCache.set(blob, u);
  }
  return u;
}
