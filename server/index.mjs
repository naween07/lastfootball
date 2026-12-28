// LastFootball Local API — replaces Supabase Edge Functions
// Runs on the same VPS, eliminates the Supabase network hop.
// Memory-cached with TTL, stale-while-revalidate strategy.

import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

import { goalSide } from './goalSide.mjs';
import { needsFetch } from './matchForBackend.mjs';
import { removeWithdrawnArticles, removeEmptyHubs } from './withdrawnPages.mjs';

const PORT = 3001;
const API_BASE = 'https://v3.football.api-sports.io';

// ─── Self-advancing season ───────────────────────────────────────────────────
// European domestic seasons run Aug→May and API-Football labels a 2026/27 season
// as "2026" (the year it starts). So from July onward the current season is this
// calendar year; before July it's last year. This rolls over automatically every
// summer — no yearly code change. The empty-result fallback in buildHomepageData
// covers the transition weeks when the new season exists but has no games yet.
function currentSeason(date = new Date()) {
  const y = date.getUTCFullYear();
  return (date.getUTCMonth() >= 6) ? y : y - 1; // month>=6 → July or later
}
function prevSeason(date = new Date()) {
  return currentSeason(date) - 1;
}

const API_KEY = process.env.API_FOOTBALL_KEY;

if (!API_KEY) {
  console.error('Missing API_FOOTBALL_KEY env var');
  process.exit(1);
}

// ─── In-memory cache ────────────────────────────────────────────────────────
const cache = new Map();
// Raised 2000 → 4000 after the cache hit 1983/2000 on a Round-of-16 matchday:
// a full LRU evicts warm entries that user traffic immediately refetches upstream,
// burning quota on data we already had. ~4000 JSON entries is well within VPS RAM.
const MAX_ENTRIES = 4000;
const inflight = new Map();

function getTtl(endpoint, params) {
  // Live matches — very short cache
  if (params.live === 'all') return { fresh: 20, stale: 40 };
  
  // H2H — historical data, cache for 24h
  if (endpoint === 'fixtures/headtohead') return { fresh: 86400, stale: 172800 };
  
  // Match events/stats/lineups for specific fixture
  if (endpoint.startsWith('fixtures/') && params.fixture) {
    // Check if it's a past fixture (we can cache longer)
    return { fresh: 300, stale: 3600 };
  }
  
  // Fixtures by date
  if (endpoint === 'fixtures') {
    if (params.team && (params.last || params.next)) {
      // Team's last/next fixtures — cache 1h
      return { fresh: 3600, stale: 7200 };
    }
    const date = params.date;
    if (date) {
      const today = new Date().toISOString().split('T')[0];
      if (date < today) return { fresh: 86400, stale: 604800 }; // Past dates — 24h
      if (date === today) return { fresh: 180, stale: 600 };    // Today — 3min (homepage poll overrides with its own faster TTL)
      return { fresh: 600, stale: 1800 };                         // Future — 10min
    }
    // Full-season league queries (worldcup hub, stats fixtures): heavy responses that
    // only change on kickoffs/goals/FT. 3min fresh caps upstream cost at ~20/h per
    // league no matter how many visitors poll — was 60s, which let hub traffic
    // refetch every minute and roughly doubled daily burn.
    if (params.league && params.season) return { fresh: 180, stale: 900 };
    return { fresh: 60, stale: 120 };
  }
  
  // Team statistics — season aggregates that only move when a team plays; a 10-minute
  // TTL let background insight/prediction refreshes burn ~1,446 calls in one day
  // (2026-07-04 profile) re-fetching numbers that hadn't changed. 6h is still fresh.
  if (endpoint === 'teams/statistics') return { fresh: 21600, stale: 86400 };
  
  // Squad data — rarely changes (transfers only)
  if (endpoint === 'players/squads') return { fresh: 86400, stale: 172800 }; // 24h fresh, 48h stale
  
  // Standings — near-real-time during the tournament (live group-stage swings)
  if (endpoint === 'standings') return { fresh: 300, stale: 3600 }; // 5min fresh — standings only move at full time
  
  // Player stats (top scorers etc.) — near-real-time during the tournament
  if (endpoint.startsWith('players/')) return { fresh: 60, stale: 600 };
  
  // Team info — very stable
  if (endpoint === 'teams') {
    if (params.id) return { fresh: 86400, stale: 604800 }; // Single team — 24h
    if (params.search) return { fresh: 300, stale: 900 };   // Search — 5min
    return { fresh: 21600, stale: 86400 };                   // League teams — 6h
  }
  
  // Rounds — stable
  if (endpoint === 'fixtures/rounds') return { fresh: 21600, stale: 86400 };
  
  // Default — 5min
  return { fresh: 300, stale: 900 };
}

function cacheGet(key) {
  const entry = cache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.staleUntil) { cache.delete(key); return null; }
  return entry;
}

// "Last good" store: the most recent successful response per key, kept even after
// the TTL cache expires. Used as a fallback when the upstream API fails (e.g. quota
// exhausted) so the site never serves empty data / skeletons.
const lastGood = new Map();

// ─── IndexNow (push-indexing: Bing, Yandex, DuckDuckGo-via-Bing) ─────────────
// Google removed sitemap pinging in 2023; IndexNow is the modern push channel.
// New previews/reports get submitted the moment they publish — crucial for pages
// whose search value peaks within hours of kickoff. Key persists like .vapid.json;
// the /<key>.txt verification file is rewritten into dist on every ping so builds
// can't wipe it for long.
const INDEXNOW_FILE = path.join(process.cwd(), '.indexnow.json');
let indexNowKey = null;
function writeIndexNowKeyFile() {
  if (!indexNowKey) return;
  const here = path.dirname(new URL(import.meta.url).pathname);
  for (const dir of [path.resolve(here, '..', 'dist'), '/var/www/lastfootball/dist']) {
    try {
      if (fs.existsSync(dir)) { fs.writeFileSync(path.join(dir, `${indexNowKey}.txt`), indexNowKey, 'utf8'); return; }
    } catch { /* try next */ }
  }
}
function initIndexNow() {
  try {
    if (fs.existsSync(INDEXNOW_FILE)) {
      indexNowKey = JSON.parse(fs.readFileSync(INDEXNOW_FILE, 'utf8')).key;
    } else {
      indexNowKey = crypto.randomBytes(16).toString('hex');
      fs.writeFileSync(INDEXNOW_FILE, JSON.stringify({ key: indexNowKey }));
      console.log('[INDEXNOW] Generated new key → .indexnow.json');
    }
    writeIndexNowKeyFile();
    console.log('[INDEXNOW] ready');
  } catch (e) { console.error('[INDEXNOW] init failed:', e.message); }
}
async function pingIndexNow(paths) {
  if (!indexNowKey || !paths?.length) return;
  writeIndexNowKeyFile();
  try {
    const res = await fetch('https://api.indexnow.org/indexnow', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({
        host: 'lastfootball.com',
        key: indexNowKey,
        keyLocation: `https://lastfootball.com/${indexNowKey}.txt`,
        urlList: paths.slice(0, 100).map(pt => `https://lastfootball.com${pt}`),
      }),
    });
    console.log(`[INDEXNOW] submitted ${paths.length} url(s) — HTTP ${res.status}`);
  } catch (e) { console.error('[INDEXNOW] ping failed:', e.message); }
}

// ─── Web Push (goal / full-time alerts) ─────────────────────────────────────
// Uses the `web-push` npm package (VAPID + RFC 8291 payload encryption). Imported
// dynamically so the server still boots if it isn't installed yet — push simply
// stays disabled with a clear log line instead of crashing the whole API.
let webpush = null;
try {
  webpush = (await import('web-push')).default;
} catch {
  console.warn('[PUSH] web-push not installed — push disabled. Run: npm install web-push');
}

// VAPID keys persist in .vapid.json (gitignored) so subscriptions survive restarts
// and deploys. Generated once on first boot.
const VAPID_FILE = path.join(process.cwd(), '.vapid.json');
let vapidKeys = null;
function initPush() {
  if (!webpush) return;
  try {
    if (fs.existsSync(VAPID_FILE)) {
      vapidKeys = JSON.parse(fs.readFileSync(VAPID_FILE, 'utf8'));
    } else {
      vapidKeys = webpush.generateVAPIDKeys();
      fs.writeFileSync(VAPID_FILE, JSON.stringify(vapidKeys));
      console.log('[PUSH] Generated new VAPID keys → .vapid.json');
    }
    webpush.setVapidDetails('mailto:admin@lastfootball.com', vapidKeys.publicKey, vapidKeys.privateKey);
    console.log('[PUSH] Web push initialized');
  } catch (e) {
    console.error('[PUSH] init failed:', e.message);
    vapidKeys = null;
  }
}

// Goal/FT detection: derived from the SAME live+today payloads the homepage poll
// already fetches every HOMEPAGE_POLL_MS — zero additional API-Football calls.
// State is per-process; after a restart the first poll just seeds it (no spam).
const liveScoreState = new Map(); // fixtureId → { h, a, home, away, homeId, awayId }

async function detectLiveEventsAndNotify(liveData, todayData) {
  if (!vapidKeys) return;
  const events = [];
  const current = new Map();

  for (const f of (liveData?.response || [])) {
    const fid = f.fixture?.id;
    if (!fid) continue;
    const h = f.goals?.home ?? 0, a = f.goals?.away ?? 0;
    const homeId = f.teams?.home?.id, awayId = f.teams?.away?.id;
    const home = f.teams?.home?.name || 'Home', away = f.teams?.away?.name || 'Away';
    current.set(fid, { h, a, home, away, homeId, awayId });

    const prev = liveScoreState.get(fid);
    if (prev && (h > prev.h || a > prev.a)) {
      const scorer = h > prev.h ? home : away;
      const min = f.fixture?.status?.elapsed;
      events.push({
        teamIds: [homeId, awayId].filter(Boolean),
        title: `⚽ GOAL — ${scorer}`,
        body: `${home} ${h} - ${a} ${away}${min ? ` (${min}')` : ''}`,
        url: `/match/${fid}`,
        tag: `goal-${fid}-${h}-${a}`,
      });
    }
  }

  // Full time: a fixture we were tracking left the live list → confirm via today's
  // fixtures (which carry the final status/score) before notifying.
  const todayById = new Map();
  for (const f of (todayData?.response || [])) {
    const fid = f.fixture?.id;
    if (fid) todayById.set(fid, f);
  }
  for (const [fid, prev] of liveScoreState) {
    if (current.has(fid)) continue;
    const t = todayById.get(fid);
    const st = t?.fixture?.status?.short;
    if (st === 'FT' || st === 'AET' || st === 'PEN') {
      const h = t.goals?.home ?? prev.h, a = t.goals?.away ?? prev.a;
      const suffix = st === 'PEN' ? ' (pens)' : st === 'AET' ? ' (AET)' : '';
      events.push({
        teamIds: [prev.homeId, prev.awayId].filter(Boolean),
        title: `🏁 Full time${suffix}`,
        body: `${prev.home} ${h} - ${a} ${prev.away}`,
        url: `/match/${fid}`,
        tag: `ft-${fid}`,
      });
    }
  }

  liveScoreState.clear();
  for (const [k, v] of current) liveScoreState.set(k, v);

  if (events.length) await sendPushEvents(events);
}

// ─── Web push subscriptions ─────────────────────────────────────────────────
// One JSON file per subscription under server/.push-subs, local since 10
// December 2026. These were rows in Supabase `push_subscriptions`. A browser
// push endpoint and its keys are credentials for one browser on one machine,
// and the only thing that ever reads them is the sender in this process, so
// they stay on the box that sends.
const PUSH_DIR = path.join(path.dirname(new URL(import.meta.url).pathname), '.push-subs');
try {
  fs.mkdirSync(PUSH_DIR, { recursive: true });
} catch (e) {
  console.error('[PUSH] mkdir failed, subscriptions cannot be stored this run:', e.message);
}
// Endpoints are URLs a few hundred characters long, past what a filename holds,
// so the file is named by their digest.
const pushFile = (endpoint) =>
  path.join(PUSH_DIR, crypto.createHash('sha256').update(endpoint).digest('hex').slice(0, 32) + '.json');

function savePushSub(row) {
  const target = pushFile(row.endpoint);
  fs.writeFileSync(`${target}.tmp`, JSON.stringify(row));
  fs.renameSync(`${target}.tmp`, target);
}

function deletePushSub(endpoint) {
  try { fs.unlinkSync(pushFile(endpoint)); } catch { /* already gone */ }
}

/** Every stored subscription. Unreadable files are skipped: a subscription that
 *  cannot be parsed cannot be sent to either. */
function allPushSubs() {
  try {
    return fs.readdirSync(PUSH_DIR)
      .filter(n => n.endsWith('.json'))
      .map((n) => {
        try { return JSON.parse(fs.readFileSync(path.join(PUSH_DIR, n), 'utf8')); } catch { return null; }
      })
      .filter(r => r && r.endpoint && r.keys);
  } catch { return []; }
}

async function sendPushEvents(events) {
  try {
    const allTeamIds = new Set(events.flatMap(e => e.teamIds));
    if (!allTeamIds.size) return;
    // Subscriptions whose followed teams intersect the teams these events are about.
    const subs = allPushSubs().filter(s => (s.team_ids || []).some(id => allTeamIds.has(id)));
    if (!subs.length) return;

    let sent = 0, pruned = 0;
    for (const s of subs) {
      const relevant = events.filter(e => e.teamIds.some(id => s.team_ids?.includes(id)));
      for (const e of relevant) {
        try {
          await webpush.sendNotification(
            { endpoint: s.endpoint, keys: s.keys },
            JSON.stringify({ title: e.title, body: e.body, url: e.url, tag: e.tag }),
            { TTL: 600 }
          );
          sent++;
        } catch (err) {
          if (err?.statusCode === 404 || err?.statusCode === 410) {
            pruned++;
            deletePushSub(s.endpoint);
            break; // expired/unsubscribed endpoint — stop sending to it
          }
        }
      }
    }
    if (sent || pruned) console.log(`[PUSH] sent ${sent}, pruned ${pruned} dead subscription(s)`);
  } catch (e) {
    console.error('[PUSH] send error:', e.message);
  }
}

// ─── LF Momentum ────────────────────────────────────────────────────────────
// Signature metric: a per-match dominance time series, sampled from the SAME
// statistics payloads the liveDetailPoller already fetches every 3 minutes for
// viewed live matches — zero additional API-Football calls. Each sample is the
// home side's share (0-100) of a weighted attacking-output score. Memory-only:
// history starts when the first viewer opens a live match and survives until
// ~80 newer matches displace it (or a restart). The client falls back to a
// static dominance bar when no series exists.
const momentumHistory = new Map(); // fixtureId → [{ m: minute, h: homeShare0to100 }]
const MOMENTUM_MAX_SAMPLES = 150;
const MOMENTUM_MAX_MATCHES = 80;

// Last time each match aggregate was actually SERVED to someone. The live poller
// only refreshes matches viewed within the last 10 minutes — without this, a single
// page view (or crawler hit) enrolled a match into 40 calls/hour of refreshes for
// its entire duration, viewer long gone.
const aggLastServed = new Map(); // fixtureId(string) → epoch ms
const ACTIVE_VIEW_WINDOW_MS = 10 * 60 * 1000;
function touchAggServed(fixtureId) {
  aggLastServed.set(String(fixtureId), Date.now());
  if (aggLastServed.size > 800) {
    aggLastServed.delete(aggLastServed.keys().next().value);
  }
}

function momentumStatVal(teamStats, type) {
  const s = (teamStats?.statistics || []).find((x) => x.type === type);
  let v = s?.value;
  if (v == null) return 0;
  if (typeof v === 'string') v = parseFloat(v.replace('%', ''));
  return Number.isFinite(v) ? v : 0;
}

function computeDominance(statsPayload, homeTeamId) {
  const resp = statsPayload?.response;
  if (!Array.isArray(resp) || resp.length < 2) return null;
  let homeStats = resp[0], awayStats = resp[1];
  if (homeTeamId && resp[1]?.team?.id === homeTeamId) { homeStats = resp[1]; awayStats = resp[0]; }
  const score = (t) =>
    9 * momentumStatVal(t, 'expected_goals') +
    3 * momentumStatVal(t, 'Shots on Goal') +
    1 * momentumStatVal(t, 'Total Shots') +
    0.06 * momentumStatVal(t, 'Ball Possession') +
    0.6 * momentumStatVal(t, 'Corner Kicks');
  const h = score(homeStats), a = score(awayStats);
  if (h + a <= 0) return { h: 50 };
  return { h: Math.round((100 * h) / (h + a)) };
}

function recordMomentumSample(fixtureId, statsPayload, elapsedMin, homeTeamId) {
  const fid = Number(fixtureId);
  if (!fid) return;
  const d = computeDominance(statsPayload, homeTeamId);
  if (!d) return;
  let arr = momentumHistory.get(fid);
  if (!arr) {
    if (momentumHistory.size >= MOMENTUM_MAX_MATCHES) {
      momentumHistory.delete(momentumHistory.keys().next().value);
    }
    arr = [];
    momentumHistory.set(fid, arr);
  }
  const m = Number.isFinite(elapsedMin) && elapsedMin > 0
    ? elapsedMin
    : (arr.length ? arr[arr.length - 1].m + 3 : 1);
  const last = arr[arr.length - 1];
  if (last && last.m === m) { last.h = d.h; return; } // same minute → update in place
  if (last && m < last.m) return;                     // guard against clock going backwards
  arr.push({ m, h: d.h });
  if (arr.length > MOMENTUM_MAX_SAMPLES) arr.shift();
}

// The homepage aggregate, pinned OUTSIDE the evictable LRU cache. The homepage is the
// most-requested payload, but it was stored only in `cache`/`lastGood` — both capped and
// evicted oldest-first — and because a JS Map keeps a re-`set` key in its original slot,
// the poll refreshing it every 3 min never moved it out of the eviction line. Under
// traffic it got evicted, dropping the endpoint into a cold path that (a) ignored the
// fresh DB snapshot and (b) could return empty when quota-gated — the "homepage needs a
// hard refresh" bug. Holding the latest good aggregate here means eviction can never
// blank it, and the endpoint can always answer instantly with zero API cost.
let homepageAgg = null;      // { data, at }
let _homepageSnapLoadAt = 0; // throttle for on-demand DB snapshot reads

function cacheSet(key, data, ttl) {
  const now = Date.now();
  if (cache.size >= MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest) cache.delete(oldest);
  }
  cache.set(key, {
    data,
    fetchedAt: now,
    freshUntil: now + ttl.fresh * 1000,
    staleUntil: now + (ttl.fresh + ttl.stale) * 1000,
  });
  // Remember the last good payload indefinitely (bounded) for degraded fallback
  if (data !== null && data !== undefined) {
    if (lastGood.size >= MAX_ENTRIES * 2) {
      const oldest = lastGood.keys().next().value;
      if (oldest) lastGood.delete(oldest);
    }
    lastGood.set(key, { data, savedAt: now });
  }
}

// ─── API Quota Monitor ──────────────────────────────────────────────────────
const quota = {
  daily: { used: 0, limit: 0, remaining: 0 },
  lastChecked: null,
  callsToday: 0,
};

// Circuit breaker: background jobs (warming, reports, fantasy, computed stats)
// must call this and bail if it returns false. Keeps a hard reserve of the daily
// quota for real user traffic so background work can NEVER exhaust the limit.
// Real user requests are NOT gated by this — they always run (and fall back to
// cached/last-good data if the API itself is exhausted).
const QUOTA_RESERVE = 2500; // always leave this many calls for live user traffic
let _breakerLogged = false;
// API-Football's counter resets at 00:00 UTC. If our last header snapshot is from a
// PREVIOUS UTC day, the real counter has already reset — but when fetches were fully
// blocked (remaining ≤ USER_QUOTA_FLOOR), no new call could run, so no new headers
// could arrive to tell us. That deadlocked the server on yesterday's number until a
// manual restart (seen 2026-07-03: remaining stuck at 250 with lastChecked 10h old).
// Detect the day boundary and optimistically restore; the next real call's headers
// immediately correct any drift.
function utcDayOf(ts) {
  const d = new Date(ts);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}
function assumeDailyResetIfDue() {
  if (!quota.lastChecked || !quota.daily.limit) return;
  const dayCrossed = utcDayOf(Date.now()) > utcDayOf(quota.lastChecked);
  // Poisoned-probe guard: on 2026-07-04 the midnight probe fired at 00:00:30 but the
  // provider's counter hadn't reset yet — the header said "48 remaining", which locked
  // the server for the whole day (day-boundary condition can only fire once). So: when
  // we're stuck at/below the user floor, also re-probe once per hour. Worst case cost
  // is ~24 calls/day; the first post-reset header instantly restores the real budget.
  const stuckAtFloor = quota.daily.remaining <= USER_QUOTA_FLOOR
    && (Date.now() - Date.parse(quota.lastChecked)) >= 3600 * 1000;
  if (dayCrossed) {
    // Seal the finished day's final numbers before wiping them.
    saveQuotaDaySnapshot(utcDateStr(Date.parse(quota.lastChecked))).catch(() => {});
    quota.daily.used = 0;
    quota.daily.remaining = quota.daily.limit;
    quota.callsToday = 0;
    quota.lastChecked = new Date().toISOString();
    _breakerLogged = false;
    console.log(`✅ QUOTA: 00:00 UTC reset assumed — fetches re-enabled, ${quota.daily.limit} assumed until next header.`);
  } else if (stuckAtFloor) {
    // Small probe window only: the very next upstream call's header replaces this
    // number with the truth. If the provider has reset → full budget restored; if
    // genuinely exhausted → re-blocks after ~1 call. Bounded to ~a few calls/hour.
    quota.daily.remaining = USER_QUOTA_FLOOR + 25;
    quota.lastChecked = new Date().toISOString();
    console.log('🔎 QUOTA: hourly re-probe (stuck at floor) — small window opened; next header decides.');
  }
}

function utcDateStr(ts = Date.now()) {
  return new Date(ts).toISOString().slice(0, 10);
}
// Persist today's running quota state every 15 min (and seal the final number at
// the midnight rollover) so "how much did we use yesterday / last Tuesday?" is a
// query, not archaeology. Stored under server/.snapshots as quota_day:YYYY-MM-DD.
async function saveQuotaDaySnapshot(dateStr) {
  try {
    if (!quota.daily.limit) return;
    const day = dateStr || utcDateStr(quota.lastChecked ? Date.parse(quota.lastChecked) : Date.now());
    await saveSnapshot(`quota_day:${day}`, {
      date: day,
      used: quota.daily.used,
      remaining: quota.daily.remaining,
      limit: quota.daily.limit,
      callsFromServer: quota.callsToday || 0,
      byEndpoint: quota.byEndpoint || {},
      savedAt: new Date().toISOString(),
    });
  } catch { /* best-effort */ }
}

function backgroundJobsAllowed() {
  assumeDailyResetIfDue();
  // If we haven't seen a quota header yet, allow (we'll learn the real number fast)
  if (!quota.daily.limit) return true;
  if (quota.daily.remaining <= QUOTA_RESERVE) {
    if (!_breakerLogged) {
      console.warn(`🛑 CIRCUIT BREAKER: background jobs paused — only ${quota.daily.remaining} calls left (reserve ${QUOTA_RESERVE} for users). Resumes at daily reset.`);
      _breakerLogged = true;
    }
    return false;
  }
  if (_breakerLogged && quota.daily.remaining > QUOTA_RESERVE + 500) {
    console.log(`✅ CIRCUIT BREAKER: quota recovered (${quota.daily.remaining} left) — background jobs resumed.`);
    _breakerLogged = false;
  }
  return true;
}

// Second (lower) quota tier for ESSENTIAL on-demand work: real user fetches that
// miss cache (a freshly-viewed match/page) and the live pollers. These may spend
// quota all the way down to USER_QUOTA_FLOOR — below the background reserve — so
// the site stays interactive even after non-essential background jobs have paused.
// We still keep a small floor so we never drive remaining to 0 (a hard 0 makes the
// upstream return 429s). When the floor is hit, callers fall back to last-good data.
const USER_QUOTA_FLOOR = 250;
function userFetchAllowed() {
  assumeDailyResetIfDue();
  if (!quota.daily.limit) return true; // haven't learned the real limit yet — allow
  return quota.daily.remaining > USER_QUOTA_FLOOR;
}

// ─── Background polling schedule (tunable) ──────────────────────────────────
// The whole point of the refactor: upstream call volume is bounded by THESE
// intervals, not by how many users are browsing. Adjust here, then check the
// startup budget log to see the estimated daily total vs the 7,500 cap.
const HOMEPAGE_POLL_MS    = 180 * 1000; // full homepage rebuild (live + today + WC + domestic, cache-first)
const LIVE_DETAIL_POLL_MS = 180 * 1000; // refresh events+stats for *viewed* live matches (handoff: ~3 min)
// 8 × 2 calls per 3-min run = max 320/hr — was 20 (800/hr), which on a busy live
// Saturday could alone consume most of a day's budget. Beyond the 8 most-recently
// viewed matches, detail serves slightly stale while scorelines stay live via the
// live=all list.
const MAX_LIVE_DETAIL     = 8;          // hard cap on live matches refreshed per detail-poll run

