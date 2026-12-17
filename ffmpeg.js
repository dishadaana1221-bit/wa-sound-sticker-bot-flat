// Thin wrapper around the ffmpeg/ffprobe binaries.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export class MediaError extends Error {
  /**
   * @param {string} message human readable, safe to show to the user
   * @param {string} code short machine code, e.g. 'unsupported' | 'no_audio'
   */
  constructor(message, code = 'media_error', options = {}) {
    super(message, options);
    this.name = 'MediaError';
    this.code = code;
  }
}

export async function runBinary(bin, args, { timeoutMs = 120_000 } = {}) {
  try {
    const { stdout } = await execFileAsync(bin, args, {
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    });
    return stdout;
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new MediaError(
        `${bin} was not found. Install ffmpeg (it ships ffprobe too) or set FFMPEG_PATH/FFPROBE_PATH.`,
        'ffmpeg_missing',
        { cause: error },
      );
    }
    const stderr = String(error.stderr || '').trim();
    const tail = stderr.split('\n').filter(Boolean).slice(-3).join(' | ');
    throw new MediaError(
      `${bin} failed: ${tail || error.message}`,
      error.killed ? 'ffmpeg_timeout' : 'ffmpeg_failed',
      { cause: error },
    );
  }
}

/**
 * Startup check: ffmpeg and ffprobe must exist, and ffmpeg must be able to
 * encode WebP animation and Opus. Returns a list of problems, empty when all
 * good. Called once at boot so a broken host fails loudly instead of on the
 * first sticker.
 */
export async function verifyBinaries({ ffmpegPath = 'ffmpeg', ffprobePath = 'ffprobe' } = {}) {
  const problems = [];
  for (const [label, bin] of [['ffmpeg', ffmpegPath], ['ffprobe', ffprobePath]]) {
    try {
      await runBinary(bin, ['-version'], { timeoutMs: 15_000 });
    } catch (error) {
      problems.push(
        error.code === 'ffmpeg_missing'
          ? `${label} was not found at "${bin}"`
          : `${label} at "${bin}" did not run: ${error.message}`,
      );
    }
  }
  if (problems.length) return problems;

  try {
    const encoders = await runBinary(ffmpegPath, ['-hide_banner', '-encoders'], { timeoutMs: 15_000 });
    for (const encoder of ['libwebp_anim', 'libopus']) {
      if (!encoders.includes(encoder)) {
        problems.push(`ffmpeg has no ${encoder} encoder (rebuild it with --enable-libwebp --enable-libopus)`);
      }
    }
  } catch (error) {
    problems.push(`could not list the ffmpeg encoders: ${error.message}`);
  }
  return problems;
}

/**
 * Inspect a media file.
 * @returns {Promise<{duration:number, hasVideo:boolean, hasAudio:boolean,
 *   format:string, video:null|{width:number,height:number,fps:number},
 *   audio:null|{channels:number,sampleRate:number,codec:string}}>}
 */
export async function probeMedia(file, { ffprobePath = 'ffprobe' } = {}) {
  let raw;
  try {
    raw = await runBinary(
      ffprobePath,
      ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file],
      { timeoutMs: 30_000 },
    );
  } catch (error) {
    if (error.code === 'ffmpeg_missing') throw error;
    throw new MediaError('This file is not audio or video, or it is damaged.', 'unsupported', {
      cause: error,
    });
  }

  let data;
  try {
    data = JSON.parse(raw);
  } catch (error) {
    throw new MediaError('Could not read the media metadata.', 'unsupported', { cause: error });
  }

  const streams = Array.isArray(data.streams) ? data.streams : [];
  const videoStream = streams.find(
    (stream) => stream.codec_type === 'video' && stream.disposition?.attached_pic !== 1,
  );
  const audioStream = streams.find((stream) => stream.codec_type === 'audio');
  const duration = Number(data.format?.duration ?? videoStream?.duration ?? audioStream?.duration ?? 0);

  const [num, den] = String(videoStream?.avg_frame_rate || '0/1').split('/').map(Number);
  const fps = num && den ? num / den : 0;

  return {
    duration: Number.isFinite(duration) ? duration : 0,
    hasVideo: Boolean(videoStream),
    hasAudio: Boolean(audioStream),
    format: String(data.format?.format_name || ''),
    video: videoStream
      ? { width: Number(videoStream.width) || 0, height: Number(videoStream.height) || 0, fps }
      : null,
    audio: audioStream
      ? {
          channels: Number(audioStream.channels) || 0,
          sampleRate: Number(audioStream.sample_rate) || 0,
          codec: String(audioStream.codec_name || ''),
        }
      : null,
  };
}
