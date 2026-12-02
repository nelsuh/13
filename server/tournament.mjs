import { tourStartOn } from './schedule.mjs';

// Leave previous events on the rules and storage keys they were played with.
const DRAW_FROM = Date.UTC(2026, 11, 3);
const DAY = 24 * 60 * 60 * 1000;
const REGISTRATION_CUTOFF_MS = 10000;
const CHECK_IN_MS = 6000;

export async function tournamentRequest(store, method, userId, startsAt, body, now) {
  if (!Number.isSafeInteger(startsAt) || startsAt < DRAW_FROM || tourStartOn(startsAt) !== startsAt ||
      startsAt < now - 3 * DAY || startsAt > now + DAY) {
    return [400, { error: 'invalid_tournament' }];
  }
  const openedAt = startsAt + CHECK_IN_MS;
  if (method === 'GET') {
    const players = now < openedAt ? null : await store.finalizeTournament(startsAt);
    return [200, { startsAt, openedAt, players }];
  }
  if (method !== 'POST') return [405, { error: 'method_not_allowed' }];
  if (now < startsAt || now >= openedAt) return [409, { error: 'attendance_closed' }];

  // The existing Usion registration stays in shared storage. The signed-in
  // client syncs its own registration only, including pre-existing daily rows.
  if (!Number.isSafeInteger(body.registeredAt) || body.registeredAt < 0 ||
      body.registeredAt >= startsAt - REGISTRATION_CUTOFF_MS) {
    return [400, { error: 'registration_required' }];
  }
  const player = {
    id: userId,
    n: typeof body.n === 'string' ? body.n.slice(0, 24) : '',
    a: typeof body.a === 'string' && body.a.length <= 200 ? body.a : null,
  };
  const accepted = await store.addTournamentAttendance(startsAt, player);
  return accepted ? [200, { accepted: true }] : [409, { error: 'attendance_closed' }];
}