// API-Football fixture.status.short codes that mean "in play" (per handoff).
const LIVE_STATUSES = ['1H', '2H', 'HT', 'ET', 'P', 'BT'];
function isLiveStatus(s) { return LIVE_STATUSES.includes(s); }

function fetchWithHeaders(url, headers) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers }, (res) => {
      const resHeaders = res.headers;
      let body = '';
      res.on('data', chunk => body += chunk);
      res.on('end', () => {
        try { resolve({ data: JSON.parse(body), headers: resHeaders }); }
        catch (e) { reject(new Error('Invalid JSON from upstream')); }
      });
    }).on('error', reject);
  });
}

// ─── GLOBAL PACING CEILING ──────────────────────────────────────────────────
// The structural guarantee: NO combination of features, traffic, crawlers, TTL
// mistakes or future bugs can exhaust the daily quota, because every upstream call
// flows through fetchUpstream and fetchUpstream enforces a hard hourly ceiling.
// 280/hour ≈ 6,700/day, leaving ~800/day headroom under the 7,500 cap for the
// mobile app backend sharing this key. Essential traffic (live scores list,
// today's fixtures — the data the whole site is built on) may use the full
// ceiling; everything else is refused at 85% and the caller's existing
// last-good/stale fallbacks serve the response instead.
const HOURLY_BUDGET = 280;
// The report job's ceiling. Above normal traffic, so a busy evening no longer
// costs it the match data, and 20 short of the top so the live scores list
// (one call every 3 minutes) keeps refreshing for the rest of the hour.
const REPORT_CEILING = HOURLY_BUDGET - 20;
let _paceWindow = { start: Date.now(), spent: 0 };
function _isEssentialCall(endpoint, params, opts) {
  if (opts?.essential) return true;
  return endpoint === 'fixtures' && (params?.live === 'all' || !!params?.date);
}
function paceAllows(endpoint, params, opts) {
  const now = Date.now();
  if (now - _paceWindow.start >= 3600 * 1000) _paceWindow = { start: now, spent: 0 };
  // Three lanes: essential (live data + our own content generation) may use the full
  // ceiling; normal traffic stops at 85%; low-priority (non-live match builds — in
  // practice mostly crawler breadth on old pages) stops at ~54% so bots throttle
  // FIRST and reports/previews never starve behind them again (2026-07-07 night).
  const ceiling = _isEssentialCall(endpoint, params, opts) ? HOURLY_BUDGET
    : opts?.tier === 'report' ? REPORT_CEILING
    : opts?.tier === 'low' ? Math.floor(HOURLY_BUDGET * 0.54)
    : Math.floor(HOURLY_BUDGET * 0.85);
  return _paceWindow.spent + (opts?.calls ?? 1) <= ceiling;
}

async function fetchUpstream(endpoint, params, opts) {
  if (!paceAllows(endpoint, params, opts)) {
    // Refuse rather than spend: every caller already falls back to last-good /
    // stale / empty on fetch failure, so pacing degrades gracefully by design.
    const e = new Error(`paced: hourly upstream budget reached (${_paceWindow.spent}/${HOURLY_BUDGET})`);
    e.paced = true;
    throw e;
  }
  _paceWindow.spent++;
  const qs = new URLSearchParams(params).toString();
  const url = `${API_BASE}/${endpoint}${qs ? '?' + qs : ''}`;
  // Per-endpoint call accounting — makes /api/quota show WHERE calls go, so quota
  // anomalies are diagnosed from data instead of inference (added after 2026-07-03).
  quota.byEndpoint = quota.byEndpoint || {};
  quota.byEndpoint[endpoint] = (quota.byEndpoint[endpoint] || 0) + 1;
  const { data, headers } = await fetchWithHeaders(url, {
    'x-rapidapi-key': API_KEY,
    'x-rapidapi-host': 'v3.football.api-sports.io',
  });

  // Track quota from response headers
  const remaining = parseInt(headers['x-ratelimit-requests-remaining'] || '0');
  const limit = parseInt(headers['x-ratelimit-requests-limit'] || '0');
  if (limit > 0) {
    quota.daily = { used: limit - remaining, limit, remaining };
    quota.lastChecked = new Date().toISOString();
    quota.callsToday++;

    const pctUsed = ((limit - remaining) / limit) * 100;
    if (pctUsed >= 80) {
      console.warn(`⚠️ API QUOTA WARNING: ${Math.round(pctUsed)}% used (${limit - remaining}/${limit}). ${remaining} calls remaining.`);
    }
  }

  // A rejected request comes back INSIDE a 200: `response` empty, `errors`
  // carrying the reason. Returned as-is it is cached like a real answer, and a
  // finished fixture's events are cached for 30 days -- so one malformed request
  // can assert for a month that a 1-2 match had no goals. It did: `single=1` was
  // forwarded upstream, refused as an unknown field, and the empty body cached.
  //
  // Only when `response` is also empty, because `errors` occasionally carries a
  // notice alongside perfectly good data and that data should not be thrown away.
  // Throwing is what the callers already expect: each degrades to last-good or an
  // empty shape on a failed fetch, which is honest about not having an answer.
  const errs = data?.errors;
  const errCount = Array.isArray(errs) ? errs.length : errs ? Object.keys(errs).length : 0;
  if (errCount > 0 && !(data?.response?.length)) {
    throw new Error(`upstream rejected ${endpoint}: ${JSON.stringify(errs).slice(0, 200)}`);
  }

  return data;
}

// Cache-first upstream fetch: returns cached data if still within stale window,
// otherwise fetches and caches. Use this for warming/aggregation so repeated
// builds reuse cached data instead of burning fresh API calls each time.
async function cachedUpstream(endpoint, params, ttl) {
  const sortedKeys = Object.keys(params).sort();
  const cacheKey = endpoint + '?' + sortedKeys.map(k => k + '=' + params[k]).join('&');
  const hit = cacheGet(cacheKey);
  if (hit) return hit.data;
  // Cache miss. If we're at/below the user-fetch floor, don't spend a call — hand
  // back the last good copy (or an empty API-shaped object). This never throws, so
  // callers / routes that rely on it never crash when quota is exhausted.
  if (!userFetchAllowed()) {
    return lastGood.get(cacheKey)?.data ?? { response: [] };
  }
  try {
    const data = await fetchUpstream(endpoint, params);
    cacheSet(cacheKey, data, ttl || getTtl(endpoint, params));
    return data;
  } catch (err) {
    return lastGood.get(cacheKey)?.data ?? { response: [] };
  }
}

async function revalidate(cacheKey, endpoint, params, ttl, opts) {
  const existing = inflight.get(cacheKey);
  if (existing) return existing;

  const promise = fetchUpstream(endpoint, params, opts)
    .then(data => {
      cacheSet(cacheKey, data, ttl);
      inflight.delete(cacheKey);
      return data;
    })
    .catch(err => {
      inflight.delete(cacheKey);
      throw err;
    });

  inflight.set(cacheKey, promise);
  return promise;
}

// ─── News (RSS) ─────────────────────────────────────────────────────────────
const RSS_FEEDS = [
  { url: 'https://feeds.bbci.co.uk/sport/football/rss.xml', source: 'BBC Sport', category: 'general' },
  { url: 'https://www.espn.com/espn/rss/soccer/news', source: 'ESPN FC', category: 'general' },
  { url: 'https://www.skysports.com/rss/12040', source: 'Sky Sports', category: 'transfers' },
];

function fetchText(url) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https') ? https : http;
    mod.get(url, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; LastFootball/1.0)' }, timeout: 8000 }, (res) => {
      let body = '';
      res.on('data', chunk => body += chunk);
      res.on('end', () => resolve(body));
    }).on('error', reject);
  });
}

function getTag(block, tag) {
  const m = block.match(new RegExp(`<${tag}[^>]*>(?:<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>|([\\s\\S]*?))</${tag}>`, 'i'));
  return m ? (m[1] || m[2] || '').trim() : '';
}

function getImage(block) {
  const thumb = block.match(/<media:thumbnail[^>]+url="([^"]+)"/i);
  if (thumb) return thumb[1];
  const media = block.match(/<media:content[^>]+url="([^"]+)"/i);
  if (media) return media[1];
  const enc = block.match(/<enclosure[^>]+url="([^"]+)"/i);
  if (enc) return enc[1];
  return undefined;
}

function stripHtml(s) {
  return s.replace(/<[^>]*>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#039;/g, "'").trim();
}

let newsCache = { data: null, fetchedAt: 0 };
const NEWS_TTL = 5 * 60 * 1000; // 5 min

async function getNews() {
  if (newsCache.data && Date.now() - newsCache.fetchedAt < NEWS_TTL) {
    return newsCache.data;
  }

  const results = await Promise.allSettled(RSS_FEEDS.map(async (feed) => {
    const xml = await fetchText(feed.url);
    const items = xml.split(/<item[^>]*>/i).slice(1);
    return items.slice(0, 15).map(raw => {
      const block = raw.split(/<\/item>/i)[0];
      const title = stripHtml(getTag(block, 'title'));
      const link = getTag(block, 'link').trim();
      const pubDate = getTag(block, 'pubDate');
      if (!title || !link) return null;
      return {
        id: title.toLowerCase().replace(/[^a-z0-9]/g, '').substring(0, 60),
        title,
        description: stripHtml(getTag(block, 'description')).substring(0, 200),
        url: link,
        source: feed.source,
        publishedAt: pubDate ? new Date(pubDate).toISOString() : new Date().toISOString(),
        imageUrl: getImage(block),
        category: feed.category,
      };
    }).filter(Boolean);
  }));

  const all = results.filter(r => r.status === 'fulfilled').flatMap(r => r.value);
  all.sort((a, b) => new Date(b.publishedAt) - new Date(a.publishedAt));

  const seen = new Set();
  const unique = [];
  for (const item of all) {
    if (!seen.has(item.id)) { seen.add(item.id); unique.push(item); }
  }

  const news = unique.slice(0, 50);
  newsCache = { data: news, fetchedAt: Date.now() };
  return news;
}

// ─── Logo proxy ─────────────────────────────────────────────────────────────
const ALLOWED_HOSTS = new Set([
  'media.api-sports.io', 'media-1.api-sports.io', 'media-2.api-sports.io',
  'media-3.api-sports.io', 'media-4.api-sports.io',
]);
const logoCache = new Map();
const LOGO_TTL = 7 * 24 * 3600 * 1000;
const MAX_LOGOS = 2000;

function fetchBuffer(url) {
  return new Promise((resolve, reject) => {
    https.get(url, { timeout: 5000 }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ buf: Buffer.concat(chunks), type: res.headers['content-type'] || 'image/png' }));
    }).on('error', reject);
  });
}

// Try to load sharp for image optimization (optional dependency)
let sharp = null;
try {
  sharp = (await import('sharp')).default;
  console.log('Sharp loaded — logo resizing enabled');
} catch {
  console.log('Sharp not available — serving logos at original size');
}

async function getLogo(logoUrl, maxSize = 80) {
  try {
    const u = new URL(logoUrl);
    if (!ALLOWED_HOSTS.has(u.host)) return null;
  } catch { return null; }

  const cacheKey = logoUrl + ':' + maxSize;
  const cached = logoCache.get(cacheKey);
  if (cached && Date.now() - cached.fetchedAt < LOGO_TTL) return cached;

  const { buf, type } = await fetchBuffer(logoUrl);

  let finalBuf = buf;
  let finalType = type;

  // Resize with sharp if available (saves ~80% bandwidth)
  if (sharp && buf.length > 1024) {
    try {
      finalBuf = await sharp(buf)
        .resize(maxSize, maxSize, { fit: 'inside', withoutEnlargement: true })
        .png({ quality: 80, compressionLevel: 9 })
        .toBuffer();
      finalType = 'image/png';
    } catch {
      // Fall back to original
    }
  }

  if (logoCache.size >= MAX_LOGOS) {
    const oldest = logoCache.keys().next().value;
    if (oldest) logoCache.delete(oldest);
  }
  const entry = { buf: finalBuf, type: finalType, fetchedAt: Date.now() };
  logoCache.set(cacheKey, entry);
  return entry;
}

// ─── Rate Limiter (per-IP, no dependencies) ────────────────────────────────
const rateLimits = new Map();
const RATE_WINDOW = 60_000;  // 1 minute window
const RATE_MAX_API = 60;     // 60 requests/min per IP for /api/football + /api/news
const RATE_MAX_LOGO = 300;   // 300 requests/min per IP for /api/logo (images load in bursts)

function getRateKey(ip, bucket) { return ip + ':' + bucket; }

function checkRate(ip, bucket, max) {
  const key = getRateKey(ip, bucket);
  const now = Date.now();
  let entry = rateLimits.get(key);

  if (!entry || now > entry.resetAt) {
    entry = { count: 0, resetAt: now + RATE_WINDOW };
    rateLimits.set(key, entry);
  }

  entry.count++;

  if (entry.count > max) {
    return { allowed: false, remaining: 0, resetIn: Math.ceil((entry.resetAt - now) / 1000) };
  }
  return { allowed: true, remaining: max - entry.count, resetIn: Math.ceil((entry.resetAt - now) / 1000) };
}

// Clean up stale rate limit entries every 5 minutes
setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of rateLimits) {
    if (now > entry.resetAt) rateLimits.delete(key);
  }
}, 5 * 60_000);

// ─── HTTP Server ────────────────────────────────────────────────────────────
const ALLOWED_ORIGINS = new Set([
  'https://lastfootball.com',
  'https://www.lastfootball.com',
  'http://localhost:8080',
  'http://localhost:5173',
]);

function getCorsHeaders(req) {
  const origin = req?.headers?.origin || '';
  const allowedOrigin = ALLOWED_ORIGINS.has(origin) ? origin : 'https://lastfootball.com';
  return {
    'Access-Control-Allow-Origin': allowedOrigin,
    'Access-Control-Allow-Headers': 'content-type',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Vary': 'Origin',
  };
}

function json(req, res, data, extra = {}) {
  const body = JSON.stringify(data);
  res.writeHead(200, { ...getCorsHeaders(req), 'Content-Type': 'application/json', ...extra });
  res.end(body);
}

function error(req, res, code, msg) {
  res.writeHead(code, { ...getCorsHeaders(req), 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: msg }));
}

// ─── Publishing Pipeline Helpers ────────────────────────────────────────────

// XSS sanitizer — strips HTML tags and SQL injection vectors
function sanitize(str) {
  if (!str) return '';
  return String(str)
    .replace(/'/g, "''")
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/;/g, '')
    .replace(/--/g, '')
    .trim();
}

// Read request body
function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => { body += chunk; if (body.length > 1e6) reject(new Error('Body too large')); });
    req.on('end', () => resolve(body));
  });
}

