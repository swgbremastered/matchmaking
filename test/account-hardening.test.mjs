// What an independent security review of the account work found, each as a test that fails without its fix:
// connections that must be nobody after a sign-out, forms and cookies, mail limits, and what a deletion may touch.
// Test accounts: mmtest_* with test-only passwords; addresses at example.net.
import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { validate, DEFAULTS, merge } from "../src/config.mjs";
import { Client, playRanked, service, user } from "./helpers.mjs";
import { PW, accountSetup, authenticator, csrfIn } from "./account-helpers.mjs";
import { base32Decode, codeAt, stepOf } from "../src/totp.mjs";

const NEW = "new-test-only-pw";

async function mailSetup(config = {}, options = {}) {
  const t = await accountSetup({ passkeys: true, ...config }, options);
  t.sent = [];
  t.web.mailer = { send: async (m) => void t.sent.push(m) };
  t.settle = () => sleep(20);
  t.links = (path) => t.sent.flatMap((m) => m.text.match(new RegExp(`${t.base}${path}\\?t=[\\w-]+`, "g")) ?? []).map((l) => l.slice(t.base.length));
  return t;
}
const withEmail = (t, id, address) => {
  t.store.acct.setEmail(id, address, t.clock.now());
  t.store.acct.confirmEmail(id, address, t.clock.now());
};
const linkForm = (html) => ({ csrf: html.match(/name="csrf" value="([^"]+)"/)[1], t: html.match(/name="t" value="([^"]+)"/)[1] });

// A game connection that never closes its own side and goes on sending, whatever the server says.
async function deafGame(port, name) {
  const socket = net.connect({ port, host: "127.0.0.1", allowHalfOpen: true });
  let got = "";
  socket.on("data", (d) => { got += d; });
  socket.on("error", () => {});
  await new Promise((resolve) => socket.once("connect", resolve));
  const say = (m) => socket.write(`${JSON.stringify(m)}\n`);
  say({ t: "login", name, password: PW });
  await sleep(100);
  return { socket, say, lines: () => got.split("\n").filter(Boolean).map((l) => JSON.parse(l)) };
}

test("a game connection that was signed out is nobody: it cannot go on acting, even if it never closes its side", async () => {
  const t = await accountSetup();
  (await user(t.mm.port, "mmtest_ha")).close();
  const friend = await user(t.mm.port, "mmtest_hb");
  const id = t.store.playerByName("mmtest_ha").id;
  const deaf = await deafGame(t.mm.port, "mmtest_ha");
  assert.equal(deaf.lines().at(-1).t === "auth" || deaf.lines().some((m) => m.t === "auth"), true);
  // the owner signs out everywhere; the connection is told, and then hears nothing and is heard no more
  const b = t.browser();
  await b.signIn("mmtest_ha");
  await b.post("/sessions/end-all", {}, "/sessions");
  await sleep(100);
  assert.ok(deaf.lines().some((m) => m.t === "signed_out"));
  const before = friend.inbox.length;
  deaf.say({ t: "friend_add", name: "mmtest_hb" });
  deaf.say({ t: "room_create", name: "ghost room", map: "test-arena" });
  await sleep(150);
  assert.equal(friend.inbox.length, before);
  assert.equal(t.mm.rooms.size, 0);
  assert.equal(t.store.friends(friend.auth.player.id).length, 0);
  assert.equal(deaf.socket.destroyed || deaf.socket.readyState !== "open", true);
  // a kick is the same door: a second request in the very same packet as the one that got it kicked is not heard
  const again = await deafGame(t.mm.port, "mmtest_ha");
  assert.ok(t.mm.online.has(id));
  t.mm.disconnect(id, { t: "kicked", reason: "test" });
  again.say({ t: "friend_add", name: "mmtest_hb" });
  await sleep(150);
  assert.equal(t.store.friends(friend.auth.player.id).length, 0);
  assert.equal(t.mm.online.has(id), false);
  // a connection whose player was taken over by a newer one is not that player either
  const first = await user(t.mm.port, "mmtest_hc");
  const second = new Client(t.mm.port);
  await second.open();
  await second.ask({ t: "resume", token: first.auth.token }, "auth");
  assert.match((await first.refused({ t: "friends" })).message, /log in first/);
  first.close(), second.close(), friend.close();
  await t.stop();
});

