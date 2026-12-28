// Rumour Radar — news collector.
// Runs at 7:30 and 17:00 London time on GitHub Actions (and whenever you tap
// refresh in the app). It:
//   1. reads every RSS feed listed in feeds.json (Tech, Finance and World)
//   2. a quick, cheap pass over the headlines only: drops junk and groups
//      articles about the same event, so each story is analysed once
//   3. opens each remaining article to find its picture and read its text
//   4. asks Claude to read each article and write a summary and key points for each
//      story in its own words, flag rumours with how likely they are to be
//      true, and list the stocks the story could move
//   5. writes the morning / evening tech briefing for the Today tab
//   6. saves everything to data/news.json and data/briefing.json
//
// To keep it fast and cheap it uses Claude Haiku (the fastest, lowest-cost
// model), reuses the cached instructions between requests, and runs several
// requests at once.
//
// You normally never need to touch this file. Settings you might change:
const MODEL = process.env.ANTHROPIC_MODEL || 'claude-haiku-5-5';
const BRIEFING_MODEL = process.env.BRIEFING_MODEL || MODEL;
const MAX_NEW_PER_RUN = Number(process.env.MAX_NEW_PER_RUN || 230); // stories analysed per run: about 57 for each of the 4 sections (caps cost)
const MAX_TRIAGE = 1900;       // headlines checked in the quick first pass (cheap: headlines only), shared fairly between sections and regions
const TRIAGE_BATCH = 60;       // headlines per quick-pass request
const BATCH_SIZE = 6;          // articles per full-analysis request
// Batch mode (scheduled updates): requests go through Anthropic's Message Batches
// API at half price. It can take a while, so the daily update starts at 6:00 Saudi time (3:00 UTC), an hour before it's due.
const USE_BATCH = /^(1|true|yes)$/i.test(process.env.AI_BATCH || '');
const BATCH_WAIT_MIN = Number(process.env.BATCH_WAIT_MIN || 25); // after this, unfinished requests are sent normally
const PARALLEL = USE_BATCH ? 100 : 3; // AI requests running at the same time
const MAX_ARTICLE_AGE_H = 30;  // ignore articles older than this
const FASHION_AGE_H = 72;      // fashion sites publish less often, so look further back
const SECTION_MIN = 130;       // each section's fair share of MAX_STORIES
const KEEP_DAYS = 3;           // drop stories first published more than this many days ago (72 hours)
const MAX_STORIES = 520;       // stories kept in the app, shared equally between sections
const MAX_SEEN = 8000;         // how many article links to remember
const ARTICLE_CHARS = 6000;    // how much of each article the AI reads
const UPGRADE_MAX = 20;        // older stories per run that get key points added
// Share of each run's full analyses per section, so no section crowds out the others.
// Design (architecture, interiors, product design) only feeds For you, never a briefing.
const SECTION_SHARE = { Design: 0.08, Tech: 0.23, Finance: 0.23, World: 0.23, Fashion: 0.23 };
// Sources that never appear in the app.
// Outlets left out of the app. Indian outlets are left out at the editor's request.
const BLOCKED = /cnbc|the hindu\b|thehindu|hindustan times|hindustantimes|times of india|timesofindia|indiatimes|economic times|ndtv|livemint|\bmint\b|business standard|news18|india today|indiatoday|deccan|the print\b|theprint|firstpost|moneycontrol/i;
const FASHION_OUTLETS = /WWD|Business of Fashion|Vogue|Harper's Bazaar|Fashionista|Highsnobiety|Hypebeast|Telegraph Fashion|Guardian Fashion/i;

import { makeAudio, makeSamples, makeGeminiSamples, audioUsage } from './audio.mjs';
import { parseFeed, findMetaImage, findPublished, stripHtml } from './feed-parser.mjs';
import { updateStocks, validSymbol } from './stocks.mjs';
import { publishFile, publishStocks, readPublishedStocks, addStats, addRun } from './publish.mjs';
import { vapidKeys, ensurePublicKey, saveFromApp, sendMorning } from './push.mjs';
import { photoDesk } from './photo-desk.mjs';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = path.join(ROOT, 'data');
const NEWS_FILE = path.join(DATA_DIR, 'news.json');
const SEEN_FILE = path.join(DATA_DIR, 'seen.json');
const BRIEFING_FILE = path.join(DATA_DIR, 'briefing.json');
const FEEDS_FILE = path.join(ROOT, 'feeds.json');
const STOCKS_FILE = path.join(DATA_DIR, 'stocks.json');
const WATCH_FILE = path.join(DATA_DIR, 'watchlist.json');
// The Scout iPhone app's shared list of followed stocks (stocks-worker on Cloudflare).
const STOCKS_REQUESTS_URL = process.env.STOCKS_REQUESTS_URL || 'https://scout-stocks.ralph-gebara.workers.dev';

export const TOPICS = [
  'AI', 'Apple', 'Google', 'Microsoft', 'Amazon', 'Meta', 'Nvidia', 'Tesla & EVs',
  'Chips', 'Phones & Gadgets', 'Computers', 'Gaming', 'Software & Apps', 'Cybersecurity',
  'Streaming & Media', 'Social media', 'Startups & VC', 'Crypto', 'Markets & Economy',
  'Banks & Finance', 'Deals & Mergers', 'Policy & Regulation', 'Energy', 'Cars', 'Space',
  'Science', 'Health & Biotech', 'Retail', 'Telecoms', 'UK business',
  'World politics', 'Conflict & security', 'Elections', 'Trade & tariffs', 'Central banks',
  'Commodities', 'Climate', 'Fashion & Luxury', 'Beauty', 'Designers & Shows', 'Architecture', 'Design', 'Other'
];

// Where a story mainly happens, so the app can follow the UK, the US, Europe or Asia.
// Global = worldwide, or another part of the world.
export const REGIONS = ['UK', 'US', 'Europe', 'Asia', 'Global'];
// How much each region counts when stories are picked: most Scout readers are in the US and the UK.
const REGION_WEIGHT = { US: 4, UK: 3, Global: 3, Europe: 2, Asia: 2 };

// Google News searches and editions bring in every kind of site, so from those only established
// outlets are kept (the names Google News gives after the headline).
export const REPUTABLE = new RegExp('^(the )?(' + [
  'Reuters', 'Associated Press', 'AP News', 'New York Times', 'Wall Street Journal', 'WSJ', 'Washington Post', 'Bloomberg',
  'CNN', 'NBC News', 'CBS News', 'ABC News', 'NPR', 'PBS', 'Politico', 'POLITICO', 'Axios', 'The Hill', 'USA Today', 'USA TODAY',
  'Los Angeles Times', 'Semafor', 'Time(?=$)', 'The Atlantic', 'Fortune', 'Forbes', 'Business Insider', "Barron's", 'MarketWatch',
  'Financial Times', 'Economist', 'BBC', 'Guardian(?=$)', 'Sky News', 'Telegraph', 'Times(?=$)', 'Independent(?=$)', 'Evening Standard', 'City A\\.M\\.',
  'The Verge', 'Wired', 'WIRED', 'TechCrunch', 'Ars Technica', 'Engadget', 'CNET', 'ZDNET', 'MIT Technology Review', 'The Information',
  'DW(?=$)', 'Deutsche Welle', 'France 24', 'FRANCE 24', 'Euronews', 'euronews', 'Le Monde', 'Der Spiegel', 'DER SPIEGEL', 'Irish Times', 'RTE',
  'Al Jazeera', 'The National', 'Gulf News', 'Khaleej Times', 'Arab News', 'Al Arabiya', 'Asharq Al-Awsat', 'Semafor', 'NPR', 'South China Morning Post', 'Nikkei Asia', 'Straits Times', 
  'Japan Times', 'Kyodo', 'Yonhap', 'Korea Herald', 'Korea JoongAng Daily',
  'CNA(?=$)', 'Channel NewsAsia', 'ABC \\(Australia\\)', 'ABC News \\(Australia\\)', 'Sydney Morning Herald', 'Caixin',
  'Business of Fashion', 'Vogue Business', 'Vogue(?=$)', 'WWD',
  'Dezeen', 'ArchDaily', 'Architects\' Journal', 'The Architects\' Journal', 'Architectural Record', 'Architectural Digest', 'Monocle', 'Dwell', 'designboom', 'Wallpaper\\*?', 'Domus', 'Icon(?=$)', 'Disegno', 'Fast Company', 'Core77', 'Building Design', 'RIBA Journal', 'Architect Magazine', 'Frame(?=$)', 'Azure(?=$)', 'Variety', 'Hollywood Reporter', 'CoinDesk', 'Nature(?=$)', 'Science(?=$)'
].join('|') + ')( |$|:|,)', 'i');

export const normRegion = (r) => REGIONS.find((x) => x.toLowerCase() === String(r || '').toLowerCase()) || 'Global';

// Sections in the app's News tab. Older data used finer sections.
export const normSection = (s) => (/^(markets|finance)$/i.test(s || '') ? 'Finance' : /^world$/i.test(s || '') ? 'World' : /^fashion$/i.test(s || '') ? 'Fashion' : /^design$/i.test(s || '') ? 'Design' : 'Tech');
// Sections whose sites publish less often, so the updater looks further back.
const SLOW_SECTION = (sec) => sec === 'Fashion' || sec === 'Design';
const sourceEntry = (a) => ({ name: a.source, title: a.title, link: a.link, published: a.published, image: a.image || '' });
const chunk = (arr, n) => Array.from({ length: Math.ceil(arr.length / n) }, (_, i) => arr.slice(i * n, i * n + n));
async function runParallel(items, limit, fn) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next++; await fn(items[i], i); }
  }));
}

const log = (...a) => console.log('[rumour-radar]', ...a);

/** Tickers the last three days' stories name, most-mentioned first. */
function mentionedStocks(stories) {
  const since = Date.now() - 72 * 3600e3;
  const count = new Map();
  for (const s of stories || []) {
    if (Date.parse(s.first_published || s.first_seen || '') < since) continue;
    for (const k of s.stocks || []) {
      const t = String(k.ticker || '').toUpperCase();
      if (validSymbol(t)) count.set(t, (count.get(t) || 0) + 1);
    }
  }
  return [...count.entries()].sort((a, b) => b[1] - a[1]).map(([t]) => t);
}

/** Stocks followed in the Scout app, most recently asked for first. Empty if the list can't be reached. */
async function sharedStocks() {
  try {
    const r = await fetch(`${STOCKS_REQUESTS_URL}/list`, { signal: AbortSignal.timeout(15000) });
    if (!r.ok) return [];
    const j = await r.json();
    return (j.symbols || []).map((x) => String(x.symbol || '').toUpperCase()).filter(validSymbol);
  } catch {
    return [];
  }
}

async function readJSON(file, fallback) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); } catch { return fallback; }
}
async function writeJSON(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  await fs.writeFile(tmp, JSON.stringify(value));
  await fs.rename(tmp, file);
}

export function cleanLink(link) {
  try {
    const u = new URL(link);
    for (const k of [...u.searchParams.keys()]) {
      if (/^(utm_|ref$|cmpid$|src$|guccounter|ocid$)/i.test(k)) u.searchParams.delete(k);
    }
    u.hash = '';
    return u.toString();
  } catch { return link; }
}
const idFor = (s) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 10);
const trim = (s, n) => (s || '').replace(/\s+/g, ' ').trim().slice(0, n);
const trimKeepParas = (s, n) => String(s || '').replace(/\r/g, '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim().slice(0, n);

// ---------- 1. Collect ----------
async function fetchFeed(feed) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 20000);
  try {
    const res = await fetch(feed.url, {
      signal: ctrl.signal,
      headers: { 'User-Agent': 'RumourRadar/1.0 (personal RSS reader)', Accept: 'application/rss+xml, application/xml, text/xml, */*' }
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return parseFeed(await res.text()).map((it) => {
      let source = feed.name;
      let title = trim(it.title, 300);
      // Google News titles look like "Headline - Publisher"
      if (/news\.google\.com/.test(feed.url)) {
        const m = title.match(/^(.*) - ([^-]{2,60})$/);
        if (m) { title = m[1].trim(); source = m[2].trim(); }
        // open searches and editions (no site: in the query): established outlets only
        if (!/site(:|%3A)/i.test(feed.url) && !REPUTABLE.test(source)) title = '';
      }
      return {
        title,
        link: cleanLink(it.link || ''),
        source,
        section: normSection(feed.section),
        region: normRegion(feed.region),
        // a feed with no date of its own (Nikkei Asia, some Google News items) would otherwise
        // look like the newest news of all: such items count as a few hours old
        published: it.isoDate || new Date(Date.now() - 6 * 3600e3).toISOString(),
        undated: !it.isoDate,
        snippet: trim(it.contentSnippet, 600),
        image: it.image || ''
      };
    }).filter((a) => a.title && a.link);
  } finally { clearTimeout(t); }
}

export async function collect(feeds, seen) {
  const results = await Promise.allSettled(feeds.map(fetchFeed));
  const all = [];
  results.forEach((r, i) => {
    if (r.status === 'fulfilled') { log(`${feeds[i].name}: ${r.value.length} items`); all.push(...r.value); }
    else log(`${feeds[i].name}: failed (${r.reason?.message || r.reason})`);
  });
  const cutoff = Date.now() - MAX_ARTICLE_AGE_H * 3600e3;
  const fashionCutoff = Date.now() - FASHION_AGE_H * 3600e3;
  const seenSet = new Set(seen);
  const unique = new Map();
  for (const a of all) {
    if (BLOCKED.test(a.source) || BLOCKED.test(a.link)) continue;
    if (seenSet.has(a.link) || unique.has(a.link)) continue;
    if (new Date(a.published).getTime() < (SLOW_SECTION(a.section) ? fashionCutoff : cutoff)) continue;
    unique.set(a.link, a);
  }
  return fairOrder([...unique.values()].sort((a, b) => b.published.localeCompare(a.published)));
}

/** Newest first, but taking each section-and-region in turn, so the triage cap can't be filled
 *  by the busiest feeds (more UK and US outlets than Asian ones, say). */
export function fairOrder(articles) {
  const bySection = new Map();
  for (const a of articles) {
    if (!bySection.has(a.section)) bySection.set(a.section, []);
    bySection.get(a.section).push(a);
  }
  const queues = [...bySection.values()].map((list) => weightedTurns(list, (a) => a.region || 'Global', (q) => q));
  const out = [];
  while (queues.some((q) => q.length)) for (const q of queues) if (q.length) out.push(q.shift());
  return out;
}

/** Takes items region by region, more often from regions that weigh more (US 4, UK and Global 3,
 *  Europe and Asia 2), so the US leads without the others disappearing. Within a region, `inner`
 *  orders the items (e.g. outlets in turn). Smooth weighted round robin. */
export function weightedTurns(list, regionOf, inner) {
  const byRegion = new Map();
  for (const x of list) { const r = regionOf(x); if (!byRegion.has(r)) byRegion.set(r, []); byRegion.get(r).push(x); }
  const queues = [...byRegion.entries()].map(([r, l]) => ({ w: REGION_WEIGHT[r] || 2, credit: 0, items: inner(l) }));
  const out = [];
  while (queues.some((q) => q.items.length)) {
    const live = queues.filter((q) => q.items.length);
    const total = live.reduce((n, q) => n + q.w, 0);
    for (const q of live) q.credit += q.w;
    const best = live.reduce((a, b) => (b.credit > a.credit ? b : a));
    best.credit -= total;
    out.push(best.items.shift());
  }
  return out;
}

// Articles whose page says they were published long before the feed claims.
const STALE_DAYS = 3;
function isStale(a) {
  if (!a.pagePublished) return false;
  const page = Date.parse(a.pagePublished);
  const limit = (SLOW_SECTION(a.section) ? FASHION_AGE_H / 24 + 1 : STALE_DAYS) * 864e5;
  return Date.now() - page > limit;
}

// ---------- 2. Read each article (text for the AI + preview picture) ----------
export function extractText(html) {
  let h = html.replace(/<(script|style|noscript|svg|iframe|form|nav|header|footer|aside|figcaption|button)\b[\s\S]*?<\/\1>/gi, ' ');
  const article = h.match(/<article\b[\s\S]*<\/article>/i);
  if (article) h = article[0];
  const paras = [...h.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)]
    .map((m) => stripHtml(m[1]))
    .filter((t) => t.length > 50 && !/(cookie|subscribe|newsletter|sign up|advertis|all rights reserved|click here|follow us)/i.test(t));
  return [...new Set(paras)].join('\n').slice(0, ARTICLE_CHARS);
}

// Many sites refuse anything that doesn't look like a normal browser.
const BROWSER = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
  'Accept-Language': 'en-GB,en;q=0.9'
};

// ---------- Google News links → the real article ----------
// Stories found through Google News come with a news.google.com link that
// hides the publisher's address, so we couldn't read the article or its
// picture. This asks Google News for the real address (the same request its
// own web page makes). If Google ever changes this, we simply keep the old link.
const gnCache = new Map();
let gnFailures = 0;
export async function realLink(url) {
  if (!/news\.google\.com\/(rss\/)?articles\//.test(url || '')) return url;
  if (gnCache.has(url)) return gnCache.get(url);
  if (gnFailures >= 6) return url; // Google is refusing for now: stop trying this run
  const id = url.split('/articles/')[1].split(/[?#]/)[0];
  let out = url;
  try {
    // older links have the address inside them
    const raw = Buffer.from(id.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('latin1');
    const direct = raw.match(/https?:\/\/[\x21-\x7e]+/);
    if (direct && !raw.includes('AU_yqL')) out = direct[0];
    else {
      const page = await fetch(`https://news.google.com/rss/articles/${id}`, { headers: BROWSER, signal: AbortSignal.timeout(10000) }).then((r) => r.text());
      const sg = page.match(/data-n-a-sg="([^"]+)"/)?.[1];
      const ts = page.match(/data-n-a-ts="([^"]+)"/)?.[1];
      if (!sg || !ts) throw new Error('no signature');
      const req = [[['Fbv4je', JSON.stringify(['garturlreq', [['X', 'X', ['X', 'X'], null, null, 1, 1, 'US:en', null, 1, null, null, null, null, null, 0, 1], 'X', 'X', 1, [1, 1, 1], 1, 1, null, 0, 0, null, 0], id, Number(ts), sg]), null, 'generic']]];
      const res = await fetch('https://news.google.com/_/DotsSplashUi/data/batchexecute', {
        method: 'POST',
        headers: { ...BROWSER, 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
        body: 'f.req=' + encodeURIComponent(JSON.stringify(req)),
        signal: AbortSignal.timeout(10000)
      }).then((r) => r.text());
      const part = JSON.parse(res.split('\n\n')[1]);
      const found = JSON.parse(part[0][2])[1];
      if (/^https?:\/\//.test(found)) out = found; else throw new Error('no address');
    }
    gnFailures = 0;
  } catch { gnFailures++; }
  gnCache.set(url, out);
  return out;
}

async function fetchArticle(url) {
  url = await realLink(url);
  if (!/^https?:\/\//.test(url) || /news\.google\.com/.test(url)) return { text: '', image: '', url };
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 10000);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      redirect: 'follow',
      headers: BROWSER
    });
    noteStatus(url, 'browser', res.status);
    if (!res.ok || !res.body) return { text: '', image: '', url };
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let html = '';
    while (html.length < 1_500_000) {
      const { value, done } = await reader.read();
      if (done) break;
      html += decoder.decode(value, { stream: true });
    }
    reader.cancel().catch(() => {});
    return { text: extractText(html), image: findMetaImage(html, res.url || url), url, published: findPublished(html) };
  } catch { return { text: '', image: '', url }; } finally { clearTimeout(t); }
}

export async function readArticles(articles) {
  if (!articles.length) return;
  let withText = 0;
  for (let i = 0; i < articles.length; i += 8) {
    await Promise.all(articles.slice(i, i + 8).map(async (a) => {
      const { text, image, url, published } = await fetchArticle(a.link);
      if (url && url !== a.link && !/news\.google\.com/.test(url)) { a.feedLink = a.link; a.link = url; } // keep the publisher's own address
      if (published) a.pagePublished = published;
      a.text = text;
      if (!a.image && image) a.image = image;
      if (text) withText++;
    }));
  }
  log(`Read ${withText} of ${articles.length} articles in full (the rest use their feed summary).`);
}


// ---------- 2b. Paywalled outlets: the same story from open outlets ----------
// The FT, the WSJ, Bloomberg, The Times and The Economist give us little more than a headline
// and a teaser. For those, the updater looks for the same event at open outlets (Reuters, AP,
// the BBC, the Guardian…), reads their reporting and gives it to the AI as well, so the summary
// has the facts. The paywalled outlet stays the story's lead source; the others are listed
// after it, and their picture is used when the original has none.
export const PAYWALLED = /^(the )?(financial times|ft(?=$| )|wall street journal|wsj|bloomberg|times(?=$)|economist)/i;
const OPEN_MIN_TEXT = 1500;     // articles with less text than this get open coverage looked up
/** Outlets whose stories get open coverage looked up when we couldn't read enough of them: the
 *  paywalled ones, and big outlets that often block automated reading. */
export const ENRICH = new RegExp(PAYWALLED.source + '|^(the )?(new york times|washington post|telegraph|sunday times|forbes|wwd|business of fashion|vogue business|barron|reuters|the information|nikkei)', 'i');
const OPEN_PER_STORY = 2;       // open articles read per story

/** How alike two headlines are (shared words), 0 to 1. */
function overlap(a, b) {
  const A = words(a); const B = words(b);
  if (!A.size || !B.size) return 0;
  let both = 0; for (const w of A) if (B.has(w)) both++;
  return both / Math.min(A.size, B.size);
}

/** Google News search (RSS): each result's headline and outlet; the link goes through Google
 *  News, which fetchArticle follows to the publisher's own page. */
async function googleNewsSearch(query) {
  const xml = await getText(`https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=en-GB&gl=GB&ceid=GB:en`, 10000);
  return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)].slice(0, 12).map(([, it]) => {
    const outlet = xmlText(it, 'source');
    const title = xmlText(it, 'title').replace(new RegExp(`\\s+-\\s+${outlet.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`), '');
    return { title, outlet, link: xmlText(it, 'link'), image: '' };
  }).filter((c) => c.title && c.link);
}

