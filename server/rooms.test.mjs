import test from 'node:test';
import assert from 'node:assert/strict';
import { createRooms, TURN_MS, OPEN_TURN_MS, AFK_TURN_MS, GONE_MS, DROP_MOVE_MS, HAND_PAUSE_MS, OPEN_RESTART_MS } from './rooms.mjs';

function fakeClock() {
  let now = 0, seq = 0;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout: (fn, ms) => { const id = ++seq; timers.set(id, { at: now + ms, fn }); return id; },
    clearTimeout: (id) => { timers.delete(id); },
    advance(ms) {
      const end = now + ms;
      for (;;) {
        let next = null;
        for (const [id, t] of timers) if (t.at <= end && (!next || t.at < next[1].at)) next = [id, t];
        if (!next) break;
        timers.delete(next[0]); now = next[1].at; next[1].fn();
      }
      now = end;
    },
  };
}

// Slow players stay seated unless a test is about them.
function world(timing) {
  const clock = fakeClock();
  const inbox = new Map();
  const over = [];
  const send = (id, ev, data) => { if (!inbox.has(id)) inbox.set(id, []); inbox.get(id).push({ ev, data }); };
  const rooms = createRooms({ send, clock, log: { error() {} }, timing: Object.assign({ SLOW_MAX: Infinity }, timing), onMatchOver: (room, g) => over.push({ key: room.key, winner: g.m.winner }) });
  const last = (id) => { const l = (inbox.get(id) || []).filter(x => x.ev === 'state'); return l.length ? l[l.length - 1].data : null; };
  const join = (id, name) => rooms.connect(id, { name: name || id });
  return { clock, rooms, inbox, last, join, over };
}

// Play `id`'s turn with the engine's own choice, through the public move API.
function playFor(w, id) {
  const room = w.rooms.roomOf(id);
  const g = room.match;
  const seat = g.m.players.findIndex(p => p.id === id);
  if (g.m.phase !== 'playing' || g.m.turn !== seat) return false;
  const d = g.botDecision(seat);
  const r = w.rooms.move(id, Object.assign({ moveNo: g.m.moveNo }, d));
  assert.ok(r.ok, JSON.stringify(r));
  return true;
}

test('open: the first player gets a table of bots and a dealt hand at once', () => {
  const w = world();
  w.join('u1');
  w.rooms.joinOpen('u1');
  const s = w.last('u1');
  assert.equal(s.room.mode, 'open');
  assert.equal(s.game.phase, 'playing');
  assert.equal(s.game.myHand.length, 13);
  assert.equal(s.game.players.filter(p => p.isBot).length, 3);
});

test("open: each player's card deck reaches everyone at the table, and a change is broadcast", () => {
  const w = world();
  w.rooms.connect('u1', { name: 'Ann', deck: 'neon' }); w.rooms.joinOpen('u1');
  w.join('u2'); w.rooms.joinOpen('u2');
  assert.deepEqual(w.last('u2').room.decks, { u1: 'neon' }, "Bob sees Ann's neon deck; classic players are left out");
  w.rooms.setDeck('u2', 'felt');
  assert.deepEqual(w.last('u1').room.decks, { u1: 'neon', u2: 'felt' }, "Ann hears Bob's new deck at once");
  w.rooms.setDeck('u1', '');
  assert.deepEqual(w.last('u2').room.decks, { u2: 'felt' }, 'back to classic');
});

test('open: a second player takes over the lowest-scoring bot seat at the same table', () => {
  const w = world();
  w.join('u1'); w.rooms.joinOpen('u1');
  const g = w.rooms.roomOf('u1').match;
  g.m.players.forEach((p, s) => { if (p.isBot) p.total = 10 + s; });
  const cheapest = g.m.players.findIndex(p => p.isBot && p.total === Math.min(...g.m.players.filter(q => q.isBot).map(q => q.total)));
  w.join('u2'); w.rooms.joinOpen('u2');
  assert.equal(w.rooms.roomOf('u2'), w.rooms.roomOf('u1'));
  assert.equal(w.last('u2').game.mySeat, cheapest);
  assert.equal(w.last('u2').game.myHand.length, g.m.hands[cheapest].length);
});

