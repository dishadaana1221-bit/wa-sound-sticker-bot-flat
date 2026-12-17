// Bot replies, in Egyptian Arabic and English.
const TEXTS = {
  ar: {
    usage:
      'ابعتلي فيديو أو مقطع صوتي وأنا أرد عليك ستيكر صوتي 🔊\n' +
      'باخد أول {seconds} ثواني. عايز أبدأ من مكان معين؟ اكتب الوقت في الكابشن، مثال: 0:12\n' +
      'اكتب help لو محتاج المساعدة.',
    help:
      'طريقة الاستخدام:\n' +
      '١) ابعت فيديو (mp4 / mov / webm) أو صوت (mp3 / ogg / m4a / wav) في الشات.\n' +
      '٢) لو الكابشن فيه وقت زي 0:12، الستيكر يبدأ من الثانية ١٢.\n' +
      '٣) بيطلع ستيكر ٥١٢×٥١٢ متحرك وفيه الصوت، ومدة الصوت لحد {seconds} ثواني.\n' +
      'الأوامر: help = الرسالة دي.',
    unsupported: 'الملف ده مش مدعوم. ابعت فيديو (mp4 / mov / webm) أو صوت (mp3 / ogg / m4a / wav).',
    no_audio: 'الفيديو ده مفيهوش صوت، فمش ممكن يبقى ستيكر صوتي.',
    too_long: 'الملف أطول من الحد ({limit} ثانية). ابعته أقصر، أو ابدأ من مكان متأخر بكابشن زي 0:12.',
    too_big: 'الملف كبير أوي. الحد الأقصى {limit} ميجا.',
    too_short: 'المقطع قصير أوي، محتاج نص ثانية صوت على الأقل.',
    bad_offset: 'الوقت اللي في الكابشن بعد نهاية الملف.',
    busy: 'لسه بجهّز الستيكر اللي قبله، استنى ثانية وجرّب تاني.',
    limit: 'وصلت للحد اليومي ({limit} ستيكرز). جرّب تاني بكرة.',
    rejected: 'معلش، الطلب ده مش مقبول. شكراً لتفهمك.',
    failed: 'حصلت مشكلة وأنا بجهّز الستيكر. جرّب تاني، ولو المشكلة كمّلت ابعت ملف أصغر.',
  },
  en: {
    usage:
      "Send me a video or an audio clip and I'll send back a sound sticker \u{1F50A}\n" +
      'I take the first {seconds} seconds. Want a later start? Put the time in the caption, e.g. 0:12\n' +
      'Type help for the commands.',
    help:
      'How to use:\n' +
      '1) Send a video (mp4 / mov / webm) or audio (mp3 / ogg / m4a / wav) file in the chat.\n' +
      '2) A timestamp in the caption such as 0:12 starts the clip there.\n' +
      '3) You get a 512x512 animated sticker with its sound, up to {seconds} seconds.\n' +
      'Commands: help = this message.',
    unsupported: 'That file type is not supported. Send a video (mp4 / mov / webm) or audio (mp3 / ogg / m4a / wav).',
    no_audio: 'That video has no audio track, so it cannot become a sound sticker.',
    too_long: 'The file is longer than the {limit}s limit. Send a shorter one, or start later with a caption like 0:12.',
    too_big: 'That file is too big. The limit is {limit} MB.',
    too_short: 'That clip is too short, I need at least half a second of sound.',
    bad_offset: 'The timestamp in the caption is past the end of the file.',
    busy: 'Still building the previous sticker, give me a second and try again.',
    limit: "You reached today's limit of {limit} stickers. Try again tomorrow.",
    rejected: 'That sticker request was not approved. Thanks for understanding.',
    failed: 'Something went wrong while building the sticker. Try again, or send a smaller file.',
  },
};

// Signed at the bottom of every bot reply. It never goes into the sticker.
export const DEFAULT_SIGNATURE = 'Saber DeviL';

export function languageList(langMode = 'both') {
  return langMode === 'both' ? ['ar', 'en'] : [langMode];
}

function fill(template, vars) {
  return String(template).replace(/\{(\w+)\}/g, (_, key) => String(vars[key] ?? ''));
}

export function replies(langMode = 'both', { maxSeconds = 7, maxInputMB = 64, signature = DEFAULT_SIGNATURE } = {}) {
  const langs = languageList(langMode);
  const sign = (text) => (signature ? `${text}\n\n${signature}` : text);
  const build = (key, vars = {}) =>
    sign(
      langs
        .map((lang) => fill(TEXTS[lang][key], { seconds: maxSeconds, limit: vars.limit ?? maxInputMB, ...vars }))
        .join('\n\n'),
    );

  return {
    usage: () => build('usage'),
    help: () => build('help'),
    limitReached: (limit) => build('limit', { limit }),
    rejected: () => build('rejected'),
    error: (code, vars = {}) => {
      const key = TEXTS.ar[code] ? code : 'failed';
      const limit = code === 'too_long' ? (vars.limit ?? 600) : maxInputMB;
      return build(key, { ...vars, limit });
    },
  };
}

export const HELP_TRIGGERS = /^(?:[!/.]|\s)*(help|aide|aiuto|مساعدة|مساعده|اوامر|أوامر|الاوامر|الأوامر)\s*$/i;