test("the time to log in cannot be put off; staff powers in the game can be tied to two-step sign-in", async () => {
  const t = await accountSetup({}, { limits: { authTimeoutMs: 300 }, moderation: { staffTwoStep: true } });
  // "cancel" with nothing waiting changes nothing: the connection is closed on time
  const idle = new Client(t.mm.port);
  await idle.open();
  const started = Date.now();
  const poke = setInterval(() => idle.send({ t: "browser_login_cancel" }), 80);
  await idle.closed;
  clearInterval(poke);
  assert.ok(Date.now() - started < 1500, `closed after ${Date.now() - started} ms`);
  await t.stop();
  // staff without two-step sign-in: the password alone gives no moderator's powers in the game
  const s = await accountSetup({}, { moderation: { staffTwoStep: true } });
  const mod = await user(s.mm.port, "mmtest_hd");
  const other = await user(s.mm.port, "mmtest_he");
  s.store.mod.setRole(mod.auth.player.id, "moderator", "test");
  const no = await mod.refused({ t: "mod_lookup", name: "mmtest_he" });
  assert.match(no.message, /staff powers need two-step sign-in/);
  assert.match((await mod.refused({ t: "mod_mute", name: "mmtest_he", reason: "x" })).message, /staff powers need two-step sign-in/);
  assert.match((await other.refused({ t: "mod_lookup", name: "mmtest_hd" })).message, /only a moderator/);  // a player reads as before
  mod.send({ t: "report_player", name: "mmtest_he", reason: "test" });  // what every player may do still works
  assert.equal((await mod.next("report_filed")).t, "report_filed");
  // with an authenticator, signed in through the browser: the powers are there
  const app = authenticator(s, mod.auth.player.id);
  const game = new Client(s.mm.port);
  await game.open();
  const asked = await game.ask({ t: "browser_login" }, "browser_login");
  const b = s.browser();
  await b.signIn("mmtest_hd");
  await b.post("/login/step", { code: app.code() });
  assert.equal((await b.post("/link/confirm", { code: asked.code }, "/link")).location, "/link?done=linked");
  await game.next("auth");
  assert.equal((await game.ask({ t: "mod_lookup", name: "mmtest_he" }, "mod_lookup")).t, "mod_lookup");
  game.close(), mod.close(), other.close();
  await s.stop();
  // the switch is off unless the settings say so (the game's own sign-in through the browser has to exist first)
  assert.equal(DEFAULTS.moderation.staffTwoStep, false);
});

test("forms and cookies: nothing a browser sends is written into a page as it came; a session ended meanwhile does nothing", async () => {
  const t = await accountSetup();
  (await user(t.mm.port, "mmtest_hf")).close();
  const id = t.store.playerByName("mmtest_hf").id;
  // a planted form-token cookie with markup after a real token: not taken, not echoed
  const b = t.browser();
  const real = csrfIn((await b.get("/login")).text);
  const planted = `${real}."><meta http-equiv="refresh" content="0;url=https://evil.example/">`;
  const answer = await fetch(`${t.base}/login`, { headers: { cookie: `mm_account_pre=${planted}` }, redirect: "manual" });
  const html = await answer.text();
  assert.ok(!html.includes("evil.example"));
  assert.notEqual(csrfIn(html), real);
  assert.match(csrfIn(html), /^[\w-]{24}\.[\w-]{43}$/);
  // a token of the right length in other letters is "expired", not an error of ours
  const odd = await b.raw("POST", "/login", { csrf: "é".repeat(real.length), name: "mmtest_hf", password: PW });
  assert.equal(odd.status, 403);
  await b.signIn("mmtest_hf");
  const page = await b.get("/recovery-codes");
  assert.equal((await b.raw("POST", "/recovery-codes", { csrf: "ü".repeat(csrfIn(page.text).length) })).status, 403);
  // a request whose body is held back until the owner has signed out everywhere: it finds no session
  const body = new URLSearchParams({ csrf: csrfIn(page.text) }).toString();
  const cookie = [...b.jar].map(([k, v]) => `${k}=${v}`).join("; ");
  const socket = net.connect(t.web.port, "127.0.0.1");
  let got = "";
  socket.on("data", (d) => { got += d; });
  await new Promise((resolve) => socket.once("connect", resolve));
  socket.write(`POST /recovery-codes HTTP/1.1\r\nHost: 127.0.0.1:${t.web.port}\r\nOrigin: ${t.base}\r\nCookie: ${cookie}\r\nContent-Type: application/x-www-form-urlencoded\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n`);
  await sleep(100);
  const owner = t.browser();
  await owner.signIn("mmtest_hf");
  await owner.post("/sessions/end-all", {}, "/sessions");
  socket.write(body);
  await sleep(200);
  assert.match(got.split("\r\n")[0], / 401 /);
  assert.equal(t.store.acct.recoveryCodesLeft(id), 0);
  socket.destroy();
  // new recovery codes end the account's other sign-ins, as every sensitive change does
  const game = new Client(t.mm.port);
  await game.open();
  await game.ask({ t: "login", name: "mmtest_hf", password: PW }, "auth");
  const elsewhere = t.browser();
  await elsewhere.signIn("mmtest_hf");
  await owner.signIn("mmtest_hf");
  assert.equal((await owner.post("/recovery-codes", {}, "/recovery-codes")).status, 200);
  assert.equal((await game.next("signed_out")).reason, "the account's recovery codes were replaced");
  assert.equal((await elsewhere.get("/")).location, "/login");
  assert.equal((await owner.get("/")).status, 200);
  // pages whose own address is https: the cookie is Secure and bound to the host, whatever the proxy says
  t.web.config.origin = "https://account.example.net";
  assert.equal(t.web.secure({ socket: {}, headers: {} }), true);
  assert.equal(t.web.cookieName({ socket: {}, headers: {} }, "mm_account"), "__Host-mm_account");
  await t.stop();
});

