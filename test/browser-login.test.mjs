// "Sign in with browser": the game asks for a code, the signed-in player types it on the account pages and confirms,
// and the waiting connection is logged in. Real TCP and HTTP on 127.0.0.1 only.
// Test accounts: mmtest_* with test-only passwords.
import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { Client, service, user } from "./helpers.mjs";
import { PW, accountSetup, authenticator } from "./account-helpers.mjs";

const NOT_WAITING = /That code is not waiting\. Check it, or press Sign in with browser in the game again for a new one\./;

async function waitingGame(port) {
  const c = new Client(port);
  await c.open();
  c.asked = await c.ask({ t: "browser_login" }, "browser_login");
  return c;
}

test("browser sign-in: off without the account pages; the code, the confirm screen, then the waiting game is logged in", async () => {
  const bare = await service();
  const lone = new Client(bare.mm.port);
  await lone.open();
  const bareWelcome = await lone.ask({ t: "hello" }, "welcome");
  assert.equal(bareWelcome.browserLogin, false);
  assert.ok(!("accountPage" in bareWelcome) && !("recoverPage" in bareWelcome));  // no pages: nothing for the game to link to
  assert.match((await lone.refused({ t: "browser_login" })).message, /browser sign-in is not set up on this server/);
  lone.close();
  await bare.mm.stop();

  const t = await accountSetup({ passkeys: true });  // the pages' address is known
  const made = await user(t.mm.port, "mmtest_ba");
  made.close();
  const c = new Client(t.mm.port);
  await c.open();
  const welcome = await c.ask({ t: "hello", version: "0.3.0+test" }, "welcome");
  assert.equal(welcome.browserLogin, true);
  // the pages behind the sign-in screen's "Manage account" and "Forgot password?": whole addresses, and both answer
  assert.equal(welcome.accountPage, `${t.base}/`);
  assert.equal(welcome.recoverPage, `${t.base}/recover`);
  for (const page of [welcome.accountPage, welcome.recoverPage]) {
    const r = await fetch(page, { redirect: "manual" });
    assert.ok(r.status === 200 || (r.status >= 300 && r.status < 400 && /\/login/.test(r.headers.get("location") ?? "")), `${page} -> ${r.status}`);
  }
  const asked = await c.ask({ t: "browser_login" }, "browser_login");
  assert.match(asked.code, /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
  assert.equal(asked.url, `${t.base}/link`);   // the page, and nothing else: no code in the address
  assert.equal(asked.expiresIn, 300);
  // the page asks for a sign-in first and comes back
  const b = t.browser();
  assert.equal((await b.get("/link")).location, "/login?next=%2Flink");
  assert.equal((await b.raw("POST", "/link", { code: asked.code })).status, 401);
  assert.equal((await b.post("/login", { name: "mmtest_ba", password: PW, next: "/link" })).location, "/link");
  // a code in the address is not read
  const plain = await b.get(`/link?code=${asked.code}`);
  assert.ok(plain.text.includes("Code from the game") && !plain.text.includes("Sign the game in?") && !plain.text.includes(asked.code));
  // typed (any case, without the dash): what waits is shown, and nothing is signed in yet
  const shown = await b.post("/link", { code: asked.code.toLowerCase().replace("-", "") }, "/link");
  assert.equal(shown.status, 200);
  assert.match(shown.text, /A game is waiting to be signed in as <b>mmtest_ba<\/b>/);
  assert.match(shown.text, /<th>From<\/th><td>the same network address as this browser<\/td>/);
  assert.ok(!shown.text.includes("127.0.0.1"));  // whoever types a code is not told where the game is
  assert.match(shown.text, /0\.3\.0\+test/);
  assert.match(shown.text, /Only go on if you pressed "Sign in with browser" in your own game just now/);
  assert.match((await c.refused({ t: "profile" })).message, /log in first/);
  // a confirmation from another site does nothing
  const csrf = shown.text.match(/name="csrf" value="([^"]+)"/)[1];
  assert.equal((await b.raw("POST", "/link/confirm", { csrf, code: asked.code }, { origin: "https://evil.example" })).status, 403);
  assert.equal((await b.raw("POST", "/link/confirm", { csrf: "wrong", code: asked.code })).status, 403);
  assert.match((await c.refused({ t: "profile" })).message, /log in first/);
  // confirmed: the game gets its ordinary log-in
  const yes = await b.raw("POST", "/link/confirm", { csrf, code: asked.code });
  assert.equal(yes.location, "/link?done=linked");
  const auth = await c.next("auth");
  assert.equal(auth.player.name, "mmtest_ba");
  assert.equal(auth.role, "player");
  assert.match((await b.get("/link?done=linked")).text, /The game is signed in/);
  assert.equal((await c.ask({ t: "profile" }, "profile")).profile.name, "mmtest_ba");
  assert.match((await b.get("/sessions")).text, /browser \(password\)/);
  // a connection that is logged in asks for none
  assert.match((await c.refused({ t: "browser_login" })).message, /already logged in/);
  // "keep me signed in" works as before: the token resumes
  const again = new Client(t.mm.port);
  await again.open();
  assert.equal((await again.ask({ t: "resume", token: auth.token }, "auth")).player.name, "mmtest_ba");
  // the code worked once
  const used = await b.post("/link", { code: asked.code }, "/link");
  assert.equal(used.status, 404);
  assert.match(used.text, NOT_WAITING);
  assert.match((await b.raw("POST", "/link/confirm", { csrf, code: asked.code })).text, NOT_WAITING);
  c.close(), again.close();
  await t.stop();
});

