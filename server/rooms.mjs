// Tables and who sits at them. Drives match.mjs with the clock: bot moves, the
// turn timer, the pause between hands, and what happens when somebody goes.
//
//   open table  — anyone, 4 seats, bots fill the gaps; a newcomer takes over the
//                 lowest-scoring bot seat (and its points) mid-hand; somebody who
//                 goes is replaced by a bot; restarts by itself after a match.
//                 A move over SLOW_MS is a slow one: the SLOW_MAX-th in a match
//                 puts the player off the table, closed to them until its next match.
//   invite room — the Usion chat room's people: waiting room, READY, the host
//                 deals; a player who goes is folded out of the match.
//
// A release: dump() on shutdown, restore() on the next start. Every table goes on
// with the same cards, points and turn; it waits (paused) until its people have
// reconnected, RESUME_MS at most.
//
// Nothing here touches a socket: `send(userId, event, data)` is injected, and so
// is the clock, so the whole thing runs under a fake clock in tests.
import { createMatch } from './match.mjs';

export const TURN_MS = 90000;          // a connected player's turn in an invite room
export const OPEN_TURN_MS = 30000;     // a connected player's turn at an open table
export const SLOW_MS = 20000;          // open table: a move slower than this is a slow one
export const SLOW_MAX = 2;             // …this many in a match = off the table (as in daaluu)
export const AFK_TURN_MS = 20000;      // …after missing two turns in a row
export const GONE_MS = 15000;          // disconnected this long = gone (seat settled)
export const DROP_MOVE_MS = 3000;      // a disconnected player's turn: the engine plays it this soon
export const BOT_MS = 900;             // a bot "thinks"
export const HAND_PAUSE_MS = 7500;     // last trick on the table + the results screen
export const OPEN_RESTART_MS = 8000;   // champion screen, then the open table goes again
export const RESUME_MS = 12000;        // after a release a table waits this long for its people
export const BACK_GONE_MS = 45000;     // …and keeps the seat of someone still missing this long
const LIVE_V = 1;                      // bump when a saved table can no longer be read by the new code
export const OPEN_LOSE_AT = 20;
export const OPEN_SEATS = 4;
const LOSE_AT_CHOICES = [20, 30, 50];

