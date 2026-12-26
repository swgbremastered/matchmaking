// Email for lost passwords, the data download, and the deletion of an account, over real HTTP and the game's protocol
// on 127.0.0.1. Mail goes to a list in the test, never to a mail service.
// Test accounts: mmtest_* with test-only passwords; addresses at example.net (a name reserved for examples).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { Store } from "../src/store.mjs";
import { Client, login, user } from "./helpers.mjs";
import { PW, accountSetup, authenticator } from "./account-helpers.mjs";

const NEW = "new-test-only-pw";
const DAY = 86_400_000;

// The account pages with a mail service that only collects: t.sent, t.link(kind) (the newest link of that kind).
async function mailSetup(config = {}, options = {}) {
  const t = await accountSetup({ passkeys: true, ...config }, options);
  t.sent = [];
  t.web.mailer = { send: async (m) => void t.sent.push(m) };
  t.settle = () => sleep(20);  // a message leaves after the page has answered
  t.link = (path) => {
    const all = t.sent.flatMap((m) => m.text.match(new RegExp(`${t.base}${path}\\?t=[\\w-]+`, "g")) ?? []);
    return all.at(-1)?.slice(t.base.length) ?? null;
  };
  return t;
}

const linkForm = (html) => ({ csrf: html.match(/name="csrf" value="([^"]+)"/)[1], t: html.match(/name="t" value="([^"]+)"/)[1] });

