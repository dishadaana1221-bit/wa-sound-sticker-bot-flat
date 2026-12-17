// The media pipeline: input video/audio -> (animated 512x512 WebP + Ogg/Opus).
//
// Both files are built to the WhatsApp sound-sticker rules:
//   * WebP: 512x512, animated, <= 950 KB, EXIF tag 0x5741 with "sound-sha256".
//   * Ogg:  Opus, mono, 48 kHz, <= 950 KB, mimetype "audio/ogg; codecs=opus".
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { MediaError, probeMedia, runBinary } from './ffmpeg.js';
import { buildStickerMeta, injectExif, parseSticker, wrapStillAsAnimated } from './webp.js';

export const LIMITS = Object.freeze({
  side: 512,
  maxWebpBytes: 950_000,
  maxOggBytes: 950_000,
  sampleRate: 48_000,
  channels: 1,
  audioMimetype: 'audio/ogg; codecs=opus',
});

// Quality ladder. Each step trades frame rate and quality for size.
const VIDEO_PRESETS = [
  { fps: 12, quality: 70 },
  { fps: 10, quality: 58 },
  { fps: 9, quality: 48 },
  { fps: 7, quality: 40 },
  { fps: 6, quality: 32 },
  { fps: 5, quality: 26 },
  { fps: 4, quality: 20 },
];

const WAVE_PRESETS = [
  { fps: 12, quality: 72 },
  { fps: 10, quality: 60 },
  { fps: 8, quality: 48 },
  { fps: 6, quality: 36 },
  { fps: 5, quality: 28 },
];

const AUDIO_BITRATES = ['40k', '32k', '24k', '16k', '12k'];

const sha256Base64 = (buffer) => createHash('sha256').update(buffer).digest('base64');

/**
 * Read a start offset out of a caption.
 * Accepts "0:12", "1:02:03", "12s", "12 sec", "12 ثانية" or "من 0:12".
 * A bare number without a unit is ignored, so "3 فيديوهات" stays text.
 * @returns {{start:number, matched:boolean}}
 */
export function parseStartSeconds(caption) {
  const text = String(caption || '');
  const clock = text.match(/(?:^|[^\d])(\d{1,2}):([0-5]\d)(?::([0-5]\d))?(?:\.(\d{1,3}))?(?![\d:])/);
  if (clock) {
    const [, a, b, c, fraction] = clock;
    const start = c === undefined ? Number(a) * 60 + Number(b) : Number(a) * 3600 + Number(b) * 60 + Number(c);
    return { start: start + (fraction ? Number(`0.${fraction}`) : 0), matched: true };
  }
  const unit = text.match(/(?:^|[^\d])(\d{1,4}(?:\.\d{1,3})?)\s*(?:s|sec|secs|second|seconds|ث|ثانية|ثواني)(?![\w])/i);
  if (unit) return { start: Number(unit[1]), matched: true };
  return { start: 0, matched: false };
}

function isWebpEncoderMissing(error) {
  return /unknown encoder|encoder.*not found|libwebp/i.test(String(error?.message || ''));
}

async function encodeAudio({ input, start, seconds, workDir, ffmpegPath }) {
  let last = null;
  for (const bitrate of AUDIO_BITRATES) {
    const out = path.join(workDir, `sound-${bitrate}.ogg`);
    const args = ['-y', '-hide_banner', '-loglevel', 'error'];
    if (start > 0) args.push('-ss', start.toFixed(3));
    args.push(
      '-i', input,
      '-t', seconds.toFixed(3),
      // -vn + -map 0:a:0 keeps embedded cover art out of the .ogg; a video
      // stream inside the Ogg makes WhatsApp play the sticker silently.
      '-vn', '-map', '0:a:0',
      '-af', 'afade=t=in:st=0:d=0.01',
      '-ar', String(LIMITS.sampleRate), '-ac', String(LIMITS.channels),
      '-c:a', 'libopus', '-b:a', bitrate, '-vbr', 'on',
      '-f', 'ogg', out,
    );
    await runBinary(ffmpegPath, args, { timeoutMs: 60_000 });
    const buffer = await readFile(out);
    last = { buffer, bitrate };
    if (buffer.length <= LIMITS.maxOggBytes) {
      return { buffer, bitrate, sha256: sha256Base64(buffer) };
    }
  }
  throw new MediaError(
    `The sound came out at ${last.buffer.length} bytes, over the 950 KB WhatsApp limit.`,
    'encode_failed',
  );
}

async function encodeAnimatedWebp({ filter, presets, workDir, ffmpegPath, meta, input, start, seconds, label }) {
  let lastBytes = 0;
  for (const { fps, quality } of presets) {
    const out = path.join(workDir, `${label}-${fps}fps-q${quality}.webp`);
    const args = ['-y', '-hide_banner', '-loglevel', 'error'];
    if (start > 0) args.push('-ss', start.toFixed(3));
    args.push(
      '-t', seconds.toFixed(3),
      '-i', input,
      '-filter_complex', filter(fps),
      '-map', '[v]',
      '-an',
      '-c:v', 'libwebp_anim', '-loop', '0',
      '-q:v', String(quality), '-compression_level', '4',
      out,
    );
    try {
      await runBinary(ffmpegPath, args, { timeoutMs: 120_000 });
    } catch (error) {
      if (isWebpEncoderMissing(error)) {
        throw new MediaError(
          'This ffmpeg build has no WebP encoder. Install the distro ffmpeg (it ships libwebp) or rebuild with --enable-libwebp.',
          'ffmpeg_no_webp',
          { cause: error },
        );
      }
      throw error;
    }
    const raw = await readFile(out);
    const withExif = injectExif(raw, meta);
    lastBytes = withExif.length;
    if (withExif.length <= LIMITS.maxWebpBytes) return withExif;
  }
  throw new MediaError(
    `The sticker came out at ${lastBytes} bytes, over the 950 KB WhatsApp limit. Try a shorter clip.`,
    'encode_failed',
  );
}

