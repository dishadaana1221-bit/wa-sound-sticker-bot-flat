// Persistent owner state: approved people, per-person daily counters, and the
// stickers waiting for the owner's approval.
//
// Everything lives in one JSON file plus one folder of pending media, written
// atomically (temp file + rename). If the directory is not writable the store
// logs once and keeps working in memory, so a bad mount never stops the bot.
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const MAX_PENDING = 50;
export const PENDING_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const USAGE_DAYS_KEPT = 7;

const emptyData = () => ({ version: 1, people: {}, pending: {} });

/** YYYY-MM-DD in the process timezone (set TZ to control when the day rolls). */
export function dayKey(date = new Date(), timeZone = process.env.TZ) {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: timeZone || 'UTC',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(date);
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

function normalize(raw) {
  const data = emptyData();
  if (raw && typeof raw === 'object') {
    if (raw.people && typeof raw.people === 'object') {
      for (const [number, person] of Object.entries(raw.people)) {
        if (!person || typeof person !== 'object') continue;
        data.people[number] = {
          number,
          status: ['new', 'approved', 'denied', 'banned'].includes(person.status) ? person.status : 'new',
          dailyLimit: Number.isFinite(person.dailyLimit) ? person.dailyLimit : null,
          usage: person.usage && typeof person.usage === 'object' ? { ...person.usage } : {},
          delivered: Number(person.delivered) || 0,
          createdAt: person.createdAt || null,
          lastSeenAt: person.lastSeenAt || null,
          notifiedAt: person.notifiedAt || null,
        };
      }
    }
    if (raw.pending && typeof raw.pending === 'object') {
      for (const [id, record] of Object.entries(raw.pending)) {
        if (!record || typeof record !== 'object' || !record.number) continue;
        data.pending[id] = { ...record, id };
      }
    }
  }
  return data;
}

export class StateStore {
  constructor({ dir, logger = console, now = () => new Date() }) {
    this.dir = dir;
    this.file = path.join(dir, 'state.json');
    this.pendingDir = path.join(dir, 'pending');
    this.logger = logger;
    this.now = now;
    this.data = emptyData();
    this.writable = true;
    this.warned = false;
    this.memoryMedia = new Map();
  }

  /** Create the directory, load the file, and prune old entries. */
  async init() {
    try {
      await mkdir(this.pendingDir, { recursive: true });
    } catch (error) {
      this.degrade('the state directory is not writable, keeping state in memory', error);
      return this;
    }
    try {
      const raw = await readFile(this.file, 'utf8');
      this.data = normalize(JSON.parse(raw));
    } catch (error) {
      if (error.code !== 'ENOENT') {
        this.logger.warn({ err: error }, 'could not read the state file, starting with an empty state');
      }
    }
    this.prune();
    return this;
  }

  degrade(message, error) {
    this.writable = false;
    if (this.warned) return;
    this.warned = true;
    this.logger.warn({ err: error }, message);
  }

  /** Drop expired pending requests, cap the queue and trim old counters. */
  prune() {
    const cutoff = this.now().getTime() - PENDING_TTL_MS;
    for (const [id, record] of Object.entries(this.data.pending)) {
      const created = Date.parse(record.createdAt || 0);
      if (!Number.isFinite(created) || created < cutoff) delete this.data.pending[id];
    }
    const ids = Object.keys(this.data.pending);
    if (ids.length > MAX_PENDING) {
      ids
        .sort((a, b) => String(this.data.pending[a].createdAt).localeCompare(String(this.data.pending[b].createdAt)))
        .slice(0, ids.length - MAX_PENDING)
        .forEach((id) => delete this.data.pending[id]);
    }
    const keep = new Set(this.recentDays(USAGE_DAYS_KEPT));
    for (const person of Object.values(this.data.people)) {
      for (const day of Object.keys(person.usage)) {
        if (!keep.has(day)) delete person.usage[day];
      }
    }
  }

  recentDays(count) {
    const days = [];
    for (let index = 0; index < count; index += 1) {
      days.push(dayKey(new Date(this.now().getTime() - index * 86400000)));
    }
    return days;
  }

  // ---------------------------------------------------------------- people

  person(number) {
    return this.data.people[number];
  }

  ensurePerson(number, patch = {}) {
    if (!this.data.people[number]) {
      const stamp = this.now().toISOString();
      this.data.people[number] = {
        number,
        status: 'new',
        dailyLimit: null,
        usage: {},
        delivered: 0,
        createdAt: stamp,
        lastSeenAt: stamp,
        notifiedAt: null,
        ...patch,
      };
    }
    return this.data.people[number];
  }

  updatePerson(number, patch) {
    const person = this.ensurePerson(number);
    Object.assign(person, patch);
    person.lastSeenAt = this.now().toISOString();
    return person;
  }

  listPeople(status) {
    return Object.values(this.data.people)
      .filter((person) => !status || person.status === status)
      .sort((a, b) => a.number.localeCompare(b.number));
  }

  usageToday(number, day) {
    return this.person(number)?.usage?.[day] || 0;
  }

  recordDelivery(number, day) {
    const person = this.ensurePerson(number);
    person.usage[day] = (person.usage[day] || 0) + 1;
    person.delivered = (person.delivered || 0) + 1;
    person.lastDeliveredAt = this.now().toISOString();
  }

  resetUsage(number, day) {
    const person = this.person(number);
    if (!person) return false;
    delete person.usage[day];
    return true;
  }

  // --------------------------------------------------------------- pending

  addPending(record) {
    this.data.pending[record.id] = record;
    this.prune();
    return record;
  }

  getPending(id) {
    return this.data.pending[id];
  }

  listPending() {
    return Object.values(this.data.pending).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  }

  findPendingByMessageId(messageId) {
    if (!messageId) return null;
    return (
      Object.values(this.data.pending).find(
        (record) => record.ownerInfoMessageId === messageId || record.ownerStickerMessageId === messageId,
      ) || null
    );
  }

  async removePending(id) {
    delete this.data.pending[id];
    this.memoryMedia.delete(id);
    await rm(this.mediaPath(id, 'webp'), { force: true }).catch(() => {});
    await rm(this.mediaPath(id, 'ogg'), { force: true }).catch(() => {});
  }

  mediaPath(id, extension) {
    return path.join(this.pendingDir, `${id}.${extension}`);
  }

  async saveMedia(id, { webp, ogg }) {
    this.memoryMedia.set(id, { webp, ogg });
    if (!this.writable) return false;
    try {
      await writeFile(this.mediaPath(id, 'webp'), webp);
      await writeFile(this.mediaPath(id, 'ogg'), ogg);
      return true;
    } catch (error) {
      this.degrade('could not save pending media, keeping it in memory only', error);
      return false;
    }
  }

  async readMedia(id) {
    if (this.memoryMedia.has(id)) return this.memoryMedia.get(id);
    try {
      const [webp, ogg] = await Promise.all([
        readFile(this.mediaPath(id, 'webp')),
        readFile(this.mediaPath(id, 'ogg')),
      ]);
      const media = { webp, ogg };
      this.memoryMedia.set(id, media);
      return media;
    } catch {
      return null;
    }
  }

  // ------------------------------------------------------------ persistence

  /** Atomic write: temp file in the same directory, then rename. */
  async flush() {
    if (!this.writable) return false;
    const temp = `${this.file}.${process.pid}.tmp`;
    try {
      await writeFile(temp, JSON.stringify(this.data, null, 2));
      await rename(temp, this.file);
      return true;
    } catch (error) {
      this.degrade('could not write the state file, keeping state in memory only', error);
      await rm(temp, { force: true }).catch(() => {});
      return false;
    }
  }
}
