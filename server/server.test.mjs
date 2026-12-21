// node --test server/
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHmac } from 'node:crypto';
import { createRequire } from 'node:module';
import { createApp } from './index.mjs';
import { memoryStore } from './store.mjs';
import { createIdentity, createNotifier } from './usion.mjs';

const MIN = 60000;
const SECRET = 'test-secret-0123456789';
const { botLead, botFollow, cardWire, classify, wireCard } = createRequire(import.meta.url)('../rules.js');

async function setup({ notify = true, failFirst = 0, store = memoryStore(), spreadMs = 0 } = {}) {
  let clock = Date.parse('2026-11-19T12:00:00Z');
  const pushes = [];
  let failures = failFirst;
  const fetcher = async (url, init) => {
    if (url.endsWith('/iframe/verify-token')) {
      const { token } = JSON.parse(init.body);
      return token.startsWith('tok-') ? { ok: true, status: 200, json: async () => ({ user_id: token.slice(4) }) }
        : { ok: false, status: 401, json: async () => ({}) };
    }
    if (url.includes('/notify')) {
      if (failures-- > 0) return { ok: false, status: 502, json: async () => ({}) };
      pushes.push({ url, body: JSON.parse(init.body), sig: init.headers['X-Usion-Signature'], raw: init.body });
      return { ok: true, status: 200, json: async () => ({ success: true }) };
    }
    throw new Error('unexpected ' + url);
  };
  const identity = createIdentity({ serviceId: 'svc13', apiUrl: 'https://api.test', fetcher });
  const notifier = createNotifier({ serviceId: 'svc13', secret: notify ? SECRET : '', apiUrl: 'https://api.test', fetcher });
  const app = createApp({ store, identity, notifier, spreadMs, now: () => clock, log: { error() {}, warn() {} } });
  const server = createServer(app.handle);
  await new Promise(r => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, user, body) => {
    const r = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json',
      ...(user ? { Authorization: 'Bearer tok-' + user } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, data: await r.json().catch(() => null), headers: r.headers };
  };
  return { app, call, pushes, base, setClock: v => { clock = v; }, get clock() { return clock; },
    close: () => new Promise(r => server.close(r)) };
}

test('serves the game, and nothing but the game', async () => {
  const s = await setup();
  try {
    const page = await fetch(s.base + '/');
    assert.equal(page.status, 200);
    assert.match(await page.text(), /usion-sdk\.js/);
    assert.equal((await fetch(s.base + '/script.js?v=85')).status, 200);
    for (const f of ['place-1', 'slide-3', 'sweep-2', 'deal']) assert.equal((await fetch(s.base + `/assets/sfx/${f}.mp3`)).status, 200, f);
    for (const p of ['/assets/skins/night-steppe/face.webp', '/assets/skins/felt-craft/back.webp', '/assets/skins/neon-city/face.webp?v=2', '/assets/table/royal.webp', '/assets/table/frost.webp']) assert.equal((await fetch(s.base + p)).status, 200, p);
    for (const p of ['/server/index.mjs', '/package.json', '/.git/config', '/test/run_all.cjs', '/../AGENTS.md', '/.env', '/assets/skins/felt-craft/face.png', '/assets/skins/PROMPTS.md', '/assets/table/royal.png', '/assets/table/PROMPTS.md'])
      assert.equal((await fetch(s.base + p)).status, 404, p);
    assert.equal((await s.call('GET', '/healthz')).data.ok, true);
    assert.equal((await s.call('GET', '/health')).data.ok, true, 'the game host checks /health');
    const db = (await s.call('GET', '/health')).data.db;
    assert.equal(db.ping.ok, true, 'health says the database answers');
  } finally { await s.close(); }
});

test('the server clock is public and uncached, for the tournament', async () => {
  const s = await setup();
  try {
    const r = await s.call('GET', '/api/time');
    assert.equal(r.status, 200, 'no token needed');
    assert.equal(r.data.now, s.clock);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    s.setClock(s.clock + 12345);
    assert.equal((await s.call('GET', '/api/time')).data.now, s.clock);
    assert.equal((await s.call('POST', '/api/time')).status, 401, 'only GET is the clock');
  } finally { await s.close(); }
});

