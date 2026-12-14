import { db, newId, onExternalChange } from './db.js';
import * as places from './places.js';
import { preparePhoto, blobUrl } from './photos.js';
import { exportBackup as buildBackup, parseBackup, mergeParsed, applyBackup } from './backup.js';
import * as auto from './autobackup.js';

const $ = (s, root = document) => root.querySelector(s);
const MAX_PHOTOS = 3;
const PAGE = 100;
const DRAFT_KEY = 'lifelog.draft';
const EXPORT_KEY = 'lifelog.lastExport';
const NET_KEY = 'lifelog.placeNetwork'; // '0' なら周辺施設をネットで探さない
const MAX_TAG = 30;
const placeNetworkOn = () => localStorage.getItem(NET_KEY) !== '0';

const state = {
  entries: [], // 新しい順
  tags: [],
  photoCache: new Map(), // photoId -> record
  compose: {
    photos: [], // prepared photo records
    busy: 0,
    tagIds: new Set(),
    place: null,
    placeTouched: false, // 自分で選んだら自動候補で上書きしない
    candidates: [],
    pos: null,
    placeStatus: 'idle', // idle | loading | done | error
    placeError: '',
    locatedAt: 0,
  },
  filter: { q: '', tagIds: new Set() },
  shown: PAGE,
  edit: null,
};

// ================================================================ utils

const WEEK = '日月火水木金土';
const pad = (n) => String(n).padStart(2, '0');
const fmtTime = (ms) => {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
const fmtDay = (ms) => {
  const d = new Date(ms);
  const now = new Date();
  const base = `${d.getMonth() + 1}/${d.getDate()} (${WEEK[d.getDay()]})`;
  return d.getFullYear() === now.getFullYear() ? base : `${d.getFullYear()}/${base}`;
};
const fmtNow = (ms) => `${fmtDay(ms)} ${fmtTime(ms)}`;
const dayKey = (ms) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
const toLocalInput = (ms) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
const el = (tag, attrs = {}, ...children) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') n.className = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) n.append(c);
  return n;
};
const icon = (name) => {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const u = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  u.setAttribute('href', `#i-${name}`);
  s.append(u);
  return s;
};

let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 2200);
}

function openSheet(dlg) {
  if (!dlg.open) dlg.showModal();
}
document.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-close]');
  if (btn) btn.closest('dialog').close();
});
// シートの外側（背景）をタップしたら閉じる
for (const d of document.querySelectorAll('dialog')) {
  d.addEventListener('click', (e) => {
    if (e.target === d) d.close();
  });
}

// ================================================================ tags

const tagMap = () => new Map(state.tags.map((t) => [t.id, t]));

async function createTag(name) {
  name = name.trim().replace(/^#+/, '').trim().slice(0, MAX_TAG);
  if (!name) return null;
  const exist = state.tags.find((t) => t.name === name);
  if (exist) return exist;
  const t = { id: newId(), name, order: state.tags.length };
  await db.put('tags', t);
  state.tags.push(t);
  return t;
}

/** タグのチップ一覧（選択トグル + 追加） */
function renderTagChips(container, selected, { onChange, allowAdd = true, emptyHint = '' } = {}) {
  container.replaceChildren();
  for (const t of state.tags) {
    container.append(
      el('button', {
        class: 'chip',
        type: 'button',
        'aria-pressed': selected.has(t.id) ? 'true' : 'false',
        onclick: () => {
          selected.has(t.id) ? selected.delete(t.id) : selected.add(t.id);
          renderTagChips(container, selected, { onChange, allowAdd, emptyHint });
          onChange?.();
        },
      }, `#${t.name}`),
    );
  }
  if (allowAdd) {
    const add = el('button', { class: 'chip add', type: 'button' }, state.tags.length ? '＋' : '＋ タグを作る');
    add.addEventListener('click', () => {
      const input = el('input', { class: 'tag-input', placeholder: 'タグ名', enterkeyhint: 'done', maxlength: MAX_TAG });
      const wrap = el('span', { class: 'chip' }, '#', input);
      add.replaceWith(wrap);
      input.focus();
      let done = false;
      const commit = async () => {
        if (done) return;
        done = true;
        const t = await createTag(input.value);
        if (t) selected.add(t.id);
        renderTagChips(container, selected, { onChange, allowAdd, emptyHint });
        renderFilterTags();
        onChange?.();
      };
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          commit();
        }
        if (e.key === 'Escape') {
          done = true;
          renderTagChips(container, selected, { onChange, allowAdd, emptyHint });
        }
      });
      input.addEventListener('blur', commit);
    });
    container.append(add);
  } else if (!state.tags.length && emptyHint) {
    container.append(el('span', { class: 'muted small' }, emptyHint));
  }
}

// ================================================================ place

