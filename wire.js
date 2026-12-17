// The protobuf side of WhatsApp sound stickers.
//
// Wire shape (message field numbers):
//   Message.audioStickerMessage (134) = FutureProofMessage {
//     message (1) = Message {
//       stickerMessage (26) = StickerMessage {
//         ...fields 1..22...,
//         premium (24) = 0,
//         emojis  (25) = "🔊",
//         audioMessage (26) = AudioMessage { mimetype: "audio/ogg; codecs=opus", ... }
//       }
//     }
//   }
//
// Baileys 7.0.0-rc13/rc14 stop at field 114 and silently drop 134, which is why
// this module can patch proto.Message.encode/decode in memory at runtime. Newer
// releases (7.1+, including the pinned 7.2.3) ship the field, and then the patch
// is skipped and the message is assembled directly.
export const FIELD = Object.freeze({
  AUDIO_STICKER: 134,
  MESSAGE: 1,
  STICKER: 26,
  PREMIUM: 24,
  EMOJIS: 25,
  AUDIO: 26,
});

export const CODEC_MARK = Symbol.for('wa-sound-sticker-bot.codec');

export function encodeVarint(value) {
  const bytes = [];
  let n = value >>> 0;
  while (n > 0x7f) {
    bytes.push((n & 0x7f) | 0x80);
    n >>>= 7;
  }
  bytes.push(n);
  return Buffer.from(bytes);
}

export function decodeVarint(buf, offset) {
  let value = 0;
  let shift = 0;
  let read = 0;
  while (offset + read < buf.length) {
    const byte = buf[offset + read];
    value |= (byte & 0x7f) << shift;
    read += 1;
    if ((byte & 0x80) === 0) return { value: value >>> 0, bytes: read, ok: true };
    shift += 7;
    if (shift > 35) break;
  }
  return { value: 0, bytes: 0, ok: false };
}

/** Walk a protobuf message and return its top-level fields. */
export function scanFields(input) {
  const data = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const fields = [];
  let offset = 0;
  while (offset < data.length) {
    const tag = decodeVarint(data, offset);
    if (!tag.ok) break;
    const fieldNum = tag.value >>> 3;
    const wireType = tag.value & 0x07;
    offset += tag.bytes;
    if (wireType === 0) {
      const value = decodeVarint(data, offset);
      if (!value.ok) break;
      offset += value.bytes;
      fields.push({ fieldNum, wireType, varint: value.value });
    } else if (wireType === 2) {
      const length = decodeVarint(data, offset);
      if (!length.ok) break;
      const start = offset + length.bytes;
      const end = start + length.value;
      if (end > data.length) break;
      fields.push({ fieldNum, wireType, value: data.subarray(start, end) });
      offset = end;
    } else if (wireType === 1) {
      offset += 8;
    } else if (wireType === 5) {
      offset += 4;
    } else {
      break;
    }
  }
  return fields;
}

export function findField(fields, fieldNum, wireType) {
  return fields.find((field) => field.fieldNum === fieldNum && field.wireType === wireType) || null;
}

/** Wrap a sticker (with its audioMessage) in field 134. */
export function wrapSoundStickerContent(stickerMessage) {
  return { audioStickerMessage: { message: { stickerMessage } } };
}

/**
 * Does this proto already understand field 134? Asked behaviourally: encode a
 * probe message and look for the field tag, which catches builds whose schema
 * claims the field but whose encoder drops it.
 */
export function detectProtoSupport(proto) {
  const result = { hasField134: false, hasStickerAudio: false, native: false };
  const tag = encodeVarint((FIELD.AUDIO_STICKER << 3) | 2);
  try {
    const probe = proto.Message.create({
      audioStickerMessage: { message: { stickerMessage: { mimetype: 'image/webp' } } },
    });
    const bytes = Buffer.from(proto.Message.encode(probe).finish());
    result.hasField134 = bytes.length > 0 && bytes.indexOf(tag) >= 0;
  } catch {
    result.hasField134 = false;
  }
  try {
    const sticker = proto.Message.StickerMessage.create({
      mimetype: 'image/webp',
      audioMessage: { mimetype: 'audio/ogg; codecs=opus' },
    });
    const bytes = Buffer.from(proto.Message.StickerMessage.encode(sticker).finish());
    result.hasStickerAudio = bytes.length > 0;
  } catch {
    result.hasStickerAudio = false;
  }
  result.native = result.hasField134 && result.hasStickerAudio;
  return result;
}

function hasOwnField(type, name) {
  return Boolean(type && Object.prototype.hasOwnProperty.call(type.prototype || {}, name));
}

/**
 * Teach an older proto to carry sound stickers without touching node_modules:
 * `encode` moves stickerMessage.audioMessage into field 134, `decode` puts it
 * back where callers expect it. Safe to call more than once; a no-op when the
 * proto already supports the field.
 */
