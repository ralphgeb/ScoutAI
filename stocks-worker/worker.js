import { Buffer } from "node:buffer";
// Scout's shared list of followed stocks.
//
// When someone adds a stock in the Scout iPhone app, the app tells this service. The morning
// update (scripts/update-news.mjs) reads the list and writes an AI summary for each stock, so a
// stock anyone follows gets one. Each stock stays on the list for 45 days after anyone last
// asked for it (the app asks again once a day for the stocks you follow), then drops off by itself.
//
//   POST /add   {"symbols": ["AAPL", "BARC.L"]}  → adds or refreshes them
//   GET  /list                                  → {"symbols": [{"symbol": "AAPL", "requested": "…"}]}
//   GET  /stocks.json                           → the latest prices, AI summaries and headlines
//   GET  /prices.json                           → prices for ~3,500 stocks and yesterday's risers and fallers
//   GET  /audio.json, /audio/<Section>-<chirp|intro>.mp3 → the spoken briefings
//   GET  /audio/story/<id>.mp3                → a story read aloud (recorded the first time anyone plays it)
//   POST /stats/play {kind, id, title}          → counts a play;  GET /stats → the numbers page, /stats.json → the same as data
//   GET  /news.json, /briefing.json             → the latest news and briefing, fresh within a minute
//                                                 (GitHub's own file server can lag by five minutes)
//
// Prices: the ScoutAI updater writes stocks.json every 30 minutes on weekdays straight into this
// service's KV store (with the Cloudflare key it already has), instead of saving a new copy into the
// repository each time. Phones and the web app read it from here, cached at the edge for a minute.
//
// Free to run: Cloudflare's free Workers plan stops rather than bills, and the updater caps how
// many of these stocks get AI summaries, so the AI cost stays small however many people use it.
//
// Quick summaries: when a stock nobody had asked for before is added, this starts ScoutAI's quick
// "stocks" update (it summarises only stocks without a summary yet), so the summary arrives within
// minutes instead of the next morning. At most one run every 10 minutes; anything added in between
// waits for the next one, which a 10-minute timer starts. Needs the DISPATCH_TOKEN secret (a GitHub
// key that can start workflows in ScoutAI); without it, new stocks wait for the morning update.

const KEEP_DAYS = 45;
const PER_REQUEST = 40;            // symbols in one request
const PER_IP_PER_DAY = 60;         // symbols one address can add in a day
const VALID = /^[A-Z0-9^][A-Z0-9.\-=^]{0,14}$/;
const RUN_GAP_MS = 10 * 60e3;      // at most one quick update every 10 minutes
const WORKFLOW = "https://api.github.com/repos/ralphgeb/ScoutAI/actions/workflows/update-news.yml/dispatches";

// Shared weather: one Apple WeatherKit call per area (about 5 km) every 30 minutes, handed to
// everyone nearby from Cloudflare's cache, so WeatherKit's monthly allowance goes much further.
//   GET /weather?lat=51.51&lon=-0.13&tz=Europe/London
// Needs the WEATHERKIT_KEY_ID, WEATHERKIT_PRIVATE_KEY and APPLE_TEAM_ID secrets; without them it
// answers 503 and the app asks WeatherKit itself.
const WEATHER_GRID = 0.05;          // degrees: about 5.5 km north–south
const WEATHER_TTL = 30 * 60;        // seconds
const WEATHER_PER_IP_PER_DAY = 300;

// Metro status for New York (MTA, no key needed) and Paris (Île-de-France Mobilités' PRIM, needs the
// free PRIM_API_KEY secret), fetched once every two minutes for everyone and boiled down to a short
// list of lines, like TfL's for London (which phones read from TfL directly).
//   GET /transit/nyc, GET /transit/paris
//   → {"city": "nyc", "updated": "…", "source": "MTA", "lines": [{"id": "A", "name": "A train",
//      "short": "A", "colour": "#0039A6", "text": "#FFFFFF", "level": 1, "status": "Delays", "reason": "…"}]}
// level: 0 good service, 1 minor problems or planned works, 2 severe (suspended, part closed).
const TRANSIT_TTL = 120;            // seconds

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { headers: cors() });

    if (url.pathname === "/add" && request.method === "POST") {
      let body;
      try { body = await request.json(); } catch { return json({ error: "Expected JSON" }, 400); }
      const symbols = [...new Set((Array.isArray(body?.symbols) ? body.symbols : [])
        .map((s) => String(s).trim().toUpperCase()).filter((s) => VALID.test(s)))].slice(0, PER_REQUEST);
      if (!symbols.length) return json({ error: "No valid symbols" }, 400);

      // A light per-address limit, kept in Cloudflare's cache (free, no KV writes).
      const ip = request.headers.get("CF-Connecting-IP") || "unknown";
      const day = new Date().toISOString().slice(0, 10);
      const rateKey = new Request(`https://rate.scout/${encodeURIComponent(ip)}/${day}`);
      const cache = caches.default;
      const used = Number((await (await cache.match(rateKey))?.text()) || 0);
      if (used + symbols.length > PER_IP_PER_DAY) return json({ error: "Too many today" }, 429);
      await cache.put(rateKey, new Response(String(used + symbols.length), { headers: { "Cache-Control": "max-age=86400" } }));

      // Write only what's new or not refreshed for a day, to stay well inside the free KV limits.
      const now = new Date().toISOString();
      let added = 0, brandNew = 0;
      for (const s of symbols) {
        const last = await env.REQUESTS.get(`s:${s}`);
        if (last && Date.now() - Date.parse(last) < 20 * 3600e3) continue;
        await env.REQUESTS.put(`s:${s}`, now, { expirationTtl: KEEP_DAYS * 86400, metadata: { requested: now } });
        added++;
        if (!last) brandNew++;
      }
      let summarising = false;
      if (brandNew && env.DISPATCH_TOKEN) {
        await env.REQUESTS.put("run:pending", now, { expirationTtl: 86400 });
        summarising = await runIfDue(env);
      }
      return json({ ok: true, symbols, refreshed: added, summarising: summarising || (brandNew > 0 && !!env.DISPATCH_TOKEN) });
    }

    // spoken briefings: /audio/Tech-chirp.mp3 (the MP3s the updater records each morning)
    const story = url.pathname.match(/^\/audio\/story\/([A-Za-z0-9_-]{4,64})\.mp3$/);
    if (story && (request.method === "GET" || request.method === "HEAD")) {
      return storyAudio(story[1], env, request);
    }

    if (url.pathname === "/stats/play" && request.method === "POST") {
      let body = {};
      try { body = await request.json(); } catch { /* counted anyway */ }
      await countPlay(env, String(body.kind || "story").slice(0, 20), String(body.id || "").slice(0, 64), String(body.title || "").slice(0, 160));
      return json({ ok: true });
    }

    if (url.pathname === "/usage" && request.method === "POST") {
      return saveUsage(request, env);
    }

    // the owner's page: each phone (install number) and what it did, behind the ADMIN_KEY password
    if ((url.pathname === "/usage/phones" || url.pathname === "/usage/phone") && request.method === "GET") {
      const key = String(env.ADMIN_KEY || "");
      if (!key) return json({ error: "no password set up (add the SCOUT_ADMIN_KEY secret and deploy)" }, 503);
      if (request.headers.get("x-scout-admin") !== key) return json({ error: "wrong password" }, 401);
      const r = url.pathname === "/usage/phones" ? json(await usagePhones(env, new Date()))
        : json(await usagePhone(env, String(url.searchParams.get("id") || ""), new Date()));
      r.headers.set("Cache-Control", "no-store");
      return r;
    }

    if (url.pathname === "/stats" && request.method === "GET") {
      return statsPage(env);
    }

    if (url.pathname === "/stats.json" && request.method === "GET") {
      const r = json(await cachedStats(env));
      r.headers.set("Cache-Control", "no-store");
      return r;
    }

    const audio = url.pathname.match(/^\/audio\/(?:(Tech|Finance|World|Fashion)-(standard|wavenet|chirp|intro)|sample-([A-Za-z]+(?:-[A-Z])?)|hold-([0-9])|(trans-(?:Tech|Finance|World|Fashion)-(?:middle|last)-[0-9]{1,2})|(ar-(?:(?:Tech|Finance|World|Fashion)(?:-intro)?|hold-[0-9]|trans-(?:Tech|Finance|World|Fashion)-(?:middle|last)-[0-9]{1,2})))\.mp3$/);
    if (audio && (request.method === "GET" || request.method === "HEAD")) {
      // audio[6]: the Arabic recordings (ar-Tech, ar-Tech-intro, ar-hold-0, ar-trans-Tech-last-1)
      const name = audio[6] ? `audio-${audio[6]}.mp3` : audio[5] ? `audio-${audio[5]}.mp3` : audio[4] ? `audio-hold-${audio[4]}.mp3` : audio[3] ? `audio-sample-${audio[3]}.mp3` : `audio-${audio[1]}-${audio[2]}.mp3`;
      const cache = caches.default;
      const key = new Request(`https://files.scout/${name}`);
      const hit = await cache.match(key);
      if (hit) return audioResponse(await hit.arrayBuffer(), request, 300);
      const body = await env.REQUESTS.get(`file:${name}`, "arrayBuffer");
      if (!body) return json({ error: "Not recorded yet" }, 404);
      await cache.put(key, new Response(body, { headers: { "Content-Type": "audio/mpeg", "Cache-Control": "max-age=300" } }));
      return audioResponse(body, request, 300);
    }

    if (["/stocks.json", "/prices.json", "/news.json", "/briefing.json", "/audio.json"].includes(url.pathname) && request.method === "GET") {
      const name = url.pathname.slice(1);
      const cache = caches.default;
      const key = new Request(`https://files.scout/${name}`);
      const hit = await cache.match(key);
      if (hit) return new Response(hit.body, { headers: { "Content-Type": "application/json", "Cache-Control": "max-age=60", ...cors() } });
      const body = await env.REQUESTS.get(`file:${name}`);
      if (!body) return json({ error: "Not published yet" }, 404);
      await cache.put(key, new Response(body, { headers: { "Content-Type": "application/json", "Cache-Control": "max-age=60" } }));
      return new Response(body, { headers: { "Content-Type": "application/json", "Cache-Control": "max-age=60", ...cors() } });
    }

    if (url.pathname === "/weather" && request.method === "GET") {
      return weather(url, request, env);
    }

    // a page to hear the Chirp 3: HD voices side by side and pick one
    if (url.pathname === "/voices" && request.method === "GET") {
      const list = (await env.REQUESTS.get("file:audio-samples.json", "json"))?.samples || [];
      const tiers = [...new Set(list.map((s) => s.tier || "Chirp 3: HD"))];
      const rows = tiers.map((t) => `<h2>${t}</h2>` + list.filter((s) => (s.tier || "Chirp 3: HD") === t)
        .map((s) => `<div class="v"><b>${s.label || s.voice.replace(/^(Standard|Wavenet)-/, "")}</b> <span>${s.mood || ""}</span><audio controls preload="none" src="${s.path}"></audio></div>`).join("")).join("") || "<p>No samples recorded yet.</p>";
      return new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Scout voices</title>
<style>body{font:16px -apple-system,system-ui,sans-serif;margin:0 auto;max-width:560px;padding:20px 16px;background:#faf8f5;color:#1c1b19}h1{font-size:24px}h2{font-size:18px;margin-top:26px}.v{background:#fff;border-radius:14px;padding:14px;margin:10px 0}.v span{color:#888}audio{width:100%;margin-top:8px}@media(prefers-color-scheme:dark){body{background:#151413;color:#eee}.v{background:#242220}}</style>
<h1>Scout voices</h1><p>The start of today's Tech briefing in each voice. Gemini voices are read with a warm British newsreader direction.</p>${rows}`, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
    }

    if (["/privacy", "/terms", "/support"].includes(url.pathname) && request.method === "GET") {
      return page(url.pathname.slice(1));
    }

    const transitCity = url.pathname.match(/^\/transit\/(nyc|paris)$/)?.[1];
    if (transitCity && request.method === "GET") {
      return transit(transitCity, env);
    }

    if (url.pathname === "/list" && request.method === "GET") {
      const out = [];
      let cursor;
      do {
        const page = await env.REQUESTS.list({ prefix: "s:", cursor });
        for (const k of page.keys) out.push({ symbol: k.name.slice(2), requested: k.metadata?.requested || null });
        cursor = page.list_complete ? undefined : page.cursor;
      } while (cursor);
      out.sort((a, b) => String(b.requested).localeCompare(String(a.requested)));
      return json({ symbols: out });
    }

    return json({ service: "Scout", endpoints: ["POST /add", "GET /list", "GET /stocks.json", "GET /prices.json", "GET /weather?lat=&lon=&tz=", "GET /transit/nyc", "GET /transit/paris"] });
  },

  // Every 10 minutes: ask ScoutAI's workflow to do whatever is due (the 6:00 briefing, prices every
  // 30 minutes, the morning notification), because GitHub's own schedule often skips most of its
  // runs. And start the quick update if stocks were added while the last one was recent.
  async scheduled(event, env, ctx) {
    ctx.waitUntil(Promise.all([dispatch(env, { mode: "auto" }), runIfDue(env)]));
  },
};