// supabaseQuery stub removed (duplicate)
// Generate Google-compliant JSON-LD structured data
function generateJsonLd({ type, title, description, slug, author, image, published }) {
  const base = {
    '@context': 'https://schema.org',
    '@type': type,
    headline: title,
    description: description,
    url: `https://lastfootball.com/news/${slug}`,
    datePublished: published,
    dateModified: published,
    author: {
      '@type': 'Person',
      name: author,
      url: 'https://lastfootball.com',
    },
    publisher: {
      '@type': 'Organization',
      name: 'LastFootball',
      url: 'https://lastfootball.com',
      logo: {
        '@type': 'ImageObject',
        url: 'https://lastfootball.com/logo.png',
      },
    },
    mainEntityOfPage: {
      '@type': 'WebPage',
      '@id': `https://lastfootball.com/news/${slug}`,
    },
  };
  
  if (image) {
    base.image = {
      '@type': 'ImageObject',
      url: image,
      width: 1200,
      height: 630,
    };
  }
  
  // NewsArticle gets dateline for Google Top Stories
  if (type === 'NewsArticle') {
    base.dateline = published;
    base.articleSection = 'Football';
  }
  
  // BlogPosting gets wordCount for evergreen indexing
  if (type === 'BlogPosting') {
    base.articleBody = description;
  }
  
  return base;
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, getCorsHeaders(req));
    return res.end();
  }

  const url = new URL(req.url, `http://localhost:${PORT}`);
  const path = url.pathname;
  const ip = req.headers['x-real-ip'] || req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown';
  // A request that originated on this box rather than reaching us through nginx.
  //
  // The socket address alone cannot tell the two apart: nginx proxies to
  // 127.0.0.1 as well, so EVERY public request also arrives from loopback. What
  // separates them is the forwarding headers nginx adds -- a caller on the
  // public side cannot strip those, so their absence (together with a loopback
  // socket) means nothing proxied this. Used to exempt the app backend from the
  // per-IP rate limit and to keep the quota endpoints off the public internet.
  //
  // If nginx were ever configured not to set X-Real-IP, this would read every
  // request as internal. That is the same exposure these endpoints have today,
  // so it fails no worse than the status quo -- but it is worth knowing.
  const sock = req.socket.remoteAddress || '';
  const isInternal = !req.headers['x-real-ip']
    && !req.headers['x-forwarded-for']
    && (sock === '127.0.0.1' || sock === '::1' || sock === '::ffff:127.0.0.1');

  try {
    // Health check (no rate limit)
    if (path === '/api/health') {
      // Articles reach this site by reading the backend directly, so the
      // freshness of that read belongs in the health check: "ok: true" while
      // no article has arrived for a day would be a lie.
      const ageMins = syncState.lastSuccessAt
        ? Math.round((Date.now() - Date.parse(syncState.lastSuccessAt)) / 60000)
        : null;
      // The list is read on every prerender pass, every 30 minutes, and
      // cached for 5. Ninety minutes without a success means several passes
      // have failed or the process is not running them at all.
      const syncHealthy = ageMins !== null && ageMins < 90 && syncState.consecutiveFailures === 0;

      return json(req, res, {
        ok: true,
        cache: cache.size,
        logos: logoCache.size,
        rateLimits: rateLimits.size,
        articleSync: {
          healthy: syncHealthy,
          lastSuccessAt: syncState.lastSuccessAt,
          minutesSinceLastSuccess: ageMins,
          lastCount: syncState.lastCount,
          lastAttemptAt: syncState.lastAttemptAt,
          consecutiveFailures: syncState.consecutiveFailures,
          lastError: syncState.lastError,
        },
      });
    }

    // ─── Share kit: copy-paste posting helper for Facebook/social ───────────
    // Lists recent match reports with a ready-to-post caption + score-card image.
    // Open in a browser, click "Copy", paste into a Facebook Page post.
    if (path === '/api/share-kit') {
      try {
        // From the backend, like everything else since 23 November. Reading
        // Supabase here would have kept working and kept showing July.
        const all = await fetchArticleListFromBackend();
        const posts = all.filter((p) => p.category === 'match-report').slice(0, 25);
        const html = buildShareKitHtml(posts);
        res.writeHead(200, { ...getCorsHeaders(req), 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
        return res.end(html);
      } catch (e) {
        console.error('[SHAREKIT] error:', e.message);
        res.writeHead(500, getCorsHeaders(req));
        return res.end('error');
      }
    }

    // ─── Server-side prerender for article pages (SEO) ──────────────────
    // Crawlers (and users) hitting /news/:slug get full HTML with real title,
    // meta tags, JSON-LD, and article text baked in — not an empty SPA shell.
    // The React app still hydrates on top for interactivity.
    if (path.startsWith('/news/') && path.length > 6) {
      const slug = decodeURIComponent(path.slice(6)).replace(/\/$/, '');
      if (slug && !slug.includes('/')) {
        try {
          const html = await prerenderArticle(slug);
          if (html) {
            res.writeHead(200, {
              ...getCorsHeaders(req),
              'Content-Type': 'text/html; charset=utf-8',
              'Cache-Control': 'public, max-age=300',
            });
            return res.end(html);
          }
        } catch (e) {
          console.error('[PRERENDER] error:', e.message);
        }
        // Fall through to SPA shell if no content / error
        return serveSpaShell(req, res);
      }
    }

    // ─── Server-side prerender for club and player pages (SEO) ──────────
    // The other end of the links the article pages now carry. Without this
    // a crawler following "Manchester United" off a match report lands on an
    // empty shell, and the internal linking counts for nothing.
    const hubMatch = path.replace(/\/$/, '').match(/^\/(team|player|league)\/(\d+)$/);
    if (hubMatch) {
      try {
        const html = await prerenderHub(HUB_KINDS[hubMatch[1]], hubMatch[2]);
        if (html) {
          res.writeHead(200, {
            ...getCorsHeaders(req),
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'public, max-age=300',
          });
          return res.end(html);
        }
      } catch (e) {
        console.error('[PRERENDER] hub error:', e.message);
      }
      // No articles for this club yet, or no name recorded: the live page is
      // still perfectly good, it just is not prerendered.
      return serveSpaShell(req, res);
    }

    // ─── Dynamic sitemap (static pages + all published posts) ───────────
    if (path === '/api/sitemap.xml' || path === '/sitemap.xml') {
      const cached = cacheGet('sitemap:xml');
      const xml = cached ? cached.data : await buildSitemapXml();
      res.writeHead(200, { ...getCorsHeaders(req), 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'public, max-age=600' });
      return res.end(xml);
    }

    // ─── Aggregated homepage data (1 call instead of 13) ────────────────
    if (path === '/api/homepage') {
      // Use a SINGLE cache key for all visitors. Clients send varied IANA timezone
      // strings (Asia/Kathmandu, Asia/Katmandu, Asia/Calcutta, etc.) and per-tz keys
      // meant most mobile visitors hit a COLD key (warming only covered one tz) and
      // saw empty widgets until refresh. The homepage data is essentially tz-agnostic
      // (fixtures carry their own kickoff times), so one warm key serves everyone fast.
      const tz = 'Asia/Kathmandu';
      const cacheKey = 'agg_homepage:' + tz;

      // CACHE-ONLY for users. The background homepage loop (HOMEPAGE_POLL_MS) is the
      // ONLY thing that rebuilds this aggregate, so call volume is bounded by the
      // poll schedule, never by traffic. We intentionally do NOT kick off a rebuild
      // on user requests: that used to fire a fresh build (incl. a live-fixtures
      // call) on every stale hit during peak hours, draining the quota — and it also
      // caused the "homepage needs a hard refresh" race when many requests stampeded
      // a cold key at once.
      const hpMeaningful = (d) => !!(d && (d.worldCupActive || d.live?.response?.length || d.today?.response?.length));
      const hit = cacheGet(cacheKey);
      if (hit) {
        // Quota-starved rebuilds produce EMPTY aggregates that would otherwise shadow
        // the good pinned snapshot for hours (seen 2026-07-04: blank homepage while a
        // perfectly good snapshot sat unused). Prefer real data over a fresher void.
        if (!hpMeaningful(hit.data) && hpMeaningful(homepageAgg?.data)) {
          return json(req, res, homepageAgg.data, { 'X-Cache': 'PINNED-OVER-EMPTY' });
        }
        const isFresh = Date.now() < hit.freshUntil;
        return json(req, res, hit.data, { 'X-Cache': isFresh ? 'HIT' : 'STALE' });
      }

      // Not in the (evictable) TTL cache → serve the pinned aggregate. It lives outside
      // the LRU and is refreshed by the background poll, so eviction can never blank the
      // homepage. This is the core fix for "widgets empty until hard refresh".
      if (homepageAgg?.data) {
        return json(req, res, homepageAgg.data, { 'X-Cache': 'PINNED' });
      }

      // Degraded fallback: last-good copy kept indefinitely.
      const lg = lastGood.get(cacheKey);
      if (lg) {
        return json(req, res, lg.data, { 'X-Cache': 'LASTGOOD' });
      }

      // Cold: pull the persisted DB snapshot (zero API cost) before considering a build.
      const snap = await loadHomepageSnapshotOnce(cacheKey);
      if (snap) {
        return json(req, res, snap, { 'X-Cache': 'SNAPSHOT' });
      }

      // Truly cold (no cache, no pin, no last-good, no snapshot — e.g. first request on a
      // brand-new deploy before the startup build finished). One coalesced build if we
      // have budget, else empty.
      if (!userFetchAllowed()) {
        return json(req, res, { live: [], today: [], scorers: {}, standings: {}, worldCupActive: false }, { 'X-Cache': 'EMPTY' });
      }
      try {
        let p = inflight.get(cacheKey);
        if (!p) {
          p = buildHomepageData(tz).finally(() => inflight.delete(cacheKey));
          inflight.set(cacheKey, p);
        }
        const result = await p;
        return json(req, res, result, { 'X-Cache': 'COLD' });
      } catch (err) {
        console.error('Homepage aggregate error:', err);
        return json(req, res, { live: [], today: [], scorers: {}, standings: {}, worldCupActive: false }, { 'X-Cache': 'EMPTY' });
      }
    }

    // ─── Aggregated match detail (1 call instead of 4-7) ────────────────
    if (path === '/api/match') {
      const fixtureId = url.searchParams.get('id');
      if (!fixtureId) return json(req, res, { error: 'Missing id' }, 400);

      const cacheKey = `agg_match_${fixtureId}`;
      const EMPTY = { fixture: [], events: [], stats: [], lineups: [], players: [] };

      // Cache hit → serve immediately. Live matches are kept fresh by the background
      // liveDetailPoller (events+stats), finished matches are cached ~30 days. We do
      // NOT re-burst the 5-call aggregate on every view anymore — that burst (one per
      // match view, multiplied by every browsing user during peak) was the main quota
      // drain.
      const hit = cacheGet(cacheKey);
      if (hit) { touchAggServed(fixtureId); return json(req, res, hit.data, { 'X-Cache': 'HIT' }); }

      // Cache miss + low quota → serve last-good (or empty) instead of bursting.
      if (!userFetchAllowed()) {
        const lg = lastGood.get(cacheKey);
        const known = lg ? null : fixtureFromLists(fixtureId) || fixtureFromReport(fixtureId);
        return json(req, res, lg ? lg.data : known ? { ...EMPTY, fixture: known } : EMPTY,
          { 'X-Cache': lg ? 'LASTGOOD' : known ? 'LISTS' : 'EMPTY' });
      }

      // Cache miss + quota OK → build the aggregate once, cache it, and serve. The
      // poller takes over keeping it fresh while the match is live.
      try {
        const crawler = /bot|crawl|spider/i.test(req.headers['user-agent'] || '');
        const result = await fetchMatchAggregate(fixtureId, 'low', !crawler);
        touchAggServed(fixtureId);
        return json(req, res, result, { 'X-Cache': 'MISS' });
      } catch (err) {
        console.error('Match aggregate error:', err);
        const lg = lastGood.get(cacheKey);
        return json(req, res, lg ? lg.data : EMPTY, { 'X-Cache': lg ? 'LASTGOOD' : 'EMPTY' });
      }
    }

    // What memory already holds for a match, for the backend to keep. Fetches
    // only when asked to with `fetch=1`, which the report job does for matches
    // that have finished; a refusal says why, so the job can log it. A separate
    // path rather than a flag on /api/match, so a version of this server
    // without it answers 404 instead of fetching.
    if (path === '/api/match-cached') {
      const id = url.searchParams.get('id');
      if (!isInternal || !/^\d+$/.test(id || '')) return error(req, res, 404, 'Not found');
      const aggKey = `agg_match_${id}`;
      const held = () => (cacheGet(aggKey) || lastGood.get(aggKey))?.data;
      let problem = null;
      if (url.searchParams.get('fetch') === '1' && needsFetch(held())) {
        // All five calls or none: a match fetched in part would be held that
        // way for a month. `reserve` is what the job still needs for reports
        // it has yet to write, which come before keeping a match.
        const reserve = Math.max(0, parseInt(url.searchParams.get('reserve'), 10) || 0);
        if (!userFetchAllowed()) problem = 'daily API quota is at its reserve';
        else if (!paceAllows('fixtures', { id }, { tier: 'report', calls: 5 + reserve })) {
          problem = `hourly API limit reached (${_paceWindow.spent}/${HOURLY_BUDGET})`;
        } else {
          let p = inflight.get(aggKey);
          if (!p) { p = fetchMatchAggregate(id, 'report').finally(() => inflight.delete(aggKey)); inflight.set(aggKey, p); }
          await p;
          problem = 'API-Football did not answer';
        }
      }
      const data = held();
      if (data) return json(req, res, data);
      return problem ? error(req, res, 503, problem) : error(req, res, 404, 'Not found');
    }

    // ─── LF Momentum series (memory read — zero upstream cost) ──────────
    if (path === '/api/momentum') {
      const fid = Number(url.searchParams.get('id'));
      if (!fid) return json(req, res, { error: 'Missing id' }, 400);
      return json(req, res, { samples: momentumHistory.get(fid) || [] });
    }

    // ─── Web push subscription endpoints ────────────────────────────────
    if (path === '/api/push/vapid-key' && req.method === 'GET') {
      if (!vapidKeys) return error(req, res, 503, 'Push not configured');
      return json(req, res, { key: vapidKeys.publicKey });
    }
    if (path === '/api/push/subscribe' && req.method === 'POST') {
      if (!vapidKeys) return error(req, res, 503, 'Push not configured');
      try {
        const b = JSON.parse((await readBody(req)) || '{}');
        const sub = b.subscription;
        if (!sub?.endpoint || !sub?.keys?.p256dh || !sub?.keys?.auth) {
          return error(req, res, 400, 'Invalid subscription');
        }
        const teamIds = Array.isArray(b.teamIds)
          ? [...new Set(b.teamIds.filter((n) => Number.isInteger(n)))].slice(0, 100)
          : [];
        savePushSub({
          endpoint: sub.endpoint,
          keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth },
          team_ids: teamIds,
          user_id: b.userId || null,
          updated_at: new Date().toISOString(),
        });
        return json(req, res, { ok: true, teams: teamIds.length });
      } catch (e) {
        console.error('[PUSH] subscribe error:', e.message);
        return error(req, res, 500, 'Subscribe failed');
      }
    }
    if (path === '/api/push/unsubscribe' && req.method === 'POST') {
      try {
        const b = JSON.parse((await readBody(req)) || '{}');
        if (!b.endpoint) return error(req, res, 400, 'endpoint required');
        deletePushSub(b.endpoint);
        return json(req, res, { ok: true });
      } catch {
        return error(req, res, 500, 'Unsubscribe failed');
      }
    }

    // Quota and cache internals: usage figures, cache composition and live
    // fixture ids. Harmless to a visitor, useful to someone probing, and there
    // is no reason for them to answer the public internet -- they are read from
    // the box itself. Served to internal callers only.
    if (path === '/api/quota' || path === '/api/quota-history') {
      if (!isInternal) return error(req, res, 404, 'Not found');
    }

    if (path === '/api/quota-history') {
      try {
        return json(req, res, { days: readQuotaDays(14) });
      } catch (e) {
        return json(req, res, { error: e.message }, 500);
      }
    }

    if (path === '/api/quota') {
      // Count cache entries by type
      const cacheBreakdown = {};
      for (const [key] of cache) {
        const type = key.split('?')[0] || 'unknown';
        cacheBreakdown[type] = (cacheBreakdown[type] || 0) + 1;
      }

      // Count fresh vs stale entries
      const now = Date.now();
      let freshEntries = 0, staleEntries = 0;
      for (const [, entry] of cache) {
        if (now < entry.freshUntil) freshEntries++;
        else staleEntries++;
      }

      return json(req, res, {
        quota: quota.daily,
        callsFromServer: quota.callsToday,
        lastChecked: quota.lastChecked,
        pacing: {
          hourlyBudget: HOURLY_BUDGET,
          spentThisHour: _paceWindow.spent,
          windowStartedUtc: new Date(_paceWindow.start).toISOString(),
        },
        callsByEndpoint: Object.fromEntries(
          Object.entries(quota.byEndpoint || {}).sort((a, b) => b[1] - a[1]).slice(0, 15)
        ),
        cache: {
          totalEntries: cache.size,
          maxEntries: MAX_ENTRIES,
          freshEntries,
          staleEntries,
          hitRate: `${cache.size > 0 ? 'active' : 'empty'}`,
          breakdown: cacheBreakdown,
        },
        pctUsed: quota.daily.limit > 0 ? Math.round((quota.daily.used / quota.daily.limit) * 100) : 0,
      });
    }

    // Rate limit check for API and news routes
    // The app backend calls /api/football from this same box. Without the
    // exemption all of its traffic shares one bucket keyed on 127.0.0.1 and
    // starts taking 429s the moment the app has any real load -- the limit is
    // there to stop one PUBLIC client hammering the proxy, which an internal
    // caller is not. Internal traffic is bounded by the pacing ceiling and the
    // circuit breaker instead, which is the right control for it.
    if ((path === '/api/football' || path === '/api/news') && !isInternal) {
      const rate = checkRate(ip, 'api', RATE_MAX_API);
      if (!rate.allowed) {
        res.writeHead(429, { ...getCorsHeaders(req), 'Content-Type': 'application/json', 'Retry-After': String(rate.resetIn) });
        return res.end(JSON.stringify({ error: 'Too many requests', retryAfter: rate.resetIn }));
      }
      res.setHeader('X-RateLimit-Remaining', String(rate.remaining));
    }

    // Rate limit for logo proxy (higher limit)
    if (path === '/api/logo') {
      const rate = checkRate(ip, 'logo', RATE_MAX_LOGO);
      if (!rate.allowed) {
        res.writeHead(429, { ...getCorsHeaders(req), 'Content-Type': 'application/json', 'Retry-After': String(rate.resetIn) });
        return res.end(JSON.stringify({ error: 'Too many requests', retryAfter: rate.resetIn }));
      }
    }

    // Football API proxy
    // World Cup top stats computed from real match events (fresher than the
    // upstream topscorers aggregate, which lags hours behind finished matches)
    if (path === '/api/wc-topstats') {
      const cached = cacheGet('computed:wc-topstats');
      if (cached) {
        return json(req, res, cached.data, { 'X-Cache': 'HIT', 'Cache-Control': 'no-cache, no-store, must-revalidate' });
      }
      const data = await computeWorldCupTopStats();
      cacheSet('computed:wc-topstats', data, { fresh: 90, stale: 600 });
      return json(req, res, data, { 'X-Cache': 'MISS', 'Cache-Control': 'no-cache, no-store, must-revalidate' });
    }

    if (path === '/api/football') {
      const endpoint = url.searchParams.get('endpoint');
      if (!endpoint) return error(req, res, 400, 'Missing endpoint');

      const params = {};
      for (const [k, v] of url.searchParams) {
        // `single` is ours, not the provider's. Left in, it was forwarded
        // upstream and API-Football refused the whole request -- "The Single
        // field do not exist." -- inside a 200 with an empty `response`, which
        // then got cached as though the fixture had no events. Dropping it here
        // also keeps it out of the cache key, so a single=1 request shares the
        // entry with an ordinary one, which is the same data either way.
        if (k !== 'endpoint' && k !== 'single') params[k] = v;
      }

      const sortedKeys = Object.keys(params).sort();
      const cacheKey = endpoint + '?' + sortedKeys.map(k => k + '=' + params[k]).join('&');
      const ttl = getTtl(endpoint, params);

      // ── Fixture-detail interception ──────────────────────────────────
      // Match pages historically fire 5 separate endpoints per view (fixtures?id,
      // events, statistics, lineups, players), each with its own short TTL, polled
      // every 30s while live. On busy live days that burned ~100 calls/hour PER
      // watched fixture and exhausted the daily quota (2026-07-02/03). Every one of
      // these is a slice of the agg_match_* aggregate that liveDetailPoller already
      // keeps fresh at a BOUNDED cost — so serve slices from the aggregate and never
      // let per-user match traffic reach upstream. Also covers stale cached bundles.
      const AGG_SLICES = {
        'fixtures/events': 'events',
        'fixtures/statistics': 'stats',
        'fixtures/lineups': 'lineups',
        'fixtures/players': 'players',
      };
      const aggFixtureId = (endpoint === 'fixtures' && params.id) ? params.id
        : (AGG_SLICES[endpoint] && params.fixture) ? params.fixture : null;
      // `single=1`, internal callers only: serve this one endpoint through the
      // ordinary cached path and skip the aggregate entirely.
      //
      // The interception above is right for a match page, which wants all five
      // slices and would otherwise fetch them separately. It is wrong for a
      // caller that wants exactly one: the backfill asks for events on an old
      // fixture, finds no cached aggregate, and triggers a five-call build to
      // use one of them. Sixty articles became 300 calls against a 280/hour
      // pacing ceiling, so the job paced itself out on its first article and
      // reported everything after as unavailable.
      //
      // Internal only, because it is a cost shortcut rather than a feature:
      // the generic path below still respects the quota floor and the pacing
      // window, so this changes how many calls a request makes, never whether
      // it is allowed to make them.
      const singleSlice = isInternal && url.searchParams.get('single') === '1';
      if (aggFixtureId && !singleSlice) {
        const field = endpoint === 'fixtures' ? 'fixture' : AGG_SLICES[endpoint];
        const aggKey = `agg_match_${aggFixtureId}`;
        let agg = cacheGet(aggKey)?.data || null;
        let xc = agg ? 'AGG-HIT' : null;
        if (!agg && userFetchAllowed()) {
          // Build the aggregate ONCE (coalesced across concurrent viewers); the
          // poller then keeps it fresh while the match is live.
          try {
            let p = inflight.get(aggKey);
            if (!p) { p = fetchMatchAggregate(aggFixtureId).finally(() => inflight.delete(aggKey)); inflight.set(aggKey, p); }
            agg = await p;
            xc = 'AGG-MISS';
          } catch { /* fall through */ }
        }
        if (!agg) {
          const lg = lastGood.get(aggKey);
          if (lg) { agg = lg.data; xc = 'AGG-LASTGOOD'; }
        }
        if (agg && agg[field] && agg[field].response !== undefined) {
          touchAggServed(aggFixtureId);
          return json(req, res, agg[field], { 'X-Cache': xc, 'Cache-Control': 'no-cache, no-store, must-revalidate' });
        }
        // No aggregate obtainable (quota floor + never built): fall through to the
        // generic path below, which itself respects the floor.
      }

      // The report job marks its requests with a header rather than a parameter,
      // because an older version of this server would forward an unknown
      // parameter to the provider, which refuses it. Its fixture list is always
      // read anew: yesterday's is kept for 24 hours, so one read just after
      // midnight still shows the late matches in play.
      const reportJob = isInternal && req.headers['x-report-job'] === '1';
      const entry = reportJob && endpoint === 'fixtures' ? null : cacheGet(cacheKey);
      if (entry) {
        const isFresh = Date.now() < entry.freshUntil;
        // Background-revalidate a stale entry ONLY if we still have quota headroom.
        // Otherwise just serve the stale copy — the pollers / quota reset will catch
        // up. This stops a flood of stale hits during peak from each firing a call.
        if (!isFresh && userFetchAllowed()) {
          revalidate(cacheKey, endpoint, params, ttl).catch(e => console.error('BG revalidate:', e));
        }
        return json(req, res, entry.data, {
          'X-Cache': isFresh ? 'HIT' : 'STALE',
          // Don't let the browser cache API data — the server memory cache provides speed,
          // and browser caching caused stale/empty data on soft SPA navigation.
          'Cache-Control': 'no-cache, no-store, must-revalidate',
        });
      }

      // True cache miss. If we're below the user floor, don't spend a call — serve
      // last-good if we have it, else an empty API-shaped object. Never burst.
      if (!userFetchAllowed()) {
        const lg = lastGood.get(cacheKey);
        if (lg) {
          return json(req, res, lg.data, {
            'X-Cache': 'DEGRADED', 'X-Data-Age': String(Math.round((Date.now() - lg.savedAt) / 1000)),
            'Cache-Control': 'no-cache, no-store, must-revalidate',
          });
        }
        // No last-good — try the football-data.org fallback for league fixtures/standings
        // (World Cup + big-5) so /worldcup, /stats and fixtures pages still show real data.
        if (FD_TOKEN) {
          try {
            let fb = null;
            if (endpoint === 'fixtures' && params.league) fb = await fdFixtures(params.league, params.date || null);
            else if (endpoint === 'standings' && params.league) fb = await fdStandings(params.league);
            if (fb) {
              cacheSet(cacheKey, fb, { fresh: 180, stale: 900 });
              return json(req, res, fb, { 'X-Cache': 'FALLBACK-FD', 'Cache-Control': 'no-cache, no-store, must-revalidate' });
            }
          } catch {}
        }
        return json(req, res, { response: [] }, { 'X-Cache': 'EMPTY', 'Cache-Control': 'no-cache, no-store, must-revalidate' });
      }

      // Enrichment tier: nice-to-have data (H2H, team profiles, squads, season stats,
      // top-scorer boards). Long-tail breadth traffic — crawlers and page-hopping —
      // hit ~1,700 of these misses on 2026-07-04, each spending a call for a page
      // viewed once. These now only spend when we're comfortably above the reserve;
      // below it they serve last-good/empty and core match data keeps the budget.
      const ENRICHMENT = new Set([
        'fixtures/headtohead', 'teams', 'players/squads', 'teams/statistics',
        'players/topscorers', 'players/topassists', 'trophies', 'transfers', 'coachs',
      ]);
      if (ENRICHMENT.has(endpoint) && !backgroundJobsAllowed()) {
        const lg = lastGood.get(cacheKey);
        return json(req, res, lg ? lg.data : { response: [] }, {
          'X-Cache': lg ? 'DEGRADED-TIER' : 'EMPTY-TIER',
          'Cache-Control': 'no-cache, no-store, must-revalidate',
        });
      }

      try {
        const data = await revalidate(cacheKey, endpoint, params, ttl, reportJob ? { tier: 'report' } : undefined);
        return json(req, res, data, {
          'X-Cache': 'MISS',
          'Cache-Control': 'no-cache, no-store, must-revalidate',
        });
      } catch (apiErr) {
        // Upstream failed (e.g. quota exhausted). Serve the last good copy if we
        // have one, so the site shows recent data instead of empty skeletons.
        const lg = lastGood.get(cacheKey);
        if (lg) {
          return json(req, res, lg.data, {
            'X-Cache': 'DEGRADED',
            'X-Data-Age': String(Math.round((Date.now() - lg.savedAt) / 1000)),
            'Cache-Control': 'no-cache, no-store, must-revalidate',
          });
        }
        // Nothing cached at all — return an empty shape rather than a 500 so the
        // widget renders empty instead of erroring.
        return json(req, res, { response: [] }, {
          'X-Cache': 'EMPTY',
          'Cache-Control': 'no-cache, no-store, must-revalidate',
        });
      }
    }

    // News
    if (path === '/api/news') {
      const news = await getNews();
      return json(req, res, { news });
    }

    // Logo proxy
    if (path === '/api/logo') {
      const logoUrl = url.searchParams.get('url');
      if (!logoUrl) return error(req, res, 400, 'Missing url');

      const size = parseInt(url.searchParams.get('s') || '80') || 80;
      const maxSize = Math.min(Math.max(size, 16), 200); // clamp 16-200

      const logo = await getLogo(logoUrl, maxSize);
      if (!logo) return error(req, res, 403, 'Host not allowed');

      res.writeHead(200, {
        ...getCorsHeaders(req),
        'Content-Type': logo.type,
        'Cache-Control': 'public, max-age=604800, immutable',
      });
      return res.end(logo.buf);
    }

    // ═══════════════════════════════════════════════════════════════════════
    // PUBLISHING PIPELINE — Articles API
    // ═══════════════════════════════════════════════════════════════════════

    // GET /api/articles — list published articles
    if (path === '/api/articles' && req.method === 'GET') {
      const limit = url.searchParams.get('limit') || '20';
      const category = url.searchParams.get('category');
      const league = url.searchParams.get('league');
      
      // Backend first. `category` accepts a comma-separated list because two
      // of the calling pages filter on several at once.
      try {
        const all = await fetchArticleListFromBackend();
        if (all.length) {
          const cats = category ? category.split(',').map((c) => c.trim()).filter(Boolean) : null;
          let rows = all;
          if (cats) rows = rows.filter((r) => cats.includes(r.category));
          if (league) rows = rows.filter((r) => r.league === league);
          return json(req, res, rows.slice(0, Math.min(parseInt(limit, 10) || 20, 200)));
        }
        return json(req, res, []);
      } catch (e) {
        console.error(`[ARTICLES] backend list failed: ${e.message}`);
        return error(req, res, 503, 'Articles temporarily unavailable');
      }
    }

    // GET /api/articles/:slug — single article with assets
    if (path.startsWith('/api/articles/') && req.method === 'GET') {
      const slug = sanitize(path.split('/api/articles/')[1]);
      if (!slug) return error(req, res, 400, 'Slug required');
      
      // Backend first, as the prerenderer already is.
      //
      // Until this changed, the two halves of an article page came from
      // different stores: nginx served prerendered HTML built from the backend
      // while the React app, once hydrated, fetched the article from Supabase.
      // For the 2,066 articles both stores hold, invisible. For the six given
      // slugs on 20 November -- which the backend had and the sync had not yet
      // copied -- the page rendered correctly for a crawler and then replaced
      // itself with "Article not found" for a person. Every check made that
      // day compared PRERENDERED output, so none of them could see it.
      try {
        const fromBackend = await fetchArticleForReader(slug);
        if (fromBackend) return json(req, res, { ...fromBackend, assets: [] });
      } catch (e) {
        console.warn(`[ARTICLE] backend read failed for ${slug}: ${e.message}`);
      }

      return error(req, res, 404, 'Article not found');
    }

    // Removed 2026-11-19: POST /api/admin/articles, /api/fantasy/rescore and
    // /api/reports/generate.
    //
    // The first published a live article to anyone who sent ANY Authorization
    // header -- the value was never checked -- and the other two were
    // unauthenticated triggers for background jobs that spend API quota.
    // Nothing in the website, the app or the admin panel called any of them;
    // the backend is the single producer of match reports and this site reads
    // them from it directly. Deleted rather than gated: a
    // locked door on a room nobody uses is still a room to maintain. The
    // pattern to copy if an HTTP job trigger is ever needed again is the
    // backend's /jobs/generate-reports -- a shared key compared against ENV,
    // not a test for the header's presence.

    error(req, res, 404, 'Not found');
  } catch (err) {
    console.error('Request error:', err);
    error(req, res, 500, err.message || 'Internal error');
  }
});

// ─── Startup budget log (item 4) ────────────────────────────────────────────
// Estimates the daily upstream call volume implied by the polling schedule and
// compares it to the 7,500/day API-Football cap. This is the single most useful
// dial after the refactor: if the estimate creeps toward the cap, widen the poll
// intervals (HOMEPAGE_POLL_MS / LIVE_DETAIL_POLL_MS) or lower MAX_LIVE_DETAIL.
// Numbers are steady-state estimates assuming pollers run all day; in reality the
// circuit breaker pauses background jobs below the reserve, and the live pollers
// only spend calls while matches are actually live, so real usage is lower.
const DAILY_CAP = 7500;
function logQuotaBudget() {
  const runsPerDay = (intervalMs) => 86400000 / intervalMs;
  // The live-detail poller and the homepage live call only spend on matches while
  // they're actually in play. Model a realistic number of "live hours" per day
  // rather than pretending matches run 24h. ~3 simultaneously *viewed* live matches
  // is a sane average for this audience; the hard ceiling is MAX_LIVE_DETAIL.
  const LIVE_HOURS_PER_DAY = 8;
  const AVG_VIEWED_LIVE = 3;
  const liveRunsPerDay = (LIVE_HOURS_PER_DAY * 3600000) / LIVE_DETAIL_POLL_MS;

  const lines = [
    ['homepage rebuild', Math.round(runsPerDay(HOMEPAGE_POLL_MS) * 2.5), 'live + today + WC standings (domestic cached 6h)'],
    ['live detail',      Math.round(liveRunsPerDay * AVG_VIEWED_LIVE * 2), `~${AVG_VIEWED_LIVE} viewed live × 2 calls, ~${LIVE_HOURS_PER_DAY}h live/day`],
    ['WC stats warm',    Math.round(runsPerDay(300 * 1000) * 3), 'standings + topscorers + topassists (WC only)'],
    ['WC topstats',      Math.round(runsPerDay(300 * 1000) * 2), 'fixtures list + new finished (rest cached 30d, WC only)'],
    ['match reports',    Math.round(runsPerDay(20 * 60 * 1000) * 3), 'WC + today + yesterday'],
  ];

  let total = 0;
  console.log('───────────────────────────────────────────────────────────');
  console.log(`📊 API BUDGET ESTIMATE (cap ${DAILY_CAP}/day, reset 00:00 UTC)`);
  for (const [name, perDay, note] of lines) {
    total += perDay;
    console.log(`   ${String(perDay).padStart(5)} /day  ${name.padEnd(17)} (${note})`);
  }
  const liveCeiling = Math.round(runsPerDay(LIVE_DETAIL_POLL_MS) * MAX_LIVE_DETAIL * 2);
  console.log('   ─────');
  console.log(`   ${String(total).padStart(5)} /day  ESTIMATED TOTAL  (~${Math.round((total / DAILY_CAP) * 100)}% of cap)`);
  console.log(`   reserve for users: ${QUOTA_RESERVE} (bg pauses below this) | hard floor: ${USER_QUOTA_FLOOR}`);
  console.log(`   live-detail absolute worst case (all ${MAX_LIVE_DETAIL} live & viewed, 24h): ${liveCeiling}/day — capped by circuit breaker`);
  if (total > DAILY_CAP - QUOTA_RESERVE) {
    console.warn(`   ⚠️ estimate exceeds (cap − reserve = ${DAILY_CAP - QUOTA_RESERVE}); widen poll intervals or lower MAX_LIVE_DETAIL.`);
  } else {
    console.log(`   ✅ within budget (cap − reserve = ${DAILY_CAP - QUOTA_RESERVE}).`);
  }
  console.log('───────────────────────────────────────────────────────────');
}

