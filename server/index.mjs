// 13 on the Usion game host: serves the game and sends the tournament reminder.
//
// Usion.notify only reaches a player while the app is open, so the reminder has to
// come from a server: players registered for an event get a push REMIND_LEAD_MS
// (2 min by default) before it starts, app closed or not, unless they turned it off. It is
// the call to come in: only players in the app before the start get a table.
//
// «Every evening» registrants are reminded for every event (store.dailyUsers).
//   GET    /api/reminder            → { configured, decided, enabled, daily, events, lead_ms }
//   PUT    /api/reminder            { enabled, locale }   on/off (after Usion's permission prompt)
//   POST   /api/reminder/event      { startsAt, daily? }  "I registered for this event (every evening)"
//   DELETE /api/reminder/event      { startsAt, daily? }  "I withdrew (from every evening too)"
//   GET    /api/time                → { now }   server clock, no token (tournament timing)
//   GET    /api/supporters          → { top, me }   the supporter board (donations through Usion.wallet.donate)
//   POST   /api/supporters/donation { amount, transactionId, n, a }   a donation that just went through
//   PUT    /api/supporters/me       { show, n, a }   show / hide me on the board
//   GET    /api/supporters/ranks?ids=a,b,c → { totals: { id: total } }   the players at a table (shown ones only)
//   /api/tournament/v3, /registration, /table  server tournament enrollment, bracket and play
//
// Every /api call carries the Usion iframe token (Authorization: Bearer …); the
// player id comes from Usion's verify-token, never from the client.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createIdentity, createNotifier } from './usion.mjs';
import { memoryStore, mongoStore } from './store.mjs';
import { attachSockets } from './sockets.mjs';
import { TOUR_CHECKIN_MS, TOUR_REMIND_LEAD_MS, TOUR_REMIND_SPREAD_MS, tourCurrentStart } from './schedule.mjs';
import { createTournament, usesTournamentServer } from './tournament.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
// Only the game itself is public: never the server code, tests or .git.
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/rules.js': ['rules.js', 'text/javascript; charset=utf-8'],
  '/script.js': ['script.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};
// Card sounds (script.js SFX_FILES).
for (const f of ['place-1', 'place-2', 'place-3', 'place-4', 'slide-1', 'slide-2', 'slide-3', 'sweep-1', 'sweep-2', 'deal']) STATIC[`/assets/sfx/${f}.mp3`] = [`assets/sfx/${f}.mp3`, 'audio/mpeg'];
// Card decks (script.js deckTable). Only the webp copies ship; the source PNGs stay on disk.
for (const d of ['night-steppe', 'felt-craft', 'neon-city']) for (const k of ['face', 'back']) STATIC[`/assets/skins/${d}/${k}.webp`] = [`assets/skins/${d}/${k}.webp`, 'image/webp'];
// Table pictures (style.css body[data-table]).
for (const t of ['royal', 'night', 'ger', 'jade', 'neon', 'frost']) STATIC[`/assets/table/${t}.webp`] = [`assets/table/${t}.webp`, 'image/webp'];
const DAY = 24 * 60 * 60 * 1000;

export function createApp({ store, identity, notifier, leadMs = TOUR_REMIND_LEAD_MS, spreadMs = TOUR_REMIND_SPREAD_MS,
  tickMs = 15000, now = () => Date.now(), log = console } = {}) {
  const files = new Map();
  const tournament = createTournament(store);
  async function serveStatic(req, res, pathname) {
    const entry = STATIC[pathname];
    if (!entry) return false;
    let body = files.get(entry[0]);
    if (!body) { body = await readFile(path.join(ROOT, entry[0])); if (process.env.NODE_ENV === 'production') files.set(entry[0], body); }
    res.writeHead(200, { 'Content-Type': entry[1],
      // index.html bumps ?v= on script/style, so only the page itself must never be cached.
      'Cache-Control': entry[0] === 'index.html' ? 'no-cache' : 'public, max-age=300' });
    res.end(req.method === 'HEAD' ? undefined : body);
    return true;
  }

  const json = (res, status, data) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(data));
  };
  async function readBody(req) {
    let size = 0; const chunks = [];
    for await (const c of req) { size += c.length; if (size > 4096) throw Object.assign(new Error('too large'), { status: 413 }); chunks.push(c); }
    if (!size) return {};
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) || {}; }
    catch { throw Object.assign(new Error('bad json'), { status: 400 }); }
  }
  async function view(userId) {
    const p = await store.getPref(userId);
    return { configured: notifier.enabled, decided: !!p?.decided, enabled: !!p?.enabled, daily: !!p?.daily,
      events: await store.upcomingEvents(userId, now()), lead_ms: leadMs };
  }
  // An event a client may register: today's or tomorrow's, nothing far off or long past.
  const validStart = (v) => Number.isSafeInteger(v) && v > now() - 60 * 60 * 1000 && v < now() + 2 * DAY;

  // ── Supporters ────────────────────────────────────────────────────────
  // The donation itself is Usions' own sheet (Usion.wallet.donate); the client
  // reports what went through, once per transaction id. Usion offers no way to
  // look a donation up yet, so the amount is the client's word, capped.
  const SUPPORT_TOP = 50;
  const supProfile = (body) => {
    const p = {};
    if (typeof body.n === 'string' && body.n.trim()) p.n = body.n.trim().slice(0, 24);
    if (typeof body.a === 'string' && body.a.length <= 200 && /^https:\/\//.test(body.a)) p.a = body.a;
    return p;
  };
  async function supportersView(userId) {
    const [rows, mine] = await Promise.all([store.supporters.top(SUPPORT_TOP), store.supporters.get(userId)]);
    return { top: rows.map(r => ({ id: r._id, n: r.n || '', a: r.a || null, total: r.total })),
      me: { total: mine?.total || 0, show: mine ? mine.show !== false : true } };
  }
  async function supportersRequest(pathname, method, userId, body, searchParams) {
    if (pathname === '/api/supporters' && method === 'GET') return [200, await supportersView(userId)];
    if (pathname === '/api/supporters/ranks' && method === 'GET') {
      const ids = [...new Set(String(searchParams.get('ids') || '').split(',').map(v => v.trim()).filter(v => v && v.length <= 80))].slice(0, 16);
      const rows = ids.length ? await store.supporters.ranks(ids) : [];
      return [200, { totals: Object.fromEntries(rows.map(r => [r._id, r.total])) }];
    }
    if (pathname === '/api/supporters/donation' && method === 'POST') {
      const amount = body.amount, tx = body.transactionId;
      if (!Number.isInteger(amount) || amount < 1 || amount > 1e7) return [400, { error: 'bad amount' }];
      if (typeof tx !== 'string' || !/^[\w:.-]{4,100}$/.test(tx)) return [400, { error: 'bad transactionId' }];
      await store.supporters.addDonation(userId, tx, amount, supProfile(body), now());
      return [200, await supportersView(userId)];
    }
    if (pathname === '/api/supporters/me' && method === 'PUT') {
      if (typeof body.show !== 'boolean') return [400, { error: 'show must be boolean' }];
      await store.supporters.setProfile(userId, { show: body.show, ...supProfile(body) });
      return [200, await supportersView(userId)];
    }
    return [404, { error: 'not_found' }];
  }

  async function api(req, res, pathname, searchParams) {
    const token = /^Bearer (.+)$/.exec(req.headers.authorization || '')?.[1];
    let user;
    try { user = await identity.verify(token); }
    catch { return json(res, 503, { error: 'usion_unavailable' }); }
    if (!user) return json(res, 401, { error: 'unauthorized' });
    const body = ['PUT', 'POST', 'DELETE'].includes(req.method) ? await readBody(req) : {};

    if (pathname === '/api/tournament' || pathname.startsWith('/api/tournament/')) {
      const [status, data] = await tournament.request(pathname, req.method, user.id, searchParams, body, now());
      return json(res, status, data);
    }

    if (pathname === '/api/supporters' || pathname.startsWith('/api/supporters/')) {
      return json(res, ...await supportersRequest(pathname, req.method, user.id, body, searchParams));
    }

    if (pathname === '/api/reminder' && req.method === 'GET') {
      // Opening the tournament keeps an «every evening» subscription alive.
      const p = await store.getPref(user.id);
      if (p?.daily) await store.setPref(user.id, { dailySeen: now() });
      return json(res, 200, await view(user.id));
    }
    if (pathname === '/api/reminder' && req.method === 'PUT') {
      if (typeof body.enabled !== 'boolean') return json(res, 400, { error: 'enabled must be boolean' });
      if (body.enabled && !notifier.enabled) return json(res, 409, { error: 'not_configured' });
      await store.setPref(user.id, { enabled: body.enabled, decided: true, locale: body.locale === 'en' ? 'en' : 'mn' });
      return json(res, 200, await view(user.id));
    }
    if (pathname === '/api/reminder/event' && (req.method === 'POST' || req.method === 'DELETE')) {
      const startsAt = Number(body.startsAt);
      if (!validStart(startsAt)) return json(res, 400, { error: 'bad startsAt' });
      if (usesTournamentServer(startsAt) && now() >= startsAt - 10000) return json(res, 409, { error: 'registration_closed' });
      const managedDaily = usesTournamentServer(startsAt) && !!(await store.getPref(user.id))?.tournamentDaily;
      if (req.method === 'POST') {
        await store.addEvent(user.id, startsAt);
        if (body.daily === true && !managedDaily) await store.setPref(user.id, { daily: true, dailySeen: now() });
      } else {
        await store.removeEvent(user.id, startsAt);
        if (body.daily === false && !managedDaily) await store.setPref(user.id, { daily: false });
      }
      return json(res, 200, await view(user.id));
    }
    return json(res, 404, { error: 'not_found' });
  }

  async function dbHealth() {
    const timed = async (run) => {
      const t0 = Date.now();
      try {
        const v = await Promise.race([run(), new Promise((_, no) => setTimeout(() => no(new Error('timeout')), 4000))]);
        return { ok: true, ms: Date.now() - t0, ...(Array.isArray(v) ? { n: v.length } : {}) };
      } catch (e) { return { ok: false, ms: Date.now() - t0, error: String(e?.message || e).slice(0, 120) }; }
    };
    // No roster reads here: they cost ~4 s of the database's bandwidth each.
    return { ping: await timed(() => store.ping()), roster: tournament.rosterStats() };
  }

  async function handle(req, res) {
    const { pathname, searchParams } = new URL(req.url, 'http://x');
    try {
      // Always 200 (the game host rolls back a release whose health fails), but
      // says whether the database answers and how fast the tournament's own
      // reads are: a slow or lost Mongo leaves the tournament screen unable to
      // load while everything else looks fine (2026-12-06).
      if (pathname === '/health' || pathname === '/healthz') {
        return json(res, 200, { ok: true, store: store.kind, notify: notifier.enabled, db: await dbHealth() });
      }
      // The tournament's clock. Every phone runs the event on its own clock, and a
      // phone set by hand can be minutes off: it registers after the draw, deals
      // early, stamps results in the future. The page measures its offset from this.
      if (pathname === '/api/time' && (req.method === 'GET' || req.method === 'HEAD')) return json(res, 200, { now: now() });
      if (pathname.startsWith('/api/')) return await api(req, res, pathname, searchParams);
      if ((req.method === 'GET' || req.method === 'HEAD') && await serveStatic(req, res, pathname)) return;
      res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not found');
    } catch (e) {
      if (!e.status) log.error('request failed', req.method, pathname, e.message);
      if (!res.headersSent) json(res, e.status || 500, { error: e.status ? e.message : 'server_error' });
    }
  }

  // ── The reminder clock ────────────────────────────────────────────────
  // «Every evening» subscribers get tonight's event filed for them once it is
  // due. Each event is claimed atomically before sending, so a restart or a
  // second replica never pushes the same reminder twice. A failed push is
  // retried every minute until the event starts; after that it would be useless.
  //
  // The pushes go out in batches over spreadMs before the lead (18:51 → 18:57 for
  // 19:00), not all at 18:57: every push opens the app, and 2000 phones opening it
  // in the same few seconds is the load spike that took the server down at the
  // draw. Each tick sends its share of what is left, so the last batch lands at
  // the lead; from then on whatever remains (retries) goes out at once.
  let running = false;
  async function runDue() {
    if (running || !notifier.enabled) return { sent: 0 };
    running = true;
    let sent = 0;
    try {
      const t0 = now(), start = tourCurrentStart(t0);
      const ahead = leadMs + spreadMs;
      if (start > t0 && start - ahead <= t0) {
        for (const id of await store.dailyUsers(t0)) await store.addEvent(id, start);
      }
      // This tick's share: what is left, divided over the ticks until the lead.
      const untilLead = start - leadMs - t0;
      let budget = start - ahead <= t0 && untilLead > tickMs
        ? Math.ceil((await store.countDue(t0, ahead)) * tickMs / untilLead) : Infinity;
      while (budget > 0) {
        const t = now();
        const batch = await store.claimDue(t, ahead, Math.min(8, budget));
        if (!batch.length) break;
        budget -= batch.length;
        await Promise.all(batch.map(async (e) => {
          const p = await store.getPref(e.userId);
          // Every registered player is told to come in: since 2026-12-01 only the
          // players in the app before the start are seated. The one exception is
          // somebody who turned the reminder off («Дараа» / «Унтраах»).
          if (p?.decided && !p.enabled) return store.finish(e._id, 'skipped');
          try {
            await notifier.send(e.userId, { locale: p?.locale, leadMs: e.startsAt - now() });
            sent++;
            await store.finish(e._id, 'sent', { sentAt: now() });
          } catch (err) {
            log.warn('reminder failed', e._id, err.message);
            await store.finish(e._id, 'pending', { retryAt: t + 60000 });
          }
        }));
      }
      return { sent };
    } finally { running = false; }
  }

  return { handle, runDue, runTournament: () => tournament.tick(now()), prune: () => store.prune(now() - 3 * DAY) };
}

