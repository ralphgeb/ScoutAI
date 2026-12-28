// Spoken briefings: each morning, the four section briefings (Tech, Finance, World, Fashion) are
// read by Google Cloud Text-to-Speech in Google's Chirp 3: HD voice Aoede, a little faster than normal, so the app
// can play them. The MP3s go to the Scout service's KV store, with
// an index at /audio.json; everyone shares the same four recordings, so the cost doesn't grow
// with listeners (about 6,000 characters a day per voice, inside Google's free monthly allowance).
//
// Needs the GOOGLE_TTS_KEY secret (an API key restricted to the Text-to-Speech API).

import { spawn } from 'node:child_process';
import { publishFile, publishBinary, readFile, addStats } from './publish.mjs';

const API = 'https://texttospeech.googleapis.com/v1';
const LANG = 'en-GB';
export const VOICES = {
  chirp: { label: 'Chirp 3: HD', pattern: /^en-GB-Chirp3-HD-Iapetus$/, fallback: /^en-GB-Chirp3-HD-/ },   // the same voice as the Gemini briefings
};
/** A touch quicker than normal, so the briefing sounds more alive. */
const RATE = 1.05;

/** How each section is named when spoken. */
const SPOKEN = { Tech: 'tech', Finance: 'money and markets', World: 'world', Fashion: 'fashion' };

/** Friendly openings: a different one for each section, changing every day. {s} is the section. */
const OPENERS = {
  Morning: [
    'Good morning! Had your coffee yet? Let me catch you up on the {s} news you missed overnight.',
    'Morning! Grab a coffee and let\'s go through what happened in {s} news while you were asleep.',
    'Rise and shine. Here\'s your {s} catch-up before the day gets going.',
    'Good morning. Still waking up? No problem, I\'ve got the {s} headlines for you.',
    'Hello and good morning! Here\'s everything worth knowing in {s} news today, in a couple of minutes.',
    'Morning! Before your inbox takes over, here\'s what\'s happening in {s} news.',
    'Good morning. Kettle on? Let\'s run through the {s} stories you need today.',
    'Hey, good morning! Here\'s the {s} news you missed overnight, quick and easy.',
    'Morning! Let\'s start the day with a quick look at the {s} news.',
    'Good morning. On your way in? Here\'s your {s} briefing for the commute.',
    'Morning, early bird! Here\'s what\'s been going on in {s} news.',
    'Good morning! Coffee in one hand, {s} news in the other. Here we go.',
    'Hi, good morning. Here\'s a quick {s} roundup to set you up for the day.',
    'Morning! Lots going on in {s} news today. Let me walk you through it.',
  ],
  Evening: [
    'On your way home? Let me catch you up on today\'s {s} news.',
    'Good evening! Here\'s what happened in {s} news while you were busy today.',
    'Evening! Kick back for a couple of minutes, here\'s your {s} catch-up.',
    'Long day? Here\'s the {s} news you might have missed.',
    'Hello, good evening. Let\'s wrap up the day\'s {s} news.',
    'Evening! Before you switch off, here\'s the latest {s} news.',
    'Good evening. Dinner on the go? Here\'s your {s} roundup.',
    'Hey, welcome back. Here\'s how the day went in {s} news.',
    'Evening! Let me fill you in on the {s} stories from today.',
    'Heading home? Here\'s a quick {s} catch-up for the journey.',
    'Good evening! Here\'s everything that mattered in {s} news today.',
    'Evening. Put your feet up, here\'s your {s} wrap-up.',
  ],
};

/** Morning or Evening, from when the briefing was written (London time). */
export function edition(brief) {
  const d = brief.generated ? new Date(brief.generated) : new Date();
  const h = Number(new Intl.DateTimeFormat('en-GB', { hour: 'numeric', hour12: false, timeZone: 'Europe/London' }).format(d));
  return h < 15 ? 'Morning' : 'Evening';
}

/** Today's opening for a section: different for each section, and a new one each day. */
export function opener(sec, brief) {
  const list = OPENERS[edition(brief)];
  const day = Math.floor((brief.generated ? new Date(brief.generated) : new Date()).getTime() / 86400000);
  const n = ['Tech', 'Finance', 'World', 'Fashion'].indexOf(sec);
  return list[(day * 5 + Math.max(0, n) * 3) % list.length].replace('{s}', SPOKEN[sec] || sec.toLowerCase());
}

/** What's read: the headline, the lead paragraph and each highlight. The friendly opening is
 *  recorded on its own (a few seconds), so the app plays it only before the first briefing of
 *  each edition and the rest start straight with the news. */
export function script(sec, brief) {
  const lead = String(brief.summary || '').split(/\n\s*\n/)[0]?.trim() || '';
  const items = (brief.highlights?.length ? brief.highlights.map((h) => (h.label ? `${h.label}. ${h.text}` : h.text))
    : (brief.points || []).map((p) => p.text || p.line)).filter(Boolean);
  // a short pause after the main summary, then the highlights
  const turn = items.length ? ['[pause long] Other noteworthy highlights. [pause]'] : [];
  return [brief.title, lead, ...turn, ...items].filter(Boolean).join('\n\n').slice(0, 4500);
}