export function installSoundStickerCodec(proto) {
  if (!proto?.Message) throw new Error('installSoundStickerCodec needs proto.Message');
  if (proto.Message[CODEC_MARK]) return { installed: true, patched: proto.Message[CODEC_MARK].patched };
  if (detectProtoSupport(proto).native) {
    proto.Message[CODEC_MARK] = { patched: false };
    return { installed: true, patched: false };
  }

  const origEncode = proto.Message.encode;
  const origDecode = proto.Message.decode;
  const stickerHasPremium = hasOwnField(proto.Message.StickerMessage, 'premium');
  const stickerHasEmojis = hasOwnField(proto.Message.StickerMessage, 'emojis');

  proto.Message.encode = function encodeWithSoundSticker(message, writer) {
    if (message && typeof message === 'object' && message.stickerMessage?.audioMessage) {
      const { stickerMessage, ...rest } = message;
      const { audioMessage, ...stickerRest } = stickerMessage;
      const out = origEncode.call(this, rest, writer);
      out.uint32((FIELD.AUDIO_STICKER << 3) | 2).fork();
      out.uint32((FIELD.MESSAGE << 3) | 2).fork();
      out.uint32((FIELD.STICKER << 3) | 2).fork();
      proto.Message.StickerMessage.encode(stickerRest, out);
      if (!stickerHasPremium) {
        out.uint32((FIELD.PREMIUM << 3) | 0).uint32(Number(stickerMessage.premium) || 0);
      }
      if (!stickerHasEmojis && stickerMessage.emojis) {
        out.uint32((FIELD.EMOJIS << 3) | 2).string(String(stickerMessage.emojis));
      }
      out.uint32((FIELD.AUDIO << 3) | 2).bytes(proto.Message.AudioMessage.encode(audioMessage).finish());
      out.ldelim();
      out.ldelim();
      out.ldelim();
      return out;
    }
    return origEncode.call(this, message, writer);
  };

  proto.Message.decode = function decodeWithSoundSticker(reader, length) {
    let raw = null;
    let start = 0;
    let end = 0;
    if (reader instanceof Uint8Array) {
      raw = reader;
      start = 0;
      end = length === undefined ? reader.length : length;
    } else if (reader && reader.buf instanceof Uint8Array) {
      raw = reader.buf;
      start = reader.pos;
      end = length === undefined ? reader.len : reader.pos + length;
    }

    const message = origDecode.call(this, reader, length);

    if (raw && end > start && end <= raw.length) {
      const outer = scanFields(raw.subarray(start, end));
      const audioSticker = findField(outer, FIELD.AUDIO_STICKER, 2);
      if (audioSticker) {
        const wrapped = findField(scanFields(audioSticker.value), FIELD.MESSAGE, 2);
        if (wrapped) {
          const inner = proto.Message.decode(wrapped.value);
          const stickerBytes = findField(scanFields(wrapped.value), FIELD.STICKER, 2);
          if (stickerBytes && inner.stickerMessage) {
            for (const field of scanFields(stickerBytes.value)) {
              if (field.fieldNum === FIELD.PREMIUM && field.wireType === 0) {
                inner.stickerMessage.premium = field.varint;
              } else if (field.fieldNum === FIELD.EMOJIS && field.wireType === 2) {
                inner.stickerMessage.emojis = Buffer.from(field.value).toString('utf8');
              } else if (field.fieldNum === FIELD.AUDIO && field.wireType === 2) {
                inner.stickerMessage.audioMessage = proto.Message.AudioMessage.decode(field.value);
              }
            }
          }
          message.audioStickerMessage = proto.Message.FutureProofMessage
            ? proto.Message.FutureProofMessage.create({ message: inner })
            : { message: inner };
        }
      }
    }
    return message;
  };

  proto.Message[CODEC_MARK] = { patched: true };
  return { installed: true, patched: true };
}

const WRAPPERS = [
  'deviceSentMessage',
  'ephemeralMessage',
  'viewOnceMessage',
  'viewOnceMessageV2',
  'viewOnceMessageV2Extension',
  'editedMessage',
  'audioStickerMessage',
];

/** Dig the sticker out of a (possibly wrapped) inbound message. */
export function extractSoundSticker(messageOrWrapper) {
  let current = messageOrWrapper?.message ?? messageOrWrapper;
  for (let depth = 0; depth < 8 && current && typeof current === 'object'; depth += 1) {
    if (current.stickerMessage) {
      const sticker = current.stickerMessage;
      return {
        sticker,
        audio: sticker.audioMessage || null,
        animated: Boolean(sticker.isAnimated),
        emojis: sticker.emojis || null,
        premium: sticker.premium ?? null,
        seconds: sticker.audioMessage?.seconds ?? null,
        mimetype: sticker.audioMessage?.mimetype || null,
        hasAudio: Boolean(sticker.audioMessage),
      };
    }
    const next = WRAPPERS.map((key) => current[key]?.message ?? current[key]).find(
      (candidate) => candidate && typeof candidate === 'object',
    );
    if (!next) break;
    current = next;
  }
  return null;
}