test("email: an address counts once its owner confirmed it; a reset link sets a new password, once, for half an hour", async () => {
  const t = await mailSetup();
  const game = await user(t.mm.port, "mmtest_ea");
  const other = await user(t.mm.port, "mmtest_eb");
  const id = game.auth.player.id;
  const b = t.browser();
  await b.signIn("mmtest_ea");
  assert.match((await b.get("/email")).text, /No address yet/);
  // adding one asks for a fresh sign-in
  t.clock.advance(11 * 60_000);
  assert.equal((await b.post("/email", { address: "ea@example.net" }, "/email")).location, "/confirm?next=%2Femail");
  await b.post("/confirm", { password: PW, next: "/email" }, "/confirm?next=%2Femail");
  assert.equal((await b.post("/email", { address: "not an address" }, "/email")).status, 400);
  assert.equal((await b.post("/email", { address: "ea@example.net\r\nBcc: x@example.org" }, "/email")).status, 400);
  assert.equal((await b.post("/email", { address: "ea@example.net" }, "/email")).location, "/email?done=emailsent");
  await t.settle();
  assert.equal(t.sent.length, 1);
  assert.equal(t.sent[0].to, "ea@example.net");
  assert.match(t.sent[0].subject, /^Confirm your email address for SWGB Remastered$/);
  assert.match((await b.get("/email")).text, /<b>ea@example\.net<\/b>: not confirmed yet/);
  // not confirmed: no reset link goes to it
  const stranger = t.browser();
  const asked = await stranger.post("/recover/mail", { name: "mmtest_ea" }, "/recover");
  assert.equal(asked.location, "/recover?done=mailed");
  await t.settle();
  assert.equal(t.sent.length, 1);
  // the link: opening it uses nothing up (a mail service may open it first); sending its form confirms
  const confirm = t.link("/email/confirm");
  const opened = await stranger.get(confirm);
  assert.match(opened.text, /Use <b>ea@example\.net<\/b> for the account <b>mmtest_ea<\/b>\?/);
  await stranger.get(confirm);
  assert.equal(t.store.acct.email(id).confirmed, false);
  assert.equal((await stranger.raw("POST", "/email/confirm", { ...linkForm(opened.text), csrf: "wrong" })).status, 403);
  assert.equal((await stranger.raw("POST", "/email/confirm", linkForm(opened.text))).location, "/login?done=confirmed");
  assert.equal(t.store.acct.email(id).confirmed, true);
  assert.equal((await stranger.get(confirm)).status, 404);  // once
  assert.match((await b.get("/")).text, /ea@example\.net\./);
  // "send me a link": the same answer for an account with an address, without one, and for no account
  const answers = [];
  for (const name of ["mmtest_ea", "mmtest_eb", "mmtest_nobody"]) {
    const r = await stranger.post("/recover/mail", { name }, "/recover");
    assert.equal(r.location, "/recover?done=mailed");
    answers.push((await stranger.get(r.location)).text.replace(/name="csrf" value="[^"]+"/g, ""));
  }
  assert.equal(answers[0], answers[1]);
  assert.equal(answers[0], answers[2]);
  assert.match(answers[0], /If that account has a confirmed email address, a link is on its way to it/);
  await t.settle();
  assert.equal(t.sent.length, 2);
  assert.equal(t.sent[1].to, "ea@example.net");
  assert.match(t.sent[1].text, /If the account has two-step sign-in, that is still asked for/);
  // the link asks for the new password; a wrong one keeps the link good
  const reset = t.link("/reset");
  const page = await stranger.get(reset);
  assert.match(page.text, /For the account <b>mmtest_ea<\/b>/);
  const f = linkForm(page.text);
  assert.equal((await stranger.raw("POST", "/reset", { ...f, password: NEW, again: "something else" })).status, 400);
  assert.equal((await stranger.raw("POST", "/reset", { ...f, password: "short", again: "short" })).status, 400);
  assert.equal(t.store.verifyPassword("mmtest_ea", PW), id);
  const done = await stranger.raw("POST", "/reset", { ...f, password: NEW, again: NEW });
  assert.equal(done.location, "/?done=reset");
  assert.equal(t.store.verifyPassword("mmtest_ea", NEW), id);
  assert.match((await stranger.get("/sessions")).text, /email link/);
  // every other sign-in ended, the game's too; a notice went to the address
  assert.equal((await b.get("/")).location, "/login");
  assert.equal((await game.next("signed_out")).t, "signed_out");
  await t.settle();
  assert.match(t.sent.at(-1).subject, /the password of the account was changed/);
  // the link worked once
  assert.equal((await t.browser().get(reset)).status, 404);
  assert.equal((await t.browser().raw("POST", "/reset", { ...f, password: PW, again: PW })).status, 403);  // (another browser: not its form)
  const replay = t.browser();
  const rf = linkForm((await replay.get("/recover")).text.replace("</form>", '<input name="t" value="x"></form>'));
  assert.equal((await replay.raw("POST", "/reset", { csrf: rf.csrf, t: f.t, password: PW, again: PW })).status, 404);
  assert.equal(t.store.verifyPassword("mmtest_ea", NEW), id);
  // a link is good for half an hour, and a newer one replaces an older
  t.clock.advance(61 * 60_000);
  await stranger.post("/logout", {}, "/");
  await stranger.post("/recover/mail", { name: "mmtest_ea" }, "/recover");
  await t.settle();
  const first = t.link("/reset");
  await stranger.post("/recover/mail", { name: "MMTEST_EA" }, "/recover");
  await t.settle();
  const second = t.link("/reset");
  assert.notEqual(first, second);
  assert.equal((await stranger.get(first)).status, 404);
  assert.equal((await stranger.get(second)).status, 200);
  t.clock.advance(30 * 60_000 + 1);
  assert.equal((await stranger.get(second)).status, 404);
  // three links an hour for one account; the page says the same either way
  const before = t.sent.length;
  for (let i = 0; i < 4; i += 1) {
    t.web.loginLimit.clear("127.0.0.1");
    assert.equal((await stranger.post("/recover/mail", { name: "mmtest_ea" }, "/recover")).location, "/recover?done=mailed");
  }
  await t.settle();
  assert.equal(t.sent.length - before, 1);  // two were sent within this hour already
  other.close();
  await t.stop();
});

test("email: a reset link is the password only (two-step sign-in is still asked for); changing or removing the address", async () => {
  const t = await mailSetup();
  const game = await user(t.mm.port, "mmtest_ec");
  const id = game.auth.player.id;
  t.store.acct.setEmail(id, "ec@example.net", t.clock.now());
  t.store.acct.confirmEmail(id, "ec@example.net", t.clock.now());
  const app = authenticator(t, id);
  const lost = t.browser();
  await lost.post("/recover/mail", { name: "mmtest_ec" }, "/recover");
  await t.settle();
  const page = await lost.get(t.link("/reset"));
  const half = await lost.raw("POST", "/reset", { ...linkForm(page.text), password: NEW, again: NEW });
  assert.equal(half.location, "/login/step");
  assert.equal(lost.jar.has("mm_account"), false);
  assert.equal(t.store.verifyPassword("mmtest_ec", PW), id);  // not yet
  assert.equal((await lost.post("/login/step", { code: "000000" })).status, 401);
  assert.equal(t.store.verifyPassword("mmtest_ec", PW), id);
  assert.equal((await lost.post("/login/step", { code: app.code() })).location, "/?done=reset");
  assert.equal(t.store.verifyPassword("mmtest_ec", NEW), id);
  assert.equal(t.mm.accounts.protection(id).totp, true);
  assert.match((await lost.get("/sessions")).text, /email link, password and authenticator code/);
  // a new address: the old one is told, links for the old one stop working, the new one must be confirmed
  await lost.post("/logout", {}, "/");
  const again = t.browser();
  await again.post("/recover/mail", { name: "mmtest_ec" }, "/recover");
  await t.settle();
  const old = t.link("/reset");
  const b = t.browser();
  await b.signIn("mmtest_ec", NEW);
  await b.post("/login/step", { code: app.code() });
  t.sent.length = 0;
  assert.equal((await b.post("/email", { address: "new@example.net" }, "/email")).location, "/email?done=emailsent");
  await t.settle();
  assert.deepEqual(t.sent.map((m) => m.to).sort(), ["ec@example.net", "new@example.net"]);
  assert.match(t.sent.find((m) => m.to === "ec@example.net").subject, /the email address of the account was changed/);
  assert.equal((await again.get(old)).status, 404);
  assert.equal(t.store.acct.email(id).confirmed, false);
  // confirmed in the browser that is signed in: back to the email page
  const opened = await b.get(t.link("/email/confirm"));
  assert.equal((await b.raw("POST", "/email/confirm", linkForm(opened.text))).location, "/email?done=emailon");
  // removed: the address is told once more, then no more mail goes to it
  t.sent.length = 0;
  assert.equal((await b.post("/email/remove", {}, "/email")).location, "/email?done=emailoff");
  assert.equal(t.store.acct.email(id), null);
  await again.post("/recover/mail", { name: "mmtest_ec" }, "/recover");
  await t.settle();
  assert.deepEqual(t.sent.map((m) => [m.to, m.subject]), [["new@example.net", "Your SWGB Remastered account: the email address of the account was removed"]]);
  await t.stop();
  // a server without a mail service offers none of it
  const bare = await accountSetup();
  const g = await user(bare.mm.port, "mmtest_ed");
  const bb = bare.browser();
  assert.ok(!(await bb.get("/recover")).text.includes("Or by email"));
  assert.equal((await bb.post("/recover/mail", { name: "mmtest_ed" }, "/recover")).status, 404);
  await bb.signIn("mmtest_ed");
  assert.match((await bb.get("/email")).text, /Email is not set up on this server/);
  assert.equal((await bb.post("/email", { address: "ed@example.net" }, "/email")).status, 400);
  g.close();
  await bare.stop();
});

test("your data: the download has what is kept about the account and none of its secrets", async () => {
  const t = await mailSetup();
  const game = await user(t.mm.port, "mmtest_fa");
  const friend = await user(t.mm.port, "mmtest_fb");
  const id = game.auth.player.id;
  t.store.acct.setEmail(id, "fa@example.net", t.clock.now());
  t.store.db.prepare("INSERT INTO friends (player_id, friend_id, state, created_at) VALUES (?, ?, 'accepted', 1), (?, ?, 'accepted', 1)").run(id, friend.auth.player.id, friend.auth.player.id, id);
  t.store.addDirectMessage(friend.auth.player.id, id, "see you on the ladder");
  t.store.createMatch({ id: "m-fa-1", kind: "ranked", queueId: "1v1", pool: "solo", mapId: "test", ranked: true, players: [{ playerId: id, slot: 1, team: 1 }, { playerId: friend.auth.player.id, slot: 2, team: 2 }] });
  t.store.recordResult("m-fa-1", { winnerSlots: [1] });
  t.store.mod.addReport({ reporterId: id, targetId: friend.auth.player.id, reason: "test report", now: t.clock.now() });
  const b = t.browser();
  await b.signIn("mmtest_fa");
  assert.match((await b.get("/data")).text, /Download my data/);
  t.clock.advance(11 * 60_000);
  assert.equal((await b.post("/data/download", {}, "/data")).location, "/confirm?next=%2Fdata");
  await b.post("/confirm", { password: PW, next: "/data" }, "/confirm?next=%2Fdata");
  const file = await b.post("/data/download", {}, "/data");
  assert.equal(file.status, 200);
  assert.match(file.headers.get("content-type"), /^application\/json/);
  assert.equal(file.headers.get("content-disposition"), 'attachment; filename="mmtest_fa-account-data.json"');
  const data = JSON.parse(file.text);
  assert.equal(data.account.name, "mmtest_fa");
  assert.equal(data.account.lastAddress.address, "127.0.0.1");
  assert.equal(data.email.address, "fa@example.net");
  assert.equal(data.matches[0].id, "m-fa-1");
  assert.equal(data.matches[0].outcome, "win");
  assert.ok(data.ratings.some((r) => r.pool === "solo" && r.wins === 1));
  assert.deepEqual(data.friends.map((f) => f.name), ["mmtest_fb", "mmtest_fb"]);
  assert.deepEqual(data.messages.map((m) => [m.from, m.to, m.text]), [["mmtest_fb", "mmtest_fa", "see you on the ladder"]]);
  assert.equal(data.moderation.reportsYouFiled[0].about, "mmtest_fb");
  assert.equal(data.signIn.browsers.length, 1);
  assert.equal(data.signIn.games.length, 1);
  // none of the secrets, whatever their column
  const row = t.store.db.prepare("SELECT pw_salt, pw_hash FROM players WHERE id = ?").get(id);
  const secrets = [row.pw_salt, row.pw_hash, ...t.store.db.prepare("SELECT token_hash FROM web_sessions UNION SELECT token_hash FROM sessions UNION SELECT token_hash FROM game_session_info").all().map((r) => r.token_hash)];
  for (const secret of secrets) assert.ok(!file.text.includes(secret));
  // not for someone who is not signed in
  assert.equal((await t.browser().raw("POST", "/data/download", {})).status, 401);
  friend.close();
  await t.stop();
});

// Every value of every table, as text.
function everything(db) {
  const out = [];
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all())
    for (const row of db.prepare(`SELECT * FROM "${name}"`).all())
      for (const [column, value] of Object.entries(row))
        if (value !== null) out.push([`${name}.${column}`, value instanceof Uint8Array ? Buffer.from(value).toString("latin1") : String(value)]);
  return out;
}