const OPEN_SITES = 'site:reuters.com OR site:apnews.com OR site:finance.yahoo.com';
const EXCLUDE_LINK = /ft\.com|wsj\.com|bloomberg\.com|thetimes\.|economist\.com|wwd\.com|businessoffashion\.com/i;

const SAME_TOOL = {
  name: 'record_same',
  description: 'Record, for each pair, whether the candidate article reports the same specific event as the headline.',
  input_schema: {
    type: 'object',
    properties: {
      pairs: { type: 'array', items: { type: 'object', properties: {
        id: { type: 'string' }, same: { type: 'boolean', description: 'true only if it is clearly the same specific event (same company, deal, decision or incident), not just the same topic.' },
      }, required: ['id', 'same'] } },
    },
    required: ['pairs'],
  },
};

/** Asks the AI which near matches are really the same story (one cheap request for many). */
async function confirmSame(pairs, apiKey, system = 'You check whether two news headlines report the same specific event. Be strict: same topic is not enough. Call record_same once.') {
  const ok = new Set();
  for (const part of chunk(pairs, 40)) {
    try {
      const input = await callDirect({
        model: MODEL, max_tokens: 2000,
        system,
        tools: [SAME_TOOL], tool_choice: { type: 'tool', name: 'record_same' },
        messages: [{ role: 'user', content: part.map((p) => `${p.id}\nHeadline: ${p.headline}\nCandidate (${p.outlet}): ${p.candidate}`).join('\n\n') }],
      }, apiKey);
      for (const r of input.pairs || []) if (r.same) ok.add(r.id);
    } catch (e) { log(`Same-story check: ${e.message}`); }
  }
  return ok;
}

export async function addOpenCoverage(articles, label = 'new', apiKey = process.env.ANTHROPIC_API_KEY) {
  const need = articles.filter((a) => ENRICH.test(a.source || '') && (a.text || '').length < OPEN_MIN_TEXT);
  if (!need.length) return 0;
  let found = 0, pictures = 0, searched = 0, viaAI = 0;
  const near = [];   // { a, c }
  const sure = new Map();   // article -> candidates
  await runParallel(need, 6, async (a) => {
    const query = String(a.title || '').replace(/\s+[-|–]\s+[^-|–]+$/, '').slice(0, 140);
    const results = [
      ...await bingNews(query).catch(() => []),
      ...await googleNewsSearch(query).catch(() => []),
      // the wires and Yahoo Finance directly: they carry much of the same news
      ...await googleNewsSearch(`${query.split(' ').slice(0, 10).join(' ')} ${OPEN_SITES}`).catch(() => []),
    ];
    searched += results.length;
    const seen = new Set();
    const scored = results
      .filter((c) => c.link && !PAYWALLED.test(c.outlet || '') && !BLOCKED.test(c.outlet || '') && c.outlet !== a.source && !EXCLUDE_LINK.test(c.link))
      .filter((c) => !seen.has(c.link) && seen.add(c.link))
      .map((c) => ({ ...c, score: overlap(c.title, query) + (REPUTABLE.test(c.outlet || '') ? 0.15 : 0) }))
      .sort((x, y) => y.score - x.score);
    const strong = scored.filter((c) => c.score >= 0.45).slice(0, OPEN_PER_STORY + 1);
    if (strong.length) sure.set(a, strong);
    else for (const c of scored.filter((c) => c.score >= 0.25).slice(0, 3)) near.push({ a, c });
  });
  // near matches: an AI check decides which are the same story
  if (near.length && apiKey) {
    const ok = await confirmSame(near.map((n, k) => ({ id: `p${k}`, headline: n.a.title, candidate: n.c.title, outlet: n.c.outlet })), apiKey);
    near.forEach((n, k) => {
      if (!ok.has(`p${k}`)) return;
      const list = sure.get(n.a) || [];
      if (!list.length) viaAI++;
      if (list.length < OPEN_PER_STORY + 1) { list.push(n.c); sure.set(n.a, list); }
    });
  }
  await runParallel([...sure.entries()], 6, async ([a, picks]) => {
    const extra = [];
    for (const c of picks) {
      if (extra.length >= OPEN_PER_STORY) break;
      const page = await fetchArticle(c.link).catch(() => ({ text: '' }));
      if ((page.text || '').length < 400) continue;
      extra.push({ name: c.outlet, title: c.title, link: page.url || c.link, published: page.published || a.published,
        image: (page.image && !BAD_IMAGE.test(page.image)) ? page.image : (c.image || ''), text: page.text });
    }
    if (!extra.length) return;
    found++;
    const own = a.text || a.snippet || '';
    a.text = [own ? `${a.source}'s own text (paywalled, partial): ${own}` : '',
      ...extra.map((x) => `The same story as reported by ${x.name}:\n${x.text.slice(0, 2600)}`)].filter(Boolean).join('\n\n');
    a.openSources = extra.map(({ text, ...src }) => src);
    if (!a.image) {
      const pic = extra.find((x) => x.image)?.image;
      if (pic) { a.image = pic; pictures++; }
    }
  });
  openStats.checked += need.length; openStats.found += found; openStats.pictures += pictures; openStats.viaAI += viaAI;
  log(`Paywalled outlets (${label}): open coverage found for ${found} of ${need.length} stories (${searched} search results, ${viaAI} confirmed by the AI check); ${pictures} pictures borrowed.`);
  return found;
}

/** Stories from the last 48 hours that only have a paywalled outlet and a thin summary: look again
 *  for open coverage on every run, and rewrite the summary when some is found. */
export async function beefUpPaywalled(stories, apiKey) {
  // every story still without open coverage is looked for again on each run, for 48 hours
  const since = Date.now() - 48 * 3600e3;
  const thin = stories.filter((s) => s.sources?.length === 1 && ENRICH.test(s.sources[0].name || '')
    && Date.parse(s.first_seen || 0) > since && (s.summary || '').length < 700).slice(0, 150);
  openStats.earlierChecked += thin.length;
  if (!thin.length) return;
  const arts = thin.map((s) => ({ source: s.sources[0].name, title: s.headline, link: s.sources[0].link,
    published: s.sources[0].published || s.first_published, snippet: s.summary || s.claim || '', text: '', image: s.image || '', story: s }));
  await addOpenCoverage(arts, 'earlier stories', apiKey);
  const ready = arts.filter((a) => a.openSources?.length);
  let rewritten = 0;
  await runParallel(chunk(ready, BATCH_SIZE), PARALLEL, async (batch) => {
    try {
      const analyses = await analyseBatch(batch, [], apiKey);
      for (const an of analyses) {
        const a = batch[an.article_index];
        if (!a || !an.keep) continue;
        const clean = sanitise(an);
        const s = a.story;
        if ((clean.summary || '').length > (s.summary || '').length) { s.summary = clean.summary; s.claim = clean.claim || s.claim; rewritten++; }
        if (clean.key_points.join(' ').length > (s.key_points || []).join(' ').length) s.key_points = clean.key_points;
        if (!s.market_take && clean.market_take) s.market_take = clean.market_take;
        if ((!s.stocks || !s.stocks.length) && clean.stocks.length) s.stocks = clean.stocks;
        for (const src of a.openSources) if (!s.sources.some((x) => x.link === src.link)) s.sources.push(src);
        if (!s.image && a.image) s.image = a.image;
        s.last_updated = new Date().toISOString();
      }
    } catch (e) { log(`Rewriting paywalled stories: ${e.message}`); }
  });
  openStats.rewritten += rewritten;
  log(`Paywalled outlets: ${rewritten} earlier stories rewritten with open coverage.`);
}

// ---------- 3. Analyse with Claude ----------
const ANALYSIS_TOOL = {
  name: 'record_analysis',
  description: 'Record the analysis of every article in the batch.',
  input_schema: {
    type: 'object',
    properties: {
      analyses: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            article_index: { type: 'integer' },
            section: { type: 'string', enum: ['Tech', 'Finance', 'World', 'Fashion'], description: 'The section this story really belongs in, whatever the outlet or feed: Finance only for markets, companies, deals, central banks and the economy; politics, crime, royals and celebrities are World (if kept at all), even from a business outlet.' },
            keep: { type: 'boolean', description: 'true for real news: tech, AI, gadgets, science, companies, finance, markets, economics, significant world/political news, and luxury/high-fashion news (luxury houses and groups, major designers and creative directors, the big fashion weeks, global fashion business). Architecture and design (from architecture and design sites): keep notable buildings and projects, architects and studios, product, furniture and industrial design launches, design awards, exhibitions, urbanism and planning; drop sponsored posts, real-estate listings and product round-ups or shopping lists. false for local or regional fashion weeks, single store openings, local designers, mass-market retail, sport, celebrity gossip, recipes, horoscopes, shopping deals/coupons and "best buys" edits, podcasts/newsletters with no news, and puzzles.' },
            same_story_as: { type: ['string', 'null'], description: 'If this article covers the SAME specific claim/event as an existing story, that story id (e.g. "a1b2c3d4e5"), or "article:N" for an earlier article in this batch. Otherwise null.' },
            status: { type: 'string', enum: ['rumour', 'confirmed', 'denied', 'news'], description: 'rumour = unconfirmed claim (leaks, "reportedly", "sources say", analyst predictions of company plans, "in talks"), including unconfirmed political or world developments that could move markets (e.g. possible tariffs, sanctions, rate decisions, ceasefires, government interventions). confirmed = an official announcement that confirms a previously rumoured claim. denied = officially denied. news = ordinary confirmed news.' },
            claim: { type: 'string', description: 'One short, neutral sentence in your own words stating the core news or claim. Max 140 chars.' },
            summary: { type: 'string', description: 'A proper summary in your own words, based on all the text given: 4-6 sentences (about 90-140 words). Open with the most striking fact, not with the outlet (never "The Financial Times reports…" or "An article says…"). Cover what happened, the concrete details and numbers, who is involved, the background, and why it matters. Write it like a sharp newspaper explainer: specific, vivid and readable, never vague or generic.' },
            key_points: { type: 'array', items: { type: 'string' }, description: '4-6 bullet points with the key facts, figures, background and what happens next, in your own words. Each one a full sentence. Never invent facts.' },
            likelihood: { type: ['integer', 'null'], description: 'For rumours: estimated % chance the claim turns out true (5-95). confirmed=100, denied=5, news=null.' },
            likelihood_reason: { type: 'string', description: 'One or two sentences on why you gave that likelihood. Empty for news.' },
            signals: { type: 'array', items: { type: 'string' }, description: 'Short credibility signals for rumours, e.g. "Reliable source: Bloomberg", "Single anonymous source", "Company declined to comment". Empty for news.' },
            topics: { type: 'array', items: { type: 'string', enum: TOPICS } },
            region: { type: 'string', enum: REGIONS, description: 'Where the story mainly happens or matters most: UK, US, Europe (EU and the rest of Europe, not the UK), Asia (including India, Australia and the Pacific), or Global (worldwide, several regions, or the Middle East, Africa and Latin America).' },
            overall_impact: { type: 'string', enum: ['none', 'low', 'medium', 'high'], description: 'Likely market impact (if a rumour: if it turns out true).' },
            importance: { type: 'integer', description: 'How important this story is for a general reader of its section, 1-10: 9-10 = major news everyone is talking about (big launches, major deals, elections, wars, central bank moves); 6-8 = notable; 3-5 = routine; 1-2 = minor (reviews, how-tos, small updates). Be strict. Readers are mostly in the US and the UK: national news there counts more than the same size of story elsewhere, and local or regional stories from anywhere score low.' },
            market_take: { type: 'string', description: 'One short sentence on how this could affect investors or the stocks below. Empty string if there is no market angle.' },
            stocks: {
              type: 'array',
              description: 'Up to 5 publicly traded companies most likely to be affected by this news (or by the rumour if true): the company itself, rivals, suppliers or partners. For world, political or economic news you may instead list the most affected index, currency or commodity using Yahoo Finance symbols (e.g. ^FTSE, ^GSPC, GBPUSD=X, CL=F for oil, GC=F for gold). Use real primary listing tickers (e.g. AAPL, 005930.KS, BARC.L). Empty if none.',
              items: {
                type: 'object',
                properties: {
                  ticker: { type: 'string' },
                  name: { type: 'string' },
                  direction: { type: 'string', enum: ['up', 'down', 'mixed'] },
                  impact: { type: 'string', enum: ['low', 'medium', 'high'] },
                  reason: { type: 'string', description: 'One short sentence.' }
                },
                required: ['ticker', 'name', 'direction', 'impact', 'reason']
              }
            }
          },
          required: ['article_index', 'keep', 'same_story_as', 'status', 'claim', 'summary', 'key_points', 'likelihood', 'likelihood_reason', 'signals', 'topics', 'region', 'overall_impact', 'importance', 'market_take', 'stocks']
        }
      }
    },
    required: ['analyses']
  }
};

const SYSTEM = `You are the analysis engine of a news app with four sections: Tech (tech, AI, gadgets, companies, VC), Finance (markets, companies, economy), World (major world and political news) and Fashion (luxury and high fashion: luxury houses, major designers, the big fashion weeks and the business of luxury). For every article you read the text given and write a neutral summary and key points in your own words, decide whether it is confirmed news or an unconfirmed RUMOUR, estimate how likely rumours are to be true, and list the stocks the story could move.

Writing: clear, neutral, British English, no hype, but never dull: lead with what is new and striking, use the concrete facts, names and numbers, and say why it matters. Everything must be in your own words; never copy sentences from the articles and never invent facts, figures or quotes.

Paywalled outlets (FT, WSJ, Bloomberg, The Times, The Economist): their own text is often only a teaser, so other outlets' reporting of the same story may follow it. Use all of it for the facts, but only where it is clearly the same event; the story still belongs to the original outlet.

For confirmed news: status "news", likelihood null, likelihood_reason "" and signals [].

Readers are in the UK, the US, Europe and Asia, so write for an international reader: say which country you mean, and give amounts in the local currency.

Estimating likelihood (be calibrated, not dramatic):
- Track record of the outlet/reporter matters most. Bloomberg, Reuters, FT, WSJ, The Information and reporters like Mark Gurman are right most of the time (often 70-90%). Supply-chain analysts (e.g. Ming-Chi Kuo) are decent on hardware (55-75%). Unknown leakers, social posts and tabloids are low (10-40%).
- More independent outlets reporting it raises likelihood; outlets merely citing one original report do not count as independent.
- Hedged language ("could", "might consider", "early talks") lowers likelihood; specific details (dates, prices, part numbers) raise it.
- Official denial: low. Official confirmation: status "confirmed", 100.
- Long-range predictions (years out) are less certain.

Finance news is for professionals (bankers, investors, analysts): give the deal size, the advisers or buyers if named, the valuation, the move in the share price, bond yield or currency, and what the market expects next. Score importance higher for deals, big-company earnings, central-bank decisions, market-moving data and rates, bonds, FX and commodities; lower for broad explainers, opinion, and personal-finance advice (mortgage tips, savings accounts, pensions advice), which are usually not kept.

Architecture and design news (from architecture and design sites): cover the building, interior, object or designer and why it matters; tag it with the topic Architecture (buildings, architects, cities, interiors) and/or Design (product, industrial, furniture and graphic design); usually no stocks.
Fashion news: cover the designers, brands, collections and business angle; luxury groups and retailers (e.g. LVMH MC.PA, Kering KER.PA, Hermès RMS.PA, Richemont CFR.SW, Prada 1913.HK, Burberry BRBY.L, Inditex ITX.MC, Moncler MONC.MI) are the usual stocks. Celebrity and red-carpet style stories usually move no stocks.

World and political news: say plainly what happened and, where relevant, how it could affect markets (indices, currencies, commodities, sectors). Unconfirmed reports of market-moving decisions are rumours.

Stock impact (for news AND rumours): think about the company itself, competitors, suppliers and partners. Only list companies that are actually publicly traded, with correct tickers; private companies (e.g. OpenAI, Anthropic, SpaceX) have no ticker, so list affected public companies instead. If unsure of a ticker, leave the company out. Be modest: most stories are low or medium impact, and product reviews or how-to articles usually have none.

Analyse every article in the batch and call record_analysis exactly once.`;

async function callClaude(body, apiKey) {
  if (USE_BATCH) return batchCall(body, apiKey);
  return callDirect(body, apiKey);
}

// ---------- Batch mode ----------
// Requests made at the same moment are collected and sent as one batch; each
// caller gets its own answer back. Anything not finished within BATCH_WAIT_MIN
// (or that fails) is sent again the normal way, so an update is never stuck.
const batchQueue = [];
let batchTimer = null;
const API = 'https://api.anthropic.com/v1/messages';
const apiHeaders = (apiKey) => ({ 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' });
let batchStats = { sent: 0, done: 0, fallback: 0 };
/** Every request to Claude this run (stories, briefings, pictures, stock summaries), for /stats. */
let aiCalls = 0;
/** Tokens read and written by Claude this run (half price through the batch queue), for /stats. */
let aiTokens = { in: 0, out: 0, batchIn: 0, batchOut: 0 };
/** Paywalled and hard-to-read stories this run: looked up, open coverage found, pictures borrowed. */
export const openStats = { checked: 0, found: 0, pictures: 0, rewritten: 0, viaAI: 0, earlierChecked: 0 };

function batchCall(body, apiKey) {
  return new Promise((resolve, reject) => {
    batchQueue.push({ body: withCache(body), resolve, reject, apiKey });
    if (!batchTimer) batchTimer = setTimeout(flushBatch, 1500);
  });
}

async function flushBatch() {
  batchTimer = null;
  const items = batchQueue.splice(0);
  if (!items.length) return;
  const apiKey = items[0].apiKey;
  const direct = (list) => Promise.all(list.map((it) => { batchStats.fallback++; return callDirect(it.body, apiKey).then(it.resolve, it.reject); }));
  let batch;
  try {
    const res = await fetch(`${API}/batches`, { method: 'POST', headers: apiHeaders(apiKey), body: JSON.stringify({ requests: items.map((it, i) => ({ custom_id: `r${i}`, params: it.body })) }) });
    batch = await res.json();
    if (!res.ok) {
      const msg = batch?.error?.message || res.statusText;
      if (res.status === 401) { const e = Object.assign(new Error('Your Anthropic API key was rejected. Check the ANTHROPIC_API_KEY secret on GitHub.'), { fatal: true }); items.forEach((it) => it.reject(e)); return; }
      if (/credit/i.test(msg)) { const e = Object.assign(new Error('Your Anthropic account is out of credit. Add credit at console.anthropic.com.'), { fatal: true }); items.forEach((it) => it.reject(e)); return; }
      throw new Error(`batch ${res.status}: ${msg}`);
    }
  } catch (e) { log(`Batch not accepted (${e.message}); sending normally.`); return direct(items); }
  batchStats.sent += items.length;
  log(`AI batch of ${items.length} request(s) sent (half price); waiting for it…`);
  const t0 = Date.now();
  let status = batch;
  while (status.processing_status !== 'ended' && Date.now() - t0 < BATCH_WAIT_MIN * 60e3) {
    await new Promise((r) => setTimeout(r, 15000));
    try { status = await (await fetch(`${API}/batches/${batch.id}`, { headers: apiHeaders(apiKey) })).json(); } catch { /* keep waiting */ }
  }
  const results = new Map();
  if (status.processing_status !== 'ended') {
    log(`Batch still running after ${BATCH_WAIT_MIN} min; cancelling it and sending the rest normally.`);
    fetch(`${API}/batches/${batch.id}/cancel`, { method: 'POST', headers: apiHeaders(apiKey) }).catch(() => {});
  } else {
    try {
      const txt = await (await fetch(status.results_url, { headers: apiHeaders(apiKey) })).text();
      for (const line of txt.split('\n')) {
        if (!line.trim()) continue;
        try { const r = JSON.parse(line); results.set(r.custom_id, r.result); } catch { /* skip */ }
      }
    } catch (e) { log(`Batch results not read: ${e.message}`); }
    log(`AI batch finished in ${Math.round((Date.now() - t0) / 60e3)} min.`);
  }
  const retry = [];
  items.forEach((it, i) => {
    const r = results.get(`r${i}`);
    const tool = r?.type === 'succeeded' ? (r.message?.content || []).find((c) => c.type === 'tool_use') : null;
    if (tool?.input) {
      batchStats.done++; aiCalls++;
      aiTokens.batchIn += r.message?.usage?.input_tokens || 0; aiTokens.batchOut += r.message?.usage?.output_tokens || 0;
      it.resolve(tool.input);
    } else retry.push(it);
  });
  if (retry.length) await direct(retry);
}

const withCache = (body) => (typeof body.system === 'string' ? { ...body, system: [{ type: 'text', text: body.system, cache_control: { type: 'ephemeral' } }] } : body);

async function callDirect(body, apiKey) {
  aiCalls++;
  // Cache the long, repeated instructions so later requests in the run are cheaper and faster.
  if (typeof body.system === 'string') body = { ...body, system: [{ type: 'text', text: body.system, cache_control: { type: 'ephemeral' } }] };
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify(body)
      });
      const json = await res.json();
      aiTokens.in += (json.usage?.input_tokens || 0) + (json.usage?.cache_read_input_tokens || 0) + (json.usage?.cache_creation_input_tokens || 0);
      aiTokens.out += json.usage?.output_tokens || 0;
      if (!res.ok) {
        const msg = json?.error?.message || res.statusText;
        if (res.status === 401) throw Object.assign(new Error('Your Anthropic API key was rejected. Check the ANTHROPIC_API_KEY secret on GitHub.'), { fatal: true });
        if (res.status === 400 && /credit/i.test(msg)) throw Object.assign(new Error('Your Anthropic account is out of credit. Add credit at console.anthropic.com.'), { fatal: true });
        throw new Error(`API ${res.status}: ${msg}`);
      }
      const tool = (json.content || []).find((c) => c.type === 'tool_use');
      if (!tool?.input) throw new Error('AI returned no result');
      return tool.input;
    } catch (e) {
      lastErr = e;
      if (e.fatal) throw e;
      log(`AI request failed (attempt ${attempt}): ${e.message}`);
      await new Promise((r) => setTimeout(r, 4000 * attempt));
    }
  }
  throw lastErr;
}

