// Two-step sign-in with an authenticator app, over real HTTP and the game's protocol on 127.0.0.1 only: setting it up
// on the pages, the second step at every door, recovery codes, a lost password, the operator's commands.
// Test accounts: mmtest_* with test-only passwords.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run as adminCli } from "../src/admin.mjs";
import { Store } from "../src/store.mjs";
import { STEP_TRIES } from "../src/accounts.mjs";
import { base32Decode, codeAt, stepOf } from "../src/totp.mjs";
import { Client, login, user } from "./helpers.mjs";
import { KEY, PW, accountSetup, authenticator, stable } from "./account-helpers.mjs";

const codesIn = (html) => html.match(/[A-Z2-9]{4}(-[A-Z2-9]{4}){3}/g) ?? [];
const NEW = "new-test-only-pw";

test("authenticator app: set up on the pages with a first code; recovery codes come with it; every older sign-in ends", async () => {
  const t = await accountSetup();
  const game = await user(t.mm.port, "mmtest_ta");
  const id = game.auth.player.id;
  const other = t.browser();
  await other.signIn("mmtest_ta");
  const b = t.browser();
  await b.signIn("mmtest_ta");
  assert.match((await b.get("/")).text, /Off: the password alone signs in/);
  // the settings page asks for a fresh sign-in
  t.clock.advance(11 * 60_000);
  assert.equal((await b.get("/two-step")).location, "/confirm?next=%2Ftwo-step");
  assert.equal((await b.post("/confirm", { password: PW, next: "/two-step" }, "/confirm?next=%2Ftwo-step")).location, "/two-step");
  await b.post("/two-step/authenticator/start", {}, "/two-step");
  const page = (await b.get("/two-step")).text;
  const key = page.match(/<code class="key">([A-Z2-7 ]+)<\/code>/)[1];
  assert.match(page, new RegExp(`otpauth://totp/SWGB%20Remastered:mmtest_ta\\?secret=${key.replaceAll(" ", "")}&amp;issuer`));
  const secret = base32Decode(key);
  assert.equal(secret.length, 20);
  // not in use yet: the password alone still signs in, in the game too
  assert.equal(t.mm.accounts.protection(id).any, false);
  // a wrong first code switches nothing on
  assert.equal((await b.post("/two-step/authenticator/confirm", { code: "000000" }, "/two-step")).location, "/two-step?done=wrongcode");
  assert.match((await b.get("/two-step?done=wrongcode")).text, /class="bad">That code was not right/);
  assert.equal(t.mm.accounts.protection(id).any, false);
  const on = await b.post("/two-step/authenticator/confirm", { code: codeAt(secret, stepOf(t.clock.now())) }, "/two-step");
  assert.equal(on.location, "/recovery-codes/new");
  assert.deepEqual(t.mm.accounts.protection(id), { totp: true, passkeys: 0, any: true });
  // ten recovery codes, shown once
  const shown = await b.get("/recovery-codes/new");
  assert.equal(codesIn(shown.text).length, 10);
  assert.equal((await b.get("/recovery-codes/new")).location, "/recovery-codes");
  assert.equal(t.store.acct.recoveryCodesLeft(id), 10);
  // the setup key is kept sealed: neither its bytes nor its letters are in the database
  const row = t.store.db.prepare("SELECT * FROM totp").get();
  assert.ok(!Buffer.from(row.secret).includes(secret) && !Buffer.from(row.secret).includes(key.replaceAll(" ", "")));
  // this browser stays; the other browser, the game's kept session and its open connection are out
  assert.match((await b.get("/")).text, /On: an authenticator app\./);
  assert.equal((await other.get("/")).location, "/login");
  assert.equal((await game.next("signed_out")).reason, "the account's sign-in settings were changed");
  await game.closed;
  const c = new Client(t.mm.port);
  await c.open();
  assert.match((await c.refused({ t: "resume", token: game.auth.token })).message, /session expired/);
  c.close();
  // removing it (a fresh sign-in is still on) turns two-step sign-in off again
  assert.equal((await b.post("/two-step/authenticator/remove", {}, "/two-step")).location, "/two-step?done=totpoff");
  assert.equal(t.mm.accounts.protection(id).any, false);
  const back = await login(t.mm.port, "mmtest_ta");
  assert.equal(back.auth.player.name, "mmtest_ta");
  back.close();
  await t.stop();
  // a server without the key file offers no authenticator apps
  const bare = await accountSetup({}, { accountKey: null });
  const g = await user(bare.mm.port, "mmtest_tb");
  const bb = bare.browser();
  await bb.signIn("mmtest_tb");
  assert.match((await bb.get("/two-step")).text, /Authenticator apps are not set up on this server/);
  assert.equal((await bb.post("/two-step/authenticator/start", {}, "/two-step")).status, 400);
  g.close();
  await bare.stop();
});