server.listen(PORT, '127.0.0.1', async () => {
  console.log(`LastFootball API running on http://127.0.0.1:${PORT}`);
  console.log(`Cache: ${MAX_ENTRIES} entries | Logos: ${MAX_LOGOS} entries`);
  // Load persisted snapshots FIRST (awaited) so the homepage cache is populated before
  // the first visitor arrives — no cold start, no empty widgets, no API call needed.
  await loadSnapshotsIntoCache();
  initPush();
  initIndexNow();
  setInterval(saveQuotaDaySnapshot, 15 * 60 * 1000); // quota history trail
  // Generate the homepage immediately so even a snapshot-less start is fast.
  buildHomepageData('Asia/Kathmandu').catch(() => {});
  // Dedicated homepage refresh loop — the ONLY thing that rebuilds the homepage
  // aggregate now (user requests are cache-only). Bounds homepage call volume to the
  // poll interval regardless of traffic. Gated so it pauses when the budget is low.
  setInterval(() => {
    if (!backgroundJobsAllowed()) return;
    buildHomepageData('Asia/Kathmandu').catch(() => {});
  }, HOMEPAGE_POLL_MS);
  // Live-detail poller — keeps *viewed* live matches (events+stats+score) fresh on a
  // schedule instead of re-bursting on every view. Starts shortly after boot.
  setTimeout(liveDetailPoller, 30 * 1000);
  setInterval(liveDetailPoller, LIVE_DETAIL_POLL_MS);
  // The article sync and the preview generator were both removed on
  // 2026-11-23.
  //
  // The sync copied every published article from the backend into Supabase
  // `posts` every 20 minutes, with a full pass at 02:00, so that this server
  // could read them back. Nothing reads `posts` any more -- articles, lists,
  // hub pages and the sitemap all come from the backend directly -- so the
  // copy was work done for nobody.
  //
  // The preview generator went for that reason plus one of its own: it was
  // hard-coded to league 1, the World Cup, so it had written nothing since the
  // final on 19 July while still running every 20 minutes. It wrote into
  // `posts` too, so a preview it did publish would not have reached the site.
  // Its score-card and preview-card renderers went with it, having had no
  // other callers. If previews come back they are a backend job.
  // Write the static sitemap file (nginx serves it directly) — on startup + every 30 min
  setTimeout(writeSitemapFile, 50 * 1000);
  setInterval(writeSitemapFile, 30 * 60 * 1000);
  // Prerender article HTML files to dist/news/ (served directly by nginx via try_files)
  // Full on startup (a deploy empties `dist`, and a template change moves no row);
  // incremental thereafter, which is what keeps the egress bounded.
  setTimeout(() => writeArticleFiles(true), 60 * 1000);
  setInterval(() => writeArticleFiles(false), 30 * 60 * 1000);
  // The hub pages, after the articles: both are rebuilt from scratch because
  // a deploy replaces `dist` and takes every prerendered file with it.
  setTimeout(writeHubFiles, 110 * 1000);
  setInterval(writeHubFiles, 30 * 60 * 1000);
  // Match pages last: same list, same reason they have to be rebuilt.
  setTimeout(writeMatchFiles, 140 * 1000);
  setInterval(writeMatchFiles, 30 * 60 * 1000);
  // No World Cup warming. The 2026 tournament finished on 19 July -- all 104
  // fixtures FT/AET/PEN -- so its standings, scorers and assists cannot change
  // again, and three separate jobs were re-fetching them every few minutes:
  // warmWorldCupStats (3 uncached calls), computeWorldCupTopStats (1), and the
  // fantasy scorer (1 every 30 min). Measured at roughly 500 calls a day
  // against a 7,500 limit that was already tripping its own reserve most
  // evenings -- which is what served readers empty data and, through the app's
  // disk cache, kept serving it. /api/wc-topstats still computes on demand and
  // caches, which is all an archived tournament needs. The next one is 2030.
  logQuotaBudget();
});

// Compute WC top scorers / assists / cards directly from finished-match player
// stats — available immediately, unlike the upstream topscorers aggregate.
async function computeWorldCupTopStats() {
  try {
    const fx = await fetchUpstream('fixtures', { league: '1', season: '2026', status: 'FT-AET-PEN' });
    const finished = fx?.response || [];
    const players = {}; // id -> aggregated stats

    let fetchedThisRun = 0;
    for (const f of finished.slice(0, 104)) {
      const fid = f.fixture?.id;
      if (!fid) continue;

      // A finished match's player stats NEVER change — cache them permanently
      // (per fixture) so we only ever hit the API once per match. This is the
      // single biggest quota saver: previously every run refetched every match.
      const cacheKey = `fixplayers:${fid}`;
      let stats;
      const cached = cacheGet(cacheKey);
      const lg = cached ? null : lastGood.get(cacheKey);
      if (cached) {
        stats = cached.data;
      } else if (lg) {
        // Evicted from the TTL cache but retained in last-good. Finished-match stats are
        // immutable, so reuse it — never re-spend a call for data that can't change.
        stats = lg.data;
      } else {
        // Limit new fetches per run to avoid a quota spike when many matches finish at once
        if (fetchedThisRun >= 12) continue;
        try {
          stats = await fetchUpstream('fixtures/players', { fixture: String(fid) });
          fetchedThisRun++;
          // Cache for ~30 days — finished match data is immutable
          cacheSet(cacheKey, stats, { fresh: 2592000, stale: 2592000 });
          // Persist so a server restart reloads it from the DB (zero API cost) instead
          // of re-spending a call per finished match. These snapshots never go stale —
          // a played match's player stats don't change.
          if (stats?.response?.length) saveSnapshot(cacheKey, stats);
        } catch { continue; }
      }

      for (const t of (stats?.response || [])) {
        const team = { id: t.team?.id, name: t.team?.name, logo: t.team?.logo };
        for (const pl of (t.players || [])) {
          const s = pl.statistics?.[0];
          if (!s) continue;
          const id = pl.player?.id;
          if (!id) continue;
          if (!players[id]) {
            players[id] = {
              player: { id, name: pl.player?.name, photo: pl.player?.photo },
              team, goals: 0, penalties: 0, assists: 0, yellow: 0, red: 0,
            };
          }
          const p = players[id];
          p.goals += s.goals?.total || 0;
          p.penalties += s.penalty?.scored || 0;
          p.assists += s.goals?.assists || 0;
          p.yellow += s.cards?.yellow || 0;
          p.red += s.cards?.red || 0;
          if (team?.id) p.team = team;
        }
      }
    }

    const list = Object.values(players);
    const rankBy = (key, min = 1) => list
      .filter(p => p[key] >= min)
      .sort((a, b) => b[key] - a[key] || a.player.name.localeCompare(b.player.name))
      .slice(0, 25);

    return {
      topscorers: rankBy('goals'),
      topassists: rankBy('assists'),
      topyellowcards: rankBy('yellow'),
      topredcards: rankBy('red'),
      computedAt: new Date().toISOString(),
    };
  } catch (e) {
    console.error('[WC-STATS] compute error:', e.message);
    return { topscorers: [], topassists: [], topyellowcards: [], topredcards: [], computedAt: null };
  }
}

// ─── Match-detail aggregate ─────────────────────────────────────────────────
// Builds the full /api/match payload (fixture + events + stats + lineups + players)
// with ONE upstream burst, then caches it. Used by the /api/match route on a cache
// miss and by the live-detail poller for the first warm of a match. The cache TTL is
// long enough for live matches that the entry survives between poll runs (so the
// poller keeps treating it as "viewed" and refreshing it); finished matches are
// cached ~30 days since their data is immutable.
/** A fixture as the live, day or homepage lists already hold it. Costs nothing. */
function fixtureFromLists(fixtureId) {
  let found = null;
  for (const [store, dated] of [[cache, 'fetchedAt'], [lastGood, 'savedAt']]) {
    for (const [key, entry] of store) {
      const lists = key.startsWith('fixtures?') ? [entry.data]
        : key.startsWith('agg_homepage:') ? [entry.data?.live, entry.data?.today] : [];
      for (const list of lists) {
        if (!Array.isArray(list?.response)) continue;
        const f = list.response.find((x) => String(x?.fixture?.id) === String(fixtureId));
        if (f && (!found || entry[dated] > found.at)) found = { f, at: entry[dated] };
      }
    }
  }
  return found && { get: 'fixtures', parameters: { id: String(fixtureId) }, response: [found.f] };
}

const slugPart = (name) => name.toLowerCase()
  .replace(/[øæœßđłþð]/g, (c) => ({ ø: 'o', æ: 'ae', œ: 'oe', ß: 'ss', đ: 'd', ł: 'l', þ: 'th', ð: 'd' })[c])
  .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
  .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

/**
 * A finished match as its own report tells it: clubs, competition, date, score.
 * Costs nothing, and covers nearly every match page a search engine knows.
 *
 * The score is read from the slug, home-2-1-away-date, and only where a club's
 * name marks the place: "schalke-04-2-1" has three numbers in it.
 */
function fixtureFromReport(fixtureId) {
  const row = publishedMatches.get(String(fixtureId));
  const [home, away] = (row?.entities || []).filter((e) => e.kind === 'TEAM' && e.name)
    .sort((a, b) => (a.position ?? 9) - (b.position ?? 9));
  if (!away) return null;
  const m = row.slug.match(new RegExp(`^${slugPart(home.name)}-(\\d+)-(\\d+)-.*?(\\d{4}-\\d\\d-\\d\\d)`))
    || row.slug.match(new RegExp(`-(\\d+)-(\\d+)-${slugPart(away.name)}-(\\d{4}-\\d\\d-\\d\\d)`));
  if (!m) return null;
  const media = 'https://media.api-sports.io/football';
  const league = row.entities.find((e) => e.kind === 'LEAGUE');
  const team = (e) => ({ id: Number(e.externalId), name: e.name, logo: `${media}/teams/${e.externalId}.png` });
  return { get: 'fixtures', parameters: { id: String(fixtureId) }, response: [{
    // The day only. The report does not know the kick-off time.
    fixture: { id: Number(fixtureId), date: m[3], status: { short: 'FT' } },
    league: { id: Number(league?.externalId) || 0, name: league?.name || row.league || '',
      logo: league ? `${media}/leagues/${league.externalId}.png` : undefined },
    teams: { home: team(home), away: team(away) },
    goals: { home: Number(m[1]), away: Number(m[2]) },
  }] };
}

/** @param {boolean} reader  false for a crawler, which may not use the readers' lane. */
async function fetchMatchAggregate(fixtureId, tier = 'low', reader = true) {
  const cacheKey = `agg_match_${fixtureId}`;
  // Is this fixture currently LIVE? (checked against the already-cached live list —
  // free). Live matches are what visitors came for: their first-view build (5 calls,
  // bounded) rides the ESSENTIAL pacing tier so a marquee game never shows an empty
  // stats page during a hot hour (Brazil–Norway, 2026-07-06). Finished/old matches
  // stay non-essential — cached data or a one-hour wait is fine for those.
  let isLiveNow = false;
  try {
    const tz = 'Asia/Kathmandu';
    const liveResp = cacheGet('fixtures?live=all&timezone=' + tz)?.data
      || lastGood.get('fixtures?live=all&timezone=' + tz)?.data
      || (cacheGet('agg_homepage:' + tz)?.data || lastGood.get('agg_homepage:' + tz)?.data)?.live;
    isLiveNow = !!(liveResp?.response || []).some(f => String(f?.fixture?.id) === String(fixtureId));
  } catch { /* default non-essential */ }
  const opts = isLiveNow ? { essential: true } : { tier };

  const [fixture, events, stats, lineups, players] = await Promise.allSettled([
    fetchUpstream('fixtures', { id: String(fixtureId) }, opts),
    fetchUpstream('fixtures/events', { fixture: String(fixtureId) }, opts),
    fetchUpstream('fixtures/statistics', { fixture: String(fixtureId) }, opts),
    fetchUpstream('fixtures/lineups', { fixture: String(fixtureId) }, opts),
    fetchUpstream('fixtures/players', { fixture: String(fixtureId) }, opts),
  ]);
  const result = {
    fixture: fixture.status === 'fulfilled' ? fixture.value : [],
    events: events.status === 'fulfilled' ? events.value : [],
    stats: stats.status === 'fulfilled' ? stats.value : [],
    lineups: lineups.status === 'fulfilled' ? lineups.value : [],
    players: players.status === 'fulfilled' ? players.value : [],
  };
  // The low lane may refuse the extras, but never the match itself: without the
  // fixture the page says "Match not found", to readers as well as crawlers. A
  // finished copy from the lists is final, and a report answers for an older
  // one. Otherwise it is one call in the normal lane, and whatever copy the
  // lists hold if that is refused too.
  if (fixture.status !== 'fulfilled') {
    const known = fixtureFromLists(fixtureId);
    const done = ['FT', 'AET', 'PEN'].includes(known?.response[0].fixture?.status?.short);
    const told = done ? null : fixtureFromReport(fixtureId);
    // Not cached: it is free to make again, and must not pass for the full data.
    if (told) return { ...result, fixture: told };
    result.fixture = done || !reader ? known || []
      : await fetchUpstream('fixtures', { id: String(fixtureId) }).catch(() => known || []);
  }
  const statusShort = result.fixture?.response?.[0]?.fixture?.status?.short;
  const isLive = isLiveStatus(statusShort);
  // LF Momentum: seed the series on first view of a live match (poller extends it).
  if (isLive && result.stats?.response?.length) {
    recordMomentumSample(
      Number(fixtureId), result.stats,
      result.fixture?.response?.[0]?.fixture?.status?.elapsed,
      result.fixture?.response?.[0]?.teams?.home?.id
    );
  }
  const FINISHED_TTL = { fresh: 2592000, stale: 2592000 }; // ~30d — immutable
  // Live: fresh tracks the poll interval, but STALE stays long (15min) — a live match
  // beyond the MAX_LIVE_DETAIL poller cap used to expire in ~6min and cost a full
  // 5-call rebuild per viewer wave, over and over (part of the 2026-07-04 burn).
  // Now over-cap matches serve slightly stale detail instead of re-spending; the
  // scoreline itself stays current via the live=all list.
  const liveSecs = Math.ceil(LIVE_DETAIL_POLL_MS / 1000);
  const LIVE_TTL = { fresh: liveSecs, stale: 900 };

  // A paced refusal and a fixture that genuinely does not exist both arrive here
  // as the same empty shape, and telling them apart is the whole point. Storing
  // the first under FINISHED_TTL gave a rate-limiter decision a thirty-day lease:
  // the low tier refuses old-match builds first, by design, and the empty result
  // it produced was then cached as immutable finished-match data. Every later
  // view, reader or crawler, served "Match not found" from that cache for a
  // month. 1,654 match pages were sitting in Search Console as soft 404s on
  // 10 December 2026 because of it, with their fixtures available the whole time.
  //
  // So: never asked -> store nothing and let the next view try again. Asked and
  // told there is no such fixture -> that is a real answer, but a short-lived one.
  if (!result.fixture?.response) return result;
  const NOT_FOUND_TTL = { fresh: 3600, stale: 3600 };
  // A month only for a finished match held whole. One not yet played, or missing
  // a part the lane refused, is asked for again.
  const PARTIAL_TTL = { fresh: 300, stale: 300 };
  const haveFixture = !!result.fixture.response.length;
  cacheSet(cacheKey, result, !haveFixture ? NOT_FOUND_TTL
    : isLive ? LIVE_TTL : needsFetch(result) ? PARTIAL_TTL : FINISHED_TTL);
  return result;
}

// Background live-detail poller. Refreshes the score (from the already-fetched live
// list — free), events, and stats for live matches that a user has actually viewed
// (i.e. have an agg_match_* cache entry), capped at MAX_LIVE_DETAIL. This replaces
// the old behaviour where every viewer of a live match re-triggered a 5-call burst
// every ~30s; now call volume is bounded to (viewed live matches × 2) per run.
async function liveDetailPoller() {
  if (!backgroundJobsAllowed()) return; // yields to the reserve when budget is low
  try {
    // Live fixture list comes from the homepage poll's cached `fixtures?live=all`.
    const tz = 'Asia/Kathmandu';
    const liveKey = 'fixtures?live=all&timezone=' + tz;
    let liveResp = cacheGet(liveKey)?.data || lastGood.get(liveKey)?.data;
    // Fallback: pull the live array out of the homepage snapshot aggregate.
    if (!liveResp) {
      const agg = cacheGet('agg_homepage:' + tz)?.data || lastGood.get('agg_homepage:' + tz)?.data;
      liveResp = agg?.live;
    }
    const liveList = liveResp?.response || [];
    if (!liveList.length) return;

    // Only refresh matches that are live, cached (viewed at least once), AND served
    // to someone within the active-view window. No pre-warming, no ghost viewers.
    const candidates = [];
    const now = Date.now();
    for (const f of liveList) {
      const fid = f?.fixture?.id;
      if (!fid) continue;
      if (!isLiveStatus(f?.fixture?.status?.short)) continue;
      if (!cacheGet(`agg_match_${fid}`) && !lastGood.get(`agg_match_${fid}`)) continue;
      const served = aggLastServed.get(String(fid));
      if (!served || now - served > ACTIVE_VIEW_WINDOW_MS) continue; // nobody watching
      candidates.push({ fid, live: f });
      if (candidates.length >= MAX_LIVE_DETAIL) break;
    }
    if (!candidates.length) return;

    const liveSecs = Math.ceil(LIVE_DETAIL_POLL_MS / 1000);
    // Long stale window here too (matches fetchMatchAggregate): when this poller
    // later skips a match (viewer left / over cap), its entry must serve stale
    // instead of expiring into a fresh 5-call rebuild on the next visit.
    const LIVE_TTL = { fresh: liveSecs, stale: 900 };

    for (const { fid, live } of candidates) {
      if (!backgroundJobsAllowed()) break; // re-check between matches
      const cacheKey = `agg_match_${fid}`;
      const prev = cacheGet(cacheKey)?.data || lastGood.get(cacheKey)?.data || {};
      try {
        // Two calls per live match: the moving parts. Lineups/players (heavier and
        // far more stable mid-match) are kept from the first full aggregate; the
        // score/status comes from the live-list object we already have (free).
        const [events, stats] = await Promise.allSettled([
          fetchUpstream('fixtures/events', { fixture: String(fid) }),
          fetchUpstream('fixtures/statistics', { fixture: String(fid) }),
        ]);
        // LF Momentum: sample dominance from the stats we just fetched (free).
        if (stats.status === 'fulfilled') {
          recordMomentumSample(fid, stats.value, live?.fixture?.status?.elapsed, live?.teams?.home?.id);
        }
        // Splice the fresh live fixture object into the existing fixture payload so
        // the detail page shows the current score without a separate fixtures?id call.
        let fixturePayload = prev.fixture;
        if (fixturePayload?.response?.[0]) {
          fixturePayload = { ...fixturePayload, response: [{ ...fixturePayload.response[0], ...live }] };
        } else {
          fixturePayload = { get: 'fixtures', parameters: { id: String(fid) }, response: [live] };
        }
        const merged = {
          fixture: fixturePayload,
          events: events.status === 'fulfilled' ? events.value : (prev.events || []),
          stats: stats.status === 'fulfilled' ? stats.value : (prev.stats || []),
          lineups: prev.lineups || [],
          players: prev.players || [],
        };
        cacheSet(cacheKey, merged, LIVE_TTL);
      } catch {
        // leave the previous cached aggregate in place on failure
      }
    }
  } catch (e) {
    console.error('liveDetailPoller error:', e.message);
  }
}

// Build the aggregated homepage payload for a given timezone (cached + warmable).
// ─── football-data.org fallback adapter ─────────────────────────────────────
// Free official backup feed (fixtures/results/standings) for when API-Football is
// down or its budget is exhausted. Covers the World Cup (competition code WC) plus
// the big-5 leagues. Maps their v4 schema into the API-Football envelope the site
// already consumes, so nothing downstream changes. Self-throttled to the free
// tier's 10 req/min via their response headers, as their docs require.
const FD_TOKEN = process.env.FOOTBALL_DATA_TOKEN || '';
const FD_BASE = 'https://api.football-data.org/v4';
const FD_COMP = { '1': 'WC', '39': 'PL', '140': 'PD', '135': 'SA', '78': 'BL1', '61': 'FL1' };
let _fdWindow = { start: Date.now(), spent: 0 };
function fdAllows() {
  const now = Date.now();
  if (now - _fdWindow.start >= 60 * 1000) _fdWindow = { start: now, spent: 0 };
  return _fdWindow.spent < 8; // stay under their 10/min with headroom
}
async function fdFetch(pathname) {
  if (!FD_TOKEN || !fdAllows()) return null;
  _fdWindow.spent++;
  try {
    const res = await fetch(`${FD_BASE}${pathname}`, { headers: { 'X-Auth-Token': FD_TOKEN } });
    if (!res.ok) return null;
    return await res.json();
  } catch { return null; }
}
const FD_STATUS = { SCHEDULED: 'NS', TIMED: 'NS', IN_PLAY: '2H', PAUSED: 'HT', FINISHED: 'FT', SUSPENDED: 'INT', POSTPONED: 'PST', CANCELLED: 'CANC', AWARDED: 'FT' };
function fdMapMatch(m) {
  const st = FD_STATUS[m.status] || 'NS';
  const finished = st === 'FT';
  const hg = m.score?.fullTime?.home ?? null, ag = m.score?.fullTime?.away ?? null;
  return {
    fixture: {
      id: m.id, date: m.utcDate,
      status: { short: st, long: m.status, elapsed: m.minute || null },
      venue: { name: m.venue || null, city: null },
    },
    league: { id: 1, name: m.competition?.name || 'FIFA World Cup', season: m.season?.startDate?.slice(0, 4) || '2026', round: m.stage ? String(m.stage).replace(/_/g, ' ').toLowerCase().replace(/\b\w/g, c => c.toUpperCase()) : (m.matchday ? `Matchday ${m.matchday}` : '') },
    teams: {
      home: { id: m.homeTeam?.id, name: m.homeTeam?.shortName || m.homeTeam?.name, logo: m.homeTeam?.crest || null, winner: finished ? m.score?.winner === 'HOME_TEAM' : null },
      away: { id: m.awayTeam?.id, name: m.awayTeam?.shortName || m.awayTeam?.name, logo: m.awayTeam?.crest || null, winner: finished ? m.score?.winner === 'AWAY_TEAM' : null },
    },
    goals: { home: hg, away: ag },
    score: { fulltime: { home: hg, away: ag }, penalty: { home: m.score?.penalties?.home ?? null, away: m.score?.penalties?.away ?? null } },
    _source: 'football-data.org',
  };
}
// Fetch fixtures for a competition; optionally filter to a single date (YYYY-MM-DD).
async function fdFixtures(leagueId, dateStr) {
  const comp = FD_COMP[String(leagueId)];
  if (!comp) return null;
  const q = dateStr ? `?dateFrom=${dateStr}&dateTo=${dateStr}` : '';
  const data = await fdFetch(`/competitions/${comp}/matches${q}`);
  if (!data?.matches) return null;
  return { get: 'fixtures', results: data.matches.length, response: data.matches.map(fdMapMatch) };
}
async function fdLiveFixtures() {
  // No live filter on free tier; approximate "live" as WC matches in play today.
  const data = await fdFetch('/competitions/WC/matches?status=IN_PLAY');
  if (!data?.matches) return { get: 'fixtures', results: 0, response: [] };
  return { get: 'fixtures', results: data.matches.length, response: data.matches.map(fdMapMatch) };
}
async function fdStandings(leagueId) {
  const comp = FD_COMP[String(leagueId)];
  if (!comp) return null;
  const data = await fdFetch(`/competitions/${comp}/standings`);
  const groups = data?.standings;
  if (!Array.isArray(groups) || !groups.length) return null;
  const mapRow = (r) => ({
    rank: r.position, team: { id: r.team?.id, name: r.team?.shortName || r.team?.name, logo: r.team?.crest || null },
    points: r.points, goalsDiff: r.goalDifference, group: null,
    all: { played: r.playedGames, win: r.won, draw: r.draw, lose: r.lost, goals: { for: r.goalsFor, against: r.goalsAgainst } },
  });
  const standings = groups.map(g => (g.table || []).map(row => ({ ...mapRow(row), group: g.group || g.stage || null })));
  return { get: 'standings', response: [{ league: { id: Number(leagueId), season: 2026, standings } }] };
}