test('the api needs a real Usion token', async () => {
  const s = await setup();
  try {
    assert.equal((await s.call('GET', '/api/reminder')).status, 401);
    const r = await s.call('GET', '/api/reminder', 'u1');
    assert.equal(r.status, 200);
    assert.deepEqual(r.data, { configured: true, decided: false, enabled: false, daily: false, events: [], lead_ms: 180000 });
  } finally { await s.close(); }
});

test('the tournament draws only registered players who checked in from 18:58 through the start', async () => {
  const s = await setup();
  const startsAt = Date.UTC(2026, 11, 3, 11);
  const url = '/api/tournament/v3';
  const drawUrl = url + '?startsAt=' + startsAt;
  const registration = { startsAt, kind: 'today', n: 'Alice' };
  try {
    s.setClock(startsAt - 3 * MIN);
    for (const player of ['alice', 'bob', 'absent', 'withdrew']) {
      assert.equal((await s.call('POST', url + '/registration', player, { ...registration, n: player })).status, 200);
    }
    s.setClock(startsAt - 2 * MIN - 1);
    assert.equal((await s.call('POST', url, 'absent', registration)).status, 409);
    assert.equal((await s.call('GET', drawUrl, 'guest')).data.players, null);

    s.setClock(startsAt - 2 * MIN);
    assert.equal((await s.call('POST', url, null, registration)).status, 401);
    assert.equal((await s.call('POST', url, 'unregistered', { startsAt, registeredAt: startsAt - MIN })).status, 403);
    assert.equal((await s.call('POST', url, 'alice', { ...registration, id: 'impersonated' })).status, 200);
    assert.equal((await s.call('POST', url, 'alice', registration)).status, 200);
    assert.equal((await s.call('POST', url, 'withdrew', registration)).status, 200);
    s.setClock(startsAt - MIN);
    assert.equal((await s.call('POST', url + '/registration', 'withdrew', { startsAt, kind: 'withdraw' })).status, 200);

    s.setClock(startsAt + 2000);
    assert.equal((await s.call('POST', url + '/registration', 'late', registration)).status, 409);
    assert.equal((await s.call('POST', url, 'bob', { ...registration, n: 'Bob' })).status, 200);
    assert.equal((await s.call('GET', drawUrl, 'guest')).data.players, null);
    s.setClock(startsAt + 2001);
    assert.equal((await s.call('POST', url, 'absent', registration)).status, 409);

    s.setClock(startsAt + 3000);
    assert.equal((await s.call('GET', '/api/tournament?startsAt=' + startsAt, 'guest')).status, 426);
    const [one, two] = await Promise.all([s.call('GET', drawUrl, 'guest'), s.call('GET', drawUrl, 'bob')]);
    assert.deepEqual(one.data, two.data);
    assert.equal(one.data.openedAt, startsAt + 3000);
    assert.deepEqual(one.data.players.map(p => p.id).sort(), ['alice', 'bob']);
    assert.equal(one.data.registered.length, 3);
    assert.equal((await s.call('POST', url, 'late', registration)).status, 409);
    assert.deepEqual((await s.call('GET', drawUrl, 'late')).data, one.data);
  } finally { await s.close(); }
});