test('open: a newcomer never takes an eliminated bot seat', () => {
  const w = world();
  w.join('u1'); w.rooms.joinOpen('u1');
  w.join('u2'); w.rooms.joinOpen('u2');
  const g = w.rooms.roomOf('u1').match;
  const bots = g.m.players.map((p, s) => s).filter(s => g.m.players[s].isBot);
  // One bot is out with a low total, the other is still playing with more points.
  g.m.players[bots[0]].out = true; g.m.players[bots[0]].total = 5; g.m.hands[bots[0]] = [];
  g.m.players[bots[1]].total = 15;
  w.join('u3'); w.rooms.joinOpen('u3');
  assert.equal(w.rooms.roomOf('u3'), w.rooms.roomOf('u1'));
  assert.equal(w.last('u3').game.mySeat, bots[1]);
  assert.ok(w.last('u3').game.myHand.length > 0);
});

test('open: when every bot is out, a newcomer gets a fresh table instead of waiting', () => {
  const w = world();
  w.join('u1'); w.rooms.joinOpen('u1');
  w.join('u2'); w.rooms.joinOpen('u2');
  const g = w.rooms.roomOf('u1').match;
  g.m.players.forEach((p, s) => { if (p.isBot) { p.out = true; p.total = 20; g.m.hands[s] = []; } });
  w.join('u3'); w.rooms.joinOpen('u3');
  assert.notEqual(w.rooms.roomOf('u3'), w.rooms.roomOf('u1'));
  const s = w.last('u3');
  assert.equal(s.game.phase, 'playing');
  assert.equal(s.game.myHand.length, 13);
  assert.equal(s.game.players[s.game.mySeat].out, false);
});

test('open: a fifth player opens a second table', () => {
  const w = world();
  for (const id of ['u1', 'u2', 'u3', 'u4', 'u5']) { w.join(id); w.rooms.joinOpen(id); }
  assert.equal(w.rooms.roomOf('u4'), w.rooms.roomOf('u1'));
  assert.notEqual(w.rooms.roomOf('u5'), w.rooms.roomOf('u1'));
});

test('open: bots move by themselves and a match runs to the champion, then restarts', () => {
  const w = world();
  w.join('u1'); w.rooms.joinOpen('u1');
  const room = w.rooms.roomOf('u1');
  for (let i = 0; i < 4000 && room.match.m.phase !== 'over'; i++) { playFor(w, 'u1'); w.clock.advance(1000); }
  assert.equal(room.match.m.phase, 'over');
  assert.equal(w.over.length, 1);
  w.clock.advance(OPEN_RESTART_MS + 10);
  assert.equal(w.rooms.roomOf('u1').match.m.phase, 'playing', 'a new match on the same table');
  assert.equal(w.rooms.roomOf('u1').match.m.handNo, 1);
});

test('open: the turn clock expires at 30 seconds and gets shorter after two misses', () => {
  const w = world();
  w.join('u1'); w.rooms.joinOpen('u1');
  const room = w.rooms.roomOf('u1');
  const g = room.match;
  const seat = g.m.players.findIndex(p => p.id === 'u1');
  // run bots until it's u1's turn
  for (let i = 0; i < 50 && !(g.m.phase === 'playing' && g.m.turn === seat); i++) w.clock.advance(1000);
  assert.equal(g.m.turn, seat);
  const remaining = room.deadline - w.clock.now();
  assert.equal(w.last('u1').room.deadline, 30000);
  const mv = g.m.moveNo;
  w.clock.advance(remaining - 1);
  assert.equal(g.m.moveNo, mv, 'the player still has the turn just before the deadline');
  w.clock.advance(1);
  assert.ok(g.m.moveNo > mv || g.m.handNo > 1, 'the clock moved for them');
  w.clock.advance(1);
  for (let i = 0; i < 50 && !(g.m.phase === 'playing' && g.m.turn === seat); i++) w.clock.advance(1000);
  w.clock.advance(OPEN_TURN_MS + 10);
  for (let i = 0; i < 50 && !(g.m.phase === 'playing' && g.m.turn === seat); i++) w.clock.advance(1000);
  if (g.m.phase === 'playing' && g.m.turn === seat) assert.ok(room.deadline - w.clock.now() <= AFK_TURN_MS, 'two misses → the short clock');
});

test('open: a player who disconnects is replaced by a bot after 15 s, not before', () => {
  const w = world();
  w.join('u1'); w.rooms.joinOpen('u1');
  w.join('u2'); w.rooms.joinOpen('u2');
  const g = w.rooms.roomOf('u1').match;
  const seat = g.m.players.findIndex(p => p.id === 'u2');
  w.rooms.disconnect('u2');
  w.clock.advance(GONE_MS - 1000);
  assert.equal(g.m.players[seat].id, 'u2', 'still seated inside the grace');
  assert.equal(w.last('u1').room.connected[seat], false, 'shown as disconnected');
  w.clock.advance(2000);
  assert.equal(g.m.players[seat].isBot, true, 'a bot has the seat');
  assert.equal(w.last('u1').game.players[seat].isBot, true, 'and u1 sees it');
});

