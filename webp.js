// WebP container helpers.
//
// WhatsApp sound stickers are a 512x512 WebP (animated, or a single frame
// wrapped as animation) that carries a TIFF EXIF block in the RIFF container.
// The EXIF block holds one IFD0 entry, tag 0x5741 ("WA"), type UNDEFINED (7),
// whose payload is a JSON document. For a sound sticker that JSON includes
// "sound-sha256": the base64 SHA-256 of the unencrypted Ogg/Opus file.
import { createHash, randomBytes } from 'node:crypto';

export const STICKER_SIDE = 512;
export const EXIF_TAG_WA = 0x5741;

export function makeChunk(fourcc, data) {
  if (typeof fourcc !== 'string' || fourcc.length !== 4) {
    throw new Error(`Invalid WebP chunk name: ${fourcc}`);
  }
  const payload = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const pad = payload.length & 1;
  const out = Buffer.alloc(8 + payload.length + pad);
  out.write(fourcc, 0, 4, 'ascii');
  out.writeUInt32LE(payload.length, 4);
  payload.copy(out, 8);
  return out;
}

export function readChunks(webp) {
  const buf = Buffer.isBuffer(webp) ? webp : Buffer.from(webp);
  if (buf.length < 12 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP') {
    throw new Error('Not a WebP file (missing RIFF/WEBP header)');
  }
  const chunks = [];
  let offset = 12;
  while (offset + 8 <= buf.length) {
    const fourcc = buf.toString('ascii', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    const start = offset + 8;
    const end = start + size;
    if (end > buf.length) throw new Error(`Truncated WebP chunk ${fourcc}`);
    chunks.push({ fourcc, data: buf.subarray(start, end) });
    offset = end + (size & 1);
  }
  return chunks;
}

function writeUInt24LE(buf, offset, value) {
  buf[offset] = value & 0xff;
  buf[offset + 1] = (value >> 8) & 0xff;
  buf[offset + 2] = (value >> 16) & 0xff;
}

function readUInt24LE(buf, offset) {
  return buf[offset] | (buf[offset + 1] << 8) | (buf[offset + 2] << 16);
}

export function packIdFor(packName = '', author = '') {
  if (!packName && !author) {
    const bytes = randomBytes(16);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = bytes.toString('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
  }
  const hex = createHash('sha256').update(`wa-sound-sticker|${packName}|${author}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** Build the JSON document that lives inside EXIF tag 0x5741. */
export function buildStickerMeta({ packName, author, emojis = ['\u{1F50A}'], soundSha256 = null } = {}) {
  const emojiList = (Array.isArray(emojis) ? emojis : [emojis])
    .map((emoji) => String(emoji || '').trim())
    .filter(Boolean);
  const meta = {
    'sticker-pack-id': packIdFor(packName || '', author || ''),
  };
  if (packName) meta['sticker-pack-name'] = String(packName).slice(0, 128);
  if (author) meta['sticker-pack-publisher'] = String(author).slice(0, 128);
  meta.emojis = emojiList.length ? emojiList : ['\u{1F50A}'];
  if (soundSha256) meta['sound-sha256'] = soundSha256;
  return meta;
}

/** Big-endian TIFF header with a single 0x5741 entry pointing at the JSON. */
export function buildExifBlock(meta) {
  const json = Buffer.from(JSON.stringify(meta), 'utf8');
  const header = Buffer.alloc(26);
  header[0] = 0x4d; // 'M'
  header[1] = 0x4d; // 'M'  -> big endian
  header.writeUInt16BE(0x002a, 2); // TIFF magic
  header.writeUInt32BE(8, 4); // IFD0 offset
  header.writeUInt16BE(1, 8); // one entry
  header.writeUInt16BE(EXIF_TAG_WA, 10); // 0x5741 "WA"
  header.writeUInt16BE(7, 12); // type UNDEFINED
  header.writeUInt32BE(json.length, 14); // count
  header.writeUInt32BE(26, 18); // value offset (right after this IFD)
  header.writeUInt32BE(0, 22); // next IFD = none
  return Buffer.concat([header, json]);
}

/** Read the 0x5741 JSON back out of a WebP, or null when there is none. */
export function readExifMeta(webp) {
  const exif = readChunks(webp).find((chunk) => chunk.fourcc === 'EXIF');
  if (!exif || exif.data.length <= 26) return null;
  const payload = exif.data;
  if (payload[0] === 0x4d && payload[1] === 0x4d && payload.readUInt16BE(10) === EXIF_TAG_WA) {
    const length = payload.readUInt32BE(14);
    const offset = payload.readUInt32BE(18);
    if (offset + length <= payload.length) {
      return JSON.parse(payload.subarray(offset, offset + length).toString('utf8'));
    }
  }
  const brace = payload.indexOf(0x7b); // '{'
  if (brace >= 0) return JSON.parse(payload.subarray(brace).toString('utf8'));
  return null;
}

function dimensionsOf(chunks) {
  const vp8x = chunks.find((chunk) => chunk.fourcc === 'VP8X');
  if (vp8x && vp8x.data.length >= 10) {
    return { width: readUInt24LE(vp8x.data, 4) + 1, height: readUInt24LE(vp8x.data, 7) + 1 };
  }
  const vp8l = chunks.find((chunk) => chunk.fourcc === 'VP8L');
  if (vp8l && vp8l.data.length >= 5 && vp8l.data[0] === 0x2f) {
    const bits = vp8l.data.readUInt32LE(1);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  const vp8 = chunks.find((chunk) => chunk.fourcc === 'VP8 ');
  if (vp8 && vp8.data.length >= 10 && vp8.data[3] === 0x9d && vp8.data[4] === 0x01 && vp8.data[5] === 0x2a) {
    return { width: vp8.data.readUInt16LE(6) & 0x3fff, height: vp8.data.readUInt16LE(8) & 0x3fff };
  }
  return { width: STICKER_SIDE, height: STICKER_SIDE };
}

function hasAlpha(chunks, vp8x) {
  return Boolean(
    (vp8x && (vp8x.data[0] & 0x10)) ||
      chunks.some((chunk) => chunk.fourcc === 'ALPH' || chunk.fourcc === 'VP8L'),
  );
}

function assemble(chunks) {
  const body = Buffer.concat(chunks);
  const riff = Buffer.alloc(12);
  riff.write('RIFF', 0, 4, 'ascii');
  riff.writeUInt32LE(4 + body.length, 4);
  riff.write('WEBP', 8, 4, 'ascii');
  return Buffer.concat([riff, body]);
}

/**
 * Rebuild the RIFF container with a fresh VP8X and our EXIF block, keeping the
 * animation frames in order: VP8X, ANIM, ANMF*, EXIF, XMP.
 */
export function injectExif(webp, meta) {
  const chunks = readChunks(webp);
  const exif = buildExifBlock(meta);
  const { width, height } = dimensionsOf(chunks);
  const vp8xOld = chunks.find((chunk) => chunk.fourcc === 'VP8X');
  const alpha = hasAlpha(chunks, vp8xOld);
  const animated =
    chunks.some((chunk) => chunk.fourcc === 'ANIM') && chunks.some((chunk) => chunk.fourcc === 'ANMF');

  if (animated) {
    const xmp = chunks.filter((chunk) => chunk.fourcc === 'XMP ');
    const rest = chunks.filter((chunk) => !['EXIF', 'VP8X', 'XMP '].includes(chunk.fourcc));
    const vp8x = Buffer.alloc(10);
    vp8x[0] = (vp8xOld ? vp8xOld.data[0] : 0) | 0x02 | 0x08 | (alpha ? 0x10 : 0);
    writeUInt24LE(vp8x, 4, width - 1);
    writeUInt24LE(vp8x, 7, height - 1);
    return assemble([
      makeChunk('VP8X', vp8x),
      ...rest.map((chunk) => makeChunk(chunk.fourcc, chunk.data)),
      makeChunk('EXIF', exif),
      ...xmp.map((chunk) => makeChunk(chunk.fourcc, chunk.data)),
    ]);
  }

  const frame = chunks.filter((chunk) => ['ALPH', 'VP8 ', 'VP8L'].includes(chunk.fourcc));
  if (!frame.length) throw new Error('WebP has no image data');
  const vp8x = Buffer.alloc(10);
  vp8x[0] = 0x08 | (alpha ? 0x10 : 0);
  writeUInt24LE(vp8x, 4, width - 1);
  writeUInt24LE(vp8x, 7, height - 1);
  return assemble([
    makeChunk('VP8X', vp8x),
    ...frame.map((chunk) => makeChunk(chunk.fourcc, chunk.data)),
    makeChunk('EXIF', exif),
  ]);
}

/**
 * WhatsApp wants `isAnimated: true` for sound stickers, so a still frame is
 * wrapped as a one-frame animation of `durationMs`.
 */
export function wrapStillAsAnimated(webp, durationMs = 1000) {
  const chunks = readChunks(webp);
  const alreadyAnimated =
    chunks.some((chunk) => chunk.fourcc === 'ANIM') && chunks.some((chunk) => chunk.fourcc === 'ANMF');
  if (alreadyAnimated) return webp;

  const { width, height } = dimensionsOf(chunks);
  const vp8xOld = chunks.find((chunk) => chunk.fourcc === 'VP8X');
  const alpha = hasAlpha(chunks, vp8xOld);
  const frame = chunks.filter((chunk) => ['ALPH', 'VP8 ', 'VP8L'].includes(chunk.fourcc));
  if (!frame.length) throw new Error('WebP has no image data');
  const exif = chunks.find((chunk) => chunk.fourcc === 'EXIF');

  const vp8x = Buffer.alloc(10);
  vp8x[0] = 0x02 | 0x08 | (alpha ? 0x10 : 0);
  writeUInt24LE(vp8x, 4, width - 1);
  writeUInt24LE(vp8x, 7, height - 1);

  const anim = Buffer.alloc(6); // transparent background
  const frameHeader = Buffer.alloc(16);
  writeUInt24LE(frameHeader, 0, 0); // x
  writeUInt24LE(frameHeader, 3, 0); // y
  writeUInt24LE(frameHeader, 6, width - 1);
  writeUInt24LE(frameHeader, 9, height - 1);
  writeUInt24LE(frameHeader, 12, Math.max(100, Math.min(0xffffff, Math.round(durationMs))));
  frameHeader[15] = 0x02; // do not blend

  const anmf = makeChunk(
    'ANMF',
    Buffer.concat([frameHeader, ...frame.map((chunk) => makeChunk(chunk.fourcc, chunk.data))]),
  );

  return assemble([
    makeChunk('VP8X', vp8x),
    makeChunk('ANIM', anim),
    anmf,
    ...(exif ? [makeChunk('EXIF', exif.data)] : []),
  ]);
}

/** Everything a caller needs to check a sticker buffer. */
export function parseSticker(webp) {
  const chunks = readChunks(webp);
  const { width, height } = dimensionsOf(chunks);
  const vp8x = chunks.find((chunk) => chunk.fourcc === 'VP8X');
  const animated =
    chunks.some((chunk) => chunk.fourcc === 'ANIM') && chunks.some((chunk) => chunk.fourcc === 'ANMF');
  return {
    width,
    height,
    animated,
    frames: chunks.filter((chunk) => chunk.fourcc === 'ANMF').length,
    bytes: webp.length,
    hasExif: chunks.some((chunk) => chunk.fourcc === 'EXIF'),
    exifMeta: readExifMeta(webp),
    chunks: chunks.map((chunk) => chunk.fourcc),
    alpha: hasAlpha(chunks, vp8x),
  };
}