/** Starts ScoutAI's update workflow with these inputs. */
async function dispatch(env, inputs) {
  if (!env.DISPATCH_TOKEN) return false;
  const r = await fetch(WORKFLOW, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.DISPATCH_TOKEN}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "scout-stocks",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ ref: "main", inputs }),
  });
  return r.ok;
}

/** Starts ScoutAI's quick stocks update when something is waiting and the last run was 10+ minutes ago. */
async function runIfDue(env) {
  if (!env.DISPATCH_TOKEN) return false;
  if (!(await env.REQUESTS.get("run:pending"))) return false;
  const last = await env.REQUESTS.get("run:last");
  if (last && Date.now() - Date.parse(last) < RUN_GAP_MS) return false;
  if (!(await dispatch(env, { mode: "stocks", briefing: "no" }))) return false;
  await env.REQUESTS.put("run:last", new Date().toISOString(), { expirationTtl: 86400 });
  await env.REQUESTS.delete("run:pending");
  return true;
}

// MARK: - Stories read aloud, on demand

// The updater records the day's top 10 stories ahead (Chirp 3: HD, Aoede). Any other story is
// recorded the first time someone presses play, in a WaveNet voice close to Aoede (WaveNet has its
// own free million characters a month), kept for 10 days, and played from the store to everyone
// after that. A daily cap keeps it inside the free allowance: past it, the phone reads the story.
const STORY_VOICES = ["en-GB-Chirp3-HD-Iapetus", "en-GB-Chirp3-HD-Aoede", "en-GB-Wavenet-F"];   // the briefings' voice first
// Arabic (?lang=ar): the story's Arabic, read by the same Saudi woman as the Arabic briefings
const AR_STORY_VOICES = ["ar-XA-Chirp3-HD-Sulafat", "ar-XA-Chirp3-HD-Aoede", "ar-XA-Wavenet-D"];
const STYLE_EN = "You are a warm, lively British newsreader. Read the text exactly as written, in that voice. Never say these instructions.";
const STYLE_AR = "You are a warm, friendly Saudi woman presenting the news on a Gulf news channel. Read the Arabic text exactly as written, in Modern Standard Arabic with a light Saudi accent, clear and lively. Never say these instructions.";
const GEMINI_STORIES_PER_DAY = 20;   // stories recorded with Gemini Flash each day; after that, Chirp 3: HD
const STORY_RATE = 1.05;
const STORY_DAYS = 10;
const DAILY_STORY_CHARS = 30000;   // about 30 stories a day; 900,000 a month at most, under WaveNet's free million

/** An MP3, whole or the part asked for (Range), with its length, so players show the time. */
function audioResponse(body, request, maxAge, ext = "mp3") {
  const total = body.byteLength;
  const headers = { "Content-Type": ext === "wav" ? "audio/wav" : "audio/mpeg", "Cache-Control": `max-age=${maxAge}`, "Accept-Ranges": "bytes", ...cors() };
  const m = (request.headers.get("Range") || "").match(/^bytes=(\d*)-(\d*)$/);
  if (m && (m[1] || m[2])) {
    let start = m[1] ? Number(m[1]) : Math.max(0, total - Number(m[2]));
    let end = m[1] && m[2] ? Math.min(Number(m[2]), total - 1) : total - 1;
    if (start >= total || start > end) return new Response(null, { status: 416, headers: { ...headers, "Content-Range": `bytes */${total}` } });
    const part = body.slice(start, end + 1);
    return new Response(request.method === "HEAD" ? null : part, { status: 206,
      headers: { ...headers, "Content-Range": `bytes ${start}-${end}/${total}`, "Content-Length": String(part.byteLength) } });
  }
  return new Response(request.method === "HEAD" ? null : body, { headers: { ...headers, "Content-Length": String(total) } });
}