function placeLabel(c) {
  if (c.placeStatus === 'loading' && !c.place) return '現在地を確認中…';
  if (c.place) return c.place.name;
  if (c.placeStatus === 'error') return '場所なし（タップで選ぶ）';
  return '場所なし';
}

function renderPlaceChip(chip, place, { loading = false, label } = {}) {
  chip.classList.toggle('on', !!place);
  chip.classList.toggle('loading', loading);
  $('span', chip).textContent = label ?? (place ? place.name : '場所なし');
}

async function locate({ force = false } = {}) {
  const c = state.compose;
  if (c.placeStatus === 'loading') return;
  if (!force && Date.now() - c.locatedAt < 120000) return;
  c.placeStatus = 'loading';
  c.placeError = '';
  renderComposePlace();
  try {
    const pos = await places.getPosition({ maxAgeMs: force ? 0 : 120000 });
    c.pos = pos;
    // まず履歴（通信なし）で即座に候補を出す
    const quick = await places.suggest(pos, { skipNetwork: true });
    applyCandidates(quick);
    if (placeNetworkOn()) applyCandidates(await places.suggest(pos));
    c.placeStatus = 'done';
    c.locatedAt = Date.now();
  } catch (e) {
    c.placeStatus = 'error';
    c.placeError = e.message;
  }
  renderComposePlace();
}

function applyCandidates(list) {
  const c = state.compose;
  c.candidates = list;
  if (!c.placeTouched && list.length) c.place = list[0];
  renderComposePlace();
}

function renderComposePlace() {
  const c = state.compose;
  renderPlaceChip($('#place-chip'), c.place, { loading: c.placeStatus === 'loading' && !c.place, label: placeLabel(c) });
}

const SOURCE_LABEL = { history: 'よく行く', google: '周辺', osm: '周辺', address: '住所', manual: '手入力' };

/**
 * 場所の選択シート。
 * candidates: 候補、current: 今の選択、onPick(place|null)、onRelocate: 現在地の取り直し
 */
async function openPlaceSheet({ candidates = [], current = null, pos = null, status = 'done', error = '', onPick, onRelocate }) {
  const dlg = $('#dlg-place');
  const list = $('#place-list');
  const pick = (p) => {
    dlg.close();
    onPick(p);
  };

  const frequent = (await db.getAll('places'))
    .sort((a, b) => b.count - a.count)
    .filter((p) => !candidates.some((c) => c.name === p.name))
    .slice(0, 8);

  const item = (p, sub) =>
    el('button', {
      class: `list-item${current && current.name === p.name ? ' selected' : ''}`,
      type: 'button',
      onclick: () => pick(p),
    },
    el('span', { class: 'name' }, p.name, sub ? el('span', { class: 'sub' }, sub) : null),
    pos && p.lat != null && p.source !== 'address' ? el('span', { class: 'dist' }, places.formatDistance(places.distance(pos.lat, pos.lng, p.lat, p.lng))) : null);

  const nameInput = el('input', { class: 'tag-input', placeholder: '場所の名前', style: 'width:100%', enterkeyhint: 'done', maxlength: 100 });
  const manualPick = () => {
    const name = nameInput.value.trim().slice(0, 100);
    if (!name) return;
    pick({ name, lat: pos?.lat ?? null, lng: pos?.lng ?? null, source: 'manual' });
  };
  const searchBox = el('div', { class: 'search-results' });
  const runSearch = async () => {
    const q = nameInput.value.trim();
    if (!q) return;
    if (!placeNetworkOn()) {
      searchBox.replaceChildren(el('p', { class: 'muted small' }, 'メニューで「周辺の施設をネットで探す」がオフのため検索できません。'));
      return;
    }
    searchBox.replaceChildren(el('p', { class: 'muted small' }, '検索しています…'));
    try {
      const found = await places.searchByName(q, pos);
      searchBox.replaceChildren(
        ...(found.length
          ? found.map((p) => item(p, [p.kind, p.address].filter(Boolean).join('・')))
          : [el('p', { class: 'muted small' }, '見つかりませんでした。「この名前で決定」で、そのまま登録できます。')]),
      );
    } catch {
      searchBox.replaceChildren(el('p', { class: 'muted small' }, '検索できませんでした（通信を確認してください）。'));
    }
  };
  nameInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      runSearch();
    }
  });

  list.replaceChildren(...[
    status === 'loading' ? el('p', { class: 'muted small' }, '現在地と周辺の施設を確認しています…') : null,
    status === 'error' ? el('p', { class: 'muted small' }, error || '現在地を取得できませんでした') : null,
    candidates.length ? el('div', { class: 'list-label' }, '近くの候補') : null,
    candidates.map((p) => item(p, [SOURCE_LABEL[p.source], p.kind, p.address].filter(Boolean).join('・'))),
    status === 'done' && !candidates.length ? el('p', { class: 'muted small' }, '近くに候補が見つかりませんでした') : null,
    onRelocate
      ? el('button', { class: 'list-item', type: 'button', onclick: () => { dlg.close(); onRelocate(); } },
          el('span', { class: 'name' }, '現在地を取り直す'))
      : null,
    frequent.length ? el('div', { class: 'list-label' }, 'よく使う場所') : null,
    frequent.map((p) => item({ name: p.name, lat: p.lat, lng: p.lng, source: 'history' })),
    el('div', { class: 'list-label' }, '店名で探す・名前を入力'),
    el('div', { class: 'chips-row' },
      el('span', { class: 'chip', style: 'flex:1' }, nameInput),
      el('button', { type: 'button', onclick: runSearch }, '探す'),
      el('button', { type: 'button', onclick: manualPick }, 'この名前で決定')),
    searchBox,
    el('div', { class: 'list-label' }),
    el('button', { class: 'list-item', type: 'button', onclick: () => pick(null) }, el('span', { class: 'name muted' }, '場所なし')),
  ].flat().filter(Boolean));
  openSheet(dlg);
}

