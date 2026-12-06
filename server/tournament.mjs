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

export function createTournament(store) {
  const tables = createTournamentTables(store.tables);
  const lock = new Map();
  let ticking = false;
  const settled = new Set();

  function serialize(userId, run) {
    const previous = lock.get(userId) || Promise.resolve();
    const next = previous.catch(() => {}).then(run);
    lock.set(userId, next);
    return next.finally(() => { if (lock.get(userId) === next) lock.delete(userId); });
  }

  async function getBracket(startsAt, now, registrations) {
    const opensAt = startsAt + DRAW_DELAY_MS;
    let frozen = null;
    if (now >= opensAt) {
      frozen = await store.getTournamentDraw(startsAt);
      if (!frozen) {
        // Players can withdraw after checking in, until registration closes.
        const entries = await (registrations ?? registeredPlayers(startsAt));
        frozen = await store.finalizeTournament(startsAt, opensAt, [...entries.keys()]);
      }
    }
    const openedAt = frozen ? (frozen.openedAt ?? startsAt + PREVIOUS_DRAW_DELAY_MS) : opensAt;
    const bracket = await tables.bracket(startsAt, openedAt, frozen, now);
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
        daily, dailySeen: now, tournamentProfile: profile,
        tournamentDaily: { active: daily, effectiveAt: closed ? tourStartOn(startsAt + DAY) : startsAt,
          previous: closed && standingAt(pref, startsAt) },
      }, now);
      if (!saved) return [409, { error: 'registration_changed' }];
    }
    if (!closed) await store.setTournamentEnrollment(userId, startsAt, today || daily, profile, now);
    rosterCache.clear();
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
  // hundreds a minute. One roster read serves all of them for ROSTER_TTL_MS, and
  // a registration change drops it so the player sees their own change at once.
  const rosterCache = new Map();   // startsAt → { at, promise }
  const ROSTER_TTL_MS = 2000;
  function registeredPlayers(startsAt) {
    const hit = rosterCache.get(startsAt), t = Date.now();
    if (hit && t - hit.at < ROSTER_TTL_MS) return hit.promise;
    const promise = readRegisteredPlayers(startsAt);
    rosterCache.clear();
    rosterCache.set(startsAt, { at: t, promise });
    promise.catch(() => { if (rosterCache.get(startsAt)?.promise === promise) rosterCache.delete(startsAt); });
    return promise;
  }
  async function readRegisteredPlayers(startsAt) {
    const [prefs, events] = await Promise.all([store.standingRegistrations(startsAt - DAILY_MS), store.eventRegistrations(startsAt)]);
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
    let [bracket, entries, me] = await Promise.all([
      getBracket(startsAt, now, registrations), registrations, store.getPref(userId),
    ]);
    entries = new Map(entries);   // the roster read is shared between requests: never change it
    for (const p of bracket.players || []) entries.set(p.id, p);
    if (me?.daily && now - (me.dailySeen || 0) > 12 * 60 * 60 * 1000 && standingAt(me, startsAt)) {
      await store.setPref(userId, { dailySeen: now });
    }
    const reason = bracket.reason === 'absent' && entries.size < 2 ? 'few' : bracket.reason;
    return [200, { ...bracket, reason, registered: [...entries.values()], daily: !!(me?.tournamentDaily?.active ?? me?.daily) }];
  }

  async function request(path, method, userId, query, body, now) {
    if (path === '/api/tournament') return [426, { error: 'update_required' }];
    if (path === API + '/champions' && method === 'GET') return [200, await store.tournamentChampions()];
    const startsAt = method === 'GET' ? Number(query.get('startsAt')) : body.startsAt;
    if (!Number.isSafeInteger(startsAt) || !usesTournamentServer(startsAt) ||
        startsAt < now - 3 * DAY || startsAt > tourCurrentStart(now)) return [400, { error: 'invalid_tournament' }];
    if (path === API + '/registration' && method === 'POST') {
      if (startsAt !== tourCurrentStart(now)) return [409, { error: 'registration_closed' }];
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
    } finally { ticking = false; }
  }

  return { request, tick };
}