async function buildHomepageData(tz) {
  const cacheKey = 'agg_homepage:' + tz;
  let today;
  try {
    today = new Date(new Date().toLocaleString('en-US', { timeZone: tz })).toLocaleDateString('en-CA');
  } catch {
    today = new Date().toLocaleDateString('en-CA');
  }
  const SEASON = String(currentSeason());
  const leagues = [
    { id: 39, name: 'Premier League', season: SEASON },
    { id: 140, name: 'La Liga', season: SEASON },
    { id: 135, name: 'Serie A', season: SEASON },
    { id: 78, name: 'Bundesliga', season: SEASON },
    { id: 61, name: 'Ligue 1', season: SEASON },
  ];

  // World Cup ARCHIVED (2026 finished): no longer fetched or featured on the
  // homepage. The /worldcup pages still serve its standings/bracket live. To
  // re-feature for 2030, restore the standings fetch + fallback here and flip
  // worldCupActive back on.
  const wcActive = false, wcStandings = null;

  // Domestic league scorers/standings barely change and aren't even shown during
  // the WC — cache them for 6h so warming doesn't refetch them every few minutes.
  const domesticTtl = { fresh: 21600, stale: 43200 };

  // Live fixtures: this runs only from background pollers now (the user homepage
  // route never triggers a build), so its frequency is bounded by HOMEPAGE_POLL_MS.
  // Cache fresh for ~the poll interval when matches are live; longer when idle.
  const liveKey = 'fixtures?live=all&timezone=' + tz;
  let liveData;
  const liveHit = cacheGet(liveKey);
  if (liveHit) {
    liveData = liveHit.data;
  } else if (!userFetchAllowed()) {
    // Out of budget — reuse the last known live list rather than spending a call.
    liveData = lastGood.get(liveKey)?.data || { response: [] };
  } else {
    try {
      liveData = await fetchUpstream('fixtures', { live: 'all', timezone: tz });
      const hasLive = (liveData?.response || []).length > 0;
      const liveSecs = Math.ceil(HOMEPAGE_POLL_MS / 1000);
      cacheSet(liveKey, liveData, hasLive ? { fresh: liveSecs, stale: liveSecs } : { fresh: 300, stale: 600 });
    } catch { liveData = lastGood.get(liveKey)?.data || { response: [] }; }
  }

  const [todayMatches, ...rest] = await Promise.allSettled([
    cachedUpstream('fixtures', { date: today, timezone: tz }, { fresh: 60, stale: 300 }),
    ...leagues.map(l => cachedUpstream('players/topscorers', { league: String(l.id), season: l.season }, domesticTtl)),
    ...leagues.map(l => cachedUpstream('standings', { league: String(l.id), season: l.season }, domesticTtl)),
  ]);
  let live = { status: 'fulfilled', value: liveData };

  // ── Fallback layer: when API-Football returns nothing (down / budget gone) and
  // the WC is on, backfill live + today from football-data.org so the homepage
  // shows real fixtures/results instead of freezing. Scores may lag (free tier).
  let todayVal = todayMatches.status === 'fulfilled' ? todayMatches.value : { response: [] };
  const liveEmpty = !(live.value?.response || []).length;
  const todayEmpty = !(todayVal?.response || []).length;
  if (FD_TOKEN && (liveEmpty || todayEmpty)) {
    try {
      if (liveEmpty) {
        const fdLive = await fdLiveFixtures();
        if (fdLive?.response?.length) live = { status: 'fulfilled', value: fdLive };
      }
      if (todayEmpty) {
        const fdToday = await fdFixtures('1', today);
        if (fdToday?.response?.length) todayVal = fdToday;
      }
    } catch {}
  }

  // Goal / full-time push notifications, derived from the live+today data this poll
  // already fetched. Fire-and-forget so a push hiccup can never delay the homepage.
  detectLiveEventsAndNotify(live.value, todayVal).catch(() => {});

  const result = {
    live: live.status === 'fulfilled' ? live.value : [],
    today: todayVal,
    scorers: {},
    standings: {},
    worldCupActive: wcActive,
    wcScorers: null,
    wcStandings: wcActive ? wcStandings : null,
  };

  if (wcActive) {
    try {
      let computed = cacheGet('computed:wc-topstats');
      if (!computed) {
        const d = await computeWorldCupTopStats();
        cacheSet('computed:wc-topstats', d, { fresh: 90, stale: 600 });
        computed = { data: d };
      }
      result.wcScorers = computed.data?.topscorers || [];
    } catch {}
  }

  const hasStandings = (v) => !!(v?.response?.[0]?.league?.standings?.[0]?.length);
  const hasScorers = (v) => !!(v?.response?.length);

  // Fill from the computed current season; if a league has no data yet (the annual
  // rollover gap — new season created but no games played), fall back to last
  // season so the widget never goes blank. Once games are played, it switches to
  // the new season automatically. This is what makes the rollover self-healing.
  await Promise.all(leagues.map(async (l, i) => {
    const scorerRes = rest[i];
    const standRes = rest[i + leagues.length];
    let scorerVal = scorerRes?.status === 'fulfilled' ? scorerRes.value : null;
    let standVal = standRes?.status === 'fulfilled' ? standRes.value : null;

    if (!hasScorers(scorerVal)) {
      try {
        const fb = await cachedUpstream('players/topscorers', { league: String(l.id), season: String(prevSeason()) }, domesticTtl);
        if (hasScorers(fb)) scorerVal = fb;
      } catch {}
    }
    if (!hasStandings(standVal)) {
      try {
        const fb = await cachedUpstream('standings', { league: String(l.id), season: String(prevSeason()) }, domesticTtl);
        if (hasStandings(fb)) standVal = fb;
      } catch {}
    }
    if (scorerVal) result.scorers[l.id] = scorerVal;
    if (standVal) result.standings[l.id] = standVal;
  }));

  cacheSet(cacheKey, result, { fresh: 60, stale: 300 });
  // Persist a snapshot so a server restart can serve instant data with no API call.
  // Only snapshot if we actually got meaningful data (avoid storing empties).
  if (result.worldCupActive || (result.live?.response?.length) || (result.today?.response?.length)
      || Object.keys(result.standings).length || Object.keys(result.scorers).length) {
    homepageAgg = { data: result, at: Date.now() }; // pin the freshest GOOD aggregate
    saveSnapshot(cacheKey, result);
  }
  return result;
}

// ─── Persistent snapshots (survive restarts, zero API cost) ─────────────────
// One JSON file per key under server/.snapshots, local since 10 December 2026.
// These were rows in Supabase `cache_snapshots`: an HTTP round trip to another
// provider, on every save, to store data this process already held in memory --
// for a cache that belongs to this one box and is rebuilt from the API anyway.
const SNAPSHOT_DIR = path.join(path.dirname(new URL(import.meta.url).pathname), '.snapshots');
try {
  fs.mkdirSync(SNAPSHOT_DIR, { recursive: true });
} catch (e) {
  console.error('[SNAPSHOT] mkdir failed, snapshots disabled this run:', e.message);
}
const snapshotFile = (key) => path.join(SNAPSHOT_DIR, encodeURIComponent(key) + '.json');

/** One stored row, or null if the file is missing or unreadable. A snapshot is a
 *  cache entry, so a bad one is dropped rather than raised: the API refills it. */
function readSnapshotFile(name) {
  try {
    const row = JSON.parse(fs.readFileSync(path.join(SNAPSHOT_DIR, name), 'utf8'));
    return row && row.key ? row : null;
  } catch { return null; }
}

/** The last `limit` sealed quota days, newest first. Read here rather than in the
 *  request handler, where `path` is a local variable shadowing the module. */
function readQuotaDays(limit = 14) {
  try {
    const prefix = encodeURIComponent('quota_day:');
    return fs.readdirSync(SNAPSHOT_DIR)
      .filter(n => n.startsWith(prefix) && n.endsWith('.json'))
      .sort().reverse().slice(0, limit)
      .map(readSnapshotFile).filter(Boolean).map(r => r.data);
  } catch { return []; }
}

let _snapshotDebounce = {};
function saveSnapshot(key, data) {
  // Debounce writes per key (max once per 60s per key)
  const now = Date.now();
  if (_snapshotDebounce[key] && now - _snapshotDebounce[key] < 60000) return;
  _snapshotDebounce[key] = now;
  const row = { key, data, updated_at: new Date().toISOString() };
  // Write then rename, so a restart in the middle of a write cannot leave a
  // truncated file to fail parsing on the next startup.
  const target = snapshotFile(key);
  try {
    fs.writeFileSync(`${target}.tmp`, JSON.stringify(row));
    fs.renameSync(`${target}.tmp`, target);
  } catch (e) {
    console.error('[SNAPSHOT] save error:', e.message);
  }
}

async function loadSnapshotsIntoCache() {
  try {
    const rows = fs.readdirSync(SNAPSHOT_DIR)
      .filter(n => n.endsWith('.json'))
      .map(readSnapshotFile)
      .filter(Boolean);
    if (Array.isArray(rows)) {
      for (const r of rows) {
        if (!r.key || !r.data) continue;
        if (r.key.startsWith('quota_day:')) continue; // history rows, not cache entries
        // Immutable finished-match data (fixplayers:*) never changes, so load it with a
        // long TTL — it should never expire and re-trigger an API call. Everything else
        // gets a short fresh window so the background loop refreshes it soon.
        const immutable = r.key.startsWith('fixplayers:');
        const freshMs = immutable ? 2592000 * 1000 : 30 * 1000;
        const staleMs = immutable ? 2592000 * 1000 : 3600 * 1000;
        cache.set(r.key, {
          data: r.data,
          fetchedAt: Date.now(),
          freshUntil: Date.now() + freshMs,
          staleUntil: Date.now() + staleMs,
        });
        lastGood.set(r.key, { data: r.data, savedAt: Date.parse(r.updated_at) || Date.now() });
        if (r.key.startsWith('agg_homepage:')) {
          homepageAgg = { data: r.data, at: Date.parse(r.updated_at) || Date.now() };
        }
      }
      const fpCount = rows.filter(r => r.key?.startsWith('fixplayers:')).length;
      console.log(`[SNAPSHOT] Loaded ${rows.length} snapshot(s) into cache on startup (${fpCount} fixplayers)`);
    }
  } catch (e) {
    console.error('[SNAPSHOT] load error:', e.message);
  }
}

// Cold-path only: pull the persisted homepage snapshot straight from the DB (zero API
// cost). Throttled to once per 30s so a burst of cold requests isn't a re-read each.
async function loadHomepageSnapshotOnce(cacheKey) {
  const now = Date.now();
  if (now - _homepageSnapLoadAt < 30000) return homepageAgg?.data || null;
  _homepageSnapLoadAt = now;
  try {
    const row = readSnapshotFile(`${encodeURIComponent(cacheKey)}.json`);
    if (row?.data) {
      homepageAgg = { data: row.data, at: Date.parse(row.updated_at) || now };
      cacheSet(cacheKey, row.data, { fresh: 60, stale: 300 });
      return row.data;
    }
  } catch (e) {
    console.error('[SNAPSHOT] homepage on-demand load error:', e.message);
  }
  return homepageAgg?.data || null;
}



// ─── Match Report Generator (saves finished matches to posts table) ─────────
const REPORT_LEAGUE_IDS = new Set([
  1,        // World Cup
  2, 3, 848,// UCL, UEL, Conference
  39, 140, 135, 78, 61, // top 5
  45, 48, 143, 137, 81, 66, // major domestic cups
  4, 5, 9, 6, 13,           // Euro, Nations League, Copa America, AFCON, Libertadores
]);

function reportSlugify(t) {
  return t.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s-]/g, '').trim().replace(/\s+/g, '-').replace(/-+/g, '-').slice(0, 90);
}

// Pull a clean stat value from a fixtures/statistics team block
function statVal(teamStats, type) {
  if (!teamStats?.statistics) return null;
  const row = teamStats.statistics.find(s => s.type === type);
  if (!row) return null;
  let v = row.value;
  if (v === null || v === undefined) return null;
  if (typeof v === 'string' && v.includes('%')) return parseInt(v);
  return v;
}

const VAR = (arr) => arr[Math.floor(Math.random() * arr.length)];

// Build a premium, data-driven match report applying journalistic translation rules.
// Resolve the TRUE outcome of a finished match, accounting for knockout ties that
// go to extra time or penalties. API-Football keeps `goals` as the score after 90
// (and after ET), so a penalty shootout leaves goals level (e.g. 1-1) even though a
// winner exists. The decisive info lives in status.short (AET/PEN), score.penalty,
// and teams.*.winner. Returns the side that actually advanced.
function decideMatch(f) {
  const st = f.fixture?.status?.short;                 // FT | AET | PEN
  const hs = f.goals?.home, as_ = f.goals?.away;       // score incl. ET, excl. pens
  const ph = f.score?.penalty?.home, pa = f.score?.penalty?.away;
  const wentPens = st === 'PEN' || (ph != null && pa != null);
  const wentAET = st === 'AET' || st === 'PEN';        // PEN implies ET was played
  let winnerSide = null;                               // 'home' | 'away' | null (true draw)
  if (f.teams?.home?.winner === true) winnerSide = 'home';
  else if (f.teams?.away?.winner === true) winnerSide = 'away';
  else if (wentPens && ph != null && pa != null && ph !== pa) winnerSide = ph > pa ? 'home' : 'away';
  else if (hs != null && as_ != null && hs !== as_) winnerSide = hs > as_ ? 'home' : 'away';
  return {
    statusShort: st, hs, as_, penHome: ph, penAway: pa,
    wentPens, wentAET, winnerSide,
    isDraw: winnerSide === null,                       // only a draw if nobody advanced
  };
}