test("two-step sign-in on the pages: the password is half; codes work once; wrong codes lock; nothing shows before the right password", async () => {
  const t = await accountSetup();
  const game = await user(t.mm.port, "mmtest_tc");
  const plain = await user(t.mm.port, "mmtest_td");
  const id = game.auth.player.id;
  const app = authenticator(t, id);
  const b = t.browser();
  // a wrong password reads exactly as on an account without two-step sign-in, and as for no account
  const wrong = await b.signIn("mmtest_tc", "wrong-pw-here");
  assert.equal(stable(wrong.text), stable((await b.signIn("mmtest_td", "wrong-pw-here")).text));
  assert.equal(stable(wrong.text), stable((await b.signIn("mmtest_nobody", "wrong-pw-here")).text));
  assert.equal((await b.get("/login/step")).location, "/login");  // no second step without the first
  // the right password signs nothing in yet
  const half = await b.signIn("mmtest_tc");
  assert.equal(half.location, "/login/step");
  assert.equal(b.jar.has("mm_account"), false);
  assert.equal((await b.get("/")).location, "/login");
  assert.equal(t.store.db.prepare("SELECT COUNT(*) AS n FROM web_sessions").get().n, 0);
  assert.match((await b.get("/login/step")).text, /Code from your authenticator app, or a recovery code/);
  // the half-done sign-in's cookie is no session
  const thief = t.browser();
  thief.jar.set("mm_account", b.jar.get("mm_account_step"));
  assert.equal((await thief.get("/")).location, "/login");
  const bad = await b.post("/login/step", { code: "000000" });
  assert.equal(bad.status, 401);
  assert.match(bad.text, /Wrong code\./);
  const code = app.code();
  const ok = await b.post("/login/step", { code: `${code.slice(0, 3)} ${code.slice(3)}` });  // typed with a space
  assert.equal(ok.location, "/");
  assert.match((await b.get("/sessions")).text, /password and authenticator code/);
  // the same code does not work a second time, for anyone
  const again = t.browser();
  assert.equal((await again.signIn("mmtest_tc")).location, "/login/step");
  assert.equal((await again.post("/login/step", { code })).status, 401);
  // a recovery code stands in for the app, once
  const codes = t.store.acct.newRecoveryCodes(id, t.clock.now());
  assert.equal((await again.post("/login/step", { code: codes[0] })).location, "/");
  assert.match((await again.get("/sessions")).text, /password and recovery code/);
  const third = t.browser();
  t.web.loginLimit.clear("127.0.0.1");  // this test makes more tries a minute than one address may
  await third.signIn("mmtest_tc");
  assert.equal((await third.post("/login/step", { code: codes[0] })).status, 401);
  // a half-done sign-in is forgotten after five minutes
  t.clock.advance(5 * 60_000 + 1);
  assert.equal((await third.get("/login/step")).location, "/login");
  // five wrong codes in a quarter of an hour: the right one is refused as well, until the time is over
  t.clock.advance(16 * 60_000);
  const tries = t.browser();
  await tries.signIn("mmtest_tc");
  for (let i = 0; i < STEP_TRIES.perQuarterHour; i += 1) {
    t.web.loginLimit.clear("127.0.0.1");
    assert.equal((await tries.post("/login/step", { code: "000000" })).status, 401);
  }
  t.web.loginLimit.clear("127.0.0.1");
  const locked = await tries.post("/login/step", { code: app.code() });
  assert.equal(locked.status, 429);
  assert.match(locked.text, /Too many wrong codes/);
  // the lock is the second step's own: it does not show to someone without the password
  t.web.loginLimit.clear("127.0.0.1");
  assert.equal(stable((await t.browser().signIn("mmtest_tc", "wrong-pw-here")).text), stable(wrong.text));
  t.clock.advance(16 * 60_000);
  t.web.loginLimit.clear("127.0.0.1");
  await tries.signIn("mmtest_tc");
  assert.equal((await tries.post("/login/step", { code: app.code() })).location, "/");
  plain.close();
  await t.stop();
});