async function storyAudio(id, env, request) {
  // newer app builds ask for ?wav=1: they can play the WAV recordings Gemini makes
  const wavOK = new URL(request.url).searchParams.get("wav") === "1";
  const arabic = new URL(request.url).searchParams.get("lang") === "ar";
  if (arabic) id = `${id}-ar`;
  const cache = caches.default;
  for (const ext of wavOK ? ["wav", "mp3"] : ["mp3"]) {
    // Gemini recordings are named afresh (v2): earlier ones began by reading the style note aloud
    const name = ext === "wav" ? `${id}-v2` : id;
    const key = new Request(`https://files.scout/story-${name}.${ext}`);
    const hit = await cache.match(key);
    if (hit) return audioResponse(await hit.arrayBuffer(), request, 86400, ext);
    const body = await env.REQUESTS.get(`file:audio-story-${name}.${ext}`, "arrayBuffer");
    if (body) {
      await cache.put(key, new Response(body, { headers: { "Cache-Control": "max-age=86400" } }));
      return audioResponse(body, request, 86400, ext);
    }
  }
  // not recorded yet: record it now, keep it, and everyone after gets the saved copy
  if (!env.GOOGLE_TTS_KEY) return json({ error: "Story audio is off" }, 503);
  const news = await env.REQUESTS.get("file:news.json", "json");
  const st = (news?.stories || []).find((x) => x.id === id.replace(/-ar$/, ""));
  if (!st) return json({ error: "No such story" }, 404);
  const points = (st.key_points || []).map((k) => (typeof k === "string" ? k : k?.text || k?.line || "")).filter(Boolean);
  const ar = st.ar || {};
  if (arabic && !(ar.headline && ar.summary)) return json({ error: "Not in Arabic yet" }, 404);
  const text = (arabic
    ? [ar.headline, ar.summary, ...points.map((p, i) => ar[`key_points.${i}`] || "")]
    : [st.headline, st.summary || st.claim || "", ...points]).filter(Boolean).join("\n\n").slice(0, 4500);
  const day = new Date().toISOString().slice(0, 10), month = day.slice(0, 7);

  // the first 20 stories a day with Gemini Flash (Iapetus), as WAV
  const geminiToday = Number(await env.REQUESTS.get(`stat:${day}:stories_gemini_on_demand`)) || 0;
  if (wavOK && env.GEMINI_API_KEY && geminiToday < GEMINI_STORIES_PER_DAY) {
    const wav = await geminiStory(text, env, arabic).catch(() => null);
    if (wav) {
      await env.REQUESTS.put(`file:audio-story-${id}-v2.wav`, wav, { expirationTtl: STORY_DAYS * 86400 });
      await bump(env, `stat:${day}:stories_gemini_on_demand`, 1, 70 * 86400);
      await bump(env, `stat:${day}:voice:Gemini 3.8 Flash · Iapetus`, text.length, 70 * 86400);
      await bump(env, `stat:${month}:voice:Gemini 3.8 Flash · Iapetus`, text.length, 400 * 86400);
      await bump(env, `stat:${day}:chars_gemini_on_demand`, text.length, 70 * 86400);
      await bump(env, `stat:${month}:chars_gemini_on_demand`, text.length, 400 * 86400);
      await bump(env, `stat:${month}:stories_recorded_on_demand`, 1, 400 * 86400);
      await bump(env, `stat:${day}:stories_recorded_on_demand`, 1, 70 * 86400);
      return audioResponse(wav, request, 86400, "wav");
    }
  }

  // then Chirp 3: HD in the same voice, as MP3 (inside its free million, with a daily cap)
  const used = Number(await env.REQUESTS.get(`stat:${day}:chars_on_demand`)) || 0;
  if (used + text.length > DAILY_STORY_CHARS) return json({ error: "Daily limit reached" }, 429);
  let r, usedVoice = STORY_VOICES[0];
  for (const name of arabic ? AR_STORY_VOICES : STORY_VOICES) {
    usedVoice = name;
    r = await fetch(`https://texttospeech.googleapis.com/v1/text:synthesize?key=${env.GOOGLE_TTS_KEY}`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ input: { text }, voice: { languageCode: arabic ? "ar-XA" : "en-GB", name }, audioConfig: { audioEncoding: "MP3", speakingRate: STORY_RATE } }),
    });
    if (r.ok || r.status !== 400) break;   // a voice Google doesn't know: try the next
  }
  if (!r.ok) return json({ error: `Google answered ${r.status}` }, 502);
  const raw = await r.text();
  const b64 = raw.slice(raw.indexOf('"audioContent"') + 14).match(/"([A-Za-z0-9+/=]+)"/)?.[1] || "";
  const mp3 = Buffer.from(b64, "base64");
  const body = mp3.buffer.slice(mp3.byteOffset, mp3.byteOffset + mp3.byteLength);
  await env.REQUESTS.put(`file:audio-story-${id}.mp3`, body, { expirationTtl: STORY_DAYS * 86400 });
  const said = usedVoice.replace(/^(en-GB|ar-XA)-/, "").replace(/^Chirp3-HD-/, "Chirp 3: HD · ").replace(/^Wavenet-/, "WaveNet · ").replace(/^Standard-/, "Standard · ");
  await bump(env, `stat:${day}:voice:${said}`, text.length, 70 * 86400);
  await bump(env, `stat:${month}:voice:${said}`, text.length, 400 * 86400);
  await bump(env, `stat:${day}:chars_on_demand`, text.length, 70 * 86400);
  await bump(env, `stat:${day}:stories_recorded_on_demand`, 1, 70 * 86400);
  await bump(env, `stat:${month}:chars_on_demand`, text.length, 400 * 86400);
  await bump(env, `stat:${month}:stories_recorded_on_demand`, 1, 400 * 86400);
  return audioResponse(body, request, 86400, "mp3");
}

/** A story read by Gemini Flash (Iapetus) as a WAV file: Gemini sends raw 24 kHz 16-bit sound,
 *  which only needs a 44-byte header (no converting, so it's quick for the service). */
