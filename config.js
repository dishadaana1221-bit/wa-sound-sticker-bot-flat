// Configuration: everything comes from the environment, with a tiny .env
// loader so the bot can be started with plain `node src/index.js`.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

/** Parse KEY=VALUE lines. Supports comments, `export ` prefixes and quotes. */
export function parseDotEnv(text) {
  const out = {};
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const withoutExport = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eq = withoutExport.indexOf('=');
    if (eq < 1) continue;
    const key = withoutExport.slice(0, eq).trim();
    let value = withoutExport.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length > 1) ||
      (value.startsWith("'") && value.endsWith("'") && value.length > 1)
    ) {
      const quote = value[0];
      value = value.slice(1, -1);
      if (quote === '"') value = value.replace(/\\n/g, '\n').replace(/\\"/g, '"');
    } else {
      const hash = value.indexOf(' #');
      if (hash >= 0) value = value.slice(0, hash).trim();
    }
    out[key] = value;
  }
  return out;
}

/** Load .env into process.env without overwriting variables already set. */
export function loadDotEnv(file = path.resolve(process.cwd(), '.env')) {
  if (!existsSync(file)) return {};
  const parsed = parseDotEnv(readFileSync(file, 'utf8'));
  for (const [key, value] of Object.entries(parsed)) {
    if (process.env[key] === undefined) process.env[key] = value;
  }
  return parsed;
}

function pick(env, name, fallback = '') {
  const value = env[name];
  return value === undefined || value === null || value === '' ? fallback : String(value).trim();
}

function int(env, name, fallback, { min, max }) {
  const raw = pick(env, name);
  if (raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || !Number.isInteger(value)) {
    throw new ConfigError(`${name} must be a whole number (got "${raw}")`);
  }
  if (value < min || value > max) {
    throw new ConfigError(`${name} must be between ${min} and ${max} (got ${value})`);
  }
  return value;
}

function oneOf(env, name, allowed, fallback) {
  const raw = pick(env, name, fallback).toLowerCase();
  if (!allowed.includes(raw)) {
    throw new ConfigError(`${name} must be one of: ${allowed.join(', ')} (got "${raw}")`);
  }
  return raw;
}

/** Build the runtime config. Throws ConfigError with a readable message. */
export function loadConfig(env = process.env) {
  const loginMode = oneOf(env, 'LOGIN_MODE', ['qr', 'pair'], 'qr');
  const waNumber = pick(env, 'WA_NUMBER').replace(/[^0-9]/g, '');

  if (loginMode === 'pair' && !waNumber) {
    throw new ConfigError(
      'LOGIN_MODE=pair needs WA_NUMBER (digits only, with country code, e.g. 201234567890).',
    );
  }
  if (waNumber && (waNumber.length < 8 || waNumber.length > 15)) {
    throw new ConfigError(`WA_NUMBER looks wrong: expected 8-15 digits, got ${waNumber.length}.`);
  }

  const ownerNumber = pick(env, 'OWNER_NUMBER').replace(/[^0-9]/g, '');
  if (ownerNumber && (ownerNumber.length < 8 || ownerNumber.length > 15)) {
    throw new ConfigError(`OWNER_NUMBER looks wrong: expected 8-15 digits, got ${ownerNumber.length}.`);
  }

  const allowedSenders = pick(env, 'ALLOWED_SENDERS')
    .split(/[,\s]+/)
    .map((value) => value.replace(/[^0-9]/g, ''))
    .filter(Boolean);

  return Object.freeze({
    waNumber,
    loginMode,
    authDir: path.resolve(pick(env, 'WA_AUTH_DIR', './auth')),
    maxSeconds: int(env, 'MAX_SECONDS', 7, { min: 1, max: 30 }),
    maxInputSeconds: int(env, 'MAX_INPUT_SECONDS', 600, { min: 0, max: 7200 }),
    maxInputMB: int(env, 'MAX_INPUT_MB', 64, { min: 1, max: 200 }),
    packName: pick(env, 'STICKER_PACK', 'Sound Stickers').slice(0, 128),
    packAuthor: pick(env, 'STICKER_AUTHOR', 'wa-sound-sticker-bot').slice(0, 128),
    emojis: pick(env, 'STICKER_EMOJIS', '\u{1F50A}'),
    langMode: oneOf(env, 'LANG_MODE', ['ar', 'en', 'both'], 'both'),
    signature: pick(env, 'BOT_SIGNATURE', 'Saber DeviL').slice(0, 64),
    // Owner mode: when set, only this number can use commands and every sticker
    // waits for approval. Empty means the old open behaviour.
    ownerNumber,
    dailyLimit: int(env, 'DAILY_LIMIT', 5, { min: 0, max: 100 }),
    stateDir: path.resolve(pick(env, 'STATE_DIR', '/data/state')),
    fontPath: pick(env, 'FONT_PATH', ''),
    allowedSenders: Object.freeze(allowedSenders),
    // Groups are ignored entirely unless this is turned on.
    replyInGroups: oneOf(env, 'REPLY_IN_GROUPS', ['true', 'false'], 'false') === 'true',
    logLevel: pick(env, 'LOG_LEVEL', 'info'),
    // Optional HTTP health endpoint (needed by hosts such as Render).
    // 0 means "do not start a server".
    port: int(env, 'PORT', 0, { min: 0, max: 65535 }),
    ffmpegPath: pick(env, 'FFMPEG_PATH', 'ffmpeg'),
    ffprobePath: pick(env, 'FFPROBE_PATH', 'ffprobe'),
    tmpDir: pick(env, 'TMP_DIR') || null,
    sendMode: oneOf(env, 'SEND_MODE', ['auto', 'manual'], 'auto'),
    fit: oneOf(env, 'STICKER_FIT', ['cover', 'contain'], 'cover'),
  });
}