test("mail: a link that is not mailed replaces none that was; one mailbox, one address and one account get only so many", async () => {
  const t = await mailSetup();
  const ids = [];
  for (const name of ["mmtest_ma", "mmtest_mb", "mmtest_mc"]) {
    const c = await user(t.mm.port, name);
    ids.push(c.auth.player.id);
    c.close();
  }
  withEmail(t, ids[0], "ma@example.net");
  const stranger = t.browser();
  const ask = async (name) => {
    t.web.loginLimit.clear("127.0.0.1");
    assert.equal((await stranger.post("/recover/mail", { name }, "/recover")).location, "/recover?done=mailed");
    await t.settle();
  };
  // three links an hour for an account; asking again sends none, and the last mailed link goes on working
  for (let i = 0; i < 3; i += 1) await ask("mmtest_ma");
  assert.equal(t.sent.length, 3);
  const last = t.links("/reset").at(-1);
  for (let i = 0; i < 3; i += 1) await ask("mmtest_ma");
  assert.equal(t.sent.length, 3);
  assert.equal((await t.browser().get(last)).status, 200);
  // the link dies with a password change made another way
  const owner = t.browser();
  await owner.signIn("mmtest_ma");
  assert.equal((await owner.post("/password", { current: PW, password: NEW, again: NEW }, "/password")).location, "/?done=password");
  assert.equal((await t.browser().get(last)).status, 404);
  await t.settle();
  assert.match(t.sent.at(-1).subject, /the password of the account was changed/);  // notices have a budget of their own
  // a reset is for a browser that is signed out: signed in (as anyone), the link says so and is not used up
  t.clock.advance(61 * 60_000);
  await ask("mmtest_ma");
  const link = t.links("/reset").at(-1);
  const busy = t.browser();
  await busy.signIn("mmtest_mb");
  const told = await busy.get(link);
  assert.equal(told.status, 409);
  assert.match(told.text, /This browser is signed in as <b>mmtest_mb<\/b>\. Sign out/);
  const page = await t.browser().get(link);
  assert.equal(page.status, 200);
  // the confirmation goes to an address nobody has confirmed: it names no account (a name is a player's own words)
  t.sent.length = 0;
  const b = t.browser();
  await b.signIn("mmtest_mb");
  assert.equal((await b.post("/email", { address: "victim@example.net" }, "/email")).location, "/email?done=emailsent");
  await t.settle();
  assert.equal(t.sent.length, 1);
  assert.ok(!t.sent[0].text.includes("mmtest_mb"));
  assert.match(t.sent[0].text, /^Hello,\n\nthis address was added to a SWGB Remastered account\./);
  // one mailbox gets five links an hour, whoever asks; past that the page says nothing was sent, and nothing changed
  const c = t.browser();
  await c.signIn("mmtest_mc");
  for (let i = 0; i < 3; i += 1) assert.equal((await c.post(i ? "/email/resend" : "/email", { address: "victim@example.net" }, "/email")).location, "/email?done=emailsent");
  await t.settle();
  assert.equal(t.sent.length, 4);
  assert.equal((await b.post("/email/resend", {}, "/email")).location, "/email?done=emailsent");
  const over = await b.post("/email", { address: "victim@example.net" }, "/email");
  assert.equal(over.location, "/email?done=mailbusy");
  assert.match((await b.get(over.location)).text, /none was sent and nothing was changed/);
  await t.settle();
  assert.equal(t.sent.length, 5);
  const other = await c.post("/email", { address: "elsewhere@example.net" }, "/email");  // (this account's own three are used up)
  assert.equal(other.location, "/email?done=mailbusy");
  assert.equal(t.store.acct.email(ids[2]).address, "victim@example.net");
  // a change of the address ends the account's other sign-ins
  t.clock.advance(61 * 60_000);
  const second = t.browser();
  await second.signIn("mmtest_mb");
  await b.post("/confirm", { password: PW, next: "/email" }, "/confirm?next=%2Femail");
  assert.equal((await b.post("/email", { address: "mb@example.net" }, "/email")).location, "/email?done=emailsent");
  assert.equal((await second.get("/")).location, "/login");
  assert.equal((await b.get("/")).status, 200);
  await t.stop();
  // a mail service needs pages at an https address (or this machine): the links carry secrets
  const config = (origin) => merge(DEFAULTS, { account: { origin, mail: { host: "smtp.example.net", from: "accounts@example.net" } } });
  assert.throws(() => validate(config("http://account.example.net")), /needs an https account\.origin/);
  validate(config("https://account.example.net"));
  validate(config("http://localhost:4321"));
});