export async function analyseBatch(batch, existing, apiKey) {
  const existingList = existing.length
    ? existing.map((s) => `${s.id} | ${s.status} | ${s.sources.length} outlet(s) | ${s.claim}`).join('\n')
    : '(none yet)';
  const articles = batch.map((a, i) =>
    `[article:${i}] Source: ${a.source}\nPublished: ${a.published}\nHeadline: ${a.title}\n` +
    (a.text ? `Article text:\n${a.text}` : `Feed summary only: ${a.snippet || '(none)'}`)
  ).join('\n\n---\n\n');

  const input = await callClaude({
    model: MODEL,
    max_tokens: 16000,
    system: SYSTEM,
    tools: [ANALYSIS_TOOL],
    tool_choice: { type: 'tool', name: 'record_analysis' },
    messages: [{
      role: 'user',
      content: `Today is ${new Date().toUTCString().slice(0, 16)}. If an article is clearly an old story being recirculated (the events happened weeks or months ago), set keep to false.\n\nExisting stories from the last few days (id | status | outlets | claim):\n${existingList}\n\nNew articles to analyse:\n\n${articles}`
    }]
  }, apiKey);
  if (!Array.isArray(input.analyses)) throw new Error('AI returned no analysis');
  return input.analyses;
}

// ---------- 3b. Quick first pass over headlines ----------
const TRIAGE_TOOL = {
  name: 'record_triage',
  description: 'Record a decision for every headline.',
  input_schema: {
    type: 'object',
    properties: {
      items: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            i: { type: 'integer', description: 'Headline number.' },
            keep: { type: 'boolean', description: 'false for sport, celebrity gossip, recipes, horoscopes, shopping deals and "best buys" lists, puzzles, podcasts/newsletters with no news, and trivial items. true for real tech, business, finance, economic, political and world news. Finance is for professionals (bankers, investors): drop personal-finance advice (mortgages, savings, pensions tips, credit cards) and consumer money stories unless they are major market news. Fashion is a LUXURY and high-fashion section: keep news about luxury houses and groups (LVMH, Kering, Hermès, Chanel, Prada, Richemont…), major designers and creative directors, the big four fashion weeks (Paris, Milan, London, New York) and couture, and major global fashion business. Drop local or regional fashion weeks, store openings in individual cities, local designers, regional or mass-market retail news, beauty contests, shopping edits, horoscopes and celebrity gossip. Architecture and design (from architecture and design sites): keep notable buildings and projects, architects and studios, product, furniture and industrial design launches, design awards, exhibitions, urbanism and planning; drop sponsored posts, real-estate listings and product round-ups or shopping lists.' },
            same_as: { type: ['string', 'null'], description: 'If it reports the SAME specific event as an existing story, that story id; or "a:N" for an earlier headline N in this list about the same event. Otherwise null. Be strict: same event, not just same topic.' }
          },
          required: ['i', 'keep', 'same_as']
        }
      }
    },
    required: ['items']
  }
};

const TRIAGE_SYSTEM = 'You sort incoming news headlines for a news app (sections: Tech, Finance, World, Fashion, Design for architecture and design). For every headline decide whether to keep it and whether it duplicates an existing story or an earlier headline in the list. Call record_triage once with one item per headline.';

async function triageBatch(batch, recent, apiKey) {
  const existing = recent.map((s) => `${s.id} | ${s.headline || s.claim}`).join('\n') || '(none)';
  const lines = batch.map((a, i) => `[${i}] ${a.section} | ${a.source} | ${a.title}`).join('\n');
  const input = await callClaude({
    model: MODEL,
    max_tokens: 6000,
    system: TRIAGE_SYSTEM,
    tools: [TRIAGE_TOOL],
    tool_choice: { type: 'tool', name: 'record_triage' },
    messages: [{ role: 'user', content: `Existing stories (id | headline):\n${existing}\n\nNew headlines:\n${lines}` }]
  }, apiKey);
  return Array.isArray(input.items) ? input.items : [];
}

// Returns the groups of articles that need a full analysis. Duplicates of
// stories we already have are added to them as extra sources right away.
export async function triageAll(pool, stories, apiKey, done, now = new Date().toISOString()) {
  const byId = new Map(stories.map((s) => [s.id, s]));
  const recent = [...stories].sort((a, b) => (b.last_updated || '').localeCompare(a.last_updated || '')).slice(0, 150);
  const groups = [];
  const stats = { dropped: 0, attached: 0 };
  const batches = chunk(pool, TRIAGE_BATCH);
  const results = new Array(batches.length);
  await runParallel(batches, PARALLEL, async (batch, b) => {
    try { results[b] = await triageBatch(batch, recent, apiKey); } catch (e) {
      if (e.fatal) throw e;
      log(`Quick pass failed for one batch, analysing it in full instead: ${e.message}`);
      results[b] = batch.map((_, i) => ({ i, keep: true, same_as: null }));
    }
  });
  batches.forEach((batch, b) => {
    const decided = new Map((results[b] || []).map((r) => [r.i, r]));
    const local = new Map();
    const later = [];
    batch.forEach((a, i) => {
      const r = decided.get(i) || { keep: true, same_as: null };
      if (!r.keep) { done.push(a.link); stats.dropped++; return; }
      const ref = r.same_as;
      if (typeof ref === 'string' && /^a:\d+$/.test(ref)) { later.push([a, i, Number(ref.slice(2))]); return; }
      if (ref && byId.has(ref)) {
        const s = byId.get(ref);
        if (s.status === 'rumour') {
          // could confirm or deny the rumour, so it gets a full look
          const g = { art: a, extras: [], target: s }; groups.push(g); local.set(i, g); return;
        }
        if (!s.sources.some((x) => x.link === a.link)) s.sources.push(sourceEntry(a));
        if (!s.image && a.image) s.image = a.image;
        s.last_updated = now;
        done.push(a.link); stats.attached++;
        return;
      }
      const g = { art: a, extras: [] }; groups.push(g); local.set(i, g);
    });
    for (const [a, i, n] of later) {
      const g = local.get(n);
      if (g) { g.extras.push(a); stats.attached++; } else { const ng = { art: a, extras: [] }; groups.push(ng); local.set(i, ng); }
    }
  });
  log(`Quick pass: ${pool.length} headlines → ${groups.length} stories to analyse, ${stats.attached} duplicates grouped, ${stats.dropped} dropped.`);
  return groups;
}

// ---------- 4. Merge into stories ----------
const IMPACT_RANK = { none: 0, low: 1, medium: 2, high: 3 };

export function sanitise(an) {
  const topics = (an.topics || []).filter((t) => TOPICS.includes(t));
  let likelihood = an.likelihood;
  if (an.status === 'confirmed') likelihood = 100;
  else if (an.status === 'news') likelihood = null;
  else if (typeof likelihood === 'number') likelihood = Math.max(1, Math.min(99, Math.round(likelihood)));
  else likelihood = an.status === 'denied' ? 5 : 50;
  const stocks = (an.stocks || [])
    .filter((s) => s && /^[A-Z0-9.\-^=]{1,15}$/i.test(String(s.ticker || '').trim()))
    .slice(0, 5)
    .map((s) => ({
      ticker: String(s.ticker).trim().toUpperCase(),
      name: trim(s.name, 60),
      direction: ['up', 'down', 'mixed'].includes(s.direction) ? s.direction : 'mixed',
      impact: ['low', 'medium', 'high'].includes(s.impact) ? s.impact : 'low',
      reason: trim(s.reason, 200)
    }));
  return {
    status: ['rumour', 'confirmed', 'denied', 'news'].includes(an.status) ? an.status : 'news',
    claim: trim(an.claim, 200),
    summary: trim(an.summary, 1200),
    key_points: (an.key_points || []).map((p) => trim(p, 300)).filter(Boolean).slice(0, 6),
    likelihood,
    likelihood_reason: trim(an.likelihood_reason, 400),
    signals: (an.signals || []).map((s) => trim(s, 80)).filter(Boolean).slice(0, 6),
    topics: topics.length ? topics : ['Other'],
    region: normRegion(an.region),
    overall_impact: IMPACT_RANK[an.overall_impact] !== undefined ? an.overall_impact : 'low',
    importance: Math.max(1, Math.min(10, Math.round(Number(an.importance) || 4))),
    market_take: trim(an.market_take, 240),
    stocks
  };
}

export function mergeBatch(stories, batch, analyses, now = new Date().toISOString()) {
  const byId = new Map(stories.map((s) => [s.id, s]));
  const batchStory = new Map(); // article index -> story id
  // Articles that point at another article in this batch are handled last,
  // so the story they point at already exists whatever order they arrived in.
  const refsBatch = (a) => /^article:\d+$/.test(a.same_story_as || '');
  const sorted = [...analyses].sort((a, b) => (refsBatch(a) - refsBatch(b)) || (a.article_index - b.article_index));
  let added = 0, merged = 0, dropped = 0;

  for (const an of sorted) {
    const art = batch[an.article_index];
    if (!art || batchStory.has(an.article_index)) continue;
    if (!an.keep) { dropped++; continue; }
    const clean = sanitise(an);
    const sourceEntry = { name: art.source, title: art.title, link: art.link, published: art.published, image: art.image || '' };

    let target = null;
    const ref = an.same_story_as;
    if (typeof ref === 'string') {
      const m = ref.match(/^article:(\d+)$/);
      if (m && batchStory.has(Number(m[1]))) target = byId.get(batchStory.get(Number(m[1])));
      else if (byId.has(ref)) target = byId.get(ref);
    }

    if (target) {
      if (!target.sources.some((s) => s.link === art.link)) target.sources.push(sourceEntry);
      for (const src of art.openSources || []) if (!target.sources.some((s) => s.link === src.link)) target.sources.push(src);
      // Status upgrades: a rumour can become confirmed or denied.
      if (clean.status === 'confirmed' || clean.status === 'denied') {
        target.status = clean.status;
        target.likelihood = clean.likelihood;
        target.likelihood_reason = clean.likelihood_reason;
        target.resolved_at = now;
        // a confirmation is new information, so its summary replaces the old one
        if (clean.summary) { target.summary = clean.summary; if (clean.key_points.length) target.key_points = clean.key_points; }
      } else if (target.status === 'rumour' && clean.status === 'rumour') {
        target.likelihood = clean.likelihood; // newest estimate, made knowing there are more outlets
        target.likelihood_reason = clean.likelihood_reason;
      }
      // keep the richest key points
      if (clean.key_points.join(' ').length > (target.key_points || []).join(' ').length * 1.3) target.key_points = clean.key_points;
      target.signals = [...new Set([...clean.signals, ...(target.signals || [])])].slice(0, 8);
      target.topics = [...new Set([...target.topics, ...clean.topics])].filter((t) => t !== 'Other' || target.topics.length === 1);
      if (!target.region || target.region === 'Global') target.region = clean.region;
      if (IMPACT_RANK[clean.overall_impact] > IMPACT_RANK[target.overall_impact]) target.overall_impact = clean.overall_impact;
      if ((clean.importance || 0) > (target.importance || 0)) target.importance = clean.importance;
      if (!target.image && art.image) target.image = art.image;
      if (!target.market_take && clean.market_take) target.market_take = clean.market_take;
      const tickers = new Set(target.stocks.map((s) => s.ticker));
      for (const s of clean.stocks) if (!tickers.has(s.ticker) && target.stocks.length < 6) target.stocks.push(s);
      target.last_updated = now;
      batchStory.set(an.article_index, target.id);
      merged++;
    } else {
      const story = {
        id: idFor(art.link),
        headline: art.title,
        // stories from the architecture and design sites stay in Design (For you only, no briefing)
        section: art.section === 'Design' ? 'Design' : normSection(['Tech', 'Finance', 'World', 'Fashion'].includes(an.section) ? an.section : art.section),
        image: art.image || '',
        image_checked: true,
        ...clean,
        sources: [sourceEntry, ...(art.openSources || []).filter((s) => s.link !== art.link)],
        first_seen: now,
        first_published: art.published,
        last_updated: now
      };
      // a piece from a design site that isn't about architecture or design (a business story on
      // Fast Company, say) goes to the section the AI chose, not to Design
      if (story.section === 'Design' && !(story.topics || []).some((t) => t === 'Architecture' || t === 'Design')) {
        story.section = normSection(['Tech', 'Finance', 'World', 'Fashion'].includes(an.section) ? an.section : 'Tech');
      }
      if (byId.has(story.id)) continue;
      byId.set(story.id, story);
      stories.push(story);
      batchStory.set(an.article_index, story.id);
      added++;
    }
  }
  return { added, merged, dropped, handled: new Set(sorted.map((a) => a.article_index)), storyOf: batchStory };
}

// ---------- 4b. The editor's desk ----------
// Looks at all recent stories together, like a news editor: stories about the same event, or
// stages of one developing story ("board prepares to oust CEO" → "CEO resigns"), become one story
// rewritten with everything known, overtaken versions go, and importance is judged against the day.
const DESK_TOOL = {
  name: 'record_desk',
  description: 'Record which stories to combine and which importance scores to change.',
  input_schema: {
    type: 'object',
    properties: {
      groups: {
        type: 'array',
        description: 'Sets of stories a good newspaper would run as ONE article. Include every set you find; go through the whole list.',
        items: {
          type: 'object',
          properties: {
            ids: { type: 'array', items: { type: 'string' }, description: 'All story ids in the set (2 or more).' },
            lead: { type: 'string', description: 'The id that reflects the latest state of events (e.g. the resignation, not the earlier "prepares to oust").' },
            headline: { type: 'string', description: 'A new headline for the combined story stating the LATEST facts, in your own words, max 90 chars.' },
            importance: { type: 'integer', description: '1-10 for the combined story.' },
          },
          required: ['ids', 'lead', 'headline', 'importance'],
        },
      },
      rescore: {
        type: 'array',
        description: 'Stories (not in a group) whose importance score is clearly wrong for today: overtaken by events, overrated or underrated. Only those that should move by 2 or more.',
        items: { type: 'object', properties: { id: { type: 'string' }, importance: { type: 'integer' } }, required: ['id', 'importance'] },
      },
    },
    required: ['groups', 'rescore'],
  },
};

const DESK_SYSTEM = `You are the news editor of a news app. You get every story from the last three days (id | section | age | outlets | importance | headline — one-line claim).
Combine stories into one when a good newspaper would run them as a single article:
- the same event reported by different outlets, even with different wording or angles (five articles about Samsung's smart glasses launch are one story; two reports of the same shooting are one story);
- stages of one developing story, where a later report overtakes an earlier one ("board prepares to oust the CEO" and "the CEO resigns" and "shares fall after the CEO resigns" are one story; the lead is the latest stage);
- reactions, analysis, explainers, opinion and background pieces about that same event ("who is the executive at the centre of the scandal", "can the CEO survive", "investors worry after the resignation", "senator calls for him to go"): they belong in the main story, not beside it.
Keep apart only pieces that are news in their own right with a different event at their core (another company's IPO, a separate investigation, a separate policy decision), even when they mention the same company.
Do NOT combine stories that only share a topic or a company but are separate news (two different Nvidia deals, two different shootings, a product review and a lawsuit).
Then check the importance scores: a story overtaken by events (its headline is no longer true or no longer the news) gets 2 or less; judge the rest against today's news like a front-page editor.
Go through the whole list carefully. Call record_desk once.`;

const MERGE_TOOL = {
  name: 'record_stories',
  description: 'Record the rewritten combined stories.',
  input_schema: {
    type: 'object',
    properties: {
      stories: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'The story id given after "Story".' },
            claim: { type: 'string', description: 'One neutral sentence with the latest core news, max 140 chars.' },
            summary: { type: 'string', description: 'One coherent story of 5-7 sentences (about 110-170 words) written like a journalist, not an aggregator: lead with the latest and most important fact, then how events unfolded, the concrete details and numbers from all the reports, and why it matters. Never mention "reports" or "articles"; never contradict yourself with overtaken facts (describe them as earlier steps).' },
            key_points: { type: 'array', items: { type: 'string' }, description: '4-6 full-sentence key facts, latest first. Never invent facts.' },
            status: { type: 'string', enum: ['rumour', 'confirmed', 'denied', 'news'], description: 'The status of the latest state of the story.' },
            not_same: { type: 'array', items: { type: 'string' }, description: 'Ids of pieces that are NOT about the same event or developing story (left out of the summary). Empty if all belong.' },
          },
          required: ['id', 'not_same', 'claim', 'summary', 'key_points', 'status'],
        },
      },
    },
    required: ['stories'],
  },
};

export const deskStats = { groups: 0, merged: 0, rescored: 0 };
const DESK_SAME_SYSTEM = 'You are a news editor. For each pair, say same=true if the candidate is about the SAME event as the headline: the same report from another outlet, an earlier or later stage of that developing story (e.g. "board prepares to oust CEO" and "CEO resigns", or "shares fall after CEO resigns"), or a reaction, analysis, explainer or opinion piece about that event. Different news that merely involves the same company, person, industry or theme is NOT the same (e.g. a CEO resignation and a different company\'s IPO, or an AI stock sell-off and an unrelated AI start-up). Call record_same once.';
/** Old story ids mapped to the story they were combined into. */
export function aliasMap(stories) {
  const m = new Map();
  for (const s of stories) for (const id of s.merged_ids || []) m.set(id, s.id);
  return m;
}
/** Points the briefings at the combined stories when a story they named was folded into another. */
export function remapBriefing(briefing, stories) {
  const alias = aliasMap(stories);
  if (!alias.size || !briefing) return 0;
  let n = 0;
  const fix = (o, k) => { if (o && alias.has(o[k])) { o[k] = alias.get(o[k]); n++; } };
  const fixBrief = (b) => {
    if (!b) return;
    fix(b, 'lead_story_id');
    for (const p of b.points || []) fix(p, 'story_id');
    for (const h of b.highlights || []) fix(h, 'story_id');
  };
  const fixEdition = (e) => {
    if (!e) return;
    for (const k of ['top_stories', 'rumour_watch', 'in_brief']) for (const x of e[k] || []) fix(x, 'story_id');
  };
  for (const b of Object.values(briefing.sections || {})) fixBrief(b);
  for (const ed of Object.values(briefing.section_editions || {})) for (const b of Object.values(ed || {})) fixBrief(b);
  for (const e of briefing.editions || []) fixEdition(e);
  return n;
}
/** Each section briefing leads with a story from its own section and gets its own picture: the lead
 *  story's, or another outlet's photo of the same story if a section above already uses that one,
 *  or a picture from the section's own stories. The main briefing gets the top story's picture. */
export function sectionCovers(briefing, stories) {
  const byId = new Map(stories.map((s) => [s.id, s]));
  const used = new Set();
  const good = (u) => u && !BAD_IMAGE.test(u) && !used.has(u);
  // words that tie a headline to a story (common ones like "says" don't count)
  const COMMON = new Set(['says', 'said', 'after', 'over', 'with', 'from', 'than', 'that', 'this', 'into', 'amid', 'will', 'more', 'what', 'when', 'have', 'year', 'first', 'news', 'back', 'about']);
  const words = (t) => new Set((String(t || '').toLowerCase().match(/[a-z0-9]{4,}/g) || []).filter((w) => !COMMON.has(w)));
  const top = briefing.editions?.[0];
  if (top) {
    const lead = byId.get(top.top_stories?.[0]?.story_id);
    const pic = [lead?.image, ...(lead?.sources || []).map((x) => x.image)].find(good);
    if (pic) { top.image = pic; used.add(pic); }
  }
  for (const sec of ['Tech', 'Finance', 'World', 'Fashion']) {
    const b = briefing.sections?.[sec];
    if (!b) continue;
    let lead = byId.get(b.lead_story_id);
    const tw = words(b.title);
    // the lead must be the story the headline is about (the writer once named the Clint Eastwood
    // story under a Trump and Iran headline, so the cover showed and opened the wrong story)
    if (lead && tw.size && ![...words(lead.headline)].some((w) => tw.has(w))) {
      // a story from this section that matches the briefing's headline best
      const dayAgo = new Date(Date.now() - LEAD_HOURS * 3600e3).toISOString();
      const own = stories.filter((s) => normSection(s.section) === sec && newsAt(s) >= dayAgo);
      const pointIds = new Set((b.points || []).map((p) => p.story_id));
      const best = own.map((s) => ({ s, n: [...words(s.headline)].filter((w) => tw.has(w)).length + (pointIds.has(s.id) ? 0.5 : 0) }))
        .sort((x, y) => y.n - x.n || (y.s.importance || 0) - (x.s.importance || 0))[0];
      if (best && best.n >= 1) { b.lead_story_id = best.s.id; lead = best.s; }
    }
    const pics = [lead?.image, ...(lead?.sources || []).map((x) => x.image),
      ...(b.points || []).map((p) => byId.get(p.story_id)).filter((s) => s && normSection(s.section) === sec).flatMap((s) => [s.image, ...(s.sources || []).map((x) => x.image)])];
    const pic = pics.find(good);
    if (pic) { b.image = pic; used.add(pic); } else delete b.image;
  }
}

/** A briefing's lead story always has a picture: its own, or one from its outlets. */
export function leadPictures(briefing, stories) {
  const byId = new Map(stories.map((s) => [s.id, s]));
  const ids = [...Object.values(briefing.sections || {}).map((b) => b?.lead_story_id), ...(briefing.editions?.[0]?.top_stories || []).map((t) => t.story_id)];
  let n = 0;
  for (const id of ids) {
    const s = byId.get(id);
    if (!s || s.image) continue;
    const pic = (s.sources || []).map((x) => x.image).find((u) => u && !BAD_IMAGE.test(u));
    if (pic) { s.image = pic; n++; }
  }
  return n;
}

