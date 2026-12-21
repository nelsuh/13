import { createRequire } from 'node:module';
import { createMatch } from './match.mjs';

const { mulberry32 } = createRequire(import.meta.url)('../rules.js');
const TURN_MS = 30000;
const JOIN_MS = 30000;
const BREAK_MS = 20000;
const HAND_MS = 7500;
const PRESENCE_MS = 15000;
const BOT_MS = 1500;
const EMPTY_MS = 180000;
const VIEW_TTL_MS = 45000;
const LOSE_AT = 20;        // the final: the road to 20 points
// Every stage before the final (2026-12-11): this many hands, lowest total goes
// on. Saved on the table, so a table drawn before the change keeps its rules.
const STAGE_ROUNDS = 4;

function hash(text) {
  let value = 2166136261;
  for (const ch of text) value = Math.imul(value ^ ch.charCodeAt(0), 16777619);
  return value >>> 0;
}

function assign(ids, seed, stage) {
  const order = ids.slice().sort();
  const random = mulberry32(hash(seed + ':' + stage));
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  const count = Math.ceil(order.length / 4);
  const size = Math.floor(order.length / count), extra = order.length % count;
  let offset = 0;
  return Array.from({ length: count }, (_, i) => {
    const length = size + (i < extra ? 1 : 0);
    const seats = order.slice(offset, offset + length);
    offset += length;
    return seats;
  });
}

const keyFor = (startsAt, stage, number) => startsAt + ':' + stage + ':' + number;
const fresh = (seen, now) => seen !== null && now < seen + PRESENCE_MS;

function close(table, at, winnerId, reason) {
  table.result = { at, winnerId, reason };
  table.nextAt = null;
}

const openMatch = (table, now) => createMatch(table.players, { state: table.match,
  here: seat => fresh(table.seen[table.ids.indexOf(table.match.players[seat].id)], now) });

function afterPlay(table, match, now) {
  table.match = match.m;
  if (match.m.phase === 'over') {
    const player = match.m.players[match.m.winner];
    // The final is won by the last card, so the bot's card wins it for nobody. In
    // a stage the points of all the hands decide; being here is enough.
    const winner = player && (match.m.rounds || !table.botPlayed[match.m.winner]) &&
      fresh(table.seen[table.ids.indexOf(player.id)], now) ? player.id : null;
    close(table, now, winner, winner ? 'played' : 'away');
    return;
  }
  table.turnAt = now;
  table.deadline = now + (match.m.phase === 'hand' ? HAND_MS : TURN_MS);
}

function nextWake(table, now) {
  if (table.result) return null;
  const match = table.match;
  if (!match) return now < table.startAt ? table.startAt : table.startAt + JOIN_MS;
  const occupied = match.players.filter(p => !p.out).map(p => table.seen[table.ids.indexOf(p.id)]);
  if (!occupied.some(at => fresh(at, now))) {
    return Math.max(table.turnAt, ...occupied.filter(at => at !== null)) + EMPTY_MS;
  }
  const expires = occupied.filter(at => fresh(at, now)).map(at => at + PRESENCE_MS);
  if (match.phase !== 'playing') return Math.min(table.deadline, ...expires);
  const seen = table.seen[table.ids.indexOf(match.players[match.turn].id)];
  const proxyAt = Math.max(table.turnAt, (seen ?? 0) + PRESENCE_MS) + BOT_MS;
  return Math.min(table.deadline, proxyAt, ...expires);
}

