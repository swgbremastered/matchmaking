// The account pages: an HTTP listener of its own (config `account`, off by default, 127.0.0.1 when on), meant to sit
// behind a TLS reverse proxy on a name of its own (account.example.com). A player signs in with the account's name
// and password, changes the password, sees where the account is signed in and ends those sign-ins, and makes
// recovery codes for a lost password.
//
// Like the admin dashboard: server-rendered pages and plain forms; a random session token in an HttpOnly,
// SameSite=Strict cookie (kept as a hash in the database, so a restart signs nobody out); every form carries a CSRF
// token; a POST from another origin is refused. The cookie has no Domain, and with TLS it carries the __Host- prefix,
// so no other name under the same domain can read or plant it. A session token never appears in an address.
import http from "node:http";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { WindowLimiter } from "./limits.mjs";
import { AuthError } from "./accounts.mjs";
import { RECOVERY_CODES } from "./account-store.mjs";
import { clientIp, cookies, esc, isHttps, listen, page, readForm, when } from "./web-util.mjs";

export const ACCOUNT_DEFAULTS = Object.freeze({
  enabled: false, host: "127.0.0.1", port: 4321, origin: "", secureCookie: "auto", trustProxy: false, sessionDays: 14,
  freshMinutes: 10, loginPerIpPerMinute: 10, requestsPerMinute: 120
});

// The pages' own headers (the other listeners keep web-util's, which allow no script at all).
export const ACCOUNT_HEADERS = Object.freeze({
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  "x-robots-tag": "noindex, nofollow",
  "cache-control": "no-store"
});

const SESSION = "mm_account";
const PRE = "mm_account_pre";  // the CSRF token of the forms shown before a sign-in

const same = (a, b) => typeof a === "string" && typeof b === "string" && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const csrfOf = (token) => createHmac("sha256", token).update("csrf").digest("base64url");

// What a page says after a change. An address names one of these; it never carries the text itself.
const NOTES = Object.freeze({
  password: "The password is changed. Every other sign-in of this account has ended.",
  recovered: "The password is changed and you are signed in. Every other sign-in of this account has ended. That recovery code is used up.",
  ended: "That sign-in has ended.",
  confirmed: "Confirmed."
});

// Where a sign-in or a confirmation may send the browser afterwards: our own pages only.
const NEXT = new Set(["/", "/password", "/sessions", "/recovery-codes"]);
const nextOf = (value) => (NEXT.has(String(value ?? "")) ? String(value) : "/");