/** Parks the running online tables in the store when the container is told to
 *  stop, so a release does not break them up (docker waits 10 s, then kills). */
export function saveOnStop({ store, live, log = console, exit = (c) => process.exit(c), signals = process }) {
  let once = null;
  const stop = () => (once ||= (async () => {
    const giveUp = setTimeout(() => { log.error('saving the tables took too long'); exit(1); }, 8000);
    try {
      const rows = live.stop();
      await store.live.save(Date.now(), rows);
      log.log(`stopping: ${rows.length - 1} tables saved`);
    } catch (e) { log.error('saving the tables failed', e.message); }
    clearTimeout(giveUp);
    exit(0);
  })());
  signals.on('SIGTERM', stop); signals.on('SIGINT', stop);
  return stop;
}
/** The tables the last container parked. Older than LIVE_MAX_MS: everybody has gone. */
export async function restoreTables({ store, restore, log = console }) {
  try {
    const n = restore(await store.live.take(Date.now() - LIVE_MAX_MS));
    if (n) log.log(`${n} tables restored`);
    return n;
  } catch (e) { log.error('restoring the tables failed', e.message); return 0; }
}
const LIVE_MAX_MS = 5 * 60 * 1000;

async function main() {
  const env = process.env;
  // USION_* names and the game host guide names (SERVICE_ID, API_URL, NOTIFY_SECRET) both work.
  const apiUrl = env.USION_API_URL || env.API_URL || 'https://mobile.mongolai.mn';
  const serviceId = env.USION_SERVICE_ID || env.SERVICE_ID || '';
  const secret = env.USION_NOTIFY_SECRET || env.NOTIFY_SECRET || '';
  const store = env.MONGODB_URI ? await mongoStore(env.MONGODB_URI, env.MONGODB_DB || 't13') : memoryStore();
  const identity = createIdentity({ serviceId, apiUrl, devMode: env.NODE_ENV !== 'production' });
  const notifier = createNotifier({ serviceId, secret, apiUrl });
  const app = createApp({ store, identity, notifier, leadMs: Number(env.REMIND_LEAD_MS) || TOUR_REMIND_LEAD_MS,
    spreadMs: env.REMIND_SPREAD_MS !== undefined ? Number(env.REMIND_SPREAD_MS) : TOUR_REMIND_SPREAD_MS });
  const port = Number(env.PORT) || 3000;
  const http = createServer(app.handle);
  // Live tables: the server deals, keeps every hand and runs the clock (sockets.mjs).
  const sockets = attachSockets(http, { identity });
  await restoreTables({ store, restore: sockets.rooms.restore });
  saveOnStop({ store, live: sockets });
  http.listen(port, () => console.log(
    `13 on :${port} · store ${store.kind} · reminders ${notifier.enabled ? 'on' : 'off (service id or notify secret missing)'}`));
  if (store.kind === 'memory' && env.NODE_ENV === 'production') console.warn('MONGODB_URI is not set: reminder sign-ups are lost on every restart.');
  setInterval(() => app.runDue().catch(e => console.error('reminder tick', e.message)), 15000);
  setInterval(() => app.runTournament().catch(e => console.error('tournament tick', e.message)), 1000);
  // Also a minute after start: every release restarts the container, which kept
  // the 6-hour timer from ever firing (2026-12-06: 1173 rows over 3 days old).
  const prune = () => app.prune().catch(e => console.error('prune', e.message));
  setTimeout(prune, 60 * 1000);
  setInterval(prune, 6 * 60 * 60 * 1000);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