test('tournament tables advance unattended, survive restart, and reject third-party, duplicate and forged moves', async () => {
  const store = memoryStore();
  let s = await setup({ store });
  const startsAt = Date.UTC(2026, 11, 3, 11);
  const url = '/api/tournament/v3', drawUrl = url + '?startsAt=' + startsAt;
  const entrants = ['alice', 'bob', 'carol', 'dana', 'erin'];
  const tableUrl = url + '/table';
  const command = (stage, table, kind, extra) => ({ startsAt, stage, table, kind, ...extra });
  const tableView = (stage, table, user, watch = false) =>
    s.call('GET', tableUrl + '?startsAt=' + startsAt + '&stage=' + stage + '&table=' + table + (watch ? '&watch=1' : ''), user);
  try {
    s.setClock(startsAt - MIN);
    for (const id of entrants) await s.call('POST', url + '/registration', id, { startsAt, kind: 'today', n: id });
    s.setClock(startsAt);
    for (const id of entrants) await s.call('POST', url, id, { startsAt });
    const begin = startsAt + 3000;
    s.setClock(begin);
    await s.app.runTournament();
    const bracket = (await s.call('GET', drawUrl, 'viewer')).data;
    assert.deepEqual(bracket.stages[0].matches.map(m => m.playerIds.length), [3, 2]);
    const winners = bracket.stages[0].matches.map(m => m.playerIds[0]);
    s.setClock(begin + 25000);
    for (let i = 0; i < winners.length; i++) assert.equal((await s.call('POST', tableUrl, winners[i], command(1, i + 1, 'join'))).status, 200);
    s.setClock(begin + 30000);
    await s.app.runTournament();
    const next = (await s.call('GET', drawUrl, 'viewer')).data;
    assert.deepEqual(next.stages[0].matches.map(m => m.winnerId), winners);
    assert.equal(next.nextStageAt, begin + 50000);
    assert.equal((await s.call('POST', tableUrl, entrants.find(id => !winners.includes(id)), command(2, 1, 'join'))).status, 403);

    s.setClock(next.nextStageAt);
    await Promise.all(winners.map((id, i) => s.call('POST', tableUrl, id, command(2, 1, 'join', i ? {} : { deck: 'neon' }))));
    const watched = (await tableView(2, 1, 'viewer', true)).data.state;
    assert.deepEqual(watched.room.decks, { [winners[0]]: 'neon' }, 'the card deck a player joined with is shown to the table');
    assert.equal(watched.game.phase, 'playing');
    assert.deepEqual(watched.game.players.map(p => p.name), watched.game.players.map(p => p.id), 'seats carry the names the players registered with');
    assert.equal(watched.room.deadline, 30000);
    assert.deepEqual(watched.game.myHand, []);
    assert.equal(watched.game.reveal, null);
    const id = watched.game.players[watched.game.turn].id;
    const yourGame = (await tableView(2, 1, id)).data.state.game;
    assert.equal(yourGame.myHand.length, 13);
    assert.deepEqual((await tableView(2, 1, id, true)).data.state.game.myHand, []);
    const play = command(2, 1, 'play', { handNo: yourGame.handNo, moveNo: yourGame.moveNo, cards: [yourGame.myHand[0]] });
    assert.equal((await s.call('POST', tableUrl, 'viewer', play)).status, 403);
    assert.equal((await s.call('POST', tableUrl, id, { ...play, cards: [999] })).status, 409);
    const [a, b] = await Promise.all([s.call('POST', tableUrl, id, play), s.call('POST', tableUrl, id, play)]);
    assert.deepEqual([a.status, b.status].sort(), [200, 409]);
    assert.equal((await s.call('POST', tableUrl, id, command(2, 1, 'result', { winnerId: id }))).status, 409);
    const current = (await tableView(2, 1, id)).data.state.game;
    assert.equal(current.myHand.length, 12);

    await s.close();
    s = await setup({ store });
    s.setClock(next.nextStageAt);
    assert.deepEqual((await tableView(2, 1, id)).data.state.game, current);
    for (const elapsed of [10000, 20000, 29999]) {
      s.setClock(next.nextStageAt + elapsed);
      for (const player of winners) await s.call('POST', tableUrl, player, command(2, 1, 'join'));
    }
    assert.equal((await tableView(2, 1, id)).data.state.game.moveNo, current.moveNo);
    s.setClock(next.nextStageAt + 30000);
    await s.app.runTournament();
    assert.equal((await tableView(2, 1, id)).data.state.game.moveNo, current.moveNo + 1);
    s.setClock(next.nextStageAt + 211000);
    await s.app.runTournament();
    const closed = (await s.call('GET', drawUrl, 'viewer')).data;
    assert.equal(closed.phase, 'cancelled');
    assert.equal(closed.stages[1].matches[0].winnerId, null);
    assert.equal((await tableView(2, 1, 'viewer', true)).data.state.result.reason, 'empty');
  } finally { await s.close(); }
});

