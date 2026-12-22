// Reminder records. MongoDB when MONGODB_URI is set (the game host container is
// read-only and replaced on every deploy), otherwise memory (local runs and tests).
//
//   prefs  { _id: userId, enabled, decided, locale, daily, dailySeen, updatedAt }
//          daily: registered «every evening» — reminded for every event while
//          they keep opening the game (dailySeen within DAILY_STALE_MS)
//   events { _id: "<startsAt>:<userId>", userId, startsAt, status, retryAt, claimedAt }
//          status: pending → sending → sent | skipped   (one reminder per player per event)

import { createHash, randomBytes } from 'node:crypto';

const CLAIM_STALE_MS = 2 * 60 * 1000;
export const DAILY_STALE_MS = 7 * 24 * 3600 * 1000;   // same week as the client's standing list   // a send that never finished (crash) becomes claimable again

export function memoryStore() {
  const prefs = new Map(), events = new Map(), tournaments = new Map(), tables = new Map(), champions = new Map();
  const supporters = new Map(), donations = new Map();
  function tournament(startsAt) {
    if (!tournaments.has(startsAt)) tournaments.set(startsAt, { attendance: new Map() });
    return tournaments.get(startsAt);
  }
  let live = [];
  return {
    kind: 'memory',
    live: {
      async save(at, rows) { live = rows.map(r => ({ ...r, at })); },
      async take(since) { const rows = live.filter(r => r.at >= since); live = []; return rows; },
    },
    async ping() {},
    async getPref(userId) { return prefs.get(userId) || null; },
    async standingRegistrations(since = 0) { return [...prefs.values()].filter(p => (p.daily || p.tournamentDaily) && (p.dailySeen ?? 0) >= since); },
    async eventRegistrations(startsAt) { return [...events.values()].filter(e => e.startsAt === startsAt); },
    async standingChanges(since) { return [...prefs.values()].filter(p => p.updatedAt > since); },
    async getEvent(userId, startsAt) { return events.get(`${startsAt}:${userId}`) || null; },
    async setPref(userId, patch) {
      const next = { ...(prefs.get(userId) || {}), ...patch, _id: userId, updatedAt: new Date() };
      prefs.set(userId, next); return next;
    },
    async setTournamentStanding(userId, patch, at) {
      const current = prefs.get(userId);
      if ((current?.tournamentDaily?.updatedAt ?? 0) > at) return false;
      prefs.set(userId, { ...current, ...patch, _id: userId, updatedAt: new Date(),
        tournamentDaily: { ...patch.tournamentDaily, updatedAt: at } });
      return true;
    },
    async addEvent(userId, startsAt) {
      const id = `${startsAt}:${userId}`;
      if (!events.has(id)) events.set(id, { _id: id, userId, startsAt, status: 'pending', retryAt: 0, claimedAt: 0 });
    },
    async dailyUsers(now) {
      return [...prefs.values()].filter(p => p.enabled && p.daily && p.dailySeen > now - DAILY_STALE_MS).map(p => p._id);
    },
    async removeEvent(userId, startsAt) {
      const e = events.get(`${startsAt}:${userId}`);
      if (e && e.status === 'pending' && e.enrolled === undefined) events.delete(e._id);
    },
    async setTournamentEnrollment(userId, startsAt, enrolled, profile, at) {
      const id = `${startsAt}:${userId}`;
      const event = events.get(id) || { _id: id, userId, startsAt, status: 'pending', retryAt: 0, claimedAt: 0 };
      if ((event.enrollmentAt ?? 0) > at) return;
      Object.assign(event, { enrolled, enrollmentAt: at, profile });
      events.set(id, event);
    },
    async upcomingEvents(userId, now) {
      return [...events.values()].filter(e => e.userId === userId && e.startsAt > now && e.enrolled !== false).map(e => e.startsAt).sort((a, b) => a - b);
    },
    /** How many reminders claimDue(now, leadMs) could still hand out. */
    async countDue(now, leadMs) {
      let n = 0;
      for (const e of events.values()) {
        if (e.startsAt - leadMs > now || e.startsAt <= now || e.enrolled === false) continue;
        if ((e.status === 'pending' && e.retryAt <= now) || (e.status === 'sending' && e.claimedAt < now - CLAIM_STALE_MS)) n++;
      }
      return n;
    },
    /** Atomically take the events whose reminder is due now. */
    async claimDue(now, leadMs, limit) {
      const out = [];
      for (const e of events.values()) {
        if (out.length >= limit) break;
        if (e.startsAt - leadMs > now || e.startsAt <= now || e.enrolled === false) continue;
        const free = (e.status === 'pending' && e.retryAt <= now) || (e.status === 'sending' && e.claimedAt < now - CLAIM_STALE_MS);
        if (!free) continue;
        e.status = 'sending'; e.claimedAt = now;
        out.push({ ...e });
      }
      return out;
    },
    async finish(id, status, extra = {}) { const e = events.get(id); if (e) Object.assign(e, { status }, extra); },
    async addTournamentAttendance(startsAt, player) {
      const event = tournament(startsAt);
      if (event.draw) return false;
      event.attendance.set(player.id, player);
      return true;
    },
    async getTournamentDraw(startsAt) {
      const event = tournaments.get(startsAt);
      return event?.draw ? { players: event.draw, seed: event.drawSeed, openedAt: event.openedAt } : null;
    },
    async finalizeTournament(startsAt, openedAt, registeredIds) {
      const event = tournament(startsAt);
      if (!event.draw) {
        const registered = new Set(registeredIds);
        event.draw = [...event.attendance.values()].filter(player => registered.has(player.id));
        event.drawSeed = randomBytes(16).toString('hex');
        event.openedAt = openedAt;
      }
      return this.getTournamentDraw(startsAt);
    },
    async unsettledTournaments() {
      return [...tournaments].filter(([, event]) => event.draw && !event.finished).map(([startsAt]) => startsAt);
    },
    async finishTournament(startsAt) { tournament(startsAt).finished = true; },
    async claimTournamentMisses(startsAt) {
      const event = tournament(startsAt);
      if (event.missesDone) return false;
      event.missesDone = true; return true;
    },
    async recordTournamentChampion(rec) { if (!champions.has(rec.startsAt)) champions.set(rec.startsAt, { ...rec }); },
    async tournamentChampions() {
      const records = [...champions.values()].sort((a, b) => b.startsAt - a.startsAt);
      const byId = new Map();
      for (const rec of records) {
        if (!byId.has(rec.id)) byId.set(rec.id, { id: rec.id, n: rec.n, a: rec.a, last: rec.startsAt, w: 0 });
        byId.get(rec.id).w++;
      }
      return { latest: records[0] || null, list: [...byId.values()].sort((a, b) => b.w - a.w || b.last - a.last).slice(0, 100) };
    },
    tables: {
      async getTable(key) { return structuredClone(tables.get(key)); },
      async saveTable(table, version) {
        if (tables.get(table._id)?.version !== version) return false;
        tables.set(table._id, structuredClone(table)); return true;
      },
      async createTables(rows) { for (const row of rows) if (!tables.has(row._id)) tables.set(row._id, structuredClone(row)); },
      async summaries(startsAt) {
        return [...tables.values()].filter(t => t.startsAt === startsAt)
          .map(t => ({ _id: t._id, rounds: t.rounds, result: structuredClone(t.result),
            match: t.match ? { handNo: t.match.handNo, players: structuredClone(t.match.players) } : null }));
      },
      async due(now) { return [...tables.values()].filter(t => t.nextAt !== null && t.nextAt <= now).map(t => t._id); },
    },
    supporters: {
      async get(userId) { return supporters.get(userId) || null; },
      // Idempotent per transaction: a retried report never counts twice.
      async addDonation(userId, transactionId, amount, profile, at) {
        if (donations.has(transactionId)) return false;
        donations.set(transactionId, { _id: transactionId, userId, amount, at });
        const cur = supporters.get(userId) || { _id: userId, total: 0, show: true };
        supporters.set(userId, { ...cur, ...profile, total: cur.total + amount, lastAt: at });
        return true;
      },
      async setProfile(userId, patch) {
        const cur = supporters.get(userId);
        if (cur) supporters.set(userId, { ...cur, ...patch });
      },
      async ranks(ids) {
        return ids.map(id => supporters.get(id)).filter(s => s && s.show !== false && s.total > 0);
      },
      async top(limit) {
        return [...supporters.values()].filter(s => s.show !== false && s.total > 0)
          .sort((a, b) => b.total - a.total || a.lastAt - b.lastAt).slice(0, limit);
      },
    },
    async prune(before) {
      for (const [id, e] of events) if (e.startsAt < before) events.delete(id);
      for (const startsAt of tournaments.keys()) if (startsAt < before) tournaments.delete(startsAt);
      for (const [key, t] of tables) if (t.startsAt < before) tables.delete(key);
    },
    async close() {},
  };
}