export function createRooms({ send, clock = { now: () => Date.now(), setTimeout, clearTimeout }, log = console, onMatchOver = () => {}, timing = {} } = {}) {
  // Tests shorten these; production uses the exported values.
  const T = Object.assign({ TURN_MS, OPEN_TURN_MS, AFK_TURN_MS, GONE_MS, DROP_MOVE_MS, BOT_MS, HAND_PAUSE_MS, OPEN_RESTART_MS, RESUME_MS, BACK_GONE_MS, SLOW_MS, SLOW_MAX }, timing);
  const rooms = new Map();             // key → room
  const users = new Map();             // userId → { profile, connected, roomKey, goneTimer }
  let openSeq = 0;

  const user = (id) => {
    if (!users.has(id)) users.set(id, { id, profile: { id, name: '', avatar: '', deck: '' }, connected: false, roomKey: null, goneTimer: null });
    return users.get(id);
  };

  // ── views ─────────────────────────────────────────────────────────────
  function meta(room, forId) {
    const out = { key: room.key, mode: room.mode, deadline: room.deadline ? Math.max(0, room.deadline - clock.now()) : 0 };
    if (room.mode === 'invite') {
      out.lobby = { hostId: room.lobby[0] || null, loseAt: room.loseAt, ready: Object.assign({}, room.ready),
        players: room.lobby.map(id => Object.assign({}, user(id).profile, { connected: user(id).connected })) };
    }
    if (room.match) out.connected = room.match.m.players.map(p => p.isBot || (p.id != null && user(p.id).connected));
    if (room.slow) out.slow = [...room.slow.keys()];      // one more and they are out
    if (room.restartAt) out.restartIn = Math.max(0, room.restartAt - clock.now());
    // Each player's card deck (a cosmetic): everyone draws your cards in yours.
    const decks = {};
    for (const m of members(room)) { const d = user(m).profile.deck; if (d) decks[m] = d; }
    out.decks = decks;
    return out;
  }
  function stateFor(room, id) {
    return Object.assign({ room: meta(room, id) }, room.match ? { game: room.match.view(id) } : { game: null });
  }
  function broadcast(room) {
    for (const id of members(room)) if (user(id).connected) send(id, 'state', stateFor(room, id));
  }
  function members(room) {
    const ids = new Set(room.mode === 'invite' ? room.lobby : []);
    if (room.match) room.match.m.players.forEach(p => { if (!p.isBot && p.id != null) ids.add(p.id); });
    return [...ids];
  }

  // ── timers ────────────────────────────────────────────────────────────
  function clearTurn(room) { if (room.timer) { clock.clearTimeout(room.timer); room.timer = null; } room.deadline = 0; }
  function later(room, ms, fn) {
    clearTurn(room);
    room.deadline = clock.now() + ms;
    room.timer = clock.setTimeout(() => { room.timer = null; room.deadline = 0; try { fn(); } catch (e) { log.error('room timer', room.key, e); } }, ms);
  }

  // Whatever the match is waiting for next, arm it.
  function schedule(room) {
    const g = room.match;
    if (room.paused) { clearTurn(room); return; }      // just restored: resume() schedules
    if (!g) { clearTurn(room); return; }
    const m = g.m;
    if (m.phase === 'hand') { later(room, T.HAND_PAUSE_MS, () => { g.deal(); afterMove(room); }); return; }
    if (m.phase === 'over') { clearTurn(room); matchOver(room); return; }
    if (m.phase !== 'playing') { clearTurn(room); return; }
    const p = m.players[m.turn];
    if (p.isBot) { later(room, T.BOT_MS, () => { g.act(m.turn, g.botDecision(m.turn)); afterMove(room); }); return; }
    const u = user(p.id);
    const seat = m.turn, moveNo = m.moveNo, handNo = m.handNo;
    // Disconnected (inside the GONE_MS grace): the table does not stand still for
    // them. The engine plays their seat the way a bot would, soon, and it does not
    // count as a missed turn — back in time, the seat and a full clock are theirs.
    if (!u.connected) {
      later(room, T.DROP_MOVE_MS, () => {
        if (m.turn !== seat || m.moveNo !== moveNo || m.handNo !== handNo || m.phase !== 'playing') return;
        g.act(seat, g.botDecision(seat));
        afterMove(room);
      });
      return;
    }
    const turnMs = room.mode === 'open' ? T.OPEN_TURN_MS : T.TURN_MS;
    // On their last chance the clock stops at SLOW_MS: the table waits no longer.
    const last = room.slow && (room.slow.get(p.id) || 0) >= T.SLOW_MAX - 1;
    const ms = last ? Math.min(turnMs, T.SLOW_MS) : (room.missed.get(p.id) || 0) >= 2 ? T.AFK_TURN_MS : turnMs;
    room.turnAt = clock.now();
    later(room, ms, () => {
      if (m.turn !== seat || m.moveNo !== moveNo || m.handNo !== handNo || m.phase !== 'playing') return;
      if (countSlow(room, p.id)) return;            // the bot in their seat plays on
      room.missed.set(p.id, (room.missed.get(p.id) || 0) + 1);
      g.act(seat, g.forcedDecision(seat));
      afterMove(room);
    });
  }
  /** One more slow move at an open table. True when it was one too many: they are off it. */
  function countSlow(room, id) {
    if (!room.slow) return false;
    const n = (room.slow.get(id) || 0) + 1;
    room.slow.set(id, n);
    if (n < T.SLOW_MAX) return false;
    room.slow.delete(id);
    room.barred.add(id);
    leave(id);
    send(id, 'kicked', { reason: 'slow' });
    return true;
  }
  // Re-arm the turn clock when the player whose turn it is drops or comes back.
  function rearmIfTurn(room, id) {
    const g = room.match;
    if (!g || g.m.phase !== 'playing') return;
    const p = g.m.players[g.m.turn];
    if (p && !p.isBot && p.id === id) schedule(room);
  }
  function afterMove(room) { schedule(room); broadcast(room); }

  function matchOver(room) {
    const g = room.match;
    try { onMatchOver(room, g); } catch (e) { log.error('onMatchOver', e); }
    armRestart(room);
  }
  function armRestart(room) {
    if (room.mode !== 'open') return;
    room.restartAt = clock.now() + T.OPEN_RESTART_MS;
    room.restartTimer = clock.setTimeout(() => { room.restartTimer = null; room.restartAt = 0; restartOpen(room); }, T.OPEN_RESTART_MS);
  }

  // ── open tables ───────────────────────────────────────────────────────
  function humansAt(room) { return room.match ? room.match.m.players.filter(p => !p.isBot && p.id != null).length : 0; }
  function newOpen() {
    const room = { key: 'open-' + (++openSeq), mode: 'open', match: null, timer: null, deadline: 0, missed: new Map(), restartTimer: null, restartAt: 0, slow: new Map(), barred: new Set(), turnAt: 0 };
    rooms.set(room.key, room);
    return room;
  }
  function startOpen(room, humans) {
    const seats = [];
    for (let i = 0; i < OPEN_SEATS; i++) seats.push(humans[i] ? Object.assign({}, user(humans[i]).profile) : { id: null, name: '', isBot: true });
    room.match = createMatch(seats, { loseAt: OPEN_LOSE_AT });
    room.missed = new Map(); room.slow = new Map(); room.barred = new Set();   // everybody starts clean
    room.match.deal();
    afterMove(room);
  }
  function restartOpen(room) {
    const humans = room.match ? room.match.m.players.filter(p => !p.isBot && p.id != null && user(p.id).connected).map(p => p.id) : [];
    if (!humans.length) { destroy(room); return; }
    startOpen(room, humans);
  }

  // The live bot seat with the fewest points, or -1 when no bot is still playing.
  function takeoverSeat(room) {
    const players = room.match.m.players;
    let seat = -1;
    players.forEach((p, s) => { if (p.isBot && !p.out && (seat < 0 || p.total < players[seat].total)) seat = s; });
    return seat;
  }
  function joinOpen(id) {
    const u = user(id);
    const here = u.roomKey && rooms.get(u.roomKey);
    if (here && here.mode === 'open' && here.match && here.match.m.players.some(p => p.id === id)) { broadcast(here); return here; }
    leave(id);
    // The fullest table with a bot seat still in the match; a finished table is
    // restarting, skip it. An eliminated bot seat has no cards: a newcomer put
    // there would only sit out and watch the others finish, so it is never offered.
    let best = null;
    for (const r of rooms.values()) {
      if (r.mode !== 'open' || !r.match || r.match.m.phase === 'over' || r.barred.has(id) || takeoverSeat(r) < 0) continue;
      if (!best || humansAt(r) > humansAt(best)) best = r;
    }
    if (!best) { const r = newOpen(); u.roomKey = r.key; startOpen(r, [id]); return r; }
    const seat = takeoverSeat(best);
    best.match.setOccupant(seat, u.profile);
    u.roomKey = best.key;
    best.missed.delete(id);
    schedule(best);                     // the seat may be on turn: a human clock now, not a bot's
    broadcast(best);
    return best;
  }

  // ── invite rooms ──────────────────────────────────────────────────────
  function joinInvite(id, roomId) {
    const key = 'invite:' + roomId;
    let room = rooms.get(key);
    if (!room) {
      room = { key, mode: 'invite', roomId, lobby: [], ready: {}, loseAt: 30, match: null, timer: null, deadline: 0, missed: new Map() };
      rooms.set(key, room);
    }
    const u = user(id);
    if (u.roomKey && u.roomKey !== key) leave(id);
    u.roomKey = key;
    if (!room.lobby.includes(id)) {
      // Once dealt the seats are fixed: a late arrival watches until the next match.
      room.lobby.push(id);
    }
    broadcast(room);
    return room;
  }
  function setReady(id, ready) {
    const room = roomOf(id);
    if (!room || room.mode !== 'invite' || (room.match && room.match.m.phase !== 'over')) return;
    room.ready[id] = !!ready;
    broadcast(room);
  }
  function startInvite(id, { loseAt } = {}) {
    const room = roomOf(id);
    if (!room || room.mode !== 'invite') return { error: 'no_room' };
    if (room.lobby[0] !== id) return { error: 'not_host' };
    if (room.match && room.match.m.phase !== 'over') return { error: 'in_progress' };
    const seated = room.lobby.filter(p => user(p).connected && room.ready[p]).slice(0, 4);
    if (seated.length < 2) return { error: 'need_two' };
    if (LOSE_AT_CHOICES.includes(Number(loseAt))) room.loseAt = Number(loseAt);
    room.match = createMatch(seated.map(p => Object.assign({}, user(p).profile)), { loseAt: room.loseAt });
    room.missed = new Map();
    room.ready = {};
    room.match.deal();
    afterMove(room);
    return { ok: true };
  }

  // ── moves ─────────────────────────────────────────────────────────────
  function move(id, { kind, cards, moveNo } = {}) {
    const room = roomOf(id);
    const g = room && room.match;
    if (!g) return { error: 'no_match' };
    const seat = g.m.players.findIndex(p => p.id === id);
    if (seat < 0) return { error: 'not_seated' };
    // A tap built for an older position (the clock already moved for them) is stale.
    if (moveNo != null && Number(moveNo) !== g.m.moveNo) return { error: 'stale' };
    const late = !!room.slow && !room.paused && g.m.turn === seat && clock.now() - room.turnAt > T.SLOW_MS;
    const r = kind === 'pass' ? g.pass(seat) : kind === 'play' ? g.play(seat, Array.isArray(cards) ? cards.map(Number) : null) : { error: 'bad_kind' };
    if (r.ok) { room.missed.delete(id); if (late) countSlow(room, id); afterMove(room); }
    return r;
  }

  // ── presence ──────────────────────────────────────────────────────────
  function roomOf(id) { const k = users.get(id) && users.get(id).roomKey; return k ? rooms.get(k) || null : null; }

  function connect(id, profile) {
    const u = user(id);
    if (profile) u.profile = { id, name: String(profile.name || '').slice(0, 40), avatar: String(profile.avatar || '').slice(0, 500), deck: String(profile.deck || '') };
    const wasAway = !u.connected;
    u.connected = true;
    if (u.goneTimer) { clock.clearTimeout(u.goneTimer); u.goneTimer = null; }
    const room = roomOf(id);
    if (room) {
      // Keep their seat's name/avatar fresh and let everyone see they're back.
      if (room.match) room.match.m.players.forEach(p => { if (p.id === id) { p.name = u.profile.name || p.name; p.avatar = u.profile.avatar || p.avatar; } });
      if (wasAway) rearmIfTurn(room, id);
      if (!resumeIfAllBack(room)) broadcast(room);
    }
    return room;
  }

  /** A player changed their card deck: keep it on the profile and show the table. */
  function setDeck(id, deck) {
    const u = user(id);
    if (u.profile.deck === deck) return;
    u.profile.deck = deck;
    const room = roomOf(id);
    if (room) broadcast(room);
  }

  function disconnect(id) {
    const u = users.get(id);
    if (!u) return;
    u.connected = false;
    const room = roomOf(id);
    if (room) { rearmIfTurn(room, id); broadcast(room); }
    if (u.goneTimer) clock.clearTimeout(u.goneTimer);
    u.goneTimer = clock.setTimeout(() => { u.goneTimer = null; if (!u.connected) leave(id); }, T.GONE_MS);
  }

  /** Off the table for good: an open seat goes to a bot, an invite seat folds. */
  function leave(id) {
    const u = users.get(id);
    const room = roomOf(id);
    if (!u || !room) { if (u) u.roomKey = null; return; }
    u.roomKey = null;
    if (room.mode === 'invite') {
      room.lobby = room.lobby.filter(x => x !== id);
      delete room.ready[id];
    }
    const g = room.match;
    if (g) {
      const seat = g.m.players.findIndex(p => p.id === id);
      if (seat >= 0) {
        if (room.mode === 'open') g.setOccupant(seat, null);
        else if (g.m.phase !== 'over') g.fold(seat);
      }
    }
    if (!members(room).some(x => users.get(x) && users.get(x).roomKey === room.key)) { destroy(room); return; }
    if (g) schedule(room);
    if (!resumeIfAllBack(room)) broadcast(room);
  }

  // ── across a release ──────────────────────────────────────────────────
  const peopleOf = (room) => [...users.values()].filter(u => u.roomKey === room.key);
  /** Everything needed to go on in another process. Stops this one's clocks. */
  function dump() {
    const rows = [];
    for (const u of users.values()) if (u.goneTimer) clock.clearTimeout(u.goneTimer);
    for (const room of rooms.values()) {
      clearTurn(room);
      if (room.restartTimer) clock.clearTimeout(room.restartTimer);
      if (room.pauseTimer) clock.clearTimeout(room.pauseTimer);
      const people = peopleOf(room).map(u => u.profile);
      if (!people.length) continue;
      rows.push({ _id: room.key, json: JSON.stringify({ v: LIVE_V, people, mode: room.mode, roomId: room.roomId, lobby: room.lobby,
        ready: room.ready, loseAt: room.loseAt, missed: [...room.missed],
        slow: room.slow && [...room.slow], barred: room.barred && [...room.barred], match: room.match ? room.match.m : null }) });
    }
    rows.push({ _id: 'seq', json: JSON.stringify({ v: LIVE_V, openSeq }) });   // «open-N» keys are never reused
    return rows;
  }
  /** Before the first connection: the tables of the process before this one. */
  function restore(rows) {
    let n = 0;
    for (const row of rows) {
      try {
        const d = JSON.parse(row.json);
        if (d.v !== LIVE_V) continue;
        if (row._id === 'seq') { openSeq = Math.max(openSeq, d.openSeq); continue; }
        const room = { key: row._id, mode: d.mode, match: d.match ? createMatch(d.match.players, { state: d.match }) : null, timer: null, deadline: 0,
          missed: new Map(d.missed), restartTimer: null, restartAt: 0, paused: true, wasOver: !!d.match && d.match.phase === 'over' };
        if (d.mode === 'open') Object.assign(room, { slow: new Map(d.slow), barred: new Set(d.barred), turnAt: 0 });
        if (d.mode === 'invite') Object.assign(room, { roomId: d.roomId, lobby: d.lobby, ready: d.ready, loseAt: d.loseAt });
        rooms.set(room.key, room);
        for (const profile of d.people) {
          const u = user(profile.id);
          Object.assign(u, { profile, roomKey: room.key, connected: false });
          u.goneTimer = clock.setTimeout(() => { u.goneTimer = null; if (!u.connected) leave(u.id); }, T.BACK_GONE_MS);
        }
        room.pauseTimer = clock.setTimeout(() => resume(room), T.RESUME_MS);
        n += 1;
      } catch (e) { log.error('restore', row._id, e); }
    }
    return n;
  }
  function resume(room) {
    if (!room.paused || rooms.get(room.key) !== room) return;
    room.paused = false;
    clock.clearTimeout(room.pauseTimer); room.pauseTimer = null;
    if (room.wasOver && room.match.m.phase === 'over') armRestart(room);   // its result is already filed
    else schedule(room);
    broadcast(room);
  }
  function resumeIfAllBack(room) {
    if (!room.paused || !peopleOf(room).every(u => u.connected)) return false;
    resume(room);
    return true;
  }

  function destroy(room) {
    clearTurn(room);
    if (room.pauseTimer) clock.clearTimeout(room.pauseTimer);
    if (room.restartTimer) clock.clearTimeout(room.restartTimer);
    rooms.delete(room.key);
  }

  function relay(id, event, data) {
    const room = roomOf(id);
    if (!room) return;
    for (const other of members(room)) if (other !== id && user(other).connected) send(other, event, Object.assign({ from: id }, data));
  }

  return { dump, restore, joinOpen, joinInvite, setReady, startInvite, move, connect, disconnect, setDeck, leave, relay, roomOf, stateFor,
    rooms, users, _schedule: schedule };
}