test("browser sign-in: wrong, expired, replaced, taken-back and orphaned codes all read the same; wrong tries are counted", async () => {
  const t = await accountSetup();
  const made = await user(t.mm.port, "mmtest_bb");
  made.close();
  const b = t.browser();
  await b.signIn("mmtest_bb");
  const csrf = (await b.get("/link")).text.match(/name="csrf" value="([^"]+)"/)[1];
  // signing a game in is for someone who signed in here a moment ago: later the password is asked for again
  const again = async () => {
    t.web.loginLimit.clear("127.0.0.1");
    assert.equal((await b.raw("POST", "/link", { csrf, code: "ABCD-EFGH" })).location, "/confirm?next=%2Flink");
    assert.equal((await b.raw("POST", "/link/confirm", { csrf, code: "ABCD-EFGH" })).location, "/confirm?next=%2Flink");
    assert.equal((await b.get("/link")).location, "/confirm?next=%2Flink");
    assert.equal((await b.raw("POST", "/confirm", { csrf, password: PW, next: "/link" })).location, "/link");
  };
  const dead = async (code) => {
    t.web.loginLimit.clear("127.0.0.1");
    const typed = await b.raw("POST", "/link", { csrf, code });
    const confirmed = await b.raw("POST", "/link/confirm", { csrf, code });
    assert.equal(typed.status, 404);
    assert.equal(confirmed.status, 404);
    assert.match(typed.text, NOT_WAITING);
    assert.match(confirmed.text, NOT_WAITING);
    assert.equal(typed.text, confirmed.text);
    return typed.text;
  };
  const never = await dead("ABCD-EFGH");
  assert.equal(await dead("not a code"), never);
  assert.equal(await dead(""), never);
  // expired (five minutes)
  const c = await waitingGame(t.mm.port);
  assert.equal(c.asked.url, "");  // the pages' address is not in the config: the game is told none
  t.clock.advance(5 * 60_000);
  assert.equal(await dead(c.asked.code), never);
  // asked again: the older code is over, the newer one waits
  t.clock.advance(16 * 60_000);
  await again();
  const first = (await c.ask({ t: "browser_login" }, "browser_login")).code;
  const second = (await c.ask({ t: "browser_login" }, "browser_login")).code;
  assert.notEqual(first, second);
  assert.equal(await dead(first), never);
  t.web.loginLimit.clear("127.0.0.1");
  assert.equal((await b.raw("POST", "/link", { csrf, code: second })).status, 200);
  // taken back by the game
  c.send({ t: "browser_login_cancel" });
  await c.refused({ t: "profile" });  // the server has read the cancel by now
  assert.equal(await dead(second), never);
  // the connection logged in with its password meanwhile
  const third = (await c.ask({ t: "browser_login" }, "browser_login")).code;
  await c.ask({ t: "login", name: "mmtest_bb", password: PW }, "auth");
  assert.equal(await dead(third), never);
  // the connection is gone
  t.clock.advance(16 * 60_000);
  await again();
  const gone = await waitingGame(t.mm.port);
  gone.close();
  await gone.closed;
  await sleep(50);
  assert.equal(await dead(gone.asked.code), never);
  // ten wrong codes in a quarter of an hour: then even a waiting code is refused, for this account only
  const live = await waitingGame(t.mm.port);
  for (let i = 0; i < 4; i += 1) await dead("ZZZZ-ZZZZ");  // each is two tries; two were counted since the clock last moved
  t.web.loginLimit.clear("127.0.0.1");
  const locked = await b.raw("POST", "/link", { csrf, code: live.asked.code });
  assert.equal(locked.status, 429);
  assert.match(locked.text, /Too many wrong codes/);
  assert.equal((await b.raw("POST", "/link/confirm", { csrf, code: live.asked.code })).status, 429);
  assert.match((await live.refused({ t: "profile" })).message, /log in first/);
  t.clock.advance(15 * 60_000 + 1);
  await again();
  // (the waiting code ran out with the clock; a new one works again)
  const fresh = (await live.ask({ t: "browser_login" }, "browser_login")).code;
  t.web.loginLimit.clear("127.0.0.1");
  assert.equal((await b.raw("POST", "/link/confirm", { csrf, code: fresh })).location, "/link?done=linked");
  assert.equal((await live.next("auth")).player.name, "mmtest_bb");
  c.close(), live.close();
  await t.stop();
});

