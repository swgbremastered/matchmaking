// Passkeys over real HTTP on this computer only (as http://localhost, a name browsers allow passkeys on). The
// authenticator is test/soft-authenticator.mjs: real ES256 keys and signatures, checked by the server's library.
// Test accounts: mmtest_* with test-only passwords.
import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { Client, login, user } from "./helpers.mjs";
import { PW, accountSetup, passkeyCsrf } from "./account-helpers.mjs";
import { SoftAuthenticator } from "./soft-authenticator.mjs";

const codesIn = (html) => html.match(/[A-Z2-9]{4}(-[A-Z2-9]{4}){3}/g) ?? [];
const REFUSED = { error: "That passkey was not accepted." };

// A signed-in browser adds a passkey from the two-step page; returns the server's answer.
async function addPasskey(b, device, name = "My laptop", how = {}) {
  const csrf = passkeyCsrf((await b.get("/two-step")).text);
  const options = (await b.api("/passkeys/register/options", {}, csrf)).body;
  return b.api("/passkeys/register/verify", { name, response: device.create(options, how) }, csrf);
}

// A browser that is not signed in uses a passkey on `from` (the sign-in page, or a sign-in's second step).
async function usePasskey(b, device, how = {}, from = "/login") {
  const csrf = passkeyCsrf((await b.get(from)).text);
  const options = (await b.api("/passkeys/sign-in/options", {}, csrf)).body;
  return b.api("/passkeys/sign-in/verify", { response: device.get(options, how) }, csrf);
}

test("passkeys: none without the pages' own address; the script and its rules are the account pages' only", async () => {
  const t = await accountSetup();
  const game = await user(t.mm.port, "mmtest_pa");
  const b = t.browser();
  const page = await b.get("/login");
  assert.ok(!page.text.includes("data-passkey") && !page.text.includes("<script"));
  const no = await b.api("/passkeys/sign-in/options", {}, b.jar.get("mm_account_pre"));
  assert.equal(no.status, 404);
  assert.match(no.body.error, /not set up/);
  game.close();
  await t.stop();
  const p = await accountSetup({ passkeys: true });
  const pb = p.browser();
  const withKeys = await pb.get("/login");
  assert.match(withKeys.text, /<button type="button" data-passkey="sign-in"[^>]*>Sign in with a passkey<\/button>/);
  assert.match(withKeys.text, /<script src="\/account\.js" defer><\/script>/);
  assert.ok(!/<script(?! src="\/account\.js" defer>)/.test(withKeys.text) && !/\son[a-z]+=/.test(withKeys.text));  // nothing inline
  assert.match(withKeys.headers.get("content-security-policy"), /default-src 'none'; script-src 'self'; connect-src 'self';/);
  const script = await pb.get("/account.js");
  assert.equal(script.status, 200);
  assert.match(script.headers.get("content-type"), /^text\/javascript/);
  assert.equal(script.headers.get("x-content-type-options"), "nosniff");
  assert.match(script.text, /navigator\.credentials\.get/);
  // the requests the script makes: the page's token in a header, JSON only, from this origin only
  const csrf = passkeyCsrf(withKeys.text);
  assert.equal((await pb.api("/passkeys/sign-in/options", {}, "wrong-token")).status, 403);
  assert.equal((await pb.api("/passkeys/sign-in/options", {}, csrf, { "content-type": "text/plain" })).status, 415);
  assert.equal((await pb.api("/passkeys/sign-in/options", {}, csrf, { origin: "https://evil.example" })).status, 403);
  assert.equal((await pb.raw("GET", "/passkeys/sign-in/options")).status, 405);
  const options = await pb.api("/passkeys/sign-in/options", {}, csrf);
  assert.equal(options.status, 200);
  // no account name is asked for and no list of passkeys is given out: nothing to probe names with
  assert.equal(options.body.rpId, "localhost");
  assert.equal(options.body.userVerification, "required");
  assert.deepEqual(options.body.allowCredentials ?? [], []);
  // adding a passkey needs a signed-in browser
  assert.equal((await pb.api("/passkeys/register/options", {}, csrf)).status, 401);
  await p.stop();
});

