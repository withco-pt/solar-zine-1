// The team's gallery: every photo received, newest first, and a full-screen viewer
// (arrows / keyboard / swipe to go through them, download, delete).
// Plain JavaScript, no dependencies. Data: /api/admin/* (login required).

'use strict';

const $ = (selector) => document.querySelector(selector);
const els = {
  summary: $('[data-summary]'),
  message: $('[data-message]'),
  grid: $('[data-grid]'),
  refresh: $('[data-refresh]'),
  exportButton: $('[data-export]'),
  viewer: $('[data-viewer]'),
  stage: $('[data-stage]'),
  image: $('[data-image]'),
  position: $('[data-position]'),
  date: $('[data-date]'),
  download: $('[data-download]'),
  prev: $('[data-prev]'),
  next: $('[data-next]'),
  deleteDialog: $('[data-delete-dialog]'),
  exportDialog: $('[data-export-dialog]'),
  parts: $('[data-parts]'),
};

/** @type {{ id: string, at: number, edition: number, bytes: number }[]} */
let items = [];
let openIndex = -1;

const dateFormat = new Intl.DateTimeFormat('pt-PT', {
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  timeZone: 'Europe/Lisbon',
});
const formatDate = (ms) => dateFormat.format(new Date(ms));

function formatBytes(bytes) {
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1).replace('.', ',')} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2).replace('.', ',')} GB`;
}

const photoUrl = (id) => `/api/admin/photos/${encodeURIComponent(id)}`;
const thumbUrl = (id) => `/api/admin/thumbs/${encodeURIComponent(id)}`;

async function api(path, options) {
  const res = await fetch(path, options);
  if (res.status === 401) {
    location.href = '/admin/login'; // the login expired
    throw new Error('unauthorized');
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

// ---- grid --------------------------------------------------------------------------------------

// New photos appear on their own: the list is checked every POLL_MS while the page is visible,
// and right away when the team comes back to the tab. "Atualizar" still works by hand.
const POLL_MS = 20_000;
let firstLoad = true;
/** @type {Promise<void> | null} */
let inFlight = null;

/**
 * Fetches the list and updates the page.
 * @param {{ background?: boolean }} [options] background: an automatic check, skipped if one is
 *   already running and kept quiet on errors. Otherwise it waits for a running one, then loads fresh.
 */
async function load(options = {}) {
  if (inFlight) {
    if (options.background) return;
    await inFlight.catch(() => {});
  }
  const current = fetchAndRender(options);
  inFlight = current;
  try {
    await current;
  } finally {
    if (inFlight === current) inFlight = null;
  }
}

async function fetchAndRender({ background = false }) {
  if (!background) els.refresh.disabled = true;
  try {
    const data = await api('/api/admin/submissions');
    const changed = data.items.map((item) => item.id).join() !== items.map((item) => item.id).join();
    const openId = items[openIndex]?.id;
    items = data.items;
    renderSummary(data);
    showMessage(items.length === 0 ? 'Ainda não chegaram fotografias.' : '');
    if (changed || firstLoad) {
      renderGrid();
      if (openId) keepViewerOn(openId);
    }
    // An address with #<id> opens that photo (after a reload, or a link from a colleague).
    const fromHash = decodeURIComponent(location.hash.slice(1));
    if (firstLoad && fromHash && openIndex === -1) {
      const index = items.findIndex((item) => item.id === fromHash);
      if (index !== -1) openViewer(index);
    }
    firstLoad = false;
  } catch (err) {
    console.error(err);
    if (!background) showMessage('Não foi possível carregar as fotografias. Tente atualizar a página.');
  } finally {
    els.refresh.disabled = false;
  }
}

function showMessage(text) {
  els.message.textContent = text;
  els.message.hidden = !text;
}

function renderSummary({ usedBytes, freeBytes }) {
  const count = items.length;
  els.summary.textContent =
    `${count} ${count === 1 ? 'fotografia' : 'fotografias'} · ${formatBytes(usedBytes)}` +
    ` · ${formatBytes(freeBytes)} livres no servidor`;
  els.exportButton.disabled = count === 0;
}

/** Tiles already on the page, by photo id: kept as they are, so their thumbnails don't load again. */
const tiles = new Map();

function renderGrid() {
  const ids = new Set(items.map((item) => item.id));
  for (const id of tiles.keys()) if (!ids.has(id)) tiles.delete(id);

  const fragment = document.createDocumentFragment();
  for (const item of items) {
    if (!tiles.has(item.id)) tiles.set(item.id, makeTile(item));
    fragment.append(tiles.get(item.id));
  }
  els.grid.replaceChildren(fragment);
}

function makeTile(item) {
  const li = document.createElement('li');
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'tile';
  button.addEventListener('click', () => openViewer(items.findIndex((i) => i.id === item.id)));

  const img = document.createElement('img');
  img.className = 'tile__image';
  img.src = thumbUrl(item.id);
  img.alt = `Fotografia de ${formatDate(item.at)}`;
  img.loading = 'lazy';
  img.decoding = 'async';

  const date = document.createElement('span');
  date.className = 'tile__date';
  date.textContent = item.edition > 1 ? `${formatDate(item.at)} · Edição #${item.edition}` : formatDate(item.at);

  button.append(img, date);
  li.append(button);
  return li;
}

