// The account pages over real HTTP on 127.0.0.1 only: sign-in, password change, sign-ins, sign out everywhere,
// recovery codes. Test accounts: mmtest_* with test-only passwords.
import test from "node:test";
import assert from "node:assert/strict";
import { AdminServer } from "../src/admin-web.mjs";
import { DEFAULTS, merge, validate } from "../src/config.mjs";
import { Client, login, user } from "./helpers.mjs";
import { PW, accountSetup, authenticator, csrfIn, stable } from "./account-helpers.mjs";

const codesIn = (html) => html.match(/[A-Z2-9]{4}(-[A-Z2-9]{4}){3}/g) ?? [];

test("account pages: off by default; sign-in with the account's password; cookie and page headers; sign out", async () => {
  assert.equal(DEFAULTS.account.enabled, false);
  assert.throws(() => validate(merge(DEFAULTS, { account: { origin: "https://account.example.com/" } })), /account\.origin/);
  validate(merge(DEFAULTS, { account: { origin: "https://account.example.com" } }));
  const t = await accountSetup({ trustProxy: true });
  const game = await user(t.mm.port, "mmtest_aa");
  const b = t.browser();
  assert.equal((await b.get("/")).location, "/login");
  assert.equal((await b.get("/sessions")).location, "/login?next=%2Fsessions");
  // the form without its cookie's token is refused
  assert.equal((await b.raw("POST", "/login", { csrf: "x", name: "mmtest_aa", password: PW })).status, 403);
  // a wrong password and a name nobody has: the same answer, to the letter
  const wrong = await b.signIn("mmtest_aa", "wrong-pw-here");
  const nobody = await b.signIn("mmtest_nobody", "wrong-pw-here");
  assert.equal(wrong.status, 401);
  assert.equal(nobody.status, 401);
  assert.equal(stable(wrong.text), stable(nobody.text));
  assert.match(wrong.text, /Wrong name or password\./);
  const ok = await b.signIn("mmtest_aa");
  assert.equal(ok.status, 303);
  assert.equal(ok.location, "/");
  const cookie = ok.setCookie.find((c) => c.startsWith("mm_account="));
  assert.match(cookie, /; Path=\/; HttpOnly; SameSite=Strict; Max-Age=\d+$/);  // no Domain, and no Secure over plain HTTP
  const token = b.jar.get("mm_account");
  const home = await b.get("/");
  assert.equal(home.status, 200);
  assert.match(home.text, /mmtest_aa/);
  assert.ok(!home.text.includes(PW) && !home.text.includes(token));
  assert.match(home.headers.get("content-security-policy"), /default-src 'none'/);
  assert.equal(home.headers.get("cache-control"), "no-store");
  assert.equal(home.headers.get("x-frame-options"), "DENY");
  assert.equal(home.headers.get("strict-transport-security"), null);
  // a form stays good when the page is loaded again meanwhile (a second tab; a browser fetching the site's icon)
  const tabs = t.browser();
  const first = await tabs.get("/login");
  assert.equal((await tabs.get("/favicon.ico")).status, 404);
  assert.equal(csrfIn((await tabs.get("/login")).text), csrfIn(first.text));
  assert.equal((await tabs.raw("POST", "/login", { csrf: csrfIn(first.text), name: "mmtest_aa", password: PW })).status, 303);
  // a token this server did not make is not taken, even when the cookie and the form agree on it
  const forged = t.browser();
  forged.jar.set("mm_account_pre", "made-up-token");
  assert.equal((await forged.raw("POST", "/login", { csrf: "made-up-token", name: "mmtest_aa", password: PW })).status, 403);
  // someone signed in is sent on from the sign-in form
  assert.equal((await b.get("/login")).location, "/");
  // behind a TLS proxy: the __Host- cookie (Secure, no Domain) and HSTS
  const tls = t.browser({ "x-forwarded-proto": "https" });
  const secure = await tls.signIn("mmtest_aa");
  assert.match(secure.setCookie.find((c) => c.startsWith("__Host-mm_account=")), /; Path=\/; HttpOnly; SameSite=Strict; Max-Age=\d+; Secure$/);
  assert.equal(secure.headers.get("strict-transport-security"), "max-age=31536000");
  assert.equal((await tls.get("/")).status, 200);
  // the session is kept as a hash, never as the token
  const rows = t.store.db.prepare("SELECT * FROM web_sessions").all();
  assert.equal(rows.length, 3);
  assert.ok(!JSON.stringify(rows).includes(token));
  // sign out: the cookie goes and the old token is dead
  const out = await b.post("/logout", {}, "/");
  assert.equal(out.location, "/login");
  assert.equal(b.jar.has("mm_account"), false);
  b.jar.set("mm_account", token);
  assert.equal((await b.get("/")).location, "/login");
  game.close();
  await t.stop();
});