test("mail notices name what happened: a passkey is a passkey, an authenticator app an authenticator app", async () => {
  const t = await mailSetup();
  const game = await user(t.mm.port, "mmtest_md");
  const id = game.auth.player.id;
  withEmail(t, id, "md@example.net");
  const b = t.browser();
  await b.signIn("mmtest_md");
  await b.post("/two-step/authenticator/start", {}, "/two-step");
  const key = (await b.get("/two-step")).text.match(/<code class="key">([A-Z2-7 ]+)<\/code>/)[1];
  const on = await b.post("/two-step/authenticator/confirm", { code: codeAt(base32Decode(key), stepOf(t.clock.now())) }, "/two-step");
  assert.equal(on.location, "/recovery-codes/new");
  await t.settle();
  assert.deepEqual(t.sent.map((m) => m.subject), ["Your SWGB Remastered account: an authenticator app was added to the account"]);
  // and removing it says so too
  assert.equal((await b.post("/two-step/authenticator/remove", {}, "/two-step")).location, "/two-step?done=totpoff");
  await t.settle();
  assert.equal(t.sent.at(-1).subject, "Your SWGB Remastered account: the authenticator app was removed from the account");
  game.close();
  await t.stop();
});

test("deleting an account cannot rewrite other people's records, whatever its name is", async () => {
  const t = await accountSetup();
  const db = t.store.db;
  const now = t.clock.now();
  const names = ["false", "the", "120", "operator"].map((n) => `mmtest_${n}`);
  const plain = await user(t.mm.port, "mmtest_plain");
  const pid = plain.auth.player.id;
  // (names of only three letters are not all allowed by the rules; these rows are written as an older database could hold them)
  const ids = {};
  for (const name of ["false", "the", "120", "operator"]) {
    ids[name] = Number(db.prepare("INSERT INTO players (name, pw_salt, pw_hash, created_at) VALUES (?, 'aa', 'bb', 1)").run(name).lastInsertRowid);
  }
  void names;
  // records about other people, written by other people
  const ban = t.store.mod.addBan({ playerId: pid, reason: "cheating in the ladder for the third time, 120 games", by: "operator", endsAt: now + 1000, now });
  t.store.mod.audit({ actor: "operator", action: "ban", targetId: pid, target: "mmtest_plain", detail: { held: false, days: 120, note: "the usual" }, now });
  t.store.mod.audit({ actor: "player", action: "account_deleted", targetId: 999, target: "Deleted player", detail: { held: false }, now });
  db.prepare("INSERT INTO player_roles (player_id, role, set_at, set_by) VALUES (?, 'moderator', ?, 'operator')").run(pid, now);
  // a match that an account named like the record's own words played: its details are the other player's too
  ids.winners = Number(db.prepare("INSERT INTO players (name, pw_salt, pw_hash, created_at) VALUES ('winners', 'aa', 'bb', 1)").run().lastInsertRowid);
  t.store.createMatch({ id: "m-w-1", kind: "ranked", queueId: "1v1", pool: "solo", mapId: "test", ranked: true, players: [{ playerId: ids.winners, slot: 1, team: 1 }, { playerId: pid, slot: 2, team: 2 }] });
  const detail = { reports: { 1: { winners: [2], resigned: 1, places: null }, 2: { winners: [2], resigned: null, places: null } }, timedOut: false, winners: [2], ai: [{ name: "winners", civ: "the", difficulty: "false" }] };
  t.store.recordResult("m-w-1", { winnerSlots: [2], detail });
  t.store.mod.audit({ actor: "operator", action: "note", targetId: ids.winners, target: "winners", detail: { winners: "said by winners", list: ["winners"] }, now });
  const kept = () => JSON.stringify([db.prepare("SELECT * FROM bans").all(), db.prepare("SELECT * FROM audit_log WHERE target_id IN (?, 999)").all(pid), db.prepare("SELECT * FROM player_roles").all()]);
  const before = kept();
  for (const name of ["false", "the", "120", "operator"]) {
    assert.equal(t.mm.accounts.deleteAccount(ids[name]).held, false);
    // the audit list still reads (JSON was never touched as text), and says what it said
    const log = t.store.mod.auditLog({ limit: 50 });
    assert.deepEqual(log.find((r) => r.action === "ban").detail, { held: false, days: 120, note: "the usual" });
    assert.equal(log.filter((r) => r.action === "account_deleted").every((r) => r.detail.held === false), true);
  }
  t.mm.accounts.deleteAccount(ids.winners);
  assert.equal(db.prepare("SELECT detail FROM matches WHERE id = 'm-w-1'").get().detail, JSON.stringify(detail));
  // in the log about the account itself the words change, the keys do not
  assert.deepEqual(t.store.mod.auditLog({ limit: 50 }).find((r) => r.action === "note").detail, { winners: "said by Deleted player", list: ["Deleted player"] });
  const rows = (table) => db.prepare(`SELECT * FROM ${table}`).all();
  assert.equal(rows("bans").find((r) => r.id === ban).reason, "cheating in the ladder for the third time, 120 games");
  assert.equal(rows("bans").find((r) => r.id === ban).by_name, "operator");  // the service's own name is not a player's to take away
  assert.equal(rows("player_roles")[0].set_by, "operator");
  assert.equal(kept(), before);
  // a row that cannot be read does not take the list with it
  db.prepare("UPDATE audit_log SET detail = '{broken' WHERE target_id = 999").run();
  assert.deepEqual(t.store.mod.auditLog({ limit: 50 }).find((r) => r.target === "Deleted player" && r.detail?.unreadable).detail, { unreadable: true });
  plain.close();
  await t.stop();
});

