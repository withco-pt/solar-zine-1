// A plain ZIP writer (no compression: the photos are already compressed), streamed
// straight to the response. Node built-ins only. Kept under 4 GB per file (no ZIP64):
// the server splits a large export into parts (see ZIP_PART_BYTES).

import { readFileSync } from 'node:fs';

/** Most bytes of photos per ZIP file, safely under the 4 GB limit of plain ZIP. */
export const ZIP_PART_BYTES = 3.5 * 1024 * 1024 * 1024;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** MS-DOS date and time of a timestamp (local time of the server, as zip tools expect). */
function dosDateTime(ms) {
  const d = new Date(ms);
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2);
  const date = ((Math.max(d.getFullYear(), 1980) - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return { time, date };
}

const write = (out, chunk) =>
  new Promise((resolve, reject) => {
    if (out.destroyed) return reject(new Error('Connection closed'));
    if (out.write(chunk)) resolve();
    else {
      out.once('drain', resolve);
      out.once('close', () => reject(new Error('Connection closed')));
    }
  });

/**
 * Streams a ZIP of the given files to `out` (a response whose headers are already sent).
 * @param {import('node:stream').Writable} out
 * @param {{ name: string, file: string, at: number }[]} entries
 */
export async function writeZip(out, entries) {
  const central = [];
  let offset = 0;

  for (const entry of entries) {
    const data = readFileSync(entry.file);
    const name = Buffer.from(entry.name, 'utf8');
    const crc = crc32(data);
    const { time, date } = dosDateTime(entry.at);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);

    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(20, 4); // version made by
    header.writeUInt16LE(20, 6); // version needed
    header.writeUInt16LE(0x0800, 8);
    header.writeUInt16LE(0, 10);
    header.writeUInt16LE(time, 12);
    header.writeUInt16LE(date, 14);
    header.writeUInt32LE(crc, 16);
    header.writeUInt32LE(data.length, 20);
    header.writeUInt32LE(data.length, 24);
    header.writeUInt16LE(name.length, 28);
    header.writeUInt32LE(offset, 42);
    central.push(header, name);

    await write(out, Buffer.concat([local, name]));
    await write(out, data);
    offset += local.length + name.length + data.length;
  }

  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  await write(out, Buffer.concat([centralBuf, end]));
  out.end();
}

/**
 * Splits items (newest first) into parts of at most ZIP_PART_BYTES and 65 000 files,
 * oldest first, so part 1 never changes as new photos arrive.
 */
export function splitParts(items) {
  const parts = [];
  let current = null;
  for (const item of [...items].reverse()) {
    if (!current || current.bytes + item.bytes > ZIP_PART_BYTES || current.items.length >= 65000) {
      current = { items: [], bytes: 0 };
      parts.push(current);
    }
    current.items.push(item);
    current.bytes += item.bytes;
  }
  return parts;
}