function advance(table, now) {
  if (table.result || now < table.startAt) return;
  if (!table.match) {
    const cutoff = table.startAt + JOIN_MS;
    // A reconnect after the cutoff cannot change which players made the draw.
    const decisionAt = Math.min(now, cutoff);
    const present = table.players.filter((_, i) => fresh(table.seen[i], decisionAt) &&
      table.firstSeen[i] !== null && table.firstSeen[i] <= decisionAt);
    if (now < cutoff && present.length < table.players.length) return;
    if (present.length < 2) { close(table, cutoff, present[0]?.id ?? null, present.length ? 'walkover' : 'empty'); return; }
    // Draw entries are { id, n, a }; the match draws seats from { name, avatar }.
    const seats = present.map(p => ({ id: p.id, name: p.n || p.name || '', avatar: p.a || p.avatar || '' }));
    const match = createMatch(seats, { loseAt: LOSE_AT, rounds: table.rounds || 0 });
    table.botPlayed = present.map(() => false);
    match.deal();
    afterPlay(table, match, now);
    return;
  }
  const match = openMatch(table, now);
  const { m } = match;
  const seen = player => table.seen[table.ids.indexOf(player.id)];
  const active = match.activeSeats();
  if (!active.some(i => fresh(seen(m.players[i]), now))) {
    const last = Math.max(table.turnAt, ...active.map(i => seen(m.players[i]) ?? 0));
    if (now >= last + EMPTY_MS) close(table, now, null, 'empty');
    return;
  }
  if (m.phase === 'hand') {
    if (now < table.deadline) return;
    for (const i of active) if (!fresh(seen(m.players[i]), now)) match.fold(i);
    if (m.phase !== 'over') match.deal();
    afterPlay(table, match, now);
    return;
  }
  const present = fresh(seen(m.players[m.turn]), now);
  const proxyAt = Math.max(table.turnAt, (seen(m.players[m.turn]) ?? 0) + PRESENCE_MS) + BOT_MS;
  if (now < table.deadline && (present || now < proxyAt)) return;
  const seat = m.turn;
  const move = present ? match.forcedDecision(seat) : match.botDecision(seat);
  if (match.act(seat, move).ok) {
    table.botPlayed[seat] = !present;
    afterPlay(table, match, now);
  }
}

function tableView(table, userId, now) {
  const seated = table.match?.players.some(p => p.id === userId);
  const game = table.match ? createMatch(table.players, { state: table.match }).view(seated ? userId : null) : null;
  if (game && !seated) game.reveal = null;
  if (game && table.result) game.phase = 'over';
  return {
    version: table.version,
    seats: table.players.map((player, i) => ({ ...player, here: fresh(table.seen[i], now) })),
    room: { deadline: Math.max(0, table.deadline - now), connected: game?.players.map(p => fresh(table.seen[table.ids.indexOf(p.id)], now)),
      // Each player's card deck (a cosmetic): everyone draws your cards in yours.
      decks: Object.fromEntries((table.decks || []).map(d => [d.id, d.deck])) },
    result: table.result, game, viewers: (table.viewers || []).filter(view => view.at > now - VIEW_TTL_MS).length,
    reactions: seated ? (table.reactions || []).filter(reaction => reaction.at > now - 5000) : [],
  };
}