$('#place-chip').addEventListener('click', () => {
  const c = state.compose;
  openPlaceSheet({
    candidates: c.candidates,
    current: c.place,
    pos: c.pos,
    status: c.placeStatus,
    error: c.placeError,
    onPick: (p) => {
      c.place = p;
      c.placeTouched = true;
      renderComposePlace();
    },
    onRelocate: () => {
      c.placeTouched = false;
      c.place = null;
      locate({ force: true });
    },
  });
});

// ================================================================ photos (shared)

async function addPhotos(files, target, rerender) {
  const room = MAX_PHOTOS - target.photos.length - target.busy;
  const list = [...files].slice(0, Math.max(0, room));
  if (files.length > list.length) toast(`写真は${MAX_PHOTOS}枚までです`);
  for (const f of list) {
    target.busy++;
    rerender();
    try {
      target.photos.push(await preparePhoto(f));
    } catch (e) {
      console.error(e);
      toast('写真を読み込めませんでした');
    } finally {
      target.busy--;
      rerender();
    }
  }
}

function renderPhotoRow(container, target, { onRemove } = {}) {
  container.replaceChildren(...[
    target.photos.map((p) =>
      el('div', { class: 'thumb' },
        el('img', { src: blobUrl(p.thumb || p.blob), alt: '', onclick: () => viewPhoto(p) }),
        el('button', { type: 'button', 'aria-label': '写真を外す', onclick: () => onRemove(p) }, icon('close')))),
    Array.from({ length: target.busy }, () => el('div', { class: 'thumb busy' }, el('span', { class: 'muted small' }, '…'))),
  ].flat());
}

function viewPhoto(p) {
  const dlg = $('#dlg-photo');
  $('img', dlg).src = blobUrl(p.blob);
  dlg.showModal();
}
$('#dlg-photo').addEventListener('click', () => $('#dlg-photo').close());

async function getPhoto(id) {
  if (state.photoCache.has(id)) return state.photoCache.get(id);
  const rec = await db.get('photos', id);
  if (rec) state.photoCache.set(id, rec);
  return rec;
}

// ================================================================ composer

function renderComposePhotos() {
  const c = state.compose;
  renderPhotoRow($('#compose-photos'), c, {
    onRemove: (p) => {
      c.photos = c.photos.filter((x) => x !== p);
      renderComposePhotos();
    },
  });
  updateSaveButton();
}

function renderComposeTags() {
  renderTagChips($('#compose-tags'), state.compose.tagIds);
}

function updateSaveButton() {
  const c = state.compose;
  const has = $('#text').value.trim() || c.photos.length;
  $('#btn-save').disabled = !has || c.busy > 0;
}

function updateNow() {
  $('#now-label').textContent = fmtNow(Date.now());
}

$('#text').addEventListener('input', () => {
  localStorage.setItem(DRAFT_KEY, $('#text').value);
  $('#draft-label').textContent = $('#text').value ? '下書きを保持中' : '';
  updateSaveButton();
});
$('#text').addEventListener('focus', () => locate());

for (const id of ['#in-camera', '#in-gallery']) {
  $(id).addEventListener('change', async (e) => {
    const files = e.target.files;
    if (files?.length) await addPhotos(files, state.compose, renderComposePhotos);
    e.target.value = '';
  });
}

$('#btn-save').addEventListener('click', saveCompose);