// "Firefox on Windows" from a User-Agent, for the list of sign-ins (the whole string is never shown).
export function describeAgent(agent) {
  const a = String(agent ?? "");
  const browser = /Edg\//.test(a) ? "Edge" : /OPR\//.test(a) ? "Opera" : /Firefox\//.test(a) ? "Firefox" : /Chrome\//.test(a) ? "Chrome" : /Safari\//.test(a) ? "Safari" : "A browser";
  const system = /Windows/.test(a) ? "Windows" : /Android/.test(a) ? "Android" : /iPhone|iPad/.test(a) ? "iOS" : /Mac OS X/.test(a) ? "macOS" : /Linux/.test(a) ? "Linux" : "";
  return system ? `${browser} on ${system}` : browser;
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export class AccountServer {
  constructor({ mm, config = {}, now = () => Date.now(), log = null }) {
    this.mm = mm;
    this.store = mm.store;
    this.accounts = mm.accounts;
    this.db = mm.store.acct;
    this.config = { ...ACCOUNT_DEFAULTS, ...config };
    this.now = now;
    this.log = log;
    this.loginLimit = new WindowLimiter({ limit: this.config.loginPerIpPerMinute, windowMs: 60_000, now });
    this.requestLimit = new WindowLimiter({ limit: this.config.requestsPerMinute, windowMs: 60_000, now });
    this.sweepTimer = null;
  }

  async start() {
    this.server = http.createServer((req, res) => {
      this.route(req, res).catch((error) => {
        if (!res.headersSent) this.html(req, res, error.status ?? 500, page("Error", `<p class="bad">${esc(error.status ? error.message : "Something went wrong.")}</p>`));
        if (!error.status) this.log?.event("error", "account_error", { error: error.message });
      });
    });
    this.server.headersTimeout = 10_000;
    this.server.requestTimeout = 15_000;
    this.port = await listen(this.server, this.config.port, this.config.host);
    this.sweepTimer = setInterval(() => [this.loginLimit, this.requestLimit].forEach((l) => l.sweep()), 60_000);
    this.sweepTimer.unref();
    return this;
  }

  async stop() {
    clearInterval(this.sweepTimer);
    if (this.server) await new Promise((resolve) => this.server.close(resolve));
  }

  // ---- answers ----------------------------------------------------------------------------------------------------
  secure(req) {
    return this.config.secureCookie === true || (this.config.secureCookie === "auto" && isHttps(req, this.config.trustProxy));
  }

  headers(req, extra = {}) {
    return { ...ACCOUNT_HEADERS, ...(this.secure(req) ? { "strict-transport-security": "max-age=31536000" } : {}), ...extra };
  }

  html(req, res, status, body, headers = {}) {
    res.writeHead(status, this.headers(req, { "content-type": "text/html; charset=utf-8", ...headers })).end(body);
  }

  redirect(req, res, to, headers = {}) {
    res.writeHead(303, this.headers(req, { location: to, ...headers })).end();
  }

  // Over TLS the cookie is named __Host-...: a browser takes such a cookie only with Secure, Path=/ and no Domain,
  // so another name under the same domain cannot set one for this host.
  cookieName(req, name) {
    return this.secure(req) ? `__Host-${name}` : name;
  }

  cookie(req, name, value, maxAgeS) {
    return `${this.cookieName(req, name)}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeS}${this.secure(req) ? "; Secure" : ""}`;
  }

  // The origin the pages are served from: the configured one, else what the request says.
  origin(req) {
    return this.config.origin || `${isHttps(req, this.config.trustProxy) ? "https" : "http"}://${req.headers.host ?? ""}`;
  }

  // ---- the session ------------------------------------------------------------------------------------------------
  session(req) {
    const token = cookies(req)[this.cookieName(req, SESSION)];
    const s = this.db.webSession(token, this.now());
    if (!s) return null;
    const player = this.store.player(s.playerId);
    if (!player) return null;
    return { ...s, token, player, csrf: csrfOf(token), fresh: this.now() - s.authAt <= this.config.freshMinutes * 60_000 };
  }

  // A new session for this browser (after a sign-in, and again after a password change: the token is never reused).
  open(req, playerId, method) {
    const ttlMs = this.config.sessionDays * 86_400_000;
    const token = this.db.openWebSession(playerId, { now: this.now(), ttlMs, ip: clientIp(req, this.config.trustProxy),
      agent: String(req.headers["user-agent"] ?? "").slice(0, 200), method });
    return [this.cookie(req, SESSION, token, Math.round(ttlMs / 1000)), this.cookie(req, PRE, "", 0)];
  }

  // ---- requests ---------------------------------------------------------------------------------------------------
  async route(req, res) {
    const url = new URL(req.url, "http://account.invalid");
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const ip = clientIp(req, this.config.trustProxy);
    // the pages answer on their own name only (a passkey belongs to that name)
    if (this.config.origin && req.headers.host !== new URL(this.config.origin).host) throw new HttpError(421, "This is not the account pages' address.");
    if (!this.requestLimit.take(ip)) return this.html(req, res, 429, page("Slow down", "<p>Too many requests; wait a minute.</p>"), { "retry-after": "60" });
    if (req.method !== "GET" && req.method !== "POST") throw new HttpError(405, "Not allowed.");
    if (req.method === "POST") {
      // a form sent from another site is refused before anything is read
      const origin = req.headers.origin;
      const site = req.headers["sec-fetch-site"];
      if ((origin !== undefined && origin !== this.origin(req)) || (site !== undefined && site !== "same-origin" && site !== "none"))
        throw new HttpError(403, "That form came from another site.");
    }
    const s = this.session(req);
    const form = req.method === "POST" ? await readForm(req) : null;
    // before a sign-in
    if (path === "/login" || path === "/recover") {
      if (s) return this.redirect(req, res, "/");
      if (form && !same(form.csrf, cookies(req)[this.cookieName(req, PRE)])) return this.preForm(req, res, path, { error: "The form expired; try again.", status: 403 });
      if (!form) return this.preForm(req, res, path, { next: url.searchParams.get("next") });
      if (!this.loginLimit.take(ip)) return this.preForm(req, res, path, { error: "Too many tries; wait a minute.", status: 429 });
      return path === "/login" ? this.login(req, res, form, ip) : this.recover(req, res, form, ip);
    }
    if (!s) {
      if (req.method === "GET") return this.redirect(req, res, NEXT.has(path) && path !== "/" ? `/login?next=${encodeURIComponent(path)}` : "/login");
      throw new HttpError(401, "Sign in again.");
    }
    if (form && !same(form.csrf, s.csrf)) throw new HttpError(403, "The form expired; go back and reload.");
    const note = NOTES[url.searchParams.get("done")] ?? "";
    switch (`${req.method} ${path}`) {
      case "GET /": return this.html(req, res, 200, this.frame(s, "Your account", this.homeBody(s), note));
      case "POST /logout":
        this.db.closeWebSession(s.playerId, s.hash);
        return this.redirect(req, res, "/login", { "set-cookie": this.cookie(req, SESSION, "", 0) });
      case "GET /confirm": return this.confirmPage(req, res, s, nextOf(url.searchParams.get("next")));
      case "POST /confirm": return this.confirm(req, res, s, form, ip);
      case "GET /password": return this.passwordPage(req, res, s);
      case "POST /password": return this.password(req, res, s, form, ip);
      case "GET /sessions": return this.html(req, res, 200, this.frame(s, "Where you are signed in", this.sessionsBody(s), note));
      case "POST /sessions/end": return this.endSession(req, res, s, form);
      case "POST /sessions/end-all":
        this.accounts.signOutEverywhere(s.playerId);
        this.log?.event("info", "account_signed_out_everywhere", { player: s.player.name, ip });
        return this.redirect(req, res, "/login", { "set-cookie": this.cookie(req, SESSION, "", 0) });
      case "GET /recovery-codes": return this.html(req, res, 200, this.frame(s, "Recovery codes", this.recoveryBody(s), note));
      case "POST /recovery-codes": return this.newRecoveryCodes(req, res, s);
      default: throw new HttpError(404, "Not found.");
    }
  }

  // ---- signing in -------------------------------------------------------------------------------------------------
  // The sign-in form or the lost-password form, each with a fresh CSRF token in the form and in a cookie.
  preForm(req, res, path, { error = "", status = 200, next = "" } = {}) {
    const csrf = randomBytes(18).toString("base64url");
    const hidden = `<input type="hidden" name="csrf" value="${csrf}">`;
    const bad = error ? `<p class="bad">${esc(error)}</p>` : "";
    const body = path === "/login"
      ? `<div class="login"><h1>SWGB Remastered account</h1>${bad}
<form method="post" action="/login">${hidden}<input type="hidden" name="next" value="${esc(nextOf(next))}">
<label>Account name<br><input name="name" autocomplete="username" required maxlength="64"></label>
<label>Password<br><input name="password" type="password" autocomplete="current-password" required></label>
<button>Sign in</button></form>
<p><a href="/recover">Lost your password?</a></p>
<p class="muted">This is the account you play online with. New accounts are made in the game.</p></div>`
      : `<div class="login"><h1>Lost your password</h1>${bad}
<p>With one of your recovery codes you can set a new password. Each code works once.</p>
<form method="post" action="/recover">${hidden}
<label>Account name<br><input name="name" autocomplete="username" required maxlength="64"></label>
<label>Recovery code<br><input name="code" autocomplete="off" required maxlength="40" placeholder="XXXX-XXXX-XXXX-XXXX"></label>
<label>New password<br><input name="password" type="password" autocomplete="new-password" required></label>
<label>New password again<br><input name="again" type="password" autocomplete="new-password" required></label>
<button>Set the new password</button></form>
<p><a href="/login">Back to signing in</a></p>
<p class="muted">Without a recovery code we cannot tell that an account is yours, so we cannot reset its password.</p></div>`;
    this.html(req, res, status, page(path === "/login" ? "Sign in" : "Lost your password", body), { "set-cookie": this.cookie(req, PRE, csrf, 900) });
  }

  // What a refused sign-in says: the same words for a wrong name as for a wrong password.
  refusal(error) {
    if (!(error instanceof AuthError)) throw error;
    const locked = error.reason === "account_locked";
    return { status: locked ? 429 : 401, error: `${error.message[0].toUpperCase()}${error.message.slice(1)}.` };
  }

  login(req, res, form, ip) {
    const name = String(form.name ?? "").slice(0, 64);
    let playerId;
    try {
      playerId = this.accounts.passwordStep(name, form.password);
    } catch (error) {
      this.log?.event("warn", "account_login_refused", { name, ip, reason: error.reason });
      return this.preForm(req, res, "/login", { ...this.refusal(error), next: form.next });
    }
    this.accounts.signedIn(name);
    this.log?.event("info", "account_login", { player: this.store.player(playerId).name, ip });
    return this.redirect(req, res, nextOf(form.next), { "set-cookie": this.open(req, playerId, "password") });
  }

  recover(req, res, form, ip) {
    const name = String(form.name ?? "").slice(0, 64);
    if (form.password !== form.again) return this.preForm(req, res, "/recover", { error: "The two new passwords are not the same.", status: 400 });
    let playerId;
    try {
      playerId = this.accounts.recoverPassword(name, form.code, form.password);
    } catch (error) {
      this.log?.event("warn", "account_recover_refused", { name, ip, reason: error.reason });
      if (error.reason === "bad_new_password") return this.preForm(req, res, "/recover", { error: `${error.message}.`, status: 400 });
      return this.preForm(req, res, "/recover", this.refusal(error));
    }
    return this.redirect(req, res, "/?done=recovered", { "set-cookie": this.open(req, playerId, "recovery code") });
  }

  // ---- a fresh sign-in before a sensitive change ------------------------------------------------------------------
  confirmPage(req, res, s, next, error = "", status = 200) {
    this.html(req, res, status, this.frame(s, "Confirm it is you", `<section><h2>Confirm it is you</h2>${error ? `<p class="bad">${esc(error)}</p>` : ""}
<p>Type your password again to go on.</p>
<form method="post" action="/confirm" class="stack">${this.csrf(s)}<input type="hidden" name="next" value="${esc(next)}">
<label>Password<br><input name="password" type="password" autocomplete="current-password" required></label>
<button>Confirm</button></form></section>`));
  }

  confirm(req, res, s, form, ip) {
    const next = nextOf(form.next);
    if (!this.loginLimit.take(ip)) return this.confirmPage(req, res, s, next, "Too many tries; wait a minute.", 429);
    try {
      this.accounts.passwordStep(s.player.name, form.password);
    } catch (error) {
      const r = this.refusal(error);
      return this.confirmPage(req, res, s, next, r.status === 429 ? r.error : "Wrong password.", r.status);
    }
    this.accounts.signedIn(s.player.name);
    this.db.confirmWebSession(s.hash, this.now());
    return this.redirect(req, res, next);
  }

  // ---- pages ------------------------------------------------------------------------------------------------------
  frame(s, title, body, note = "") {
    const nav = `<header><h1>SWGB Remastered account</h1><nav><a href="/">Overview</a><a href="/password">Password</a>
<a href="/sessions">Signed in</a><a href="/recovery-codes">Recovery codes</a></nav>
<form class="inline" method="post" action="/logout">${this.csrf(s)}<span class="muted">${esc(s.player.name)}</span> <button>Sign out</button></form></header>`;
    return page(`${title} - SWGB Remastered account`, `<style>form.stack{display:grid;gap:8px;max-width:340px}code.codes{display:block;white-space:pre;font-size:16px;line-height:1.7}</style>
${note ? `<section><p>${esc(note)}</p></section>` : ""}${body}`, { nav });
  }

  csrf(s) {
    return `<input type="hidden" name="csrf" value="${esc(s.csrf)}">`;
  }

  homeBody(s) {
    const left = this.db.recoveryCodesLeft(s.playerId);
    const web = this.db.webSessions(s.playerId, this.now()).length;
    const game = this.db.gameSessions(s.playerId, Date.now()).length;
    return `<section><h2>${esc(s.player.name)}</h2><p>This is the account you play online with.</p></section>
<section><h2>Password</h2><p><a href="/password">Change the password</a></p></section>
<section><h2>Recovery codes</h2><p>${left ? `${left} of ${RECOVERY_CODES} codes are unused.` : "You have no recovery codes. <b>Without one, a lost password cannot be reset.</b>"}
<a href="/recovery-codes">${left ? "See or replace them" : "Make recovery codes"}</a></p></section>
<section><h2>Where you are signed in</h2><p>${web} browser${web === 1 ? "" : "s"} and ${game} game sign-in${game === 1 ? "" : "s"}. <a href="/sessions">See them</a></p></section>`;
  }

  passwordPage(req, res, s, error = "", status = 200) {
    const { passwordMin } = this.store.rules;
    this.html(req, res, status, this.frame(s, "Password", `<section><h2>Change the password</h2>${error ? `<p class="bad">${esc(error)}</p>` : ""}
<p>Changing it signs the account out everywhere else, the game included.</p>
<form method="post" action="/password" class="stack">${this.csrf(s)}
<label>Password now<br><input name="current" type="password" autocomplete="current-password" required></label>
<label>New password (at least ${passwordMin} characters)<br><input name="password" type="password" autocomplete="new-password" required></label>
<label>New password again<br><input name="again" type="password" autocomplete="new-password" required></label>
<button>Change the password</button></form></section>`));
  }

  password(req, res, s, form, ip) {
    if (!this.loginLimit.take(ip)) return this.passwordPage(req, res, s, "Too many tries; wait a minute.", 429);
    try {
      this.accounts.passwordStep(s.player.name, form.current);
    } catch (error) {
      const r = this.refusal(error);
      return this.passwordPage(req, res, s, r.status === 429 ? r.error : "The password now is wrong.", r.status);
    }
    this.accounts.signedIn(s.player.name);
    if (form.password !== form.again) return this.passwordPage(req, res, s, "The two new passwords are not the same.", 400);
    if (form.password === form.current) return this.passwordPage(req, res, s, "That is the password you have now.", 400);
    try {
      this.store.checkPassword(form.password);
    } catch (error) {
      return this.passwordPage(req, res, s, `${error.message}.`, 400);
    }
    this.accounts.changePassword(s.playerId, form.password);
    return this.redirect(req, res, "/?done=password", { "set-cookie": this.open(req, s.playerId, "password") });
  }

  sessionsBody(s) {
    const end = (kind, hash) => `<form class="inline" method="post" action="/sessions/end">${this.csrf(s)}<input type="hidden" name="kind" value="${kind}">
<input type="hidden" name="id" value="${esc(hash.slice(0, 16))}"><button>Sign out</button></form>`;
    const web = this.db.webSessions(s.playerId, this.now());
    const game = this.db.gameSessions(s.playerId, Date.now());
    return `<section><h2>Browsers</h2><table><tr><th>Browser</th><th>Address</th><th>Signed in</th><th>Last seen</th><th></th></tr>
${web.map((w) => `<tr><td>${esc(describeAgent(w.agent))}${w.hash === s.hash ? " <b>(this one)</b>" : ""}</td><td>${esc(w.ip ?? "")}</td>
<td>${when(w.createdAt)}</td><td>${when(w.seenAt)}</td><td>${w.hash === s.hash ? "" : end("web", w.hash)}</td></tr>`).join("")}</table></section>
<section><h2>The game</h2><p class="muted">A game that keeps you signed in stays so for 30 days.</p>
<table><tr><th>Program</th><th>Address</th><th>Signed in</th><th>Last used</th><th></th></tr>
${game.length ? game.map((g) => `<tr><td>${g.client ? `Game ${esc(g.client)}` : "Game"}</td><td>${esc(g.ip ?? "")}</td><td>${when(g.createdAt)}</td><td>${when(g.seenAt)}</td>
<td>${end("game", g.hash)}</td></tr>`).join("") : `<tr><td class="muted" colspan="5">The game is not signed in anywhere.</td></tr>`}</table>
<p class="muted">Times are UTC.</p></section>
<section><h2>Sign out everywhere</h2><p>Ends every sign-in above, this browser included, and closes the game's connection.</p>
<form method="post" action="/sessions/end-all">${this.csrf(s)}<button>Sign out everywhere</button></form></section>`;
  }

  endSession(req, res, s, form) {
    const id = String(form.id ?? "");
    if (!/^[0-9a-f]{16}$/.test(id)) throw new HttpError(400, "No such sign-in.");
    if (form.kind === "game") this.accounts.closeGameSession(s.playerId, id);
    else if (!s.hash.startsWith(id)) this.db.closeWebSession(s.playerId, id);
    return this.redirect(req, res, "/sessions?done=ended");
  }

  recoveryBody(s) {
    const left = this.db.recoveryCodesLeft(s.playerId);
    return `<section><h2>Recovery codes</h2>
<p>A recovery code sets a new password when you have lost yours. Each code works once. We keep no copy that can be shown again, so store them where you will find them: a password manager, or on paper.</p>
<p>${left ? `${left} of ${RECOVERY_CODES} codes are unused.` : "You have no recovery codes."}</p>
<form method="post" action="/recovery-codes">${this.csrf(s)}<button>${left ? "Replace them with ten new codes" : "Make ten recovery codes"}</button></form>
${left ? `<p class="muted">New codes make the old ones useless.</p>` : ""}</section>`;
  }

  newRecoveryCodes(req, res, s) {
    if (!s.fresh) return this.redirect(req, res, "/confirm?next=%2Frecovery-codes");
    const codes = this.db.newRecoveryCodes(s.playerId, this.now());
    this.log?.event("info", "recovery_codes_made", { player: s.player.name });
    return this.html(req, res, 200, this.frame(s, "Recovery codes", `<section><h2>Your new recovery codes</h2>
<p><b>Save them now.</b> They are shown this once; older codes no longer work.</p>
<code class="codes">${codes.map(esc).join("\n")}</code>
<p><a href="/">Done</a></p></section>`));
  }
}