test("browser sign-in: an account with two-step sign-in gets into the game this way; a banned one is refused as at any log-in", async () => {
  const t = await accountSetup();
  const made = await user(t.mm.port, "mmtest_bc");
  const id = made.auth.player.id;
  made.close();
  const app = authenticator(t, id);
  const c = new Client(t.mm.port);
  await c.open();
  assert.equal((await c.refused({ t: "login", name: "mmtest_bc", password: PW })).twoStep, true);
  const asked = await c.ask({ t: "browser_login" }, "browser_login");
  const b = t.browser();
  await b.signIn("mmtest_bc");
  assert.equal((await b.get("/link")).location, "/login?next=%2Flink");  // the password alone is no sign-in here either
  assert.equal((await b.post("/login/step", { code: app.code() })).location, "/");
  assert.equal((await b.post("/link/confirm", { code: asked.code }, "/link")).location, "/link?done=linked");
  assert.equal((await c.next("auth")).player.name, "mmtest_bc");
  assert.ok(t.store.db.prepare("SELECT method FROM game_session_info WHERE player_id = ?").all(id).some((r) => r.method === "browser (password and authenticator code)"));
  c.close();
  // banned: the game is told why, as at a log-in; the page says the game was not signed in; the code is used up
  t.store.mod.addBan({ playerId: id, reason: "griefing", by: "test", now: t.clock.now() });
  const banned = await waitingGame(t.mm.port);
  const no = await b.post("/link/confirm", { code: banned.asked.code }, "/link");
  assert.equal(no.status, 403);
  assert.match(no.text, /The game was not signed in: .*banned/);
  const told = await banned.next("error");
  assert.equal(told.re, "browser_login");
  assert.match(told.message, /banned/);
  assert.match((await banned.refused({ t: "profile" })).message, /log in first/);
  assert.match((await b.post("/link", { code: banned.asked.code }, "/link")).text, NOT_WAITING);
  banned.close();
  await t.stop();
});

test("browser sign-in: limits on asking; a waiting game is not cut off by the log-in time-out, an idle one is", async () => {
  const t = await accountSetup({}, { limits: { authTimeoutMs: 600 }, browserLogin: { ttlMs: 1600, maxPerAddress: 3 } });  // (wide enough for a busy machine)
  const made = await user(t.mm.port, "mmtest_bd");
  made.close();
  // an idle connection is closed after the log-in time-out
  const idle = new Client(t.mm.port);
  await idle.open();
  const started = Date.now();
  await idle.closed;
  assert.ok(Date.now() - started < 1500);
  // one that waits for the browser stays for the code's time, is told when the code runs out, and then has the
  // ordinary time to do something else
  const c = await waitingGame(t.mm.port);
  assert.equal(c.asked.expiresIn, 2);
  await sleep(1000);
  assert.equal(c.socket.destroyed, false);
  const over = await c.next("error");
  assert.deepEqual(over, { t: "error", re: "browser_login", message: "the code expired; ask for a new one", expired: true });
  assert.equal(c.socket.destroyed, false);
  // asking keeps it open only so often: five codes a connection
  for (let i = 0; i < 4; i += 1) await c.ask({ t: "browser_login" }, "browser_login");
  assert.match((await c.refused({ t: "browser_login" })).message, /too many codes asked for; connect again/);
  // approved in time: logged in, and the time-out no longer applies
  const b = t.browser();
  await b.signIn("mmtest_bd");
  const good = await waitingGame(t.mm.port);
  assert.equal((await b.post("/link/confirm", { code: good.asked.code }, "/link")).location, "/link?done=linked");
  await good.next("auth");
  await sleep(800);
  assert.equal(good.socket.destroyed, false);
  // only so many codes wait for one address at a time
  const waiting = [await waitingGame(t.mm.port), await waitingGame(t.mm.port)];  // with c's: three
  const extra = new Client(t.mm.port);
  await extra.open();
  assert.match((await extra.refused({ t: "browser_login" })).message, /too many browser sign-ins are waiting/);
  for (const w of [c, good, extra, ...waiting]) w.close();
  await t.stop();
});