async function geminiStory(text, env, arabic = false) {
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash-tts:generateContent`, {
    method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
    body: JSON.stringify({
      // the style as an instruction beside the words: Gemini 3.8 reads anything in the text aloud
      systemInstruction: { parts: [{ text: arabic ? STYLE_AR : STYLE_EN }] },
      contents: [{ parts: [{ text }] }],
      generationConfig: { responseModalities: ["AUDIO"], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: arabic ? "Sulafat" : "Iapetus" } } } },
    }),
  });
  if (!r.ok) return null;
  const raw = await r.text();
  const at = raw.indexOf('"data"');
  if (at < 0) return null;
  const b64 = raw.slice(at + 6).match(/"([A-Za-z0-9+/=]+)"/)?.[1];
  if (!b64) return null;
  const pcm = Buffer.from(b64, "base64");
  const head = Buffer.alloc(44);
  const rate = 24000, channels = 1, bits = 16;
  head.write("RIFF", 0); head.writeUInt32LE(36 + pcm.length, 4); head.write("WAVE", 8);
  head.write("fmt ", 12); head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(channels, 22);
  head.writeUInt32LE(rate, 24); head.writeUInt32LE(rate * channels * bits / 8, 28); head.writeUInt16LE(channels * bits / 8, 32);
  head.writeUInt16LE(bits, 34); head.write("data", 36); head.writeUInt32LE(pcm.length, 40);
  const wav = Buffer.concat([head, pcm]);
  return wav.buffer.slice(wav.byteOffset, wav.byteOffset + wav.byteLength);
}

async function bump(env, key, by, ttl) {
  const n = (Number(await env.REQUESTS.get(key)) || 0) + by;
  await env.REQUESTS.put(key, String(n), { expirationTtl: ttl });
  return n;
}

// MARK: - Numbers (/stats)

async function countPlay(env, kind, id, title) {
  const month = new Date().toISOString().slice(0, 7);
  await bump(env, `stat:${month}:plays_${kind}`, 1, 400 * 86400);
  await bump(env, `stat:${new Date().toISOString().slice(0, 10)}:plays_${kind}`, 1, 70 * 86400);
  if (!id) return;
  const key = `play:${month}:${kind}:${id}`;
  const n = (Number(await env.REQUESTS.get(key)) || 0) + 1;
  await env.REQUESTS.put(key, String(n), { expirationTtl: 400 * 86400, metadata: { n, title } });
}

/** The numbers, for /stats here and halopro.xyz/scout (which reads /stats.json). */
// Rough prices, for estimates on the stats pages (the bills are the real figures).
const PRICES = {
  chirpGBP: 22.55, wavenetGBP: 12.03,                   // per million characters past the free million
  geminiFlashUSD: 15, geminiProUSD: 30,                  // per million characters, about ($10 / $20 per million audio tokens)
  claudeInUSD: 0.10, claudeOutUSD: 0.50,                 // Claude Haiku 5.5 per million tokens; batch is half
  usdPerGBP: 1.27,
};

/** The numbers feed, worked out at most every 15 minutes: each working-out lists storage a few times,
 * and the free plan allows 1,000 lists a day. Kept in memory for a minute as well. */
let statsMemo = null;
async function cachedStats(env) {
  if (statsMemo && Date.now() - statsMemo.at < 60e3) return statsMemo.data;
  let data = await env.REQUESTS.get("cache:stats", "json");
  if (!data) {
    data = await gatherStats(env);
    await env.REQUESTS.put("cache:stats", JSON.stringify(data), { expirationTtl: 900 });
  }
  statsMemo = { at: Date.now(), data };
  return data;
}

/** The numbers, for /stats here and halopro.xyz/scout (which reads /stats.json). */
async function gatherStats(env) {
  const now = new Date();
  const month = now.toISOString().slice(0, 7);
  const updater = (await env.REQUESTS.get("file:stats-updater.json", "json")) || { months: {}, days: {} };
  const u = updater.months?.[month] || {};
  const get = async (k) => Number(await env.REQUESTS.get(`stat:${month}:${k}`)) || 0;
  const [demandChars, demandStories, storyPlays, briefingPlays, geminiDemand] = await Promise.all(
    ["chars_on_demand", "stories_recorded_on_demand", "plays_story", "plays_briefing", "chars_gemini_on_demand"].map(get));
  const plays = await env.REQUESTS.list({ prefix: `play:${month}:` });
  const top = plays.keys.map((k) => ({ kind: k.name.split(":")[2], n: k.metadata?.n || 0, title: k.metadata?.title || k.name.split(":")[3] }))
    .sort((a, b) => b.n - a.n).slice(0, 15);
  const free = 1000000;
  const allowance = (chars, pricePerMillion) => {
    const over = Math.max(0, chars - free);
    return { chars, free, over, costGBP: +(over / 1e6 * pricePerMillion).toFixed(2) };
  };
  // stories played on demand: Chirp 3: HD since 12 November (WaveNet before)
  const chirp = allowance((u.chars_briefings || 0) + (u.chars_stories_ahead || 0) + demandChars, PRICES.chirpGBP);
  const wavenet = allowance(0, PRICES.wavenetGBP);
  const geminiFlash = { chars: (u.chars_gemini_flash || 0) + geminiDemand, onDemand: geminiDemand };
  geminiFlash.costUSD = +(geminiFlash.chars / 1e6 * PRICES.geminiFlashUSD).toFixed(2);
  const geminiPro = { chars: u.chars_gemini_pro || 0 };
  geminiPro.costUSD = +(geminiPro.chars / 1e6 * PRICES.geminiProUSD).toFixed(2);
  const claudeCost = (x) => +(((x.ai_in || 0) * PRICES.claudeInUSD + (x.ai_out || 0) * PRICES.claudeOutUSD
    + ((x.ai_batch_in || 0) * PRICES.claudeInUSD + (x.ai_batch_out || 0) * PRICES.claudeOutUSD) / 2) / 1e6).toFixed(3);
  const claude = { requests: u.ai_requests || 0, tokensIn: (u.ai_in || 0) + (u.ai_batch_in || 0), tokensOut: (u.ai_out || 0) + (u.ai_batch_out || 0), costUSD: claudeCost(u) };
  const totalUSD = +(claude.costUSD + geminiFlash.costUSD + geminiPro.costUSD + (chirp.costGBP + wavenet.costGBP) * PRICES.usdPerGBP).toFixed(2);

  // the last 30 days: the updater's numbers and the service's own (plays, stories recorded on demand)
  const dayKeys = [...Array(30)].map((_, k) => new Date(now.getTime() - k * 86400e3).toISOString().slice(0, 10));
  const perDay = await Promise.all(dayKeys.map(async (day) => {
    const [pb, ps, dc, ds, dg] = await Promise.all(["plays_briefing", "plays_story", "chars_on_demand", "stories_recorded_on_demand", "chars_gemini_on_demand"]
      .map(async (k) => Number(await env.REQUESTS.get(`stat:${day}:${k}`)) || 0));
    const x = updater.days?.[day] || {};
    return {
      day, runs: x.runs || 0, added: x.stories_added || 0, merged: x.stories_merged || 0, aiRequests: x.ai_requests || 0,
      aiCostUSD: claudeCost(x),
      written: { Tech: x.written_tech || 0, Finance: x.written_finance || 0, World: x.written_world || 0, Fashion: x.written_fashion || 0 },
      paywalled: { checked: x.paywalled_checked || 0, found: x.paywalled_found || 0, pictures: x.paywalled_pictures || 0, rewritten: x.paywalled_rewritten || 0, viaAI: x.paywalled_ai || 0 },
      chars: (x.chars_briefings || 0) + (x.chars_stories_ahead || 0),
      voice: { chirp: (x.chars_briefings || 0) + (x.chars_stories_ahead || 0), wavenet: dc, elevenlabs: x.chars_elevenlabs || 0,
        geminiFlash: x.chars_gemini_flash || 0, geminiPro: x.chars_gemini_pro || 0 },
      plays: { briefings: pb, stories: ps }, storiesOnDemand: ds,
      // characters by voice: the updater's, plus stories recorded on demand by the service
      voices: (() => {
        const o = Object.fromEntries(Object.entries(x).filter(([k]) => k.startsWith("voice:")).map(([k, v]) => [k.slice(6), v]));
        const add = (k, n) => { if (n) o[k] = (o[k] || 0) + n; };
        add("Gemini 3.8 Flash · Iapetus", dg);
        add(day >= "2026-11-12" ? "Chirp 3: HD · Iapetus" : "WaveNet · F", dc);
        return o;
      })(),
    };
  }));

  // characters by voice: the updater's (briefings, links, hold lines) and the service's own (stories on demand)
  const voiceKeys = async (prefix) => {
    const out = {};
    const list = await env.REQUESTS.list({ prefix });
    await Promise.all(list.keys.map(async (k) => { out[k.name.slice(prefix.length)] = Number(await env.REQUESTS.get(k.name)) || 0; }));
    return out;
  };
  const mergeVoices = (a, b) => { const o = { ...a }; for (const [k, v] of Object.entries(b)) o[k] = (o[k] || 0) + v; return o; };
  const fromUpdater = (x) => Object.fromEntries(Object.entries(x || {}).filter(([k]) => k.startsWith('voice:')).map(([k, v]) => [k.slice(6), v]));
  const today = dayKeys[0];
  const voicesMonth = mergeVoices(fromUpdater(u), await voiceKeys(`stat:${month}:voice:`));
  const voicesToday = mergeVoices(fromUpdater(updater.days?.[today]), await voiceKeys(`stat:${today}:voice:`));
  // free allowances each month, per kind of voice (Google), and when to warn
  const FREE = { 'Chirp 3: HD': 1000000, 'WaveNet': 1000000, 'Standard': 4000000 };
  const kindOf = (label) => /^Chirp 3: HD/.test(label) ? 'Chirp 3: HD' : /^WaveNet/.test(label) ? 'WaveNet' : /^Standard/.test(label) ? 'Standard'
    : /^Gemini/.test(label) ? 'Gemini' : /^ElevenLabs/.test(label) ? 'ElevenLabs' : 'Other';
  const kinds = {};
  for (const [label, chars] of Object.entries(voicesMonth)) {
    const k = kindOf(label);
    (kinds[k] ||= { chars: 0, voices: {} }).chars += chars;
    kinds[k].voices[label] = chars;
  }
  const alerts = [];
  for (const [k, free] of Object.entries(FREE)) {
    const used = kinds[k]?.chars || 0;
    if (used >= free) alerts.push({ level: 'red', text: `${k}: the free ${(free / 1e6).toFixed(0)} million characters are used up this month (${used.toLocaleString('en-GB')}); it's being charged now.` });
    else if (used >= free * 0.8) alerts.push({ level: 'amber', text: `${k}: ${Math.round(used / free * 100)}% of this month's free ${(free / 1e6).toFixed(0)} million characters used.` });
  }
  const geminiMonthUSD = (kinds.Gemini?.chars || 0) / 1e6 * PRICES.geminiFlashUSD;
  if (geminiMonthUSD > 15) alerts.push({ level: 'amber', text: `Gemini voices: about $${geminiMonthUSD.toFixed(2)} this month so far.` });
  if (claude.costUSD > 10) alerts.push({ level: 'amber', text: `Claude: about $${claude.costUSD.toFixed(2)} this month so far.` });

  const geminiOf = (vs) => Object.entries(vs || {}).filter(([k]) => /^Gemini/.test(k)).reduce((n, [, v]) => n + v, 0);
  for (const p of perDay) {
    p.geminiUSD = +(geminiOf(p.voices) / 1e6 * PRICES.geminiFlashUSD).toFixed(3);
    p.totalUSD = +(p.aiCostUSD + p.geminiUSD).toFixed(3);
  }
  const t = perDay[0] || {};
  const todayCost = {
    claudeUSD: t.aiCostUSD || 0,
    geminiUSD: +(geminiOf(voicesToday) / 1e6 * PRICES.geminiFlashUSD).toFixed(3),
  };
  todayCost.totalUSD = +(todayCost.claudeUSD + todayCost.geminiUSD).toFixed(3);
  const monthCost = {
    claudeUSD: claude.costUSD,
    geminiUSD: +geminiMonthUSD.toFixed(2),
    googleTTSUSD: +((chirp.costGBP + wavenet.costGBP) * PRICES.usdPerGBP).toFixed(2),
    elevenlabs: 'plan',
  };
  monthCost.totalUSD = +(monthCost.claudeUSD + monthCost.geminiUSD + monthCost.googleTTSUSD).toFixed(2);

  return {
    month, updated: updater.updated || null, prices: PRICES, estimatedCostUSD: monthCost.totalUSD,
    cost: { today: todayCost, month: monthCost },
    alerts,
    voices: { month: voicesMonth, today: voicesToday, kinds, free: FREE },
    runs: (updater.runList || []).slice(0, 60),
    voice: { chirp, wavenet, costGBP: +(chirp.costGBP + wavenet.costGBP).toFixed(2),
      briefings: { chars: u.chars_briefings || 0, recordings: u.briefings_recorded || 0 },
      storiesAhead: { chars: u.chars_stories_ahead || 0, stories: u.stories_recorded_ahead || 0 },
      onDemand: { chars: demandChars, stories: demandStories, dailyCap: DAILY_STORY_CHARS, geminiPerDay: GEMINI_STORIES_PER_DAY },
      elevenlabs: { chars: u.chars_elevenlabs || 0, creditsApprox: Math.round((u.chars_elevenlabs || 0) * 0.5) },
      gemini: { flash: geminiFlash.chars, pro: geminiPro.chars }, geminiFlash, geminiPro },
    claude,
    plays: { briefings: briefingPlays, stories: storyPlays, top, today: { briefings: t.plays?.briefings || 0, stories: t.plays?.stories || 0, recorded: t.storiesOnDemand || 0 } },
    news: { runs: u.runs || 0, added: u.stories_added || 0, merged: u.stories_merged || 0, skipped: u.stories_skipped || 0, aiRequests: u.ai_requests || 0,
      written: { Tech: u.written_tech || 0, Finance: u.written_finance || 0, World: u.written_world || 0, Fashion: u.written_fashion || 0 },
      paywalled: { checked: u.paywalled_checked || 0, found: u.paywalled_found || 0, pictures: u.paywalled_pictures || 0, rewritten: u.paywalled_rewritten || 0,
        viaAI: u.paywalled_ai || 0, rechecked: u.paywalled_rechecked || 0 } },
    days: perDay,
    usage: await usageStats(env, now),
  };
}