test("deleting an account: its own data and its name in the records go; games stay for the others; what others wrote about others stays", async () => {
  const t = await mailSetup();
  const gone = await user(t.mm.port, "mmtest_Zaphod");
  const stays = await user(t.mm.port, "mmtest_ha");
  const id = gone.auth.player.id;
  const sid = stays.auth.player.id;
  const db = t.store.db;
  const ADDRESS = "203.0.113.99";
  const now = t.clock.now();
  // everything an account can have
  t.store.acct.setEmail(id, "zaphod@example.net", now);
  t.store.acct.confirmEmail(id, "zaphod@example.net", now);
  const b = t.browser();
  await b.signIn("mmtest_Zaphod");
  const app = authenticator(t, id);
  t.store.acct.newRecoveryCodes(id, now);
  db.prepare("INSERT INTO passkeys (player_id, credential_id, public_key, counter, name, created_at) VALUES (?, 'cred-zaphod', x'0102', 0, 'Zaphod laptop', ?)").run(id, now);
  db.prepare("INSERT INTO passkey_users (player_id, handle) VALUES (?, 'handle-z')").run(id);
  db.prepare("INSERT INTO friends (player_id, friend_id, state, created_at) VALUES (?, ?, 'accepted', 1), (?, ?, 'accepted', 1)").run(id, sid, sid, id);
  t.store.addDirectMessage(id, sid, "hello from Zaphod");
  t.store.addDirectMessage(sid, id, "hello mmtest_Zaphod");
  t.store.createMatch({ id: "m-z-1", kind: "ranked", queueId: "1v1", pool: "solo", mapId: "test", ranked: true, players: [{ playerId: id, slot: 1, team: 1 }, { playerId: sid, slot: 2, team: 2 }] });
  const detail = { reports: { 1: { winners: [1], resigned: null, places: null }, 2: { winners: [1], resigned: null, places: null } }, timedOut: false, winners: [1] };
  t.store.recordResult("m-z-1", { winnerSlots: [1], detail });
  db.prepare("INSERT INTO replays (match_id, uploader_id, size, data, at) VALUES ('m-z-1', ?, 3, x'010203', ?)").run(id, now);
  t.store.mod.addReport({ reporterId: sid, targetId: id, reason: "mmtest_Zaphod left early", now });
  t.store.mod.addReport({ reporterId: id, targetId: sid, reason: "reported by mmtest_zaphod: spam", now });
  t.store.mod.addMute({ playerId: id, reason: "spam", by: "mmtest_ha", now });
  t.store.mod.addMute({ playerId: sid, reason: "argued with mmtest_Zaphod", by: "mmtest_Zaphod", now });
  const old = t.store.mod.addBan({ playerId: id, reason: "old ban", endsAt: now - 1, by: "mmtest_ha", now: now - DAY });
  t.store.mod.audit({ actor: "mmtest_ha", action: "mute", targetId: id, target: "mmtest_Zaphod", detail: { reason: "spam", ip: ADDRESS }, now });
  t.store.mod.audit({ actorId: id, actor: "mmtest_Zaphod", action: "note", targetId: sid, target: "mmtest_ha", detail: { text: "by MMTEST_ZAPHOD" }, now });
  db.prepare("INSERT INTO player_roles (player_id, role, set_at, set_by) VALUES (?, 'moderator', ?, 'mmtest_Zaphod')").run(sid, now);
  // what other people wrote about other accounts or about an address: theirs, and not searched
  const theirs = t.store.mod.addBan({ ip: "198.51.100.7", reason: "the address mmtest_Zaphod played from", by: "operator", now });
  t.store.mod.audit({ actor: "operator", action: "note", targetId: sid, target: "mmtest_ha", detail: { text: "smurf of mmtest_Zaphod?" }, now });
  db.prepare("INSERT INTO season_records (season, player_id, pool, rating, peak, wins, losses, rank) VALUES ('2026-4', ?, 'solo', 1016, 1016, 1, 0, 1)").run(id);
  db.prepare(`INSERT INTO tournaments (id, name, format, status, created_by, created_at, registration_ends_at, max_players, maps, no_show_ms)
    VALUES ('t-open', 'mmtest_Zaphod cup', 'single', 'registration', 'mmtest_Zaphod', ?, ?, 8, '[]', 1), ('t-run', 'Winter cup', 'single', 'running', 'mmtest_ha', ?, ?, 8, '[]', 1)`).run(now, now, now, now);
  db.prepare("UPDATE tournaments SET started_at = ? WHERE id = 't-run'").run(now);
  db.prepare("INSERT INTO tournament_players (tournament_id, player_id, rating, registered_at) VALUES ('t-open', ?, 1000, ?), ('t-run', ?, 1000, ?)").run(id, now, id, now);
  for (const table of ["player_addresses", "web_sessions", "game_session_info"]) db.prepare(`UPDATE ${table} SET ip = ? WHERE player_id = ?`).run(ADDRESS, id);
  const name = /mmtest_zaphod/i;
  assert.ok(everything(db).filter(([, v]) => name.test(v)).length > 10);
  // a party, to be left
  await gone.ask({ t: "friends" }, "friends");
  // the page: says what goes and what stays; a fresh sign-in; the name typed
  const page = await b.get("/delete");
  assert.match(page.text, /This cannot be undone/);
  assert.match(page.text, /stays reserved for 90 days/);
  assert.ok(!page.text.includes("This account is banned"));
  assert.equal((await b.post("/delete", { name: "mmtest_ha" }, "/delete")).status, 400);
  assert.equal(t.store.playerByName("mmtest_Zaphod").id, id);
  t.clock.advance(11 * 60_000);
  assert.equal((await b.post("/delete", { name: "mmtest_Zaphod" }, "/")).location, "/confirm?next=%2Fdelete");
  assert.equal((await b.get("/delete")).location, "/confirm?next=%2Fdelete");
  await b.post("/confirm", { password: PW, code: "", next: "/delete" }, "/confirm?next=%2Fdelete");
  assert.equal((await b.get("/delete")).location, "/confirm?next=%2Fdelete");  // the password alone does not confirm: this account has an authenticator
  assert.equal((await b.post("/confirm", { password: PW, code: app.code(), next: "/delete" }, "/confirm?next=%2Fdelete")).location, "/delete");
  t.sent.length = 0;
  const done = await b.post("/delete", { name: "MMTEST_ZAPHOD " }, "/delete");
  assert.equal(done.location, "/login?done=deleted");
  assert.match((await b.get("/login?done=deleted")).text, /The account is deleted\./);
  assert.equal((await b.get("/")).location, "/login");
  // the game was signed out and closed
  assert.equal((await gone.next("signed_out")).reason, "the account was deleted");
  await gone.closed;
  // a last message to the address, which is then no longer kept
  await t.settle();
  assert.deepEqual(t.sent.map((m) => [m.to, m.subject]), [["zaphod@example.net", "Your SWGB Remastered account was deleted"]]);
  // nothing in the database says the name, the address or the email address any more, in any column of any table
  // Nothing of the account's own says the name, the address or the email address any more, in any column of any
  // table. What is left are the two things other people wrote about someone or something else.
  const left = everything(db).filter(([, v]) => name.test(v) || v.includes(ADDRESS) || /zaphod/i.test(v));
  assert.deepEqual(left, [["bans.reason", "the address mmtest_Zaphod played from"], ["audit_log.detail", '{"text":"smurf of mmtest_Zaphod?"}']]);
  assert.equal(db.prepare("SELECT ip FROM bans WHERE id = ?").get(theirs).ip, "198.51.100.7");
  for (const table of ["ratings", "sessions", "game_session_info", "web_sessions", "recovery_codes", "totp", "passkeys", "passkey_users", "emails", "mail_tokens", "mutes", "season_records", "bans", "player_addresses"])
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE player_id = ?`).get(id).n, 0, table);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM friends WHERE player_id = ? OR friend_id = ?").get(id, id).n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM direct_messages").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM replays").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM reports WHERE target_id = ?").get(id).n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM bans WHERE id = ?").get(old).n, 0);
  assert.deepEqual(db.prepare("SELECT tournament_id FROM tournament_players WHERE player_id = ?").all(id).map((r) => r.tournament_id), ["t-run"]);  // a running bracket keeps its place
  // what stays, without the name: the other player's game, their report, what a moderator did
  const history = (await stays.ask({ t: "history" }, "history")).matches;
  assert.deepEqual(history[0].players.map((p) => p.name), [`Deleted player ${id}`, "mmtest_ha"]);
  assert.equal(db.prepare("SELECT reason FROM reports WHERE reporter_id = ?").get(id).reason, "reported by Deleted player: spam");
  assert.deepEqual(db.prepare("SELECT actor, target, detail FROM audit_log WHERE action IN ('mute', 'note') AND actor <> 'operator' ORDER BY id").all().map((r) => ({ ...r })), [
    { actor: "mmtest_ha", target: "Deleted player", detail: '{"reason":"spam","ip":"(removed)"}' },
    { actor: "Deleted player", target: "mmtest_ha", detail: '{"text":"by Deleted player"}' }]);
  assert.equal(db.prepare("SELECT by_name FROM mutes WHERE player_id = ?").get(sid).by_name, "Deleted player");
  assert.equal(db.prepare("SELECT set_by FROM player_roles WHERE player_id = ?").get(sid).set_by, "Deleted player");
  assert.equal(db.prepare("SELECT name, created_by FROM tournaments WHERE id = 't-open'").get().created_by, "Deleted player");
  assert.equal(db.prepare("SELECT detail FROM matches WHERE id = 'm-z-1'").get().detail, JSON.stringify(detail));  // the others' record of the match, as it was
  // the account is nobody now: no log-in (the same words as for any wrong name), no profile, no friend, no reset link
  const c = new Client(t.mm.port);
  await c.open();
  assert.deepEqual(await c.refused({ t: "login", name: "mmtest_Zaphod", password: PW }), { t: "error", re: "login", message: "wrong name or password" });
  assert.deepEqual(await c.refused({ t: "login", name: `Deleted player ${id}`, password: PW }), { t: "error", re: "login", message: "wrong name or password" });
  assert.match((await c.refused({ t: "resume", token: gone.auth.token })).message, /session expired/);
  assert.match((await stays.refused({ t: "profile", name: "mmtest_Zaphod" })).message, /no such player/);
  assert.match((await stays.refused({ t: "profile", name: `Deleted player ${id}` })).message, /no such player/);
  assert.equal((await t.browser().signIn("mmtest_Zaphod")).status, 401);
  // the name is reserved (kept as a hash), and reads as taken, for 90 days
  assert.match((await c.refused({ t: "register", name: "mmtest_zaphod", password: PW })).message, /that name is taken/);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM reserved_names").get().n, 1);
  c.close(), stays.close();
  await t.stop();
});

test("deleting an account: 90 days later the name is free; a banned player's name and address are kept until the ban ends", async (context) => {
  // (the store's own clock is the real one, so the days are moved for it too)
  const t = await mailSetup();
  const gone = await user(t.mm.port, "mmtest_ia");
  const banned = await user(t.mm.port, "mmtest_ib");
  const bid = banned.auth.player.id;
  const db = t.store.db;
  assert.deepEqual(t.mm.accounts.deleteAccount(gone.auth.player.id), { name: "mmtest_ia", stone: `Deleted player ${gone.auth.player.id}`, held: false });
  assert.equal(t.mm.accounts.deleteAccount(gone.auth.player.id), null);  // once
  assert.equal(t.store.data.nameReserved("MMTEST_IA", Date.now()), true);
  assert.equal(t.store.data.nameReserved("mmtest_ia", Date.now() + 90 * DAY + 1), false);
  context.mock.timers.enable({ apis: ["Date"], now: Date.now() + 90 * DAY + 1000 });
  t.clock.advance(90 * DAY + 1000);
  t.mm.sweep();
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM reserved_names").get().n, 0);
  const reborn = await user(t.mm.port, "mmtest_ia");
  assert.notEqual(reborn.auth.player.id, gone.auth.player.id);  // a new account: nothing of the old one comes with it
  assert.deepEqual((await reborn.ask({ t: "history" }, "history")).matches, []);
  reborn.close();
  context.mock.timers.reset();
  // banned for a week, then deleted: the page says what is kept
  t.store.mod.addBan({ playerId: bid, reason: "griefing", endsAt: t.clock.now() + 7 * DAY, by: "test", now: t.clock.now() });
  const b = t.browser();
  await b.signIn("mmtest_ib");
  assert.match((await b.get("/delete")).text, /This account is banned\.<\/b> Its name stays reserved and its last network address is kept until the ban ends/);
  assert.equal((await b.post("/delete", { name: "mmtest_ib" }, "/delete")).location, "/login?done=deleted");
  // the name is gone from the account at once (kept only as a hash); the ban and the address stay
  const row = () => ({ ...db.prepare("SELECT name, deleted_at IS NOT NULL AS deleted FROM players WHERE id = ?").get(bid) });
  assert.deepEqual(row(), { name: `Deleted player ${bid}`, deleted: 1 });
  assert.deepEqual(everything(db).filter(([, v]) => /mmtest_ib/i.test(v)), []);
  assert.equal(db.prepare("SELECT ip FROM player_addresses WHERE player_id = ?").get(bid).ip, "127.0.0.1");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM bans WHERE player_id = ?").get(bid).n, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM ratings WHERE player_id = ?").get(bid).n, 0);  // the rest went
  assert.deepEqual({ ...db.prepare("SELECT until, held_for FROM reserved_names").get() }, { until: Number.MAX_SAFE_INTEGER, held_for: bid });
  // no way around the ban: not the old account, not the old name, not a new account from that address. The
  // newcomer at that address is not told someone else's ban or its reason.
  const c = new Client(t.mm.port);
  await c.open();
  assert.deepEqual(await c.refused({ t: "login", name: "mmtest_ib", password: PW }), { t: "error", re: "login", message: "wrong name or password" });
  for (const name of ["mmtest_ib", "mmtest_ic"])
    assert.deepEqual(await c.refused({ t: "register", name, password: PW }), { t: "error", re: "register", message: "new accounts cannot be made from this network address for now", blocked: true });
  assert.equal(t.store.playerByName("mmtest_ic"), null);
  assert.throws(() => t.store.register("mmtest_ib", PW), /that name is taken/);  // (from any other address)
  // the sweep leaves it alone while the ban runs, however long that is
  t.mm.sweep();
  t.clock.advance(6 * DAY);
  t.mm.sweep();
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM bans WHERE player_id = ?").get(bid).n, 1);
  // staff still see the ban and can lift it, by the old name or the stone's
  const { OPERATOR } = await import("../src/moderation.mjs");
  assert.deepEqual(t.store.mod.activeBans(t.clock.now()).map((x) => x.name), [`Deleted player ${bid}`]);
  assert.throws(() => t.mm.moderation.unban(OPERATOR, { name: "mmtest_nobody" }), /no such player/);
  assert.deepEqual(t.store.data.held("MMTEST_IB"), { id: bid, name: `Deleted player ${bid}` });
  assert.deepEqual(t.store.data.held(`Deleted player ${bid}`), { id: bid, name: `Deleted player ${bid}` });
  assert.equal(t.store.data.held(`Deleted player ${gone.auth.player.id}`), null);
  assert.equal(t.mm.moderation.unban(OPERATOR, { name: "mmtest_ib" }).lifted, 1);
  // the ban has ended (lifted, or run out): the next sweep removes the ban's rows and the address, and the name's
  // 90 days begin
  t.mm.sweep();
  assert.deepEqual(row(), { name: `Deleted player ${bid}`, deleted: 1 });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM player_addresses WHERE player_id = ?").get(bid).n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM bans WHERE player_id = ?").get(bid).n, 0);
  assert.equal(db.prepare("SELECT held_for FROM reserved_names").get().held_for, null);
  assert.equal(t.store.data.held("mmtest_ib"), null);
  c.send({ t: "register", name: "mmtest_ic", password: PW });
  assert.equal((await c.next("auth")).player.name, "mmtest_ic");
  const late = new Client(t.mm.port);
  await late.open();
  assert.match((await late.refused({ t: "register", name: "mmtest_ib", password: PW })).message, /that name is taken/);  // reserved from now, for 90 days
  // a permanent ban holds the name for good, but the address for 90 days only: addresses change hands
  const forever = await user(t.mm.port, "mmtest_id");
  t.store.mod.addBan({ playerId: forever.auth.player.id, reason: "cheating", endsAt: null, by: "test", now: t.clock.now() });
  assert.equal(t.mm.accounts.deleteAccount(forever.auth.player.id).held, true);
  assert.match((await late.refused({ t: "register", name: "mmtest_ie", password: PW })).message, /new accounts cannot be made/);
  t.clock.advance(91 * DAY);
  t.mm.sweep();
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM player_addresses WHERE player_id = ?").get(forever.auth.player.id).n, 0);
  assert.equal(t.store.data.nameReserved("mmtest_id", t.clock.now()), true);
  // an admin is not deleted from the page: the role is the operator's to take away first
  const boss = await user(t.mm.port, "mmtest_if");
  t.store.mod.setRole(boss.auth.player.id, "admin", "test");
  assert.throws(() => t.mm.accounts.deleteAccount(boss.auth.player.id), /an admin account is not deleted here/);
  assert.equal(t.store.playerByName("mmtest_if").id, boss.auth.player.id);
  boss.close();
  c.close(), late.close();
  await t.stop();
});

test("the privacy page is open to everyone and says it is a draft until it has been read; an older database gains what deletion needs", async () => {
  const t = await accountSetup();
  const page = await t.browser().get("/privacy");
  assert.equal(page.status, 200);
  assert.match(page.text, /<b>Draft\.<\/b> This page has not been checked yet/);
  assert.match(page.text, /\[who runs this service: not filled in yet\]/);
  assert.match(page.text, /Backups of the database are kept for 14 days/);
  assert.ok(!page.text.includes("An email address"));  // no mail service here: no word about email
  assert.match((await t.browser().get("/login")).text, /<a href="\/privacy">Privacy<\/a>/);
  await t.stop();
  const named = await mailSetup({ operator: "Example Games <Club>", contact: "privacy@example.net", privacyDraft: false, backupDays: 30 });
  const ready = (await named.browser().get("/privacy")).text;
  assert.ok(!ready.includes("Draft."));
  assert.match(ready, /run by Example Games &lt;Club&gt;\./);
  assert.match(ready, /kept for 30 days/);
  assert.match(ready, /<b>An email address<\/b>, only if you give one/);
  await named.stop();
  // a database from before these tables and columns
  const dir = mkdtempSync(join(tmpdir(), "mmtest-"));
  try {
    const file = join(dir, "old.db");
    const old = new DatabaseSync(file);
    old.exec(`CREATE TABLE players (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE COLLATE NOCASE, pw_salt TEXT NOT NULL, pw_hash TEXT NOT NULL, created_at INTEGER NOT NULL);
      INSERT INTO players (name, pw_salt, pw_hash, created_at) VALUES ('mmtest_old', 'aa', 'bb', 1)`);
    old.close();
    const store = new Store(file);
    assert.equal(store.playerByName("mmtest_old").name, "mmtest_old");
    assert.deepEqual(store.data.delete(store.playerByName("mmtest_old").id, Date.now()), { name: "mmtest_old", stone: "Deleted player 1", held: false });
    assert.equal(store.playerByName("mmtest_old"), null);
    store.close();
    new Store(file).close();  // and opens again
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