export async function mongoStore(uri, dbName = 't13') {
  const { MongoClient, MongoServerError } = await import('mongodb');
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 10000 });
  await client.connect();
  const db = client.db(dbName);
  const prefs = db.collection('reminder_prefs'), events = db.collection('reminder_events');
  const tournaments = db.collection('tournament_authority_draws');
  const tables = db.collection('tournament_tables');
  const champions = db.collection('tournament_champions');
  const supporters = db.collection('t13_supporters'), donations = db.collection('t13_supporter_donations');
  const live = db.collection('t13_live_tables');
  const drawProjection = { draw: 1, drawSeed: 1, openedAt: 1 };
  // Both writes target one document, so accepting attendance and freezing the
  // draw serialize even when two server instances handle the requests.
  async function updateTournament(startsAt, update) {
    try {
      return await tournaments.findOneAndUpdate({ _id: startsAt, draw: { $exists: false } }, update,
        { upsert: true, returnDocument: 'after', projection: drawProjection });
    } catch (err) {
      if (!(err instanceof MongoServerError) || err.code !== 11000) throw err;
      return tournaments.findOneAndUpdate({ _id: startsAt, draw: { $exists: false } }, update,
        { returnDocument: 'after', projection: drawProjection });
    }
  }
  await events.createIndex({ status: 1, startsAt: 1 });
  await events.createIndex({ userId: 1, startsAt: 1 });
  await events.createIndex({ startsAt: 1 });
  await prefs.createIndex({ daily: 1, enabled: 1 });
  await prefs.createIndex({ dailySeen: 1 });
  await prefs.createIndex({ updatedAt: 1 });
  await tables.createIndex({ startsAt: 1 });
  await tables.createIndex({ nextAt: 1 });
  await supporters.createIndex({ total: -1, lastAt: 1 });
  return {
    kind: 'mongo',
    // The running online tables, parked here while a release swaps the container:
    // written on SIGTERM, taken (and cleared) by the next start.
    live: {
      async save(at, rows) {
        await live.deleteMany({});
        if (rows.length) await live.insertMany(rows.map(r => ({ ...r, at })));
      },
      async take(since) {
        const rows = await live.find({}).toArray();
        if (rows.length) await live.deleteMany({});
        return rows.filter(r => r.at >= since);
      },
    },
    async ping() { await db.command({ ping: 1 }); },
    async getPref(userId) { return prefs.findOne({ _id: userId }); },
    // 2026-12-06: unfiltered, this scanned every pref and took over 4 s, longer
    // than the tournament screen waits. Only rows seen since `since` can count
    // (standingAt), and only the fields the roster reads come back.
    async standingRegistrations(since = 0) {
      return prefs.find({ dailySeen: { $gte: since }, $or: [{ daily: true }, { tournamentDaily: { $exists: true } }] },
        { projection: { daily: 1, dailySeen: 1, tournamentDaily: 1, tournamentProfile: 1, tournamentMisses: 1 } }).toArray();
    },
    async eventRegistrations(startsAt) {
      return events.find({ startsAt }, { projection: { userId: 1, enrolled: 1, profile: 1 } }).toArray();
    },
    // Every pref write sets updatedAt: the prefs changed since a roster read.
    async standingChanges(since) {
      return prefs.find({ updatedAt: { $gt: since } },
        { projection: { daily: 1, dailySeen: 1, tournamentDaily: 1, tournamentProfile: 1, tournamentMisses: 1 } }).toArray();
    },
    async getEvent(userId, startsAt) { return events.findOne({ _id: `${startsAt}:${userId}` }); },
    async setPref(userId, patch) {
      return prefs.findOneAndUpdate({ _id: userId }, { $set: { ...patch, updatedAt: new Date() } },
        { upsert: true, returnDocument: 'after' });
    },
    async setTournamentStanding(userId, patch, at) {
      const filter = { _id: userId, $or: [{ 'tournamentDaily.updatedAt': { $exists: false } },
        { 'tournamentDaily.updatedAt': { $lte: at } }] };
      const update = { $set: { ...patch, updatedAt: new Date(), tournamentDaily: { ...patch.tournamentDaily, updatedAt: at } } };
      try {
        const saved = await prefs.updateOne(filter, update, { upsert: true });
        return saved.matchedCount + saved.upsertedCount === 1;
      } catch (err) {
        if (!(err instanceof MongoServerError) || err.code !== 11000) throw err;
        return (await prefs.updateOne(filter, update)).matchedCount === 1;
      }
    },
    async addEvent(userId, startsAt) {
      await events.updateOne({ _id: `${startsAt}:${userId}` },
        { $setOnInsert: { userId, startsAt, status: 'pending', retryAt: 0, claimedAt: 0 } }, { upsert: true });
    },
    async removeEvent(userId, startsAt) {
      await events.deleteOne({ _id: `${startsAt}:${userId}`, status: 'pending', enrolled: { $exists: false } });
    },
    async setTournamentEnrollment(userId, startsAt, enrolled, profile, at) {
      const id = `${startsAt}:${userId}`;
      const filter = { _id: id, $or: [{ enrollmentAt: { $exists: false } }, { enrollmentAt: { $lte: at } }] };
      const update = {
        $setOnInsert: { startsAt, userId, status: 'pending', retryAt: 0, claimedAt: 0 },
        $set: { enrolled, enrollmentAt: at, profile },
      };
      try { await events.updateOne(filter, update, { upsert: true }); }
      catch (err) {
        if (!(err instanceof MongoServerError) || err.code !== 11000) throw err;
        await events.updateOne(filter, update);
      }
    },
    async dailyUsers(now) {
      const list = await prefs.find({ enabled: true, daily: true, dailySeen: { $gt: now - DAILY_STALE_MS } }, { projection: { _id: 1 } }).limit(5000).toArray();
      return list.map(p => p._id);
    },
    async upcomingEvents(userId, now) {
      const list = await events.find({ userId, startsAt: { $gt: now }, enrolled: { $ne: false } }, { projection: { startsAt: 1 } }).sort({ startsAt: 1 }).toArray();
      return list.map(e => e.startsAt);
    },
    async countDue(now, leadMs) {
      return events.countDocuments({ startsAt: { $gt: now, $lte: now + leadMs }, enrolled: { $ne: false },
        $or: [{ status: 'pending', retryAt: { $lte: now } }, { status: 'sending', claimedAt: { $lt: now - CLAIM_STALE_MS } }] });
    },
    async claimDue(now, leadMs, limit) {
      const out = [];
      const window ={ startsAt: { $gt: now, $lte: now + leadMs }, enrolled: { $ne: false } };
      while (out.length < limit) {
        const e = await events.findOneAndUpdate(
          { ...window, $or: [{ status: 'pending', retryAt: { $lte: now } },
                             { status: 'sending', claimedAt: { $lt: now - CLAIM_STALE_MS } }] },
          { $set: { status: 'sending', claimedAt: now } }, { returnDocument: 'after' });
        if (!e) break;
        out.push(e);
      }
      return out;
    },
    async finish(id, status, extra = {}) { await events.updateOne({ _id: id }, { $set: { status, ...extra } }); },
    async addTournamentAttendance(startsAt, player) {
      const field = createHash('sha256').update(player.id).digest('hex');
      return !!(await updateTournament(startsAt, { $set: { ['attendance.' + field]: player } }));
    },
    async getTournamentDraw(startsAt) {
      const doc = await tournaments.findOne({ _id: startsAt, draw: { $exists: true } }, { projection: drawProjection });
      return doc ? { players: doc.draw, seed: doc.drawSeed, openedAt: doc.openedAt } : null;
    },
    async finalizeTournament(startsAt, openedAt, registeredIds) {
      const updated = await updateTournament(startsAt, [
        { $set: { draw: { $map: {
          input: { $filter: { input: { $objectToArray: { $ifNull: ['$attendance', {}] } },
            cond: { $in: ['$$this.v.id', { $literal: registeredIds }] } } },
          in: '$$this.v',
        } }, drawSeed: randomBytes(16).toString('hex'), openedAt } },
        { $unset: 'attendance' },
      ]);
      return updated ? { players: updated.draw, seed: updated.drawSeed, openedAt: updated.openedAt }
        : this.getTournamentDraw(startsAt);
    },
    async unsettledTournaments() {
      const list = await tournaments.find({ draw: { $exists: true }, finished: { $ne: true } }, { projection: { _id: 1 } }).toArray();
      return list.map(row => row._id);
    },
    async finishTournament(startsAt) { await tournaments.updateOne({ _id: startsAt, finished: { $ne: true } }, { $set: { finished: true } }); },
    // Once per event, across server instances: who counts the missed draws.
    async claimTournamentMisses(startsAt) {
      return (await tournaments.updateOne({ _id: startsAt, missesDone: { $ne: true } }, { $set: { missesDone: true } })).modifiedCount === 1;
    },
    async recordTournamentChampion(rec) {
      try { await champions.updateOne({ _id: rec.startsAt }, { $setOnInsert: rec }, { upsert: true }); }
      catch (err) { if (!(err instanceof MongoServerError) || err.code !== 11000) throw err; }
    },
    async tournamentChampions() {
      const [latest, list] = await Promise.all([
        champions.find({}, { projection: { _id: 0 } }).sort({ _id: -1 }).limit(1).next(),
        champions.aggregate([
          { $sort: { _id: -1 } },
          { $group: { _id: '$id', n: { $first: '$n' }, a: { $first: '$a' }, last: { $first: '$startsAt' }, w: { $sum: 1 } } },
          { $sort: { w: -1, last: -1 } }, { $limit: 100 },
          { $project: { _id: 0, id: '$_id', n: 1, a: 1, last: 1, w: 1 } },
        ]).toArray(),
      ]);
      return { latest, list };
    },
    tables: {
      async getTable(key) { return tables.findOne({ _id: key }); },
      async saveTable(table, version) {
        const saved = await tables.replaceOne({ _id: table._id, version }, table);
        return saved.modifiedCount === 1;
      },
      async createTables(rows) {
        try {
          await tables.bulkWrite(rows.map(row => ({ updateOne: {
            filter: { _id: row._id }, update: { $setOnInsert: row }, upsert: true,
          } })), { ordered: false });
        } catch (err) {
          if (!err.writeErrors?.length || err.writeErrors.some(error => error.code !== 11000) || err.writeConcernErrors?.length) throw err;
        }
      },
      async summaries(startsAt) {
        return tables.find({ startsAt }, { projection: { rounds: 1, result: 1, 'match.handNo': 1, 'match.players': 1 } }).toArray();
      },
      async due(now) {
        const rows = await tables.find({ nextAt: { $lte: now } }, { projection: { _id: 1 } }).sort({ nextAt: 1 }).limit(250).toArray();
        return rows.map(row => row._id);
      },
    },
    supporters: {
      async get(userId) { return supporters.findOne({ _id: userId }); },
      async addDonation(userId, transactionId, amount, profile, at) {
        try { await donations.insertOne({ _id: transactionId, userId, amount, at }); }
        catch (err) { if (err instanceof MongoServerError && err.code === 11000) return false; throw err; }
        await supporters.updateOne({ _id: userId },
          { $inc: { total: amount }, $set: { ...profile, lastAt: at }, $setOnInsert: { show: true } }, { upsert: true });
        return true;
      },
      async setProfile(userId, patch) { await supporters.updateOne({ _id: userId }, { $set: patch }); },
      async ranks(ids) {
        return supporters.find({ _id: { $in: ids }, show: { $ne: false }, total: { $gt: 0 } }, { projection: { total: 1 } }).toArray();
      },
      async top(limit) {
        return supporters.find({ show: { $ne: false }, total: { $gt: 0 } }).sort({ total: -1, lastAt: 1 }).limit(limit).toArray();
      },
    },
    async prune(before) {
      await Promise.all([events.deleteMany({ startsAt: { $lt: before } }), tournaments.deleteMany({ _id: { $lt: before } }),
        tables.deleteMany({ startsAt: { $lt: before } })]);
    },
    async close() { await client.close(); },
  };
}
