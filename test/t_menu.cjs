// Suite — the start menu a no-invite launch lands on:
//   Онлайн        → the shared public-table ladder (fills 4 | 4 | 4 …)
//   Боттой тоглох → a private local table, you + 3 bots, no relay
//   Найзаа урих   → the host's friend picker, then the waiting hall
// A chat invite (mode 'multiplayer') skips the menu entirely.

const { World, openWorld, arrive, startMatch, eventually, dump } = require("./lib/world.cjs");
const { test, ok, eq, run } = require("./lib/tap.cjs");

function launchSolo(w, id, name, extra) {
  const c = w.add(id, name, Object.assign({ mode: "single", roomId: "standalone_" + id, pick: "none" }, extra || {}));
  c.start({ userId: id, userName: name, roomId: "standalone_" + id, playerIds: [id] });
  return c;
}
const shown = (c, id) => c.el(id).classList.contains("show");
function launchSoloLater(w, id, name) { return w.add(id, name, { mode: "single", roomId: "standalone_" + id, pick: "none" }); }

test("a no-invite launch stops on the menu: nothing dealt, nothing joined", async () => {
  const w = new World();
  const c = launchSolo(w, "m1", "Alice");
  await w.advance(3000);
  ok(shown(c, "menuOverlay"), "the menu is up");
  eq(c.snap().online, false, "not online until Online is tapped");
  eq(c.snap().dealActive, false, "no cards behind the menu");
  eq(c.sdk.room, null, "no room joined yet");
  ok(!shown(c, "onlineOverlay") && !shown(c, "setupOverlay"), "no other overlay on top");
});

test("the no-gambling reminder: on opening the game, solo or invited, once a day", async () => {
  const w = new World();
  const c = launchSolo(w, "f1", "Alice");
  await w.advance(500);
  ok(shown(c, "fairOverlay"), "up on launch");
  eq(c.el("fairTitle").textContent, "Мөрийтэй тоглох хориотой");
  c.click("fairOk");
  ok(!shown(c, "fairOverlay") && shown(c, "menuOverlay"), "one tap: the menu");
  c.run("showFairNotice()");                               // opened again the same day
  ok(!shown(c, "fairOverlay"), "not twice a day");
  await w.advance(24 * 3600e3);
  c.run("showFairNotice()");
  ok(shown(c, "fairOverlay"), "again the next day");
  const inv = w.add("f2", "Bob", { mode: "multiplayer", roomId: w.roomId });
  inv.start({ userId: "f2", userName: "Bob", roomId: w.roomId, playerIds: ["f2"] });
  await w.advance(500);
  ok(shown(inv, "fairOverlay"), "a chat invite sees it too");
});

test("first paint, before Usion.init: the menu — not the rules card, not the hall", async () => {
  const w = new World();
  const c = w.add("m0", "Alice", { mode: "single", roomId: "standalone_m0", pick: "none" });
  ok(shown(c, "menuOverlay"), "menu up from the very first frame");
  ok(!shown(c, "setupOverlay"), "no rules/setup card flash");
  ok(!shown(c, "onlineOverlay"), "no waiting-hall flash");
});

test("first paint of a chat invite: the waiting hall, never the menu", async () => {
  const w = new World();
  const c = w.add("m00", "Alice", { mode: "multiplayer", roomId: w.roomId });
  ok(!shown(c, "menuOverlay"), "no menu flash for an invite");
  ok(!shown(c, "setupOverlay"), "no rules/setup card flash");
  ok(shown(c, "onlineOverlay"), "hall cover from the very first frame");
});

test("a chat invite skips the menu and goes straight to the waiting hall", async () => {
  const w = new World();
  const c = w.add("m2", "Alice", { mode: "multiplayer", roomId: w.roomId });
  c.start({ userId: "m2", userName: "Alice", roomId: w.roomId, playerIds: [] });
  await w.advance(1500);
  ok(!shown(c, "menuOverlay"), "no menu for an invite");
  ok(shown(c, "onlineOverlay"), "waiting hall is up");
  eq(c.sdk.room && c.sdk.room.id, w.roomId, "in the invite room");
});