// ---- Anonymous app use (as in Jeroboam): one record per install number and day, replaced as the
// day goes on, kept 120 days. /stats.json shows totals only; /usage/phones and /usage/phone (owner password) show each install.
//   POST /usage {day, seconds, sessions, listened, tabs, events, visits, version, plus, tf}
//   header x-scout-device: the app's random install number
async function saveUsage(request, env) {
  const device = String(request.headers.get("x-scout-device") || "");
  if (!/^[0-9A-Fa-f-]{20,64}$/.test(device)) return json({ error: "device" }, 400);
  let b;
  try { b = await request.json(); } catch { return json({ error: "json" }, 400); }
  const day = String(b.day || "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return json({ error: "day" }, 400);
  const num = (v, max) => Math.max(0, Math.min(Number(v) || 0, max));
  const small = (o, n) => Object.fromEntries(Object.entries(o || {}).slice(0, n).map(([k, v]) => [String(k).slice(0, 40), num(v, 86400)]));
  const events = small(b.events, 120);
  const tabs = small(b.tabs, 8);
  const visits = (Array.isArray(b.visits) ? b.visits : []).slice(0, 60).map((v) => [String(v?.[0] || "").slice(0, 5), num(v?.[1], 86400)]);
  const rec = { seconds: num(b.seconds, 86400), sessions: num(b.sessions, 500), listened: num(b.listened, 86400), tabs, events, visits,
    version: String(b.version || "").slice(0, 12), plus: !!b.plus, tf: !!b.tf, sandbox: !!b.sandbox };
  // a compact copy in the key's metadata, so the totals need no extra reads
  const sum = (pre) => Object.entries(events).filter(([k]) => k.startsWith(pre)).reduce((a, [, v]) => a + v, 0);
  const hours = Array(24).fill(0);
  for (const [t] of visits) { const h = Number(t.slice(0, 2)); if (h >= 0 && h < 24) hours[h]++; }
  const meta = { s: rec.seconds, n: rec.sessions, l: rec.listened, st: events.story || 0, ab: events["audio:briefing"] || 0,
    as: events["audio:story"] || 0, k: events.stock || 0, b: sum("briefing:"), sv: events.save || 0, o: events.offer || 0, bo: events.bought || 0,
    ln: sum("link:"), ob: events.onboarded || 0, t: [tabs.today || 0, tabs.briefings || 0, tabs.stocks || 0, tabs.history || 0], h: hours,
    p: rec.plus ? 1 : 0, tf: rec.tf ? 1 : 0, sb: rec.sandbox ? 1 : 0, v: rec.version,
    sec: ["Tech", "Finance", "World", "Fashion", "For you"].map((x) => events["briefing:" + x] || 0) };
  await env.REQUESTS.put(`usage:${day}:${device}`, JSON.stringify(rec), { expirationTtl: 120 * 86400, metadata: meta });
  return json({ ok: true });
}

/** Totals for the owner's page: the last 30 days (people, openings, time, what they did), and when in the day. */
async function usageStats(env, now) {
  // worked out at most every 10 minutes (each time reads 30 days of keys)
  const cached = await env.REQUESTS.get("cache:usage", "json");
  if (cached) return cached;
  const out = await usageTotals(env, now);
  await env.REQUESTS.put("cache:usage", JSON.stringify(out), { expirationTtl: 600 });
  return out;
}

async function usageTotals(env, now) {
  const days = [...Array(30)].map((_, k) => new Date(now.getTime() - k * 86400e3).toISOString().slice(0, 10));
  const seen = new Map();   // install number -> first day seen in these 30 days
  const rows = [];
  const hours = Array(24).fill(0);
  for (const day of [...days].reverse()) {
    const keys = await usageKeys(env, day);
    const r = { day, people: 0, newPeople: 0, sessions: 0, seconds: 0, listened: 0, stories: 0, briefings: 0, audioBriefings: 0, audioStories: 0,
      stocks: 0, saves: 0, offers: 0, bought: 0, links: 0, onboarded: 0, plus: 0, testflight: 0,
      tabs: { today: 0, briefings: 0, stocks: 0, history: 0 }, sections: { Tech: 0, Finance: 0, World: 0, Fashion: 0, "For you": 0 } };
    for (const k of keys) {
      const m = k.metadata || {};
      const device = k.name.split(":")[2];
      if (!seen.has(device)) { seen.set(device, day); r.newPeople++; }
      r.people++; r.sessions += m.n || 0; r.seconds += m.s || 0; r.listened += m.l || 0; r.stories += m.st || 0; r.briefings += m.b || 0;
      r.audioBriefings += m.ab || 0; r.audioStories += m.as || 0; r.stocks += m.k || 0; r.saves += m.sv || 0; r.offers += m.o || 0;
      r.bought += m.bo || 0; r.links += m.ln || 0; r.onboarded += m.ob || 0; r.plus += m.p && !m.sb && !m.tf ? 1 : 0; r.testflight += m.tf || 0;
      ["today", "briefings", "stocks", "history"].forEach((t, i) => { r.tabs[t] += (m.t || [])[i] || 0; });
      ["Tech", "Finance", "World", "Fashion", "For you"].forEach((t, i) => { r.sections[t] += (m.sec || [])[i] || 0; });
      if (day === days[0]) (m.h || []).forEach((n, i) => { hours[i] += n; });
    }
    r.avgMinutes = r.people ? +(r.seconds / r.people / 60).toFixed(1) : 0;
    rows.push(r);
  }
  rows.reverse();
  const total = (f) => rows.reduce((a, r) => a + f(r), 0);
  return {
    days: rows,
    today: { ...rows[0], hours },
    month: { people: seen.size, sessions: total((r) => r.sessions), hours: +(total((r) => r.seconds) / 3600).toFixed(1),
      listenedHours: +(total((r) => r.listened) / 3600).toFixed(1), stories: total((r) => r.stories), audio: total((r) => r.audioBriefings + r.audioStories),
      stocks: total((r) => r.stocks), bought: total((r) => r.bought), offers: total((r) => r.offers) },
  };
}

// ---- Each phone, for the owner's page (password only; the public /stats.json keeps totals only).

/** A day's usage records as [{name, metadata}]. Workers KV's free plan allows only 1,000 lists a day,
 * so a finished day is listed once and kept (32 days); only today is listed again, at most every
 * few minutes (the callers cache their results). */
async function usageKeys(env, day) {
  const today = new Date().toISOString().slice(0, 10);
  // yesterday can still get late uploads for a few hours after midnight
  const settled = day < new Date(Date.now() - 6 * 3600e3).toISOString().slice(0, 10);
  if (settled && day !== today) {
    const kept = await env.REQUESTS.get(`usageday:${day}`, "json");
    if (kept) return kept;
  }
  let cursor, keys = [];
  do {
    const page = await env.REQUESTS.list({ prefix: `usage:${day}:`, cursor });
    keys = keys.concat(page.keys.map((k) => ({ name: k.name, metadata: k.metadata })));
    cursor = page.list_complete ? null : page.cursor;
  } while (cursor && keys.length < 5000);
  if (settled && day !== today) await env.REQUESTS.put(`usageday:${day}`, JSON.stringify(keys), { expirationTtl: 32 * 86400 });
  return keys;
}

/** One row per install number over the last 30 days, from the keys' metadata (no extra reads). */
async function usagePhones(env, now) {
  const cached = await env.REQUESTS.get("cache:phones", "json");
  if (cached) return cached;
  const days = [...Array(30)].map((_, k) => new Date(now.getTime() - k * 86400e3).toISOString().slice(0, 10)).reverse();
  const phones = new Map();
  for (const day of days) {
    for (const k of await usageKeys(env, day)) {
      const m = k.metadata || {}, id = k.name.split(":")[2];
      let p = phones.get(id);
      if (!p) phones.set(id, p = { id, first: day, last: day, days: 0, seconds: 0, sessions: 0, listened: 0, stories: 0, briefings: 0,
        audioBriefings: 0, audioStories: 0, stocks: 0, saves: 0, links: 0, offers: 0, bought: 0, plus: false, testflight: false, sandbox: false, version: "",
        sections: { Tech: 0, Finance: 0, World: 0, Fashion: 0, "For you": 0 }, perDay: [] });
      p.last = day; p.days++;
      p.seconds += m.s || 0; p.sessions += m.n || 0; p.listened += m.l || 0; p.stories += m.st || 0; p.briefings += m.b || 0;
      p.audioBriefings += m.ab || 0; p.audioStories += m.as || 0; p.stocks += m.k || 0; p.saves += m.sv || 0; p.links += m.ln || 0;
      p.offers += m.o || 0; p.bought += m.bo || 0;
      if (m.p) p.plus = true;
      p.testflight = !!m.tf; p.sandbox = !!m.sb || !!m.tf; if (m.v) p.version = m.v;
      ["Tech", "Finance", "World", "Fashion", "For you"].forEach((t, i) => { p.sections[t] += (m.sec || [])[i] || 0; });
      p.perDay.push({ day, seconds: m.s || 0, listened: m.l || 0, stories: m.st || 0 });
    }
  }
  const out = { since: days[0], phones: [...phones.values()].sort((a, b) => b.last.localeCompare(a.last) || b.seconds - a.seconds) };
  await env.REQUESTS.put("cache:phones", JSON.stringify(out), { expirationTtl: 300 });
  return out;
}

/** Everything one phone did, day by day, over the last 30 days: the full records (tabs, events, each opening). */
async function usagePhone(env, id, now) {
  if (!/^[0-9A-Fa-f-]{20,64}$/.test(id)) return { error: "id" };
  const days = [...Array(30)].map((_, k) => new Date(now.getTime() - k * 86400e3).toISOString().slice(0, 10));
  const recs = await Promise.all(days.map((day) => env.REQUESTS.get(`usage:${day}:${id}`, "json").then((r) => r && { day, ...r })));
  return { id, days: recs.filter(Boolean) };
}

// Scout's own look: navy ink, the icon's red, light and dark as in the app.
const SCOUT_MARK = `<svg viewBox="0 0 1024 1024" width="34" height="34" aria-hidden="true"><rect width="1024" height="1024" rx="230" fill="#131B2C"/><g stroke="#fff" stroke-width="30" stroke-linecap="round"><line x1="530" y1="500" x2="330" y2="286"/><line x1="530" y1="500" x2="706" y2="332"/><line x1="530" y1="500" x2="298" y2="510"/><line x1="530" y1="500" x2="426" y2="762"/><line x1="530" y1="500" x2="706" y2="670"/></g><circle cx="330" cy="286" r="70" fill="#fff"/><circle cx="706" cy="332" r="76" fill="#E25555"/><circle cx="298" cy="510" r="44" fill="#9AA3B2"/><circle cx="426" cy="762" r="58" fill="#fff"/><circle cx="706" cy="670" r="54" fill="#fff"/><circle cx="530" cy="500" r="92" fill="#fff"/></svg>`;

async function statsPage(env) {
  const d = await cachedStats(env);
  const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const fmt = (n) => Number(n || 0).toLocaleString("en-GB");
  const tile = (label, value, note = "") => `<div class="t"><div class="l">${label}</div><div class="v">${value}</div>${note ? `<div class="n">${note}</div>` : ""}</div>`;
  const meter = (name, a, note) => `<div class="card"><div class="l">${name}</div><div class="v">${fmt(a.chars)} <span class="of">of ${fmt(a.free)} free</span></div>
<div class="bar"><i style="width:${Math.min(100, a.chars / a.free * 100).toFixed(1)}%"></i></div><div class="n">${a.over ? `About £${a.costGBP.toFixed(2)} over the free allowance` : `Inside the free allowance · ${fmt(a.free - a.chars)} left`} · ${note}</div></div>`;
  const v = d.voice;
  const days = d.days.slice(0, 14).map((x) => `<tr><td>${x.day.slice(8)}/${x.day.slice(5, 7)}</td><td>${fmt(x.runs)}</td><td>${fmt(x.added)}</td><td>${fmt(x.aiRequests)}</td><td>${fmt(x.chars)}</td></tr>`).join("");
  const month = new Date(d.month + "-01T00:00:00Z").toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });
  const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Scout numbers</title>