async function buildPremiumReport(f) {
  const home = f.teams?.home?.name, away = f.teams?.away?.name;
  const hs = f.goals?.home, as_ = f.goals?.away;
  if (hs === null || as_ === null || !home || !away) return null;
  const fid = f.fixture?.id;
  const comp = f.league?.name || 'the match';
  const round = f.league?.round || '';
  const D = decideMatch(f);
  const isDraw = D.isDraw;
  const homeWon = D.winnerSide === 'home';
  const winner = homeWon ? home : away, loser = homeWon ? away : home;
  const winScore = homeWon ? hs : as_, loseScore = homeWon ? as_ : hs;
  const wentPens = D.wentPens, wentAET = D.wentAET;
  const penWin = homeWon ? D.penHome : D.penAway, penLose = homeWon ? D.penAway : D.penHome;
  // suffix for winner-context prose, e.g. " on penalties (4-3)" / " after extra time"
  const decisionTag = wentPens ? ` on penalties (${penWin}-${penLose})` : (wentAET ? ' after extra time' : '');
  const margin = Math.abs(hs - as_), total = hs + as_;
  const date = f.fixture?.date ? new Date(f.fixture.date).toISOString() : new Date().toISOString();
  const venue = f.fixture?.venue?.name ? `${f.fixture.venue.name}${f.fixture.venue.city ? ', ' + f.fixture.venue.city : ''}` : null;

  // Events + statistics for a finished match are immutable — cache permanently per fixture.
  let events = [], statsResp = [];
  const evKey = `fixevents:${fid}`, stKey = `fixstats:${fid}`;
  const evCached = cacheGet(evKey);
  if (evCached) { events = evCached.data; }
  else { try { const e = await fetchUpstream('fixtures/events', { fixture: String(fid) }, { essential: true }); events = e?.response || []; cacheSet(evKey, events, { fresh: 2592000, stale: 2592000 }); } catch {} }
  const stCached = cacheGet(stKey);
  if (stCached) { statsResp = stCached.data; }
  else { try { const s = await fetchUpstream('fixtures/statistics', { fixture: String(fid) }, { essential: true }); statsResp = s?.response || []; cacheSet(stKey, statsResp, { fresh: 2592000, stale: 2592000 }); } catch {} }

  const homeId = f.teams?.home?.id, awayId = f.teams?.away?.id;
  const hStat = statsResp.find(s => s.team?.id === homeId);
  const aStat = statsResp.find(s => s.team?.id === awayId);

  const S = (block, label) => {
    const map = {
      possession: 'Ball Possession', shots: 'Total Shots', sot: 'Shots on Goal',
      corners: 'Corner Kicks', fouls: 'Fouls', passAcc: 'Passes %', saves: 'Goalkeeper Saves',
    };
    return statVal(block, map[label]);
  };
  const hPoss = S(hStat, 'possession'), aPoss = S(aStat, 'possession');
  const hShots = S(hStat, 'shots'), aShots = S(aStat, 'shots');
  const hSot = S(hStat, 'sot'), aSot = S(aStat, 'sot');
  const hCorners = S(hStat, 'corners'), aCorners = S(aStat, 'corners');
  const hFouls = S(hStat, 'fouls'), aFouls = S(aStat, 'fouls');
  const hPass = S(hStat, 'passAcc'), aPass = S(aStat, 'passAcc');

  // ── Goal scorers + types from events ──
  const goals = events.filter(e => e.type === 'Goal');
  const scorerMap = {}; // "name|team" -> { name, team, count, penalty, own }
  for (const g of goals) {
    const nm = g.player?.name || 'Unknown';
    const tm = goalSide(g, homeId);
    const key = nm + '|' + tm;
    if (!scorerMap[key]) scorerMap[key] = { name: nm, team: tm, count: 0, penalty: 0, own: 0, minutes: [] };
    scorerMap[key].count++;
    if (g.detail === 'Penalty') scorerMap[key].penalty++;
    if (g.detail === 'Own Goal') scorerMap[key].own++;
    if (g.time?.elapsed) scorerMap[key].minutes.push(g.time.elapsed + (g.time.extra || 0));
  }
  const scorers = Object.values(scorerMap);
  // Sanity guard: a player cannot score more goals than their team's final total.
  // The events feed can contain duplicates, VAR-overturned entries, or mislabeled
  // rows that inflate a scorer's count (e.g. a "hat-trick" in a 2-0 game). Clamp each
  // scorer's count to the team total so milestones (brace/hat-trick) are never overstated.
  for (const s of scorers) {
    const teamTotal = s.team === 'home' ? hs : as_;
    if (typeof teamTotal === 'number' && s.count > teamTotal) s.count = teamTotal;
  }
  const teamScorers = (side) => scorers.filter(s => s.team === side);

  // ── STORY ANGLE ENGINE ──
  // Reconstruct the running score from goal events (chronologically) to detect the
  // match's actual narrative — comebacks, late winners, lead changes, red-card
  // turning points, smash-and-grab wins. This is what turns "Team A beat Team B"
  // into a story, using only data already fetched. Shootout goals are excluded
  // (they'd corrupt the regulation timeline); duplicate/over-counted goal rows are
  // clamped to each side's final total.
  const regGoals = goals
    .filter(g => !(g.comments || '').toLowerCase().includes('penalty shootout'))
    .map(g => ({
      // An own goal counts for the other side. Reading g.team directly here
      // reconstructed a score that never happened, and every angle below --
      // lead changes, comebacks, the decisive goal -- came from it.
      side: goalSide(g, homeId),
      min: (g.time?.elapsed || 0) + (g.time?.extra || 0),
      rawMin: g.time?.elapsed || 0,
      extra: g.time?.extra || 0,
      player: g.player?.name || '',
    }))
    .sort((a, b) => a.min - b.min);
  const reds = events
    .filter(e => e.type === 'Card' && /red/i.test(e.detail || ''))
    .map(e => ({
      side: e.team?.id === homeId ? 'home' : 'away',
      min: (e.time?.elapsed || 0) + (e.time?.extra || 0),
      player: e.player?.name || '',
    }))
    .sort((a, b) => a.min - b.min);

  const timeline = [];
  {
    let th = 0, ta = 0;
    for (const g of regGoals) {
      if (g.side === 'home' && th >= hs) continue; // clamp dupes
      if (g.side === 'away' && ta >= as_) continue;
      if (g.side === 'home') th++; else ta++;
      timeline.push({ ...g, h: th, a: ta });
    }
  }
  const minLabel = (g) => g.extra ? `${g.rawMin}+${g.extra}'` : `${g.min}'`;
  const lastName = (n) => (n || '').split(' ').slice(-1)[0];

  // Angle flags (winner-perspective where applicable)
  let leadChanges = 0, prevLead = 0, maxWinnerDeficit = 0, maxHomeLead = 0, maxAwayLead = 0;
  for (const t of timeline) {
    const lead = Math.sign(t.h - t.a);
    if (lead !== 0 && prevLead !== 0 && lead !== prevLead) leadChanges++;
    if (lead !== 0) prevLead = lead;
    maxHomeLead = Math.max(maxHomeLead, t.h - t.a);
    maxAwayLead = Math.max(maxAwayLead, t.a - t.h);
    if (!isDraw) {
      const deficit = homeWon ? (t.a - t.h) : (t.h - t.a);
      maxWinnerDeficit = Math.max(maxWinnerDeficit, deficit);
    }
  }
  const comebackWin = !isDraw && !wentPens && maxWinnerDeficit >= 1;
  // Decisive goal: the last goal that put the winner ahead for good
  let decisiveGoal = null;
  if (!isDraw && !wentPens) {
    for (const t of timeline) {
      const ahead = homeWon ? t.h > t.a : t.a > t.h;
      if (ahead && !decisiveGoal) decisiveGoal = t;
      else if (!ahead) decisiveGoal = null;
      else if (ahead && decisiveGoal) { /* keep first goal of the final ahead-run */ }
    }
  }
  const lateWinner = decisiveGoal && decisiveGoal.min >= 85;
  const lastGoal = timeline[timeline.length - 1] || null;
  const lateEqualiser = isDraw && total > 0 && lastGoal && lastGoal.min >= 85;
  const drawSalvagedFrom = isDraw ? Math.max(maxHomeLead >= 2 ? maxHomeLead : 0, maxAwayLead >= 2 ? maxAwayLead : 0) : 0;
  const loserRed = reds.find(r => !isDraw && r.side === (homeWon ? 'away' : 'home'));
  const winnerRed = reds.find(r => !isDraw && r.side === (homeWon ? 'home' : 'away'));
  const smashAndGrab = !isDraw && !wentPens && hPoss != null && aPoss != null
    && ((homeWon && hPoss <= 40 && (hShots ?? 99) < (aShots ?? 0)) || (!homeWon && aPoss <= 40 && (aShots ?? 99) < (hShots ?? 0)));

  // Describe a scorer with milestone translation
  const describeScorer = (s) => {
    const last = s.name.split(' ').slice(-1)[0];
    let phrase = last;
    if (s.own > 0 && s.count === s.own) return `an unfortunate own goal from ${last}`;
    if (s.count >= 3) phrase = `a stunning hat-trick from ${last}`;
    else if (s.count === 2) phrase = `a clinical brace from ${last}`;
    else {
      if (s.penalty > 0) phrase = `${last} from the penalty spot`;
      else phrase = `${last}`;
    }
    return phrase;
  };
  const scorerList = (side) => {
    const list = teamScorers(side).filter(s => s.own === 0);
    if (!list.length) return '';
    const parts = list.map(describeScorer);
    if (parts.length === 1) return parts[0];
    return parts.slice(0, -1).join(', ') + ' and ' + parts.slice(-1);
  };

  // ── TITLE ── (story angle first, result-shape as fallback)
  // Own goals are not a player's own tally, so they cannot make a milestone.
  const hatTrickHero = scorers.find(s => s.own === 0 && s.count >= 3);
  const braceHero = scorers.find(s => s.own === 0 && s.count === 2);
  const decLast = decisiveGoal ? lastName(decisiveGoal.player).toUpperCase() : '';
  let title;
  if (hatTrickHero) title = `${hatTrickHero.name.split(' ').slice(-1)[0].toUpperCase()} HAT-TRICK FIRES ${winner.toUpperCase()} PAST ${loser.toUpperCase()}`;
  else if (wentPens) title = `${winner.toUpperCase()} BEAT ${loser.toUpperCase()} ON PENALTIES AFTER ${hs}-${as_} DEADLOCK`;
  else if (winnerRed) title = `TEN-MAN ${winner.toUpperCase()} STUN ${loser.toUpperCase()} ${winScore}-${loseScore}`;
  else if (comebackWin && maxWinnerDeficit >= 2) title = `${winner.toUpperCase()} ROAR BACK FROM ${maxWinnerDeficit} DOWN TO SINK ${loser.toUpperCase()}`;
  else if (comebackWin && lateWinner) title = `${decLast} COMPLETES ${winner.toUpperCase()} COMEBACK IN ${minLabel(decisiveGoal)} DRAMA`;
  else if (comebackWin) title = `${winner.toUpperCase()} COME FROM BEHIND TO BEAT ${loser.toUpperCase()} ${winScore}-${loseScore}`;
  else if (lateWinner) title = `${decLast} STRIKES IN ${minLabel(decisiveGoal)} TO BREAK ${loser.toUpperCase()} HEARTS`;
  else if (drawSalvagedFrom >= 2) title = `${(maxHomeLead >= 2 ? away : home).toUpperCase()} FIGHT BACK FROM ${drawSalvagedFrom} DOWN TO DENY ${(maxHomeLead >= 2 ? home : away).toUpperCase()}`;
  else if (lateEqualiser) title = `${lastName(lastGoal.player).toUpperCase()} RESCUES ${minLabel(lastGoal)} POINT FOR ${(lastGoal.side === 'home' ? home : away).toUpperCase()}`;
  else if (smashAndGrab) title = `CLINICAL ${winner.toUpperCase()} DEFY THE NUMBERS TO BEAT ${loser.toUpperCase()}`;
  else if (isDraw && total === 0) title = `${home.toUpperCase()} AND ${away.toUpperCase()} PLAY OUT GOALLESS STALEMATE`;
  else if (isDraw) title = `HONOURS EVEN AS ${home.toUpperCase()} AND ${away.toUpperCase()} SHARE ${total} GOALS`;
  else if (margin >= 3) title = `${winner.toUpperCase()} RUN RIOT IN ${winScore}-${loseScore} ROUT OF ${loser.toUpperCase()}`;
  else if (braceHero && (braceHero.team === (homeWon ? 'home' : 'away'))) title = `${braceHero.name.split(' ').slice(-1)[0].toUpperCase()} BRACE SINKS ${loser.toUpperCase()}`;
  else title = `${winner.toUpperCase()} EDGE ${loser.toUpperCase()} IN ${winScore}-${loseScore} BATTLE`;

  // ── SUBTITLE ──
  let subtitle;
  if (hatTrickHero) subtitle = `${hatTrickHero.name} steals the show with a treble as ${winner} dispatch ${loser} ${winScore}-${loseScore} in the ${comp}.`;
  else if (wentPens) subtitle = `${winner} hold their nerve to beat ${loser} ${penWin}-${penLose} on penalties after a ${hs}-${as_}${wentAET ? ' extra-time' : ''} stalemate in the ${comp}.`;
  else if (winnerRed) subtitle = `Reduced to ten men${winnerRed.min ? ` in the ${winnerRed.min}th minute` : ''}, ${winner} somehow found the resolve to beat ${loser} ${winScore}-${loseScore} in the ${comp}.`;
  else if (comebackWin) subtitle = `${winner} trailed${maxWinnerDeficit >= 2 ? ` by ${maxWinnerDeficit}` : ''} but refused to fold, turning the ${comp} tie around${decisiveGoal ? ` with the decisive blow arriving in the ${minLabel(decisiveGoal).replace("'", '')}th minute` : ''} to win ${winScore}-${loseScore}.`;
  else if (lateWinner) subtitle = `${loser} were seconds from a point until ${decisiveGoal.player || 'the winner'} struck in the ${minLabel(decisiveGoal).replace("'", '')}th minute to settle a tense ${comp} contest ${winScore}-${loseScore}.`;
  else if (drawSalvagedFrom >= 2) subtitle = `${maxHomeLead >= 2 ? away : home} clawed back a ${drawSalvagedFrom}-goal deficit to salvage a ${hs}-${as_} ${comp} draw that felt like a defeat for ${maxHomeLead >= 2 ? home : away}.`;
  else if (lateEqualiser) subtitle = `${lastGoal.side === 'home' ? home : away} left it desperately late, ${lastGoal.player ? `${lastGoal.player} scoring` : 'scoring'} in the ${minLabel(lastGoal).replace("'", '')}th minute to share the ${comp} spoils at ${hs}-${as_}.`;
  else if (smashAndGrab) subtitle = `${loser} had the ball and the chances; ${winner} had the goals — a ruthless smash-and-grab ${winScore}-${loseScore} win in the ${comp}.`;
  else if (isDraw && total === 0) subtitle = `${home} and ${away} cancel each other out in a tense, goalless ${comp} encounter.`;
  else if (isDraw) subtitle = `${home} and ${away} trade blows in an absorbing ${hs}-${as_} draw that leaves the ${comp} group finely poised.`;
  else if (margin >= 3) subtitle = `A ruthless ${winner} dismantle ${loser} ${winScore}-${loseScore}${decisionTag} to lay down a serious marker in the ${comp}.`;
  else subtitle = `${winner} dig deep to overcome a stubborn ${loser} ${winScore}-${loseScore}${decisionTag} in a hard-fought ${comp} clash.`;

  // ── BODY ──
  const paras = [];
  const arc = wentPens
    ? `${winner} ${penWin}-${penLose} ${loser} on penalties. After ${hs}-${as_} could not separate the sides${venue ? ` at ${venue}` : ''}${wentAET ? ' even after extra time' : ''}, it was ${winner} who held their composure from twelve yards to advance in the ${comp}.`
    : winnerRed
    ? `Down to ten men and refusing to bow. ${winner}'s ${winScore}-${loseScore} victory over ${loser}${venue ? ` at ${venue}` : ''} will be remembered less for the scoreline than the circumstances — ${winnerRed.player ? `${lastName(winnerRed.player)}'s` : 'a'} ${winnerRed.min}th-minute red card leaving them a man short, and somehow stronger for it.`
    : comebackWin
    ? `${winner} were ${maxWinnerDeficit >= 2 ? `${maxWinnerDeficit} goals down and staring at the exit` : 'behind and in trouble'}. What followed${venue ? ` at ${venue}` : ''} was the kind of response that defines tournaments — a ${winScore}-${loseScore} comeback win over ${loser} built on refusal as much as quality.`
    : lateWinner
    ? `Football is cruel, and ${loser} know it better than anyone tonight. ${decisiveGoal.player || 'The winner'}'s ${minLabel(decisiveGoal)} strike${venue ? ` at ${venue}` : ''} settled a ${comp} contest that was seconds from honours even, sending ${winner} through the ${winScore}-${loseScore} door ${loser} had all but closed.`
    : smashAndGrab
    ? `${loser} did almost everything right except the only thing that counts. ${winner} weathered the possession, absorbed the pressure${venue ? ` at ${venue}` : ''}, and struck with a ruthlessness that turned a ${comp} contest they barely controlled into a ${winScore}-${loseScore} win.`
    : isDraw && drawSalvagedFrom >= 2
    ? `${maxHomeLead >= 2 ? home : away} led by ${drawSalvagedFrom} and looked home and dry. ${maxHomeLead >= 2 ? away : home} had other ideas${venue ? ` at ${venue}` : ''}, hauling themselves level in a ${hs}-${as_} ${comp} draw that felt like two different matches stitched together.`
    : isDraw && total === 0
    ? `${VAR(['Stalemate', 'Deadlock', 'A war of attrition'])}. ${home} and ${away} played out a goalless draw${venue ? ` at ${venue}` : ''}, a ${comp} contest that promised much but ultimately produced a cagey, chess-like affair where defensive discipline trumped attacking ambition.`
    : isDraw
    ? `${home} ${hs}-${as_} ${away}. The two sides could not be separated${venue ? ` at ${venue}` : ''} in a ${total >= 4 ? 'breathless, end-to-end' : 'tightly-fought'} ${comp} encounter, the kind of contest that ebbed and flowed and left both benches living on their nerves until the final whistle.`
    : margin >= 3
    ? `${winner} were imperious. A commanding ${winScore}-${loseScore} victory over ${loser}${decisionTag}${venue ? ` at ${venue}` : ''} announced their intentions in this ${comp} campaign, the result rarely in doubt once the floodgates opened.`
    : `${winner} found a way. A hard-earned ${winScore}-${loseScore} win over ${loser}${decisionTag}${venue ? ` at ${venue}` : ''} may not have been pretty, but in tournament football it is results, not aesthetics, that matter — and ${winner} march on.`;
  paras.push(arc + (round ? ` This was a ${round} fixture with real weight attached.` : ''));

  // How it unfolded — a chronological narrative built from the real goal/red-card
  // timeline. Only added when there's a sequence worth telling (2+ goals or a red).
  if (timeline.length >= 2 || (timeline.length >= 1 && reds.length)) {
    const ordered = [...timeline.map(t => ({ min: t.min, txt: `${lastName(t.player) || (t.side === 'home' ? home : away)} struck in the ${minLabel(t)} minute (${t.h}-${t.a})` })),
      ...reds.map(r => ({ min: r.min, txt: `${r.side === 'home' ? home : away} lost ${lastName(r.player) || 'a man'} to a red card in the ${r.min}th` }))]
      .sort((a, b) => a.min - b.min)
      .map(b => b.txt);
    if (ordered.length >= 2) {
      paras.push(`The story of the match told itself in swings: ${ordered.slice(0, -1).join('; ')}; and ${ordered[ordered.length - 1]}.${leadChanges >= 2 ? ' The lead changed hands more than once — a contest that refused to settle.' : ''}`);
    }
  }

  // Attacking analysis
  const att = [];
  const dom = (hPoss != null && aPoss != null) ? (hPoss > aPoss ? 'home' : 'away') : null;
  if (hPoss != null && aPoss != null) {
    const domTeam = dom === 'home' ? home : away, domPoss = dom === 'home' ? hPoss : aPoss;
    const subTeam = dom === 'home' ? away : home, subPoss = dom === 'home' ? aPoss : hPoss;
    att.push(`${domTeam} ${VAR(['dictated the tempo', 'controlled the rhythm', 'monopolised the ball'])} with ${domPoss}% possession, ${subPoss <= 40 ? `leaving ${subTeam} starved of the ball on just ${subPoss}%` : `though ${subTeam} were far from passengers at ${subPoss}%`}.`);
  }
  const winnerSide = homeWon ? 'home' : 'away';
  const wSot = winnerSide === 'home' ? hSot : aSot, wShots = winnerSide === 'home' ? hShots : aShots;
  const sList = scorerList(winnerSide);
  if (!isDraw && total > 0) {
    let goalSentence = `The breakthrough${margin >= 2 ? 's' : ''} ${margin >= 2 ? 'came' : 'arrived'} through ${sList || 'the decisive moments'}`;
    if (hatTrickHero && hatTrickHero.team === winnerSide) goalSentence += ` — a hat-trick hero on the night`;
    else if (braceHero && braceHero.team === winnerSide) goalSentence += `, the brace proving the difference`;
    att.push(goalSentence + '.');
  }
  // Shots-on-target contrast for the winning/dominant side
  if (wSot != null && wShots != null) {
    if (winnerSide && (winnerSide === 'home' ? hs : as_) > 0) {
      const goalsScored = winnerSide === 'home' ? hs : as_;
      if (wSot >= 6 && goalsScored === 1) att.push(`For all their pressure — ${wSot} shots on target — ${winner} had just a solitary goal to show for their dominance, a profligacy they will want to address.`);
      else if (wShots >= 12 && wSot <= 4) att.push(`${winner} were busy without always being precise, firing ${wShots} efforts but testing the keeper only ${wSot} times.`);
    }
  }
  // Loser wasteful
  const loserSide = homeWon ? 'away' : 'home';
  const lSot = loserSide === 'home' ? hSot : aSot;
  const loserGoals = loserSide === 'home' ? hs : as_;
  if (!isDraw && lSot != null && lSot >= 5 && loserGoals === 0) {
    att.push(`${loser} will rue their wastefulness; ${lSot} shots on target yielded nothing, a clinical edge in the final third proving beyond them on the day.`);
  }
  // Corners as territorial pressure
  if (hCorners != null && aCorners != null) {
    const moreC = hCorners > aCorners ? 'home' : 'away';
    const cTeam = moreC === 'home' ? home : away, cVal = moreC === 'home' ? hCorners : aCorners;
    if (cVal >= 7) att.push(`${cTeam} ${VAR(['camped inside the opposition half', 'laid siege to the box'])}, forcing ${cVal} corners as they applied sustained territorial pressure.`);
  }
  if (att.length) paras.push(att.join(' '));
  else paras.push(`In the final third, ${winner === home ? home : winner} carried the greater menace, fashioning the better openings across the ninety minutes.`);

  // Defensive analysis
  const def = [];
  const homeCS = as_ === 0, awayCS = hs === 0;
  if (homeCS || awayCS) {
    const csTeam = homeCS ? home : away;
    def.push(`At the back, ${csTeam} ${VAR(['kept a clean sheet', 'delivered an unblemished defensive display', 'stood firm for a shutout'])}, a platform of defensive solidity that underpinned ${homeCS && homeWon || awayCS && !homeWon ? 'the result' : 'their point'}.`);
  }
  if (hFouls != null && aFouls != null) {
    const moreF = hFouls > aFouls ? 'home' : 'away';
    const fTeam = moreF === 'home' ? home : away, fVal = moreF === 'home' ? hFouls : aFouls;
    if (fVal >= 15) def.push(`${fTeam} adopted a notably physical approach, committing ${fVal} fouls to disrupt the opposition's transition rhythm and break up any momentum.`);
  }
  // GK heroics
  const wSaves = statVal(homeCS ? hStat : awayCS ? aStat : null, 'Goalkeeper Saves');
  if (wSaves != null && wSaves >= 5) {
    const gkTeam = homeCS ? home : away;
    def.push(`The ${gkTeam} goalkeeper was in inspired form, pulling off ${wSaves} saves to repel a sustained barrage and preserve his side's resistance.`);
  }
  if (def.length) paras.push(def.join(' '));

  // Closing
  paras.push(isDraw
    ? `A point apiece leaves the ${comp} picture finely balanced, and both ${home} and ${away} will sense the job is far from done as the tournament unfolds.`
    : `The victory propels ${winner} forward with confidence, while ${loser} are left to regroup and reassess with little time to dwell before their next ${comp} test.`);

  // ── EXPERT SUMMARY (blockquote) ──
  const verdict = isDraw
    ? (drawSalvagedFrom >= 2
      ? `> Two matches in one. ${maxHomeLead >= 2 ? home : away} will treat this point like a win and ${maxHomeLead >= 2 ? away : home} like a loss — momentum, not the table, is the real currency of a draw like this.`
      : `> A share of the spoils that flatters neither side and satisfies both only partially. ${dom ? `${dom === 'home' ? home : away} controlled the ball but couldn't convert dominance into victory` : 'The margins were wafer-thin'}, and the ${comp} group remains wide open.`)
    : comebackWin
    ? `> Comebacks like this are worth more than three points — they tell a squad something about itself. ${winner} now know they can be behind and win; ${loser} know they can be ahead and lose. Both lessons tend to matter later in a ${comp}.`
    : smashAndGrab
    ? `> The purists will call it theft; the pragmatists will call it tournament football. ${winner} conceded the ball, kept their shape and took their chances — an identity, not an accident. ${loser} dominated everything except the scoreboard.`
    : margin >= 3
    ? `> A statement performance. ${winner} blended control with cutting edge to overwhelm ${loser}, and on this evidence they will fancy their chances against anyone left in the ${comp}.`
    : `> A result built on resilience rather than fluency. ${winner} found the moments that mattered; ${loser} will feel they competed but ultimately lacked the ruthlessness that separates the good from the great at this level.`;

  // ── STATS MATRIX ──
  const fmt = (v, pct) => v == null ? '—' : (pct ? v + '%' : String(v));
  const matrix = [
    `| Metric | ${home} | ${away} |`,
    `| :--- | :---: | :---: |`,
    `| Goals | ${hs} | ${as_} |`,
    `| Possession | ${fmt(hPoss, true)} | ${fmt(aPoss, true)} |`,
    `| Total Shots | ${fmt(hShots)} | ${fmt(aShots)} |`,
    `| Shots on Target | ${fmt(hSot)} | ${fmt(aSot)} |`,
    `| Passing Accuracy | ${fmt(hPass, true)} | ${fmt(aPass, true)} |`,
    `| Corners | ${fmt(hCorners)} | ${fmt(aCorners)} |`,
    `| Fouls Committed | ${fmt(hFouls)} | ${fmt(aFouls)} |`,
  ].join('\n');

  const body = [
    paras.join('\n\n'),
    '',
    verdict,
    '',
    '## Match Statistics',
    '',
    matrix,
  ].join('\n');

  const slug = reportSlugify(`${home}-${hs}-${as_}-${away}-${date.slice(0, 10)}`);
  const metaDesc = subtitle.slice(0, 152);
  const tags = ['World Cup 2026', home, away, comp, 'LastFootball', 'Match Report'];
  const imageAlt = `${home} vs ${away} ${comp} match action — final score ${hs}-${as_}`;

  return {
    title, subtitle, body, slug, league: comp, home, away, date,
    metaDesc, tags, imageAlt, isFeatured: f.league?.id === 1,
    // Score + flags + knockout decision — needed by the score card. (These were
    // previously omitted, so the live path passed undefined scores to the card.)
    hs, as_,
    homeLogo: f.teams?.home?.logo, awayLogo: f.teams?.away?.logo,
    statusShort: D.statusShort, penHome: D.penHome, penAway: D.penAway, winnerSide: D.winnerSide,
  };
}

function buildReportFromFixture(f) {
  const home = f.teams?.home?.name, away = f.teams?.away?.name;
  const hs = f.goals?.home, as_ = f.goals?.away;
  if (hs === null || as_ === null || !home || !away) return null;
  const comp = f.league?.name || 'the match';
  const isDraw = hs === as_;
  const homeWon = hs > as_;
  const winner = homeWon ? home : away, loser = homeWon ? away : home;
  const winScore = homeWon ? hs : as_, loseScore = homeWon ? as_ : hs;
  const margin = Math.abs(hs - as_), total = hs + as_;
  const date = f.fixture?.date ? new Date(f.fixture.date).toISOString() : new Date().toISOString();

  // Title
  let title;
  if (isDraw && total === 0) title = `${home} and ${away} play out goalless stalemate`;
  else if (isDraw) title = `${home} and ${away} share the spoils in ${total}-goal draw`;
  else if (margin >= 3) title = `${winner} thrash ${loser} ${winScore}-${loseScore}`;
  else title = `${winner} edge past ${loser} ${winScore}-${loseScore}`;

  // Summary
  let summary;
  if (isDraw && total === 0) summary = `${home} and ${away} were unable to find a breakthrough in a ${comp} encounter that ended goalless.`;
  else if (isDraw) summary = `${home} and ${away} played out an entertaining ${hs}-${as_} draw in the ${comp}.`;
  else if (margin >= 3) summary = `${winner} produced a dominant display to beat ${loser} ${winScore}-${loseScore} in the ${comp}.`;
  else summary = `${winner} claimed a hard-fought ${winScore}-${loseScore} victory over ${loser} in the ${comp}.`;

  // Body paragraphs
  const venue = f.fixture?.venue?.name ? `${f.fixture.venue.name}${f.fixture.venue.city ? ', ' + f.fixture.venue.city : ''}` : null;
  const round = f.league?.round ? `${f.league.round} of the ${comp}` : comp;
  const paras = [];
  if (isDraw && total === 0) {
    paras.push(`${home} and ${away} cancelled each other out in a tightly-contested ${comp} fixture that finished without a goal. Chances were at a premium${venue ? ` at ${venue}` : ''}, and both sides will reflect on a point that does little to settle the picture.`);
  } else if (isDraw) {
    paras.push(`${home} and ${away} could not be separated in a ${total >= 4 ? 'thrilling' : 'competitive'} ${hs}-${as_} draw${venue ? ` at ${venue}` : ''}. Both teams had spells on top across the ${round}, and a share of the points was arguably a fair reflection of an even contest.`);
  } else if (margin >= 3) {
    paras.push(`${winner} were in irresistible form as they swept aside ${loser} ${winScore}-${loseScore}${venue ? ` at ${venue}` : ''}. From early on it was clear which side carried the greater threat, and ${winner} never looked back as they ran out comfortable winners in the ${round}.`);
  } else {
    paras.push(`${winner} dug deep to see off ${loser} ${winScore}-${loseScore} in a closely-fought ${round}${venue ? ` at ${venue}` : ''}. The margin was slender, but ${winner} did enough at the key moments to take all the spoils on the day.`);
  }
  paras.push(isDraw
    ? `The result leaves both ${home} and ${away} with plenty to ponder as the ${comp} continues. Each will feel there was more on offer, and attention now turns quickly to what comes next.`
    : `It was a result that will lift ${winner} and leave ${loser} searching for answers. As the ${comp} rolls on, ${winner} will hope to build on this performance while ${loser} regroup.`);
  paras.push(`Final score: ${home} ${hs}-${as_} ${away}.`);

  const slug = reportSlugify(`${home}-${hs}-${as_}-${away}-${date.slice(0, 10)}`);
  return { title, summary, body: paras.join('\n\n'), slug, league: comp, home, away, hs, as_, date, total, margin, homeLogo: f.teams?.home?.logo || null, awayLogo: f.teams?.away?.logo || null, isFeatured: f.league?.id === 1 };
}


// ─── Pull published articles from the app backend into `posts` ─────────────
//
// The backend at api.lastfootball.com is now the single producer of match
// reports and the only place they are edited. This copies them into `posts`
// so everything downstream on this server -- the prerenderer, the sitemap,
// the article API, the view counter -- keeps reading exactly what it always
// has. Nothing else on this side changes, which is the point: roughly a
// thousand of those article URLs are indexed.
//
// Runs from here rather than from the backend because the Supabase service
// key already lives on this side. Pushing from the backend would mean a
// second copy of it.
//
// `view_count` is deliberately never written. This server counts real
// readers; the backend's number is near zero, and syncing it would wipe the
// traffic figures every twenty minutes.
// Defaults to the public URL so nothing changes until the variable is set --
// the same shape as FOOTBALL_PROXY_URL on the other side of this convergence.
//
// Worth setting to http://127.0.0.1:4000/graphql on the VPS: the backend runs
// on this same box, so the public URL sends every request out through
// Cloudflare and back in through nginx. For the 20-minute sync that is two
// round trips an hour and nobody notices. For the prerenderer it would be one
// per article per pass -- 2,072 external requests to our own machine.
const BACKEND_GRAPHQL = process.env.BACKEND_GRAPHQL || 'https://api.lastfootball.com/graphql/';

// What happened on the last sync, so a failure is visible without reading
// journald.
//
// This server no longer generates match reports -- the backend does, and this
// pulls them in. If that pull breaks, the site simply stops gaining articles
// and nothing says so. The admin panel's deploy was broken for two months for
// exactly that reason: the failure was silent and nobody was looking.
// Health of the article pipeline.
//
// This used to track the Supabase sync. The sync is gone -- the site reads the
// backend directly -- but the question it answered still matters: "ok: true"
// while no article has reached this server for a day would be a lie. So the
// same fields now describe the backend read that replaced it.
const syncState = {
  lastAttemptAt: null,
  lastSuccessAt: null,
  lastCount: 0,
  lastError: null,
  consecutiveFailures: 0,
};

// `News.category` is an enum here and free text in `posts`. These are the
// values `posts` actually holds, so migrated rows keep their existing shape.
const CATEGORY_TO_POSTS = {
  MATCH_REPORT: 'match-report',
  PREVIEW: 'match-preview',
  FEATURED: 'featured',
  ROUNDUP: 'roundup',
  ARTICLE: 'Football',
};

function backendQuery(query) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ query });
    const url = new URL(BACKEND_GRAPHQL);
    // http for localhost, https for anything else. `https.request` against an
    // http:// URL does not fall back, it fails the TLS handshake.
    const transport = url.protocol === 'http:' ? http : https;
    const req = transport.request(
      url,
      { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          try { resolve(JSON.parse(data)); } catch (e) { reject(e); }
        });
      }
    );
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