function videoFilter(fps, fit = 'cover') {
  const side = LIMITS.side;
  // cover: fill the square and crop the surplus (no transparent bars).
  // contain: keep the whole frame and pad with transparency.
  const geometry =
    fit === 'contain'
      ? `scale=${side}:${side}:force_original_aspect_ratio=decrease:flags=lanczos,` +
        `pad=${side}:${side}:(ow-iw)/2:(oh-ih)/2:color=0x00000000`
      : `scale=${side}:${side}:force_original_aspect_ratio=increase:flags=lanczos,crop=${side}:${side}`;
  return `fps=${fps},${geometry},format=rgba[v]`;
}

function waveFilter(fps) {
  const side = LIMITS.side;
  const barHeight = Math.round(side * 0.4);
  return `color=c=0x0B141A:s=${side}x${side}:r=${fps}:d=__DURATION__[bg];` +
    `[0:a]showwaves=s=${side}x${barHeight}:mode=cline:rate=${fps}:colors=0x25D366|0xFFFFFF,format=rgba[w];` +
    `[bg][w]overlay=0:(H-h)/2:format=auto,format=rgba[v]`;
}

/**
 * Turn one video or audio file into the sound-sticker media pair.
 * @param {{input:string, caption?:string, config:object}} params
 */
export async function buildSoundSticker({ input, caption = '', config }) {
  const info = await probeMedia(input, { ffprobePath: config.ffprobePath });
  if (!info.hasAudio) {
    throw new MediaError('This file has no audio track, so it cannot become a sound sticker.', 'no_audio');
  }
  if (!info.duration || info.duration <= 0) {
    throw new MediaError('Could not read the length of this file.', 'unsupported');
  }
  if (config.maxInputSeconds > 0 && info.duration > config.maxInputSeconds + 0.5) {
    throw new MediaError(
      `The file is ${Math.round(info.duration)}s long; the limit is ${config.maxInputSeconds}s.`,
      'too_long',
    );
  }

  const { start, matched } = parseStartSeconds(caption);
  if (start >= info.duration) {
    throw new MediaError(
      `The timestamp in the caption (${start}s) is past the end of the file (${info.duration.toFixed(1)}s).`,
      'bad_offset',
    );
  }

  const clipSeconds = Math.min(config.maxSeconds, info.duration - start);
  if (clipSeconds < 0.3) {
    throw new MediaError('That leaves less than half a second of audio.', 'too_short');
  }

  const baseDir = config.tmpDir || tmpdir();
  const workDir = await mkdtemp(path.join(baseDir, 'wa-sound-sticker-'));
  try {
    const audio = await encodeAudio({
      input,
      start,
      seconds: clipSeconds,
      workDir,
      ffmpegPath: config.ffmpegPath,
    });

    const meta = buildStickerMeta({
      packName: config.packName,
      author: config.packAuthor,
      emojis: [config.emojis],
      soundSha256: audio.sha256,
    });

    const visualSeconds = Math.min(clipSeconds, 15);
    let sticker;
    if (info.hasVideo) {
      sticker = await encodeAnimatedWebp({
        input,
        start,
        seconds: visualSeconds,
        workDir,
        ffmpegPath: config.ffmpegPath,
        meta,
        presets: VIDEO_PRESETS,
        filter: (fps) => videoFilter(fps, config.fit),
        label: 'video',
      });
    } else {
      sticker = await encodeAnimatedWebp({
        input,
        start,
        seconds: visualSeconds,
        workDir,
        ffmpegPath: config.ffmpegPath,
        meta,
        presets: WAVE_PRESETS,
        filter: (fps) => waveFilter(fps).replace('__DURATION__', visualSeconds.toFixed(3)),
        label: 'wave',
      });
    }

    let parsed = parseSticker(sticker);
    if (!parsed.animated) {
      sticker = wrapStillAsAnimated(sticker, Math.round(visualSeconds * 1000));
      parsed = parseSticker(sticker);
    }

    // Never hand a sticker to WhatsApp that does not meet the format.
    if (parsed.width !== LIMITS.side || parsed.height !== LIMITS.side) {
      throw new MediaError(`Sticker is ${parsed.width}x${parsed.height}, expected 512x512.`, 'verify_failed');
    }
    if (!parsed.animated) {
      throw new MediaError('Sticker is not animated.', 'verify_failed');
    }
    if (parsed.bytes > LIMITS.maxWebpBytes) {
      throw new MediaError(`Sticker is ${parsed.bytes} bytes, over 950 KB.`, 'verify_failed');
    }
    if (!parsed.exifMeta || parsed.exifMeta['sound-sha256'] !== audio.sha256) {
      throw new MediaError('Sticker EXIF is missing or does not match the audio.', 'verify_failed');
    }
    if (audio.buffer.length > LIMITS.maxOggBytes) {
      throw new MediaError(`Sound is ${audio.buffer.length} bytes, over 950 KB.`, 'verify_failed');
    }

    return {
      webp: sticker,
      ogg: audio.buffer,
      width: parsed.width,
      height: parsed.height,
      animated: parsed.animated,
      frames: parsed.frames,
      stickerBytes: parsed.bytes,
      audioBytes: audio.buffer.length,
      audioBitrate: audio.bitrate,
      seconds: Math.max(1, Math.round(visualSeconds)),
      clipSeconds: visualSeconds,
      soundSha256: audio.sha256,
      startSeconds: start,
      captionHadTimestamp: matched,
      exifMeta: parsed.exifMeta,
      source: info,
    };
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}
