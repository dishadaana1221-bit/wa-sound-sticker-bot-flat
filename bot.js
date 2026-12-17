// The WhatsApp side: connect with Baileys (QR or pairing code), then either run
// in owner mode (commands, approved people, approval queue) or in the original
// open mode when OWNER_NUMBER is empty.
import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  makeWASocket,
  proto,
  useMultiFileAuthState,
} from 'baileys';
import qrcode from 'qrcode-terminal';
import { MediaError } from './ffmpeg.js';
import { buildSoundSticker } from './media.js';
import { menuCaption, renderMenuImage, TITLE } from './menu.js';
import { HELP_TRIGGERS, replies } from './messages.js';
import { createOwnerController } from './owner.js';
import { sendSoundSticker } from './send.js';
import { dayKey, StateStore } from './state.js';
import { setWhatsAppState } from './status.js';
import { installSoundStickerCodec } from './wire.js';

const EXTENSIONS = {
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'video/webm': 'webm',
  'video/3gpp': '3gp',
  'video/x-matroska': 'mkv',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/aac': 'aac',
  'audio/ogg': 'ogg',
  'audio/opus': 'ogg',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/flac': 'flac',
  'audio/webm': 'weba',
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function unwrap(message) {
  let current = message;
  for (let depth = 0; depth < 6 && current && typeof current === 'object'; depth += 1) {
    const wrapped =
      current.ephemeralMessage ||
      current.viewOnceMessage ||
      current.viewOnceMessageV2 ||
      current.viewOnceMessageV2Extension ||
      current.documentWithCaptionMessage ||
      current.deviceSentMessage;
    if (!wrapped?.message) break;
    current = wrapped.message;
  }
  return current || {};
}

/** Plain text of a message, if it has any. */
export function messageText(message) {
  const inner = unwrap(message);
  return inner.conversation || inner.extendedTextMessage?.text || '';
}

/** The message id this message is a reply to, if any. */
export function quotedId(message) {
  const inner = unwrap(message);
  return inner.extendedTextMessage?.contextInfo?.stanzaId || null;
}

/** Which media, if any, this message carries. */
export function extractInboundMedia(message) {
  const inner = unwrap(message);
  const video = inner.videoMessage || inner.ptvMessage;
  if (video) {
    return {
      kind: 'video',
      mimetype: video.mimetype || 'video/mp4',
      caption: video.caption || '',
      fileLength: Number(video.fileLength || 0),
    };
  }
  const audio = inner.audioMessage;
  if (audio) {
    return {
      kind: 'audio',
      mimetype: audio.mimetype || 'audio/ogg',
      caption: '',
      fileLength: Number(audio.fileLength || 0),
    };
  }
  const document = inner.documentMessage;
  if (document) {
    const mimetype = String(document.mimetype || '');
    const caption = document.caption || '';
    const fileLength = Number(document.fileLength || 0);
    if (mimetype.startsWith('video/')) return { kind: 'video', mimetype, caption, fileLength };
    if (mimetype.startsWith('audio/')) return { kind: 'audio', mimetype, caption, fileLength };
    return { kind: 'unsupported', mimetype, caption, fileLength };
  }
  return null;
}

/** The plain number behind a chat or group participant. */
export function senderNumber(message) {
  const jid = message?.key?.participant || message?.key?.remoteJid || '';
  return String(jid).split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
}

/**
 * Build the per-connection message handler.
 * Exported so the tests can drive it with a fake socket and a fake download.
 */
export function createMessageHandler({
  config,
  logger,
  socket,
  reply = replies(config.langMode, {
    maxSeconds: config.maxSeconds,
    maxInputMB: config.maxInputMB,
    signature: config.signature,
  }),
  download = downloadMediaMessage,
  sendSticker = sendSoundSticker,
  state,
  menu,
  now = () => new Date(),
}) {
  const busyChats = new Set();
  const ownerMode = Boolean(config.ownerNumber);
  const store = state || new StateStore({ dir: config.stateDir, logger, now });

  const menuApi = menu || {
    caption: () => menuCaption({ dailyLimit: config.dailyLimit, signature: config.signature || TITLE }),
    image: async () =>
      renderMenuImage({
        ffmpegPath: config.ffmpegPath,
        fontPath: config.fontPath || undefined,
        logger,
      }),
  };

  const owner = ownerMode
    ? createOwnerController({
        config,
        logger,
        state: store,
        socket,
        reply,
        menu: menuApi,
        sendSticker,
        now,
      })
    : null;

  const workRoot = path.join(config.tmpDir || tmpdir(), 'wa-sound-sticker-bot');

  async function downloadAndBuild({ message, media }) {
    const extension = EXTENSIONS[media.mimetype] || (media.kind === 'video' ? 'mp4' : 'ogg');
    const inputPath = path.join(workRoot, `${randomUUID()}.${extension}`);
    await mkdir(workRoot, { recursive: true });
    try {
      const buffer = await download(message, 'buffer', {}, {
        logger,
        reuploadRequest: socket.updateMediaMessage,
      });
      if (!buffer?.length) throw new MediaError('The download came back empty.', 'unsupported');
      if (buffer.length > config.maxInputMB * 1024 * 1024) {
        throw new MediaError(`The file is bigger than ${config.maxInputMB} MB.`, 'too_big');
      }
      await writeFile(inputPath, buffer);
      return await buildSoundSticker({ input: inputPath, caption: media.caption, config });
    } finally {
      await rm(inputPath, { force: true }).catch(() => {});
    }
  }

  async function reportMediaError({ error, chat, message }) {
    if (!(error instanceof MediaError)) {
      logger.error({ err: error, chat }, 'could not build the sticker');
      await socket.sendMessage(chat, { text: reply.error('failed') }, { quoted: message }).catch(() => {});
      return;
    }
    logger.warn({ chat, code: error.code, detail: error.message }, 'media rejected');
    const code = ['unsupported', 'no_audio', 'too_long', 'too_short', 'bad_offset', 'too_big'].includes(error.code)
      ? error.code
      : 'failed';
    const extra = code === 'too_long' ? { limit: config.maxInputSeconds } : {};
    await socket.sendMessage(chat, { text: reply.error(code, extra) }, { quoted: message }).catch(() => {});
  }

  // ---------------------------------------------------------------- owner mode

  async function handleOwnerMessage({ message, chat }) {
    const text = messageText(message.message);
    if (text) {
      await owner.handleText({ text, chat, quotedId: quotedId(message.message) });
      return;
    }
    const media = extractInboundMedia(message.message);
    if (!media || media.kind === 'unsupported') return;
    if (media.fileLength && media.fileLength > config.maxInputMB * 1024 * 1024) {
      await socket.sendMessage(chat, { text: reply.error('too_big') }, { quoted: message });
      return;
    }
    if (busyChats.has(chat)) {
      await socket.sendMessage(chat, { text: reply.error('busy') }, { quoted: message });
      return;
    }
    busyChats.add(chat);
    try {
      const sticker = await downloadAndBuild({ message, media });
      await sendSticker(socket, chat, sticker, { quoted: message, sendMode: config.sendMode, logger });
      logger.info({ chat, bytes: sticker.stickerBytes, seconds: sticker.seconds }, 'sent a sticker to the owner');
    } catch (error) {
      await reportMediaError({ error, chat, message });
    } finally {
      busyChats.delete(chat);
    }
  }

  async function handleRequesterMessage({ message, media, number, chat }) {
    const person = store.person(number);

    if (!person) {
      store.ensurePerson(number);
      await store.flush();
      await owner.notifyNewContact(number, media.kind);
      return; // silence until the owner decides
    }
    if (person.status === 'banned' || person.status === 'denied') {
      logger.debug({ number, status: person.status }, 'ignoring a person the owner blocked');
      return;
    }
    if (person.status !== 'approved') {
      await owner.notifyNewContact(number, media.kind);
      return;
    }
    if (media.kind === 'unsupported') return;

    const limit = person.dailyLimit ?? config.dailyLimit;
    const used = store.usageToday(number, dayKey(now()));
    if (used >= limit) {
      await socket.sendMessage(chat, { text: reply.limitReached(limit) }, { quoted: message });
      return;
    }
    if (media.fileLength && media.fileLength > config.maxInputMB * 1024 * 1024) {
      await socket.sendMessage(chat, { text: reply.error('too_big') }, { quoted: message });
      return;
    }
    if (busyChats.has(chat)) {
      await socket.sendMessage(chat, { text: reply.error('busy') }, { quoted: message });
      return;
    }

    busyChats.add(chat);
    try {
      const sticker = await downloadAndBuild({ message, media });
      const queued = await owner.queueForApproval({
        media: sticker,
        number,
        chat,
        seconds: sticker.seconds,
        emojis: config.emojis,
      });
      logger.info(
        { number, id: queued.id, seconds: sticker.seconds, bytes: sticker.stickerBytes, used, limit },
        'queued a sticker for the owner',
      );
    } catch (error) {
      await reportMediaError({ error, chat, message });
    } finally {
      busyChats.delete(chat);
    }
  }

  // ----------------------------------------------------------------- open mode

  async function handleOpenMessage({ message, chat }) {
    const text = messageText(message.message);
    const media = extractInboundMedia(message.message);

    if (!media) {
      if (text) {
        const body = HELP_TRIGGERS.test(text.trim()) ? reply.help() : reply.usage();
        await socket.sendMessage(chat, { text: body }, { quoted: message });
      }
      return;
    }
    if (media.kind === 'unsupported') {
      await socket.sendMessage(chat, { text: reply.error('unsupported') }, { quoted: message });
      return;
    }
    if (media.fileLength && media.fileLength > config.maxInputMB * 1024 * 1024) {
      await socket.sendMessage(chat, { text: reply.error('too_big') }, { quoted: message });
      return;
    }
    if (busyChats.has(chat)) {
      await socket.sendMessage(chat, { text: reply.error('busy') }, { quoted: message });
      return;
    }
    busyChats.add(chat);
    try {
      const sticker = await downloadAndBuild({ message, media });
      const sent = await sendSticker(socket, chat, sticker, {
        quoted: message,
        sendMode: config.sendMode,
        logger,
      });
      logger.info(
        { chat, mode: sent.mode, messageId: sent.messageId, bytes: sticker.stickerBytes, seconds: sticker.seconds },
        'sent a sound sticker',
      );
    } catch (error) {
      await reportMediaError({ error, chat, message });
    } finally {
      busyChats.delete(chat);
    }
  }

  // -------------------------------------------------------------------- router

  return async function handleMessage(message) {
    if (!message?.message || message.key?.fromMe) return;
    const chat = message.key.remoteJid;
    if (!chat || String(chat).endsWith('@broadcast') || String(chat).endsWith('@newsletter')) return;

    const isGroup = String(chat).endsWith('@g.us');

    if (ownerMode) {
      // Groups are always silent in owner mode, from anyone.
      if (isGroup) {
        logger.debug({ chat }, 'ignoring a group message');
        return;
      }
      const number = senderNumber(message);
      if (number === config.ownerNumber) {
        await handleOwnerMessage({ message, chat });
        return;
      }
      const media = extractInboundMedia(message.message);
      if (!media) {
        // Plain text from someone else: no reply at all.
        if (messageText(message.message)) await owner.notifyNewContact(number, 'text');
        return;
      }
      await handleRequesterMessage({ message, media, number, chat });
      return;
    }

    if (isGroup && !config.replyInGroups) {
      logger.debug({ chat }, 'ignoring a group message (REPLY_IN_GROUPS is off)');
      return;
    }
    const number = senderNumber(message);
    if (config.allowedSenders.length && !config.allowedSenders.includes(number)) {
      logger.debug({ number, chat }, 'ignoring a sender outside ALLOWED_SENDERS');
      return;
    }
    await handleOpenMessage({ message, chat });
  };
}

export async function startBot(config, logger) {
  await mkdir(config.authDir, { recursive: true });
  const { state, saveCreds } = await useMultiFileAuthState(config.authDir);

  const store = await new StateStore({ dir: config.stateDir, logger }).init();
  if (config.ownerNumber) {
    const approved = store.listPeople('approved').length;
    logger.info(
      { owner: config.ownerNumber, approved, pending: store.listPending().length, stateDir: config.stateDir, writable: store.writable },
      'owner mode: only the owner gets commands, every sticker waits for approval',
    );
  }

  let version;
  try {
    ({ version } = await fetchLatestBaileysVersion());
  } catch (error) {
    logger.warn({ err: error }, 'could not fetch the WhatsApp web version, using the bundled one');
  }

  const baileysLogger = logger.child({ module: 'baileys' }, { level: 'warn' });
  const reply = replies(config.langMode, {
    maxSeconds: config.maxSeconds,
    maxInputMB: config.maxInputMB,
    signature: config.signature,
  });

  let menuImage;
  const menu = {
    caption: () => menuCaption({ dailyLimit: config.dailyLimit, signature: config.signature || TITLE }),
    image: async () => {
      if (menuImage !== undefined) return menuImage;
      menuImage = await renderMenuImage({
        ffmpegPath: config.ffmpegPath,
        fontPath: config.fontPath || undefined,
        logger,
      });
      return menuImage;
    },
  };

  let current = null;
  let shuttingDown = false;

  const connect = async () => {
    const sock = makeWASocket({
      ...(version ? { version } : {}),
      auth: state,
      logger: baileysLogger,
      browser: Browsers.ubuntu('Chrome'),
      markOnlineOnConnect: false,
      syncFullHistory: false,
      generateHighQualityLinkPreview: false,
      getMessage: async () => undefined,
      shouldIgnoreJid: (jid) => String(jid).endsWith('@broadcast') || String(jid).endsWith('@newsletter'),
    });
    current = sock;

    sock.ev.on('creds.update', saveCreds);

    if (config.loginMode === 'pair' && !state.creds.registered) {
      // The socket needs a moment before it accepts a pairing request.
      await sleep(2500);
      try {
        const code = await sock.requestPairingCode(config.waNumber);
        logger.info(
          `Pairing code for +${config.waNumber}: ${code}\n` +
            'Open WhatsApp on that number -> Linked devices -> Link with phone number -> type the code.',
        );
      } catch (error) {
        logger.error({ err: error }, 'could not request a pairing code; falling back to the QR flow');
      }
    }

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;
      if (qr) {
        logger.info('Scan this QR code with WhatsApp -> Linked devices -> Link a device');
        qrcode.generate(qr, { small: true });
      }
      if (connection === 'open') {
        setWhatsAppState('connected');
        logger.info(`connected as ${sock.user?.id || 'unknown'}`);
      }
      if (connection === 'close') {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        if (shuttingDown) return;
        if (statusCode === DisconnectReason.loggedOut) {
          setWhatsAppState('logged_out');
          logger.error(
            `logged out by WhatsApp. Delete ${config.authDir} and link the number again (a new QR or pairing code).`,
          );
          process.exit(1);
        }
        setWhatsAppState('reconnecting');
        logger.warn(`connection closed (${statusCode ?? 'unknown'}), reconnecting`);
        await sleep(3000);
        await connect();
      }
    });

    const handleMessage = createMessageHandler({ config, logger, socket: sock, reply, state: store, menu });
    sock.ev.on('messages.upsert', ({ messages, type }) => {
      if (type !== 'notify') return;
      for (const message of messages) {
        void handleMessage(message).catch((error) => {
          logger.error({ err: error }, 'failed to handle a message');
        });
      }
    });

    return sock;
  };

  installSoundStickerCodec(proto);
  const sock = await connect();

  const shutdown = async (signal) => {
    shuttingDown = true;
    logger.info(`received ${signal}, closing the connection`);
    try {
      await (current || sock).end(undefined);
    } catch {
      /* the socket may already be gone */
    }
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));

  return sock;
}
