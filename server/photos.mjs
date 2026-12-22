// Photo storage: files on the Railway volume, no database.
//
// Each submission is two files with the same id:
//   photos/<id>.<ext>   the photo, compressed by the phone (≤ PHOTO_MAX_SIDE px, ≤ PHOTO_MAX_BYTES)
//   thumbs/<id>.<ext>   a small copy for the gallery grid, also made by the phone
// The id holds the date (UTC) and the zine edition: 20261222-153012-e1-a1b2c3d4,
// so listing photos/ sorted by name is the list of submissions, newest last.
// Deleting moves both files to deleted/ (nothing is ever erased by the app).
//
// The phone does the compressing; the checks here make sure nothing else gets in:
// only WebP or JPEG, recognised by their contents, within the size limits, and
// never beyond the quota or when the disk is almost full.

import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, renameSync, statfsSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const PHOTO_MAX_BYTES = 1024 * 1024;
export const PHOTO_MAX_SIDE = 2400;
export const THUMB_MAX_BYTES = 150 * 1024;
export const THUMB_MAX_SIDE = 800;
/** Free disk space always kept (photos are refused below it). */
export const DISK_RESERVE_BYTES = 200 * 1024 * 1024;

export const ID = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})-e(\d{1,3})-[0-9a-f]{8}$/;
export const TYPES = { webp: 'image/webp', jpg: 'image/jpeg' };

/** Width and height from a WebP file's header, or null if it isn't a WebP. */
function webpSize(buf) {
  if (buf.length < 30 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP') return null;
  const chunk = buf.toString('ascii', 12, 16);
  if (chunk === 'VP8 ') {
    if (buf[23] !== 0x9d || buf[24] !== 0x01 || buf[25] !== 0x2a) return null;
    return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
  }
  if (chunk === 'VP8L') {
    if (buf[20] !== 0x2f) return null;
    const [b0, b1, b2, b3] = [buf[21], buf[22], buf[23], buf[24]];
    return { width: 1 + (((b1 & 0x3f) << 8) | b0), height: 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6)) };
  }
  if (chunk === 'VP8X') return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
  return null;
}

/** Width and height from a JPEG's frame header (SOFn marker), or null if it isn't a JPEG. */
function jpegSize(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) return null;
    const marker = buf[i + 1];
    const length = buf.readUInt16BE(i + 2);
    const isFrame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isFrame) return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    i += 2 + length;
  }
  return null;
}

/** Recognises an image by its contents: { ext, width, height } or null. */
export function inspectImage(buf) {
  const webp = webpSize(buf);
  if (webp) return { ext: 'webp', ...webp };
  const jpeg = jpegSize(buf);
  if (jpeg) return { ext: 'jpg', ...jpeg };
  return null;
}

const pad = (n, size = 2) => String(n).padStart(size, '0');

function newId(edition, now = new Date()) {
  const date = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}`;
  const time = `${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
  return `${date}-${time}-e${edition}-${randomBytes(4).toString('hex')}`;
}

/** Date (ms) and edition from an id. */
export function parseId(id) {
  const m = ID.exec(id);
  if (!m) return null;
  const [, y, mo, d, h, mi, s, edition] = m;
  return { at: Date.UTC(+y, +mo - 1, +d, +h, +mi, +s), edition: Number(edition) };
}

/** Where photos live: DATA_DIR, else the Railway volume, else ./data. */
export function dataDir(root) {
  return process.env.DATA_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH || join(root, 'data');
}

export function quotaBytes() {
  const mb = Number(process.env.PHOTOS_QUOTA_MB);
  return mb > 0 ? mb * 1024 * 1024 : Infinity;
}

/**
 * @param {{ dir: string, quota?: number }} options
 */