test("deleting an account in the middle of a match: the match ends for the other player, nothing of the account comes back", async () => {
  const told = [];
  const { mm, store } = await service({ discord: { matchCompleted: (m) => told.push(m), start: () => {}, stop: () => {} } });
  const gone = await user(mm.port, "mmtest_ga");
  const stays = await user(mm.port, "mmtest_gb");
  const id = gone.auth.player.id;
  const match = await playRanked(gone, stays);
  assert.deepEqual(mm.accounts.deleteAccount(id), { name: "mmtest_ga", stone: `Deleted player ${id}`, held: false });
  stays.send({ t: "result", match: match.id, winners: [2] });
  await sleep(300);
  assert.notEqual(store.db.prepare("SELECT status FROM matches WHERE id = ?").get(match.id).status, "playing");
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM ratings WHERE player_id = ?").get(id).n, 0);
  for (const pool of store.db.prepare("SELECT DISTINCT pool FROM ratings").all().map((r) => r.pool))
    try {
      assert.ok(store.leaderboard(pool, 50).every((r) => !r.name.startsWith("Deleted player")));
    } catch (error) {
      assert.match(error.message, /no such leaderboard/);
    }
  // what is said about the match afterwards does not say the old name
  assert.ok(!JSON.stringify(told).includes("mmtest_ga"));
  assert.ok(!JSON.stringify(store.history(stays.auth.player.id)).includes("mmtest_ga"));
  assert.ok(!JSON.stringify(store.db.prepare("SELECT * FROM matches").all()).includes("mmtest_ga"));
  stays.close();
  await mm.stop();
});