test("the menu offers the shop instead of bots; the shop opens and closes back to the menu", async () => {
  const w = new World();
  const c = launchSolo(w, "m3s", "Alice");
  await w.advance(500);
  eq(c.el("menuBotsBtn"), null, "no Play vs bots button");
  c.click("menuShopBtn");
  ok(shown(c, "shopOverlay"), "shop is up");
  ok(!shown(c, "menuOverlay"), "menu hidden behind it");
  c.click("shopBackBtn");
  ok(!shown(c, "shopOverlay"), "shop closed");
  ok(shown(c, "menuOverlay"), "back on the menu");
});

test("the shop opens from the table: the game goes on, your turn is announced, and Back returns to it", async () => {
  const w = new World();
  const c = launchSolo(w, "m3g", "Alice");
  await w.advance(500);
  ok(!c.el("shopToggle").classList.contains("show-btn"), "no table button on the menu");
  c.run("menuPlayBots()");
  await w.advance(1500);
  ok(c.el("shopToggle").classList.contains("show-btn"), "the bag button is at the table");
  c.click("shopToggle");
  ok(shown(c, "shopOverlay"), "shop is up mid-game");
  ok(await eventually(w, () => c.snap().turn === c.snap().mySeat && c.snap().dealActive, 60000, 250), "the bots play on behind it");
  c.run("updateTimers()");
  eq(c.el("shopTurn").hidden, false, "the shop says it is my turn");
  c.run('deckOwned.add("felt"); setDeck("felt")');
  eq(c.read("handEl.dataset.deck"), "felt", "a deck picked mid-game is on my cards at once");
  c.click("shopTurn");
  ok(!shown(c, "shopOverlay"), "back at the table");
  ok(!shown(c, "menuOverlay"), "not thrown out to the menu");
  ok(c.snap().dealActive, "the same game");
  c.click("shopToggle");
  c.run("showGameOver()");
  ok(!shown(c, "shopOverlay"), "the result is not hidden under the shop");
});

// A fake Usions commerce that owns `owned` (grants like "deck:neon").
function fakeCommerce(c, owned) {
  c.run("Usion.commerce = { getState: function () { return Promise.resolve({ ready: true, owned: " + JSON.stringify(owned) +
    ", catalog: { products: [] } }); }, purchase: function () { return Promise.reject(new Error('x')); }, resume: function () { return Promise.resolve({}); } };");
}

test("a saved deck and table stay on while ownership loads, then stay only if owned", async () => {
  const w = new World();
  const own = launchSoloLater(w, "m8", "Alice");
  const not = launchSoloLater(w, "m9", "Bob");
  for (const c of [own, not]) {
    c.run('shopKnown = false; setDeck("neon"); setLook("royal");');
    eq(c.read("deck"), "neon", "shown at once, before ownership is known");
    eq(c.read("document.body.dataset.table"), "royal");
  }
  fakeCommerce(own, ["deck:neon", "table:royal"]);
  fakeCommerce(not, []);
  for (const c of [own, not]) c.start({ userId: c.id, userName: c.id, roomId: "standalone_" + c.id, playerIds: [c.id] });
  await w.advance(1500);
  eq(own.read("deck"), "neon", "an owned deck survives");
  eq(own.read("document.body.dataset.table"), "royal", "an owned table survives");
  eq(not.read("deck"), "", "a deck nobody bought is taken off");
  eq(not.read("document.body.dataset.table || ''"), "", "and so is the table");
  own.click("menuShopBtn");
  const heads = own.doc.querySelectorAll("#shopList .shop-h").map(h => h.textContent);
  eq(heads.length, 2, "decks and tables");
  eq(own.doc.querySelectorAll("#shopList .shop-row").length, 4 + 8, "classic + 3 decks, green, red + 6 tables");
  const use = row => own.doc.querySelectorAll("#shopList .shop-row")[row].querySelector(".shop-btn").click();
  use(5);
  eq([own.read("skin"), own.read("look")], ["red", ""], "the free red table, and the picture comes off");
  use(4);
  eq(own.read("skin"), "green", "and green again");
  eq(own.el("skinToggle"), null, "no separate colour button: the shop is the one place");
});