test('stages before the final play 4 rounds and the fewest points go on; the final goes to 20', async () => {
  const s = await setup();
  const startsAt = Date.UTC(2026, 11, 11, 11);
  const url = '/api/tournament/v3', tableUrl = url + '/table';
  const entrants = Array.from({ length: 8 }, (_, i) => 'p' + i);
  const bracketOf = async () => (await s.call('GET', url + '?startsAt=' + startsAt, 'viewer')).data;
  try {
    s.setClock(startsAt - MIN);
    for (const id of entrants) await s.call('POST', url + '/registration', id, { startsAt, kind: 'today', n: id });
    s.setClock(startsAt);
    for (const id of entrants) await s.call('POST', url, id, { startsAt });
    s.setClock(startsAt + 3000);
    await s.app.runTournament();
    let bracket = await bracketOf();
    assert.deepEqual(bracket.stages.map(x => [x.isFinal, x.rounds]), [[false, 4]]);
    // Everyone present plays the engine's own move on their turn, to the champion.
    for (let step = 0; step < 6000 && bracket.phase !== 'complete'; step++) {
      const stage = bracket.stages.at(-1);
      for (const m of stage.matches) {
        if (m.done) continue;
        const cmd = (id, kind, extra) => s.call('POST', tableUrl, id, { startsAt, stage: stage.number, table: m.number, kind, ...extra });
        let state;
        for (const id of m.playerIds) state = (await cmd(id, 'join')).data.state || state;
        for (let moves = 0; moves < 60 && state?.game?.phase === 'playing'; moves++) {
          const id = state.game.players[state.game.turn].id;
          const g = (await s.call('GET', tableUrl + '?startsAt=' + startsAt + '&stage=' + stage.number + '&table=' + m.number, id)).data.state.game;
          assert.equal(g.rounds, stage.isFinal ? 0 : 4);
          const hand = g.myHand.map(wireCard);
          const combo = g.table ? botFollow(hand, classify(g.table.cards.map(wireCard)), {}) : botLead(hand, false, {});
          const r = await cmd(id, combo ? 'play' : 'pass', { handNo: g.handNo, moveNo: g.moveNo, ...(combo ? { cards: combo.cards.map(cardWire) } : {}) });
          assert.equal(r.status, 200, JSON.stringify(r.data.error));
          state = r.data.state;
        }
        if (state?.result) {
          const { players, handNo } = state.game, champ = players.find(p => p.id === state.result.winnerId);
          assert.ok(champ, 'a winner goes on');
          if (stage.isFinal) assert.ok(players.every(p => p === champ ? p.total < 20 : p.total >= 20), 'the final is the road to 20');
          else {
            assert.ok(handNo === 4 || handNo === 5, 'rounds played: ' + handNo);
            if (handNo === 4) assert.equal(champ.total, Math.min(...players.map(p => p.total)), 'the fewest points goes on');
          }
        }
      }
      s.setClock(s.clock + 4000);
      await s.app.runTournament();
      bracket = await bracketOf();
    }
    assert.equal(bracket.phase, 'complete');
    assert.deepEqual(bracket.stages.map(x => [x.isFinal, x.rounds, x.matches.length]), [[false, 4, 2], [true, 0, 1]]);
    assert.ok(entrants.includes(bracket.championId));
  } finally { await s.close(); }
});

test('a cancelled event hands over to tomorrow registration a minute later', async () => {
  const s = await setup();
  const startsAt = Date.UTC(2026, 11, 8, 11), tomorrow = startsAt + 24 * 60 * MIN;
  const url = '/api/tournament/v3';
  try {
    s.setClock(startsAt - 3 * MIN);
    for (const p of ['alice', 'bob']) assert.equal((await s.call('POST', url + '/registration', p, { startsAt, kind: 'today', n: p })).status, 200);
    s.setClock(startsAt - MIN);
    assert.equal((await s.call('POST', url, 'alice', { startsAt })).status, 200);   // bob never comes
    s.setClock(startsAt + 5000);
    const failed = (await s.call('GET', url + '?startsAt=' + startsAt, 'alice')).data;
    assert.equal(failed.phase, 'cancelled');
    assert.equal(failed.rolled, false);
    assert.equal((await s.call('POST', url + '/registration', 'alice', { startsAt: tomorrow, kind: 'today', n: 'alice' })).status, 400);

    s.setClock(startsAt + 5000 + MIN);
    assert.equal((await s.call('GET', url + '?startsAt=' + startsAt, 'alice')).data.rolled, true);
    assert.equal((await s.call('POST', url + '/registration', 'alice', { startsAt: tomorrow, kind: 'today', n: 'alice' })).status, 200);
    const next = (await s.call('GET', url + '?startsAt=' + tomorrow, 'alice')).data;
    assert.equal(next.players, null);   // not drawn yet: the page shows registration by the clock
    assert.equal(next.rolled, false);
    assert.deepEqual(next.registered.map(p => p.id), ['alice']);
    assert.equal((await s.call('POST', url + '/registration', 'bob', { startsAt, kind: 'today', n: 'bob' })).status, 409);
  } finally { await s.close(); }
});

