# WhatsApp sound sticker bot - production image
FROM node:22-bookworm-slim

# ffmpeg, ffprobe and one font (for the .menu image) are the system dependencies.
# These checks fail the
# build with a clear message if the distro ffmpeg lacks the encoders the bot
# needs, instead of failing later on the first sticker.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg ca-certificates fonts-dejavu-core \
 && rm -rf /var/lib/apt/lists/* \
 && ffmpeg -version >/dev/null \
 && ffprobe -version >/dev/null \
 && ffmpeg -hide_banner -encoders > /tmp/encoders.txt \
 && { grep -q libwebp_anim /tmp/encoders.txt || { echo "ERROR: this ffmpeg has no libwebp_anim encoder (needed for animated stickers)"; exit 1; }; } \
 && { grep -q libopus /tmp/encoders.txt || { echo "ERROR: this ffmpeg has no libopus encoder (needed for the sticker sound)"; exit 1; }; } \
 && rm -f /tmp/encoders.txt

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY src ./src

ENV NODE_ENV=production \
    WA_AUTH_DIR=/data/auth \
    TMP_DIR=/data/tmp

# /data holds the session and ffmpeg scratch files. It stays an ordinary
# directory created here; persistence comes from a volume mounted at /data, so
# the VOLUME instruction is deliberately not used (some builders reject it).
# The container runs as root so a volume mounted at /data is writable, since
# platforms mount volumes as root.
RUN mkdir -p /data/auth /data/tmp

STOPSIGNAL SIGTERM

CMD ["node", "src/index.js"]