test('a reconnect inside 15 s keeps the seat', () => {
  const w = world();
  w.join('u1'); w.rooms.joinOpen('u1');
  w.join('u2'); w.rooms.joinOpen('u2');
  const g = w.rooms.roomOf('u1').match;
  const seat = g.m.players.findIndex(p => p.id === 'u2');
  w.rooms.disconnect('u2');
  w.clock.advance(10000);
  w.join('u2');
  w.clock.advance(30000);
  assert.equal(g.m.players[seat].id, 'u2');
});

test('invite: waiting room, READY, only the host deals, and seats are the ready players', () => {
  const w = world();
  for (const id of ['a', 'b', 'c']) { w.join(id); w.rooms.joinInvite(id, 'room_1'); }
  assert.equal(w.last('a').room.lobby.hostId, 'a');
  assert.equal(w.rooms.startInvite('a').error, 'need_two');
  w.rooms.setReady('a', true); w.rooms.setReady('b', true);
  assert.equal(w.rooms.startInvite('b').error, 'not_host');
  assert.ok(w.rooms.startInvite('a', { loseAt: 20 }).ok);
  const s = w.last('a');
  assert.equal(s.room.deadline, 90000);
  assert.equal(s.game.players.length, 2);
  assert.equal(s.game.loseAt, 20);
  assert.equal(w.last('c').game.mySeat, -1, 'c was not ready: watches');
  assert.equal(w.last('c').game.myHand.length, 0);
});

test('invite: a player who disconnects for good is folded after 15 s and the match goes on', () => {
  const w = world();
  for (const id of ['a', 'b', 'c']) { w.join(id); w.rooms.joinInvite(id, 'room_2'); w.rooms.setReady(id, true); }
  w.rooms.startInvite('a');
  const g = w.rooms.roomOf('a').match;
  w.rooms.disconnect('c');
  w.clock.advance(GONE_MS + 100);
  assert.equal(g.m.players[2].out, true);
  assert.equal(g.m.phase, 'playing');
  assert.notEqual(g.m.turn, 2);
});

// Drive an invite match until it is `id`'s turn (everybody else plays the engine's move).
function untilTurnOf(w, id) {
  const g = w.rooms.roomOf(id).match;
  for (let i = 0; i < 200 && g.m.phase === 'playing'; i++) {
    const p = g.m.players[g.m.turn];
    if (p.id === id) return true;
    playFor(w, p.id);
  }
  return false;
}

test("invite: a disconnected player's turn is played within seconds, not after the 90 s clock", () => {
  const w = world();
  for (const id of ['a', 'b', 'c']) { w.join(id); w.rooms.joinInvite(id, 'room_d1'); w.rooms.setReady(id, true); }
  w.rooms.startInvite('a');
  const g = w.rooms.roomOf('a').match;
  assert.ok(untilTurnOf(w, 'c'));
  const moveNo = g.m.moveNo;
  w.rooms.disconnect('c');
  assert.ok(w.last('a').room.deadline <= DROP_MOVE_MS, 'the clock on screen drops to the short one');
  w.clock.advance(DROP_MOVE_MS + 10);
  assert.ok(g.m.moveNo > moveNo, 'the engine played their turn');
  assert.equal(g.m.players[2].out, false, 'still seated: the grace is not over');
  assert.equal(w.rooms.rooms.get(w.rooms.roomOf('a').key).missed.get('c') || 0, 0, 'not counted as a missed turn');
});

test('a player who comes back on their own turn gets the full clock again', () => {
  const w = world();
  for (const id of ['a', 'b']) { w.join(id); w.rooms.joinInvite(id, 'room_d2'); w.rooms.setReady(id, true); }
  w.rooms.startInvite('a');
  assert.ok(untilTurnOf(w, 'b'));
  w.rooms.disconnect('b');
  w.clock.advance(1000);
  w.join('b');
  assert.equal(w.last('a').room.deadline, TURN_MS, 'a fresh 90 s turn');
  const g = w.rooms.roomOf('a').match, moveNo = g.m.moveNo;
  w.clock.advance(DROP_MOVE_MS * 3);
  assert.equal(g.m.moveNo, moveNo, 'nobody played for them');
});