test('standing registration changes after signup closes take effect next day', async () => {
  const s = await setup();
  const start = Date.UTC(2026, 11, 3, 11), url = '/api/tournament/v3';
  try {
    s.setClock(start - MIN);
    await s.call('POST', url + '/registration', 'staying', { startsAt: start, kind: 'daily', n: 'Staying' });
    s.setClock(start - 5000);
    await s.call('POST', url + '/registration', 'staying', { startsAt: start, kind: 'stop_daily' });
    await s.call('POST', url + '/registration', 'next', { startsAt: start, kind: 'daily', n: 'Next' });
    s.setClock(start);
    assert.equal((await s.call('POST', url, 'staying', { startsAt: start })).status, 200);
    assert.equal((await s.call('POST', url, 'next', { startsAt: start })).status, 403);
    const tomorrow = start + 86400000;
    s.setClock(tomorrow);
    assert.equal((await s.call('POST', url, 'staying', { startsAt: tomorrow })).status, 403);
    assert.equal((await s.call('POST', url, 'next', { startsAt: tomorrow })).status, 200);
  } finally { await s.close(); }
});

test('«every evening» is dropped after three draws in a row without checking in', async () => {
  const s = await setup();
  const first = Date.UTC(2026, 11, 7, 11), url = '/api/tournament/v3', DAY = 86400000;
  const settle = () => new Promise(r => setTimeout(r, 30));
  try {
    s.setClock(first - MIN);
    for (const id of ['comes', 'skips', 'once']) {
      assert.equal((await s.call('POST', url + '/registration', id, { startsAt: first, kind: 'daily', n: id })).status, 200);
    }
    for (let day = 0; day < 3; day++) {
      const start = first + day * DAY;
      s.setClock(start);
      assert.equal((await s.call('POST', url, 'comes', { startsAt: start })).status, 200);
      // 'once' misses the first two, comes to the third: the count starts over.
      if (day === 2) assert.equal((await s.call('POST', url, 'once', { startsAt: start })).status, 200);
      s.setClock(start + 3000);
      await s.app.runTournament();
      await settle();
      await s.app.runTournament();   // counted once per event, however often it is drawn
      await settle();
    }
    const fourth = first + 3 * DAY;
    s.setClock(fourth);
    assert.equal((await s.call('POST', url, 'comes', { startsAt: fourth })).status, 200, 'a regular stays registered');
    assert.equal((await s.call('POST', url, 'once', { startsAt: fourth })).status, 200, 'coming back resets the count');
    assert.equal((await s.call('POST', url, 'skips', { startsAt: fourth })).status, 403, 'three misses in a row sign them out');
    const view = (await s.call('GET', url + '?startsAt=' + fourth, 'skips')).data;
    assert.equal(view.daily, false, 'their screen offers «every evening» again');
  } finally { await s.close(); }
});

test('the roster is read in full once, then only the prefs that changed', async () => {
  const { memoryStore } = await import('./store.mjs');
  const { createTournament } = await import('./tournament.mjs');
  const store = memoryStore(), calls = { full: 0, changes: 0 };
  const full = store.standingRegistrations.bind(store), changes = store.standingChanges.bind(store);
  store.standingRegistrations = (...a) => { calls.full++; return full(...a); };
  store.standingChanges = (...a) => { calls.changes++; return changes(...a); };
  const t = createTournament(store, { rosterFreshMs: 0 });
  const start = Date.UTC(2026, 11, 8, 11), url = '/api/tournament/v3', now = start - 10 * MIN;
  const reg = (id, kind) => t.request(url + '/registration', 'POST', id, new URLSearchParams(), { startsAt: start, kind, n: id }, now);
  const roster = async id => (await t.request(url, 'GET', id, new URLSearchParams('startsAt=' + start), {}, now))[1].registered.map(p => p.id).sort().join();
  const settle = () => new Promise(r => setTimeout(r, 20));
  await reg('a', 'daily');
  assert.equal(await roster('viewer'), 'a');
  // Written straight to the store, as another instance would: no invalidation here.
  await store.setTournamentStanding('b', { daily: true, dailySeen: now, tournamentProfile: { n: 'b' },
    tournamentDaily: { active: true, effectiveAt: start, previous: false } }, now);
  await roster('viewer'); await settle();
  assert.equal(await roster('viewer'), 'a,b', 'a changed pref reaches the roster');
  await store.setTournamentStanding('b', { daily: false, tournamentDaily: { active: false, effectiveAt: start, previous: false } }, now + 1);
  await roster('viewer'); await settle();
  assert.equal(await roster('viewer'), 'a', 'a stopped standing row leaves it');
  assert.equal(calls.full, 1, 'one full read for the event');
  assert.ok(calls.changes >= 2, 'refreshes read only the changes');
});