async function saveCompose() {
  const c = state.compose;
  const text = $('#text').value.trim();
  if (!text && !c.photos.length) return;
  if (c.busy) return;
  const now = Date.now();
  const id = newId();
  const photos = c.photos.map((p) => ({ ...p, entryId: id }));
  const entry = {
    id,
    text,
    at: now,
    tagIds: [...c.tagIds],
    place: c.place ? { name: c.place.name, lat: c.place.lat ?? null, lng: c.place.lng ?? null, source: c.place.source } : null,
    geo: c.pos ? { lat: c.pos.lat, lng: c.pos.lng, acc: Math.round(c.pos.acc || 0) } : null,
    photoIds: photos.map((p) => p.id),
    createdAt: now,
    updatedAt: now,
  };
  $('#btn-save').disabled = true;
  try {
    await db.saveEntry(entry, photos);
  } catch (e) {
    console.error(e);
    toast('保存できませんでした');
    updateSaveButton();
    return;
  }
  for (const p of photos) state.photoCache.set(p.id, p);
  if (entry.place) places.remember(entry.place).catch(() => {});
  state.entries.unshift(entry);

  // 入力欄を空にする（場所は次の記録のために残し、自動候補に戻す）
  $('#text').value = '';
  localStorage.removeItem(DRAFT_KEY);
  $('#draft-label').textContent = '';
  c.photos = [];
  c.tagIds = new Set();
  c.placeTouched = false;
  if (c.candidates.length) c.place = c.candidates[0];
  renderComposePhotos();
  renderComposeTags();
  renderComposePlace();
  renderTimeline();
  updateNow();
  toast('保存しました');
  requestPersist();
}

async function requestPersist() {
  try {
    if (navigator.storage?.persist && !(await navigator.storage.persisted())) await navigator.storage.persist();
  } catch {
    /* noop */
  }
}

// ================================================================ timeline

function matches(entry, tokens, tags) {
  if (state.filter.tagIds.size) {
    for (const t of state.filter.tagIds) if (!entry.tagIds.includes(t)) return false;
  }
  if (!tokens.length) return true;
  const hay = [entry.text, entry.place?.name || '', ...entry.tagIds.map((t) => tags.get(t)?.name || '')]
    .join('\n')
    .toLowerCase();
  return tokens.every((tk) => hay.includes(tk));
}

function renderTimeline() {
  const tl = $('#timeline');
  const tags = tagMap();
  const tokens = state.filter.q.toLowerCase().split(/\s+/).filter(Boolean);
  const list = state.entries.filter((e) => matches(e, tokens, tags));
  const filtering = tokens.length || state.filter.tagIds.size;

  if (!list.length) {
    tl.replaceChildren(
      el('p', { class: 'empty' }, filtering ? '条件に合う記録はありません' : 'まだ記録がありません\n上の欄に1〜3行書いて「保存」'),
    );
    return;
  }

  const counts = new Map();
  for (const e of list) counts.set(dayKey(e.at), (counts.get(dayKey(e.at)) || 0) + 1);

  const nodes = [];
  if (filtering) nodes.push(el('p', { class: 'muted small' }, `${list.length}件`));
  let lastDay = '';
  for (const e of list.slice(0, state.shown)) {
    const k = dayKey(e.at);
    if (k !== lastDay) {
      lastDay = k;
      nodes.push(el('div', { class: 'day' }, el('h2', {}, fmtDay(e.at)), el('span', { class: 'count' }, `${counts.get(k)}件`)));
    }
    nodes.push(entryCard(e, tags));
  }
  if (list.length > state.shown) {
    nodes.push(el('button', {
      class: 'more', type: 'button',
      onclick: () => { state.shown += PAGE; renderTimeline(); },
    }, `さらに表示（残り${list.length - state.shown}件）`));
  }
  tl.replaceChildren(...nodes);
  loadThumbs(tl);
}

function entryCard(e, tags) {
  const entryTags = e.tagIds.map((t) => tags.get(t)).filter(Boolean);
  return el('button', { class: 'entry', type: 'button', onclick: () => openEdit(e) },
    el('div', { class: 'meta' },
      el('span', { class: 'mono' }, fmtTime(e.at)),
      e.place ? el('span', { class: 'place' }, icon('pin'), el('span', {}, e.place.name)) : null),
    e.text ? el('div', { class: 'body' }, e.text) : null,
    e.photoIds?.length ? el('div', { class: 'photos' }, e.photoIds.map((id) => el('img', { 'data-pid': id, alt: '' }))) : null,
    entryTags.length ? el('div', { class: 'tags' }, entryTags.map((t) => el('span', {}, `#${t.name}`))) : null,
  );
}

async function loadThumbs(root) {
  for (const img of root.querySelectorAll('img[data-pid]')) {
    const rec = await getPhoto(img.dataset.pid);
    if (rec) img.src = blobUrl(rec.thumb || rec.blob);
    img.removeAttribute('data-pid');
  }
}