// The GraphQL API types its dates as String, and GraphQL coerces a JS Date
// through valueOf() -- so `publishedAt` arrives as epoch milliseconds in a
// string, "1793836800000", which Postgres rejects outright. Handles an ISO
// string too, in case the API's typing is ever tightened.
function toIsoDate(value) {
  if (!value) return null;
  const s = String(value).trim();
  if (!s) return null;
  const d = /^\d{10,}$/.test(s) ? new Date(Number(s)) : new Date(s);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

// Images uploaded through the admin panel are stored as a path relative to
// the API host -- "/uploads/news/<id>.png". Copied across unchanged, the
// website would resolve that against lastfootball.com and show a broken
// image. Generated reports are unaffected: their images are absolute
// provider URLs.
function absoluteImage(src) {
  if (!src) return null;
  const v = String(src).trim();
  if (!v) return null;
  if (/^https?:\/\//i.test(v)) return v;
  return `https://api.lastfootball.com${v.startsWith('/') ? '' : '/'}${v}`;
}

function toPostRow(a) {
  // `body` is NOT NULL in posts but nullable in News, so it needs a fallback
  // or the whole upsert batch is rejected.
  const body = a.body || a.summary || a.description || a.title;
  return {
    type: 'NewsArticle',
    status: 'published',
    title: a.title,
    slug: a.slug,
    subtitle: a.summary ?? null,
    body,
    excerpt: a.excerpt ?? null,
    meta_title: a.metaTitle ?? null,
    meta_description: a.metaDescription ?? null,
    canonical_url: a.canonicalUrl ?? null,
    keywords: a.keywords ?? [],
    tags: a.tags ?? [],
    json_ld: a.jsonLd ?? null,
    author_name: a.authorName || 'LastFootball',
    featured_image: absoluteImage(a.image),
    featured_image_alt: a.imageAlt ?? null,
    featured_image_caption: a.imageCaption ?? null,
    category: CATEGORY_TO_POSTS[a.category] || 'Football',
    league: a.leagueName ?? null,
    teams: a.teams ?? [],
    reading_time_mins: a.readingTimeMins ?? null,
    published_at: toIsoDate(a.publishedAt),
    // Ids, not names. `teams` can print "Arsenal vs Chelsea"; only these can
    // link to /team/42, which is what turns every article from a dead end
    // into part of the site's link graph.
    entities: Array.isArray(a.entities) && a.entities.length
      ? a.entities
          .filter((e) => e && e.externalId && e.name)
          // `role` says which of them the article is actually about. The
          // API derives `about` and `mentions` itself, so nothing here reads
          // it yet, but dropping it meant this column could not answer
          // "is this club the subject?" without going back to the API.
          .map((e) => ({
            kind: e.kind,
            externalId: e.externalId,
            name: e.name,
            role: e.role ?? 'MENTIONED',
            position: e.position ?? 0,
          }))
      : null,
    // view_count and created_at are omitted on purpose -- see above.
  };
}

const ARTICLE_FIELDS = `
  id title slug summary body description excerpt
  metaTitle metaDescription canonicalUrl keywords tags jsonLd
  image imageAlt imageCaption authorName leagueName teams
  category readingTimeMins publishedAt
  entities { kind externalId name role position }
`;

// ---------------------------------------------------------------------------
// Reading an article from the backend instead of Supabase.
//
// Phase A of moving the article store: this exists alongside the Supabase read
// and is compared against it, rather than replacing it. `posts` is a derived
// copy -- the backend's News table holds every one of its 2,064 rows and 8
// more besides -- so the website can read the original and the sync can go.
// But the schema comment on News warns that a careless migration "would
// quietly drop the metadata those pages rank on", and a field that is null on
// the articles you happen to spot-check looks exactly like a field that works.
// Hence a diff over every field the renderer uses, across a spread of
// articles, before anything is switched.
//
// toPostRow is reused deliberately: it already resolves the epoch-millisecond
// dates, the relative image paths and the category enum, and it returns the
// exact shape prerenderArticle consumes. A second mapper would be a second
// thing to keep in step.


async function fetchArticleFromBackend(slug) {
  // countView: false, and it matters.
  //
  // newsBySlug increments viewCount on every read. Pointing the prerenderer at
  // it without this added a view to all 2,066 articles on each full pass, and
  // bumped `updatedAt` on each at the same time, because Prisma's @updatedAt
  // fires on any update. A renderer producing HTML for a crawler is not a
  // reader; counting it corrupts the only view figures the product has.
  const res = await backendQuery(
    `{ newsBySlug(slug: ${JSON.stringify(slug)}, countView: false) { ${ARTICLE_FIELDS} } }`
  );
  // newsBySlug throws rather than returning null for a missing slug, so an
  // error here is ordinary and not worth raising.
  const a = res?.data?.newsBySlug;
  return a ? toPostRow(a) : null;
}

/**
 * One article for a HUMAN reading the page, as opposed to the prerenderer.
 *
 * Counts the view -- the default -- because this time someone really did open
 * the article. That also makes News.viewCount the single tally for both
 * surfaces: `posts.view_count` was a second counter the app never saw and the
 * backend never knew about.
 *
 * `id` is added here rather than in toPostRow, which must not carry it: that
 * mapper feeds the Supabase upsert, where `posts.id` is a generated uuid and
 * News.id is an integer.
 */
// The whole published catalogue in `posts` shape, cached.
//
// Four pages -- NewsList, News, HomePage, Favorites -- each query Supabase
// directly from the browser today with slightly different column sets and
// category filters. One cached list serves all of them: the filtering is
// cheap in memory and the alternative is a bespoke backend query per page.
//
// Bodies are included because two of those pages select them. That makes a
// fill roughly 6 MB over localhost, which is why it is cached for minutes
// rather than fetched per request.
let _articleListCache = { rows: null, at: 0 };
const ARTICLE_LIST_TTL = 5 * 60 * 1000;

async function fetchArticleListFromBackend() {
  if (_articleListCache.rows && Date.now() - _articleListCache.at < ARTICLE_LIST_TTL) {
    return _articleListCache.rows;
  }
  const rows = [];
  for (let page = 1; page <= 40; page++) {
    const res = await backendQuery(
      `{ newss(status: PUBLISHED, page: ${page}, limit: 100) { results { viewCount ${ARTICLE_FIELDS} } } }`
    );
    const batch = res?.data?.newss?.results || [];
    if (!batch.length) break;
    for (const a of batch) {
      if (!a?.slug) continue;
      rows.push({ id: a.id, ...toPostRow(a), view_count: a.viewCount ?? 0 });
    }
    if (batch.length < 100) break;
  }
  // `newss` orders by createdAt; these lists are shown by published date.
  rows.sort((a, b) => {
    const ta = a.published_at ? Date.parse(a.published_at) : -Infinity;
    const tb = b.published_at ? Date.parse(b.published_at) : -Infinity;
    if (tb !== ta) return tb - ta;
    return String(a.slug).localeCompare(String(b.slug));
  });
  // An empty result is not cached: a backend blip would otherwise pin an
  // empty catalogue in memory for five minutes.
  if (rows.length) _articleListCache = { rows, at: Date.now() };
  return rows;
}

async function fetchArticleForReader(slug) {
  // viewCount is asked for here rather than added to ARTICLE_FIELDS: the sync
  // shares that list, and `posts` keeps its own `view_count` column which must
  // not be overwritten by the backend's while both still exist.
  const res = await backendQuery(
    `{ newsBySlug(slug: ${JSON.stringify(slug)}) { viewCount ${ARTICLE_FIELDS} } }`
  );
  const a = res?.data?.newsBySlug;
  return a ? { id: a.id, ...toPostRow(a), view_count: a.viewCount ?? 0 } : null;
}




// Deliberately NOT ARTICLE_FIELDS. The three list passes -- articles, hubs,
// sitemap -- need a handful of columns across every article, and pulling the
// body and jsonLd with them would be ~5.9 MB a pass for data none of them
// reads. ARTICLE_FIELDS is for one article at a time.
const LIST_FIELDS = `
  slug title publishedAt updatedAt category leagueName fixtureId
  entities { kind externalId name role position }
`;

/**
 * Every published article, in the shape the writers already expect.
 *
 * `newss` is read-only -- checked, after newsBySlug turned out to increment
 * viewCount on every read and quietly added 2,066 views to the catalogue.
 */
// There is no second source any more, and that is deliberate.
//
// Until 23 November this fell back to Supabase `posts`. That made sense while
// a sync kept the copy current. With the sync gone the copy is frozen, and a
// fallback to a frozen store is worse than no fallback: instead of an error
// somebody notices, the site would quietly serve articles from whenever the
// sync last ran, for as long as the backend stayed down.
//
// Failing honestly is safe here because the realistic outage is covered
// elsewhere: article pages are prerendered files on disk and nginx serves
// them without touching any database. Only the lists would break, visibly.
async function fetchPublishedList() {
  try {
    return await fetchAllPublishedFromBackend();
  } catch (e) {
    console.error(`[LIST] backend list failed: ${e.message}`);
    syncState.lastError = e.message;
    syncState.consecutiveFailures++;
    return [];
  }
}

/** The latest list's reports by fixture id, for fixtureFromReport. */
let publishedMatches = new Map();

async function fetchAllPublishedFromBackend({ pageSize = 100, maxPages = 40 } = {}) {
  syncState.lastAttemptAt = new Date().toISOString();
  const out = [];
  for (let page = 1; page <= maxPages; page++) {
    const res = await backendQuery(
      `{ newss(status: PUBLISHED, page: ${page}, limit: ${pageSize}) { results { ${LIST_FIELDS} } } }`
    );
    const batch = res?.data?.newss?.results || [];
    if (!batch.length) break;
    for (const a of batch) {
      if (!a?.slug) continue;
      out.push({
        slug: a.slug,
        title: a.title ?? null,
        published_at: toIsoDate(a.publishedAt),
        updated_at: toIsoDate(a.updatedAt),
        category: CATEGORY_TO_POSTS[a.category] || 'Football',
        league: a.leagueName ?? null,
        fixture_id: a.fixtureId ?? null,
        entities: a.entities ?? [],
      });
    }
    if (batch.length < pageSize) break;
  }

  // `newss` orders by createdAt desc; these callers want published_at desc,
  // nulls last, then slug -- the order `posts` came back in. The two are not
  // the same: a generated report carries the MATCH date as publishedAt and the
  // run time as createdAt, so a report written at 23:00 for an earlier match
  // sorts differently under each. Hub pages show the published date, so they
  // must be ordered by it or they read as shuffled.
  out.sort((a, b) => {
    const ta = a.published_at ? Date.parse(a.published_at) : -Infinity;
    const tb = b.published_at ? Date.parse(b.published_at) : -Infinity;
    if (tb !== ta) return tb - ta;
    return String(a.slug).localeCompare(String(b.slug));
  });

  // An empty catalogue is a failure, not a success: the backend answering with
  // nothing looks exactly like the backend being wrong, and reporting "healthy"
  // for it is how a broken pipeline stays invisible.
  if (out.length) {
    syncState.lastSuccessAt = new Date().toISOString();
    syncState.lastCount = out.length;
    publishedMatches = new Map(out.filter((r) => r.fixture_id).map((r) => [String(r.fixture_id), r]));
    syncState.lastError = null;
    syncState.consecutiveFailures = 0;
  } else {
    syncState.lastError = 'backend returned no published articles';
    syncState.consecutiveFailures++;
  }
  return out;
}


/**
 * @param {boolean} full  true = every published article (the nightly pass,
 *                        which is how an edit to an older article reaches the
 *                        site); false = the most recent pages only.
 */

// generateMatchReports() was removed on 2026-11-19 along with the route that
// was its only caller. The backend is the single producer of match reports and
// this site reads them from the backend directly; keeping a second generator
// here is what produced two stores of the same article.

// ─── Sitemap builder (used by endpoint + static file writer) ────────────────
// ─── Share kit HTML (copy-paste social posting helper) ──────────────────────
function buildShareKitHtml(posts) {
  const BASE = 'https://lastfootball.com';
  const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const cards = posts.map((p, i) => {
    const teams = Array.isArray(p.teams) ? p.teams : [];
    const url = `${BASE}/news/${encodeURIComponent(p.slug)}`;
    const img = p.featured_image || `${BASE}/og-image.png`;
    const hashtags = ['#Football', '#WorldCup2026', '#LastFootball',
      ...teams.map(t => '#' + String(t).replace(/[^a-zA-Z0-9]/g, ''))].join(' ');
    // Ready-to-post caption
    const caption = `⚽ ${p.title}\n\n${p.subtitle || ''}\n\nFull match report 👇\n${url}\n\n${hashtags}`;
    const cid = `cap${i}`;
    return `
      <div class="card">
        <img src="${esc(img)}" alt="${esc(p.title)}" loading="lazy" />
        <div class="body">
          <div class="ttl">${esc(p.title)}</div>
          <textarea id="${cid}" readonly>${esc(caption)}</textarea>
          <div class="row">
            <button onclick="cp('${cid}', this)">📋 Copy caption</button>
            <a href="${esc(img)}" download class="btn">⬇ Image</a>
            <a href="https://www.facebook.com/sharer/sharer.php?u=${encodeURIComponent(url)}" target="_blank" class="btn">Share dialog</a>
          </div>
        </div>
      </div>`;
  }).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1"/>
  <meta name="robots" content="noindex"/>
  <title>LastFootball — Share Kit</title>
  <style>
    body{background:#0d0d0d;color:#eee;font-family:system-ui,Arial,sans-serif;margin:0;padding:16px;}
    h1{font-size:20px;}h1 b{color:#4ade80;}
    .note{color:#888;font-size:13px;margin-bottom:20px;line-height:1.5;}
    .card{background:#161616;border:1px solid #262626;border-radius:14px;overflow:hidden;margin-bottom:18px;max-width:620px;}
    .card img{width:100%;display:block;}
    .body{padding:14px;}
    .ttl{font-weight:800;margin-bottom:10px;font-size:15px;}
    textarea{width:100%;box-sizing:border-box;height:120px;background:#0d0d0d;color:#ddd;border:1px solid #333;border-radius:8px;padding:10px;font-size:13px;resize:vertical;font-family:inherit;}
    .row{display:flex;gap:8px;margin-top:10px;flex-wrap:wrap;}
    button,.btn{background:#4ade80;color:#0d0d0d;border:none;border-radius:8px;padding:9px 14px;font-weight:700;cursor:pointer;text-decoration:none;font-size:13px;display:inline-block;}
    .btn{background:#222;color:#4ade80;border:1px solid #333;}
  </style></head><body>
  <h1>Last<b>Football</b> — Share Kit</h1>
  <p class="note">Ready-to-post captions + branded score cards for your latest match reports.<br/>
  <b>To post on Facebook:</b> tap "Copy caption", tap "⬇ Image" to save the card, then create a Facebook post — paste the caption and attach the image. The link preview will also show the card automatically.</p>
  ${cards || '<p class="note">No published match reports yet.</p>'}
  <script>
    function cp(id, btn){
      var t=document.getElementById(id); t.select(); t.setSelectionRange(0,99999);
      navigator.clipboard.writeText(t.value).then(function(){
        var o=btn.textContent; btn.textContent='✓ Copied!'; setTimeout(function(){btn.textContent=o;},1500);
      });
    }
  </script></body></html>`;
}

// ─── Server-side prerender for SEO ──────────────────────────────────────────
let _spaShellCache = null;
function getSpaShell() {
  if (_spaShellCache) return _spaShellCache;
  const here = path.dirname(new URL(import.meta.url).pathname);
  const candidates = [
    path.resolve(here, '..', 'dist', 'index.html'),
    '/var/www/lastfootball/dist/index.html',
  ];
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) { _spaShellCache = fs.readFileSync(p, 'utf8'); return _spaShellCache; }
    } catch {}
  }
  return null;
}

function serveSpaShell(req, res) {
  const shell = getSpaShell();
  if (shell) {
    res.writeHead(200, { ...getCorsHeaders(req), 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    return res.end(shell);
  }
  res.writeHead(404, getCorsHeaders(req));
  return res.end('Not found');
}

function escapeHtml(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// Minimal, safe markdown → HTML for prerendered article body (crawler-visible).
function mdToHtmlServer(md) {
  if (!md) return '';
  const lines = md.split('\n');
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    // Tables
    if (/^\s*\|.*\|\s*$/.test(line) && i + 1 < lines.length && /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1])) {
      const header = line.trim().replace(/^\||\|$/g, '').split('|').map(c => escapeHtml(c.trim()));
      i += 2;
      const rows = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) {
        rows.push(lines[i].trim().replace(/^\||\|$/g, '').split('|').map(c => escapeHtml(c.trim())));
        i++;
      }
      out.push('<table><thead><tr>' + header.map(h => `<th>${h}</th>`).join('') + '</tr></thead><tbody>' +
        rows.map(r => '<tr>' + r.map(c => `<td>${c}</td>`).join('') + '</tr>').join('') + '</tbody></table>');
      continue;
    }
    if (/^### /.test(line)) { out.push(`<h3>${escapeHtml(line.slice(4))}</h3>`); i++; continue; }
    if (/^## /.test(line)) { out.push(`<h2>${escapeHtml(line.slice(3))}</h2>`); i++; continue; }
    if (/^# /.test(line)) { out.push(`<h1>${escapeHtml(line.slice(2))}</h1>`); i++; continue; }
    if (/^> /.test(line)) { out.push(`<blockquote>${escapeHtml(line.slice(2))}</blockquote>`); i++; continue; }
    if (line.trim() === '') { i++; continue; }
    // Paragraph with simple bold/italic
    let p = escapeHtml(line)
      .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
      .replace(/\*(.+?)\*/g, '<em>$1</em>');
    out.push(`<p>${p}</p>`);
    i++;
  }
  return out.join('\n');
}

// Build a fully prerendered HTML page for a published article (match report etc.)

/**
 * Where each kind of entity has a page.
 *
 * LEAGUE was absent from every one of these lists until the site had a
 * /league/:id route: the competition was named on every match report and
 * linked from none of them, which left the one entity tying a whole season
 * of reports together doing no work at all.
 */
const HUB_SEGMENTS = { TEAM: 'team', PLAYER: 'player', LEAGUE: 'league' };

/**
 * How many articles a PLAYER hub needs before it is worth serving as a page.
 *
 * Clubs and competitions earn a hub on their first article: a club page with
 * one match report on it is still a page about a club that exists, and more
 * arrive every week. A player is different. Scorers are attached to every
 * report they appear in, so without a bar here the site would mint a page per
 * footballer who ever scored -- several thousand of them, most holding a name
 * and a single match.
 *
 * That is the scaled-thin-content pattern search engines penalise across a
 * whole site rather than page by page, and this site's ranking rests on ~1,100
 * substantial club hubs that are not worth risking for it. Below the bar the
 * entity link still exists -- it is real, it powers player-following in the
 * app and the news-by-player filter -- and /player/<id> still renders for a
 * reader through the SPA. What it does not get is a prerendered page or a
 * sitemap entry inviting a crawler to it.
 */
const MIN_PLAYER_HUB_ARTICLES = 3;
const HUB_KINDS = Object.fromEntries(Object.entries(HUB_SEGMENTS).map(([k, v]) => [v, k]));

/**
 * The shell's no-JavaScript block, which carries its own <h1>.
 *
 * A prerendered page replaces the contents of #root, and this block sits
 * outside it, so every article and hub page shipped two <h1> elements: the
 * story's own, and "Last Football - Live Football Scores, Fixtures &
 * Results". The block exists so a crawler without JavaScript sees something
 * on a route that is NOT prerendered; on one that is, the page already has
 * its heading and its content, and the site-wide marketing copy underneath
 * only competes with them.
 *
 * Removed from the output only. index.html keeps it for every other route.
 */
function stripShellNoscript(html) {
  return html.replace(/<noscript>\s*<div style="padding:20px[\s\S]*?<\/noscript>/, '');
}

/** Recursively restyle the old one-word brand inside a stored JSON-LD object. */
function rebrandJsonLd(value) {
  if (typeof value === 'string') return value.split('LastFootball').join('Last Football');
  if (Array.isArray(value)) return value.map(rebrandJsonLd);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = rebrandJsonLd(v);
    return out;
  }
  return value;
}

async function prerenderArticle(slug) {
  // Fetch the post (cached briefly to avoid DB hit per crawl)
  const cacheKey = 'prerender:' + slug;
  const hit = cacheGet(cacheKey);
  if (hit) return hit.data;

  // Phase B of the article-store move: the backend's News table is the source
  // and Supabase `posts` is the fallback, having been the source until now.
  //
  // `posts` is a copy the sync writes every 20 minutes; News is the original,
  // holds every row `posts` holds, and is on this same box. Reading it removes
  // a hop, a copy and the egress that put this project over its quota.
  //
  // A failed read writes no file, and that is the safe outcome: each page is
  // only rewritten when it is stale, so the existing file stays on disk and
  // nginx keeps serving it. Nothing is blanked by a backend hiccup.
  let post = null;
  try {
    post = await fetchArticleFromBackend(slug);
  } catch (e) {
    console.warn(`[PRERENDER] backend read failed for ${slug}: ${e.message}`);
  }

  if (!post) return null;

  const shell = getSpaShell();
  if (!shell) return null;

  const BASE = 'https://lastfootball.com';
  const url = `${BASE}/news/${encodeURIComponent(slug)}`;
  const title = escapeHtml(post.title || 'Match Report');
  const desc = escapeHtml((post.meta_description || post.subtitle || '').slice(0, 200));
  const image = post.featured_image || `${BASE}/og-image.png`;
  const imageAlt = escapeHtml(post.featured_image_alt || post.title || '');
  const published = post.published_at || new Date().toISOString();
  const pageTitle = `${title} | Last Football`;

  // Build the crawler-visible content block
  const bodyHtml = mdToHtmlServer(post.body || '');
  const subtitleHtml = post.subtitle ? `<p class="article-subtitle"><em>${escapeHtml(post.subtitle)}</em></p>` : '';
  // Entity links, crawler-visible.
  //
  // This is the half of the internal linking that counts: these pages are
  // prerendered, so the links are in the HTML without any JavaScript running.
  // The entity's own name is the anchor text, which is the point -- a link
  // reading "Arsenal" pointing at /team/42 is what ties an article to its
  // club. Falls back to the old plain-text line for articles synced before
  // the entities column existed.
  const entityLinks = Array.isArray(post.entities)
    ? post.entities
        .filter((e) => e && e.externalId && e.name && HUB_SEGMENTS[e.kind])
        .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
        .map((e) => `<a href="/${HUB_SEGMENTS[e.kind]}/${e.externalId}">${escapeHtml(e.name)}</a>`)
    : [];

  const teamsLine = entityLinks.length
    ? `<p class="article-teams">${entityLinks.join(' vs ')}${post.league ? ' — ' + escapeHtml(post.league) : ''}</p>`
    : (Array.isArray(post.teams) && post.teams.length
        ? `<p class="article-teams">${escapeHtml(post.teams.join(' vs '))}${post.league ? ' — ' + escapeHtml(post.league) : ''}</p>`
        : '');
  const contentBlock = `
    <article class="prerendered-article">
      <h1>${title}</h1>
      ${subtitleHtml}
      ${teamsLine}
      <div class="article-body">${bodyHtml}</div>
    </article>`;

  // JSON-LD: prefer stored, else build a NewsArticle.
  // Stored json_ld was written when the brand was styled "LastFootball", so
  // rename it on the way out rather than migrating ~1,400 rows. The match is
  // case-sensitive, which leaves lastfootball.com inside URLs untouched.
  let jsonLd = post.json_ld ? rebrandJsonLd(post.json_ld) : null;
  if (!jsonLd) {
    jsonLd = {
      '@context': 'https://schema.org',
      '@type': 'NewsArticle',
      headline: post.title,
      description: post.meta_description || post.subtitle,
      datePublished: published,
      author: { '@type': 'Organization', name: post.author_name || 'Last Football' },
      publisher: { '@type': 'Organization', name: 'Last Football', logo: { '@type': 'ImageObject', url: `${BASE}/favicon.svg` } },
      mainEntityOfPage: url,
    };
  }
  const jsonLdScript = `<script type="application/ld+json">${JSON.stringify(jsonLd)}</script>`;

  // Inject into the shell: replace <title>, description, canonical, OG/Twitter, add article JSON-LD,
  // and place the content block inside #root so crawlers see it (React replaces it on hydration).
  let html = shell;

  // Title
  html = html.replace(/<title>[\s\S]*?<\/title>/, `<title>${escapeHtml(pageTitle)}</title>`);
  // Description meta
  html = html.replace(/<meta name="description"[^>]*>/, `<meta name="description" content="${desc}" />`);
  // Canonical
  if (/<link rel="canonical"/.test(html)) {
    html = html.replace(/<link rel="canonical"[^>]*>/, `<link rel="canonical" href="${url}" />`);
  } else {
    html = html.replace('</head>', `  <link rel="canonical" href="${url}" />\n</head>`);
  }
  // OG tags
  html = html
    .replace(/<meta property="og:type"[^>]*>/, `<meta property="og:type" content="article" />`)
    .replace(/<meta property="og:url"[^>]*>/, `<meta property="og:url" content="${url}" />`)
    .replace(/<meta property="og:title"[^>]*>/, `<meta property="og:title" content="${title}" />`)
    .replace(/<meta property="og:description"[^>]*>/, `<meta property="og:description" content="${desc}" />`)
    .replace(/<meta property="og:image"[^>]*>/, `<meta property="og:image" content="${escapeHtml(image)}" />`)
    .replace(/<meta name="twitter:title"[^>]*>/, `<meta name="twitter:title" content="${title}" />`)
    .replace(/<meta name="twitter:description"[^>]*>/, `<meta name="twitter:description" content="${desc}" />`)
    .replace(/<meta name="twitter:image"[^>]*>/, `<meta name="twitter:image" content="${escapeHtml(image)}" />`);
  // Article JSON-LD (append before </head>)
  html = html.replace('</head>', `  ${jsonLdScript}\n</head>`);
  // Inject content into #root (crawler sees it; React hydration replaces it)
  html = html.replace(/<div id="root">[\s\S]*?<\/div>/, `<div id="root">${contentBlock}</div>`);
  html = stripShellNoscript(html);

  cacheSet(cacheKey, html, { fresh: 300, stale: 1800 });
  return html;
}

/**
 * A club's or player's own page, rendered so a crawler can read it.
 *
 * Article pages have carried links to these hubs since yesterday, but the
 * hubs render their own news block in the browser. So a crawler following
 * one of those links arrived at an empty shell: the link graph was built
 * with one end of every edge invisible.
 *
 * Returns null when the entity has no articles, or when no article recorded
 * its name. Both fall through to the SPA. A hub page carrying a heading and
 * nothing under it is a thin page, which is worse than no prerender at all --
 * it invites indexing of an empty result and earns the site nothing.
 */
function buildHubHtml(kind, externalId, rows) {
  const id = Number(externalId);
  if (!Number.isInteger(id) || id <= 0) return null;
  if (!Array.isArray(rows) || !rows.length) return null;
  // Applied here rather than in writeHubFiles so the prerendered file and the
  // live render agree by construction, which is the rule the rest of this
  // pair already follows.
  if (kind === 'PLAYER' && rows.length < MIN_PLAYER_HUB_ARTICLES) return null;

  // The name comes from the articles' own snapshot of it. Nothing here
  // builds a name out of the id: "Club #33" as an <h1> is not a page worth
  // serving, and guessing is worse.
  let name = null;
  for (const row of rows) {
    const match = Array.isArray(row.entities)
      ? row.entities.find((e) => e && e.kind === kind && Number(e.externalId) === id)
      : null;
    if (match && typeof match.name === 'string' && match.name.trim()) {
      name = match.name.trim();
      break;
    }
  }
  if (!name) return null;

  const shell = getSpaShell();
  if (!shell) return null;

  const BASE = 'https://lastfootball.com';
  const segment = HUB_SEGMENTS[kind];
  const url = `${BASE}/${segment}/${id}`;
  const safeName = escapeHtml(name);

  const pageTitle = kind === 'TEAM'
    ? `${name} news, match reports and results | Last Football`
    : kind === 'LEAGUE'
      ? `${name} match reports and results | Last Football`
      : `${name} news and match reports | Last Football`;
  // No article count in the description: it would change under the page on
  // every sync, and a meta description that moves is one a search engine
  // learns to ignore.
  const desc = kind === 'TEAM'
    ? `Match reports, results and the latest news for ${name}.`
    : kind === 'LEAGUE'
      ? `Match reports and results from the ${name}.`
      : `Match reports and news featuring ${name}.`;

  const fmtDate = (value) => {
    if (!value) return null;
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return null;
    return {
      iso: d.toISOString().slice(0, 10),
      human: d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }),
    };
  };

  const listItems = [];
  const jsonLdItems = [];
  let position = 0;
  for (const row of rows) {
    if (!row.slug || !row.title) continue;
    position++;
    const href = `/news/${encodeURIComponent(row.slug)}`;
    const when = fmtDate(row.published_at);
    const dateHtml = when ? ` <time datetime="${when.iso}">${escapeHtml(when.human)}</time>` : '';
    const leagueHtml = row.league ? ` <span class="hub-league">${escapeHtml(row.league)}</span>` : '';
    listItems.push(
      `<li><a href="${href}">${escapeHtml(row.title)}</a>${dateHtml}${leagueHtml}</li>`
    );
    jsonLdItems.push({
      '@type': 'ListItem',
      position,
      url: `${BASE}${href}`,
      name: row.title,
    });
  }
  if (!listItems.length) return null;

  const heading = kind === 'TEAM'
    ? `${safeName} news and match reports`
    : kind === 'LEAGUE'
      ? `${safeName} match reports`
      : `${safeName} news`;
  const contentBlock = `
    <section class="prerendered-hub">
      <h1>${heading}</h1>
      <p>${escapeHtml(desc)}</p>
      <ul class="hub-articles">
        ${listItems.join('\n        ')}
      </ul>
    </section>`;

  // CollectionPage, with the club or player as the thing the page is about
  // and the articles as its list. `about.@id` carries a fragment so the page
  // and the club are not claimed to be the same entity. No `sameAs`: we hold
  // no verified Wikidata or official URL for these ids, and a wrong `sameAs`
  // merges our page into the wrong entity, which is worse than none.
  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'CollectionPage',
    '@id': url,
    url,
    name: kind === 'TEAM'
      ? `${name} news and match reports`
      : kind === 'LEAGUE'
        ? `${name} match reports`
        : `${name} news`,
    description: desc,
    isPartOf: { '@type': 'WebSite', '@id': `${BASE}/#website`, name: 'Last Football', url: BASE },
    about: {
      // A competition is an organisation, not a club and not a person. The
      // two-way branch here would have published every league page as a
      // Person named "Coupe de France".
      '@type': kind === 'TEAM' ? 'SportsTeam' : kind === 'LEAGUE' ? 'SportsOrganization' : 'Person',
      '@id': `${url}#entity`,
      name,
    },
    mainEntity: { '@type': 'ItemList', numberOfItems: jsonLdItems.length, itemListElement: jsonLdItems },
  };

  let html = shell;
  html = html.replace(/<title>[\s\S]*?<\/title>/, `<title>${escapeHtml(pageTitle)}</title>`);
  html = html.replace(/<meta name="description"[^>]*>/, `<meta name="description" content="${escapeHtml(desc)}" />`);
  if (/<link rel="canonical"/.test(html)) {
    html = html.replace(/<link rel="canonical"[^>]*>/, `<link rel="canonical" href="${url}" />`);
  } else {
    html = html.replace('</head>', `  <link rel="canonical" href="${url}" />\n</head>`);
  }
  html = html
    .replace(/<meta property="og:type"[^>]*>/, `<meta property="og:type" content="website" />`)
    .replace(/<meta property="og:url"[^>]*>/, `<meta property="og:url" content="${url}" />`)
    .replace(/<meta property="og:title"[^>]*>/, `<meta property="og:title" content="${escapeHtml(pageTitle)}" />`)
    .replace(/<meta property="og:description"[^>]*>/, `<meta property="og:description" content="${escapeHtml(desc)}" />`)
    .replace(/<meta name="twitter:title"[^>]*>/, `<meta name="twitter:title" content="${escapeHtml(pageTitle)}" />`)
    .replace(/<meta name="twitter:description"[^>]*>/, `<meta name="twitter:description" content="${escapeHtml(desc)}" />`);
  html = html.replace('</head>', `  <script type="application/ld+json">${JSON.stringify(jsonLd)}</script>\n</head>`);
  html = html.replace(/<div id="root">[\s\S]*?<\/div>/, `<div id="root">${contentBlock}</div>`);
  html = stripShellNoscript(html);

  return html;
}

/**
 * The articles that mention one club or player, newest first.
 *
 * jsonb containment. Matching on `kind` as well as the id matters: the
 * provider numbers teams, players and competitions in separate spaces, so
 * team 33 and league 33 are different things and only `kind` tells them
 * apart.
 */
async function fetchHubArticles(kind, id) {
  // Filtered in memory from the cached backend list, the same way
  // writeHubFiles groups its 1,126 pages -- so the live render and the
  // prerendered file agree by construction rather than by two queries
  // happening to behave the same way.
  //
  // This used to be a jsonb containment query against Supabase `posts`. That
  // store stopped being written on 23 November when the sync was removed, so
  // the query would have gone on working while quietly returning a frozen
  // catalogue -- the worst way for this to fail, since "that club has no
  // recent news" looks exactly like a club with no recent news.
  const wanted = Number(id);
  try {
    const all = await fetchPublishedList();
    return all
      .filter((p) =>
        Array.isArray(p.entities) &&
        p.entities.some((e) => e?.kind === kind && Number(e.externalId) === wanted))
      // Same cap as the prerendered file.
      .slice(0, 24);
  } catch (e) {
    console.error(`[PRERENDER] hub read failed for ${kind} ${id}: ${e.message}`);
    return null;
  }
}

async function prerenderHub(kind, externalId) {
  const id = Number(externalId);
  if (!Number.isInteger(id) || id <= 0) return null;

  const cacheKey = `prerender:hub:${kind}:${id}`;
  const hit = cacheGet(cacheKey);
  if (hit) return hit.data;

  const rows = await fetchHubArticles(kind, id);
  const html = buildHubHtml(kind, id, rows);
  if (!html) return null;

  cacheSet(cacheKey, html, { fresh: 300, stale: 1800 });
  return html;
}

/**
 * Write every hub page nginx will actually serve.
 *
 * This is the part that counts in production. `location /` ends in
 * `try_files $uri $uri/ /index.html`, so nginx answers /team/33 off disk and
 * the server's own route above never runs -- exactly as /news/:slug is
 * really served by the files `writeArticleFiles` leaves behind, not by its
 * route. The file goes at team/33/index.html so the `$uri/` arm of that
 * try_files finds a directory and the `index` directive serves it.
 *
 * One query for every hub, not one per hub: grouping ~1,800 articles in
 * memory costs nothing, while 500 containment queries every half hour would
 * be a self-inflicted load problem.
 */
async function writeHubFiles() {
  try {
    const here = path.dirname(new URL(import.meta.url).pathname);
    const distRoots = [path.resolve(here, '..', 'dist'), '/var/www/lastfootball/dist'];
    let distRoot = null;
    for (const d of distRoots) { if (fs.existsSync(d)) { distRoot = d; break; } }
    if (!distRoot) { console.error('[PRERENDER] no dist dir found for hubs'); return; }

    const posts = await fetchPublishedList();
    if (!Array.isArray(posts)) {
      console.error('[PRERENDER] hub pass: no posts returned');
      return;
    }

    // Grouped newest-first, because `posts` already came back that way.
    const byHub = new Map();
    for (const post of posts) {
      if (!post.slug || !post.title || !Array.isArray(post.entities)) continue;
      for (const e of post.entities) {
        if (!e || !e.externalId || !e.name) continue;
        if (!HUB_SEGMENTS[e.kind]) continue;
        const key = `${e.kind}:${Number(e.externalId)}`;
        let list = byHub.get(key);
        if (!list) { list = []; byHub.set(key, list); }
        // Same cap as the request path, so the file and the live render agree.
        if (list.length < 24) list.push(post);
      }
    }

    let written = 0;
    let skipped = 0;
    const writtenHubs = new Set();
    for (const [key, rows] of byHub) {
      const sep = key.indexOf(':');
      const kind = key.slice(0, sep);
      const id = Number(key.slice(sep + 1));
      const html = buildHubHtml(kind, id, rows);
      // Nothing is written for a hub with no name: buildHubHtml refuses it,
      // and a file is a louder way to be wrong than a live page.
      if (!html) { skipped++; continue; }
      const segment = HUB_SEGMENTS[kind];
      if (!segment) { skipped++; continue; }
      const dir = path.join(distRoot, segment, String(id));
      try {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'index.html'), html, 'utf8');
        written++;
        writtenHubs.add(`${segment}/${id}`);
      } catch { skipped++; }
    }
    console.log(`[PRERENDER] Wrote ${written} hub page(s) to ${distRoot}` +
      (skipped ? `, skipped ${skipped}` : ''));

    await removeEmptyHubs({
      distRoot,
      written: writtenHubs,
      segments: HUB_SEGMENTS,
      minArticles: (kind) => (kind === 'PLAYER' ? MIN_PLAYER_HUB_ARTICLES : 1),
      backendQuery,
    });
  } catch (e) {
    console.error('[PRERENDER] writeHubFiles error:', e.message);
  }
}

/**
 * A finished match as a file, so nginx answers /match/:id without the upstream API.
 *
 * The live route renders from `fetchMatchAggregate`, which tags a non-live match
 * `tier: 'low'` -- the lane whose own comment says it exists so that "crawler
 * breadth on old pages" throttles first. A crawl of many match pages exhausts it,
 * and every page after that renders "Match not found". Stopping that empty result
 * being CACHED (10 December) never stopped it being PRODUCED, which is why 1,780
 * match URLs were soft 404s on 22 December and Google's validation failed.
 *
 * The report for the match already carries what a crawler needs -- both clubs, the
 * competition, the date, the result in its own title -- and it is already in memory
 * on every list pass, so this file costs no upstream call at all. Readers still get
 * lineups, stats and momentum when the page hydrates over it.
 *
 * `position` is the report generator's own convention: 0 home, 1 away. Without it
 * this would be guessing which club was at home, and a SportsEvent naming the wrong
 * home side is worse than one naming neither.
 */
function buildMatchHtml(fixtureId, row) {
  const id = Number(fixtureId);
  if (!Number.isInteger(id) || id <= 0) return null;
  if (!row || !row.slug || !row.title) return null;

  const teams = (Array.isArray(row.entities) ? row.entities : [])
    .filter((e) => e && e.kind === 'TEAM' && typeof e.name === 'string' && e.name.trim())
    .sort((a, b) => (a.position ?? 9) - (b.position ?? 9));
  // One club is not a fixture. Nothing is written rather than half a match.
  if (teams.length < 2) return null;
  const home = teams[0].name.trim();
  const away = teams[1].name.trim();

  const shell = getSpaShell();
  if (!shell) return null;

  const BASE = 'https://lastfootball.com';
  // Trailing slash deliberately. `/match/:id` has no Node route, so nginx falls
  // through to `try_files $uri/`, finds this directory and 301s to the slashed
  // form -- unlike the hubs, which a route serves at the bare path. The canonical
  // has to name the URL that answers 200, or every one of these pages would
  // declare a canonical that redirects away from itself.
  const url = `${BASE}/match/${id}/`;
  const fixture = `${home} vs ${away}`;
  const league = row.league || null;
  const reportHref = `/news/${encodeURIComponent(row.slug)}`;

  // A generated report carries the MATCH date as publishedAt, which is the date
  // this page should claim -- see the ordering note on fetchAllPublishedFromBackend.
  let when = null;
  const d = new Date(row.published_at);
  if (!Number.isNaN(d.getTime())) {
    when = {
      iso: d.toISOString().slice(0, 10),
      human: d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }),
    };
  }

  const pageTitle = `${fixture}${league ? ` - ${league}` : ''} | Last Football`;
  const desc = `Result, match report and stats for ${fixture}`
    + `${league ? ` in the ${league}` : ''}${when ? ` on ${when.human}` : ''}.`;

  const contentBlock = `
    <section class="prerendered-match">
      <h1>${escapeHtml(fixture)}</h1>
      <p>${escapeHtml(desc)}</p>
      <ul class="match-facts">
        ${league ? `<li>${escapeHtml(league)}</li>` : ''}
        ${when ? `<li><time datetime="${when.iso}">${escapeHtml(when.human)}</time></li>` : ''}
        <li><a href="${reportHref}">${escapeHtml(row.title)}</a></li>
      </ul>
    </section>`;

  // SportsEvent, because the subject of a match page is the fixture and not
  // either club -- naming one of them the subject asserts something untrue about
  // the other. No `eventStatus`: schema.org has no value meaning "played", and
  // EventScheduled would be a lie about a match that has finished.
  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'SportsEvent',
    '@id': url,
    url,
    name: fixture,
    description: desc,
    ...(when ? { startDate: when.iso } : {}),
    homeTeam: { '@type': 'SportsTeam', name: home },
    awayTeam: { '@type': 'SportsTeam', name: away },
    ...(league ? { superEvent: { '@type': 'SportsOrganization', name: league } } : {}),
    isPartOf: { '@type': 'WebSite', '@id': `${BASE}/#website`, name: 'Last Football', url: BASE },
  };

  let html = shell;
  html = html.replace(/<title>[\s\S]*?<\/title>/, `<title>${escapeHtml(pageTitle)}</title>`);
  html = html.replace(/<meta name="description"[^>]*>/, `<meta name="description" content="${escapeHtml(desc)}" />`);
  if (/<link rel="canonical"/.test(html)) {
    html = html.replace(/<link rel="canonical"[^>]*>/, `<link rel="canonical" href="${url}" />`);
  } else {
    html = html.replace('</head>', `  <link rel="canonical" href="${url}" />\n</head>`);
  }
  html = html
    .replace(/<meta property="og:type"[^>]*>/, `<meta property="og:type" content="website" />`)
    .replace(/<meta property="og:url"[^>]*>/, `<meta property="og:url" content="${url}" />`)
    .replace(/<meta property="og:title"[^>]*>/, `<meta property="og:title" content="${escapeHtml(pageTitle)}" />`)
    .replace(/<meta property="og:description"[^>]*>/, `<meta property="og:description" content="${escapeHtml(desc)}" />`)
    .replace(/<meta name="twitter:title"[^>]*>/, `<meta name="twitter:title" content="${escapeHtml(pageTitle)}" />`)
    .replace(/<meta name="twitter:description"[^>]*>/, `<meta name="twitter:description" content="${escapeHtml(desc)}" />`);
  html = html.replace('</head>', `  <script type="application/ld+json">${JSON.stringify(jsonLd)}</script>\n</head>`);
  html = html.replace(/<div id="root">[\s\S]*?<\/div>/, `<div id="root">${contentBlock}</div>`);
  html = stripShellNoscript(html);

  return html;
}

/**
 * Write a file for every match that has a published report.
 *
 * Only those: a match with no report has nothing truthful to put on the page,
 * and a file saying so would be the same soft 404 written to disk. Those URLs
 * need a real 404 instead, which is a separate change.
 */
async function writeMatchFiles() {
  try {
    const here = path.dirname(new URL(import.meta.url).pathname);
    const distRoots = [path.resolve(here, '..', 'dist'), '/var/www/lastfootball/dist'];
    let distRoot = null;
    for (const d of distRoots) { if (fs.existsSync(d)) { distRoot = d; break; } }
    if (!distRoot) { console.error('[PRERENDER] no dist dir found for matches'); return; }

    const posts = await fetchPublishedList();
    if (!Array.isArray(posts)) {
      console.error('[PRERENDER] match pass: no posts returned');
      return;
    }

    // `posts` is newest first, so where a fixture was written up twice the later
    // article wins and the earlier one is skipped rather than overwriting it.
    const seen = new Set();
    let written = 0;
    let skipped = 0;
    for (const post of posts) {
      const id = Number(post.fixture_id);
      if (!Number.isInteger(id) || id <= 0) continue;
      if (seen.has(id)) continue;
      seen.add(id);

      const html = buildMatchHtml(id, post);
      if (!html) { skipped++; continue; }
      const dir = path.join(distRoot, 'match', String(id));
      try {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'index.html'), html, 'utf8');
        written++;
      } catch { skipped++; }
    }
    console.log(`[PRERENDER] Wrote ${written} match page(s) to ${distRoot}` +
      (skipped ? `, skipped ${skipped}` : ''));
  } catch (e) {
    console.error('[PRERENDER] writeMatchFiles error:', e.message);
  }
}

async function buildSitemapXml() {
  const BASE = 'https://lastfootball.com';
  const today = new Date().toISOString().split('T')[0];
  const staticPages = [
    { loc: '/', freq: 'always', pri: '1.0' },
    { loc: '/live', freq: 'always', pri: '0.9' },
    { loc: '/fixtures', freq: 'daily', pri: '0.9' },
    { loc: '/news', freq: 'hourly', pri: '0.9' },
    { loc: '/stats', freq: 'daily', pri: '0.8' },
    // Archived, not removed. The 2026 tournament finished on 19 July, so daily
    // crawling and the highest priority on the site were telling search engines
    // the opposite of the truth -- and diluting the signal for the club and
    // competition hubs that the entity graph actually rests on. The pages stay
    // live and indexed; they just stop claiming to be the main event.
    { loc: '/worldcup', freq: 'yearly', pri: '0.4' },
    { loc: '/worldcup/fixtures', freq: 'yearly', pri: '0.3' },
    { loc: '/compare', freq: 'weekly', pri: '0.7' },
    { loc: '/search', freq: 'weekly', pri: '0.6' },
  ];
  const urls = staticPages.map(p =>
    `  <url><loc>${BASE}${p.loc}</loc><changefreq>${p.freq}</changefreq><priority>${p.pri}</priority></url>`
  );
  let complete = false;
  try {
    const posts = await fetchPublishedList();
    complete = posts.length > 0;
    if (complete) {
      // Club and player pages, collected from the articles that mention them
      // in the same pass. A hub that no article links to is left out: it has
      // nothing on it, and asking a crawler to fetch an empty page spends
      // crawl budget the articles need.
      const hubs = new Map();

      for (const p of posts) {
        if (!p.slug) continue;
        const lastmod = (p.updated_at || p.published_at || '').split('T')[0] || today;
        const pri = p.category === 'match-report' ? '0.7' : '0.8';
        urls.push(`  <url><loc>${BASE}/news/${encodeURIComponent(p.slug)}</loc><lastmod>${lastmod}</lastmod><changefreq>weekly</changefreq><priority>${pri}</priority></url>`);

        if (!Array.isArray(p.entities)) continue;
        for (const e of p.entities) {
          if (!e || !e.externalId || !e.name) continue;
          // LEAGUE joined these once /league/:id existed. Before that a
          // sitemap entry for one would have pointed at a 404.
          const segment = HUB_SEGMENTS[e.kind];
          if (!segment) continue;
          const key = `${segment}/${e.externalId}`;
          // Posts come back newest first, so the first sighting of a hub is
          // its most recent article -- which is the lastmod that matters.
          // The count decides whether a player hub is listed at all.
          const seen = hubs.get(key);
          if (seen) seen.count++;
          else hubs.set(key, { lastmod, kind: e.kind, count: 1 });
        }
      }

      for (const [key, hub] of hubs) {
        // A hub the site will not serve as a page must not be advertised as
        // one: buildHubHtml refuses a thin player hub, so a sitemap entry for
        // it would send a crawler to the client-rendered shell and spend the
        // crawl budget the articles need.
        if (hub.kind === 'PLAYER' && hub.count < MIN_PLAYER_HUB_ARTICLES) continue;
        urls.push(`  <url><loc>${BASE}/${key}</loc><lastmod>${hub.lastmod}</lastmod><changefreq>weekly</changefreq><priority>0.6</priority></url>`);
      }
    }
  } catch (e) { console.error('[SITEMAP] posts fetch error:', e.message); }

  // An empty list means the backend did not answer, usually because a deploy is
  // restarting it. Keep the last whole sitemap: on 22 December 2026 one restart
  // replaced every article and team address with the nine static ones above.
  const last = lastGood.get('sitemap:xml');
  if (!complete && last) return last.data;

  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join('\n')}\n</urlset>`;
  if (complete) cacheSet('sitemap:xml', xml, { fresh: 600, stale: 1800 });
  return xml;
}

// Write the sitemap to the static dist file that nginx serves directly.
// This sidesteps any nginx routing quirks — nginx always serves dist/sitemap.xml fine.
async function writeSitemapFile() {
  try {
    const xml = await buildSitemapXml();
    // Resolve dist relative to this file (server/index.mjs -> ../dist), not cwd,
    // since the process may run from the server/ directory.
    const here = path.dirname(new URL(import.meta.url).pathname);
    const candidates = [
      path.resolve(here, '..', 'dist', 'sitemap.xml'),   // server/ -> ../dist
      '/var/www/lastfootball/dist/sitemap.xml',           // absolute fallback
    ];
    let written = false;
    for (const distPath of candidates) {
      try {
        if (!fs.existsSync(path.dirname(distPath))) continue;
        fs.writeFileSync(distPath, xml, 'utf8');
        const count = (xml.match(/<url>/g) || []).length;
        console.log(`[SITEMAP] Wrote ${count} URLs to ${distPath}`);
        written = true;
        break;
      } catch (e) { /* try next candidate */ }
    }
    if (!written) console.error('[SITEMAP] could not write to any dist path');
  } catch (e) {
    console.error('[SITEMAP] file write error:', e.message);
  }
}

// Write static prerendered HTML files for all published posts to dist/news/<slug>.html.
// nginx serves these directly via try_files (no proxy needed — proven to work on this
// setup, unlike location-proxy blocks). Crawlers get full content; React still hydrates.

/**
 * Every published post, fetched a page at a time.
 *
 * PostgREST caps a response at 1,000 rows however large a `limit` asks for,
 * and says nothing about having done it. `limit=2000` therefore returned the
 * newest 1,000 and looked like the whole table, which is how 664 of 1,664
 * published articles came to have no prerendered file and no sitemap entry.
 * The log line "Wrote 1000 article HTML files" read like a total when it was
 * a ceiling -- a round number that should have been suspicious.
 *
 * The order carries `slug` as a tiebreaker because `published_at` has ties:
 * ordering by it alone is not a total order, so rows could shift between
 * pages and be fetched twice or skipped entirely.
 */

// `full` forces every article to be re-rendered. Pass it on startup and after
// anything that changes the TEMPLATE below rather than the articles: a template
// edit changes no row, so the freshness check would otherwise leave every file
// on disk as it was and the change would never appear. A deploy restarts this
// service, so a full pass follows every deploy for free -- which also rebuilds
// the files a deploy wiped along with `dist`.
async function writeArticleFiles(full = false) {
  try {
    const here = path.dirname(new URL(import.meta.url).pathname);
    const distRoots = [
      path.resolve(here, '..', 'dist'),
      '/var/www/lastfootball/dist',
    ];
    let distRoot = null;
    for (const d of distRoots) { if (fs.existsSync(d)) { distRoot = d; break; } }
    if (!distRoot) { console.error('[PRERENDER] no dist dir found'); return; }

    const newsDir = path.join(distRoot, 'news');
    if (!fs.existsSync(newsDir)) fs.mkdirSync(newsDir, { recursive: true });

    // `updated_at` comes along so an article whose file is already current can be
    // skipped WITHOUT fetching it.
    //
    // This pass used to fetch every article's full body and json_ld on every run,
    // 48 times a day: one `prerenderArticle` query per article, ~2,600 bytes a row
    // across 2,064 articles, about 5.9 MB a pass and 281 MB a day. That was roughly
    // three quarters of the Supabase egress that put this project over its Free
    // plan quota (9.67 GB against a 5 GB allowance) on 19 November 2026. Almost all
    // of it rewrote files byte-for-byte identical to the ones already on disk.
    //
    // The list query itself is cheap -- slug and a timestamp, no bodies -- so the
    // cost of a pass is now proportional to what actually changed.
    // Backend-sourced since 20 Nov. Besides removing the last Supabase read on
    // this path, it makes the freshness check mean something: `posts.updated_at`
    // is rewritten by every sync, so all 2,064 rows were restamped nightly and
    // a full re-render followed. News.updatedAt changes when an article is
    // actually edited.
    const posts = await fetchPublishedList();
    if (!Array.isArray(posts)) return;

    await removeWithdrawnArticles({ newsDir, published: new Set(posts.map((p) => p.slug)), backendQuery });

    let written = 0, skipped = 0;
    for (const p of posts) {
      if (!p.slug) continue;
      const target = path.join(newsDir, `${p.slug}.html`);

      if (!full) {
        // Render when the file is missing, or when the row changed after the file
        // was written. With no timestamp at all there is no change signal, so an
        // existing file is left alone rather than rebuilt on every pass forever;
        // `full` still catches it.
        let current = false;
        try {
          const stat = fs.statSync(target);
          const stamp = Date.parse(p.updated_at || p.published_at || '');
          current = Number.isFinite(stamp) ? stat.mtimeMs > stamp : true;
        } catch { /* no file -> render */ }
        if (current) { skipped++; continue; }
      }

      try {
        // The cached page outlives the half hour between passes. Without this, a
        // correction made soon after publishing rewrote the OLD text with a new
        // file time, and the check above then called it current from then on.
        cache.delete('prerender:' + p.slug);
        const html = await prerenderArticle(p.slug);
        if (!html) continue;
        // Write both /news/<slug>.html and /news/<slug>/index.html so try_files matches
        // either "$uri" (with .html) or "$uri/" patterns.
        fs.writeFileSync(target, html, 'utf8');
        written++;
      } catch (e) { /* skip this one */ }
    }
    console.log(`[PRERENDER] Wrote ${written}, skipped ${skipped} (already current) of ${posts.length} articles${full ? ' [full]' : ''} to ${newsDir}`);
  } catch (e) {
    console.error('[PRERENDER] writeArticleFiles error:', e.message);
  }
}



