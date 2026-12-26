// Shared by the account pages' tests: a service with the account listener on a free port of 127.0.0.1, a clock the
// test moves, and a small browser (a cookie jar, forms with the page's CSRF token). Test accounts: mmtest_* with
// test-only passwords.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { AccountServer } from "../src/account-web.mjs";
import { base32Decode, codeAt, stepOf } from "../src/totp.mjs";
import { service, testClock } from "./helpers.mjs";

// The key that seals authenticator setup keys, made for this test run.
export const KEY = randomBytes(32);

// An authenticator app for a test account, switched on without the pages. code() is the next code the app would
// show: it moves the test's clock half a minute on first, because each code works once.
export function authenticator(t, playerId) {
  const setup = t.mm.accounts.totpStart(playerId);
  const secret = base32Decode(setup.key);
  const code = () => {
    t.clock.advance(30_000);
    return codeAt(secret, stepOf(t.clock.now()));
  };
  assert.equal(t.mm.accounts.totpConfirm(playerId, code()), true);
  return { key: setup.key, secret, code };
}

export const PW = "test-only-pw";
export const csrfIn = (html) => html.match(/name="csrf" value="([^"]+)"/)?.[1] ?? "";

// The token the passkey buttons of a page carry for the script's requests.
export const passkeyCsrf = (html) => html.match(/data-csrf="([^"]+)"/)?.[1] ?? "";

export function browser(base, fixed = {}) {
  const jar = new Map();
  const send = async (method, path, body, headers) => {
    const res = await fetch(base + path, { method, redirect: "manual", headers: { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "), ...fixed, ...headers }, body });
    const setCookie = res.headers.getSetCookie();
    for (const c of setCookie) {
      const [pair, ...attrs] = c.split("; ");
      const i = pair.indexOf("=");
      if (attrs.includes("Max-Age=0")) jar.delete(pair.slice(0, i));
      else jar.set(pair.slice(0, i), pair.slice(i + 1));
    }
    return { status: res.status, location: res.headers.get("location"), headers: res.headers, setCookie, text: await res.text() };
  };
  const raw = (method, path, form = null, headers = {}) => send(method, path, form ? new URLSearchParams(form).toString() : undefined,
    { ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}), ...headers });
  const b = {
    jar, raw,
    // what the pages' script sends: JSON with the page's token in a header; the answer's JSON is in .body
    api: async (path, body, csrf, headers = {}) => {
      const r = await send("POST", path, JSON.stringify(body ?? {}), { "content-type": "application/json", "x-csrf": csrf, ...headers });
      try {
        r.body = JSON.parse(r.text);
      } catch {
        r.body = null;
      }
      return r;
    },
    get: (path, headers) => raw("GET", path, null, headers),
    // posts a form with the CSRF token of the page `from` (as a person would: open the page, send its form)
    post: async (path, form = {}, from = path, headers = {}) => raw("POST", path, { csrf: csrfIn((await raw("GET", from)).text), ...form }, headers),
    signIn: (name, password = PW) => b.post("/login", { name, password })
  };
  return b;
}

// passkeys: true serves the pages as http://localhost:PORT, a name browsers allow passkeys on without TLS (a passkey
// belongs to a host name, and the pages take theirs from the config, never from a request).
export async function accountSetup({ passkeys = false, ...config } = {}, options = {}) {
  const clock = testClock();
  const { mm, store } = await service({ now: clock.now, accountKey: KEY, ...options });
  const web = await new AccountServer({ mm, config: { enabled: true, port: 0, ...config }, now: clock.now }).start();
  let base = `http://127.0.0.1:${web.port}`;
  if (passkeys) {
    base = `http://localhost:${web.port}`;
    web.config.origin = base;
    web.usePasskeys();
  }
  return { mm, store, web, clock, base, browser: (fixed) => browser(base, fixed), stop: async () => { await web.stop(); await mm.stop(); } };
}

// The same page twice, but for the tokens that differ on every load.
export const stable = (html) => html.replace(/name="csrf" value="[^"]+"/g, "");
