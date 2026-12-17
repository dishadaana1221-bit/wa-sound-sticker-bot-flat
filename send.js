// Putting the media pair on the wire.
//
// Two routes, same bytes on the wire:
//   native  Baileys 7.1+ understands `{ sticker, sound }` and wraps it itself.
//   manual  we upload both media and assemble field 134 ourselves, which also
//           works on 7.0.0-rc13/rc14 once the runtime codec patch is installed.
import {
  generateWAMessageFromContent,
  prepareWAMessageMedia,
  proto,
} from 'baileys';
import {
  detectProtoSupport,
  installSoundStickerCodec,
  wrapSoundStickerContent,
} from './wire.js';

const AUDIO_MIMETYPE = 'audio/ogg; codecs=opus';

/**
 * Build the message content for a sound sticker. Exported so the offline tests
 * can run the exact same assembly with a fake upload function.
 */
export async function assembleSoundStickerContent({ media, upload, logger, wrap = true }) {
  const stickerMedia = await prepareWAMessageMedia(
    {
      sticker: media.webp,
      mimetype: 'image/webp',
      isAnimated: media.animated !== false,
      width: media.width || 512,
      height: media.height || 512,
    },
    { upload, logger },
  );
  const audioMedia = await prepareWAMessageMedia(
    {
      audio: media.ogg,
      mimetype: AUDIO_MIMETYPE,
      ptt: false,
      seconds: media.seconds || undefined,
    },
    { upload, logger },
  );

  const stickerMessage = {
    ...stickerMedia.stickerMessage,
    premium: 0,
    emojis: media.emojis || '\u{1F50A}',
    audioMessage: audioMedia.audioMessage,
  };

  return wrap ? wrapSoundStickerContent(stickerMessage) : { stickerMessage };
}

function capabilities() {
  const caps = detectProtoSupport(proto);
  return caps;
}

/**
 * Send a sound sticker.
 * @param {object} sock connected Baileys socket
 * @param {string} jid destination
 * @param {object} media {webp, ogg, seconds, emojis, animated, width, height}
 */
export async function sendSoundSticker(sock, jid, media, { quoted = null, sendMode = 'auto', logger } = {}) {
  if (!sock?.relayMessage || !sock?.waUploadToServer) {
    throw new Error('sendSoundSticker needs a connected Baileys socket');
  }
  const caps = capabilities();
  installSoundStickerCodec(proto);

  const useNative = sendMode !== 'manual' && caps.native;
  if (useNative) {
    const sent = await sock.sendMessage(
      jid,
      { sticker: media.webp, sound: media.ogg },
      quoted ? { quoted } : {},
    );
    return { messageId: sent?.key?.id || null, mode: 'native' };
  }

  const content = await assembleSoundStickerContent({
    media,
    upload: sock.waUploadToServer,
    logger,
    wrap: caps.hasField134,
  });

  const userJid = sock.user?.id || sock.authState?.creds?.me?.id;
  if (!userJid) throw new Error('The socket is not logged in yet (missing user id)');

  const message = generateWAMessageFromContent(jid, content, {
    userJid,
    ...(quoted ? { quoted } : {}),
  });

  await sock.relayMessage(jid, message.message, { messageId: message.key.id });
  return { messageId: message.key.id, mode: 'manual' };
}