test("account pages: a browser's cookie is no game session and a game's token is no cookie", async () => {
  const t = await accountSetup();
  const game = await user(t.mm.port, "mmtest_ab");
  const b = t.browser();
  await b.signIn("mmtest_ab");
  const c = new Client(t.mm.port);
  await c.open();
  assert.match((await c.refused({ t: "resume", token: b.jar.get("mm_account") })).message, /session expired/);
  const other = t.browser();
  other.jar.set("mm_account", game.auth.token);
  assert.equal((await other.get("/")).location, "/login");
  c.close(), game.close();
  await t.stop();
});

test("account pages: a password change needs the old one and ends every other sign-in, the game's and the dashboard's too", async () => {
  const t = await accountSetup();
  const admin = await new AdminServer({ mm: t.mm, config: { enabled: true, port: 0 }, now: t.clock.now }).start();
  const game = await user(t.mm.port, "mmtest_ac");
  t.store.mod.setRole(game.auth.player.id, "admin", "test");
  const b = t.browser();
  const second = t.browser();
  await b.signIn("mmtest_ac");
  await second.signIn("mmtest_ac");
  // the admin dashboard's session lives in memory: one is put there as a sign-in would
  admin.sessions.set("test-admin-session", { playerId: game.auth.player.id, csrf: "x", expires: t.clock.now() + 3_600_000 });
  const adminBase = `http://127.0.0.1:${admin.port}`;
  const adminCookie = "mm_admin=test-admin-session";
  assert.equal((await fetch(`${adminBase}/admin`, { redirect: "manual", headers: { cookie: adminCookie } })).status, 200);
  const before = b.jar.get("mm_account");
  const change = (f) => b.post("/password", { current: PW, password: "new-test-only-pw", again: "new-test-only-pw", ...f });
  const bad = await change({ current: "wrong-pw-here" });
  assert.equal(bad.status, 401);
  assert.match(bad.text, /The password now is wrong\./);
  assert.match((await change({ again: "another-test-pw" })).text, /not the same/);
  assert.match((await change({ password: "short", again: "short" })).text, /at least 8 characters/);
  assert.match((await change({ password: PW, again: PW })).text, /the password you have now/);
  assert.equal((await second.get("/")).status, 200);  // nothing ended yet
  const done = await change({});
  assert.equal(done.status, 303);
  assert.equal(done.location, "/?done=password");
  // this browser goes on with a new token; the old one, the other browser, the game and the dashboard are out
  assert.notEqual(b.jar.get("mm_account"), before);
  assert.match((await b.get(done.location)).text, /The password is changed/);
  assert.equal((await second.get("/")).location, "/login");
  const stale = t.browser();
  stale.jar.set("mm_account", before);
  assert.equal((await stale.get("/")).location, "/login");
  assert.equal((await game.next("signed_out")).reason, "the account's password was changed");
  await game.closed;
  assert.equal((await fetch(`${adminBase}/admin`, { redirect: "manual", headers: { cookie: adminCookie } })).status, 303);
  const c = new Client(t.mm.port);
  await c.open();
  assert.match((await c.refused({ t: "resume", token: game.auth.token })).message, /session expired/);
  assert.match((await c.refused({ t: "login", name: "mmtest_ac", password: PW })).message, /wrong name or password/);
  c.send({ t: "login", name: "mmtest_ac", password: "new-test-only-pw" });
  assert.equal((await c.next("auth")).player.name, "mmtest_ac");
  c.close();
  await admin.stop();
  await t.stop();
});