/** Combines a group into its lead story (sources, stocks, topics, pictures) and returns the members removed. */
export function combineGroup(stories, ids, leadId) {
  const byId = new Map(stories.map((s) => [s.id, s]));
  const members = [...new Set(ids)].map((id) => byId.get(id)).filter(Boolean);
  const lead = byId.get(leadId) || members[0];
  if (!lead || members.length < 2) return null;
  const others = members.filter((m) => m !== lead);
  for (const o of others) {
    for (const src of o.sources || []) if (!lead.sources.some((x) => x.link === src.link)) lead.sources.push(src);
    const tickers = new Set((lead.stocks || []).map((x) => x.ticker));
    for (const st of o.stocks || []) if (!tickers.has(st.ticker) && lead.stocks.length < 6) { lead.stocks.push(st); tickers.add(st.ticker); }
    lead.topics = [...new Set([...(lead.topics || []), ...(o.topics || [])])].filter((t) => t !== 'Other' || lead.topics.length === 1);
    if (IMPACT_RANK[o.overall_impact] > IMPACT_RANK[lead.overall_impact]) lead.overall_impact = o.overall_impact;
    if (!lead.image && o.image) lead.image = o.image;
    if (!lead.market_take && o.market_take) lead.market_take = o.market_take;
    if ((o.first_seen || '') && o.first_seen < (lead.first_seen || '9')) lead.first_seen = o.first_seen;
    // the story is as fresh as its latest development
    if ((o.first_published || '') > (lead.first_published || '')) lead.first_published = o.first_published;
  }
  if (!lead.image) lead.image = (lead.sources || []).map((x) => x.image).find((u) => u && !BAD_IMAGE.test(u)) || '';
  lead.merged_ids = [...new Set([...(lead.merged_ids || []), ...others.map((o) => o.id), ...others.flatMap((o) => o.merged_ids || [])])];
  lead.last_updated = new Date().toISOString();
  return { lead, members, others };
}

const DESK_STOP = new Set('the a an and or of to in on for with at by from as is are was were be been its it this that after over amid into about than more new says say said will would could may might can not no up down out off his her their our your has have had what who why how when where which while ceo chief firm firms company companies report reports reported latest live update updates first last year years week weeks day days today first just also us uk us’s news shares stock stocks market markets deal deals plan plans'.split(' '));
const deskStem = (w) => w.replace(/’s$|'s$/, '').replace(/(ings|ing|ers|er|ed|es|s)$/, '');
function deskTokens(s) {
  const words = `${s.headline || ''} ${s.claim || ''}`.match(/[A-Za-z][A-Za-z0-9’'.-]*|\$?\d[\d.,]*(bn|m|tn|%)?/g) || [];
  // short words count when they're capitals (DC, EU, NHS), not when they're little words
  return new Set(words.filter((w) => w.length > 2 || /^[A-Z]{2}$/.test(w.replace(/\./g, ''))).map((w) => w.toLowerCase().replace(/\./g, '').replace(/[’'-]+$/, ''))
    .filter((w) => w.length > 1 && !DESK_STOP.has(w)).map((w) => (w === 'shot' ? 'shoot' : deskStem(w))));
}

/** Clusters of stories that look related (shared rare words in headline and claim), for the editor to split into stories. */
export function deskCandidates(pool) {
  const toks = pool.map(deskTokens);
  const df = new Map();
  for (const t of toks) for (const w of t) df.set(w, (df.get(w) || 0) + 1);
  const idf = (w) => Math.log(pool.length / (df.get(w) || 1));
  const weight = toks.map((t) => [...t].reduce((n, w) => n + idf(w), 0));
  const parent = pool.map((_, i) => i);
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  for (let i = 0; i < pool.length; i++) for (let j = i + 1; j < pool.length; j++) {
    let shared = 0, n = 0;
    for (const w of toks[i]) if (toks[j].has(w)) { shared += idf(w); n++; }
    if (n >= 2 && shared / Math.max(1, Math.min(weight[i], weight[j])) >= 0.22) parent[find(i)] = find(j);
  }
  const groups = new Map();
  pool.forEach((s, i) => { const k = find(i); (groups.get(k) || groups.set(k, []).get(k)).push(s); });
  return [...groups.values()].filter((g) => g.length > 1).flatMap((g) => chunk(g.sort((a, b) => (a.headline || '').localeCompare(b.headline || '')), 40));
}

// ---------- Arabic ----------
// Every story and briefing also carries an Arabic copy, `ar`: a flat map from the English field's path
// ("headline", "key_points.2", "highlights.1.text") to its Arabic text, plus `src`, a fingerprint of the
// English it was made from. When the English changes (a developing story rewritten), it is made again.
// The app shows the Arabic when the reader has chosen Arabic, and the English for anything missing.
const AR_STORY = ['headline', 'claim', 'summary', 'key_points.*', 'market_take', 'stocks.*.reason'];
const AR_SECTION = ['title', 'notification', 'summary', 'highlights.*.label', 'highlights.*.text', 'points.*.text', 'movers.*.note'];
const AR_EDITION = ['title', 'notification', 'intro', 'top_stories.*.title', 'top_stories.*.summary', 'rumour_watch.*.note', 'in_brief.*.line', 'stocks_to_watch.*.note'];
// The Arabic edition translates the summaries the run has already written (never the news sites again):
// every story of the last few days still in English, newest and most important first. With Haiku it
// costs cents a day; the cap only guards against a runaway backlog.
const AR_PER_RUN = Number(process.env.AR_PER_RUN || 300);

/** The English text of an object at the given paths, as a flat map path -> text. */
export function textFields(obj, paths) {
  const out = {};
  const walk = (o, parts, at) => {
    if (o == null) return;
    if (!parts.length) {
      const t = typeof o === 'string' ? o : (o && typeof o.text === 'string' ? o.text : null);
      if (t && t.trim()) out[at] = t;
      return;
    }
    const [head, ...rest] = parts;
    if (head === '*') { if (Array.isArray(o)) o.forEach((x, i) => walk(x, rest, at ? `${at}.${i}` : String(i))); return; }
    walk(o[head], rest, at ? `${at}.${head}` : head);
  };
  for (const p of paths) walk(obj, p.split('.'), '');
  return out;
}
const fingerprint = (fields) => crypto.createHash('sha1').update(JSON.stringify(fields)).digest('hex').slice(0, 12);

const AR_TOOL = {
  name: 'record_arabic',
  description: 'Record the Arabic translations.',
  input_schema: {
    type: 'object',
    properties: {
      items: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            ar: { type: 'array', items: { type: 'string' }, description: 'The Arabic translation of every text in en, in the same order: exactly as many entries as en has.' },
          },
          required: ['id', 'ar'],
        },
      },
    },
    required: ['items'],
  },
};

/** Translates [{id, fields}] into Arabic, a few per request; returns Map id -> {path: arabic}. */
/** Arabic that reads badly: a word begun in Arabic letters and finished in Latin ones ("سportswear",
 *  "روسia"), or a long text left mostly in English. A one-letter prefix on a Latin name is normal
 *  Arabic (وiOS، بGTA). Such a text counts as not translated and is asked for again. */
export function badArabic(t, allowed = 0) {
  if (typeof t !== 'string') return true;
  let odd = 0;
  for (const m of t.matchAll(/([\u0600-\u06FF]+)([A-Za-z])/g)) {
    if (!/^(?:[وبلفك]|ال|وال|بال|لل|فال|كال)ـ?$/.test(m[1]) && ++odd > allowed) return true;
  }
  const latin = (t.match(/[A-Za-z]/g) || []).length, arabic = (t.match(/[\u0600-\u06FF]/g) || []).length;
  return t.length > 40 && latin > arabic;
}

async function toArabic(jobs, apiKey) {
  // Arabic takes about three times the tokens of English, so each request carries about 2,500
  // characters of English: long briefings are cut into pieces and put back together afterwards.
  const LIMIT = 2500;
  const pieces = [];
  for (const j of jobs) {
    let cur = {}, size = 0, n = 0;
    for (const [k, v] of Object.entries(j.fields)) {
      if (size && size + v.length > LIMIT) { pieces.push({ id: `${j.id}#${n++}`, job: j.id, fields: cur }); cur = {}; size = 0; }
      cur[k] = v; size += v.length;
    }
    if (size) pieces.push({ id: `${j.id}#${n}`, job: j.id, fields: cur });
  }
  const batches = [];
  let cur = [], size = 0;
  for (const p of pieces) {
    const len = Object.values(p.fields).join('').length;
    if (cur.length && size + len > LIMIT) { batches.push(cur); cur = []; size = 0; }
    cur.push(p); size += len;
  }
  if (cur.length) batches.push(cur);
  const got = new Map();   // piece id -> Arabic fields
  let failed = 0;
  // the answer sometimes comes back as JSON inside a string; take it either way
  const obj = (v) => { if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return null; } };
  // the first try must be clean; the retry may keep a long text with a word or two written oddly
  const send = async (batch, allowed = 0) => {
    try {
      const input = await callClaude({
        model: MODEL, max_tokens: 16000,
        system: 'You translate a news app into Modern Standard Arabic, as a professional Arab newsroom (Asharq Al-Awsat, Al Jazeera, BBC Arabic) would write it: natural, concise, neutral. Keep the meaning, numbers and dates exactly. Write well-known names the way Arabic media do (ترامب، أبل، إنفيديا); keep stock tickers, currency codes and product names in Latin letters (AAPL, NVDA, USD, iPhone). Write every word wholly in one alphabet: a name is either fully in Arabic letters (كولومبيا سبورتسوير) or fully in Latin (Columbia Sportswear), never begun in one and finished in the other. Translate every sentence; leave no English sentence. Headlines stay short. For every item, give back its id and the Arabic of each text in en, in the same order and the same number of entries. Call record_arabic once.',
        tools: [AR_TOOL], tool_choice: { type: 'tool', name: 'record_arabic' },
        messages: [{ role: 'user', content: JSON.stringify(batch.map((p) => ({ id: p.id, en: Object.values(p.fields) }))) }],
      }, apiKey);
      for (const raw of obj(input.items) || []) {
        const it = obj(raw);
        const p = batch.find((x) => x.id === it?.id) || (batch.length === 1 ? batch[0] : null);
        // one text alone: whatever came back is its translation, even split into paragraphs
        if (p && batch.length === 1 && Object.keys(p.fields).length === 1 && Array.isArray(obj(it?.ar)) && obj(it.ar).length > 1) it.ar = [obj(it.ar).join('\n\n')];
        const list = obj(it?.ar);
        if (!p || !Array.isArray(list)) continue;
        const keys = Object.keys(p.fields);
        if (list.length !== keys.length) continue;   // out of step: no way to tell which text is which
        const ar = { ...(got.get(p.id) || {}) };
        keys.forEach((k, i) => { if (typeof list[i] === 'string' && list[i].trim() && !badArabic(list[i], allowed)) ar[k] = list[i].trim(); });
        got.set(p.id, ar);
      }
    } catch (e) { if (e.fatal) throw e; failed++; log(`Arabic: ${e.message}`); }
  };
  // translation needs no batch queue: many requests at once keeps a big catch-up to minutes
  // through the batch queue (the daily run) every request goes in one batch, so it takes minutes, not an hour
  const AR_PARALLEL = Number(process.env.AR_PARALLEL || (USE_BATCH ? 10000 : 12));
  await runParallel(batches, AR_PARALLEL, (b) => send(b));
  // anything that came back incomplete gets one more try, one piece per request
  // (each missing text on its own, so a long text split into paragraphs can't put the list out of step)
  const short = pieces.filter((p) => Object.keys(got.get(p.id) || {}).length < Object.keys(p.fields).length);
  const singles = short.flatMap((p) => Object.entries(p.fields).filter(([k]) => !(got.get(p.id) || {})[k])
    .map(([k, v]) => ({ id: `${p.id}~${k}`, piece: p.id, fields: { [k]: v } })));
  if (singles.length) await runParallel(singles.map((x) => [x]), AR_PARALLEL, (b) => send(b, 2));
  for (const x of singles) { const ar = got.get(x.id); if (ar) got.set(x.piece, { ...(got.get(x.piece) || {}), ...ar }); }
  const still = pieces.filter((p) => Object.keys(got.get(p.id) || {}).length < Object.keys(p.fields).length);
  log(`Arabic: ${batches.length + short.length} requests${failed ? `, ${failed} failed` : ''}; ${singles.length} texts retried one by one, ${still.length} still incomplete${still.length ? ` (e.g. missing ${Object.keys(still[0].fields).filter((k) => !(got.get(still[0].id) || {})[k]).slice(0, 4).join(', ')})` : ''}.`);
  const out = new Map();
  for (const j of jobs) {
    const ar = Object.assign({}, ...pieces.filter((p) => p.job === j.id).map((p) => got.get(p.id) || {}));
    // kept when nearly everything came back (better than English); marked to be tried again unless all did
    const n = Object.keys(ar).length, all = Object.keys(j.fields).length;
    if (n >= Math.ceil(all * 0.8)) out.set(j.id, { ar, complete: n >= all });
  }
  return out;
}

/** Translated already: for this very text, with nothing left out. */
const arDone = (ar, src, fields) => ar?.src === src && Object.keys(fields).every((k) => ar[k] && !badArabic(ar[k], 2));

/** Arabic copies of the stories (most important and newest first, AR_PER_RUN a run) and of every briefing. */
export async function arabicEdition(news, briefing, apiKey, max = AR_PER_RUN) {
  const t0 = { ...aiTokens };
  // stories
  const need = news.stories.map((s) => ({ s, fields: textFields(s, AR_STORY) }))
    .map((x) => ({ ...x, src: fingerprint(x.fields) }))
    .filter((x) => Object.keys(x.fields).length && !arDone(x.s.ar, x.src, x.fields))
    .sort((a, b) => newsAt(b.s).slice(0, 10).localeCompare(newsAt(a.s).slice(0, 10)) || (b.s.importance || 0) - (a.s.importance || 0))
    .slice(0, max);
  const done = await toArabic(need.map((x) => ({ id: x.s.id, fields: x.fields })), apiKey);
  for (const x of need) { const r = done.get(x.s.id); if (r) x.s.ar = { ...r.ar, src: r.complete ? x.src : 'retry' }; }
  // briefings: the main editions and every section briefing (the same text is translated once)
  const briefs = [];
  for (const e of (briefing.editions || []).slice(0, 2)) briefs.push({ o: e, paths: AR_EDITION });   // the latest two (older ones are rarely opened)
  for (const b of Object.values(briefing.sections || {})) if (b) briefs.push({ o: b, paths: AR_SECTION });
  for (const ed of Object.values(briefing.section_editions || {})) for (const b of Object.values(ed || {})) if (b) briefs.push({ o: b, paths: AR_SECTION });
  const byFp = new Map();
  for (const x of briefs) { x.fields = textFields(x.o, x.paths); x.src = fingerprint(x.fields); }
  // copies already translated somewhere (sections and section_editions share their text)
  for (const x of briefs) if (arDone(x.o.ar, x.src, x.fields)) byFp.set(x.src, x.o.ar);
  const todo = [];
  for (const x of briefs) if (!byFp.has(x.src) && !todo.some((t) => t.id === x.src) && Object.keys(x.fields).length) todo.push({ id: x.src, fields: x.fields });
  const bdone = await toArabic(todo, apiKey);
  for (const [fp, r] of bdone) byFp.set(fp, { ...r.ar, src: r.complete ? fp : 'retry' });
  let nb = 0;
  for (const x of briefs) { const ar = byFp.get(x.src); if (ar && ar !== x.o.ar) { x.o.ar = ar; nb++; } }
  const missing = news.stories.filter((s) => !s.ar).length;
  const partial = [...done.values(), ...bdone.values()].filter((r) => !r.complete).length;
  const cost = ((aiTokens.in - t0.in) * 0.10 + (aiTokens.out - t0.out) * 0.50 + ((aiTokens.batchIn - t0.batchIn) * 0.10 + (aiTokens.batchOut - t0.batchOut) * 0.50) / 2) / 1e6;
  log(`Arabic: ${done.size} of ${need.length} stories and ${bdone.size} briefings translated${partial ? ` (${partial} with a text or two missing, tried again next run)` : ''}${missing ? `; ${missing} stories still in English only` : ''}; about $${cost.toFixed(3)}.`);
}

const REFRESH_TOOL = {
  name: 'record_updates',
  description: 'Record the updated stories.',
  input_schema: {
    type: 'object',
    properties: {
      stories: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            headline: { type: 'string', description: 'The headline as it stands now, latest development first, max 110 chars. Keep the old one only if nothing important changed.' },
            claim: { type: 'string', description: 'One neutral sentence with the latest core news, max 140 chars.' },
            summary: { type: 'string', description: '5-7 sentences (110-170 words) like a journalist: the latest and most important fact first, then how it unfolded, details and numbers, why it matters. Overtaken facts are earlier steps, never contradictions. Never mention "reports".' },
            key_points: { type: 'array', items: { type: 'string' }, description: '4-6 full-sentence key facts, latest first. Never invent facts.' },
          },
          required: ['id', 'headline', 'claim', 'summary', 'key_points'],
        },
      },
    },
    required: ['stories'],
  },
};

/** Developing stories: when an important story has gained newer reports since it was last written
 *  (a bill "weighed" on Monday is "to be signed" by Thursday), its headline and summary are
 *  rewritten from the newest reports, so the briefings and the app don't show the stale angle. */
export async function refreshDeveloping(stories, apiKey, now = Date.now()) {
  const t = (x) => Date.parse(x || '') || 0;
  const due = stories.filter((s) => {
    if ((s.importance || 0) < 6 || (s.sources || []).length < 3) return false;
    const mark = t(s.rewritten_at) || t(s.first_published) || t(s.first_seen);
    const newer = s.sources.filter((x) => t(x.published) > mark + 3600e3);
    return newer.length >= 2 && Math.max(...newer.map((x) => t(x.published))) > mark + 8 * 3600e3
      && now - Math.max(...newer.map((x) => t(x.published))) < 36 * 3600e3;
  }).sort((a, b) => (b.importance || 0) - (a.importance || 0)).slice(0, 8);
  if (!due.length) return 0;
  let n = 0;
  await runParallel(chunk(due, 4), PARALLEL, async (batch) => {
    const text = batch.map((s) => {
      const latest = [...s.sources].sort((a, b) => t(b.published) - t(a.published)).slice(0, 12)
        .map((x) => `  - ${x.published || ''} | ${x.name || ''}: ${x.title || ''}`).join('\n');
      return `Story ${s.id}\nCurrent headline: ${s.headline}\nCurrent summary: ${s.summary || s.claim || ''}\nKey points: ${(s.key_points || []).map((k) => (typeof k === 'string' ? k : k?.text || '')).join(' ')}\nNewest reports (newest first):\n${latest}`;
    }).join('\n\n');
    try {
      const input = await callClaude({
        model: MODEL, max_tokens: 6000,
        system: 'You are a news editor. Each story below has newer reports than its current write-up. Update each so it leads with where the story stands now, using only facts in the current write-up and the newest report headlines. Call record_updates once.',
        tools: [REFRESH_TOOL], tool_choice: { type: 'tool', name: 'record_updates' },
        messages: [{ role: 'user', content: text }],
      }, apiKey);
      for (const r of input.stories || []) {
        const s = batch.find((x) => x.id === r?.id);
        if (!s || !r.summary || !r.headline) continue;
        if (r.headline.trim() !== s.headline) n++;
        s.headline = trim(r.headline, 140);
        s.summary = trim(r.summary, 1400);
        if (r.claim) s.claim = trim(r.claim, 200);
        const kp = (r.key_points || []).map((p) => trim(p, 300)).filter(Boolean).slice(0, 6);
        if (kp.length) s.key_points = kp;
      }
    } catch (e) { if (e.fatal) throw e; log(`Developing stories: ${e.message}`); }
    const at = new Date(now).toISOString();
    for (const s of batch) s.rewritten_at = at;   // tried: not again until newer reports come in
  });
  log(`Developing stories: ${due.length} rewritten from newer reports, ${n} with a new headline.`);
  return n;
}

export async function editorsDesk(stories, apiKey) {
  // two passes: the second sees the combined stories and catches what the first missed
  for (let pass = 1; pass <= 3; pass++) {
    const n = await deskPass(stories, apiKey, pass);
    if (!n) break;
  }
}