test('a complete tournament records its champion on the server exactly once', async () => {
  const s = await setup();
  const start = Date.UTC(2026, 11, 3, 11), url = '/api/tournament/v3';
  const ids = ['alice', 'bob'];
  const play = (id, kind, rest) => s.call('POST', url + '/table', id, { startsAt: start, stage: 1, table: 1, kind, ...rest });
  const view = id => s.call('GET', url + '/table?startsAt=' + start + '&stage=1&table=1', id);
  try {
    s.setClock(start - MIN);
    for (const id of ids) assert.equal((await s.call('POST', url + '/registration', id, { startsAt: start, kind: 'today', n: id })).status, 200);
    s.setClock(start);
    for (const id of ids) assert.equal((await s.call('POST', url, id, { startsAt: start })).status, 200);
    s.setClock(start + 3000);
    await s.app.runTournament();
    for (const id of ids) assert.equal((await play(id, 'join')).status, 200);
    let state;
    for (let i = 0; i < 1500; i++) {
      state = (await view(ids[0])).data.state;
      if (state.result) break;
      if (state.game.phase === 'hand') {
        s.setClock(s.clock + 7500);
        await s.app.runTournament();
        for (const id of ids) await play(id, 'join');
        continue;
      }
      const actor = state.game.players[state.game.turn].id;
      const { game } = (await view(actor)).data.state;
      const hand = game.myHand.map(wireCard);
      const combo = game.table ? botFollow(hand, classify(game.table.cards.map(wireCard))) : botLead(hand, false);
      const moved = await play(actor, combo ? 'play' : 'pass',
        { handNo: game.handNo, moveNo: game.moveNo, cards: combo?.cards.map(cardWire) });
      assert.equal(moved.status, 200, JSON.stringify(moved.data?.error));
    }
    assert.equal(state.result.reason, 'played');
    assert.ok(ids.includes(state.result.winnerId));
    await s.app.runTournament();
    const history = (await s.call('GET', url + '/champions', 'viewer')).data;
    assert.equal(history.latest.id, state.result.winnerId);
    assert.equal(history.list[0].w, 1);
    await s.app.runTournament();
    assert.deepEqual((await s.call('GET', url + '/champions', 'alice')).data, history);
  } finally { await s.close(); }
});

test('registered players get one push three minutes before the start, unless they turned it off', async () => {
  const s = await setup();
  try {
    const startsAt = s.clock + 60 * MIN;
    await s.call('PUT', '/api/reminder', 'alice', { enabled: true, locale: 'mn' });
    await s.call('POST', '/api/reminder/event', 'alice', { startsAt });
    await s.call('PUT', '/api/reminder', 'bob', { enabled: true, locale: 'en' });
    await s.call('POST', '/api/reminder/event', 'bob', { startsAt });
    await s.call('POST', '/api/reminder/event', 'carol', { startsAt });                 // registered, never decided: told too
    await s.call('PUT', '/api/reminder', 'gina', { enabled: false });                    // «Дараа»: no push
    await s.call('POST', '/api/reminder/event', 'gina', { startsAt });
    await s.call('PUT', '/api/reminder', 'dave', { enabled: true });                     // allowed, not registered
    await s.call('PUT', '/api/reminder', 'erin', { enabled: true });
    await s.call('POST', '/api/reminder/event', 'erin', { startsAt });
    await s.call('PUT', '/api/reminder', 'erin', { enabled: false });                    // turned it off again
    await s.call('PUT', '/api/reminder', 'fred', { enabled: true });
    await s.call('POST', '/api/reminder/event', 'fred', { startsAt });
    await s.call('DELETE', '/api/reminder/event', 'fred', { startsAt });                 // withdrew

    assert.deepEqual((await s.call('GET', '/api/reminder', 'alice')).data.events, [startsAt]);

    s.setClock(startsAt - 3 * MIN - 1000);
    await s.app.runDue();
    assert.equal(s.pushes.length, 0, 'nothing before 18:57');

    s.setClock(startsAt - 3 * MIN + 5000);
    await s.app.runDue();
    await s.app.runDue();
    assert.deepEqual(s.pushes.map(p => p.body.user_id).sort(), ['alice', 'bob', 'carol']);
    const a = s.pushes.find(p => p.body.user_id === 'alice'), b = s.pushes.find(p => p.body.user_id === 'bob');
    assert.match(a.body.title, /3 минутын дараа/);
    assert.match(b.body.title, /starts in 3 minutes/);
    assert.equal(a.body.path, '/tournament');
    assert.equal(a.url, 'https://api.test/services/svc13/notify');
    assert.equal(a.sig, createHmac('sha256', SECRET).update(a.raw).digest('hex'), 'signed with the service secret');

    s.setClock(startsAt - MIN);
    await s.app.runDue();
    assert.equal(s.pushes.length, 3, 'never twice');
  } finally { await s.close(); }
});