test("passkeys: adding one after a fresh sign-in turns two-step sign-in on; a passkey then signs in by itself", async () => {
  const t = await accountSetup({ passkeys: true });
  const game = await user(t.mm.port, "mmtest_pb");
  const id = game.auth.player.id;
  const device = new SoftAuthenticator(t.base);
  const b = t.browser();
  await b.signIn("mmtest_pb");
  // what the browser is asked to make: a passkey for this site and account, kept on the device, with user verification
  const csrf = passkeyCsrf((await b.get("/two-step")).text);
  const options = (await b.api("/passkeys/register/options", {}, csrf)).body;
  assert.deepEqual(options.rp, { name: "SWGB Remastered", id: "localhost" });
  assert.equal(options.user.name, "mmtest_pb");
  assert.ok(Buffer.from(options.user.id, "base64url").length === 32 && !Buffer.from(options.user.id, "base64url").toString().includes("mmtest"));  // a random handle, not the name
  assert.deepEqual(options.authenticatorSelection.residentKey, "required");
  assert.equal(options.authenticatorSelection.userVerification, "required");
  assert.equal(options.attestation, "none");
  assert.deepEqual(options.pubKeyCredParams.map((p) => p.alg), [-8, -7, -257]);
  const made = device.create(options);
  const added = await b.api("/passkeys/register/verify", { name: "My <b>laptop</b>", response: made }, csrf);
  assert.equal(added.status, 200);
  assert.equal(added.body.next, "/recovery-codes/new");
  assert.deepEqual(t.mm.accounts.protection(id), { totp: false, passkeys: 1, any: true });
  // the same answer a second time: its challenge is used up
  assert.equal((await b.api("/passkeys/register/verify", { name: "again", response: made }, csrf)).status, 400);
  // recovery codes come with the first one; the game's kept session and connection end
  assert.equal(codesIn((await b.get("/recovery-codes/new")).text).length, 10);
  assert.equal((await game.next("signed_out")).t, "signed_out");
  const list = (await b.get("/two-step")).text;
  assert.match(list, /value="My &lt;b&gt;laptop&lt;\/b&gt;"/);
  assert.match(list, /<b>On\.<\/b>/);
  // a second passkey gets no new recovery codes
  const phone = new SoftAuthenticator(t.base);
  assert.equal((await addPasskey(b, phone, "Phone")).body.next, "/two-step?done=passkey");
  // the same passkey cannot be added twice (the browser is told which ones exist)
  const again = (await b.api("/passkeys/register/options", {}, csrf)).body;
  assert.equal(again.excludeCredentials.length, 2);
  // signing in with it: no name, no password, no code
  const fresh = t.browser();
  const signed = await usePasskey(fresh, device);
  assert.equal(signed.status, 200);
  assert.deepEqual(signed.body, { next: "/" });
  const home = await fresh.get("/");
  assert.match(home.text, /mmtest_pb/);
  assert.match(home.text, /On: 2 passkeys\./);
  assert.match((await fresh.get("/sessions")).text, /<td>passkey<\/td>/);
  // the password alone signs in nowhere now: the game says so only after the right password
  const c = new Client(t.mm.port);
  await c.open();
  assert.equal((await c.refused({ t: "login", name: "mmtest_pb", password: PW })).twoStep, true);
  assert.deepEqual(await c.refused({ t: "login", name: "mmtest_pb", password: "wrong-pw-here" }), { t: "error", re: "login", message: "wrong name or password" });
  c.close();
  // on the pages the password is half: the passkey (of this account) is the other half, or a recovery code
  const half = t.browser();
  assert.equal((await half.signIn("mmtest_pb")).location, "/login/step");
  const stepPage = (await half.get("/login/step")).text;
  assert.match(stepPage, /Use a passkey/);
  assert.match(stepPage, /<label>A recovery code</);
  assert.equal((await usePasskey(half, phone, {}, "/login/step")).status, 200);
  assert.equal((await half.get("/")).status, 200);
  // renaming and removing; with the last one gone the password alone works again
  const ids = [...list.matchAll(/action="\/passkeys\/remove">.*?name="id" value="(\d+)"/gs)].map((m) => m[1]);
  assert.equal((await b.post("/passkeys/rename", { id: ids[0], name: "Desk" }, "/two-step")).location, "/two-step?done=renamed");
  assert.match((await b.get("/two-step")).text, /value="Desk"/);
  for (const one of ids.length ? [ids[0], ...[...(await b.get("/two-step")).text.matchAll(/action="\/passkeys\/remove">.*?name="id" value="(\d+)"/gs)].map((m) => m[1]).slice(1)] : [])
    assert.equal((await b.post("/passkeys/remove", { id: one }, "/two-step")).location, "/two-step?done=passkeyoff");
  assert.equal(t.mm.accounts.protection(id).any, false);
  assert.equal((await fresh.get("/")).location, "/login");  // removing one ended the other sign-ins
  assert.deepEqual((await usePasskey(t.browser(), device)).body, REFUSED);
  const back = await login(t.mm.port, "mmtest_pb");
  assert.equal(back.auth.player.name, "mmtest_pb");
  back.close();
  await t.stop();
});