async function pickVoice(key, want, lang = LANG) {
  const r = await fetch(`${API}/voices?languageCode=${lang}&key=${key}`, { signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(`voices list answered ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const names = ((await r.json()).voices || []).map((v) => v.name);
  return names.find((n) => want.pattern.test(n)) || names.find((n) => want.fallback.test(n));
}

let spoken = 0;   // characters sent to Google this run, for the stats page
/** This run's characters by voice ("Gemini 3.8 Flash · Iapetus"…) and their rough cost, for the stats page. */
export const audioUsage = { byVoice: {}, costUSD: 0 };
const PER_MILLION_USD = { gemini: 15, chirp: 0, wavenet: 0, standard: 0, elevenlabs: 0 };   // Google's free millions cover Chirp/WaveNet/Standard here
function countVoice(label, kind, chars) {
  audioUsage.byVoice[label] = (audioUsage.byVoice[label] || 0) + chars;
  audioUsage.costUSD = +(audioUsage.costUSD + chars / 1e6 * (PER_MILLION_USD[kind] || 0)).toFixed(4);
}
const voiceLabel = (name) => name.replace(/^(en-GB|ar-XA)-/, '').replace(/^Chirp3-HD-/, 'Chirp 3: HD · ').replace(/^Wavenet-/, 'WaveNet · ').replace(/^Standard-/, 'Standard · ');
let elevenChars = 0;   // characters sent to ElevenLabs this run

// ElevenLabs reads the Tech and World briefings (and their openings) when its key is set; the
// other briefings, the top stories and the hold-on lines stay with Google. If ElevenLabs fails,
// that briefing is recorded with Google instead, so there's always a recording.
//   ELEVENLABS_API_KEY  (secret)  the key from elevenlabs.io › Developers › API keys
//   ELEVENLABS_VOICE_ID (optional) a voice from the Voice Library; default Alice (British, clear)
//   ELEVENLABS_MODEL    (optional) default eleven_multilingual_v2, the most natural
const ELEVEN_SECTIONS = [];   // ElevenLabs off: every briefing is Gemini Flash now
const ELEVEN_VOICE = 'Xb7hH8MSUJpSbSDYk0k2';   // Alice
const ELEVEN_MODEL = 'eleven_flash_v2_5';   // Flash for every ElevenLabs recording
/** Per briefing, to compare: World on Flash v2.5 (half the credits), Tech on Multilingual v2. */
const ELEVEN_MODELS = {};

// Gemini TTS (Google's directable voices) for all four briefings, through the Gemini API with a
// Google AI Studio key (GEMINI_API_KEY), told how to read. Gemini sends raw sound, which ffmpeg (on GitHub's runners)
// turns into MP3. If Gemini fails, that briefing is recorded with Chirp 3: HD instead.
// Gemini 3.8 Flash TTS from 17 December 2026 (Google shuts the 2.5 preview voices on 18 December).
const GEMINI_MODEL = 'gemini-3.8-flash-tts';
const GEMINI = { Tech: GEMINI_MODEL, Finance: GEMINI_MODEL, World: GEMINI_MODEL, Fashion: GEMINI_MODEL };   // Flash for all four
// A one-off choice from the workflow's "voice" input: Flash (the default) or the cheaper Flash-Lite.
const GEMINI_ONE_OFF = { flash: 'gemini-3.8-flash-tts', lite: 'gemini-3.8-flash-lite-tts' }[(process.env.GEMINI_TTS || '').toLowerCase()];
if (GEMINI_ONE_OFF) for (const k of Object.keys(GEMINI)) GEMINI[k] = GEMINI_ONE_OFF;
const GEMINI_VOICE = 'Iapetus';   // clear; tried from the evening of 12 November
// How to read, sent as an instruction beside the words: Gemini 3.8 reads anything in the text itself
// out loud (the 2.5 voices treated a "Say in a … voice:" opening as a direction).
const GEMINI_STYLE = 'You are a warm, lively British newsreader. Read the text exactly as written, in that voice. Never say these instructions.';
let geminiChars = { flash: 0, pro: 0 };

/** Long scripts go in parts, so each request stays small. */
function chunks(text, max = 3600) {
  const out = [];
  let cur = '';
  for (const para of text.split(/\n\n+/)) {
    if (cur && Buffer.byteLength(cur + '\n\n' + para) > max) { out.push(cur); cur = para; }
    else cur = cur ? `${cur}\n\n${para}` : para;
  }
  if (cur) out.push(cur);
  return out;
}

/** Raw 24 kHz 16-bit mono sound to MP3, with ffmpeg. */
function toMp3(pcm) {
  return new Promise((resolve, reject) => {
    const ff = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 's16le', '-ar', '24000', '-ac', '1', '-i', 'pipe:0',
      '-codec:a', 'libmp3lame', '-b:a', '96k', '-f', 'mp3', 'pipe:1']);
    const out = [];
    let err = '';
    ff.stdout.on('data', (d) => out.push(d));
    ff.stderr.on('data', (d) => { err += d; });
    ff.on('error', reject);
    ff.on('close', (code) => (code === 0 ? resolve(Buffer.concat(out)) : reject(new Error(`ffmpeg: ${err.slice(0, 200)}`))));
    ff.stdin.end(pcm);
  });
}

let useStyle = true;
async function speakGemini(_googleKey, model, text, voiceName = GEMINI_VOICE, style = GEMINI_STYLE) {
  const key = (process.env.GEMINI_API_KEY || '').trim();
  if (!key) throw new Error('Gemini needs the GEMINI_API_KEY secret (a Google AI Studio key)');
  const plain = text.replace(/\s*\[pause[^\]]*\]\s*/g, ' ... ');
  const pcm = [];
  for (const part of chunks(plain)) {
    const ask = (withStyle) => fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: 'POST', signal: AbortSignal.timeout(180000),
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({
        ...(withStyle ? { systemInstruction: { parts: [{ text: style }] } } : {}),
        contents: [{ parts: [{ text: part }] }],
        generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName } } } },
      }),
    });
    let r = await ask(useStyle);
    // a model that won't take an instruction: just the words, in the chosen voice, for the rest of the run
    if (r.status === 400 && useStyle) { useStyle = false; r = await ask(false); }
    if (!r.ok) {
      // the whole reason (which limit, which project) on one line, so the log says what to fix
      const body = await r.text();
      let why = body;
      try { const e = JSON.parse(body).error; why = [e.message, ...(e.details || []).map((d) => JSON.stringify(d.violations || d.links || d.reason || d))].join(' | '); } catch { /* as sent */ }
      throw new Error(`Gemini (${model}) answered ${r.status}: ${why.replace(/\s+/g, ' ').slice(0, 1200)}`);
    }
    const data = (await r.json()).candidates?.[0]?.content?.parts?.find((p) => p.inlineData)?.inlineData?.data;
    if (!data) throw new Error(`Gemini (${model}) sent no sound`);
    pcm.push(Buffer.from(data, 'base64'));
  }
  const mp3 = await toMp3(Buffer.concat(pcm));
  geminiChars[/pro/.test(model) ? 'pro' : 'flash'] += plain.length;
  countVoice(`${/lite/.test(model) ? 'Gemini 3.8 Flash-Lite' : 'Gemini 3.8 Flash'} · ${voiceName}`, 'gemini', plain.length);
  return mp3;
}

/** Links between briefings, by place in the list. */
const TRANSITIONS = {
  middle: ['Moving on to {s}.', 'Next up, {s}.', "Now, let's turn to {s}.", 'Over to {s}.', 'Right, {s} next.', 'Turning now to {s}.'],
  last: ['And finally, {s}.', 'Last one, I promise: {s}.', 'To round things off, {s}.', 'One more before you go: {s}.'],
};
const SPOKEN_LINK = { Tech: 'tech', Finance: 'the markets', World: 'world news', Fashion: 'fashion' };
const TRANS_PER_RUN = 3;   // new links recorded per section each run

/** Which voice a section's briefing uses, as a label. */
function engineFor(sec) {
  if (ELEVEN_SECTIONS.includes(sec) && (process.env.ELEVENLABS_API_KEY || '').trim()) return `elevenlabs:${ELEVEN_MODELS[sec] || (process.env.ELEVENLABS_MODEL || '').trim() || ELEVEN_MODEL}`;
  if (GEMINI[sec] && (process.env.GEMINI_API_KEY || '').trim()) return `gemini:${GEMINI[sec]}:${GEMINI_VOICE}`;
  return 'chirp';
}

/** Says a short line in a section's own voice (Google's Chirp if the others fail). */
async function speakFor(key, chirpName, sec, text) {
  const engine = engineFor(sec);
  try {
    if (engine.startsWith('elevenlabs')) return await speakEleven(text, sec);
    if (engine.startsWith('gemini')) return await speakGemini(key, GEMINI[sec], text);
  } catch { /* Chirp below */ }
  return speak(key, chirpName, text);
}

async function speakEleven(text, sec = '') {
  const key = (process.env.ELEVENLABS_API_KEY || '').trim();
  const voice = (process.env.ELEVENLABS_VOICE_ID || '').trim() || ELEVEN_VOICE;
  const model = ELEVEN_MODELS[sec] || (process.env.ELEVENLABS_MODEL || '').trim() || ELEVEN_MODEL;
  const plain = text.replace(/\s*\[pause[^\]]*\]\s*/g, ' ... ');
  const r = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${voice}?output_format=mp3_44100_128`, {
    method: 'POST', signal: AbortSignal.timeout(120000),
    headers: { 'xi-api-key': key, 'Content-Type': 'application/json', Accept: 'audio/mpeg' },
    body: JSON.stringify({ text: plain, model_id: model,
      voice_settings: { stability: 0.45, similarity_boost: 0.8, style: 0.25, use_speaker_boost: true, speed: 1.05 } }),
  });
  if (!r.ok) throw new Error(`ElevenLabs answered ${r.status}: ${(await r.text()).slice(0, 200)}`);
  elevenChars += plain.length;
  countVoice(`ElevenLabs ${/flash/.test(model) ? 'Flash' : 'Multilingual'} · ${voice === ELEVEN_VOICE ? 'Alice' : voice}`, 'elevenlabs', plain.length);
  return Buffer.from(await r.arrayBuffer());
}


/** How many stories are recorded ahead each run (in Chirp 3: HD), and how long a story's recording
 *  is kept. Any other story is recorded in WaveNet by the Scout service the first time it's played. */
const TOP_STORIES = 0;   // none recorded ahead: a story is recorded the first time someone plays it, then kept
const STORY_DAYS = 10;

/** What a story's recording reads: the headline, Scout's summary and its key points. */
export function storyScript(st) {
  const points = (st.key_points || []).map((k) => (typeof k === 'string' ? k : k?.text || k?.line || '')).filter(Boolean);
  return [st.headline, st.summary || st.claim || '', ...points].filter(Boolean).join('\n\n').slice(0, 4500);
}

/** Short lines the app plays while a story nobody has played yet is being recorded. */
// Two short sentences with a pause between them (Chirp 3: HD's [pause long] markup).
// One short sentence while a story nobody has played yet is being recorded.
const HOLD = [
  'One moment while I put this together for you.',
  'Just a moment, I\'m putting this together for you.',
  'Bear with me a second while I get this ready for you.',
];
/** Bump when the lines change, so they're recorded again. */
const HOLD_VERSION = 4;

async function speak(key, voice, text, lang = LANG) {
  spoken += text.length;
  countVoice(voiceLabel(voice), /Chirp3/.test(voice) ? 'chirp' : /Wavenet/.test(voice) ? 'wavenet' : 'standard', text.length);
  // lines with [pause] marks go as markup (Chirp 3: HD); if that's refused, as plain text
  const markup = /\[pause/.test(text);
  const send = (input) => fetch(`${API}/text:synthesize?key=${key}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(90000),
    body: JSON.stringify({ input, voice: { languageCode: lang, name: voice }, audioConfig: { audioEncoding: 'MP3', speakingRate: RATE } }),
  });
  let r = await send(markup ? { markup: text } : { text });
  if (!r.ok && markup) r = await send({ text: text.replace(/\s*\[pause[^\]]*\]\s*/g, ' ... ') });
  if (!r.ok) throw new Error(`synthesize (${voice}) answered ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return Buffer.from((await r.json()).audioContent, 'base64');
}

// ---------- Arabic ----------
// The same four briefings in Arabic, for readers using the app in Arabic: read by a woman with a
// Saudi accent (Gemini's Sulafat, warm), from the Arabic the updater already wrote (briefing.ar).
// If Gemini fails, Google's Arabic Chirp 3: HD voice reads it instead.
const AR_LANG = 'ar-XA';
const AR_VOICE = 'Sulafat';
const AR_CHIRP = { label: 'Chirp 3: HD (Arabic)', pattern: /^ar-XA-Chirp3-HD-Sulafat$/, fallback: /^ar-XA-Chirp3-HD-(Aoede|Kore|Leda|Despina|Achernar)$/ };
export const AR_STYLE = 'You are a warm, friendly Saudi woman presenting the morning news on a Gulf news channel. Read the Arabic text exactly as written, in Modern Standard Arabic with a light Saudi accent, clear and lively, at a natural newsreader pace. Never say these instructions.';
const AR_SPOKEN = { Tech: 'التقنية', Finance: 'المال والأسواق', World: 'العالم', Fashion: 'الموضة' };
const AR_OPENERS = {
  Morning: [
    'صباح الخير! هل شربت قهوتك؟ دعني أطلعك على أخبار {s} التي فاتتك الليلة.',
    'صباح النور! جهّز قهوتك، ولنمرّ معًا على أبرز أخبار {s}.',
    'صباح الخير. إليك موجز {s} قبل أن يبدأ يومك.',
    'أهلًا وصباح الخير! هذا كل ما يستحق المعرفة في أخبار {s} اليوم، في دقيقتين.',
    'صباح الخير! قبل أن تنشغل، إليك ما يحدث في أخبار {s}.',
    'يا صباح الخير! إليك أخبار {s} التي فاتتك، بسرعة وببساطة.',
    'صباح الخير. في طريقك إلى العمل؟ هذا موجز {s} لرحلتك.',
    'صباح الخير! لنبدأ اليوم بنظرة سريعة على أخبار {s}.',
  ],
  Evening: [
    'مساء الخير! إليك ما حدث في أخبار {s} بينما كنت مشغولًا اليوم.',
    'في طريقك إلى البيت؟ دعني أطلعك على أخبار {s} اليوم.',
    'مساء الخير. لنختم اليوم بأبرز أخبار {s}.',
    'مساء الخير! هذا كل ما يهم في أخبار {s} اليوم.',
  ],
};
const AR_TRANSITIONS = {
  middle: ['ننتقل الآن إلى {s}.', 'والآن، إلى {s}.', 'التالي: {s}.', 'ونتحوّل إلى {s}.'],
  last: ['وأخيرًا، {s}.', 'وفي الختام، {s}.', 'وقبل أن نودّعك: {s}.'],
};
const AR_LINK = { Tech: 'أخبار التقنية', Finance: 'الأسواق', World: 'أخبار العالم', Fashion: 'الموضة' };
const AR_HOLD = ['لحظة واحدة، أجهّز هذا لك.', 'لحظة من فضلك، أُعدّه لك الآن.', 'ثوانٍ قليلة ويكون جاهزًا.'];
const AR_HOLD_VERSION = 1;

/** Today's Arabic opening for a section (the same rotation as the English). */
export function arOpener(sec, brief) {
  const list = AR_OPENERS[edition(brief)];
  const day = Math.floor((brief.generated ? new Date(brief.generated) : new Date()).getTime() / 86400000);
  const n = ['Tech', 'Finance', 'World', 'Fashion'].indexOf(sec);
  return list[(day * 5 + Math.max(0, n) * 3) % list.length].replace('{s}', AR_SPOKEN[sec] || sec);
}

/** The Arabic script: the briefing's Arabic headline, lead and highlights (null until it's all translated). */
export function arScript(brief) {
  const ar = brief.ar || {};
  if (!ar.title || !ar.summary) return null;
  const lead = String(ar.summary).split(/\n\s*\n/)[0]?.trim() || '';
  const items = brief.highlights?.length
    ? brief.highlights.map((h, i) => [ar[`highlights.${i}.label`], ar[`highlights.${i}.text`]].filter(Boolean).join('. '))
    : (brief.points || []).map((_, i) => ar[`points.${i}.text`]);
  const said = items.filter(Boolean);
  const turn = said.length ? ['[pause long] ومن أبرز ما جاء أيضًا. [pause]'] : [];
  return [ar.title, lead, ...turn, ...said].filter(Boolean).join('\n\n').slice(0, 4500);
}

/** Records the Arabic briefings, openings, links and hold-on lines into index.ar. */
async function makeArabicAudio(key, briefing, before, log) {
  const chirp = await pickVoice(key, AR_CHIRP, AR_LANG).catch(() => null);
  const say = async (text) => {
    if ((process.env.GEMINI_API_KEY || '').trim()) {
      // Gemini takes 10 recordings a minute: past that it answers 429, so wait a minute and try again
      for (let tries = 0; tries < 4; tries++) {
        try { return { mp3: await speakGemini(key, GEMINI_MODEL, text, AR_VOICE, AR_STYLE), engine: `gemini:${GEMINI_MODEL}:${AR_VOICE}` }; }
        catch (e) {
          if (/ 429/.test(e.message) && tries < 3) { await new Promise((r) => setTimeout(r, 65000)); continue; }
          log(`Arabic voice: ${e.message.slice(0, 160)}; using Chirp 3: HD instead.`);
          break;
        }
      }
    }
    if (!chirp) throw new Error('no Arabic voice');
    return { mp3: await speak(key, chirp, text, AR_LANG), engine: 'chirp' };
  };
  const out = { voice: AR_VOICE, sections: {} };
  for (const sec of ['Tech', 'Finance', 'World', 'Fashion']) {
    const brief = briefing.sections?.[sec];
    const text = brief && arScript(brief);
    if (!text) { log(`Arabic ${sec} briefing not recorded: not translated yet.`); continue; }
    try {
      const main = await say(text);
      if (!(await publishBinary(`audio-ar-${sec}.mp3`, main.mp3, 'audio/mpeg'))) continue;
      const entry = (out.sections[sec] = { title: brief.ar.title, briefing: brief.generated || null, edition: edition(brief), files: {} });
      entry.files.chirp = { path: `/audio/ar-${sec}.mp3`, bytes: main.mp3.length, engine: main.engine };
      const line = arOpener(sec, brief);
      const intro = await say(line);
      if (await publishBinary(`audio-ar-${sec}-intro.mp3`, intro.mp3, 'audio/mpeg')) entry.files.intro = { path: `/audio/ar-${sec}-intro.mp3`, bytes: intro.mp3.length, text: line };
    } catch (e) { log(`Arabic ${sec} briefing skipped: ${e.message}`); }
  }
  // the links between briefings and the hold-on lines: recorded once, then kept
  out.transitions = before.ar?.transitionsVersion === AR_HOLD_VERSION ? before.ar.transitions || {} : {};
  out.transitionsVersion = AR_HOLD_VERSION;
  for (const sec of ['Tech', 'Finance', 'World', 'Fashion']) {
    const mine = (out.transitions[sec] ||= {});
    for (const kind of ['middle', 'last']) {
      mine[kind] = (mine[kind] || []).filter((t) => /gemini/.test(t.engine || ''));
      for (let i = 0; i < AR_TRANSITIONS[kind].length; i++) {
        if (mine[kind].some((t) => t.n === i)) continue;
        const text = AR_TRANSITIONS[kind][i].replace('{s}', AR_LINK[sec]);
        try {
          const r = await say(text);
          const file = `ar-trans-${sec}-${kind}-${i}`;
          if (await publishBinary(`audio-${file}.mp3`, r.mp3, 'audio/mpeg')) mine[kind].push({ n: i, text, engine: r.engine, path: `/audio/${file}.mp3` });
        } catch (e) { log(`Arabic link "${text}" skipped: ${e.message}`); }
      }
    }
  }
  out.hold = before.ar?.holdVersion === AR_HOLD_VERSION && before.ar?.holdGemini ? before.ar.hold || [] : [];
  out.holdVersion = AR_HOLD_VERSION;
  out.holdGemini = out.hold.length > 0;
  if (out.hold.length < AR_HOLD.length) {
    out.hold = [];
    out.holdGemini = true;
    for (let i = 0; i < AR_HOLD.length; i++) {
      try {
        const r = await say(AR_HOLD[i]);
        if (!/gemini/.test(r.engine)) out.holdGemini = false;
        if (await publishBinary(`audio-ar-hold-${i}.mp3`, r.mp3, 'audio/mpeg')) out.hold.push(`/audio/ar-hold-${i}.mp3`);
      } catch (e) { log(`Arabic hold-on line ${i} skipped: ${e.message}`); }
    }
  }
  log(`Arabic spoken briefings: ${Object.keys(out.sections).length} of 4 recorded (${AR_VOICE}).`);
  return out;
}

/** Records the four section briefings, the day's top stories and the hold-on lines, and publishes them. */
export async function makeAudio(briefing, log = console.log, news = null) {
  const key = (process.env.GOOGLE_TTS_KEY || '').trim();
  if (!key) { log('Spoken briefings skipped (no GOOGLE_TTS_KEY).'); return null; }
  const sections = briefing.sections || {};
  const index = { generated: new Date().toISOString(), voices: {}, sections: {} };
  for (const [id, want] of Object.entries(VOICES)) {
    const name = await pickVoice(key, want).catch((e) => { log(`Voice ${want.label}: ${e.message}`); return null; });
    if (!name) continue;
    index.voices[id] = { label: want.label, name };
    for (const sec of ['Tech', 'Finance', 'World', 'Fashion']) {
      const brief = sections[sec];
      if (!brief?.title) continue;
      try {
        // Tech and World with ElevenLabs when its key is set (Google if that fails)
        const eleven = id === 'chirp' && ELEVEN_SECTIONS.includes(sec) && (process.env.ELEVENLABS_API_KEY || '').trim();
        const gemini = id === 'chirp' ? GEMINI[sec] : null;
        let engine = 'google';
        const say = async (text) => {
          if (eleven) {
            try { const b = await speakEleven(text, sec); engine = 'elevenlabs'; return b; }
            catch (e) { log(`ElevenLabs (${sec}): ${e.message}; using Google instead.`); }
          }
          if (gemini) {
            try { const b = await speakGemini(key, gemini, text); engine = gemini; return b; }
            catch (e) { log(`${e.message}; using Chirp 3: HD for ${sec} instead.`); }
          }
          return speak(key, name, text);
        };
        const mp3 = await say(script(sec, brief));
        const file = `audio-${sec}-${id}.mp3`;
        if (await publishBinary(file, mp3, 'audio/mpeg')) {
          const entry = (index.sections[sec] ||= { title: brief.title, briefing: brief.generated || null, edition: edition(brief), files: {} });
          entry.files[id] = { path: `/audio/${sec}-${id}.mp3`, bytes: mp3.length, engine };
          // the short friendly opening, in the same voice
          const intro = await say(opener(sec, brief));
          if (await publishBinary(`audio-${sec}-intro.mp3`, intro, 'audio/mpeg')) {
            entry.files.intro = { path: `/audio/${sec}-intro.mp3`, bytes: intro.length, text: opener(sec, brief) };
          }
        }
      } catch (e) { log(`Spoken ${sec} (${want.label}) skipped: ${e.message}`); }
    }
  }
  const made = Object.values(index.sections).reduce((n, s) => n + Object.keys(s.files).filter((f) => f !== 'intro').length, 0);
  const briefingChars = spoken;
  const name = index.voices.chirp?.name;
  const before = (await readFile('audio.json')) || {};

  // the "hold on" lines, recorded once
  index.hold = before.holdVersion === HOLD_VERSION ? before.hold || [] : [];
  index.holdVersion = HOLD_VERSION;
  if (name && index.hold.length < HOLD.length) {
    index.hold = [];
    for (let i = 0; i < HOLD.length; i++) {
      try {
        const mp3 = await speak(key, name, HOLD[i]);
        if (await publishBinary(`audio-hold-${i}.mp3`, mp3, 'audio/mpeg')) index.hold.push(`/audio/hold-${i}.mp3`);
      } catch (e) { log(`Hold-on line ${i} skipped: ${e.message}`); }
    }
  }

  // short links between briefings for "Play my briefings" ("Moving on to the markets.", "Last one,
  // I promise: fashion."), in each section's own voice; a couple of new ones each run, so the set
  // grows over the week and the app can vary them
  index.transitions = {};
  for (const sec of ['Tech', 'Finance', 'World', 'Fashion']) {
    const engine = engineFor(sec);
    const old = before.transitions?.[sec] || {};
    const mine = (index.transitions[sec] = {});
    let budget = TRANS_PER_RUN;
    for (const kind of ['middle', 'last']) {
      mine[kind] = (old[kind] || []).filter((t) => t.engine === engine);
      for (let i = 0; i < TRANSITIONS[kind].length && budget > 0; i++) {
        if (mine[kind].some((t) => t.n === i)) continue;
        const text = TRANSITIONS[kind][i].replace('{s}', SPOKEN_LINK[sec]);
        try {
          const mp3 = await speakFor(key, name, sec, text);
          const file = `trans-${sec}-${kind}-${i}`;
          if (await publishBinary(`audio-${file}.mp3`, mp3, 'audio/mpeg')) {
            mine[kind].push({ n: i, text, engine, path: `/audio/${file}.mp3` });
            budget--;
          }
        } catch (e) { log(`Link "${text}" (${sec}) skipped: ${e.message}`); }
      }
    }
  }

  // the day's top stories, recorded ahead so they play straight away (each one once)
  const keep = Date.now() - STORY_DAYS * 86400e3;
  index.stories = Object.fromEntries(Object.entries(before.stories || {}).filter(([, v]) => Date.parse(v.recorded) > keep));
  let storiesMade = 0;
  if (name && news?.stories?.length) {
    const day = Date.now() - 36 * 3600e3;
    const top = news.stories
      .filter((st) => Date.parse(st.first_seen || st.last_updated || 0) > day && st.headline)
      .sort((a, b) => (b.importance || 0) - (a.importance || 0) || (b.sources?.length || 0) - (a.sources?.length || 0))
      .slice(0, TOP_STORIES);
    for (const st of top) {
      if (index.stories[st.id]) continue;
      try {
        const mp3 = await speak(key, name, storyScript(st));
        if (await publishBinary(`audio-story-${st.id}.mp3`, mp3, 'audio/mpeg', STORY_DAYS)) {
          index.stories[st.id] = { path: `/audio/story/${st.id}.mp3`, recorded: new Date().toISOString(), bytes: mp3.length };
          storiesMade++;
        }
      } catch (e) { log(`Story ${st.id} not recorded: ${e.message}`); }
    }
  }
  // the same briefings in Arabic
  try { index.ar = await makeArabicAudio(key, briefing, before, log); } catch (e) { log(`Arabic spoken briefings failed: ${e.message}`); index.ar = before.ar; }
  if (made || storiesMade || Object.keys(index.ar?.sections || {}).length) await publishFile('audio.json', index);
  await addStats({ ...Object.fromEntries(Object.entries(audioUsage.byVoice).map(([k, v]) => [`voice:${k}`, v])), voice_cost_usd: audioUsage.costUSD,
    chars_briefings: briefingChars, chars_stories_ahead: spoken - briefingChars, stories_recorded_ahead: storiesMade, briefings_recorded: made, chars_elevenlabs: elevenChars,
    chars_gemini_flash: geminiChars.flash, chars_gemini_pro: geminiChars.pro });
  const byEleven = Object.entries(index.sections).filter(([, v]) => v.files?.chirp?.engine === 'elevenlabs').map(([k]) => k);
  const byGemini = Object.entries(index.sections).filter(([, v]) => /gemini/.test(v.files?.chirp?.engine || '')).map(([k, v]) => `${k} (${v.files.chirp.engine})`);
  log(`Spoken briefings: ${made} recordings (${Object.values(index.voices).map((v) => v.name).join(', ') || 'no voices'}${byEleven.length ? `; ElevenLabs for ${byEleven.join(' and ')}, ${elevenChars} characters` : ''}${byGemini.length ? `; Gemini for ${byGemini.join(', ')}` : ''}); ${storiesMade} top stories recorded ahead; ${spoken} Google characters.`);
  spoken = 0;
  elevenChars = 0;
  geminiChars = { flash: 0, pro: 0 };
  return index;
}

/** Chirp 3: HD voices to compare, with Google's description of each (Charon is the current one). */
export const CHIRP_SAMPLES = {
  Charon: 'informative', Puck: 'upbeat', Fenrir: 'excitable', Sadachbia: 'lively', Achird: 'friendly',
  Zephyr: 'bright', Aoede: 'breezy (current)', Laomedeia: 'upbeat', Leda: 'youthful', Autonoe: 'bright',
};

/** Records the start of the Tech briefing in each sample voice (every British Standard and WaveNet
 *  voice, and the Chirp 3: HD voices above), for the /voices page. */
/** Gemini voices to compare, with Google's description of each (Aoede is the current one). */
export const GEMINI_SAMPLES = {
  Aoede: 'breezy', Sulafat: 'warm', Achernar: 'soft', Vindemiatrix: 'gentle', Despina: 'smooth',
  Callirrhoe: 'easy-going (current)', Laomedeia: 'upbeat', Zephyr: 'bright', Kore: 'firm', Erinome: 'clear',
  Sadaltager: 'knowledgeable', Iapetus: 'clear', Algieba: 'smooth', Achird: 'friendly', Gacrux: 'mature',
};

/** Records the start of the Tech briefing in each Gemini voice (Flash, with the newsreader
 *  direction) and adds them to the /voices page, keeping the other samples there. */
export async function makeGeminiSamples(briefing, log = console.log) {
  const brief = briefing.sections?.Tech;
  if (!brief?.title) { log('Gemini samples skipped (no Tech briefing).'); return; }
  const lead = String(brief.summary || '').split(/\n\s*\n/)[0]?.trim() || '';
  const text = [opener('Tech', brief), brief.title, lead].filter(Boolean).join('\n\n').slice(0, 900);
  const before = (await readFile('audio-samples.json')) || { samples: [] };
  const out = { generated: new Date().toISOString(), samples: (before.samples || []).filter((s) => !String(s.tier).startsWith('Gemini')) };
  let made = 0;
  for (const [voice, mood] of Object.entries(GEMINI_SAMPLES)) {
    try {
      const mp3 = await speakGemini(null, GEMINI.Finance, text, voice);
      const id = `Gem${voice}`;
      if (await publishBinary(`audio-sample-${id}.mp3`, mp3, 'audio/mpeg')) {
        out.samples.push({ tier: 'Gemini 3.8 Flash', voice: id, label: voice, name: voice, mood, path: `/audio/sample-${id}.mp3` });
        made++;
      }
    } catch (e) { log(`Gemini sample ${voice} skipped: ${e.message}`); }
  }
  await publishFile('audio-samples.json', out);
  await addStats({ chars_gemini_flash: geminiChars.flash });
  log(`Gemini samples: ${made} voices (${text.length} characters each, ${geminiChars.flash} in all).`);
  geminiChars = { flash: 0, pro: 0 };
}

export async function makeSamples(briefing, log = console.log) {
  const key = (process.env.GOOGLE_TTS_KEY || '').trim();
  if (!key) { log('Voice samples skipped (no GOOGLE_TTS_KEY).'); return; }
  const brief = briefing.sections?.Tech;
  if (!brief?.title) { log('Voice samples skipped (no Tech briefing).'); return; }
  const lead = String(brief.summary || '').split(/\n\s*\n/)[0]?.trim() || '';
  const text = [opener('Tech', brief), brief.title, lead].filter(Boolean).join('\n\n').slice(0, 900);
  const r = await fetch(`${API}/voices?languageCode=${LANG}&key=${key}`, { signal: AbortSignal.timeout(20000) });
  const all = r.ok ? ((await r.json()).voices || []) : [];
  const gender = (name) => ({ MALE: 'male', FEMALE: 'female' })[all.find((v) => v.name === name)?.ssmlGender] || '';
  const list = [];
  for (const tier of ['Standard', 'Wavenet']) {
    for (const v of all.filter((v) => new RegExp(`^en-GB-${tier}-[A-Z]$`).test(v.name)).sort((a, b) => a.name.localeCompare(b.name))) {
      const letter = v.name.slice(-1);
      const current = false;
      list.push({ tier: tier === 'Wavenet' ? 'WaveNet' : 'Standard', voice: `${tier}-${letter}`, name: v.name, mood: current ? 'current' : '' });
    }
  }
  for (const [voice, mood] of Object.entries(CHIRP_SAMPLES)) list.push({ tier: 'Chirp 3: HD', voice, name: `en-GB-Chirp3-HD-${voice}`, mood });
  const out = { generated: new Date().toISOString(), samples: [] };
  for (const s of list) {
    try {
      const mp3 = await speak(key, s.name, text);
      const g = gender(s.name);
      const mood = [g, s.mood].filter(Boolean).join(', ');
      if (await publishBinary(`audio-sample-${s.voice}.mp3`, mp3, 'audio/mpeg')) out.samples.push({ ...s, mood, path: `/audio/sample-${s.voice}.mp3` });
    } catch (e) { log(`Sample ${s.voice} skipped: ${e.message}`); }
  }
  await publishFile('audio-samples.json', out);
  log(`Voice samples: ${out.samples.length} (${text.length} characters each): ${out.samples.map((s) => s.voice).join(', ')}.`);
}