async function deskPass(stories, apiKey, pass) {
  const since = Date.now() - KEEP_DAYS * 86400e3;
  const pool = stories.filter((s) => Date.parse(s.first_published || s.first_seen || 0) > since || Date.parse(s.first_seen || 0) > since);
  if (pool.length < 2) return 0;
  const hours = (s) => Math.max(0, Math.round((Date.now() - Date.parse(s.first_published || s.first_seen)) / 3600e3));
  // all stories in one list (every section: one story can be filed under Tech and World)
  const sorted = [...pool].sort((a, b) => (a.headline || '').localeCompare(b.headline || ''));
  const parts = chunk(sorted, 800);
  const plan = [];
  // first, clusters of stories that look related: the editor splits each into stories
  const clusters = deskCandidates(pool);
  const clusterCalls = [];
  for (let k = 0, cur = []; k < clusters.length; k++) {
    cur.push(clusters[k]);
    if (cur.reduce((n, c) => n + c.length, 0) >= 120 || k === clusters.length - 1) { clusterCalls.push(cur); cur = []; }
  }
  await runParallel(clusterCalls, 3, async (cl) => {
    const text = cl.map((c, n) => `Cluster ${n + 1}:\n` + c.map((s) => `${s.id} | ${s.section} | ${hours(s)}h | ${s.sources?.length || 1} | ${s.importance ?? '?'} | ${(s.headline || '').slice(0, 140)} — ${(s.claim || '').slice(0, 140)}`).join('\n')).join('\n\n');
    try {
      plan.push(await callDirect({
        model: BRIEFING_MODEL, max_tokens: 8000,
        system: DESK_SYSTEM + '\nThe stories come in clusters that look related; split each cluster into the stories a newspaper would run (a cluster can hold several separate stories, or none to combine). Combine only within a cluster.',
        tools: [DESK_TOOL], tool_choice: { type: 'tool', name: 'record_desk' },
        messages: [{ role: 'user', content: text }],
      }, apiKey));
    } catch (e) { if (e.fatal) throw e; log(`Editor's desk (clusters): ${e.message}`); }
  });
  log(`Editor's desk (pass ${pass}): ${clusters.length} clusters of related-looking stories (${clusters.reduce((n, c) => n + c.length, 0)} stories) checked.`);
  // then the whole list, for importance and anything the clusters missed
  await runParallel(parts, 2, async (part) => {
    const list = part.map((s) => `${s.id} | ${s.section} | ${hours(s)}h | ${s.sources?.length || 1} | ${s.importance ?? '?'} | ${(s.headline || s.claim || '').slice(0, 140)} — ${(s.claim || '').slice(0, 140)}`).join('\n');
    try {
      const input = await callDirect({
        model: BRIEFING_MODEL, max_tokens: 16000, system: DESK_SYSTEM,
        tools: [DESK_TOOL], tool_choice: { type: 'tool', name: 'record_desk' },
        messages: [{ role: 'user', content: `Stories:\n${list}` }],
      }, apiKey);
      plan.push(input);
    } catch (e) { if (e.fatal) throw e; log(`Editor's desk: ${e.message}`); }
  });

  // the proposed groups (a story only joins one group)
  const byId0 = new Map(stories.map((s) => [s.id, s]));
  const taken = new Set();
  const proposed = [];
  for (const p of plan) for (const g of p.groups || []) {
    const ids = [...new Set([g.lead, ...(g.ids || [])])].filter((id) => byId0.has(id) && !taken.has(id));
    if (ids.length < 2 || !ids.includes(g.lead)) continue;
    ids.forEach((id) => taken.add(id));
    proposed.push({ ids, lead: g.lead, headline: trim(g.headline, 120), importance: g.importance });
  }

  // every piece is checked against the lead: same event or a stage of the same developing story, or it stays apart
  const pairs = [];
  proposed.forEach((g, gi) => g.ids.forEach((id) => {
    if (id === g.lead) return;
    const a = byId0.get(g.lead), b = byId0.get(id);
    pairs.push({ id: `${gi}:${id}`, headline: `${a.headline} — ${a.claim || ''}`, candidate: `${b.headline} — ${b.claim || ''}`, outlet: b.section });
  }));
  const ok = pairs.length ? await confirmSame(pairs, apiKey, DESK_SAME_SYSTEM) : new Set();
  let rejected = 0;
  proposed.forEach((g, gi) => {
    const keep = g.ids.filter((id) => id === g.lead || ok.has(`${gi}:${id}`));
    rejected += g.ids.length - keep.length;
    // a very big group is suspicious: keep the lead and the pieces with the most outlets
    g.ids = keep.length > 15 ? [g.lead, ...keep.filter((id) => id !== g.lead).sort((x, y) => (byId0.get(y).sources?.length || 0) - (byId0.get(x).sources?.length || 0)).slice(0, 14)] : keep;
  });
  for (let k = proposed.length - 1; k >= 0; k--) if (proposed[k].ids.length < 2) proposed.splice(k, 1);
  if (rejected) log(`Editor's desk: ${rejected} pieces kept apart after the same-story check.`);

  // a journalist writes each group as one story, and leaves out any part that isn't the same story
  const written = new Map();
  await runParallel(chunk(proposed, 6), PARALLEL, async (batch) => {
    const text = batch.map((g) => `Story ${g.lead} — proposed headline: ${g.headline}\n` + g.ids.map((id) => byId0.get(id))
      .sort((a, b) => (a.first_published || a.first_seen || '').localeCompare(b.first_published || b.first_seen || ''))
      .map((m) => `• [${m.id}] ${m.first_published || m.first_seen || ''} | ${m.headline}\n  ${m.summary || m.claim || ''}\n  ${(m.key_points || []).map((k) => (typeof k === 'string' ? k : k?.text || '')).join(' ')}`).join('\n')).join('\n\n');
    try {
      const input = await callClaude({
        model: MODEL, max_tokens: 7000,
        system: 'You are a news journalist. Each story below was reported in several pieces (oldest first, each with its [id]). First check every piece: list in not_same the ids of any piece that is NOT about the same event or developing story as the rest, and leave those out completely. Then write the rest as ONE coherent story with the latest facts first. Call record_stories once.',
        tools: [MERGE_TOOL], tool_choice: { type: 'tool', name: 'record_stories' },
        messages: [{ role: 'user', content: text }],
      }, apiKey);
      for (const r of input.stories || []) if (r?.id) written.set(r.id, r);
    } catch (e) { if (e.fatal) throw e; log(`Combined story rewrite: ${e.message}`); }
  });

  const combined = [];
  const removed = new Set();
  const used = new Set();
  let leftOut = 0;
  for (const g of proposed) {
    const r = written.get(g.lead);
    if (!r?.summary) continue;   // not rewritten: leave the stories as they are
    const out = new Set((r.not_same || []).filter((id) => id !== g.lead));
    const ids = g.ids.filter((id) => !out.has(id));
    leftOut += g.ids.length - ids.length;
    const res = combineGroup(stories, ids, g.lead);
    if (!res) continue;
    res.members.forEach((m) => used.add(m.id));
    res.others.forEach((o) => removed.add(o.id));
    const s = res.lead;
    s.headline = g.headline || s.headline;
    s.rewritten_at = new Date().toISOString();
    s.importance = Math.max(1, Math.min(10, Math.round(Number(g.importance) || s.importance || 5)));
    s.summary = trim(r.summary, 1400);
    if (r.claim) s.claim = trim(r.claim, 200);
    const kp = (r.key_points || []).map((p) => trim(p, 300)).filter(Boolean).slice(0, 6);
    if (kp.length) s.key_points = kp;
    if (['rumour', 'confirmed', 'denied', 'news'].includes(r.status)) {
      if (s.status === 'rumour' && r.status !== 'rumour') { s.resolved_at = new Date().toISOString(); if (r.status === 'confirmed') s.likelihood = 100; else if (r.status === 'news') s.likelihood = null; }
      s.status = r.status;
    }
    combined.push(s);
  }
  const before = stories.length;
  for (let k = stories.length - 1; k >= 0; k--) if (removed.has(stories[k].id)) stories.splice(k, 1);

  // importance changes
  const byId = new Map(stories.map((s) => [s.id, s]));
  for (const p of plan) for (const r of p.rescore || []) {
    const s = byId.get(r.id);
    if (!s || used.has(r.id)) continue;
    const v = Math.max(1, Math.min(10, Math.round(Number(r.importance))));
    if (v && v !== s.importance) { s.importance = v; deskStats.rescored++; }
  }
  if (leftOut) log(`Editor's desk: ${leftOut} pieces left out of combined stories (not the same story).`);
  deskStats.groups += combined.length; deskStats.merged += before - stories.length;
  log(`Editor's desk (pass ${pass}): ${combined.length} stories combined from ${combined.length + before - stories.length} (${before - stories.length} folded in), ${deskStats.rescored} importance scores changed.`);
  return combined.length;
}

// ---------- 5. Daily briefing ----------
const BRIEFING_TOOL = {
  name: 'record_briefing',
  description: 'Record the briefing.',
  input_schema: {
    type: 'object',
    properties: {
      title: { type: 'string', description: 'A punchy front-page headline for this briefing, max 70 chars, naming the biggest story.' },
      notification: { type: 'string', description: 'A catchy one-line teaser of the biggest story for a phone notification, max 110 characters, in your own words, no emoji, no clickbait: make the reader want to open the app.' },
      intro: { type: 'string', description: 'A proper overview of the main events of this period, like the front page of a newspaper: 2-3 short paragraphs separated by a blank line (about 150-220 words), covering the biggest stories, what they mean and how they connect. Your own words; never invent facts.' },
      top_stories: {
        type: 'array', description: 'The 5-7 most important stories, most important first.',
        items: { type: 'object', properties: {
          story_id: { type: 'string' },
          title: { type: 'string', description: 'Short headline in your own words, max 80 chars.' },
          summary: { type: 'string', description: '2-3 sentences: what happened and why it matters.' }
        }, required: ['story_id', 'title', 'summary'] }
      },
      rumour_watch: {
        type: 'array', description: 'Up to 4 of the most interesting open rumours.',
        items: { type: 'object', properties: {
          story_id: { type: 'string' },
          note: { type: 'string', description: 'One sentence on the rumour and why it is or is not credible.' }
        }, required: ['story_id', 'note'] }
      },
      stocks_to_watch: {
        type: 'array', description: 'Up to 6 stocks most affected by this period’s news.',
        items: { type: 'object', properties: {
          ticker: { type: 'string' }, name: { type: 'string' },
          direction: { type: 'string', enum: ['up', 'down', 'mixed'] },
          note: { type: 'string', description: 'One short sentence on why.' }
        }, required: ['ticker', 'name', 'direction', 'note'] }
      },
      in_brief: {
        type: 'array', description: '5-8 other notable stories, one line each.',
        items: { type: 'object', properties: {
          story_id: { type: 'string' },
          line: { type: 'string', description: 'One sentence, max 140 chars.' }
        }, required: ['story_id', 'line'] }
      }
    },
    required: ['title', 'notification', 'intro', 'top_stories', 'rumour_watch', 'stocks_to_watch', 'in_brief']
  }
};

const londonHour = (d = new Date()) => Number(new Intl.DateTimeFormat('en-GB', { hour: 'numeric', hourCycle: 'h23', timeZone: 'Europe/London' }).format(d));

// ---------- The editor-in-chief ----------
// Over everyone else, once a run: looks at what Google News leads with in the UK and the US right
// now, at what Scout led with on the last few days, and at the stories we have. It re-rates how
// important stories are by what's NEW today (a long-running story piles up outlets day after day,
// which is not the same as being today's news), moves a story filed in the wrong section, and
// picks the front page for the morning briefing.
const PULSE_FEEDS = [
  { name: 'Google News UK', section: 'World', region: 'UK', url: 'https://news.google.com/rss?hl=en-GB&gl=GB&ceid=GB:en' },
  { name: 'Google News US', section: 'World', region: 'US', url: 'https://news.google.com/rss?hl=en-US&gl=US&ceid=US:en' },
  { name: 'Google News UK business', section: 'Finance', region: 'UK', url: 'https://news.google.com/rss/headlines/section/topic/BUSINESS?hl=en-GB&gl=GB&ceid=GB:en' },
  { name: 'Google News US technology', section: 'Tech', region: 'US', url: 'https://news.google.com/rss/headlines/section/topic/TECHNOLOGY?hl=en-US&gl=US&ceid=US:en' }
];
const FRONT_SECTIONS = new Set(['Tech', 'Finance', 'World']);

/** What everyone is reading about right now: the Google News front pages' headlines. */
export async function newsPulse() {
  const out = [];
  const seenTitles = new Set();
  const lists = await Promise.allSettled(PULSE_FEEDS.map((f) => fetchFeed({ ...f, url: f.url })));
  lists.forEach((r, i) => {
    if (r.status !== 'fulfilled') { log(`${PULSE_FEEDS[i].name} (front page): failed`); return; }
    for (const a of r.value.slice(0, 25)) {
      const key = a.title.toLowerCase().slice(0, 60);
      if (seenTitles.has(key)) continue;
      seenTitles.add(key);
      out.push({ where: PULSE_FEEDS[i].name, title: a.title, source: a.source, link: a.link, section: PULSE_FEEDS[i].section, region: PULSE_FEEDS[i].region, published: a.published });
    }
  });
  return out.slice(0, 80);
}

const pulseWords = (t) => new Set((String(t || '').toLowerCase().match(/[a-z0-9]{4,}/g) || []).filter((w) => !STOP_EIC.has(w)));
const STOP_EIC = new Set(['after', 'about', 'with', 'from', 'that', 'this', 'what', 'will', 'says', 'said', 'over', 'into', 'their', 'have', 'more', 'than', 'amid', 'news', 'live', 'updates', 'latest', 'could', 'would', 'year', 'first']);

/** What Scout led with on the last few days (newest first). */
function pastFronts(briefing, stories) {
  const byId = new Map(stories.map((s) => [s.id, s]));
  return (briefing.editions || []).slice(0, 4).map((e) => {
    const tops = (e.top_stories || []).slice(0, 5).map((t) => t.title || byId.get(t.story_id)?.headline).filter(Boolean);
    return `${(e.generated || '').slice(0, 10)} ${e.edition || ''}: "${e.title}"\n   front page: ${tops.join(' / ')}`;
  }).join('\n') || '(none yet)';
}

const EIC_TOOL = {
  name: 'record_front_page',
  description: "The editor-in-chief's decisions for this morning.",
  input_schema: {
    type: 'object',
    properties: {
      front_page: { type: 'array', items: { type: 'string' }, description: "Story ids for today's front page, most important first, 6 to 8: the biggest NEW events of the last 24 hours across tech, business and markets, and the world. No more than two on the same subject." },
      importance: {
        type: 'array',
        description: 'Stories whose importance (1-10) should change, up to 40. 10 = the day\'s defining event; 8-9 = a front-page story everyone is talking about; 6-7 = notable; lower = routine. A story that led on earlier days with no big new development today comes down; a big new event that the Google News front pages lead with goes up.',
        items: { type: 'object', properties: { story_id: { type: 'string' }, importance: { type: 'integer' } }, required: ['story_id', 'importance'] }
      },
      section_fixes: {
        type: 'array',
        description: 'Stories filed in the wrong section, up to 10 (e.g. a nationwide flight ground stop filed under Finance belongs in World).',
        items: { type: 'object', properties: { story_id: { type: 'string' }, section: { type: 'string', enum: ['Tech', 'Finance', 'World'] } }, required: ['story_id', 'section'] }
      },
      missing: {
        type: 'array',
        description: 'Big events on the Google News front pages that none of our stories covers, up to 6, most important first: the number of the Google News headline and a short description. These get written up and added straight away.',
        items: { type: 'object', properties: { headline: { type: 'integer', description: 'The [number] of the Google News headline.' }, what: { type: 'string' } }, required: ['headline', 'what'] }
      }
    },
    required: ['front_page', 'importance', 'section_fixes', 'missing']
  }
};

const EIC_SYSTEM = `You are the editor-in-chief of Scout, a news app for busy readers in the UK and the US covering tech, business and markets, and world news. Your section editors have filed and combined today's stories; you see the bigger picture and decide what today's news really is.
Weigh every story on five things, together:
1. NEWNESS. What happened in the last 24 hours matters most. A story that has run for days collects hundreds of outlets; that pile is not today's importance. If it led on earlier days and nothing big happened in it today, it moves down (it can stay on the front page if it is still major). A genuinely big new development in a running story (a resignation, a verdict, an escalation) is new news.
2. HOW WIDELY IT IS REPORTED TODAY. Outlets in the last 24 hours, and above all how many top-tier newsrooms (Reuters, AP, BBC, Bloomberg, FT, WSJ, NYT…) carry it independently. Many outlets copying one report is still one report.
3. WHAT EVERYONE IS READING. The Google News front pages (UK, US, business, technology) show it; a story that several of them lead with is front-page news for us too, whatever section it was filed in.
4. WHERE AND HOW MANY PEOPLE. Readers are mostly in the US and the UK, then Europe and Asia. Something affecting millions (nationwide disruptions to flights, power, telecoms or cloud services, disasters, wars and escalations, elections, major court rulings) outranks something affecting a few.
5. IMPACT ON THE WORLD AND THE MARKETS. Moves in oil, rates, currencies, the biggest companies or the whole market, new laws and regulation, and decisions by governments and central banks.
Then build the front page: the single most important story first; no more than two stories on the same subject; a mix of world, business and tech when the news allows. Before you finish, check the Google News front pages line by line: every big event there that one of our stories covers must be on our front page or rated 8+. List in "missing" any big event there that none of our stories covers.
Only use story ids from the list. Call record_front_page once.`;

/** Writes up big events the editor-in-chief found on the Google News front pages and we had missed. */
async function catchUp(stories, items, apiKey) {
  const arts = items.filter((p) => p.link).map((p) => ({
    title: p.title, link: p.link, source: p.source, section: normSection(p.section), region: normRegion(p.region),
    published: p.published || new Date().toISOString(), snippet: '', image: ''
  }));
  if (!arts.length) return 0;
  try {
    await readArticles(arts);
    await addOpenCoverage(arts, 'missed', apiKey);
    const recent = [...stories].sort((a, b) => (b.last_updated || '').localeCompare(a.last_updated || '')).slice(0, 60);
    const analyses = await analyseBatch(arts, recent, apiKey);
    const r = mergeBatch(stories, arts, analyses);
    log(`Editor-in-chief: ${r.added} missed stories written up, ${r.merged} added to stories we had.`);
    return r.added + r.merged;
  } catch (e) {
    if (e.fatal) throw e;
    log(`Catching up on missed stories failed: ${e.message}`);
    return 0;
  }
}

/** When a story last had news: its newest report (not when we last touched it, which also moves
 *  when a picture or a paywalled page is refreshed). Briefings only lead with news from the last 24 hours. */
export const newsAt = (s) => (s.sources || []).reduce((m, x) => ((x.published || '') > m ? x.published : m), s.first_published || s.first_seen || '');
const LEAD_HOURS = 24;

export async function editorInChief(stories, briefing, apiKey, now = new Date(), opts = {}) {
  const since = new Date(now.getTime() - 30 * 3600e3).toISOString();
  const pub = (s) => s.first_published || s.first_seen || '';
  const recent = stories.filter((s) => FRONT_SECTIONS.has(normSection(s.section)) && newsAt(s) >= since);
  if (recent.length < 5) return null;
  let pulse = [];
  try { pulse = await newsPulse(); } catch (e) { log(`Google News front pages failed: ${e.message}`); }
  // the most important stories, the most covered ones, and any that match a Google News headline
  const byImportance = [...recent].sort((a, b) => (b.importance || 0) - (a.importance || 0) || (b.sources?.length || 0) - (a.sources?.length || 0));
  const pick = new Map(byImportance.slice(0, 60).map((s) => [s.id, s]));
  // how widely each story is covered today: outlets in the last 24 hours, and the top-tier ones
  const day = new Date(now.getTime() - 24 * 3600e3).toISOString();
  const fresh = (s) => (s.sources || []).filter((x) => (x.published || '') >= day);
  const tier1 = (list) => new Set(list.filter((x) => TIER1.test(x.name || '')).map((x) => String(x.name).replace(/ (World|Business|Markets|Technology|Politics|US|UK).*$/i, ''))).size;
  for (const s of [...recent].sort((a, b) => fresh(b).length - fresh(a).length).slice(0, 25)) if (pick.size < 110) pick.set(s.id, s);
  // which Google News front-page headlines each story matches
  const onFront = new Map();
  for (const p of pulse) {
    const pw = pulseWords(p.title);
    const best = recent.map((s) => ({ s, n: [...pulseWords(s.headline || s.claim)].filter((w) => pw.has(w)).length }))
      .filter((x) => x.n >= 2).sort((a, b) => b.n - a.n || (b.s.sources?.length || 0) - (a.s.sources?.length || 0))[0];
    if (!best) continue;
    onFront.set(best.s.id, (onFront.get(best.s.id) || 0) + 1);
    if (pick.size < 120) pick.set(best.s.id, best.s);
  }
  const pool = [...pick.values()];
  const ids = new Set(pool.map((s) => s.id));
  const list = pool.map((s) => `${s.id} | ${normSection(s.section)} | ${s.region || 'Global'} | importance ${s.importance ?? '?'} | impact ${s.overall_impact || 'none'} | ${s.sources?.length || 1} outlets (${fresh(s).length} in 24h, ${tier1(s.sources || [])} top-tier) | Google News front pages: ${onFront.get(s.id) || 0} | first reported ${pub(s).slice(0, 16)} | latest report ${newsAt(s).slice(0, 16)} | ${s.headline || s.claim}\n   ${trim(s.summary, 300)}`).join('\n');
  const pulseText = pulse.length ? pulse.map((p, i) => `[${i}] (${p.where}) ${p.title} (${p.source})`).join('\n') : '(unavailable this run)';
  const x = await callClaude({
    model: BRIEFING_MODEL, max_tokens: 3000,
    system: EIC_SYSTEM,
    tools: [EIC_TOOL], tool_choice: { type: 'tool', name: 'record_front_page' },
    messages: [{ role: 'user', content: `It is ${now.toISOString().slice(0, 16)} UTC.\n\nWhat Scout led with on earlier days:\n${pastFronts(briefing, stories)}\n\nGoogle News front pages right now:\n${pulseText}\n\nOur stories from the last 30 hours (id | section | where | importance | market impact | outlets (in the last 24h, top-tier) | Google News front pages leading with it | first seen | updated | headline, then summary):\n${list}` }]
  }, apiKey);
  let changed = 0, moved = 0;
  const byId = new Map(stories.map((s) => [s.id, s]));
  for (const c of x.importance || []) {
    const s = ids.has(c.story_id) && byId.get(c.story_id);
    const v = Math.max(1, Math.min(10, Math.round(Number(c.importance))));
    if (s && Number.isFinite(v) && s.importance !== v) { s.importance = v; changed++; }
  }
  for (const f of x.section_fixes || []) {
    const s = ids.has(f.story_id) && byId.get(f.story_id);
    if (s && FRONT_SECTIONS.has(f.section) && s.section !== f.section) { s.section = f.section; moved++; }
  }
  let front = [...new Set((x.front_page || []).filter((id) => ids.has(id)))].slice(0, 8);
  // the lead must be news from the last 24 hours: a staler pick moves down
  const dayAgo = new Date(now.getTime() - LEAD_HOURS * 3600e3).toISOString();
  const firstFresh = front.findIndex((id) => newsAt(byId.get(id)) >= dayAgo);
  if (firstFresh > 0) front = [front[firstFresh], ...front.filter((_, i) => i !== firstFresh)];
  // the front page goes to the top of the order, in the editor-in-chief's order
  front.forEach((id, i) => { const s = byId.get(id); if (s) s.importance = Math.max(s.importance || 0, i === 0 ? 10 : i < 3 ? 9 : 8); });
  const missing = (x.missing || []).filter((m) => pulse[m.headline]).slice(0, 6);
  briefing.front = { generated: now.toISOString(), story_ids: front, missing: missing.map((m) => trim(m.what, 160)), pulse: pulse.length };
  log(`Editor-in-chief: front page of ${front.length}, ${changed} importance scores changed, ${moved} stories moved section; ${pulse.length} Google News headlines read${missing.length ? `; not covered yet: ${missing.map((m) => m.what).slice(0, 6).join('; ')}` : ''}.`);
  // big news we haven't got: written up now, then the front page is looked at again with it
  if (missing.length && !opts.second) {
    const added = await catchUp(stories, missing.map((m) => pulse[m.headline]), apiKey);
    if (added) return editorInChief(stories, briefing, apiKey, now, { second: true });
  }
  return front;
}