test("the bots table (online fallback): a private local table, you + 3 bots, no room joined", async () => {
  const w = new World();
  const c = launchSolo(w, "m3", "Alice");
  await w.advance(500);
  c.run("menuPlayBots()");
  await w.advance(1500);
  const s = c.snap();
  ok(!shown(c, "menuOverlay"), "menu closed");
  eq(s.online, false, "private — never online");
  eq(s.numPlayers, 4);
  eq(s.dealActive, true, "dealt straight away");
  eq(c.sdk.room, null, "no relay room at all, so nobody can drop in");
});

test("Online: lands on the shared public table and deals", async () => {
  const w = new World();
  const c = launchSolo(w, "m4", "Alice");
  await w.advance(500);
  c.click("menuOnlineBtn");
  const dealt = await eventually(w, () => c.snap().dealActive, 20000, 250);
  ok(dealt, "the open table dealt\n" + dump(w));
  eq(c.sdk.room.id, "public-13-1", "on the first public table");
  eq(c.snap().online, true);
});

test("Online: 12 arrivals fill the public tables 4 | 4 | 4", async () => {
  const w = await openWorld(1);
  await eventually(w, () => w.clients[0].snap().gameStarted, 20000, 250);
  for (let i = 2; i <= 12; i++) {
    const c = arrive(w, "u" + i, "P" + i);
    const seated = await eventually(w, () => c.snap().mySeat >= 0 && c.snap().gameStarted, 60000, 250);
    ok(seated, "arrival " + i + " got a seat\n" + dump(w));
  }
  await w.advance(2000);
  const tally = {};
  w.clients.forEach(x => { const r = x.sdk.room.id; tally[r] = (tally[r] || 0) + 1; });
  eq(tally, { "public-13-1": 4, "public-13-2": 4, "public-13-3": 4 }, "tables fill in order, four each");
  eq(w.errors(), [], "no client threw");
});

test("Invite a friend: picker → waiting hall in the new room, then a real match", async () => {
  const w = new World();
  w.mode = "multiplayer";
  const host = launchSolo(w, "m5", "Alice", { inviteRoom: w.roomId });
  await w.advance(500);
  host.click("menuInviteBtn");
  await w.advance(1500);
  eq(host.sdk.calls.invite, 1, "the host's picker was opened");
  ok(!shown(host, "menuOverlay"), "menu closed");
  ok(shown(host, "onlineOverlay"), "waiting hall is up");
  eq(host.el("readyBtn").style.display, "block", "with READY");
  eq(host.snap().dealActive, false, "no bots dealt behind the hall");
  // the friend taps the invite card
  const guest = w.add("m6", "Bob", { mode: "multiplayer", roomId: w.roomId });
  guest.start({ userId: "m6", userName: "Bob", roomId: w.roomId, playerIds: [] });
  await w.advance(1500);
  await startMatch(w);
  eq(host.snap().order, ["m5", "m6"], "the two of them, no bots");
});

test("Invite a friend: closing the picker leaves you on the menu", async () => {
  const w = new World();
  const c = launchSolo(w, "m7", "Alice", { inviteCancel: true });
  await w.advance(500);
  c.click("menuInviteBtn");
  await w.advance(1500);
  ok(shown(c, "menuOverlay"), "still on the menu");
  eq(c.el("menuInviteBtn").disabled, false, "and the button works again");
  eq(c.snap().online, false);
  c.run("menuPlayBots()");
  await w.advance(1000);
  eq(c.snap().dealActive, true, "can still pick another option");
});

if (require.main === module) run("MENU").then(r => process.exit(r.fails.length ? 1 : 0));
module.exports = { run: () => run("MENU") };