function renderFilterTags() {
  // 存在しないタグの絞り込みは外す
  for (const id of [...state.filter.tagIds]) if (!state.tags.some((t) => t.id === id)) state.filter.tagIds.delete(id);
  renderTagChips($('#filter-tags'), state.filter.tagIds, {
    allowAdd: false,
    onChange: () => { state.shown = PAGE; renderTimeline(); },
  });
}

let searchTimer;
$('#search').addEventListener('input', (e) => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    state.filter.q = e.target.value;
    state.shown = PAGE;
    renderTimeline();
  }, 150);
});

// ================================================================ edit

async function openEdit(entry) {
  const photos = (await Promise.all((entry.photoIds || []).map(getPhoto))).filter(Boolean);
  state.edit = {
    entry,
    photos,
    newPhotos: [],
    removed: [],
    busy: 0,
    tagIds: new Set(entry.tagIds),
    place: entry.place,
  };
  $('#edit-at').value = toLocalInput(entry.at);
  $('#edit-text').value = entry.text;
  renderEditPhotos();
  renderTagChips($('#edit-tags'), state.edit.tagIds, { onChange: renderComposeTags });
  renderPlaceChip($('#edit-place-chip'), state.edit.place);
  openSheet($('#dlg-edit'));
}

function renderEditPhotos() {
  const s = state.edit;
  renderPhotoRow($('#edit-photos'), s, {
    onRemove: (p) => {
      s.photos = s.photos.filter((x) => x !== p);
      if (s.newPhotos.includes(p)) s.newPhotos = s.newPhotos.filter((x) => x !== p);
      else s.removed.push(p.id);
      renderEditPhotos();
    },
  });
}

$('#edit-in-photo').addEventListener('change', async (e) => {
  const s = state.edit;
  const before = new Set(s.photos);
  if (e.target.files?.length) await addPhotos(e.target.files, s, renderEditPhotos);
  for (const p of s.photos) if (!before.has(p)) s.newPhotos.push(p);
  e.target.value = '';
});

$('#edit-place-chip').addEventListener('click', async () => {
  const s = state.edit;
  const geo = s.entry.geo || s.entry.place;
  const pos = geo?.lat != null ? { lat: geo.lat, lng: geo.lng } : null;
  const candidates = pos ? await places.historyNear(pos) : [];
  openPlaceSheet({
    candidates,
    current: s.place,
    pos,
    onPick: (p) => {
      s.place = p;
      renderPlaceChip($('#edit-place-chip'), p);
    },
  });
});

let editSaving = false;
$('#edit-save').addEventListener('click', async () => {
  const s = state.edit;
  if (!s || editSaving) return;
  if (s.busy) return toast('写真を処理しています。少し待ってください');
  // 日時欄は分単位。触っていなければ元の日時（秒まで）をそのまま使う
  const atInput = $('#edit-at').value;
  const at = atInput && atInput !== toLocalInput(s.entry.at) ? new Date(atInput).getTime() : s.entry.at;
  const updated = {
    ...s.entry,
    text: $('#edit-text').value.trim(),
    at: Number.isFinite(at) ? at : s.entry.at,
    tagIds: [...s.tagIds],
    place: s.place ? { name: s.place.name, lat: s.place.lat ?? null, lng: s.place.lng ?? null, source: s.place.source } : null,
    photoIds: s.photos.map((p) => p.id),
    updatedAt: Date.now(),
  };
  if (!updated.text && !updated.photoIds.length) {
    toast('本文か写真のどちらかは残してください');
    return;
  }
  // 別の画面で同じ記録が先に更新・削除されていたら、上書きせずに知らせる
  const latest = await db.get('entries', s.entry.id);
  if (!latest) {
    $('#dlg-edit').close();
    await loadAll();
    return toast('この記録は別の画面で削除されています');
  }
  if ((latest.updatedAt || 0) !== (s.entry.updatedAt || 0)) {
    $('#dlg-edit').close();
    await loadAll();
    return toast('別の画面で更新されていたため、最新の内容を読み込みました。もう一度編集してください');
  }
  const newPhotos = s.newPhotos.map((p) => ({ ...p, entryId: updated.id }));
  editSaving = true;
  try {
    await db.saveEntry(updated, newPhotos, s.removed);
  } catch (e) {
    console.error(e);
    return toast('保存できませんでした');
  } finally {
    editSaving = false;
  }
  for (const p of newPhotos) state.photoCache.set(p.id, p);
  for (const id of s.removed) state.photoCache.delete(id);
  if (updated.place && updated.place.name !== s.entry.place?.name) places.remember(updated.place).catch(() => {});
  state.entries = state.entries.map((e) => (e.id === updated.id ? updated : e)).sort((a, b) => b.at - a.at);
  $('#dlg-edit').close();
  renderTimeline();
  toast('更新しました');
});