test("open: a dropped player's turn does not hold the table for 30 s", () => {
  const w = world();
  w.join('u1'); w.rooms.joinOpen('u1');
  w.join('u2'); w.rooms.joinOpen('u2');
  const g = w.rooms.roomOf('u1').match;
  const seat = g.m.players.findIndex(p => p.id === 'u2');
  w.rooms.disconnect('u2');
  // Everybody else (u1 and bots) moves; every time it reaches u2 it must be quick.
  let reached = 0;
  for (let i = 0; i < 60 && g.m.phase === 'playing' && w.clock.now() < GONE_MS - DROP_MOVE_MS; i++) {
    if (g.m.turn === seat) {
      reached++;
      const moveNo = g.m.moveNo;
      w.clock.advance(DROP_MOVE_MS + 10);
      assert.ok(g.m.moveNo > moveNo || g.m.phase !== 'playing');
    } else if (g.m.players[g.m.turn].id === 'u1') playFor(w, 'u1');
    else w.clock.advance(1000);
  }
  assert.ok(reached >= 1, 'the turn came round to the dropped seat');
});

test('moves: out of turn and stale taps are refused', () => {
  const w = world();
  for (const id of ['a', 'b']) { w.join(id); w.rooms.joinInvite(id, 'room_3'); w.rooms.setReady(id, true); }
  w.rooms.startInvite('a');
  const g = w.rooms.roomOf('a').match;
  const onTurn = g.m.players[g.m.turn].id, off = onTurn === 'a' ? 'b' : 'a';
  assert.equal(w.rooms.move(off, { kind: 'pass', moveNo: 0 }).error, 'not_your_turn');
  assert.equal(w.rooms.move(onTurn, { kind: 'pass', moveNo: 5 }).error, 'stale');
  assert.equal(w.rooms.move('zz', { kind: 'pass' }).error, 'no_match');
});

test('the last player leaving tears the table down', () => {
  const w = world();
  w.join('u1'); w.rooms.joinOpen('u1');
  assert.equal(w.rooms.rooms.size, 1);
  w.rooms.leave('u1');
  assert.equal(w.rooms.rooms.size, 0);
  w.clock.advance(HAND_PAUSE_MS * 10);
});

test('a release: an open table goes on with the same cards, points and turn once everyone is back', () => {
  const a = world();
  a.join('u1'); a.rooms.joinOpen('u1'); a.join('u2'); a.rooms.joinOpen('u2');
  a.clock.advance(8000);
  const g1 = structuredClone(a.last('u1').game), key = a.last('u1').room.key;
  const rows = JSON.parse(JSON.stringify(a.rooms.dump()));
  a.clock.advance(120000);
  assert.deepEqual(a.last('u1').game, g1, 'the old process no longer plays');

  const b = world();
  assert.equal(b.rooms.restore(rows), 1);
  b.join('u1'); b.rooms.joinOpen('u1');
  b.clock.advance(5000);
  assert.deepEqual(b.last('u1').game, g1, 'same cards, waits for u2');
  b.join('u2'); b.rooms.joinOpen('u2');
  assert.equal(b.last('u2').room.key, key);
  assert.ok(b.last('u2').game.mySeat >= 0);
  b.clock.advance(120000);
  assert.notDeepEqual(b.last('u1').game, g1, 'and plays on');
  // A new table never takes the restored one's key.
  ['u3', 'u4', 'u5'].forEach(id => { b.join(id); b.rooms.joinOpen(id); });
  assert.equal(new Set([...b.rooms.rooms.values()]).size, b.rooms.rooms.size);
  assert.notEqual(b.rooms.roomOf('u5').key, key);
});

test('a release: an invite room keeps its waiting room, and a match in play', () => {
  const a = world();
  ['h', 'g'].forEach(id => { a.join(id); a.rooms.joinInvite(id, 'r1'); });
  ['p', 'q'].forEach(id => { a.join(id); a.rooms.joinInvite(id, 'r2'); a.rooms.setReady(id, true); });
  a.rooms.setReady('g', true);
  a.rooms.startInvite('p', { loseAt: 50 });
  const cards = a.last('q').game.myHand;
  const b = world();
  assert.equal(b.rooms.restore(a.rooms.dump()), 2);
  ['h', 'g', 'p', 'q'].forEach(id => b.join(id));
  assert.deepEqual(b.last('h').room.lobby.players.map(p => p.id), ['h', 'g']);
  assert.equal(b.last('h').room.lobby.ready.g, true);
  assert.deepEqual(b.last('q').game.myHand, cards);
  assert.equal(b.last('q').game.loseAt, 50);
  assert.ok(playFor(b, 'p') || playFor(b, 'q'), 'the player on turn can move');
});