test("account pages: where the account is signed in; ending one sign-in; sign out everywhere", async () => {
  const t = await accountSetup();
  const a = new Client(t.mm.port);
  await a.open();
  a.send({ t: "hello", client: "test", version: "0.9.1+abcdef12" });
  a.auth = await a.ask({ t: "register", name: "mmtest_ad", password: PW }, "auth");
  const stranger = await user(t.mm.port, "mmtest_ae");
  const b = t.browser({ "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0 <script>" });
  const phone = t.browser({ "user-agent": "Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/140.0 Mobile Safari/537.36" });
  const theirs = t.browser();
  await b.signIn("mmtest_ad");
  await phone.signIn("mmtest_ad");
  await theirs.signIn("mmtest_ae");
  let page = (await b.get("/sessions")).text;
  assert.match(page, /Firefox on Windows <b>\(this one\)<\/b>/);
  assert.match(page, /Chrome on Android/);
  assert.match(page, /Game 0\.9\.1\+abcdef12/);
  assert.match(page, /127\.0\.0\.1/);
  assert.ok(!page.includes("<script>"));
  const ids = [...page.matchAll(/name="kind" value="(web|game)">\s*<input type="hidden" name="id" value="([0-9a-f]{16})"/g)].map((m) => ({ kind: m[1], id: m[2] }));
  assert.deepEqual(ids.map((i) => i.kind), ["web", "game"]);  // this browser has no button of its own
  // nobody ends another account's sign-in: the same ids from another account do nothing
  for (const i of ids) await theirs.post("/sessions/end", i, "/sessions");
  assert.equal((await phone.get("/")).status, 200);
  assert.equal(t.store.acct.gameSessions(a.auth.player.id, Date.now()).length, 1);
  assert.equal((await b.post("/sessions/end", { kind: "web", id: "nonsense" }, "/sessions")).status, 400);
  // the other browser
  const ended = await b.post("/sessions/end", ids[0], "/sessions");
  assert.equal(ended.location, "/sessions?done=ended");
  assert.equal((await phone.get("/")).location, "/login");
  assert.equal((await b.get("/")).status, 200);
  // the game: its connection closes and its kept token is dead
  await b.post("/sessions/end", ids[1], "/sessions");
  assert.equal((await a.next("signed_out")).t, "signed_out");
  await a.closed;
  const c = new Client(t.mm.port);
  await c.open();
  assert.match((await c.refused({ t: "resume", token: a.auth.token })).message, /session expired/);
  c.close();
  page = (await b.get("/sessions")).text;
  assert.match(page, /The game is not signed in anywhere/);
  // everywhere: a new game sign-in and this browser both end; the other account is untouched
  const again = await login(t.mm.port, "mmtest_ad");
  assert.equal((await b.post("/sessions/end-all", {}, "/sessions")).location, "/login");
  assert.equal((await b.get("/")).location, "/login");
  await again.closed;
  assert.equal(t.store.db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE player_id = ?").get(a.auth.player.id).n, 0);
  assert.equal(t.store.db.prepare("SELECT COUNT(*) AS n FROM web_sessions WHERE player_id = ?").get(a.auth.player.id).n, 0);
  assert.equal((await theirs.get("/")).status, 200);
  assert.equal(stranger.socket.destroyed, false);
  stranger.close();
  await t.stop();
});

test("recovery codes: made after a fresh sign-in, kept as hashes, each sets a new password once; no hint whether a name exists", async () => {
  const t = await accountSetup();
  const game = await user(t.mm.port, "mmtest_af");
  const b = t.browser();
  await b.signIn("mmtest_af");
  assert.match((await b.get("/")).text, /You have no recovery codes/);
  // ten minutes after the sign-in the password is asked for again
  t.clock.advance(11 * 60_000);
  const late = await b.post("/recovery-codes");
  assert.equal(late.location, "/confirm?next=%2Frecovery-codes");
  assert.equal(t.store.acct.recoveryCodesLeft(game.auth.player.id), 0);
  const no = await b.post("/confirm", { password: "wrong-pw-here", next: "/recovery-codes" }, "/confirm?next=%2Frecovery-codes");
  assert.equal(no.status, 401);
  const yes = await b.post("/confirm", { password: PW, next: "/recovery-codes" }, "/confirm?next=%2Frecovery-codes");
  assert.equal(yes.location, "/recovery-codes");
  const made = await b.post("/recovery-codes");
  assert.equal(made.status, 200);
  const codes = codesIn(made.text);
  assert.equal(codes.length, 10);
  assert.equal(new Set(codes).size, 10);
  const kept = JSON.stringify(t.store.db.prepare("SELECT * FROM recovery_codes").all());
  for (const code of codes) assert.ok(!kept.includes(code) && !kept.includes(code.replaceAll("-", "")));
  assert.match((await b.get("/recovery-codes")).text, /10 of 10 codes are unused/);
  // a lost password: the wrong name with a real code and the right name with a wrong code read the same
  const lost = t.browser();
  const set = (f) => lost.post("/recover", { name: "mmtest_af", code: codes[0], password: "new-test-only-pw", again: "new-test-only-pw", ...f });
  assert.equal((await lost.raw("POST", "/recover", { csrf: "x", name: "mmtest_af", code: codes[0], password: "new-test-only-pw", again: "new-test-only-pw" })).status, 403);
  const wrongName = await set({ name: "mmtest_nobody" });
  const wrongCode = await set({ code: "ABCD-EFGH-JKMN-PQRS" });
  assert.equal(wrongName.status, 401);
  assert.equal(wrongCode.status, 401);
  assert.equal(stable(wrongName.text), stable(wrongCode.text));
  assert.match(wrongCode.text, /Wrong name or recovery code\./);
  // a new password that will not do uses no code up
  assert.match((await set({ password: "short", again: "short" })).text, /at least 8 characters/);
  assert.match((await set({ again: "another-test-pw" })).text, /not the same/);
  assert.equal(t.store.acct.recoveryCodesLeft(game.auth.player.id), 10);
  // the code as typed by hand: lower case, no dashes
  const ok = await set({ code: codes[0].toLowerCase().replaceAll("-", " ") });
  assert.equal(ok.location, "/?done=recovered");
  assert.match((await lost.get("/")).text, /9 of 10 codes are unused/);
  // every older sign-in ended; the old password is gone and the new one works
  assert.equal((await b.get("/")).location, "/login");
  assert.equal((await game.next("signed_out")).t, "signed_out");
  const c = new Client(t.mm.port);
  await c.open();
  assert.match((await c.refused({ t: "login", name: "mmtest_af", password: PW })).message, /wrong name or password/);
  c.send({ t: "login", name: "mmtest_af", password: "new-test-only-pw" });
  assert.equal((await c.next("auth")).player.name, "mmtest_af");
  c.close();
  // a used code does not work again
  const reuse = await t.browser().post("/recover", { name: "mmtest_af", code: codes[0], password: "third-test-only-pw", again: "third-test-only-pw" });
  assert.equal(reuse.status, 401);
  assert.equal(stable(reuse.text), stable(wrongCode.text));
  // new codes make the old ones useless
  const fresh = codesIn((await lost.post("/recovery-codes")).text);
  assert.equal(fresh.length, 10);
  assert.equal((await t.browser().post("/recover", { name: "mmtest_af", code: codes[1], password: "third-test-only-pw", again: "third-test-only-pw" })).status, 401);
  assert.equal((await t.browser().post("/recover", { name: "mmtest_af", code: fresh[9], password: "third-test-only-pw", again: "third-test-only-pw" })).status, 303);
  await t.stop();
});

test("account pages: tries per address are limited; wrong tries lock the name at every door, whether it exists or not", async () => {
  const t = await accountSetup({ loginPerIpPerMinute: 4 }, { limits: { loginFailuresPerAccount: 3, loginLockoutMinutes: 15 } });
  const game = await user(t.mm.port, "mmtest_ag");
  const b = t.browser();
  // three wrong passwords on the page lock the name: the page and the game both refuse the right one
  for (let i = 0; i < 3; i += 1) assert.equal((await b.signIn("mmtest_ag", `wrong-pw-${i}`)).status, 401);
  const locked = await b.signIn("mmtest_ag");
  assert.equal(locked.status, 429);
  assert.match(locked.text, /Too many failed log-ins for that name/);
  const c = new Client(t.mm.port);
  await c.open();
  assert.match((await c.refused({ t: "login", name: "mmtest_ag", password: PW })).message, /too many failed log-ins/);
  // the address has used its four tries
  const limited = await b.signIn("mmtest_ag");
  assert.equal(limited.status, 429);
  assert.match(limited.text, /Too many tries; wait a minute/);
  // a name nobody has locks the same way (so a lock says nothing about the name)
  t.clock.advance(61_000);
  for (let i = 0; i < 3; i += 1) assert.equal((await b.signIn("mmtest_nobody", `wrong-pw-${i}`)).status, 401);
  const ghost = await b.signIn("mmtest_nobody");
  assert.equal(ghost.status, 429);
  assert.equal(stable(ghost.text), stable(locked.text));
  // wrong recovery codes count in the same lock (wrong tries in the game do too)
  t.clock.advance(16 * 60_000);
  assert.match((await c.refused({ t: "login", name: "mmtest_ag", password: "wrong-pw-here" })).message, /wrong name or password/);
  for (let i = 0; i < 2; i += 1)
    assert.equal((await b.post("/recover", { name: "mmtest_ag", code: "ABCD-EFGH-JKMN-PQRS", password: "new-test-only-pw", again: "new-test-only-pw" })).status, 401);
  assert.equal((await b.post("/recover", { name: "mmtest_ag", code: "ABCD-EFGH-JKMN-PQRS", password: "new-test-only-pw", again: "new-test-only-pw" })).status, 429);
  // after the lock-out time the right password works again
  t.clock.advance(16 * 60_000);
  assert.equal((await b.signIn("mmtest_ag")).status, 303);
  c.close(), game.close();
  await t.stop();
  // every request counts per address
  const few = await accountSetup({ requestsPerMinute: 3 });
  const f = few.browser();
  for (let i = 0; i < 3; i += 1) assert.equal((await f.get("/login")).status, 200);
  const over = await f.get("/login");
  assert.equal(over.status, 429);
  assert.equal(over.headers.get("retry-after"), "60");
  await few.stop();
});

test("account pages: forms from another site, another host name, links that lead away and text in an address are refused", async () => {
  const t = await accountSetup();
  const game = await user(t.mm.port, "mmtest_ah");
  const b = t.browser();
  await b.signIn("mmtest_ah");
  // a form posted from elsewhere, with the right cookie and even the right token
  const csrf = csrfIn((await b.get("/")).text);
  assert.equal((await b.raw("POST", "/sessions/end-all", { csrf }, { origin: "https://evil.example" })).status, 403);
  // an origin of "null" (a browser keeping the page's address to itself) is ours only with the browser's own word for it
  assert.equal((await b.raw("POST", "/sessions/end-all", { csrf }, { origin: "null" })).status, 403);
  assert.equal((await b.raw("POST", "/sessions/end-all", { csrf }, { origin: "null", "sec-fetch-site": "cross-site" })).status, 403);
  assert.equal((await b.raw("POST", "/password", { csrf: "wrong" }, { origin: "null", "sec-fetch-site": "same-origin" })).status, 403);  // past this check, to the next
  assert.match((await b.raw("POST", "/password", { csrf: "wrong" }, { origin: "null", "sec-fetch-site": "same-origin" })).text, /form expired/);
  assert.equal((await b.get("/")).headers.get("referrer-policy"), "same-origin");
  assert.equal((await b.raw("POST", "/sessions/end-all", { csrf }, { "sec-fetch-site": "cross-site" })).status, 403);
  assert.equal((await b.raw("POST", "/sessions/end-all", { csrf }, { "sec-fetch-site": "same-site" })).status, 403);  // another name under the same domain
  assert.equal((await b.raw("POST", "/sessions/end-all", {}, { origin: t.base })).status, 403);  // no token
  assert.equal((await b.get("/")).status, 200);
  assert.equal((await b.raw("POST", "/logout", { csrf }, { origin: t.base, "sec-fetch-site": "same-origin" })).status, 303);
  // a sign-in link cannot send the browser to another site afterwards
  for (const next of ["//evil.example", "https://evil.example/", "/\\evil.example", "/login", "javascript:alert(1)"]) {
    const page = await b.get(`/login?next=${encodeURIComponent(next)}`);
    assert.match(page.text, /name="next" value="\/"/);
    const r = await b.raw("POST", "/login", { csrf: csrfIn(page.text), name: "mmtest_ah", password: PW, next });
    assert.equal(r.location, "/");
    await b.post("/logout", {}, "/");
  }
  const kept = await b.raw("POST", "/login", { csrf: csrfIn((await b.get("/login?next=%2Fsessions")).text), name: "mmtest_ah", password: PW, next: "/sessions" });
  assert.equal(kept.location, "/sessions");
  // an address names a note, it never carries the text
  const noted = await b.get(`/?done=${encodeURIComponent("<script>alert(1)</script>")}`);
  assert.ok(!noted.text.includes("alert(1)"));
  // only GET and POST; unknown pages
  assert.equal((await b.raw("PUT", "/")).status, 405);
  assert.equal((await b.get("/nothing-here")).status, 404);
  // the sign-in form's own cookie is no session
  const pre = t.browser();
  await pre.get("/login");
  pre.jar.set("mm_account", pre.jar.get("mm_account_pre"));
  assert.equal((await pre.get("/")).location, "/login");
  game.close();
  await t.stop();
  // with the pages' address set they answer on that name only
  const named = await accountSetup({ origin: "https://account.example.com" });
  assert.equal((await named.browser().get("/login")).status, 421);
  await named.stop();
});

test("account pages: the website's look, from files of their own; the website's menu only when its address is set", async () => {
  const t = await accountSetup();
  const b = t.browser();
  const page = await b.get("/login");
  // nothing is loaded from anywhere else: the fonts and the icon come from the pages' own address, signed in or not
  assert.match(page.headers.get("content-security-policy"), /font-src 'self';/);
  assert.ok(!/https?:\/\//.test(page.text.replace(/<title>.*?<\/title>/, "")));
  for (const [path, type, magic] of [["/fonts/rajdhani-600.woff2", "font/woff2", "wOF2"], ["/fonts/rajdhani-700.woff2", "font/woff2", "wOF2"], ["/favicon.svg", "image/svg+xml", "<svg"]]) {
    const r = await fetch(t.base + path);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("content-type"), type);
    assert.equal(r.headers.get("x-content-type-options"), "nosniff");
    assert.match(r.headers.get("cache-control"), /max-age/);
    assert.equal(Buffer.from(await r.arrayBuffer()).subarray(0, 4).toString("latin1"), magic);
    assert.ok(page.text.includes(path));
  }
  assert.equal((await b.get("/fonts/other.woff2")).status, 404);
  // pages themselves are never kept by a browser
  assert.equal(page.headers.get("cache-control"), "no-store");
  // without the website's address: its name and "Account", no menu of links
  assert.match(page.text, /<a class="brand" href="\/"/);
  assert.ok(!page.text.includes("Ladder"));
  assert.match(page.text, /<nav class="menu" aria-label="Main navigation"><a href="\/" aria-current="page">Account<\/a><\/nav>/);
  await t.stop();
  const s = await accountSetup({ siteUrl: "https://www.example.com" });
  const withMenu = (await s.browser().get("/login")).text;
  assert.match(withMenu, /<a class="brand" href="https:\/\/www\.example\.com"/);
  assert.match(withMenu, /<a href="https:\/\/www\.example\.com\/ladder">Ladder<\/a>/);
  // the website's own menu, entry for entry: "Account" is this page's place in it, "Download" its button
  assert.deepEqual([...withMenu.match(/<nav class="menu"[^>]*>(.*?)<\/nav>/s)[1].matchAll(/<a ([^>]*)>([^<]+)<\/a>/g)].map((m) => m[2]),
    ["Overview", "Features", "Guide", "FAQ", "Ladder", "Art", "Account", "Download"]);
  assert.match(withMenu, /<a href="\/" aria-current="page">Account<\/a><a href="https:\/\/www\.example\.com\/download" class="menu-download">Download<\/a>/);
  await s.stop();
  assert.throws(() => validate(merge(DEFAULTS, { account: { siteUrl: "https://www.example.com/home" } })), /account\.siteUrl/);
  assert.throws(() => validate(merge(DEFAULTS, { account: { siteUrl: "javascript:alert(1)" } })), /account\.siteUrl/);
  validate(merge(DEFAULTS, { account: { siteUrl: "https://www.example.com" } }));
});