$('#edit-delete').addEventListener('click', async () => {
  const s = state.edit;
  if (!s || editSaving || !confirm('この記録を削除しますか？（元に戻せません）')) return;
  await db.deleteEntry(s.entry);
  for (const id of s.entry.photoIds || []) state.photoCache.delete(id);
  state.entries = state.entries.filter((e) => e.id !== s.entry.id);
  $('#dlg-edit').close();
  renderTimeline();
  toast('削除しました');
});

// ================================================================ menu: tags / backup / storage

async function renderGoogleStatus() {
  const st = await places.googleStatus();
  let s = st.hasKey
    ? `Google の施設データを使用中（今日 ${st.usedToday}/${st.limit} 回）。上限に達した日は OpenStreetMap に切り替わります。`
    : '未設定のため、OpenStreetMap の施設データを使っています。';
  if (st.hasKey && st.error) s += ` 直近のエラー：${st.error.message}（キーの制限設定を確認してください）`;
  $('#google-status').textContent = s;
  $('#google-key').value = '';
  $('#google-key').placeholder = st.hasKey ? '設定済み（変更する場合のみ入力）' : 'Google の API キーを貼り付け';
  $('#google-clear').hidden = !st.hasKey;
}
$('#google-save').addEventListener('click', async () => {
  try {
    await places.setGoogleKey($('#google-key').value);
    toast('API キーを保存しました');
    state.compose.locatedAt = 0;
    state.compose.placeTouched = false;
    locate({ force: true });
  } catch (e) {
    toast(e.message);
  }
  renderGoogleStatus();
});
$('#google-clear').addEventListener('click', async () => {
  await places.setGoogleKey('');
  toast('API キーを削除しました');
  renderGoogleStatus();
});

$('#place-network').addEventListener('change', (e) => {
  localStorage.setItem(NET_KEY, e.target.checked ? '1' : '0');
  if (e.target.checked) {
    state.compose.locatedAt = 0;
    locate();
  }
});

$('#btn-menu').addEventListener('click', async () => {
  $('#place-network').checked = placeNetworkOn();
  renderTagAdmin();
  await Promise.all([renderBackupStatus(), renderAutoBackup(), renderGoogleStatus()]);
  openSheet($('#dlg-menu'));
});