test('a release on the champion screen: the open table still starts again', () => {
  const a = world();
  a.join('u1'); a.rooms.joinOpen('u1');
  for (let i = 0; i < 4000 && a.last('u1').game.phase !== 'over'; i++) a.clock.advance(1000);
  assert.equal(a.last('u1').game.phase, 'over');
  const b = world();
  b.rooms.restore(a.rooms.dump());
  b.join('u1');
  b.clock.advance(OPEN_RESTART_MS + 100);
  assert.equal(b.last('u1').game.phase, 'playing');
  assert.equal(b.last('u1').game.handNo, 1);
});

test('a release: nobody comes back, the table goes', () => {
  const a = world();
  a.join('u1'); a.rooms.joinOpen('u1');
  const b = world();
  b.rooms.restore(a.rooms.dump());
  b.clock.advance(120000);
  assert.equal(b.rooms.rooms.size, 0);
});

// Advance until it is `id`'s turn; u-players named in `fast` answer at once.
function untilTurn(w, id, fast = []) {
  for (let i = 0; i < 20000; i++) {
    const m = w.rooms.roomOf(id).match.m, on = m.phase === 'playing' && m.players[m.turn].id;
    if (on === id) return true;
    if (!fast.includes(on) || !playFor(w, on)) w.clock.advance(100);
  }
  return false;
}
const kicked = (w, id) => (w.inbox.get(id) || []).some(x => x.ev === 'kicked');

test('open: two moves over 20 s — told after the first, off the table at 20 s of the second', () => {
  const w = world({ SLOW_MAX: 2 });
  w.join('a'); w.rooms.joinOpen('a'); w.join('b'); w.rooms.joinOpen('b');
  const key = w.rooms.roomOf('b').key;
  assert.ok(untilTurn(w, 'b', ['a'])); w.clock.advance(10000); playFor(w, 'b');
  assert.deepEqual(w.last('b').room.slow, []);
  assert.ok(untilTurn(w, 'b', ['a'])); w.clock.advance(20500); playFor(w, 'b');
  assert.deepEqual(w.last('b').room.slow, ['b']);
  assert.equal(kicked(w, 'b'), false);
  assert.ok(untilTurn(w, 'b', ['a']));
  assert.ok(w.rooms.roomOf('b').deadline - w.clock.now() <= 20000, 'their clock shows 20 s');
  w.clock.advance(19000); assert.equal(kicked(w, 'b'), false);
  w.clock.advance(1100); assert.equal(kicked(w, 'b'), true);
  assert.equal(w.last('a').game.players.some(p => p.id === 'b'), false, 'a bot has the seat');
  const moveNo = w.last('a').game.moveNo;
  w.clock.advance(1500);
  assert.notEqual(w.last('a').game.moveNo, moveNo, 'and plays on');
  assert.notEqual(w.rooms.joinOpen('b').key, key, 'not back to that table this match');
});

test('open: a clock run out is slow; an invite room never puts anybody off', () => {
  const w = world({ SLOW_MAX: 2 });
  w.join('a'); w.rooms.joinOpen('a');
  untilTurn(w, 'a'); w.clock.advance(OPEN_TURN_MS + 10);
  assert.deepEqual(w.last('a').room.slow, ['a']);
  ['p', 'q'].forEach(id => { w.join(id); w.rooms.joinInvite(id, 'r'); w.rooms.setReady(id, true); });
  w.rooms.startInvite('p', { loseAt: 50 });
  w.clock.advance(6 * TURN_MS);
  assert.ok(!kicked(w, 'p') && !kicked(w, 'q'));
  assert.equal(w.rooms.roomOf('p').key, 'invite:r');
});

test('open: time spent disconnected is not slow, and a release keeps the count', () => {
  const w = world({ SLOW_MAX: 2, GONE_MS: 1e6 });
  w.join('a'); w.rooms.joinOpen('a'); w.join('b'); w.rooms.joinOpen('b');
  w.rooms.disconnect('b');
  for (let i = 0; i < 1200; i++) if (!playFor(w, 'a')) w.clock.advance(100);
  assert.deepEqual(w.last('a').room.slow, []);
  untilTurn(w, 'a'); w.clock.advance(OPEN_TURN_MS + 10);
  const v = world({ SLOW_MAX: 2 });
  v.rooms.restore(w.rooms.dump());
  v.join('a');
  assert.deepEqual(v.last('a').room.slow, ['a']);
});