export function createPhotoStore({ dir, quota = Infinity }) {
  const dirs = {
    photos: join(dir, 'photos'),
    thumbs: join(dir, 'thumbs'),
    deleted: join(dir, 'deleted'),
    tmp: join(dir, 'tmp'),
  };
  for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true });

  /** @type {{ id: string, ext: string, thumbExt: string, at: number, edition: number, bytes: number }[] | null} */
  let cache = null;

  function list() {
    if (cache) return cache;
    const thumbs = new Map();
    for (const name of readdirSync(dirs.thumbs)) {
      const [id, ext] = name.split('.');
      if (TYPES[ext]) thumbs.set(id, ext);
    }
    const items = [];
    for (const name of readdirSync(dirs.photos)) {
      const [id, ext] = name.split('.');
      const info = parseId(id);
      if (!info || !TYPES[ext]) continue;
      const { size } = statSync(join(dirs.photos, name));
      items.push({ id, ext, thumbExt: thumbs.get(id) ?? ext, ...info, bytes: size });
    }
    items.sort((a, b) => (a.id < b.id ? 1 : -1)); // newest first
    cache = items;
    return items;
  }

  const usedBytes = () => list().reduce((sum, item) => sum + item.bytes, 0);

  function diskFree() {
    const fs = statfsSync(dir);
    return fs.bavail * fs.bsize;
  }

  /**
   * Checks and stores one submission.
   * @returns {{ status: number, body: object }}
   */
  function save({ photo, thumb, edition }) {
    const p = inspectImage(photo);
    const t = inspectImage(thumb);
    if (!p || !t) return { status: 415, body: { error: 'unsupported' } };
    if (photo.length > PHOTO_MAX_BYTES || thumb.length > THUMB_MAX_BYTES) return { status: 413, body: { error: 'tooLarge' } };
    if (Math.max(p.width, p.height) > PHOTO_MAX_SIDE || Math.max(t.width, t.height) > THUMB_MAX_SIDE) {
      return { status: 413, body: { error: 'tooLarge' } };
    }
    const size = photo.length + thumb.length;
    if (usedBytes() + size > quota || diskFree() - size < DISK_RESERVE_BYTES) {
      console.error('Photo refused: storage is full.');
      return { status: 507, body: { error: 'full' } };
    }

    const id = newId(edition);
    // Write to tmp/ first and move into place, so a half-written file is never listed.
    // The thumb goes first: a listed photo always has its thumb.
    const tmpThumb = join(dirs.tmp, `${id}-thumb.${t.ext}`);
    const tmpPhoto = join(dirs.tmp, `${id}.${p.ext}`);
    writeFileSync(tmpThumb, thumb);
    writeFileSync(tmpPhoto, photo);
    renameSync(tmpThumb, join(dirs.thumbs, `${id}.${t.ext}`));
    renameSync(tmpPhoto, join(dirs.photos, `${id}.${p.ext}`));
    cache = null;
    console.log(`Photo received: ${id} (${Math.round(photo.length / 1024)} KB, ${p.width}×${p.height})`);
    return { status: 201, body: { id } };
  }

  const find = (id) => (ID.test(id) ? list().find((item) => item.id === id) : undefined);

  function photoFile(id) {
    const item = find(id);
    return item ? join(dirs.photos, `${id}.${item.ext}`) : null;
  }

  function thumbFile(id) {
    const item = find(id);
    if (!item) return null;
    const file = join(dirs.thumbs, `${id}.${item.thumbExt}`);
    return existsSync(file) ? file : join(dirs.photos, `${id}.${item.ext}`);
  }

  /** Moves a submission to deleted/. Returns false if there is no such submission. */
  function remove(id) {
    const item = find(id);
    if (!item) return false;
    renameSync(join(dirs.photos, `${id}.${item.ext}`), join(dirs.deleted, `${id}.${item.ext}`));
    const thumb = join(dirs.thumbs, `${id}.${item.thumbExt}`);
    if (existsSync(thumb)) renameSync(thumb, join(dirs.deleted, `${id}-thumb.${item.thumbExt}`));
    cache = null;
    console.log(`Photo deleted (moved to deleted/): ${id}`);
    return true;
  }

  return { dir, list, usedBytes, diskFree, save, photoFile, thumbFile, remove };
}