<style>${STATS_CSS}</style>
<div class="wrap"><header>${SCOUT_MARK}<div><h1>Scout numbers</h1><div class="sub">${esc(month)} · last news update ${esc((d.updated || "not yet").slice(0, 16).replace("T", " "))} UTC</div></div></header>
<h2>Voice</h2>${meter("Chirp 3: HD · briefings and the top 10", v.chirp, `${fmt(v.briefings.recordings)} briefings, ${fmt(v.storiesAhead.stories)} stories`)}
${meter("WaveNet · stories played on demand", v.wavenet, `${fmt(v.onDemand.stories)} stories, up to ${fmt(v.onDemand.dailyCap)} a day`)}
<div class="card"><div class="l">ElevenLabs · Tech and World briefings</div><div class="v">${fmt(v.elevenlabs?.chars)} <span class="of">characters this month</span></div><div class="n">Counted against your ElevenLabs plan's credits</div></div>
<div class="card"><div class="l">Gemini TTS · Finance (Flash) and Fashion (Pro)</div><div class="v">${fmt((v.gemini?.flash || 0) + (v.gemini?.pro || 0))} <span class="of">characters this month</span></div><div class="n">Flash ${fmt(v.gemini?.flash)} · Pro ${fmt(v.gemini?.pro)} · about $${(((v.gemini?.flash || 0) * 15 + (v.gemini?.pro || 0) * 30) / 1e6).toFixed(2)} so far (no free allowance)</div></div>
<h2>Listening</h2><div class="g">${tile("Briefings played", fmt(d.plays.briefings))}${tile("Stories played", fmt(d.plays.stories))}</div>
<h2>Most played this month</h2><div class="card">${d.plays.top.length ? `<ol>${d.plays.top.map((t) => `<li>${esc(t.title)} <span>· ${esc(t.kind)} · ${t.n}</span></li>`).join("")}</ol>` : `<div class="n">Nothing played yet.</div>`}</div>
<h2>News</h2><div class="g">${tile("Updates", fmt(d.news.runs))}${tile("New stories", fmt(d.news.added))}${tile("Merged", fmt(d.news.merged))}${tile("Skipped", fmt(d.news.skipped))}${tile("AI requests", fmt(d.news.aiRequests))}</div>
<h2>Last 14 days</h2><div class="card tbl"><table><tr><th>Day</th><th>Updates</th><th>New stories</th><th>AI requests</th><th>Characters</th></tr>${days || "<tr><td colspan=5>No days yet.</td></tr>"}</table></div></div>`;
  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
}

const STATS_CSS = `:root{--bg:#F5F6F8;--card:#fff;--ink:#131B2C;--dim:rgba(19,27,44,.5);--faint:rgba(19,27,44,.08);--accent:#E25555}
@media(prefers-color-scheme:dark){:root{--bg:#0B0F18;--card:#161D2C;--ink:#EEF0F4;--dim:rgba(238,240,244,.5);--faint:rgba(238,240,244,.08)}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.45 -apple-system,BlinkMacSystemFont,system-ui,sans-serif;-webkit-font-smoothing:antialiased}
.wrap{max-width:720px;margin:0 auto;padding:22px 16px 48px}header{display:flex;gap:12px;align-items:center}header svg{border-radius:9px;flex:none}
h1{font-size:28px;font-weight:800;letter-spacing:-.5px;margin:0;color:var(--ink)}.sub{color:var(--dim);font-size:13px}
h2{font-size:22px;font-weight:800;letter-spacing:-.4px;color:var(--accent);margin:26px 2px 10px}
.card,.t{background:var(--card);border-radius:22px;padding:16px}.card+.card{margin-top:10px}
.g{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:10px}
.l{color:var(--dim);font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.06em}.v{font-size:28px;font-weight:800;font-variant-numeric:tabular-nums;margin-top:2px}.of{font-size:14px;font-weight:600;color:var(--dim)}
.n{color:var(--dim);font-size:12.5px;margin-top:4px}.bar{height:8px;border-radius:5px;background:var(--faint);overflow:hidden;margin:10px 0 2px}.bar i{display:block;height:100%;background:var(--accent);border-radius:5px}
ol{margin:0;padding-left:22px}li{padding:6px 0;border-bottom:1px solid var(--faint)}li:last-child{border:0}li span{color:var(--dim);font-size:12.5px}
.tbl{overflow-x:auto}table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums;font-size:14px}th,td{padding:8px 6px;text-align:right;border-bottom:1px solid var(--faint)}th:first-child,td:first-child{text-align:left}th{color:var(--dim);font-size:11.5px}tr:last-child td{border:0}`;

function cors() {
  return { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type, x-scout-admin" };
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", ...cors() } });
}

// MARK: - Shared weather

async function weather(url, request, env) {
  const lat = Number(url.searchParams.get("lat")), lon = Number(url.searchParams.get("lon"));
  const tz = (url.searchParams.get("tz") || "Europe/London").replace(/[^A-Za-z0-9_+\-\/]/g, "").slice(0, 40);
  if (!isFinite(lat) || !isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return json({ error: "Bad location" }, 400);
  if (!env.WEATHERKIT_KEY_ID || !env.WEATHERKIT_PRIVATE_KEY || !env.APPLE_TEAM_ID) return json({ error: "Weather not set up" }, 503);

  // Everyone in the same ~5 km square shares one answer.
  const glat = (Math.round(lat / WEATHER_GRID) * WEATHER_GRID).toFixed(2);
  const glon = (Math.round(lon / WEATHER_GRID) * WEATHER_GRID).toFixed(2);
  const cache = caches.default;
  const key = new Request(`https://weather.scout/${glat}/${glon}/${encodeURIComponent(tz)}`);
  const hit = await cache.match(key);
  if (hit) return new Response(hit.body, { headers: { "Content-Type": "application/json", "X-Scout-Cache": "hit", ...cors() } });

  // Only misses count towards the per-address limit.
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const rateKey = new Request(`https://rate.scout/weather/${encodeURIComponent(ip)}/${new Date().toISOString().slice(0, 10)}`);
  const used = Number((await (await cache.match(rateKey))?.text()) || 0);
  if (used >= WEATHER_PER_IP_PER_DAY) return json({ error: "Too many today" }, 429);
  await cache.put(rateKey, new Response(String(used + 1), { headers: { "Cache-Control": "max-age=86400" } }));

  let data;
  try {
    const token = await weatherToken(env);
    const api = `https://weatherkit.apple.com/api/v1/weather/en/${glat}/${glon}?dataSets=currentWeather,forecastHourly,forecastDaily&timezone=${encodeURIComponent(tz)}`;
    const r = await fetch(api, { headers: { Authorization: `Bearer ${token}` } });
    if (!r.ok) return json({ error: `WeatherKit answered ${r.status}` }, 502);
    data = await r.json();
  } catch (e) {
    return json({ error: "WeatherKit failed" }, 502);
  }

  // Only what the app shows: now, today's high and low, and the next 25 hours.
  const lower = (c) => (c ? c[0].toLowerCase() + c.slice(1) : "cloudy");
  const now = Date.now();
  const cw = data.currentWeather || {};
  const today = data.forecastDaily?.days?.[0] || {};
  const hours = (data.forecastHourly?.hours || [])
    .filter((h) => Date.parse(h.forecastStart) > now - 3600e3)
    .slice(0, 25)
    .map((h) => ({ t: h.forecastStart, temp: h.temperature, cond: lower(h.conditionCode), day: !!h.daylight,
                   rain: Math.round((h.precipitationChance || 0) * 100) }));
  const body = JSON.stringify({
    fetched: new Date().toISOString(),
    current: { temp: cw.temperature, cond: lower(cw.conditionCode), day: !!cw.daylight },
    high: today.temperatureMax ?? null, low: today.temperatureMin ?? null,
    rain: today.precipitationChance != null ? Math.round(today.precipitationChance * 100) : null,
    hours,
  });
  await cache.put(key, new Response(body, { headers: { "Content-Type": "application/json", "Cache-Control": `max-age=${WEATHER_TTL}` } }));
  return new Response(body, { headers: { "Content-Type": "application/json", "X-Scout-Cache": "miss", ...cors() } });
}

/** A short-lived signed key for WeatherKit's web service (ES256, from the .p8 key). */
async function weatherToken(env) {
  const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const text = (o) => b64url(new TextEncoder().encode(JSON.stringify(o)));
  const service = env.WEATHERKIT_SERVICE_ID || "com.ralphgeb.scout";
  const iat = Math.floor(Date.now() / 1000);
  const head = text({ alg: "ES256", kid: env.WEATHERKIT_KEY_ID.trim(), id: `${env.APPLE_TEAM_ID.trim()}.${service}` });
  const claims = text({ iss: env.APPLE_TEAM_ID.trim(), iat, exp: iat + 3600, sub: service });
  const pem = env.WEATHERKIT_PRIVATE_KEY.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const der = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(`${head}.${claims}`));
  return `${head}.${claims}.${b64url(sig)}`;
}

