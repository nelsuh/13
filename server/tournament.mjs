import { TOUR_CHECKIN_MS, tourCurrentStart, tourStartOn } from './schedule.mjs';
import { createTournamentTables } from './tournament-tables.mjs';

// Leave previous events on the rules and storage keys they were played with.
const DRAW_FROM = Date.UTC(2026, 11, 3);
const DAY = 24 * 60 * 60 * 1000;
const REGISTRATION_CUTOFF_MS = 10000;
const CHECKIN_LATE_MS = 2000;
const DRAW_DELAY_MS = 3000;
const PREVIOUS_DRAW_DELAY_MS = 6000;
const DAILY_MS = 7 * DAY;
const API = '/api/tournament/v3';
// «Every evening» is for players who come: a standing registrant not checked in
// for MISS_LIMIT draws in a row is signed out from the next event on. Counted
// from 2026-12-07 (on 2026-12-06 the tournament screen could not load).
const MISSES_FROM = Date.UTC(2026, 11, 7);
const MISS_LIMIT = 3;
// A cancelled event (nobody came, or every table closed without a winner) hands
// the screen to tomorrow's registration a minute after it is seen to fail,
// instead of leaving a grey bracket up until 01:00 (2026-12-06).
const ROLL_AFTER_MS = 60 * 1000;

export const usesTournamentServer = startsAt => startsAt >= DRAW_FROM && tourStartOn(startsAt) === startsAt;
const late = (startsAt, now) => now >= startsAt - REGISTRATION_CUTOFF_MS;
const getProfile = body => ({
  n: typeof body.n === 'string' ? body.n.slice(0, 24) : '',
  a: typeof body.a === 'string' && body.a.length <= 200 ? body.a : null,
});
function standingAt(pref, startsAt) {
  if (!pref || (pref.dailySeen ?? 0) < startsAt - DAILY_MS) return false;
  const d = pref.tournamentDaily;
  return d ? (startsAt >= d.effectiveAt ? d.active : d.previous) : !!pref.daily;
}
function entryAt(userId, pref, event, startsAt) {
  if (event?.enrolled === false || (!event && !standingAt(pref, startsAt))) return null;
  return { id: userId, n: '', a: null, ...(pref?.tournamentProfile || {}), ...(event?.profile || {}) };
}

