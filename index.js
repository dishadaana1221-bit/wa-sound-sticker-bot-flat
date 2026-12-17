import { ConfigError, loadConfig, loadDotEnv } from './config.js';
import { verifyBinaries } from './ffmpeg.js';
import { startHealthServer } from './health.js';
import { createLogger } from './logger.js';
import { startBot } from './bot.js';

loadDotEnv();

let config;
try {
  config = loadConfig();
} catch (error) {
  if (error instanceof ConfigError) {
    console.error(`Configuration problem: ${error.message}`);
    console.error('Check .env.example for the available settings.');
    process.exit(1);
  }
  throw error;
}

const logger = createLogger(config.logLevel);
logger.info(
  {
    loginMode: config.loginMode,
    authDir: config.authDir,
    maxSeconds: config.maxSeconds,
    sendMode: config.sendMode,
    port: config.port || null,
    replyInGroups: config.replyInGroups,
    allowedSenders: config.allowedSenders.length,
    owner: config.ownerNumber || null,
    dailyLimit: config.dailyLimit,
    stateDir: config.stateDir,
  },
  'starting the WhatsApp sound sticker bot',
);

// Fail loudly and early when the host has no ffmpeg, instead of failing on the
// first sticker someone sends.
const problems = await verifyBinaries({
  ffmpegPath: config.ffmpegPath,
  ffprobePath: config.ffprobePath,
});
if (problems.length) {
  for (const problem of problems) console.error(`ffmpeg check failed: ${problem}`);
  console.error(
    'Install ffmpeg (it ships ffprobe too) and make sure both are on PATH, or set FFMPEG_PATH and FFPROBE_PATH.',
  );
  console.error('On Ubuntu/Debian: sudo apt install ffmpeg');
  logger.fatal({ problems }, 'ffmpeg or ffprobe is missing, the bot cannot convert media');
  process.exit(1);
}

if (config.port) {
  startHealthServer({ port: config.port, logger });
}

startBot(config, logger).catch((error) => {
  logger.fatal({ err: error }, 'the bot could not start');
  process.exit(1);
});
