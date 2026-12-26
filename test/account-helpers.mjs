// Shared by the account pages' tests: a service with the account listener on a free port of 127.0.0.1, a clock the
// test moves, and a small browser (a cookie jar, forms with the page's CSRF token). Test accounts: mmtest_* with
// test-only passwords.
import { AccountServer } from "../src/account-web.mjs";
import { service, testClock } from "./helpers.mjs";

export const PW = "test-only-pw";
export const csrfIn = (html) => html.match(/name="csrf" value="([^"]+)"/)?.[1] ?? "";

export function browser(base, fixed = {}) {
  const jar = new Map();
  const raw = async (method, path, form = null, headers = {}) => {
    const res = await fetch(base + path, { method, redirect: "manual",
      headers: { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "), ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}), ...fixed, ...headers },
      body: form ? new URLSearchParams(form).toString() : undefined });
    const setCookie = res.headers.getSetCookie();
    for (const c of setCookie) {
      const [pair, ...attrs] = c.split("; ");
      const i = pair.indexOf("=");
      if (attrs.includes("Max-Age=0")) jar.delete(pair.slice(0, i));
      else jar.set(pair.slice(0, i), pair.slice(i + 1));
    }
    return { status: res.status, location: res.headers.get("location"), headers: res.headers, setCookie, text: await res.text() };
  };
  const b = {
    jar, raw,
    get: (path, headers) => raw("GET", path, null, headers),
    // posts a form with the CSRF token of the page `from` (as a person would: open the page, send its form)
    post: async (path, form = {}, from = path, headers = {}) => raw("POST", path, { csrf: csrfIn((await raw("GET", from)).text), ...form }, headers),
    signIn: (name, password = PW) => b.post("/login", { name, password })
  };
  return b;
}

export async function accountSetup(config = {}, options = {}) {
  const clock = testClock();
  const { mm, store } = await service({ now: clock.now, ...options });
  const web = await new AccountServer({ mm, config: { enabled: true, port: 0, ...config }, now: clock.now }).start();
  const base = `http://127.0.0.1:${web.port}`;
  return { mm, store, web, clock, base, browser: (fixed) => browser(base, fixed), stop: async () => { await web.stop(); await mm.stop(); } };
}

// The same page twice, but for the tokens that differ on every load.
export const stable = (html) => html.replace(/name="csrf" value="[^"]+"/g, "");
