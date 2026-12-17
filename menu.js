// The owner menu: an image with the name rendered in a cut, segmented display
// style, and the command list as the caption.
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runBinary } from './ffmpeg.js';

export const TITLE = 'Saber DeviL';

const FONT_CANDIDATES = [
  '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
  '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf',
  '/usr/share/fonts/truetype/freefont/FreeSansBold.ttf',
  '/usr/share/fonts/TTF/DejaVuSans-Bold.ttf',
];

export function resolveFont(fontPath) {
  if (fontPath && existsSync(fontPath)) return fontPath;
  return FONT_CANDIDATES.find((candidate) => existsSync(candidate)) || null;
}

export const MENU_COMMANDS = [
  ['.menu', 'this list'],
  ['.add <number> [limit]', 'approve a person, optional daily limit'],
  ['.remove <number>', 'take a person off the approved list'],
  ['.ban <number>', 'ban a person, no replies at all'],
  ['.unban <number>', 're-enable a banned person'],
  ['.limit <number> <n>', 'set a person\'s daily limit'],
  ['.reset <number>', 'reset today\'s counter for a person'],
  ['.list', 'approved people with today\'s usage'],
  ['.pending', 'stickers waiting for your ok'],
  ['.ok <id> / .no <id>', 'approve or reject a pending sticker'],
];

export function menuCaption({ dailyLimit = 5, signature = TITLE } = {}) {
  const lines = ['Sound sticker bot - owner menu', ''];
  const width = Math.max(...MENU_COMMANDS.map(([usage]) => usage.length));
  for (const [usage, description] of MENU_COMMANDS) {
    lines.push(`${usage.padEnd(width)}  ${description}`);
  }
  lines.push('');
  lines.push('Or reply to a request message with: ok / no');
  lines.push(`Default daily limit: ${dailyLimit} stickers per person. Groups are off.`);
  lines.push('');
  lines.push(signature);
  return lines.join('\n');
}

/**
 * Render the menu image with ffmpeg: the name drawn three times (cyan and red
 * offset copies behind a white one), sliced by black bands for the cut look,
 * then the subtitle drawn on top of the slices.
 * @returns {Promise<Buffer|null>} PNG bytes, or null when it cannot be rendered
 */
export async function renderMenuImage({ ffmpegPath = 'ffmpeg', fontPath, title = TITLE, subtitle = 'sound sticker bot', logger } = {}) {
  const font = resolveFont(fontPath);
  if (!font) {
    logger?.warn('no usable TTF font found, the menu will be sent as text only');
    return null;
  }

  const size = '1000x560';
  const filters = [
    `drawtext=fontfile=${font}:text='${title}':fontcolor=0x00E5FF@0.85:fontsize=124:x=(w-text_w)/2-6:y=186`,
    `drawtext=fontfile=${font}:text='${title}':fontcolor=0xFF1E56@0.85:fontsize=124:x=(w-text_w)/2+6:y=186`,
    `drawtext=fontfile=${font}:text='${title}':fontcolor=white:fontsize=124:x=(w-text_w)/2:y=186`,
    // Horizontal bands cut the letters into segments.
    `drawgrid=x=0:y=0:w=1000:h=14:t=5:color=black@1`,
    // Subtitle sits below the sliced area, so it stays readable.
    `drawtext=fontfile=${font}:text='${subtitle}':fontcolor=0x8FA6BF:fontsize=30:x=(w-text_w)/2:y=396`,
    `drawbox=x=0:y=470:w=1000:h=2:color=0x00E5FF@0.35:t=fill`,
  ].join(',');

  const dir = await mkdtemp(path.join(tmpdir(), 'wa-menu-'));
  const out = path.join(dir, 'menu.png');
  try {
    await runBinary(
      ffmpegPath,
      ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', `color=c=0x06080C:s=${size}:d=1`, '-vf', filters, '-frames:v', '1', out],
      { timeoutMs: 30_000 },
    );
    return await readFile(out);
  } catch (error) {
    logger?.warn({ err: error }, 'could not render the menu image, falling back to text');
    return null;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