test('a failed push is retried a minute later, but never after the start', async () => {
  const s = await setup({ failFirst: 1 });
  try {
    const startsAt = s.clock + 30 * MIN;
    await s.call('PUT', '/api/reminder', 'alice', { enabled: true });
    await s.call('POST', '/api/reminder/event', 'alice', { startsAt });
    s.setClock(startsAt - 2 * MIN);
    await s.app.runDue();
    assert.equal(s.pushes.length, 0);
    s.setClock(startsAt - 2 * MIN + 30000);
    await s.app.runDue();
    assert.equal(s.pushes.length, 0, 'waits out the retry minute');
    s.setClock(startsAt - MIN + 1000);
    await s.app.runDue();
    assert.equal(s.pushes.length, 1);

    const s2 = await setup({ failFirst: 99 });
    try {
      const at = s2.clock + 30 * MIN;
      await s2.call('PUT', '/api/reminder', 'bob', { enabled: true });
      await s2.call('POST', '/api/reminder/event', 'bob', { startsAt: at });
      s2.setClock(at - 2 * MIN); await s2.app.runDue();
      s2.setClock(at + 1000); await s2.app.runDue();
      assert.equal(s2.pushes.length, 0, 'too late to be useful');
    } finally { await s2.close(); }
  } finally { await s.close(); }
});

test('without the notify secret: reminders report unconfigured and refuse to turn on', async () => {
  const s = await setup({ notify: false });
  try {
    assert.equal((await s.call('GET', '/api/reminder', 'u1')).data.configured, false);
    assert.equal((await s.call('PUT', '/api/reminder', 'u1', { enabled: true })).status, 409);
    assert.equal((await s.call('PUT', '/api/reminder', 'u1', { enabled: false })).status, 200, '"Later" still saves');
  } finally { await s.close(); }
});

test('rejects nonsense event times', async () => {
  const s = await setup();
  try {
    for (const startsAt of [0, 'x', s.clock - 2 * 60 * MIN, s.clock + 3 * 24 * 60 * MIN])
      assert.equal((await s.call('POST', '/api/reminder/event', 'u1', { startsAt })).status, 400, String(startsAt));
  } finally { await s.close(); }
});

test('«every evening» registrants are reminded for every event, while they keep opening the game', async () => {
  const s = await setup();
  try {
    // 19:00 Ulaanbaatar = 11:00 UTC from 2026-11-24 (server/schedule.mjs).
    s.setClock(Date.parse('2026-12-01T09:00:00Z'));
    const tonight = Date.parse('2026-12-01T11:00:00Z');
    await s.call('PUT', '/api/reminder', 'dora', { enabled: true });
    await s.call('POST', '/api/reminder/event', 'dora', { startsAt: tonight, daily: true });
    await s.call('PUT', '/api/reminder', 'otto', { enabled: true });
    await s.call('POST', '/api/reminder/event', 'otto', { startsAt: tonight });          // tonight only
    assert.equal((await s.call('GET', '/api/reminder', 'dora')).data.daily, true);
    s.setClock(tonight - 2 * MIN + 1000);
    await s.app.runDue();
    assert.deepEqual(s.pushes.map(p => p.body.user_id).sort(), ['dora', 'otto']);
    // Tomorrow: nobody opened the game, dora is still reminded.
    const tomorrow = tonight + 24 * 60 * MIN;
    s.setClock(tomorrow - 2 * MIN + 1000);
    await s.app.runDue();
    assert.deepEqual(s.pushes.slice(2).map(p => p.body.user_id), ['dora']);
    // A week without opening it: no more reminders.
    const later = tonight + 9 * 24 * 60 * MIN;
    s.setClock(later - 2 * MIN + 1000);
    await s.app.runDue();
    assert.equal(s.pushes.length, 3);
    // Stopping «every evening» stops them.
    s.setClock(later + 60 * MIN);
    await s.call('GET', '/api/reminder', 'dora');
    await s.call('DELETE', '/api/reminder/event', 'dora', { startsAt: later + 24 * 60 * MIN, daily: false });
    assert.equal((await s.call('GET', '/api/reminder', 'dora')).data.daily, false);
    s.setClock(later + 24 * 60 * MIN - 2 * MIN + 1000);
    await s.app.runDue();
    assert.equal(s.pushes.length, 3);
  } finally { await s.close(); }
});

