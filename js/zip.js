/**
 * Minimal ZIP reader — enough for compressed MusicXML (.mxl) and MuseScore (.mscz),
 * which are both just zip containers. Inflate is delegated to the platform's
 * DecompressionStream, so there is no bundled decompressor.
 */

const SIG_EOCD = 0x06054b50;
const SIG_CEN = 0x02014b50;

export function readZip(arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  const view = new DataView(arrayBuffer);

  // End of central directory: scan backwards over the (max 64k) trailing comment.
  let eocd = -1;
  const floor = Math.max(0, bytes.length - 66000);
  for (let i = bytes.length - 22; i >= floor; i--) {
    if (view.getUint32(i, true) === SIG_EOCD) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('not a zip archive');

  const count = view.getUint16(eocd + 10, true);
  let off = view.getUint32(eocd + 16, true);
  const entries = [];

  for (let i = 0; i < count && off + 46 <= bytes.length; i++) {
    if (view.getUint32(off, true) !== SIG_CEN) break;
    const method = view.getUint16(off + 10, true);
    const compSize = view.getUint32(off + 20, true);
    const nameLen = view.getUint16(off + 28, true);
    const extraLen = view.getUint16(off + 30, true);
    const commentLen = view.getUint16(off + 32, true);
    const localOff = view.getUint32(off + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(off + 46, off + 46 + nameLen));

    // The local header repeats the name/extra with possibly different lengths.
    const lNameLen = view.getUint16(localOff + 26, true);
    const lExtraLen = view.getUint16(localOff + 28, true);
    const start = localOff + 30 + lNameLen + lExtraLen;

    entries.push({ name, method, data: bytes.subarray(start, start + compSize) });
    off += 46 + nameLen + extraLen + commentLen;
  }

  if (!entries.length) throw new Error('zip archive is empty');
  return entries;
}

export async function entryText(entry) {
  if (entry.method === 0) return new TextDecoder().decode(entry.data);
  if (entry.method !== 8) throw new Error(`unsupported zip compression (${entry.method})`);
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('this browser cannot inflate zip files — use the uncompressed .musicxml export');
  }
  const stream = new Blob([entry.data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return await new Response(stream).text();
}

// ── writing ──────────────────────────────────────────────────────────

let crcTable = null;

function crc32(bytes, crc = 0) {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  crc = ~crc >>> 0;
  for (let i = 0; i < bytes.length; i++) crc = crcTable[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
  return ~crc >>> 0;
}

/** MS-DOS time and date, which is what a zip carries. */
function dosTime(d) {
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

/**
 * A zip of the given files, stored rather than deflated: what goes in here is
 * already compressed media, and deflating it again would cost time for nothing.
 * `files` is `[{ name, data }]`, data a Blob, a string or bytes. The result is a
 * Blob that refers to the inputs rather than copying them, so a session of large
 * takes does not need twice its size in memory.
 */
export async function writeZip(files, when = new Date()) {
  const enc = new TextEncoder();
  const { time, date } = dosTime(when);
  const parts = [];
  const central = [];
  let offset = 0;

  for (const file of files) {
    const data = typeof file.data === 'string' ? enc.encode(file.data)
      : file.data instanceof Uint8Array ? file.data
      : new Uint8Array(await file.data.arrayBuffer());
    const name = enc.encode(file.name);
    const crc = crc32(data);
    const size = data.length;
    if (offset + size > 0xFFFFFFFF) throw new Error('a session this large needs zip64, which this does not write');

    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);              // version needed
    local.setUint16(6, 0x0800, true);          // names are UTF-8
    local.setUint16(8, 0, true);               // stored
    local.setUint16(10, time, true);
    local.setUint16(12, date, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, size, true);
    local.setUint32(22, size, true);
    local.setUint16(26, name.length, true);
    local.setUint16(28, 0, true);
    parts.push(local.buffer, name, typeof file.data === 'string' || file.data instanceof Uint8Array ? data : file.data);

    const cen = new DataView(new ArrayBuffer(46));
    cen.setUint32(0, SIG_CEN, true);
    cen.setUint16(4, 20, true);
    cen.setUint16(6, 20, true);
    cen.setUint16(8, 0x0800, true);
    cen.setUint16(10, 0, true);
    cen.setUint16(12, time, true);
    cen.setUint16(14, date, true);
    cen.setUint32(16, crc, true);
    cen.setUint32(20, size, true);
    cen.setUint32(24, size, true);
    cen.setUint16(28, name.length, true);
    cen.setUint32(42, offset, true);
    central.push(cen.buffer, name);

    offset += 30 + name.length + size;
  }

  const cenSize = central.reduce((n, p) => n + p.byteLength, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, SIG_EOCD, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, cenSize, true);
  end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, end.buffer], { type: 'application/zip' });
}