export async function makeBriefing(stories, apiKey, now = new Date(), front = [], previous = '') {
  const edition = londonHour(now) < 12 ? 'Morning' : 'Evening';
  const since = new Date(now.getTime() - 16 * 3600e3).toISOString();
  const pub = (s) => s.first_published || s.first_seen || '';
  const score = (s) => (s.importance || 0) * 3 + Math.min(s.sources?.length || 1, 20) + (IMPACT_RANK[s.overall_impact] || 0) * 2 + (s.status === 'confirmed' ? 2 : 0);
  // the front page: tech, business and markets, and the world (the editor-in-chief's picks first)
  const byId = new Map(stories.map((s) => [s.id, s]));
  const dayAgo = new Date(now.getTime() - LEAD_HOURS * 3600e3).toISOString();
  const chosen = front.map((id) => byId.get(id)).filter((s) => s && newsAt(s) >= dayAgo);
  const pool = [...chosen, ...stories.filter((s) => FRONT_SECTIONS.has(normSection(s.section)) && !front.includes(s.id))
    .filter((s) => newsAt(s) >= since)
    .sort((a, b) => score(b) - score(a))]
    .slice(0, 90);
  if (pool.length < 3) { log('Not enough recent stories for a briefing yet.'); return null; }

  const list = pool.map((s) => `${front.includes(s.id) ? 'FRONT ' + (front.indexOf(s.id) + 1) + ' | ' : ''}${s.id} | ${s.status}${s.likelihood != null && s.status === 'rumour' ? ' ' + s.likelihood + '%' : ''} | ${s.sources.length} outlet(s) | impact ${s.overall_impact} | ${s.section} | latest report ${newsAt(s).slice(0, 16)} | ${s.headline || s.claim}\n   ${s.summary}${(s.stocks || []).length ? '\n   Stocks: ' + s.stocks.map((k) => `${k.ticker} ${k.direction}`).join(', ') : ''}`).join('\n');

  const input = await callClaude({
    model: BRIEFING_MODEL,
    max_tokens: 4000,
    system: `You are the front-page editor of Scout, a news app for busy readers in the UK and the US. Write the ${edition.toLowerCase()} briefing: the day's biggest news across the world, business and markets, and tech, over the last 24 hours. The editor-in-chief has chosen the front page (the stories marked FRONT, in order): lead with the first and keep their order for top_stories unless two are the same event. The title names today's main news; when one story has led for days, say what is new in it, and give the other big events of the day their place too. Use only story ids from the list. Be neutral, clear, British English, in your own words. Call record_briefing once.`,
    tools: [BRIEFING_TOOL],
    tool_choice: { type: 'tool', name: 'record_briefing' },
    messages: [{ role: 'user', content: `${previous ? `What Scout led with on earlier days (don't repeat yourself):\n${previous}\n\n` : ''}Stories (id | status | outlets | impact | section | headline, then summary; FRONT = on the editor-in-chief's front page):\n${list}` }]
  }, apiKey);

  const ids = new Set(pool.map((s) => s.id));
  const okId = (x) => x && ids.has(x.story_id);
  return {
    id: idFor(now.toISOString()),
    edition,
    generated: now.toISOString(),
    covers_from: since,
    story_count: pool.length,
    title: trim(input.title, 100),
    notification: trim(input.notification, 140),
    intro: trimKeepParas(input.intro, 2000),
    top_stories: (input.top_stories || []).filter(okId).slice(0, 7).map((x) => ({ story_id: x.story_id, title: trim(x.title, 120), summary: trim(x.summary, 500) })),
    rumour_watch: (input.rumour_watch || []).filter(okId).slice(0, 4).map((x) => ({ story_id: x.story_id, note: trim(x.note, 300) })),
    stocks_to_watch: (input.stocks_to_watch || []).filter((x) => /^[A-Z0-9.\-^=]{1,15}$/i.test(x.ticker || '')).slice(0, 6).map((x) => ({
      ticker: x.ticker.toUpperCase(), name: trim(x.name, 60), direction: ['up', 'down', 'mixed'].includes(x.direction) ? x.direction : 'mixed', note: trim(x.note, 200)
    })),
    in_brief: (input.in_brief || []).filter(okId).slice(0, 8).map((x) => ({ story_id: x.story_id, line: trim(x.line, 200) }))
  };
}

function shouldMakeBriefing(briefing) {
  const mode = (process.env.MAKE_BRIEFING || 'auto').toLowerCase();
  if (mode === 'yes' || mode === 'true') return true;
  if (mode === 'no' || mode === 'false') return false;
  if (process.env.GITHUB_EVENT_NAME === 'schedule') return true;
  const last = briefing.editions?.[0];
  if (!last) return true;
  // The morning run (from 5:45 Riyadh, 2:45 UTC) always writes the day's Morning briefing, even when
  // a manual run made one late the evening before.
  const now = new Date();
  const morning = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 2, 30);
  if (now.getTime() >= morning && now.getUTCHours() < 12 && new Date(last.generated).getTime() < morning) return true;
  // On a manual refresh: make one if the latest is old.
  return Date.now() - new Date(last.generated).getTime() > 8 * 3600e3;
}

// ---------- Upgrade older stories ----------
// Stories saved by earlier versions have no picture, key points or write-up.
// Each run fills in a batch of the most recent ones.
export async function upgradeOld(stories, apiKey) {
  const cutoff = new Date(Date.now() - 48 * 3600e3).toISOString();
  const pub = (s) => s.first_published || s.first_seen || '';
  const needWriteUp = stories
    .filter((s) => !(s.key_points || []).length && !s.upgrade_tried && pub(s) >= cutoff)
    .sort((a, b) => pub(b).localeCompare(pub(a)))
    .slice(0, UPGRADE_MAX);
  const needImage = stories.filter((s) => !s.image && !s.image_checked && !needWriteUp.includes(s)).slice(0, 60);
  if (!needWriteUp.length && !needImage.length) return;

  // pictures only
  for (let i = 0; i < needImage.length; i += 8) {
    await Promise.all(needImage.slice(i, i + 8).map(async (s) => {
      const { image } = await fetchArticle(s.sources?.[0]?.link || '');
      if (image) s.image = image;
      s.image_checked = true;
    }));
  }

  // pictures + AI write-ups
  const arts = needWriteUp.map((s) => {
    const src = s.sources?.[0] || {};
    return { story: s, title: s.headline || src.title || s.claim, link: src.link || '', source: src.name || '', published: pub(s), snippet: s.summary || '' };
  });
  await readArticles(arts);
  let done = 0;
  await Promise.all(chunk(arts, BATCH_SIZE).map(async (batch) => {
    try {
      const analyses = await analyseBatch(batch, [], apiKey);
      for (const an of analyses) {
        const a = batch[an.article_index];
        if (!a) continue;
        const s = a.story;
        const c = sanitise(an);
        if (c.summary) s.summary = c.summary;
        if (c.key_points.length) s.key_points = c.key_points;
        if (!s.market_take && c.market_take) s.market_take = c.market_take;
        if (!(s.stocks || []).length && c.stocks.length) s.stocks = c.stocks;
        if (!s.image && a.image) s.image = a.image;
        done++;
      }
    } catch (e) {
      if (e.fatal) throw e;
      log(`Upgrade batch skipped: ${e.message}`);
    }
    batch.forEach((a) => { a.story.upgrade_tried = true; a.story.image_checked = true; });
  }));
  log(`Upgraded ${done} older stories with key points; checked ${needImage.length} for pictures.`);
}

// ---------- Fair mix: share each run between sections and outlets ----------
/** The established outlets Scout leans on: their stories come first when picking what to analyse. */
export const TIER1 = /^(the )?(reuters|associated press|ap news|ap\b|bloomberg|financial times|ft\b|wall street journal|wsj|economist|new york times|washington post|times\b|sunday times|telegraph|bbc|cnn|forbes|guardian|politico|axios|wwd|business of fashion|vogue business|nikkei|financial news|barron)/i;
const tierFirst = (list) => [...list.filter((g) => TIER1.test(g.art.source || '')), ...list.filter((g) => !TIER1.test(g.art.source || ''))];

export function pickFair(groups, max) {
  if (groups.length <= max) return groups;
  const bySection = {};
  for (const g of groups) (bySection[g.art.section] ||= []).push(g);
  // within a section, take regions in turn (the US most often, then the UK, then Europe and Asia),
  // and within a region outlets in turn (newest first from each)
  const turns = (list, key) => {
    const by = new Map();
    for (const g of list) { const k = key(g); if (!by.has(k)) by.set(k, []); by.get(k).push(g); }
    const queues = [...by.values()];
    const out = [];
    while (queues.some((q) => q.length)) for (const q of queues) if (q.length) out.push(q.shift());
    return out;
  };
  const roundRobin = (list) => weightedTurns(list, (g) => g.art.region || 'Global', (l) => tierFirst(turns(l, (g) => g.art.source)));
  const ordered = Object.fromEntries(Object.entries(bySection).map(([k, v]) => [k, roundRobin(v)]));
  const picked = [];
  for (const [sec, share] of Object.entries(SECTION_SHARE)) picked.push(...(ordered[sec] || []).splice(0, Math.round(max * share)));
  // spare places (when a section has fewer new stories than its share) go to the other sections in turn
  const queues = Object.values(ordered).filter((q) => q.length);
  const rest = [];
  while (queues.some((q) => q.length)) for (const q of queues) if (q.length) rest.push(q.shift());
  return [...picked, ...rest].slice(0, max);
}

// ---------- Pictures from other outlets covering the same story ----------
// Many sites (Bloomberg, FT, WSJ, Reuters via Google News…) don't share a
// picture. For those we look for the SAME story at other news outlets (via
// Bing News and the free GDELT news index) and use that article's picture,
// credited to the outlet. An AI check makes sure the other article is about
// the same specific event; if nothing matches, the story keeps its coloured
// box with the outlet's name rather than showing a wrong picture.
const UA = BROWSER;
const BAD_IMAGE = /logo|placeholder|default[-_.]|fallback|sprite|icon|avatar|blank|1x1|pixel|og-default|share-default|social-default/i;
const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };

async function getText(url, ms = 9000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: UA });
    return res.ok ? await res.text() : '';
  } catch { return ''; } finally { clearTimeout(t); }
}
const xmlText = (block, tag) => {
  const m = block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i'));
  return m ? decodeXml(m[1].replace(/^<!\[CDATA\[|\]\]>$/g, '')).trim() : '';
};
const decodeXml = (t) => t.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, '&');

// Bing News search (RSS): other outlets' articles with their thumbnails.
async function bingNews(query) {
  const xml = await getText(`https://www.bing.com/news/search?q=${encodeURIComponent(query)}&format=rss&setlang=en-GB`);
  return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)].slice(0, 10).map(([, it]) => {
    let link = xmlText(it, 'link');
    const real = link.match(/[?&]url=([^&]+)/i);
    if (real) { try { link = decodeURIComponent(real[1]); } catch { /* keep */ } }
    let img = xmlText(it, 'News:Image');
    return { title: xmlText(it, 'title'), outlet: xmlText(it, 'News:Source') || hostOf(link), link, image: img };
  }).filter((c) => c.title && c.link);
}

// Google News search: shows each article with the publisher's own thumbnail,
// even for sites that block us from opening the article (Reuters, FT, Bloomberg,
// WSJ, NYT…). We only use it when the result's headline matches ours.
const words = (t) => new Set(String(t || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter((w) => w.length > 2));
export function sameHeadline(a, b) {
  const A = words(a); const B = words(b);
  if (!A.size || !B.size) return false;
  let both = 0; for (const w of A) if (B.has(w)) both++;
  return both / Math.min(A.size, B.size) >= 0.8 || both / new Set([...A, ...B]).size >= 0.6;
}
export function parseGoogleNewsPage(html) {
  const out = [];
  for (const [block] of html.matchAll(/<article\b[\s\S]*?<\/article>/gi)) {
    const titles = [...block.matchAll(/<a\b[^>]*>([^<]{15,300})<\/a>/gi)].map((m) => m[1].trim());
    const title = titles.sort((x, y) => y.length - x.length)[0] || '';
    const imgs = [...block.matchAll(/<img\b[^>]*>/gi)].map((m) => m[0]).filter((t) => !/favicon|faviconV2|-w16-|-h16-/i.test(t));
    let src = '';
    for (const t of imgs) {
      const set = (t.match(/srcset="([^"]+)"/i) || [])[1];
      const one = set ? set.split(',').map((x) => x.trim().split(/\s+/)[0]).pop() : (t.match(/\ssrc="([^"]+)"/i) || [])[1];
      if (one && /attachments|googleusercontent|gstatic/.test(one)) { src = one; break; }
    }
    if (!title || !src) continue;
    src = src.replace(/&amp;/g, '&');
    if (src.startsWith('/')) src = 'https://news.google.com' + src;
    src = src.replace(/=-?w\d+-h\d+/, '=-w800-h450');
    out.push({ title: title.replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"'), image: src });
  }
  return out;
}
async function googleNewsThumb(headline) {
  if (!headline) return '';
  const html = await getText(`https://news.google.com/search?q=${encodeURIComponent(headline.slice(0, 140))}&hl=en-GB&gl=GB&ceid=GB:en`, 10000);
  picStats.gnPages = (picStats.gnPages || 0) + 1;
  picStats.gnPageBytes = html.length;
  picStats.gnArticles = (picStats.gnArticles || 0) + (html.match(/<article\b/gi) || []).length;
  const hit = parseGoogleNewsPage(html).find((c) => sameHeadline(c.title, headline));
  return hit ? hit.image : '';
}

// GDELT: a free index of world news, with each article's share picture.
let lastGdelt = 0;
async function gdelt(query) {
  const wait = lastGdelt + 5500 - Date.now();   // GDELT allows about one request every 5 seconds
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastGdelt = Date.now();
  const txt = await getText(`https://api.gdeltproject.org/api/v2/doc/doc?query=${encodeURIComponent(query + ' sourcelang:english')}&mode=artlist&format=json&maxrecords=12&timespan=3d&sort=hybridrel`, 12000);
  try {
    return (JSON.parse(txt).articles || []).map((a) => ({ title: a.title || '', outlet: a.domain || hostOf(a.url), link: a.url, image: a.socialimage || '' })).filter((c) => c.title && c.link);
  } catch { return []; }
}

// Link-preview crawlers: many news sites block ordinary scripts but still give
// their picture to the bots that build link previews (Facebook, X, Slack, iMessage),
// because they want their links to look good when shared.
const PREVIEW_UAS = [
  'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_11_1) AppleWebKit/601.2.4 (KHTML, like Gecko) Version/9.0.1 Safari/601.2.4 facebookexternalhit/1.1 Facebot Twitterbot/1.0',
  'Twitterbot/1.0',
  'Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)'
];
export const picStats = { own: 0, preview: 0, microlink: 0, googleNews: 0, otherOutlets: 0, missing: 0, statuses: {} };
const noteStatus = (url, how, code) => { const h = hostOf(url); if (!h) return; picStats.statuses[h] ||= {}; picStats.statuses[h][how] = code; };
async function previewImage(url) {
  for (const ua of PREVIEW_UAS) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': ua, Accept: 'text/html,*/*' }, redirect: 'follow', signal: AbortSignal.timeout(9000) });
      noteStatus(url, 'preview', res.status);
      if (!res.ok || !res.body) continue;
      const reader = res.body.getReader(); const dec = new TextDecoder(); let html = '';
      while (html.length < 400_000) { const { value, done } = await reader.read(); if (done) break; html += dec.decode(value, { stream: true }); if (/<\/head>/i.test(html)) break; }
      reader.cancel().catch(() => {});
      const img = findMetaImage(html, res.url || url);
      if (img && !BAD_IMAGE.test(img)) return img;
    } catch { noteStatus(url, 'preview', 'error'); }
  }
  return '';
}
// Microlink: a free link-preview service (about 50 look-ups a day without a key).
let microlinkLeft = 45;
async function microlinkImage(url) {
  if (microlinkLeft <= 0) return '';
  microlinkLeft--;
  try {
    const res = await fetch(`https://api.microlink.io/?url=${encodeURIComponent(url)}`, { signal: AbortSignal.timeout(20000) });
    noteStatus(url, 'microlink', res.status);
    if (res.status === 429) microlinkLeft = 0;
    if (!res.ok) return '';
    const img = (await res.json())?.data?.image?.url || '';
    return img && !BAD_IMAGE.test(img) ? img : '';
  } catch { return ''; }
}

// DuckDuckGo news (free) and, if you've added a BRAVE_API_KEY secret, Brave
// news search: both list each article with the publisher's own thumbnail.
async function newsSearchImages(need, apiKey) {
  let ddg = 0; let brave = 0;
  const items = need.map((s, i) => ({ id: String(i), title: s.sources?.[0]?.title || s.headline || '', link: (s.sources || []).map((x) => x.link).find((l) => l && !/news\.google\.com/.test(l)) || '' }));
  const tmp = path.join(DATA_DIR, '..', '.img-in.json');
  const out = path.join(DATA_DIR, '..', '.img-out.json');
  try {
    await fs.writeFile(tmp, JSON.stringify(items));
    await new Promise((resolve) => execFile(process.env.PYTHON || 'python3', [path.join(ROOT, 'scripts', 'news_images.py'), tmp, out], { timeout: 8 * 60e3 }, (err, so, se) => {
      if (so) process.stdout.write(so);
      if (err) log(`DuckDuckGo picture search skipped: ${(se || err.message).split('\n').filter(Boolean).slice(-1)[0]}`);
      resolve();
    }));
    const found = JSON.parse(await fs.readFile(out, 'utf8').catch(() => '{}'));
    for (const [i, img] of Object.entries(found)) { const s = need[Number(i)]; if (s && img && !BAD_IMAGE.test(img)) { s.image = img; ddg++; } }
  } catch (e) { log(`DuckDuckGo picture search failed: ${e.message}`); }
  finally { fs.rm(tmp, { force: true }).catch(() => {}); fs.rm(out, { force: true }).catch(() => {}); }
  picStats.duckduckgo = ddg;

  const key = process.env.BRAVE_API_KEY;
  if (key) {
    for (const s of need.filter((x) => !x.image).slice(0, 80)) {
      const title = s.sources?.[0]?.title || s.headline || '';
      const link = (s.sources || []).map((x) => x.link).find((l) => l && !/news\.google\.com/.test(l)) || '';
      try {
        const res = await fetch(`https://api.search.brave.com/res/v1/news/search?q=${encodeURIComponent(title.slice(0, 150))}&count=10`, { headers: { Accept: 'application/json', 'X-Subscription-Token': key }, signal: AbortSignal.timeout(10000) });
        noteStatus('https://brave.com', 'brave', res.status);
        if (!res.ok) { if (res.status === 401 || res.status === 403 || res.status === 429) break; continue; }
        const results = (await res.json()).results || [];
        const k = (u) => { try { const x = new URL(u); return (x.hostname.replace(/^www\./, '') + x.pathname.replace(/\/$/, '')).toLowerCase(); } catch { return ''; } };
        const hit = results.find((r) => link && k(r.url) === k(link) && (r.thumbnail?.original || r.thumbnail?.src))
          || results.find((r) => sameHeadline(r.title, title) && (r.thumbnail?.original || r.thumbnail?.src));
        const img = hit && (hit.thumbnail.original || hit.thumbnail.src);
        if (img && !BAD_IMAGE.test(img)) { s.image = img; brave++; }
      } catch { /* try the next one */ }
      await new Promise((r) => setTimeout(r, 1100)); // 1 request a second
    }
  }
  picStats.brave = brave;
  log(`Pictures from news search: DuckDuckGo ${ddg}${key ? `, Brave ${brave}` : ''}.`);
  return ddg + brave;
}

const QUERY_TOOL = {
  name: 'record_queries',
  description: 'Record a news search query for every headline.',
  input_schema: { type: 'object', properties: { items: { type: 'array', items: { type: 'object', properties: {
    i: { type: 'integer' },
    query: { type: 'string', description: '3-7 words that would find other news articles about this exact event (names, product, company, key fact). No quotes or operators.' }
  }, required: ['i', 'query'] } } }, required: ['items'] }
};
const MATCH_TOOL = {
  name: 'record_matches',
  description: 'Record, for every story, which candidate article reports the same specific event.',
  input_schema: { type: 'object', properties: { items: { type: 'array', items: { type: 'object', properties: {
    i: { type: 'integer', description: 'Story number.' },
    match: { type: 'integer', description: 'Number of the candidate that reports the SAME specific event (same announcement, product, deal, result or incident), or -1 if none does. Same company or topic is NOT enough. When unsure, -1.' }
  }, required: ['i', 'match'] } } }, required: ['items'] }
};

export async function fillMissingImages(stories, apiKey) {
  const cutoff = new Date(Date.now() - 72 * 3600e3).toISOString();
  // Pictures found by the old Wikipedia method are often off-topic: remove them.
  for (const s of stories) if (s.image_credit === 'Wikipedia') { s.image = ''; delete s.image_credit; s.pic_checked = 0; }
  // new ways of finding pictures: give every story another try
  for (const s of stories) if ((s.pic_v || 0) < 3) { s.pic_v = 3; s.pic_checked = 0; }
  let need = stories
    .filter((s) => !s.image && !(s.sources || []).some((x) => x.image) && (s.pic_checked || 0) < 3 && (s.last_updated || '') >= cutoff)
    .sort((a, b) => (b.last_updated || '').localeCompare(a.last_updated || ''))
    .slice(0, 200);
  if (!need.length) return;
  const started = Date.now();

  // 0. the story's own articles: find the real address behind Google News links and read the picture there
  let own = 0;
  for (const part of chunk(need, 6)) {
    await Promise.all(part.map(async (s) => {
      for (const src of (s.sources || []).slice(0, 3)) {
        const a = await fetchArticle(src.link);
        if (a.url && a.url !== src.link && !/news\.google\.com/.test(a.url)) src.link = a.url;
        if (a.image && !BAD_IMAGE.test(a.image)) { s.image = a.image; src.image = a.image; own++; return; }
      }
    }));
  }
  picStats.own = own;
  log(`Pictures from the stories' own articles: ${own} of ${need.length}.`);
  need = need.filter((s) => !s.image);
  if (!need.length) return;

  // 0a. ask as a link-preview bot (works for many sites that block us otherwise)
  let prev = 0;
  for (const part of chunk(need, 6)) {
    await Promise.all(part.map(async (s) => {
      for (const src of (s.sources || []).slice(0, 2)) {
        if (/news\.google\.com/.test(src.link)) continue;
        const img = await previewImage(src.link);
        if (img) { s.image = img; src.image = img; prev++; return; }
      }
    }));
  }
  picStats.preview = prev;
  log(`Pictures via link-preview requests: ${prev} of ${need.length}.`);
  need = need.filter((s) => !s.image);
  if (!need.length) return;

  // 0c. Microlink link-preview service, for the newest stories still without one
  let ml = 0;
  for (const s of need.slice(0, 45)) {
    const link = (s.sources || []).map((x) => x.link).find((l) => l && !/news\.google\.com/.test(l));
    if (!link) continue;
    const img = await microlinkImage(link);
    if (img) { s.image = img; ml++; }
  }
  picStats.microlink = ml;
  log(`Pictures via Microlink: ${ml}.`);
  need = need.filter((s) => !s.image);
  if (!need.length) return;

  // 0d. news search engines: the publisher's own thumbnail for sites that block us (WSJ, Reuters…)
  const searchHits = await newsSearchImages(need, apiKey);
  need = need.filter((s) => !s.image);
  if (!need.length) return;

  // 1. a search query for each story
  for (const part of chunk(need, 60)) {
    try {
      const input = await callDirect({
        model: MODEL, max_tokens: 4000,
        system: 'For each news headline, write a short search query that would find other outlets reporting the same event. Call record_queries once.',
        tools: [QUERY_TOOL], tool_choice: { type: 'tool', name: 'record_queries' },
        messages: [{ role: 'user', content: part.map((s, i) => `[${i}] ${s.headline || s.claim}`).join('\n') }]
      }, apiKey);
      for (const it of input.items || []) if (part[it.i]) part[it.i]._q = trim(it.query || '', 100);
    } catch (e) { if (e.fatal) throw e; log(`Picture search queries skipped: ${e.message}`); }
  }

  // 2. candidate articles from other outlets (Bing first, then GDELT for the rest while time allows)
  const ownHosts = (s) => new Set((s.sources || []).map((x) => hostOf(x.link)));
  const usable = (s, list) => {
    const own = ownHosts(s);
    const seen = new Set();
    return list.filter((c) => c.image && !BAD_IMAGE.test(c.image) && /^https:\/\//.test(c.image) && !own.has(hostOf(c.link)) && !/news\.google\.com/.test(c.link))
      .filter((c) => { const k = c.title.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; })
      .slice(0, 8);
  };
  for (const part of chunk(need, 6)) {
    await Promise.all(part.map(async (s) => {
      const q = s._q || (s.headline || s.claim || '').slice(0, 90);
      s._cands = usable(s, await bingNews(q));
    }));
  }
  for (const s of need) {
    if (s._cands.length >= 2 || Date.now() - started > 6 * 60e3) continue;
    s._cands = usable(s, [...s._cands, ...await gdelt(s._q || (s.headline || '').slice(0, 80))]);
  }

  // 3. an AI check that the other article really is the same story
  const withCands = need.filter((s) => s._cands.length);
  let found = 0;
  for (const part of chunk(withCands, 15)) {
    let items = [];
    try {
      const input = await callDirect({
        model: MODEL, max_tokens: 2000,
        system: 'You match news stories to articles from other outlets so the app can borrow a picture. For each story, pick the candidate that reports the SAME specific event. If none clearly does, answer -1: a wrong picture is worse than none. Call record_matches once.',
        tools: [MATCH_TOOL], tool_choice: { type: 'tool', name: 'record_matches' },
        messages: [{ role: 'user', content: part.map((s, i) => `Story [${i}]: ${s.headline || s.claim}\n   ${trim(s.summary || '', 220)}\n${s._cands.map((c, j) => `   (${j}) ${c.outlet}: ${c.title}`).join('\n')}`).join('\n\n') }]
      }, apiKey);
      items = input.items || [];
    } catch (e) { if (e.fatal) throw e; log(`Picture check skipped: ${e.message}`); continue; }
    await Promise.all(items.map(async (it) => {
      const s = part[it.i];
      const c = s?._cands?.[it.match];
      if (!c) return;
      // prefer the article's own full-size picture; fall back to the search thumbnail
      let img = '';
      if (!/bing\.com\/th\?/.test(c.image)) img = c.image;
      else { const a = await fetchArticle(c.link); img = a.image && !BAD_IMAGE.test(a.image) ? a.image : c.image; }
      if (img) { s.image = img; s.image_credit = c.outlet; s.image_link = c.link; found++; }
    }));
  }
  for (const s of need) { s.pic_checked = (s.pic_checked || 0) + 1; delete s._q; delete s._cands; }
  picStats.otherOutlets = found;
  picStats.missing = need.length - found;
  log(`Pictures from other outlets: found ${found} of ${need.length} stories that had none (${withCands.length} had candidates).`);
}

// ---------- "Today in Tech / Finance / World" covers ----------
const SECTION_TOOL = {
  name: 'record_section_brief',
  description: 'Record the section summary.',
  input_schema: { type: 'object', properties: {
    lead_story_id: { type: 'string', description: 'Id of the single most important story right now.' },
    title: { type: 'string', description: 'The main topic of the day as a headline, max 70 chars, in your own words.' },
    notification: { type: 'string', description: 'A catchy one-line teaser of the biggest story for a phone notification, max 110 characters, in your own words, no emoji, no clickbait: make the reader want to open the app.' },
    summary: { type: 'string', description: 'A proper overview of the main events in this area today: 2-3 short paragraphs separated by a blank line (about 150-220 words), covering the biggest stories, what they mean and how they connect. The first paragraph must stand on its own as the lead (about 50-70 words): the app shows it first, above the highlights. Your own words; never invent facts.' },
    highlights: { type: 'array', description: '4-6 highlights shown as cards under the lead paragraph: the rest of the day in short, easy-to-scan pieces.', items: { type: 'object', properties: {
      label: { type: 'string', description: 'A 1-3 word label, e.g. "US", "Europe", "Markets", "Oil", "AI chips".' },
      text: { type: 'string', description: 'One or two crisp sentences, max 200 chars, in your own words.' },
      story_id: { type: 'string', description: 'The story it is about, from the list.' }
    }, required: ['label', 'text', 'story_id'] } },
    points: { type: 'array', description: '4-6 other key things happening, each tied to a story.', items: { type: 'object', properties: {
      story_id: { type: 'string' }, text: { type: 'string', description: 'One sentence, max 120 chars.' }
    }, required: ['story_id', 'text'] } },
    movers: { type: 'array', description: 'Up to 6 stocks, indices, currencies or commodities most affected by today\u2019s news in this area (Yahoo Finance symbols).', items: { type: 'object', properties: {
      ticker: { type: 'string' }, name: { type: 'string' }, direction: { type: 'string', enum: ['up', 'down', 'mixed'] }, note: { type: 'string', description: 'Max 80 chars.' }
    }, required: ['ticker', 'name', 'direction', 'note'] } }
  }, required: ['lead_story_id', 'title', 'notification', 'summary', 'highlights', 'points', 'movers'] }
};
const SECTION_FOCUS = {
  Tech: 'tech, AI, gadgets, big tech companies, startups and venture capital',
  Finance: 'what a banker or investor needs first thing: deals (M&A, IPOs, buyouts, capital raises), earnings and guidance from big companies, central banks and interest rates, bonds, currencies and commodities, banks and regulation, and the economic data that moves markets, in the US, the UK, Europe and Asia',
  World: 'major world and political news in the US, the UK, Europe and Asia, and what it could mean for markets',
  Fashion: 'luxury and high fashion: luxury houses and groups, major designers and creative directors, the big fashion weeks, and the business of luxury'
};

/** Why a section briefing reply isn't a real briefing (or '' when it is). */
export function stubReason(x) {
  const fake = /\b(placeholder|lorem ipsum|tbd|todo|to be (written|added|completed)|insert [a-z ]+ here)\b/i;
  const texts = [x?.title, x?.summary, ...((x?.highlights || []).map((h) => h?.text))].map((t) => String(t || ''));
  if (texts.some((t) => fake.test(t))) return 'placeholder text';
  if (String(x?.title || '').trim().length < 12) return 'no title';
  if (String(x?.summary || '').trim().length < 200) return 'summary too short';
  if ((x?.highlights || []).filter((h) => h?.text).length < 2) return 'no highlights';
  return '';
}

export async function makeSectionBriefs(stories, apiKey, now = new Date(), before = {}, only = null) {
  const since = new Date(now.getTime() - LEAD_HOURS * 3600e3).toISOString();
  const score = (s) => (s.sources?.length || 1) * 2 + (IMPACT_RANK[s.overall_impact] || 0) * 2 + (s.image ? 1 : 0);
  const out = {};
  await runParallel(Object.keys(SECTION_FOCUS).filter((k) => !only || only.includes(k)), PARALLEL, async (sec) => {
    const recent = stories.filter((s) => normSection(s.section) === sec && newsAt(s) >= since)
      .sort((a, b) => score(b) - score(a));
    const global = sec === 'World' || sec === 'Finance';
    // World and Finance cover every region: the biggest stories from each, then the rest
    const pool = global ? fairOrder(recent.map((s) => ({ ...s, region: s.region || 'Global' }))).slice(0, 80) : recent.slice(0, 60);
    if (pool.length < 3) return;
    const ids = new Set(pool.map((s) => s.id));
    try {
      // a reply can come back as a stub ("placeholder", no highlights): ask once more, and never publish
      // one (the section keeps its last good briefing instead)
      const ask = () => callClaude({
        model: BRIEFING_MODEL, max_tokens: 6000,
        system: `You are the ${sec} editor of a news app read in the UK, the US, Europe and Asia. Using only the stories given, say what the main topic in ${SECTION_FOCUS[sec]} is right now and summarise what is happening. ${global ? 'Cover every region, in this order of weight: the US, the UK, Europe, Asia. Give each region with real news its own highlight, labelled with the region, and spread the points across regions. ' : ''}Lead with the biggest NEW story of the last 24 hours in this section; a story that mainly belongs to another section (a company's boardroom drama in World, say) leads only if it truly is this section's biggest news. ${before[sec] ? `Your last briefing led with "${before[sec]}": lead with it again only if something big happened in it since; otherwise lead with something else and mention it briefly. ` : ''}Neutral, British English, your own words. Call record_section_brief once.`,
        tools: [SECTION_TOOL], tool_choice: { type: 'tool', name: 'record_section_brief' },
        messages: [{ role: 'user', content: `It is ${now.toISOString().slice(0, 16)} UTC. Stories with news in the last 24 hours (id | where | outlets | status | latest report | headline):\n` + pool.map((s) => `${s.id} | ${s.region || 'Global'} | ${s.sources.length} outlet(s) | ${s.status} | ${newsAt(s).slice(0, 16)} | ${s.headline || s.claim}\n   ${s.summary}${(s.stocks || []).length ? '\n   Stocks: ' + s.stocks.map((k) => `${k.ticker} ${k.direction}`).join(', ') : ''}`).join('\n') }]
      }, apiKey);
      let x = await ask();
      let why = stubReason(x);
      if (why) { log(`${sec} summary came back as a stub (${why}); asking again`); x = await ask(); why = stubReason(x); }
      if (why) { log(`${sec} summary skipped: still a stub (${why}); the last one stays`); return; }
      out[sec] = {
        generated: now.toISOString(),
        lead_story_id: ids.has(x.lead_story_id) ? x.lead_story_id : pool[0].id,
        title: trim(x.title, 100),
        notification: trim(x.notification, 140),
        summary: trimKeepParas(x.summary, 2000),
        highlights: (x.highlights || []).slice(0, 6).map((h) => ({ label: trim(h.label, 24), text: trim(h.text, 240), story_id: ids.has(h.story_id) ? h.story_id : null })).filter((h) => h.label && h.text),
        points: (x.points || []).filter((p) => ids.has(p.story_id)).slice(0, 6).map((p) => ({ story_id: p.story_id, text: trim(p.text, 160) })),
        movers: (x.movers || []).filter((m) => /^[A-Z0-9.\-^=]{1,15}$/i.test(m.ticker || '')).slice(0, 6).map((m) => ({
          ticker: m.ticker.toUpperCase(), name: trim(m.name, 50), direction: ['up', 'down', 'mixed'].includes(m.direction) ? m.direction : 'mixed', note: trim(m.note, 100)
        }))
      };
    } catch (e) { if (e.fatal) throw e; log(`${sec} summary skipped: ${e.message}`); }
  });
  log(`Section summaries written: ${Object.keys(out).join(', ') || 'none'}.`);
  return out;
}

// ---------- The photo desk's wider search ----------
/** Pictures of the same event from other outlets (Bing News), each checked by the AI as the same story. */
export async function morePictures(story, apiKey) {
  const own = new Set((story.sources || []).map((x) => hostOf(x.link)));
  const q = String(story.headline || story.claim || '').slice(0, 120);
  if (!q) return [];
  const found = (await bingNews(q).catch(() => []))
    .filter((c) => c.link && !own.has(hostOf(c.link)) && !/news\.google\.com/.test(c.link)).slice(0, 8);
  if (!found.length) return [];
  const same = await confirmSame(found.map((c, i) => ({ id: `p${i}`, headline: q, outlet: c.outlet, candidate: c.title })), apiKey);
  const ok = found.filter((c, i) => same.has(`p${i}`)).slice(0, 4);
  const out = [];
  await Promise.all(ok.map(async (c) => {
    const a = await fetchArticle(c.link).catch(() => ({}));
    if (a.image) out.push({ url: a.image, credit: c.outlet });
    else if (c.image && !/bing\.com\/th/.test(c.image)) out.push({ url: c.image, credit: c.outlet });
  }));
  return out;
}

/** The photo desk over the briefing's six main pictures (see photo-desk.mjs). */
async function runPhotoDesk(briefing, stories, apiKey) {
  try {
    await photoDesk(briefing, stories, { readPage: fetchArticle, more: (s) => morePictures(s, apiKey), log });
  } catch (e) { log(`Photo desk failed: ${e.message}`); }
}

// ---------- Main ----------
// ---------- Breaking news ----------
// About two and a half hours after the morning run (9:00 Riyadh, 6:00 London in winter), one quick look
// at the last few hours of headlines: only really big news we don't have yet (a war, an attack, a head of
// state, a market shock, a giant deal) is written up, added to the top stories and translated. Nothing
// else is redone, so it costs about a cent: the headlines are read for free, one small AI call picks,
// and at most BREAKING_MAX stories are written.
const BREAKING_HOURS = 3;
const BREAKING_MAX = 3;
const BREAKING_TOOL = {
  name: 'record_breaking',
  description: 'Record the headlines that are big breaking news.',
  input_schema: {
    type: 'object',
    properties: {
      picks: { type: 'array', maxItems: BREAKING_MAX, items: { type: 'object', properties: {
        i: { type: 'integer', description: 'Headline number.' },
        why: { type: 'string', description: 'A few words: why it is big.' },
        score: { type: 'integer', description: 'How big, 1-10: 10 = a war starts or a head of state dies; 8 = front-page news everywhere today; below 8 is not breaking news.' },
      }, required: ['i', 'why', 'score'] } },
    },
    required: ['picks'],
  },
};

export async function breakingNews(news, briefing, feeds, seen, apiKey) {
  const t0 = { ...aiTokens };
  const since = Date.now() - BREAKING_HOURS * 3600e3;
  const fresh = (await collect(feeds, seen)).filter((a) => Date.parse(a.published) >= since && !/markets\.ft\.com\/data\/announce/i.test(a.link || ''));
  news.breaking_checked = new Date().toISOString();
  if (!fresh.length) { log('Breaking news: no new headlines.'); await writeJSON(NEWS_FILE, news); return; }
  const pool = fresh.slice(0, 400);
  const ours = [...news.stories].sort((a, b) => (b.last_updated || '').localeCompare(a.last_updated || '')).slice(0, 120)
    .map((x) => `- ${x.headline || x.claim}`).join('\n');
  const input = await callClaude({
    model: MODEL, max_tokens: 600,
    system: `You are the night editor of Scout, a news app for readers in the UK, the US and the Gulf. The morning edition is out. From the headlines of the last ${BREAKING_HOURS} hours, pick only really big breaking news that the morning edition does not have: a war or major attack, a head of state or government news of global weight, a market shock or central bank surprise, a giant deal or bankruptcy, a major disaster, or a world-changing tech event. Most mornings there is none: then pick nothing. Never pick an update of a story we already have, opinion, features, sport, celebrity or local news. At most ${BREAKING_MAX}. Call record_breaking once.`,
    tools: [BREAKING_TOOL], tool_choice: { type: 'tool', name: 'record_breaking' },
    messages: [{ role: 'user', content: `Stories we already have:\n${ours}\n\nNew headlines (number | section | outlet | headline):\n${pool.map((a, i) => `${i} | ${a.section} | ${a.source} | ${a.title}`).join('\n')}` }],
  }, apiKey);
  const picks = (input.picks || []).filter((p) => pool[p.i] && (p.score || 0) >= 8).slice(0, BREAKING_MAX);
  const done = pool.map((a) => a.link);   // every headline looked at counts as seen, so the next run doesn't redo them
  if (!picks.length) {
    log(`Breaking news: ${pool.length} headlines checked, nothing big enough.`);
  } else {
    log(`Breaking news: ${picks.map((p) => `"${pool[p.i].title.slice(0, 70)}" (${p.score}/10, ${p.why})`).join('; ')}`);
    const arts = picks.map((p) => pool[p.i]);
    await readArticles(arts);
    const analyses = await analyseBatch(arts, [], apiKey);
    const r = mergeBatch(news.stories, arts, analyses);
    const ids = [...new Set([...r.storyOf.values()])];
    const byId = new Map(news.stories.map((x) => [x.id, x]));
    // on the front page, straight after the lead story
    const ed = briefing.editions?.[0];
    if (ed && ids.length) {
      const add = ids.map((id) => byId.get(id)).filter(Boolean).filter((x) => !(ed.top_stories || []).some((t) => t.story_id === x.id))
        .map((x) => ({ story_id: x.id, title: x.headline || x.claim, summary: x.claim || '' }));
      ed.top_stories = [...(ed.top_stories || []).slice(0, 1), ...add, ...(ed.top_stories || []).slice(1)];
    }
    log(`Breaking news: ${r.added} new, ${r.merged} added to stories we had.`);
    leadPictures(briefing, news.stories);
    // the new stories and the changed front page in Arabic (only what changed is translated)
    try { await arabicEdition(news, briefing, apiKey, 10); } catch (e) { if (e.fatal) throw e; log(`Arabic failed: ${e.message}`); }
    briefing.updated = new Date().toISOString();
    news.updated = briefing.updated;
  }
  await writeJSON(SEEN_FILE, [...done, ...seen].slice(0, MAX_SEEN));
  await writeJSON(NEWS_FILE, news);
  await writeJSON(BRIEFING_FILE, briefing);
  if (picks.length) log(await publishFile('news.json', news) && await publishFile('briefing.json', briefing) ? 'Breaking news published.' : 'Breaking news not published.');
  const cost = ((aiTokens.in - t0.in) * 0.10 + (aiTokens.out - t0.out) * 0.50 + ((aiTokens.batchIn - t0.batchIn) * 0.10 + (aiTokens.batchOut - t0.batchOut) * 0.50) / 2) / 1e6;
  log(`Breaking news check cost about $${cost.toFixed(3)}.`);
}

export async function main() {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    console.error('\n❌ ANTHROPIC_API_KEY is missing. Add it on GitHub: Settings → Secrets and variables → Actions → New repository secret.\n');
    process.exit(1);
  }
  const feeds = await readJSON(FEEDS_FILE, []);
  const news = await readJSON(NEWS_FILE, { updated: null, stories: [] });
  let seen = await readJSON(SEEN_FILE, []);
  // Once: clear out fashion stories from the broad sources that were removed (local fashion weeks, regional retail…).
  if (!news.fashion_v2) {
    const LUXURY = /WWD|Business of Fashion|Financial Times|^FT|Vogue|Telegraph|Guardian|Harper|Highsnobiety|Hypebeast|Elle|GQ|Reuters|Bloomberg|Wall Street Journal|WSJ|New York Times|Economist|Jing Daily|Robb Report/i;
    const before = news.stories.length;
    news.stories = news.stories.filter((x) => normSection(x.section) !== 'Fashion' || LUXURY.test(x.sources?.[0]?.name || ''));
    news.fashion_v2 = 1;
    log(`Fashion clean-up: removed ${before - news.stories.length} off-topic stories.`);
  }
  // Check the page date of stories already in the app (once each): drop re-dated old ones.
  if ((process.env.MODE || 'full').toLowerCase() === 'full') {
    const unchecked = news.stories.filter((x) => !x.date_checked).slice(0, 400);
    let dropped = 0;
    for (const part of chunk(unchecked, 10)) {
      await Promise.all(part.map(async (st) => {
        st.date_checked = 1;
        const link = (st.sources || []).map((x) => x.link).find((l) => l && !/news\.google\.com/.test(l));
        if (!link) return;
        const a = await fetchArticle(link);
        if (a.published && isStale({ pagePublished: a.published, section: normSection(st.section) })) { st._stale = true; dropped++; }
      }));
    }
    news.stories = news.stories.filter((x) => !x._stale);
    if (unchecked.length) log(`Checked the page dates of ${unchecked.length} stories; removed ${dropped} old ones.`);
  }
  // Once: give fashion articles skipped by older versions a second chance.
  if (!news.fashion_reset) {
    const before = seen.length;
    seen = seen.filter((l) => !/wwd\.com|vogue\.|businessoffashion|harpersbazaar|fashionista|highsnobiety|hypebeast|telegraph\.co\.uk\/fashion|theguardian\.com\/fashion/i.test(l));
    news.fashion_reset = 1;
    log(`Fashion articles given a second look: ${before - seen.length}.`);
  }
  const briefing = await readJSON(BRIEFING_FILE, { editions: [] });

  // Stocks you added in the app arrive with the refresh (as a list of tickers).
  let watchlist = await readJSON(WATCH_FILE, []);
  if (process.env.WATCHLIST !== undefined && process.env.WATCHLIST !== '' ) {
    watchlist = process.env.WATCHLIST === '-' ? [] : [...new Set(process.env.WATCHLIST.split(',').map((x) => x.trim().toUpperCase()).filter(validSymbol))].slice(0, 40);
    await writeJSON(WATCH_FILE, watchlist);
    log(`Watchlist: ${watchlist.join(', ') || '(empty)'}`);
  }
  // Stocks people follow in the Scout iPhone app, so they get prices and AI summaries too.
  const shared = await sharedStocks();
  if (shared.length) log(`Stocks followed in the Scout app: ${shared.length}.`);
  const ai = (body) => callDirect({ model: MODEL, ...body }, apiKey); // stock summaries: small, sent straight away
  const doStocks = async (summariseMode) => {
    try {
      // The newest copy: the one on the Scout service, or the repository's if that's newer.
      const local = await readJSON(STOCKS_FILE, null);
      const remote = await readPublishedStocks();
      const prev = (remote?.pricesUpdated || '') > (local?.pricesUpdated || '') ? remote : local;
      const st = await updateStocks({ prev, watchlist, shared, mentioned: mentionedStocks(news.stories), stories: news.stories, ai, summariseMode });
      await writeJSON(STOCKS_FILE, st);
      // Published to the Scout service instead of saved into the repository (see publish.mjs).
      if (await publishStocks(st)) {
        await fs.writeFile(path.join(DATA_DIR, '..', '.stocks-published'), st.pricesUpdated || 'yes');
        log('Stocks published to the Scout service.');
      } else {
        log('Stocks not published to the Scout service; saving them in the repository instead.');
      }
    } catch (e) {
      if (e.fatal) { console.error('\n❌ ' + e.message + '\n'); process.exit(1); }
      log(`Stocks update failed, keeping the previous prices: ${e.message}`);
    }
  };

  // Prices for as many stocks as possible (about 3,500), fetched in bulk and published as
  // prices.json, plus yesterday's biggest risers and fallers. Free: no AI, a few minutes on GitHub.
  const doUniverse = async () => {
    const SYMBOLS = path.join(DATA_DIR, 'symbols.json');
    const out = path.join(ROOT, '.universe.json');
    await new Promise((resolve) => execFile(process.env.PYTHON || 'python3', [path.join(ROOT, 'scripts', 'universe.py'), SYMBOLS, out], { timeout: 15 * 60e3, maxBuffer: 1 << 24 }, (err, so, se) => {
      if (so) process.stdout.write(so);
      if (err) log(`Wide price list skipped: ${(se || err.message).split('\n').filter(Boolean).slice(-2).join(' | ')}`);
      resolve();
    }));
    const data = await readJSON(out, null);
    await fs.rm(out, { force: true });
    if (!data?.q || !Object.keys(data.q).length) return;
    log(await publishFile('prices.json', data) ? `Prices for ${Object.keys(data.q).length} stocks published.` : 'Wide price list not published.');
  };

  // Quick updates: 'stocks' when you add a stock or refresh the Stocks tab, 'prices' every 30 minutes on weekdays.
  const MODE = (process.env.MODE || 'full').toLowerCase();

  // Morning notifications: keys, sign-ups from the app, and the ~7:00 send.
  const pushKeys = vapidKeys(process.env.PUSH_SECRET || apiKey);
  await ensurePublicKey(DATA_DIR, pushKeys);
  if (MODE === 'subscribe') { await saveFromApp(DATA_DIR, pushKeys, process.env.PUSH, log); return; }
  if (MODE === 'notify') { await sendMorning(DATA_DIR, pushKeys, briefing, log); return; }
  if (MODE === 'audio') { await makeAudio(briefing, log, await readJSON(NEWS_FILE, { stories: [] })); return; }   // the spoken briefings only
  if (MODE === 'samples') { await makeSamples(briefing, log); return; }
  if (MODE === 'desk') {   // the editor's pass on the stories we have: combine duplicates, re-rank, publish
    const news = await readJSON(NEWS_FILE, { stories: [] });
    await editorsDesk(news.stories, apiKey);
    const remapped = remapBriefing(briefing, news.stories);
    const pics = leadPictures(briefing, news.stories);
    sectionCovers(briefing, news.stories);
    await runPhotoDesk(briefing, news.stories, apiKey);
    log(`Briefings: ${remapped} links moved to combined stories, ${pics} lead pictures added.`);
    news.updated = new Date().toISOString();
    await writeJSON(NEWS_FILE, news);
    await writeJSON(BRIEFING_FILE, briefing);
    log(await publishFile('news.json', news) && await publishFile('briefing.json', briefing) ? 'Edited stories published.' : 'Edited stories not published.');
    return;
  }
  if (MODE === 'photos') {   // the photo desk on the current briefings: sharp, fresh main pictures (no new news)
    const news = await readJSON(NEWS_FILE, { stories: [] });
    sectionCovers(briefing, news.stories);   // each cover's lead matches its headline first
    await runPhotoDesk(briefing, news.stories, apiKey);
    briefing.updated = news.updated = new Date().toISOString();
    await writeJSON(NEWS_FILE, news);
    await writeJSON(BRIEFING_FILE, briefing);
    log(await publishFile('news.json', news) && await publishFile('briefing.json', briefing) ? 'New pictures published.' : 'New pictures not published.');
    return;
  }
  if (MODE === 'arabic') {   // Arabic copies only: every story and briefing still in English only (no new news)
    const news = await readJSON(NEWS_FILE, { stories: [] });
    // a section briefing published as a stub (before the check existed) is written again first
    const stubs = Object.entries(briefing.sections || {}).filter(([, b]) => b && stubReason(b)).map(([k]) => k);
    if (stubs.length) {
      log(`Rewriting stub section briefings: ${stubs.join(', ')}`);
      const secs = await makeSectionBriefs(news.stories, apiKey, new Date(), {}, stubs);
      for (const [k, b] of Object.entries(secs)) {
        const old = briefing.sections[k];
        briefing.sections[k] = b;
        for (const ed of Object.values(briefing.section_editions || {})) if (ed?.[k] === old || (ed?.[k] && stubReason(ed[k]))) ed[k] = b;
      }
      remapBriefing(briefing, news.stories);
      leadPictures(briefing, news.stories);
      sectionCovers(briefing, news.stories);
    }
    await arabicEdition(news, briefing, apiKey, news.stories.length);
    await writeJSON(NEWS_FILE, news);
    await writeJSON(BRIEFING_FILE, briefing);
    log(await publishFile('news.json', news) && await publishFile('briefing.json', briefing) ? 'Arabic published.' : 'Arabic not published.');
    return;
  }
  if (MODE === 'breaking') {   // a quick look for big news since the morning run (see breakingNews)
    await breakingNews(news, briefing, feeds, seen, apiKey);
    return;
  }
  if (MODE === 'editor') {   // the editor-in-chief again on today's stories: new front page and briefings (no new news)
    const news = await readJSON(NEWS_FILE, { stories: [] });
    // today's briefing is the one being redone, so it isn't one of the "earlier days"
    const today = new Date().toISOString().slice(0, 10);
    const earlier = { ...briefing, editions: (briefing.editions || []).filter((e) => !(e.generated || '').startsWith(today)) };
    const lastLeads = Object.fromEntries(Object.entries(briefing.sections || {}).map(([k, v]) => [k, v?.title]).filter(([, t]) => t));
    const front = (await editorInChief(news.stories, earlier, apiKey)) || [];
    briefing.front = earlier.front;
    const b = await makeBriefing(news.stories, apiKey, new Date(), front, pastFronts(earlier, news.stories));
    if (b) {
      briefing.editions = [b, ...earlier.editions].slice(0, 6);
      log(`${b.edition} briefing rewritten: "${b.title}"`);
    }
    const secs = await makeSectionBriefs(news.stories, apiKey, new Date(), lastLeads);
    briefing.sections = { ...(briefing.sections || {}), ...secs };
    const edition = londonHour() < 12 ? 'Morning' : 'Evening';
    if (Object.keys(secs).length) briefing.section_editions = { ...(briefing.section_editions || {}), [edition]: { ...(briefing.section_editions?.[edition] || {}), ...secs } };
    remapBriefing(briefing, news.stories);
    leadPictures(briefing, news.stories);
    sectionCovers(briefing, news.stories);
    await runPhotoDesk(briefing, news.stories, apiKey);
    try { await arabicEdition(news, briefing, apiKey); } catch (e) { if (e.fatal) throw e; log(`Arabic failed: ${e.message}`); }
    briefing.updated = news.updated = new Date().toISOString();
    await writeJSON(NEWS_FILE, news);
    await writeJSON(BRIEFING_FILE, briefing);
    log(await publishFile('news.json', news) && await publishFile('briefing.json', briefing) ? 'New front page published.' : 'New front page not published.');
    try { await makeAudio(briefing, log, news); } catch (e) { log(`Spoken briefings failed: ${e.message}`); }
    return;
  }
  if (MODE === 'gemini-samples') { await makeGeminiSamples(briefing, log); return; }   // Gemini voices to compare (/voices)   // Chirp 3: HD voices to compare (/voices)

  // The worldwide stock list for the app's search box: built when missing, then once a week.
  if (MODE !== 'prices') {
    const SYMBOLS_FILE = path.join(DATA_DIR, 'symbols.json');
    const st = await fs.stat(SYMBOLS_FILE).catch(() => null);
    if (!st || Date.now() - st.mtimeMs > 7 * 86400e3 || process.env.REBUILD_SYMBOLS) {
      await new Promise((resolve) => execFile(process.env.PYTHON || 'python3', [path.join(ROOT, 'scripts', 'build_symbols.py'), SYMBOLS_FILE], { timeout: 10 * 60e3, maxBuffer: 1 << 24 }, (err, out, errOut) => {
        if (out) process.stdout.write(out);
        if (err) log(`Stock list not rebuilt: ${(errOut || err.message).split('\n').filter(Boolean).slice(-2).join(' | ')}`);
        resolve();
      }));
    }
  }
  if (MODE === 'stocks' || MODE === 'prices') {
    await doStocks(MODE === 'prices' ? 'prices' : 'missing');
    if (MODE === 'prices') await doUniverse();
    log(`${MODE === 'prices' ? 'Prices' : 'Stocks-only'} update done.`);
    return;
  }

  // company press releases on the FT's markets pages are adverts, not news
  const runStarted = new Date().toISOString();
  const fresh = (await collect(feeds, seen)).filter((a) => !/markets\.ft\.com\/data\/announce/i.test(a.link || ''));
  const pool = fresh.slice(0, MAX_TRIAGE);
  log(`${fresh.length} new articles found; checking ${pool.length} headlines.`);
  const done = [];
  const groups = await triageAll(pool, news.stories, apiKey, done);
  let todo = pickFair(groups, MAX_NEW_PER_RUN);
  if (groups.length > todo.length) log(`${groups.length - todo.length} stories left for the next run.`);
  await readArticles(todo.map((g) => g.art));
  await addOpenCoverage(todo.map((g) => g.art), 'new', apiKey);
  // Old articles with a new date: Google News and some sites re-date old pieces,
  // so trust the date printed on the article page itself.
  const stale = todo.filter((g) => isStale(g.art));
  if (stale.length) {
    for (const g of stale) done.push(g.art.link, g.art.feedLink, ...g.extras.map((x) => x.link));
    todo = todo.filter((g) => !stale.includes(g));
    log(`Skipped ${stale.length} old article(s) re-dated as new: ${stale.slice(0, 5).map((g) => g.art.title.slice(0, 50)).join(' | ')}`);
  }

  const stats = { added: 0, merged: 0, dropped: 0 };
  await runParallel(chunk(todo, BATCH_SIZE), PARALLEL, async (batch) => {
    const arts = batch.map((g) => g.art);
    const targets = [...new Set(batch.map((g) => g.target).filter(Boolean))];
    try {
      const analyses = await analyseBatch(arts, targets, apiKey);
      const r = mergeBatch(news.stories, arts, analyses);
      stats.added += r.added; stats.merged += r.merged; stats.dropped += r.dropped;
      const byId = new Map(news.stories.map((s) => [s.id, s]));
      batch.forEach((g, idx) => {
        if (!r.handled.has(idx)) return;
        done.push(g.art.link, g.art.feedLink, ...g.extras.map((x) => x.link));
        const s = byId.get(r.storyOf.get(idx));
        if (!s) return;
        for (const x of g.extras) {
          if (!s.sources.some((y) => y.link === x.link)) s.sources.push(sourceEntry(x));
          if (!s.image && x.image) s.image = x.image;
        }
      });
    } catch (e) {
      if (e.fatal) { console.error('\n❌ ' + e.message + '\n'); process.exit(1); }
      log(`Skipping batch, will retry next run: ${e.message}`);
    }
  });

  const cutoff = new Date(Date.now() - KEEP_DAYS * 86400e3).toISOString();
  for (const s of news.stories) s.sources = (s.sources || []).filter((x) => !BLOCKED.test(x.name) && !BLOCKED.test(x.link));
  const recent = news.stories
    .filter((s) => s.sources.length && (s.first_published || s.first_seen || s.last_updated) >= cutoff)
    .sort((a, b) => b.last_updated.localeCompare(a.last_updated));
  // Each section keeps its newest stories, so busy sections can't push quieter ones (like Fashion) out.
  const keep = new Set();
  const perSection = {};
  for (const s of recent) { const k = normSection(s.section); if ((perSection[k] = (perSection[k] || 0) + 1) <= SECTION_MIN) keep.add(s); }
  for (const s of recent) { if (keep.size >= MAX_STORIES) break; keep.add(s); }
  news.stories = recent.filter((s) => keep.has(s));
  for (const s of news.stories) {
    if (!s.headline) s.headline = s.sources?.[0]?.title || s.claim;
    s.section = normSection(s.section);
    // fashion stories saved before the Fashion section existed
    if (s.section === 'Tech' && FASHION_OUTLETS.test(s.sources?.[0]?.name || '')) s.section = 'Fashion';
  }
  try { await editorsDesk(news.stories, apiKey); } catch (e) {
    if (e.fatal) { console.error('\n❌ ' + e.message + '\n'); process.exit(1); }
    log(`Editor's desk failed: ${e.message}`);
  }
  try { await refreshDeveloping(news.stories, apiKey); } catch (e) {
    if (e.fatal) { console.error('\n❌ ' + e.message + '\n'); process.exit(1); }
    log(`Developing stories failed: ${e.message}`);
  }
  try { await upgradeOld(news.stories, apiKey); } catch (e) {
    if (e.fatal) { console.error('\n❌ ' + e.message + '\n'); process.exit(1); }
    log(`Upgrading older stories failed: ${e.message}`);
  }
  try { await fillMissingImages(news.stories, apiKey); } catch (e) {
    if (e.fatal) { console.error('\n❌ ' + e.message + '\n'); process.exit(1); }
    log(`Wikipedia pictures failed: ${e.message}`);
  }
  news.updated = new Date().toISOString();
  news.model = MODEL;
  news.last_run = { ...stats, at: news.updated, pictures: picStats };

  const making = shouldMakeBriefing(briefing);
  let front = [];
  if (making) {
    try { front = (await editorInChief(news.stories, briefing, apiKey)) || []; } catch (e) {
      if (e.fatal) { console.error('\n❌ ' + e.message + '\n'); process.exit(1); }
      log(`Editor-in-chief failed: ${e.message}`);
    }
  }
  const lastLeads = Object.fromEntries(Object.entries(briefing.sections || {}).map(([k, v]) => [k, v?.title]).filter(([, t]) => t));
  if (making) {
    try {
      const b = await makeBriefing(news.stories, apiKey, new Date(), front, pastFronts(briefing, news.stories));
      if (b) {
        briefing.editions = [b, ...(briefing.editions || [])].slice(0, 6);
        log(`${b.edition} briefing written: "${b.title}"`);
      }
    } catch (e) {
      if (e.fatal) { console.error('\n❌ ' + e.message + '\n'); process.exit(1); }
      log(`Briefing failed, keeping the previous one: ${e.message}`);
    }
  }
  try {
    const secs = await makeSectionBriefs(news.stories, apiKey, new Date(), lastLeads);
    briefing.sections = { ...(briefing.sections || {}), ...secs };
    // the app shows the day's Morning and Evening briefings side by side: keep each edition
    const edition = londonHour() < 12 ? 'Morning' : 'Evening';
    if (Object.keys(secs).length) briefing.section_editions = { ...(briefing.section_editions || {}), [edition]: { ...(briefing.section_editions?.[edition] || {}), ...secs } };
  } catch (e) {
    if (e.fatal) { console.error('\n❌ ' + e.message + '\n'); process.exit(1); }
    log(`Section summaries failed: ${e.message}`);
  }
  try { await beefUpPaywalled(news.stories, apiKey); } catch (e) { log(`Paywalled refresh failed: ${e.message}`); }
  remapBriefing(briefing, news.stories);
  leadPictures(briefing, news.stories);
  sectionCovers(briefing, news.stories);
  await runPhotoDesk(briefing, news.stories, apiKey);
  try { await arabicEdition(news, briefing, apiKey); } catch (e) {
    if (e.fatal) { console.error('\n❌ ' + e.message + '\n'); process.exit(1); }
    log(`Arabic failed: ${e.message}`);
  }
  briefing.updated = new Date().toISOString();

  await doStocks('all');
  await doUniverse();

  await writeJSON(NEWS_FILE, news);
  await writeJSON(BRIEFING_FILE, briefing);
  // Also on the Scout service, where the app gets them within a minute (GitHub's file server can lag).
  const sent = (await Promise.all([publishFile('news.json', news), publishFile('briefing.json', briefing)])).every(Boolean);
  log(sent ? 'News and briefing published to the Scout service.' : 'News and briefing not published to the Scout service (the app falls back to GitHub).');
  try { await makeAudio(briefing, log, news); } catch (e) { log(`Spoken briefings failed: ${e.message}`); }
  await writeJSON(SEEN_FILE, [...done, ...seen].slice(0, MAX_SEEN));
  if (USE_BATCH) log(`AI requests at half price: ${batchStats.done}; sent normally: ${batchStats.fallback}.`);
  log(`Done: ${stats.added} new stories, ${stats.merged} merged into existing, ${stats.dropped} skipped as irrelevant. ${news.stories.length} stories total.`);
  const bySec = {};
  for (const st of news.stories) if ((st.first_seen || '') >= runStarted) bySec[normSection(st.section)] = (bySec[normSection(st.section)] || 0) + 1;
  await addStats({ runs: 1, stories_added: stats.added, stories_merged: stats.merged, stories_skipped: stats.dropped, ai_requests: aiCalls,
    ai_in: aiTokens.in, ai_out: aiTokens.out, ai_batch_in: aiTokens.batchIn, ai_batch_out: aiTokens.batchOut,
    paywalled_checked: openStats.checked, paywalled_found: openStats.found, paywalled_pictures: openStats.pictures, paywalled_rewritten: openStats.rewritten,
    paywalled_ai: openStats.viaAI, paywalled_rechecked: openStats.earlierChecked,
    stories_combined: deskStats.merged, desk_groups: deskStats.groups, desk_rescored: deskStats.rescored,
    ...Object.fromEntries(Object.entries(bySec).map(([k, v]) => [`written_${k.toLowerCase()}`, v])) })
    .catch(() => {});
  const aiCostUSD = +(((aiTokens.in * 0.10 + aiTokens.out * 0.50) + (aiTokens.batchIn * 0.10 + aiTokens.batchOut * 0.50) / 2) / 1e6).toFixed(4);
  await addRun({
    at: runStarted, edition: londonHour() < 12 ? 'Morning' : 'Evening', manual: process.env.GITHUB_EVENT_NAME === 'workflow_dispatch' && MODE === 'full',
    written: stats.added, merged: stats.merged, skipped: stats.dropped, bySection: bySec,
    paywalled: { checked: openStats.checked, found: openStats.found, viaAI: openStats.viaAI, pictures: openStats.pictures,
      rechecked: openStats.earlierChecked, rewritten: openStats.rewritten },
    ai: { requests: aiCalls, tokensIn: aiTokens.in + aiTokens.batchIn, tokensOut: aiTokens.out + aiTokens.batchOut, costUSD: aiCostUSD, model: MODEL },
    voices: audioUsage.byVoice, voiceCostUSD: audioUsage.costUSD,
    desk: { ...deskStats },
  }).catch(() => {});
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