export function createTournament(store, { rosterFreshMs = 15000 } = {}) {
  const tables = createTournamentTables(store.tables);
  const lock = new Map();
  let ticking = false;
  const settled = new Set();
  const failedAt = new Map();   // startsAt → when this process saw it cancelled
  function currentStart(now) {
    const start = tourCurrentStart(now), at = failedAt.get(start);
    return at != null && now >= at + ROLL_AFTER_MS ? tourStartOn(start + DAY) : start;
  }

  function serialize(userId, run) {
    const previous = lock.get(userId) || Promise.resolve();
    const next = previous.catch(() => {}).then(run);
    lock.set(userId, next);
    return next.finally(() => { if (lock.get(userId) === next) lock.delete(userId); });
  }

  // Every phone on the tournament screen asks at once, hardest at the draw
  // (19:00:03). Built per request, each one read the whole roster and tried the
  // draw itself: 2026-12-07's draw ran the container out of memory twice.
  // Requests that arrive while a build runs share it, so one runs at a time.
  const bracketBuilds = new Map();   // startsAt → promise
  function getBracket(startsAt, now) {
    let build = bracketBuilds.get(startsAt);
    if (!build) {
      build = buildBracket(startsAt, now).finally(() => { if (bracketBuilds.get(startsAt) === build) bracketBuilds.delete(startsAt); });
      bracketBuilds.set(startsAt, build);
    }
    return build;
  }

  async function buildBracket(startsAt, now) {
    const opensAt = startsAt + DRAW_DELAY_MS;
    let frozen = null;
    if (now >= opensAt) {
      frozen = await store.getTournamentDraw(startsAt);
      if (!frozen) {
        // Players can withdraw after checking in, until registration closes.
        const entries = await readRegisteredPlayers(startsAt);
        frozen = await store.finalizeTournament(startsAt, opensAt, [...entries.keys()]);
      }
      if (frozen) countMisses(startsAt, frozen, now).catch(e => console.error('tournament misses', e.message));
    }
    const openedAt = frozen ? (frozen.openedAt ?? startsAt + PREVIOUS_DRAW_DELAY_MS) : opensAt;
    const bracket = await tables.bracket(startsAt, openedAt, frozen, now);
    if (bracket.phase === 'cancelled' && !failedAt.has(startsAt)) failedAt.set(startsAt, now);
    if (!settled.has(startsAt) && (bracket.phase === 'complete' || bracket.phase === 'cancelled')) {
      if (bracket.championId) {
        const p = frozen.players.find(player => player.id === bracket.championId);
        await store.recordTournamentChampion({ ...p, startsAt, players: frozen.players.length, stages: bracket.stages.length });
      }
      await store.finishTournament(startsAt);
      settled.add(startsAt);
    }
    return bracket;
  }

  const missesCounted = new Set();
  async function countMisses(startsAt, frozen, now) {
    if (startsAt < MISSES_FROM || missesCounted.has(startsAt)) return;
    missesCounted.add(startsAt);
    if (!(await store.claimTournamentMisses(startsAt))) return;
    const here = new Set(frozen.players.map(p => p.id));
    const [prefs, events] = await Promise.all([store.standingRegistrations(startsAt - DAILY_MS), store.eventRegistrations(startsAt)]);
    const withdrawn = new Set(events.filter(e => e.enrolled === false).map(e => e.userId));
    for (const p of prefs) {
      if (!standingAt(p, startsAt) || withdrawn.has(p._id)) continue;
      if (here.has(p._id)) { if (p.tournamentMisses) await store.setPref(p._id, { tournamentMisses: 0 }); continue; }
      const misses = (p.tournamentMisses || 0) + 1;
      if (misses < MISS_LIMIT) { await store.setPref(p._id, { tournamentMisses: misses }); continue; }
      await store.setTournamentStanding(p._id, { daily: false, tournamentMisses: 0, tournamentDroppedAt: now,
        tournamentDaily: { active: false, effectiveAt: tourStartOn(startsAt + DAY), previous: true } }, now);
    }
  }

  async function registration(userId, startsAt, body, now) {
    if (!['today', 'daily', 'withdraw', 'stop_daily', 'import_today', 'import_daily'].includes(body.kind)) {
      return [400, { error: 'invalid_registration' }];
    }
    const pref = await store.getPref(userId);
    const event = await store.getEvent(userId, startsAt);
    const closed = late(startsAt, now);
    const importing = body.kind.startsWith('import_');
    const daily = body.kind === 'daily' || body.kind === 'import_daily';
    const today = body.kind === 'today' || body.kind === 'import_today';
    const stop = body.kind === 'stop_daily';
    const profile = getProfile(body);
    if (closed && (today || body.kind === 'withdraw' || importing)) return [409, { error: 'registration_closed' }];
    // A client upgrading from shared registration can enroll its own account
    // while signup is open. A stale legacy row cannot undo a newer withdrawal.
    if (importing && (event?.enrolled === false || (daily && pref?.tournamentDaily?.active === false))) {
      return [200, { accepted: true }];
    }
    if (daily || stop) {
      const saved = await store.setTournamentStanding(userId, {
        daily, dailySeen: now, tournamentProfile: profile, tournamentMisses: 0,
        tournamentDaily: { active: daily, effectiveAt: closed ? tourStartOn(startsAt + DAY) : startsAt,
          previous: closed && standingAt(pref, startsAt) },
      }, now);
      if (!saved) return [409, { error: 'registration_changed' }];
    }
    if (!closed) await store.setTournamentEnrollment(userId, startsAt, today || daily, profile, now);
    rosterChanged(startsAt);
    return [200, { accepted: true }];
  }

  async function attend(userId, startsAt, body, now) {
    if (now < startsAt - TOUR_CHECKIN_MS || now > startsAt + CHECKIN_LATE_MS) return [409, { error: 'attendance_closed' }];
    const [pref, event] = await Promise.all([store.getPref(userId), store.getEvent(userId, startsAt)]);
    const player = entryAt(userId, pref, event, startsAt);
    if (!player) return [403, { error: 'registration_required' }];
    const profile = getProfile(body);
    if (!player.n) player.n = profile.n;
    if (!player.a) player.a = profile.a;
    const accepted = await store.addTournamentAttendance(startsAt, player);
    return accepted ? [200, { accepted }] : [409, { error: 'attendance_closed' }];
  }

  // Every phone on the tournament screen polls the view; near the start that is
  // hundreds a minute, and the full roster read is slow: the database hands out
  // ~90 KB/s (2026-12-06: 3.8 s for 1086 standing rows, the query itself 2 ms).
  // So the view gets the last roster at once; behind it, a refresh every
  // rosterFreshMs (or after a registration) reads only the prefs changed since
  // the last read (updatedAt, set by every pref write) plus tonight's event rows.
  // The full read runs once per event per process. Each player's own row is
  // read fresh in view(); the draw reads the roster directly, never from here.
  const rosterCache = new Map();   // startsAt → { at, state, promise, refreshing }
  async function loadRoster(startsAt, prev) {
    const started = new Date();
    let prefs;
    const eventsP = store.eventRegistrations(startsAt);
    if (prev) {
      prefs = new Map(prev.prefs);
      // 5 s of overlap: a write stamped just before the last read began.
      for (const p of await store.standingChanges(new Date(prev.readAt.getTime() - 5000))) prefs.set(p._id, p);
    } else {
      prefs = new Map((await store.standingRegistrations(startsAt - DAILY_MS)).map(p => [p._id, p]));
    }
    const events = await eventsP;
    return { prefs, readAt: started, value: buildRoster(startsAt, [...prefs.values()], events), ms: Date.now() - started.getTime(), full: !prev };
  }
  function registeredPlayers(startsAt) {
    const hit = rosterCache.get(startsAt);
    if (!hit) {
      const entry = { at: Date.now(), state: null, promise: null, refreshing: false };
      entry.promise = loadRoster(startsAt, null).then(state => { entry.state = state; return state.value; });
      rosterCache.clear();
      rosterCache.set(startsAt, entry);
      entry.promise.catch(() => { if (rosterCache.get(startsAt) === entry) rosterCache.delete(startsAt); });
      return entry.promise;
    }
    if (hit.state && Date.now() - hit.at >= rosterFreshMs && !hit.refreshing) {
      hit.refreshing = true;
      const started = Date.now();
      loadRoster(startsAt, hit.state).then(state => { hit.state = state; hit.at = started; },
        e => console.error('tournament roster refresh', e.message)).finally(() => { hit.refreshing = false; });
    }
    return hit.state ? Promise.resolve(hit.state.value) : hit.promise;
  }
  function rosterStats() {
    const hit = [...rosterCache.values()][0];
    return hit?.state ? { ok: true, age_ms: Date.now() - hit.at, n: hit.state.value.size, last_ms: hit.state.ms, last_full: hit.state.full } : null;
  }
  function rosterChanged(startsAt) { const hit = rosterCache.get(startsAt); if (hit) hit.at = 0; }
  async function readRegisteredPlayers(startsAt) {
    const [prefs, events] = await Promise.all([store.standingRegistrations(startsAt - DAILY_MS), store.eventRegistrations(startsAt)]);
    return buildRoster(startsAt, prefs, events);
  }
  function buildRoster(startsAt, prefs, events) {
    const entries = new Map();
    for (const p of prefs) if (standingAt(p, startsAt)) entries.set(p._id, entryAt(p._id, p, null, startsAt));
    for (const e of events) {
      const entry = entryAt(e.userId, null, e, startsAt);
      if (entry) entries.set(e.userId, { ...entries.get(e.userId), id: entry.id,
        n: entry.n || entries.get(e.userId)?.n || '', a: entry.a || entries.get(e.userId)?.a || null });
      else entries.delete(e.userId);
    }
    return entries;
  }

  async function view(userId, startsAt, now) {
    const registrations = registeredPlayers(startsAt);
    let [bracket, entries, me, event] = await Promise.all([
      getBracket(startsAt, now), registrations, store.getPref(userId), store.getEvent(userId, startsAt),
    ]);
    entries = new Map(entries);   // the roster read is shared between requests: never change it
    // The asking player's own row, fresh: the shared roster may predate their tap.
    const own = entryAt(userId, me, event, startsAt), had = entries.get(userId);
    if (own) entries.set(userId, { ...had, id: userId, n: own.n || had?.n || '', a: own.a || had?.a || null });
    else entries.delete(userId);
    for (const p of bracket.players || []) entries.set(p.id, p);
    if (me?.daily && now - (me.dailySeen || 0) > 12 * 60 * 60 * 1000 && standingAt(me, startsAt)) {
      await store.setPref(userId, { dailySeen: now });
    }
    const reason = bracket.reason === 'absent' && entries.size < 2 ? 'few' : bracket.reason;
    return [200, { ...bracket, reason, registered: [...entries.values()], daily: !!(me?.tournamentDaily?.active ?? me?.daily),
      rolled: currentStart(now) > startsAt }];
  }

  async function request(path, method, userId, query, body, now) {
    if (path === '/api/tournament') return [426, { error: 'update_required' }];
    if (path === API + '/champions' && method === 'GET') return [200, await store.tournamentChampions()];
    const startsAt = method === 'GET' ? Number(query.get('startsAt')) : body.startsAt;
    if (!Number.isSafeInteger(startsAt) || !usesTournamentServer(startsAt) ||
        startsAt < now - 3 * DAY || startsAt > currentStart(now)) return [400, { error: 'invalid_tournament' }];
    if (path === API + '/registration' && method === 'POST') {
      if (startsAt !== currentStart(now)) return [409, { error: 'registration_closed' }];
      return serialize(userId, () => registration(userId, startsAt, body, now));
    }
    if (path === API && method === 'GET') return view(userId, startsAt, now);
    if (path === API && method === 'POST') return attend(userId, startsAt, body, now);
    if (path === API + '/table' && (method === 'GET' || method === 'POST')) {
      const stage = method === 'GET' ? Number(query.get('stage')) : body.stage;
      const number = method === 'GET' ? Number(query.get('table')) : body.table;
      if (!Number.isSafeInteger(stage) || stage < 1 || !Number.isSafeInteger(number) || number < 1) return [400, { error: 'invalid_table' }];
      const result = await tables.table(startsAt, stage, number, userId, now, method === 'POST' ? body : null, query.get('watch') === '1');
      const status = result.error === 'not_seated' ? 403 : result.error === 'no_table' ? 404 : result.error ? 409 : 200;
      return [status, result];
    }
    return [405, { error: 'method_not_allowed' }];
  }

  async function tick(now) {
    if (ticking) return;
    ticking = true;
    try {
      await tables.tick(now);
      const startsAt = tourCurrentStart(now);
      const pending = new Set(await store.unsettledTournaments());
      if (usesTournamentServer(startsAt) && now >= startsAt + DRAW_DELAY_MS && !settled.has(startsAt)) pending.add(startsAt);
      for (const start of pending) if (!settled.has(start)) await getBracket(start, now);
      for (const start of settled) if (start < now - 3 * DAY) settled.delete(start);
      for (const start of failedAt.keys()) if (start < now - 3 * DAY) failedAt.delete(start);
    } finally { ticking = false; }
  }

  return { request, tick, rosterStats };
}
