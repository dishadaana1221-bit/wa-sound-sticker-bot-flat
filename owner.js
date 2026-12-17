// Owner commands and the approval queue.
//
// Everything here is owner facing: commands are English, and nothing is sent
// to a requester until the owner approves it.
import { randomBytes } from 'node:crypto';
import { dayKey } from './state.js';

export const APPROVE_WORDS = /^(ok|okay|approve|approved|yes|y)$/i;
export const REJECT_WORDS = /^(no|nope|reject|rejected|deny|denied)$/i;

export function digits(value) {
  return String(value || '').replace(/[^0-9]/g, '');
}

export function shortId() {
  return randomBytes(3).toString('hex');
}

/** ".add 201234567890 3" -> { command: 'add', rest: '201234567890 3' } */
export function parseCommand(text) {
  const match = /^\.([a-zA-Z]+)\b\s*([\s\S]*)$/.exec(String(text || '').trim());
  if (!match) return null;
  return { command: match[1].toLowerCase(), rest: match[2].trim() };
}

export function createOwnerController({
  config,
  logger = console,
  state,
  socket,
  reply,
  menu,
  sendSticker,
  now = () => new Date(),
}) {
  const ownerJid = `${config.ownerNumber}@s.whatsapp.net`;
  const today = () => dayKey(now());

  async function sendText(chat, text, quoted) {
    return socket.sendMessage(chat, { text }, quoted ? { quoted } : {});
  }

  async function notifyNewContact(number, kind = 'text') {
    const person = state.ensurePerson(number);
    // Only people the owner has never decided on are worth a notification.
    if (person.status !== 'new' || person.notifiedAt) return false;
    state.updatePerson(number, { notifiedAt: now().toISOString() });
    await state.flush();
    const what = kind === 'text' ? 'a text message' : `a ${kind} file`;
    await sendText(
      ownerJid,
      `New contact: +${number}\nThey sent ${what}. Nothing was sent back to them.\n.add ${number} to approve them, .ban ${number} to block them.`,
    );
    logger.info({ number }, 'notified the owner about a new contact');
    return true;
  }

  /** Build a pending record and show the sticker to the owner for approval. */
  async function queueForApproval({ media, number, chat, seconds, emojis }) {
    const id = shortId();
    const record = {
      id,
      number,
      chat,
      seconds,
      emojis,
      createdAt: now().toISOString(),
      ownerInfoMessageId: null,
      ownerStickerMessageId: null,
    };
    state.addPending(record);
    await state.saveMedia(id, { webp: media.webp, ogg: media.ogg });

    const sent = await sendSticker(socket, ownerJid, media, { sendMode: config.sendMode, logger });
    const info = await sendText(
      ownerJid,
      `#${id} from +${number} - ${seconds}s\nReply ok or no, or use .ok ${id} / .no ${id}`,
    );

    record.ownerStickerMessageId = sent?.messageId || null;
    record.ownerInfoMessageId = info?.key?.id || null;
    await state.flush();
    return { id, record };
  }

  async function approve(id, chat) {
    const record = state.getPending(id);
    if (!record) {
      await sendText(chat, `No pending request with id ${id}. .pending lists them.`);
      return false;
    }
    const media = await state.readMedia(id);
    if (!media) {
      await state.removePending(id);
      await state.flush();
      await sendText(chat, `#${id} has no media any more, it expired. Removed it.`);
      return false;
    }
    await sendSticker(
      socket,
      record.chat,
      {
        webp: media.webp,
        ogg: media.ogg,
        seconds: record.seconds,
        emojis: record.emojis,
        animated: true,
        width: 512,
        height: 512,
      },
      { sendMode: config.sendMode, logger },
    );
    state.recordDelivery(record.number, today());
    await state.removePending(id);
    await state.flush();
    const used = state.usageToday(record.number, today());
    const limit = state.person(record.number)?.dailyLimit ?? config.dailyLimit;
    await sendText(chat, `#${id} approved and sent to +${record.number}. Today: ${used}/${limit}.`);
    logger.info({ id, number: record.number }, 'approved a pending sticker');
    return true;
  }

  async function reject(id, chat) {
    const record = state.getPending(id);
    if (!record) {
      await sendText(chat, `No pending request with id ${id}. .pending lists them.`);
      return false;
    }
    await sendText(record.chat, reply.rejected()).catch(() => {});
    await state.removePending(id);
    await state.flush();
    await sendText(chat, `#${id} rejected. +${record.number} was told politely and their daily count is untouched.`);
    logger.info({ id, number: record.number }, 'rejected a pending sticker');
    return true;
  }

  function formatPeople() {
    const people = state.listPeople('approved');
    if (!people.length) return 'No approved people yet. Add one with .add <number>.';
    const lines = [`Approved people (${people.length}):`];
    for (const person of people) {
      const limit = person.dailyLimit ?? config.dailyLimit;
      lines.push(
        `+${person.number}  today ${state.usageToday(person.number, today())}/${limit}  total ${person.delivered || 0}`,
      );
    }
    return lines.join('\n');
  }

  function formatPending() {
    const pending = state.listPending();
    if (!pending.length) return 'Nothing waiting for approval.';
    const lines = [`Waiting for your ok (${pending.length}):`];
    for (const record of pending) {
      const ageMinutes = Math.max(0, Math.round((now().getTime() - Date.parse(record.createdAt)) / 60000));
      lines.push(`#${record.id}  +${record.number}  ${record.seconds}s  queued ${ageMinutes}m ago`);
    }
    lines.push('Reply ok / no to the request message, or use .ok <id> / .no <id>.');
    return lines.join('\n');
  }

  /** Handle a text message from the owner. Returns true when it was answered. */
  async function handleText({ text, chat, quotedId }) {
    const body = String(text || '').trim();
    const parsed = parseCommand(body);

    if (!parsed) {
      const pending = state.findPendingByMessageId(quotedId);
      if (pending && APPROVE_WORDS.test(body)) return approve(pending.id, chat);
      if (pending && REJECT_WORDS.test(body)) return reject(pending.id, chat);
      await sendText(chat, 'Type .menu for the command list.');
      return true;
    }

    const { command, rest } = parsed;
    const [first, second] = rest.split(/\s+/);

    switch (command) {
      case 'menu':
      case 'help': {
        const caption = menu.caption();
        const image = await menu.image();
        if (image) await socket.sendMessage(chat, { image, mimetype: 'image/png', caption });
        else await sendText(chat, caption);
        return true;
      }

      case 'add': {
        const number = digits(first);
        if (!number) {
          await sendText(chat, 'Usage: .add <number> [daily limit]');
          return true;
        }
        const limit = second === undefined ? null : Number(digits(second));
        if (limit !== null && (!Number.isFinite(limit) || limit < 0 || limit > 100)) {
          await sendText(chat, 'The daily limit must be a number from 0 to 100.');
          return true;
        }
        const person = state.updatePerson(number, {
          status: 'approved',
          ...(limit === null ? {} : { dailyLimit: limit }),
        });
        await state.flush();
        const effective = person.dailyLimit ?? config.dailyLimit;
        await sendText(chat, `Approved +${number}, daily limit ${effective}.`);
        return true;
      }

      case 'remove':
      case 'deny': {
        const number = digits(first);
        if (!number) {
          await sendText(chat, 'Usage: .remove <number>');
          return true;
        }
        state.updatePerson(number, { status: 'denied' });
        await state.flush();
        await sendText(chat, `Removed +${number} from the approved list. They get no replies now.`);
        return true;
      }

      case 'ban': {
        const number = digits(first);
        if (!number) {
          await sendText(chat, 'Usage: .ban <number>');
          return true;
        }
        state.updatePerson(number, { status: 'banned' });
        await state.flush();
        await sendText(chat, `Banned +${number}. The bot ignores them completely.`);
        return true;
      }

      case 'unban':
      case 'enable': {
        const number = digits(first);
        if (!number) {
          await sendText(chat, 'Usage: .unban <number>');
          return true;
        }
        state.updatePerson(number, { status: 'approved' });
        await state.flush();
        await sendText(chat, `+${number} is approved again.`);
        return true;
      }

      case 'limit': {
        const number = digits(first);
        const limit = Number(digits(second));
        if (!number || !Number.isFinite(limit) || limit < 0 || limit > 100) {
          await sendText(chat, 'Usage: .limit <number> <0-100>');
          return true;
        }
        state.updatePerson(number, { dailyLimit: limit });
        await state.flush();
        await sendText(chat, `Daily limit for +${number} is now ${limit}.`);
        return true;
      }

      case 'reset': {
        const number = digits(first);
        if (!number) {
          await sendText(chat, 'Usage: .reset <number>');
          return true;
        }
        const existed = state.person(number);
        state.resetUsage(number, today());
        await state.flush();
        await sendText(
          chat,
          existed ? `Today's counter for +${number} is back to 0.` : `+${number} is not in the state file yet.`,
        );
        return true;
      }

      case 'list': {
        await sendText(chat, formatPeople());
        return true;
      }

      case 'pending': {
        await sendText(chat, formatPending());
        return true;
      }

      case 'ok':
      case 'approve': {
        const id = String(first || '').trim();
        if (!id) {
          await sendText(chat, 'Usage: .ok <id>');
          return true;
        }
        await approve(id, chat);
        return true;
      }

      case 'no':
      case 'reject': {
        const id = String(first || '').trim();
        if (!id) {
          await sendText(chat, 'Usage: .no <id>');
          return true;
        }
        await reject(id, chat);
        return true;
      }

      default: {
        await sendText(chat, `Unknown command .${command}. Type .menu for the list.`);
        return true;
      }
    }
  }

  return { ownerJid, sendText, notifyNewContact, queueForApproval, approve, reject, handleText, formatPeople, formatPending };
}