export function createTournamentTables(repo) {
  async function update(key, change) {
    for (let tries = 0; tries < 12; tries++) {
      const table = await repo.getTable(key);
      if (!table) return { error: 'no_table' };
      const oldVersion = table.version;
      const response = change(table);
      if (!response.changed) return response;
      table.version++;
      if (await repo.saveTable(table, oldVersion)) return response;
    }
    return { error: 'retry' };
  }

  async function bracket(startsAt, openedAt, frozen, now) {
    const draw = frozen?.players ?? null;
    const result = { startsAt, openedAt, players: draw, stages: [], phase: 'allocating', championId: null, reason: null, nextStageAt: null };
    if (!draw) return result;
    if (draw.length < 2) return { ...result, phase: 'cancelled', reason: 'absent' };
    const people = new Map(draw.map(p => [p.id, p]));
    const saved = new Map((await repo.summaries(startsAt)).map(t => [t._id, t]));
    let ids = [...people.keys()], startAt = openedAt;
    for (let stage = 1; ; stage++) {
      const assigned = assign(ids, frozen.seed, stage);
      const missing = [], rounds = assigned.length === 1 ? 0 : STAGE_ROUNDS;
      const matches = assigned.map((ids, i) => {
        const number = i + 1;
        const _id = keyFor(startsAt, stage, number);
        const table = saved.get(_id);
        if (!table) missing.push({
          _id, startsAt, stage, number, startAt, rounds, ids, players: ids.map(id => people.get(id)),
          seen: ids.map(() => null), firstSeen: ids.map(() => null),
          version: 0, match: null, result: null, deadline: 0, turnAt: 0, nextAt: startAt,
        });
        return { number, playerIds: ids, done: !!table?.result, winnerId: table?.result?.winnerId ?? null, at: table?.result?.at ?? 0,
          live: table?.match ? { r: table.match.handNo,
            s: Object.fromEntries(table.match.players.map(p => [p.id, p.total])),
            o: table.match.players.filter(p => p.out).map(p => p.id) } : null };
      });
      if (missing.length) await repo.createTables(missing);
      result.stages.push({ number: stage, startAt, isFinal: assigned.length === 1,
        rounds: missing.length ? rounds : saved.get(keyFor(startsAt, stage, 1)).rounds || 0, matches });
      if (matches.some(m => !m.done)) {
        result.phase = now < startAt ? 'between' : 'playing';
        if (result.phase === 'between') result.nextStageAt = startAt;
        return result;
      }
      ids = matches.map(m => m.winnerId).filter(Boolean);
      if (!ids.length) return { ...result, phase: 'cancelled', reason: 'empty' };
      if (ids.length === 1) return { ...result, phase: 'complete', championId: ids[0] };
      startAt = Math.max(...matches.map(m => m.at)) + BREAK_MS;
    }
  }

  async function tick(now) {
    const keys = await repo.due(now);
    for (let i = 0; i < keys.length; i += 20) {
      await Promise.all(keys.slice(i, i + 20).map(key => update(key, table => {
        if (table.nextAt === null || table.nextAt > now) return {};
        advance(table, now);
        table.nextAt = nextWake(table, now);
        return { changed: true };
      })));
    }
  }

  async function table(startsAt, stage, number, userId, now, command, spectator = false) {
    const key = keyFor(startsAt, stage, number);
    if (!command) {
      const found = await repo.getTable(key);
      return found ? { state: tableView(found, spectator ? null : userId, now) } : { error: 'no_table' };
    }
    return update(key, current => {
      const respond = (changed, error, forId = userId) => ({ changed, error,
        state: tableView(changed ? { ...current, version: current.version + 1 } : current, forId, now) });
      if (command.kind === 'watch' || command.kind === 'unwatch') {
        if (current.result) return respond(false, undefined, null);
        current.viewers = (current.viewers || []).filter(view => view.id !== userId && view.at > now - VIEW_TTL_MS);
        if (command.kind === 'watch') current.viewers.push({ id: userId, at: now });
        return respond(true, undefined, null);
      }
      const index = current.ids.indexOf(userId);
      if (index < 0) return { error: 'not_seated' };
      // Every join heartbeat carries the player's card deck; a change is saved with it.
      if (command.kind === 'join' && typeof command.deck === 'string') {
        const deck = /^[a-z]{1,12}$/.test(command.deck) ? command.deck : '';
        // A list, not an object keyed by user id: Mongo field names must not hold '.' or '$'.
        const before = current.decks || [];
        const was = before.find(d => d.id === userId)?.deck || '';
        if (deck !== was) current.decks = before.filter(d => d.id !== userId).concat(deck ? [{ id: userId, deck }] : []);
      }
      if (current.result) return respond(false, command.kind === 'join' ? undefined : 'table_closed');
      const due = current.nextAt !== null && current.nextAt <= now;
      if (due) {
        advance(current, now);
        current.nextAt = nextWake(current, now);
        if (current.result) return respond(true, command.kind === 'join' ? undefined : 'table_closed');
      }
      if (command.kind === 'react') {
        if (!current.match?.players.some(p => p.id === userId) || !['emoji', 'text'].includes(command.reaction) ||
            typeof command.value !== 'string' || !command.value.trim()) return respond(due, 'bad_reaction');
        const recent = (current.reactions || []).filter(r => r.at > now - 5000);
        if (recent.some(r => r.id === userId && r.at > now - 700)) return respond(due, 'rate_limited');
        current.reactions = recent.concat({ id: userId, at: now, seq: current.version + 1,
          kind: command.reaction, value: command.value.trim().slice(0, command.reaction === 'emoji' ? 8 : 80) }).slice(-32);
        return respond(true);
      }
      if (command.kind === 'join' || command.kind === 'leave') {
        if (!current.match && now >= current.startAt + JOIN_MS) {
          advance(current, now);
          current.nextAt = nextWake(current, now);
          return respond(true, 'late');
        }
        if (current.match && !current.match.players.some(p => p.id === userId && !p.out)) return respond(due, 'late');
        current.seen[index] = command.kind === 'join' ? now : null;
        if (command.kind === 'join') current.firstSeen[index] ??= now;
        advance(current, now);
      } else {
        if (!current.match || !['play', 'pass'].includes(command.kind)) return respond(due, 'bad_move');
        const match = openMatch(current, now);
        const { m } = match;
        const seat = m.players.findIndex(p => p.id === userId && !p.out);
        if (seat < 0 || m.turn !== seat || m.phase !== 'playing') return respond(due, 'not_your_turn');
        if (command.handNo !== m.handNo || command.moveNo !== m.moveNo || now >= current.deadline) return respond(due, 'stale');
        const moved = match.act(seat, command);
        if (!moved.ok) return respond(due, moved.error);
        current.seen[index] = now;
        current.botPlayed[seat] = false;
        afterPlay(current, match, now);
      }
      current.nextAt = nextWake(current, now);
      return respond(true);
    });
  }

  return { bracket, tick, table };
}
