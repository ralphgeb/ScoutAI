// Decides what a scheduled run should do, by looking at the clock in London and
// at when the last updates actually happened. GitHub often starts scheduled runs
// late, or skips some, so instead of trusting the exact start time, the workflow
// checks every 30 minutes and catches up on anything that is due.
//   full   = news + briefings, once a day from 5:45 Saudi time (2:45 UTC: 2:45 London in winter,
//            3:45 in summer), so the morning briefing is ready by about 6:30 in Riyadh
//   breaking = from 9:00 Saudi time, a quick look for big news since the morning run
//   notify = the morning notification (from 6:55 Saudi time, once the briefing is ready)
//   prices = stock prices (weekdays, every 30 minutes, 7:00 to 22:30)
//   none   = nothing to do
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'data', f), 'utf8')); } catch { return {}; } };
const time = (s) => (s ? new Date(s).getTime() || 0 : 0);

const now = new Date(process.env.NOW || Date.now());
const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23'
}).formatToParts(now).map((p) => [p.type, p.value]));
const mins = Number(parts.hour) * 60 + Number(parts.minute);
const weekday = !['Sat', 'Sun'].includes(parts.weekday);

// Saudi Arabia keeps UTC+3 all year: the news follows Riyadh's morning, prices follow London's market hours.
const RIYADH = 3 * 60;
const riyadhNow = new Date(now.getTime() + RIYADH * 60e3);
const rMins = riyadhNow.getUTCHours() * 60 + riyadhNow.getUTCMinutes();
const riyadhToday = (m) => Date.UTC(riyadhNow.getUTCFullYear(), riyadhNow.getUTCMonth(), riyadhNow.getUTCDate(), 0, m) - RIYADH * 60e3;

// The UTC instant of a London clock time today.
const offsetMin = Math.round((Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute) - Math.floor(now.getTime() / 60e3) * 60e3) / 60e3);
const londonToday = (m) => Date.UTC(+parts.year, +parts.month - 1, +parts.day, 0, m) - offsetMin * 60e3;

// Riyadh time. Once a day; the afternoon run (Evening briefings, 19:30 Riyadh) is off: set EVENING to true to bring it back.
const EVENING = false;
const SLOTS = [{ name: 'morning', at: 5 * 60 + 45, catchUp: 8 * 60 }, ...(EVENING ? [{ name: 'afternoon', at: 19 * 60 + 30, catchUp: 5 * 60 }] : [])];

const lastNews = time(read('news.json').updated);
// Prices live on the Scout service now (see publish.mjs); the repository's copy is the fallback.
let lastPrices = time(read('stocks.json').pricesUpdated);
try {
  const r = await fetch(`${process.env.STOCKS_REQUESTS_URL || 'https://scout-stocks.ralph-gebara.workers.dev'}/stocks.json?t=${Date.now()}`, { signal: AbortSignal.timeout(15000) });
  if (r.ok) lastPrices = Math.max(lastPrices, time((await r.json()).pricesUpdated));
} catch { /* the repository's copy will do */ }

let mode = 'none';
let why = `London ${parts.weekday} ${parts.hour}:${parts.minute}: nothing due.`;
for (const s of SLOTS) {
  if (rMins >= s.at && rMins < s.at + s.catchUp && lastNews < riyadhToday(s.at)) {
    mode = 'full';
    why = `The ${s.name} update is due (last news update: ${lastNews ? new Date(lastNews).toISOString() : 'never'}).`;
  }
}
// Breaking news: from 9:00 Riyadh (6:00 London in winter), once the morning run is out, one quick
// look for big news since (mode "breaking", about a cent).
const BREAKING_AT = 9 * 60;
if (mode === 'none' && rMins >= BREAKING_AT && rMins < BREAKING_AT + 3 * 60
    && lastNews >= riyadhToday(SLOTS[0].at) && time(read('news.json').breaking_checked) < riyadhToday(BREAKING_AT)) {
  mode = 'breaking';
  why = 'The breaking-news check is due.';
}
// Morning notification: from 6:55 Riyadh time, once the day's briefing is ready, once a day.
const NOTIFY_AT = 6 * 60 + 55;
const push = read('push.json');
if (mode === 'none' && Object.keys(push.devices || {}).length && rMins >= NOTIFY_AT && rMins < 14 * 60
    && lastNews >= riyadhToday(SLOTS[0].at) && time(push.lastSent) < riyadhToday(NOTIFY_AT)) {
  mode = 'notify';
  why = 'The morning notification is due.';
}
if (mode === 'none' && weekday && mins >= 7 * 60 && mins <= 22 * 60 + 30 && now.getTime() - lastPrices > 25 * 60e3) {
  mode = 'prices';
  why = 'Stock prices are due (every 30 minutes).';
}

console.log(why);
if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `mode=${mode}\ngo=${mode !== 'none'}\n`);