els.refresh.addEventListener('click', () => load());

setInterval(() => {
  if (document.visibilityState === 'visible') load({ background: true });
}, POLL_MS);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') load({ background: true });
});

// ---- viewer ------------------------------------------------------------------------------------

function openViewer(index) {
  if (!items[index]) return;
  const wasOpen = openIndex !== -1;
  openIndex = index;
  const item = items[index];

  els.image.removeAttribute('src'); // don't show the previous photo while the next one loads
  els.image.src = photoUrl(item.id);
  els.image.alt = `Fotografia de ${formatDate(item.at)}`;
  els.position.textContent = `${index + 1} / ${items.length}`;
  els.date.textContent = item.edition > 1 ? `${formatDate(item.at)} · Edição #${item.edition}` : formatDate(item.at);
  els.download.href = `${photoUrl(item.id)}?download`;
  els.prev.disabled = index === 0;
  els.next.disabled = index === items.length - 1;
  history.replaceState(null, '', `#${encodeURIComponent(item.id)}`);

  // Load the neighbours now, so going back and forth is instant.
  for (const near of [items[index - 1], items[index + 1]]) {
    if (near) new Image().src = photoUrl(near.id);
  }

  if (!wasOpen) {
    els.viewer.hidden = false;
    document.body.style.overflow = 'hidden';
  }
}

/** The list changed while a photo is open: stay on that photo (its number may change). */
function keepViewerOn(id) {
  const index = items.findIndex((item) => item.id === id);
  if (index === -1) {
    closeViewer(); // someone else deleted it
    return;
  }
  openIndex = index;
  els.position.textContent = `${index + 1} / ${items.length}`;
  els.prev.disabled = index === 0;
  els.next.disabled = index === items.length - 1;
}

function closeViewer() {
  if (openIndex === -1) return;
  const tile = els.grid.children[openIndex]?.querySelector('button');
  openIndex = -1;
  els.viewer.hidden = true;
  els.image.removeAttribute('src');
  document.body.style.overflow = '';
  history.replaceState(null, '', location.pathname);
  tile?.focus();
}

const step = (delta) => {
  if (openIndex !== -1) openViewer(Math.max(0, Math.min(items.length - 1, openIndex + delta)));
};

els.prev.addEventListener('click', () => step(-1));
els.next.addEventListener('click', () => step(1));
$('[data-close]').addEventListener('click', closeViewer);

document.addEventListener('keydown', (event) => {
  if (openIndex === -1 || els.deleteDialog.open) return;
  if (event.key === 'ArrowLeft') step(-1);
  else if (event.key === 'ArrowRight') step(1);
  else if (event.key === 'Escape') closeViewer();
  else return;
  event.preventDefault();
});

// Swipe left / right on touch screens.
let swipeStart = null;
els.stage.addEventListener('pointerdown', (event) => {
  if (event.pointerType === 'touch' && event.isPrimary) swipeStart = { x: event.clientX, y: event.clientY };
});
els.stage.addEventListener('pointerup', (event) => {
  if (!swipeStart || !event.isPrimary) return;
  const dx = event.clientX - swipeStart.x;
  const dy = event.clientY - swipeStart.y;
  swipeStart = null;
  if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) step(dx < 0 ? 1 : -1);
});
els.stage.addEventListener('pointercancel', () => {
  swipeStart = null;
});

// ---- delete ------------------------------------------------------------------------------------

$('[data-delete]').addEventListener('click', () => {
  els.deleteDialog.returnValue = '';
  els.deleteDialog.showModal();
});

els.deleteDialog.addEventListener('close', async () => {
  if (els.deleteDialog.returnValue !== 'delete' || openIndex === -1) return;
  const index = openIndex;
  try {
    await api(`/api/admin/submissions/${encodeURIComponent(items[index].id)}`, { method: 'DELETE' });
  } catch (err) {
    console.error(err);
    alert('Não foi possível eliminar a fotografia. Tente novamente.');
    return;
  }
  closeViewer();
  await load();
  if (items.length) openViewer(Math.min(index, items.length - 1));
});

// ---- download everything ----------------------------------------------------------------------

els.exportButton.addEventListener('click', async () => {
  let parts;
  try {
    ({ parts } = await api('/api/admin/export'));
  } catch (err) {
    console.error(err);
    alert('Não foi possível preparar a transferência. Tente novamente.');
    return;
  }
  if (parts.length === 0) return;
  if (parts.length === 1) {
    location.href = '/api/admin/export/1.zip';
    return;
  }
  const fragment = document.createDocumentFragment();
  for (const part of parts) {
    const li = document.createElement('li');
    const link = document.createElement('a');
    link.className = 'button';
    link.href = `/api/admin/export/${part.part}.zip`;
    link.textContent =
      `Parte ${part.part}: ${part.count} fotografias, ${formatBytes(part.bytes)}` +
      ` (${formatDate(part.from)} – ${formatDate(part.to)})`;
    li.append(link);
    fragment.append(li);
  }
  els.parts.replaceChildren(fragment);
  els.exportDialog.showModal();
});

load();