// MARK: - Metro status

const W = "#FFFFFF", K = "#000000";
const NYC_LINES = [
  ["1", "#EE352E", W], ["2", "#EE352E", W], ["3", "#EE352E", W], ["4", "#00933C", W], ["5", "#00933C", W],
  ["6", "#00933C", W], ["7", "#B933AD", W], ["A", "#0039A6", W], ["C", "#0039A6", W], ["E", "#0039A6", W],
  ["B", "#FF6319", W], ["D", "#FF6319", W], ["F", "#FF6319", W], ["M", "#FF6319", W], ["G", "#6CBE45", W],
  ["J", "#996633", W], ["Z", "#996633", W], ["L", "#A7A9AC", W], ["N", "#FCCC0A", K], ["Q", "#FCCC0A", K],
  ["R", "#FCCC0A", K], ["W", "#FCCC0A", K], ["S", "#808183", W], ["SIR", "#0F2D6B", W],
].map(([id, colour, text]) => ({ id, short: id, name: id === "SIR" ? "Staten Island Railway" : id === "S" ? "Shuttles" : `${id} train`, colour, text }));

const PARIS_LINES = [
  ["1", "#FFCD00", K], ["2", "#003CA6", W], ["3", "#837902", W], ["3bis", "#6EC4E8", K], ["4", "#CF009E", W],
  ["5", "#FF7E2E", K], ["6", "#6ECA97", K], ["7", "#FA9ABA", K], ["7bis", "#6ECA97", K], ["8", "#E19BDF", K],
  ["9", "#B6BD00", K], ["10", "#C9910D", K], ["11", "#704B1C", W], ["12", "#007852", W], ["13", "#6EC4E8", K],
  ["14", "#62259D", W], ["A", "#E2231A", W], ["B", "#5291CE", W], ["C", "#FFCE00", K], ["D", "#00814F", W],
  ["E", "#C04191", W],
].map(([id, colour, text]) => ({ id, short: id.replace("bis", "b"), name: /^[A-E]$/.test(id) ? `RER ${id}` : `Line ${id.replace("bis", " bis")}`, colour, text }));

async function transit(city, env) {
  const cache = caches.default;
  const key = new Request(`https://transit.scout/${city}`);
  const staleKey = new Request(`https://transit.scout/${city}/stale`);
  const hit = await cache.match(key);
  if (hit) return new Response(hit.body, { headers: { "Content-Type": "application/json", "X-Scout-Cache": "hit", ...cors() } });

  let lines;
  try {
    lines = city === "nyc" ? await newYork() : await paris(env);
  } catch (e) {
    // TfL-style feeds go down now and then: hand out the last good answer for up to an hour.
    const stale = await cache.match(staleKey);
    if (stale) return new Response(stale.body, { headers: { "Content-Type": "application/json", "X-Scout-Cache": "stale", ...cors() } });
    return json({ error: String(e.message || e) }, city === "paris" && !env.PRIM_API_KEY ? 503 : 502);
  }
  const body = JSON.stringify({ city, updated: new Date().toISOString(), source: city === "nyc" ? "MTA" : "Île-de-France Mobilités", lines });
  await cache.put(key, new Response(body, { headers: { "Content-Type": "application/json", "Cache-Control": `max-age=${TRANSIT_TTL}` } }));
  await cache.put(staleKey, new Response(body, { headers: { "Content-Type": "application/json", "Cache-Control": "max-age=3600" } }));
  return new Response(body, { headers: { "Content-Type": "application/json", "X-Scout-Cache": "miss", ...cors() } });
}

/** Every line with its worst current problem, worst lines first. */
function summarise(all, problems) {
  return all.map((line) => {
    const mine = problems.get(line.id) || [];
    const level = Math.max(0, ...mine.map((p) => p.level));
    const statuses = [...new Set(mine.filter((p) => p.level === level).map((p) => p.status))];
    const reasons = [...new Set(mine.filter((p) => p.reason).sort((a, b) => b.level - a.level).map((p) => p.reason))].slice(0, 3);
    return { ...line, level, status: level ? statuses.slice(0, 2).join(" · ") : "Good service", reason: level ? reasons.join("\n\n") : "" };
  });
}

function add(problems, id, problem) {
  if (!problems.has(id)) problems.set(id, []);
  problems.get(id).push(problem);
}

function plain(html, max = 420) {
  const t = String(html || "").replace(/<br\s*\/?>|<\/p>/gi, "\n").replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&#39;|&rsquo;/g, "'").replace(/&quot;/g, '"')
    .replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n").trim();
  return t.length > max ? t.slice(0, max - 1).trimEnd() + "…" : t;
}

// New York: the MTA's subway alerts, in GTFS-realtime's JSON form.
async function newYork() {
  const r = await fetch("https://api-endpoint.mta.info/Dataservice/mtagtfsfeeds/camsys%2Fsubway-alerts.json", { cf: { cacheTtl: 60 } });
  if (!r.ok) throw new Error(`MTA answered ${r.status}`);
  const data = await r.json();
  const now = Date.now() / 1000;
  const route = (id) => ({ "6X": "6", "7X": "7", FX: "F", GS: "S", FS: "S", H: "S", SI: "SIR", SS: "SIR" })[id] || id;
  const known = new Set(NYC_LINES.map((l) => l.id));
  const problems = new Map();
  for (const e of data.entity || []) {
    const a = e.alert;
    if (!a) continue;
    const periods = a.active_period || [];
    const active = !periods.length || periods.some((p) => Number(p.start || 0) <= now && (!Number(p.end) || Number(p.end) > now));
    if (!active) continue;
    const type = a["transit_realtime.mercury_alert"]?.alert_type || "Service change";
    const level = nycLevel(type);
    if (!level) continue;
    const en = (a.header_text?.translation || []).find((t) => t.language === "en") || a.header_text?.translation?.[0];
    const reason = plain(en?.text).replace(/\[(\w+)\]/g, "$1");
    const status = type.replace(/^Planned\s*-\s*/i, "Planned: ");
    for (const ie of a.informed_entity || []) {
      const id = route(ie.route_id);
      if (known.has(id)) add(problems, id, { level, status, reason });
    }
  }
  return summarise(NYC_LINES, problems);
}