test('reminders go out in batches from 18:51 to 18:57, not all at once', async () => {
  const s = await setup({ spreadMs: 6 * MIN });
  try {
    const start = Date.parse('2026-12-08T11:00:00Z');                                   // 19:00 Ulaanbaatar
    s.setClock(start - 60 * MIN);
    const N = 120;
    for (let i = 0; i < N; i++) {
      await s.call('PUT', '/api/reminder', 'p' + i, { enabled: true });
      await s.call('POST', '/api/reminder/event', 'p' + i, { startsAt: start });
    }
    s.setClock(start - 9 * MIN - 1000);
    await s.app.runDue();
    assert.equal(s.pushes.length, 0, 'nothing before 18:51');
    const perTick = [];
    for (let t = start - 9 * MIN; t <= start - 3 * MIN; t += 15000) {
      s.setClock(t);
      const before = s.pushes.length;
      await s.app.runDue();
      perTick.push(s.pushes.length - before);
    }
    assert.equal(s.pushes.length, N, 'everyone by 18:57');
    assert.equal(new Set(s.pushes.map(p => p.body.user_id)).size, N, 'never twice');
    assert.ok(Math.max(...perTick) <= 8, 'a few per tick: ' + perTick.join(','));
    assert.ok(perTick.filter(n => n > 0).length >= 20, 'spread over the window: ' + perTick.join(','));
    assert.match(s.pushes[0].body.title, /9 минутын дараа/, 'the text says the real time left');
    assert.match(s.pushes.at(-1).body.title, /3 минутын дараа/);
  } finally { await s.close(); }
});

test('supporters: totals per player, once per transaction, hidden players off the board', async () => {
  const s = await setup();
  try {
    assert.equal((await s.call('GET', '/api/supporters')).status, 401);
    let r = await s.call('GET', '/api/supporters', 'alice');
    assert.deepEqual(r.data, { top: [], me: { total: 0, show: true } });
    assert.equal((await s.call('POST', '/api/supporters/donation', 'alice', { amount: 0, transactionId: 'tx-1' })).status, 400);
    assert.equal((await s.call('POST', '/api/supporters/donation', 'alice', { amount: 5000 })).status, 400);
    await s.call('POST', '/api/supporters/donation', 'alice', { amount: 5000, transactionId: 'tx-1', n: 'Alice' });
    r = await s.call('POST', '/api/supporters/donation', 'alice', { amount: 5000, transactionId: 'tx-1', n: 'Alice' });
    assert.equal(r.data.me.total, 5000, 'a retried report counts once');
    await s.call('POST', '/api/supporters/donation', 'bob', { amount: 20000, transactionId: 'tx-2', n: 'Bob', a: 'javascript:x' });
    r = await s.call('GET', '/api/supporters', 'alice');
    assert.deepEqual(r.data.top.map(p => [p.id, p.n, p.total, p.a]), [['bob', 'Bob', 20000, null], ['alice', 'Alice', 5000, null]]);
    r = await s.call('PUT', '/api/supporters/me', 'bob', { show: false });
    assert.deepEqual(r.data.top.map(p => p.id), ['alice']);
    assert.deepEqual(r.data.me, { total: 20000, show: false });
    r = await s.call('GET', '/api/supporters/ranks?ids=alice,bob,carol', 'carol');
    assert.deepEqual(r.data, { totals: { alice: 5000 } }, 'a hidden supporter gets no badge at the table');
  } finally { await s.close(); }
});