test("two-step sign-in in the game: a password alone is refused, and only after the right password", async () => {
  const t = await accountSetup();
  const game = await user(t.mm.port, "mmtest_te");
  const plain = await user(t.mm.port, "mmtest_tf");
  authenticator(t, game.auth.player.id);
  const c = new Client(t.mm.port);
  await c.open();
  // wrong password: the same answer as for an account without two-step sign-in and for no account, no extra field
  const wrong = await c.refused({ t: "login", name: "mmtest_te", password: "wrong-pw-here" });
  assert.deepEqual(wrong, { t: "error", re: "login", message: "wrong name or password" });
  assert.deepEqual(await c.refused({ t: "login", name: "mmtest_tf", password: "wrong-pw-here" }), wrong);
  assert.deepEqual(await c.refused({ t: "login", name: "mmtest_nobody", password: "wrong-pw-here" }), wrong);
  // right password: sent to the browser, and not signed in
  const r = await c.refused({ t: "login", name: "mmtest_te", password: PW });
  assert.equal(r.twoStep, true);
  assert.match(r.message, /two-step sign-in: use "Sign in with browser"/);
  assert.match((await c.refused({ t: "profile" })).message, /log in first/);
  assert.equal(t.store.db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE player_id = ?").get(game.auth.player.id).n, 1);  // only the one from before
  // an extra field in the message does not get past it
  assert.equal((await c.refused({ t: "login", name: "mmtest_te", password: PW, code: "000000", twoStep: false })).twoStep, true);
  // the account without two-step sign-in logs in as before
  c.send({ t: "login", name: "mmtest_tf", password: PW });
  assert.equal((await c.next("auth")).player.name, "mmtest_tf");
  c.close(), game.close(), plain.close();
  await t.stop();
});

test("a lost password on an account with two-step sign-in: one recovery code is the password, the second step is still owed", async () => {
  const t = await accountSetup();
  const game = await user(t.mm.port, "mmtest_tg");
  const id = game.auth.player.id;
  const app = authenticator(t, id);
  const codes = t.store.acct.newRecoveryCodes(id, t.clock.now());
  const b = t.browser();
  const half = await b.post("/recover", { name: "mmtest_tg", code: codes[0], password: NEW, again: NEW });
  assert.equal(half.location, "/login/step");
  assert.match((await b.get("/login/step")).text, /Your new password is set once this step is done/);
  // nothing has changed yet: the old password is still the password, nobody was signed out
  assert.equal(t.store.verifyPassword("mmtest_tg", PW), id);
  assert.equal(game.socket.destroyed, false);
  assert.equal(b.jar.has("mm_account"), false);
  // a recovery code cannot be both steps: not the same one, and not another one (the sheet of codes alone is never
  // the whole account). A refused code is not used up, and is no wrong try.
  assert.match((await b.get("/login/step")).text, /Code from your authenticator app \(not another recovery code\)/);
  assert.equal((await b.post("/login/step", { code: codes[0] })).status, 401);
  const second = await b.post("/login/step", { code: codes[1] });
  assert.equal(second.status, 401);
  assert.match(second.text, /A recovery code already stood for the password: now use the authenticator app or a passkey\./);
  assert.equal(t.store.acct.recoveryCodesLeft(id), 9);
  assert.equal(t.store.verifyPassword("mmtest_tg", PW), id);
  assert.equal(b.jar.has("mm_account"), false);
  // the app's code finishes it
  const done = await b.post("/login/step", { code: app.code() });
  assert.equal(done.location, "/?done=recovered");
  assert.equal(t.store.verifyPassword("mmtest_tg", NEW), id);
  assert.throws(() => t.store.verifyPassword("mmtest_tg", PW));
  assert.equal((await game.next("signed_out")).t, "signed_out");
  assert.deepEqual(t.mm.accounts.protection(id), { totp: true, passkeys: 0, any: true });  // two-step sign-in stays on
  // signing in with the password, a recovery code is still a second step (one code, one factor)
  const other = t.browser();
  await other.signIn("mmtest_tg", NEW);
  assert.equal((await other.post("/login/step", { code: codes[1] })).location, "/");
  assert.equal(t.store.acct.recoveryCodesLeft(id), 8);
  // a sign-in that waits between its steps is over when the password changes meanwhile
  const stale = t.browser();
  await stale.signIn("mmtest_tg", NEW);
  assert.equal((await stale.get("/login/step")).status, 200);
  t.mm.accounts.changePassword(id, PW);
  assert.equal((await stale.get("/login/step")).location, "/login");
  assert.equal((await stale.post("/login/step", { code: app.code() })).location, "/login");
  assert.equal(stale.jar.has("mm_account"), false);
  await t.stop();
});

test("with two-step sign-in a sensitive change needs the password and a code, not the password alone", async () => {
  const t = await accountSetup();
  const game = await user(t.mm.port, "mmtest_th");
  const app = authenticator(t, game.auth.player.id);
  const b = t.browser();
  await b.signIn("mmtest_th");
  await b.post("/login/step", { code: app.code() });
  t.clock.advance(11 * 60_000);
  // the password page, the two-step page and new recovery codes all ask again
  assert.equal((await b.get("/password")).location, "/confirm?next=%2Fpassword");
  assert.equal((await b.post("/password", { current: PW, password: NEW, again: NEW }, "/")).location, "/confirm?next=%2Fpassword");
  assert.equal((await b.post("/two-step/authenticator/remove", {}, "/")).location, "/confirm?next=%2Ftwo-step");
  assert.equal((await b.post("/recovery-codes", {}, "/")).location, "/confirm?next=%2Frecovery-codes");
  assert.equal(t.mm.accounts.protection(game.auth.player.id).totp, true);
  const from = "/confirm?next=%2Fpassword";
  assert.match((await b.get(from)).text, /Code from your authenticator app, or a recovery code/);
  assert.equal((await b.post("/confirm", { password: PW, next: "/password" }, from)).status, 401);  // no code
  assert.equal((await b.post("/confirm", { password: PW, code: "000000", next: "/password" }, from)).status, 401);
  const code = app.code();
  assert.equal((await b.post("/confirm", { password: "wrong-pw-here", code, next: "/password" }, from)).status, 401);
  assert.equal((await b.post("/confirm", { password: PW, code, next: "/password" }, from)).location, "/password");  // the wrong password used no code up
  assert.equal((await b.post("/password", { current: PW, password: NEW, again: NEW })).location, "/?done=password");
  assert.equal(t.store.verifyPassword("mmtest_th", NEW), game.auth.player.id);
  await t.stop();
});

test("the operator's shell: what protects an account, an authenticator set up there, two-step sign-in taken off", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mmtest-"));
  const file = join(dir, "mm.db");
  const keyFile = join(dir, "account.key");
  writeFileSync(keyFile, `${KEY.toString("base64")}\n`);
  const cli = (...args) => adminCli(["--db", file, ...args], {}, () => {});
  try {
    const store = new Store(file);
    const { player } = store.register("mmtest_ti", PW);
    store.close();
    assert.deepEqual(cli("two-step", "mmtest_ti"), { name: "mmtest_ti", role: "player", authenticator: false, passkeys: 0, recoveryCodes: 0 });
    assert.throws(() => cli("authenticator", "mmtest_ti"), /account\.keyFile/);
    assert.throws(() => cli("--key", keyFile, "authenticator", "mmtest_nobody"), /no such player/);
    const made = cli("--key", keyFile, "authenticator", "mmtest_ti");
    assert.equal(made.recoveryCodes.length, 10);
    assert.match(made.uri, /^otpauth:\/\/totp\//);
    assert.deepEqual(cli("two-step", "mmtest_ti"), { name: "mmtest_ti", role: "player", authenticator: true, passkeys: 0, recoveryCodes: 10 });
    // a server on that database takes the app's codes, and the kept game session from before is gone
    const t = await accountSetup({}, { store: new Store(file) });
    const b = t.browser();
    assert.equal((await b.signIn("mmtest_ti")).location, "/login/step");
    assert.equal((await b.post("/login/step", { code: codeAt(base32Decode(made.key), stepOf(t.clock.now())) })).location, "/");
    assert.equal(t.store.db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE player_id = ?").get(player.id).n, 0);
    await t.stop();
    t.store.close();
    assert.deepEqual(cli("two-step-off", "mmtest_ti"), { name: "mmtest_ti", removed: { authenticator: true, passkeys: 0 } });
    assert.equal(cli("two-step", "mmtest_ti").authenticator, false);
    assert.deepEqual(cli("audit").map((e) => e.action), ["two_step_off", "authenticator_set"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