test("passkeys: answers that are wrong in any way are refused alike, and nothing is signed in", async () => {
  const t = await accountSetup({ passkeys: true, loginPerIpPerMinute: 0 });  // this test tries more often than one address may
  const game = await user(t.mm.port, "mmtest_pc");
  const other = await user(t.mm.port, "mmtest_pd");
  const device = new SoftAuthenticator(t.base);
  const theirs = new SoftAuthenticator(t.base);
  const b = t.browser();
  await b.signIn("mmtest_pc");
  const ob = t.browser();
  await ob.signIn("mmtest_pd");
  // making one: made for another site, without user verification, on another origin
  for (const how of [{ origin: "https://evil.example" }, { verified: false }, { rpId: "evil.example" }]) {
    const r = await addPasskey(b, new SoftAuthenticator(t.base), "bad", how);
    assert.equal(r.status, 401);
    assert.deepEqual(r.body, REFUSED);
  }
  assert.equal(t.mm.accounts.protection(game.auth.player.id).any, false);
  // an answer to someone else's challenge
  const csrf = passkeyCsrf((await b.get("/two-step")).text);
  const mine = (await b.api("/passkeys/register/options", {}, csrf)).body;
  const ocsrf = passkeyCsrf((await ob.get("/two-step")).text);
  await ob.api("/passkeys/register/options", {}, ocsrf);
  assert.equal((await ob.api("/passkeys/register/verify", { response: device.create(mine) }, ocsrf)).status, 401);
  device.passkeys.length = 0;
  assert.equal((await addPasskey(b, device)).status, 200);
  assert.equal((await addPasskey(ob, theirs)).status, 200);
  // using one
  const tries = [
    { origin: "https://evil.example" },            // shown on another site (phishing)
    { origin: `${t.base}.evil.example` },
    { verified: false },                           // no fingerprint, face or PIN
    { rpId: "evil.example" },                      // a passkey of another site
    { signWith: generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey }  // not the passkey's own key
  ];
  for (const how of tries) {
    const fresh = t.browser();
    const r = await usePasskey(fresh, device, how);
    assert.equal(r.status, 401);
    assert.deepEqual(r.body, REFUSED);
    assert.equal(fresh.jar.has("mm_account"), false);
  }
  // a passkey the server never saw reads the same
  const stranger = new SoftAuthenticator(t.base);
  stranger.create(mine);
  assert.deepEqual((await usePasskey(t.browser(), stranger)).body, REFUSED);
  // a recorded answer played back: against its own challenge (used up) and against a new one
  const fresh = t.browser();
  const fcsrf = passkeyCsrf((await fresh.get("/login")).text);
  const options = (await fresh.api("/passkeys/sign-in/options", {}, fcsrf)).body;
  const answer = device.get(options);
  assert.equal((await fresh.api("/passkeys/sign-in/verify", { response: answer }, fcsrf)).status, 200);
  const replay = t.browser();
  const rcsrf = passkeyCsrf((await replay.get("/login")).text);
  assert.equal((await replay.api("/passkeys/sign-in/verify", { response: answer }, rcsrf)).status, 400);  // no challenge asked for
  await replay.api("/passkeys/sign-in/options", {}, rcsrf);
  assert.deepEqual((await replay.api("/passkeys/sign-in/verify", { response: answer }, rcsrf)).body, REFUSED);
  await replay.api("/passkeys/sign-in/options", {}, rcsrf);
  assert.equal((await replay.api("/passkeys/sign-in/verify", { response: null }, rcsrf)).status, 401);
  // a counter that goes backwards (a copied passkey) is refused
  assert.deepEqual((await usePasskey(t.browser(), device, { counter: 1 })).body, REFUSED);
  assert.equal((await usePasskey(t.browser(), device, { counter: 50 })).status, 200);
  // as a sign-in's second step, another account's passkey does not do
  const half = t.browser();
  assert.equal((await half.signIn("mmtest_pc")).location, "/login/step");
  assert.deepEqual((await usePasskey(half, theirs, {}, "/login/step")).body, REFUSED);
  assert.equal((await half.get("/")).location, "/login");
  // nor does it confirm a sensitive change on someone else's signed-in browser
  t.clock.advance(11 * 60_000);
  assert.equal((await b.get("/two-step")).location, "/confirm?next=%2Ftwo-step");
  const confirmPage = (await b.get("/confirm?next=%2Ftwo-step")).text;
  const ccsrf = passkeyCsrf(confirmPage);
  let ask = (await b.api("/passkeys/sign-in/options", {}, ccsrf)).body;
  assert.deepEqual((await b.api("/passkeys/sign-in/verify", { next: "/two-step", response: theirs.get(ask) }, ccsrf)).body, REFUSED);
  assert.equal((await b.get("/two-step")).location, "/confirm?next=%2Ftwo-step");
  // adding a passkey when the sign-in is no longer fresh is refused
  assert.equal((await b.api("/passkeys/register/options", {}, ccsrf)).status, 403);
  // the account's own passkey confirms, and leads only to one of our pages
  ask = (await b.api("/passkeys/sign-in/options", {}, ccsrf)).body;
  const confirmed = await b.api("/passkeys/sign-in/verify", { next: "https://evil.example/", response: device.get(ask) }, ccsrf);
  assert.deepEqual(confirmed.body, { next: "/" });
  assert.equal((await b.get("/two-step")).status, 200);
  game.close(), other.close();
  await t.stop();
});

test("passkeys: a lost password on a passkey account still owes the second step, and the passkey is one", async () => {
  const t = await accountSetup({ passkeys: true });
  const game = await user(t.mm.port, "mmtest_pe");
  const id = game.auth.player.id;
  const device = new SoftAuthenticator(t.base);
  const b = t.browser();
  await b.signIn("mmtest_pe");
  await addPasskey(b, device);
  const codes = codesIn((await b.get("/recovery-codes/new")).text);
  const lost = t.browser();
  assert.equal((await lost.post("/recover", { name: "mmtest_pe", code: codes[0], password: "new-test-only-pw", again: "new-test-only-pw" })).location, "/login/step");
  assert.equal(t.store.verifyPassword("mmtest_pe", PW), id);
  const done = await usePasskey(lost, device, {}, "/login/step");
  assert.deepEqual(done.body, { next: "/?done=recovered" });
  assert.equal(t.store.verifyPassword("mmtest_pe", "new-test-only-pw"), id);
  assert.match((await lost.get("/sessions")).text, /recovery code, passkey/);
  assert.equal(t.store.acct.recoveryCodesLeft(id), 9);
  await t.stop();
});