function nycLevel(type) {
  const t = type.toLowerCase();
  if (/station notice|special schedule|information|boarding change|extra service|weekday service|weekend service/.test(t)) return 0;
  if (/severe|suspend|no (scheduled )?service|no trains/.test(t) && !/part/.test(t)) return 2;
  return 1;
}

// Paris: metro and RER disruptions from PRIM's line reports (Navitia): active ones on the line itself.
async function paris(env) {
  if (!env.PRIM_API_KEY) throw new Error("Paris isn't set up yet (PRIM_API_KEY)");
  const modes = ["physical_mode:Metro", "physical_mode:RapidTransit"];
  const answers = await Promise.all(modes.map(async (m) => {
    const r = await fetch(`https://prim.iledefrance-mobilites.fr/marketplace/v2/navitia/line_reports/physical_modes/${encodeURIComponent(m)}/line_reports?count=100&disable_geojson=true`,
      { headers: { apikey: env.PRIM_API_KEY.trim(), Accept: "application/json" } });
    if (!r.ok) throw new Error(`PRIM answered ${r.status}`);
    return r.json();
  }));
  const known = new Map(PARIS_LINES.map((l) => [l.id.toLowerCase(), l.id]));
  const lineId = (code) => known.get(String(code || "").toLowerCase().replace(/\s+/g, "").replace(/b$/, "bis")) || known.get(String(code || "").toLowerCase());
  const problems = new Map();
  for (const data of answers) {
    const disruptions = new Map((data.disruptions || []).map((d) => [d.id, d]));
    for (const report of data.line_reports || []) {
      const id = lineId(report.line?.code || report.line?.name);
      if (!id) continue;
      // Only what's on the line itself: PRIM also lists every station's lift and escalator outages.
      const onLine = (report.line?.links || []).filter((l) => l.type === "disruption").map((l) => l.id);
      for (const did of onLine) {
        const d = disruptions.get(did);
        if (!d || (d.status && d.status !== "active")) continue;
        const level = parisLevel(d);
        if (!level) continue;
        const title = (d.messages || []).find((m) => (m.channel?.types || []).includes("title"))?.text;
        const text = title || (d.messages || [])[0]?.text;
        const works = /travaux/i.test(d.cause || "") || (d.tags || []).some((t) => /travaux/i.test(t));
        const status = level === 2 ? (works ? "Closed for works" : "Suspended") : (works ? "Planned works" : "Disrupted");
        // "Métro 7 : Panne de signalisation - Trafic très perturbé" → "Panne de signalisation - Trafic très perturbé"
        add(problems, id, { level, status, reason: plain(text).replace(/^(Métro|RER|Ligne)\s*\w+\s*:\s*/i, "") });
      }
    }
  }
  return summarise(PARIS_LINES, problems);
}

function parisLevel(d) {
  const name = String(d.severity?.name || "").toLowerCase();
  if (/bloquant/.test(name)) return 2;
  if (/perturb/.test(name)) return 1;
  if (/information/.test(name)) return 0;
  const effect = String(d.severity?.effect || d.severity || "").toUpperCase();
  if (/NO_SERVICE|BLOQUANT/.test(effect)) return 2;
  if (/SIGNIFICANT_DELAYS|REDUCED_SERVICE|DETOUR|MODIFIED_SERVICE|STOP_MOVED|PERTURB/.test(effect)) return 1;
  if (/ADDITIONAL_SERVICE|INFORMATION|UNKNOWN_EFFECT|OTHER_EFFECT/.test(effect)) return 0;
  return 1;
}


// MARK: - App Store pages (privacy policy, terms, support), linked from the app and its listing

const PAGES = {
  privacy: ["Privacy policy", `
<p>Scout is a news app. It has no accounts, no ads and no tracking. This page explains the little information it uses, and why.</p>
<h2>What stays on your iPhone</h2>
<p>Your topics, regions, saved stories, reading history, stocks you follow and appearance settings are stored only on your iPhone. Deleting the app deletes them.</p>
<h2>Location (optional)</h2>
<p>If you allow it, Scout uses your location only to show the weather on Today. The app rounds it to about 1 km before asking the Scout service, which groups it into an area of about 5 km and shares one forecast per area. Your location is not stored or linked to you. Weather comes from Apple Weather (WeatherKit); if it can't answer, the same rounded location is sent to Open-Meteo, a free weather service, for the forecast. Scout also uses the last location iOS already has to pick the nearest metro network (London, New York or Paris); it never asks for location for that.</p>
<h2>Stocks you follow</h2>
<p>When you follow a stock, its ticker (for example AAPL) is sent to the Scout service so that its price and summary are prepared. Only the ticker is sent, with no name or device identifier. Tickers stay on the shared list for 45 days after anyone last follows them.</p>
<h2>Service requests</h2>
<p>Like any web service, the Scout service (on Cloudflare) sees the IP address of each request. It is used only to limit how many requests one address can make in a day, kept for a day in a cache, and never stored with anything else.</p>
<h2>What gets played</h2>
<p>When you play a briefing or a story, the app tells the Scout service what was played (which briefing or story), so we know which recordings are worth making. Nothing about you or your device is sent with it.</p>
<h2>How the app is used</h2>
<p>To see how Scout is doing, the app counts, for each day, how long it was open and when, how long you listened, and how many stories, briefings, stocks and recordings you opened or played. These counts are sent with a random install number made by the app, so one day's counts can replace the last; it is not your name, your Apple account or a device identifier, and nothing about where you are is sent. The public figures show totals across everyone only; Scout's owner can also look at one install number's daily counts, on a password-protected page, to see how the app is used. The daily counts are deleted after 120 days.</p>
<h2>Purchases</h2>
<p>Scout Plus is bought through Apple. Scout never sees your payment details; Apple only tells the app whether your subscription is active.</p>
<h2>News</h2>
<p>Stories link to their original publishers. Opening one takes you to that publisher's site, which has its own privacy policy.</p>
<h2>Children</h2>
<p>Scout is not directed at children and collects no personal information from anyone.</p>
<h2>Contact</h2>
<p>Questions or requests: <a href="https://github.com/ralphgeb/ScoutAI/issues">open an issue on GitHub</a>.</p>`],
  terms: ["Terms of use", `
<p>Scout is provided under Apple's <a href="https://www.apple.com/legal/internet-services/itunes/dev/stdeula/">Standard Licensed Application End User License Agreement</a>, together with these notes.</p>
<h2>Scout Plus</h2>
<p>Scout Plus is an auto-renewing monthly subscription. Payment is charged to your Apple account when you confirm the purchase. It renews automatically unless cancelled at least 24 hours before the end of the current period, and your account is charged for renewal within 24 hours before that. You can manage or cancel it in your iPhone's Settings, under your name, then Subscriptions.</p>
<h2>AI summaries</h2>
<p>Summaries, rumour odds and market notes are written by AI from public news and can be wrong. Nothing in Scout is financial advice. Every story links to its original source.</p>
<h2>Prices</h2>
<p>Stock prices may be delayed and are for information only.</p>`],
  support: ["Support", `
<p>Need help with Scout, or have an idea? <a href="https://github.com/ralphgeb/ScoutAI/issues">Open an issue on GitHub</a> and we'll get back to you.</p>
<h2>Common questions</h2>
<p><b>When is the briefing written?</b> Every morning at 6:00 London time. Pull Today down to refresh.</p>
<p><b>How do I cancel Scout Plus?</b> iPhone Settings, tap your name, then Subscriptions, then Scout Plus.</p>
<p><b>How do I restore my subscription on a new iPhone?</b> In Scout, open Settings, then Scout Plus, then Restore purchases.</p>
<p><b>Why is the weather for London?</b> Location is off for Scout. Turn it on in iPhone Settings, Scout, Location.</p>
<p><a href="/privacy">Privacy policy</a> · <a href="/terms">Terms of use</a></p>`],
};

function page(name) {
  const [title, body] = PAGES[name];
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Scout · ${title}</title><style>
:root{color-scheme:light dark;--ink:#131B2C;--bg:#F5F6F8;--accent:#E25555}
@media (prefers-color-scheme:dark){:root{--ink:#EEF0F4;--bg:#0B0F18}}
body{margin:0;background:var(--bg);color:var(--ink);font:17px/1.55 -apple-system,system-ui,sans-serif}
main{max-width:680px;margin:0 auto;padding:40px 20px 60px}h1{font-size:30px;margin:0 0 6px}h2{font-size:19px;margin:28px 0 6px}
a{color:var(--accent)}.small{opacity:.6;font-size:14px}</style></head><body><main>
<p class="small">Scout: News on the go</p><h1>${title}</h1>${body}<p class="small">Last updated 25 December 2026</p></main></body></html>`;
  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "max-age=3600" } });
}
