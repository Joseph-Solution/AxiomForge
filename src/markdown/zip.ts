// A .zip of text files, uncompressed: every OS opens one, and it needs no library. Pure.

export interface ZipFile {
  /** With / between folders. */
  path: string;
  text: string;
  modifiedAt: number;
}

/** Counts and sizes past these need the ZIP64 format. */
const MAX_FILES = 0xfffe;
const MAX_BYTES = 0xfffffffe;

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let bit = 0; bit < 8; bit++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** MS-DOS date and time (local, 2-second steps, 1980 to 2107) as one number. */
function dosTime(time: number): number {
  const d = new Date(time);
  if (!(d.getFullYear() >= 1980)) return 0x00210000; // 1980-01-01, also for an invalid date
  if (d.getFullYear() > 2107) return 0xff9fbf7d;
  const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return date * 0x10000 + ((d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1));
}

/** Little-endian fields, each [bytes, value]. */
function record(...fields: Array<[size: 2 | 4, value: number]>): Uint8Array {
  const bytes = new Uint8Array(fields.reduce((sum, [size]) => sum + size, 0));
  const view = new DataView(bytes.buffer);
  let at = 0;
  for (const [size, value] of fields) {
    if (size === 2) view.setUint16(at, value, true);
    else view.setUint32(at, value, true);
    at += size;
  }
  return bytes;
}

export function zip(files: readonly ZipFile[]): Uint8Array<ArrayBuffer> {
  if (files.length > MAX_FILES) throw new Error(`A .zip file holds at most ${MAX_FILES} files; this would be ${files.length}.`);
  const encoder = new TextEncoder();
  const parts: Uint8Array[] = [];
  const directory: Uint8Array[] = [];
  let offset = 0;
  for (const { path, text, modifiedAt } of files) {
    const name = encoder.encode(path);
    const data = encoder.encode(text);
    // Version 2.0, names in UTF-8 (bit 11), stored.
    const shared: Array<[2 | 4, number]> = [[2, 20], [2, 0x0800], [2, 0], [4, dosTime(modifiedAt)], [4, crc32(data)], [4, data.length], [4, data.length], [2, name.length], [2, 0]];
    directory.push(record([4, 0x02014b50], [2, 20], ...shared, [2, 0], [2, 0], [2, 0], [4, 0], [4, offset]), name);
    const header = record([4, 0x04034b50], ...shared);
    parts.push(header, name, data);
    offset += header.length + name.length + data.length;
  }
  const directorySize = directory.reduce((sum, part) => sum + part.length, 0);
  if (offset + directorySize > MAX_BYTES) throw new Error('These notes are too large for one .zip file (4 GB).');
  const end = record([4, 0x06054b50], [2, 0], [2, 0], [2, files.length], [2, files.length], [4, directorySize], [4, offset], [2, 0]);

  const all = [...parts, ...directory, end];
  const bytes = new Uint8Array(offset + directorySize + end.length);
  let at = 0;
  for (const part of all) {
    bytes.set(part, at);
    at += part.length;
  }
  return bytes;
}