function renderTagAdmin() {
  const box = $('#tag-admin');
  if (!state.tags.length) {
    box.replaceChildren(el('p', { class: 'muted small' }, '入力欄の「＋ タグを作る」から追加できます'));
    return;
  }
  box.replaceChildren(
    ...state.tags.map((t) => {
      const input = el('input', { value: t.name, 'aria-label': 'タグ名' });
      input.addEventListener('change', async () => {
        const name = input.value.trim().replace(/^#+/, '').trim().slice(0, MAX_TAG);
        if (!name || state.tags.some((x) => x !== t && x.name === name)) {
          input.value = t.name;
          return toast('同じ名前のタグがあります');
        }
        t.name = name;
        await db.put('tags', t);
        refreshTagViews();
        toast('タグ名を変えました');
      });
      const count = state.entries.filter((e) => e.tagIds.includes(t.id)).length;
      return el('div', { class: 'tag-admin-row' },
        el('span', { class: 'muted' }, '#'), input,
        el('span', { class: 'muted small' }, `${count}件`),
        el('button', { type: 'button', class: 'danger', onclick: () => deleteTag(t, count) }, '削除'));
    }),
  );
}

async function deleteTag(t, count) {
  if (!confirm(`タグ「${t.name}」を削除しますか？\n${count}件の記録からこのタグが外れます（記録自体は残ります）`)) return;
  for (const e of await db.getAll('entries')) {
    if (!e.tagIds.includes(t.id)) continue;
    e.tagIds = e.tagIds.filter((x) => x !== t.id);
    e.updatedAt = Date.now();
    await db.put('entries', e);
  }
  await loadAll();
  await db.deleteTag(t.id);
  state.tags = state.tags.filter((x) => x !== t);
  state.compose.tagIds.delete(t.id);
  renderTagAdmin();
  refreshTagViews();
}

function refreshTagViews() {
  renderComposeTags();
  renderFilterTags();
  renderTimeline();
}

async function renderBackupStatus() {
  const last = Number(localStorage.getItem(EXPORT_KEY) || 0);
  const photos = state.entries.reduce((n, e) => n + (e.photoIds?.length || 0), 0);
  $('#backup-status').textContent =
    `記録 ${state.entries.length}件・写真 ${photos}枚。` +
    (last ? `最後に書き出したのは ${fmtNow(last)}。` : 'まだ一度も書き出していません。');

  let s = '';
  try {
    const persisted = await navigator.storage?.persisted?.();
    const est = await navigator.storage?.estimate?.();
    s = persisted
      ? 'データは保護されています（ブラウザが容量不足でも自動では消されません）。'
      : 'データは未保護です。ホーム画面に追加して使うと保護されやすくなります。';
    if (est?.usage != null) s += ` 使用量 約${(est.usage / 1024 / 1024).toFixed(1)}MB。`;
  } catch {
    s = '確認できませんでした。';
  }
  s += ' ブラウザの「サイトのデータを削除」をすると記録も消えるので、定期的に書き出してください。';
  $('#storage-status').textContent = s;
}

async function exportBackup() {
  toast('書き出しを準備しています…');
  const { blob, entries, photos } = await buildBackup();
  const d = new Date();
  const name = `lifelog-backup-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}.zip`;
  const a = el('a', { href: URL.createObjectURL(blob), download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  localStorage.setItem(EXPORT_KEY, String(Date.now()));
  renderBackupStatus();
  renderBackupNotice();
  toast(`記録${entries}件・写真${photos}枚を書き出しました（ダウンロード）`);
}

async function importBackup(files) {
  const parsedList = [];
  const failed = [];
  for (const f of files) {
    try {
      parsedList.push(await parseBackup(f));
    } catch (e) {
      console.error(e);
      failed.push(`${f.name}：${e.message}`);
    }
  }
  if (!parsedList.length) return toast(`読み込めませんでした：${failed.join(' / ')}`);
  const parsed = mergeParsed(parsedList);

  // 同じ名前のタグが既にあれば、そちらにまとめる（重複タグを作らない）
  const byName = new Map(state.tags.map((t) => [t.name, t.id]));
  const remap = new Map();
  parsed.tags = parsed.tags.filter((t) => {
    const existing = byName.get(t.name);
    if (existing && existing !== t.id) {
      remap.set(t.id, existing);
      return false;
    }
    return true;
  });
  for (const e of parsed.entries) e.tagIds = [...new Set(e.tagIds.map((id) => remap.get(id) || id))];

  const skipped = parsed.skippedEntries + parsed.skippedPhotos;
  const msg =
    `${parsedList.length}個のファイルから、記録 ${parsed.entries.length}件・写真 ${parsed.photos.length}枚を読み込みます。` +
    '同じ記録がこの端末にもある場合は、更新日時が新しい方を残します。削除した記録の削除も反映します。' +
    (failed.length ? `\n（読めなかったファイル ${failed.length}個は飛ばします）` : '') +
    (skipped ? `\n（壊れている・不正なデータ ${skipped}件は取り込みません）` : '');
  if (!confirm(msg)) return;
  const { keptLocal, removed } = await applyBackup(parsed);
  await auto.markForceFull(); // 読み込んだ分は差分に出ないので、次の自動バックアップは全体にする
  state.photoCache.clear();
  await loadAll();
  renderTagAdmin();
  renderBackupStatus();
  toast(
    `${parsed.entries.length - keptLocal}件を読み込みました` +
      (keptLocal ? `（${keptLocal}件は端末の方が新しいので残しました）` : '') +
      (removed ? `・削除 ${removed}件を反映` : ''),
  );
}

$('#btn-export').addEventListener('click', () => exportBackup().catch((e) => { console.error(e); toast('書き出しに失敗しました'); }));
$('#in-import').addEventListener('change', async (e) => {
  const files = [...(e.target.files || [])];
  e.target.value = '';
  if (files.length) await importBackup(files).catch((err) => { console.error(err); toast('読み込みに失敗しました'); });
});

// ================================================================ auto backup

const fmtResult = (r) => {
  if (!r) return 'まだ実行していません。';
  const when = fmtNow(r.at);
  if (r.needsPermission) return `${when}：保存先フォルダへのアクセス許可が必要です。`;
  if (r.error) return `${when}：失敗しました（${r.error}）。`;
  if (r.noChanges) return `${when}：前回から変更がなかったので、ファイルは作りませんでした。`;
  return `${when}：${r.kind === 'full' ? '全体' : '差分'}（記録${r.entries}件・写真${r.photos}枚）を ${r.file} に保存しました。`;
};

async function renderAutoBackup() {
  const st = await auto.getStatus();
  const where =
    st.mode === 'folder' ? `保存先：フォルダ「${st.dirName}」` : st.mode === 'download' ? '保存先：ダウンロードフォルダ' : '保存先：未設定';
  $('#ab-status').textContent = `${where}。${st.enabled ? '' : '（停止中）'}直近：${fmtResult(st.result)}`;
  $('#ab-enabled').checked = st.enabled;
  $('#ab-enabled').disabled = !st.mode;
  $('#ab-now').disabled = !st.mode;
  $('#ab-choose').hidden = !auto.folderSupported();
  $('#ab-choose').textContent = st.mode === 'folder' ? '保存先フォルダを変える' : '保存先フォルダを選ぶ';
  $('#ab-download').hidden = st.mode === 'download';
  $('#ab-unsupported').hidden = auto.folderSupported();
}

async function runAutoBackup(opts = {}) {
  const r = await auto.runIfDue(opts);
  if (r && !r.error && !r.needsPermission) localStorage.setItem(EXPORT_KEY, String(r.at));
  if (r && opts.interactive) toast(r.error ? `バックアップに失敗：${r.error}` : r.noChanges ? '変更がないのでスキップしました' : 'バックアップしました');
  if ($('#dlg-menu').open) renderAutoBackup();
  renderBackupNotice();
  return r;
}

$('#ab-choose').addEventListener('click', async () => {
  try {
    const name = await auto.chooseFolder();
    toast(`保存先を「${name}」にしました`);
    await runAutoBackup({ force: true, interactive: true });
  } catch (e) {
    if (e?.name !== 'AbortError') toast(`フォルダを使えませんでした：${e.message}`);
  }
  renderAutoBackup();
});
$('#ab-download').addEventListener('click', async () => {
  await auto.useDownloads();
  await runAutoBackup({ force: true, interactive: true });
  renderAutoBackup();
});
$('#ab-now').addEventListener('click', () => runAutoBackup({ force: true, interactive: true }));
$('#ab-enabled').addEventListener('change', async (e) => {
  await auto.setEnabled(e.target.checked);
  renderAutoBackup();
  renderBackupNotice();
});

/** 画面上部のお知らせ：自動バックアップの許可切れ・失敗・未設定 */
async function renderBackupNotice() {
  const n = $('#backup-notice');
  const st = await auto.getStatus();
  const r = st.result;
  const openMenu = () => $('#btn-menu').click();
  let content = null;
  if (st.enabled && r?.needsPermission) {
    content = [
      '自動バックアップの保存先フォルダへのアクセス許可が必要です。',
      el('button', {
        type: 'button',
        onclick: async () => {
          if (await auto.ensurePermission(true)) await runAutoBackup({ interactive: true });
          else toast('許可されませんでした');
        },
      }, '許可する'),
    ];
  } else if (st.enabled && r?.error) {
    content = ['自動バックアップに失敗しました。', el('button', { type: 'button', onclick: openMenu }, '確認する')];
  } else if (!st.mode && state.entries.length >= 3) {
    content = ['毎日の自動バックアップがまだ設定されていません。', el('button', { type: 'button', onclick: openMenu }, '設定する')];
  } else if (!st.enabled || !st.mode) {
    const last = Number(localStorage.getItem(EXPORT_KEY) || 0);
    const days = (Date.now() - last) / 86400000;
    if (state.entries.length >= 10 && days > 30) {
      content = [
        last ? `最後のバックアップから${Math.floor(days)}日経っています。` : 'まだバックアップがありません。',
        el('button', { type: 'button', onclick: () => exportBackup() }, '今すぐ書き出す'),
      ];
    }
  }
  n.hidden = !content;
  if (content) n.replaceChildren(...content);
}

// ================================================================ boot

async function loadAll() {
  const [entries, tags] = await Promise.all([db.getAll('entries'), db.getAll('tags')]);
  state.entries = entries.sort((a, b) => b.at - a.at);
  state.tags = tags.sort((a, b) => a.order - b.order);
  renderComposeTags();
  renderFilterTags();
  renderTimeline();
  renderBackupNotice();
}

async function boot() {
  const draft = localStorage.getItem(DRAFT_KEY);
  if (draft) {
    $('#text').value = draft;
    $('#draft-label').textContent = '下書きを復元しました';
  }
  updateNow();
  setInterval(updateNow, 20000);
  renderComposePhotos();
  renderComposePlace();
  await loadAll();
  locate();
  // 起動直後の操作を邪魔しないよう、少し待ってから自動バックアップ
  setTimeout(() => runAutoBackup().catch((e) => console.warn('autobackup', e)), 2500);

  // アプリに戻ってきたら時刻と現在地を更新
  // 他の画面（ホーム画面アプリと Chrome のタブ）で変更されたら読み直す
  onExternalChange(() => {
    if (!$('#dlg-edit').open) loadAll();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    updateNow();
    if (!$('#dlg-edit').open) loadAll();
    runAutoBackup().catch((e) => console.warn('autobackup', e)); // 日付が変わっていれば実行
    if (!$('#text').value && !state.compose.photos.length) {
      state.compose.placeTouched = false;
      locate();
    }
  });

  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('sw.js').catch((e) => console.warn('sw', e));
  }
}

boot().catch((e) => {
  console.error(e);
  toast('起動に失敗しました: ' + e.message);
});
