// The account pages: an HTTP listener of its own (config `account`, off by default, 127.0.0.1 when on), meant to sit
// behind a TLS reverse proxy on a name of its own (account.example.com). A player signs in with a passkey or with the
// account's name and password (and, with two-step sign-in, a code), changes the password, adds an authenticator app
// and passkeys, sees where the account is signed in and ends those sign-ins, and makes recovery codes.
//
// Like the admin dashboard: server-rendered pages and plain forms; a random session token in an HttpOnly,
// SameSite=Strict cookie (kept as a hash in the database, so a restart signs nobody out); every form carries a CSRF
// token; a POST from another origin is refused. The cookie has no Domain, and with TLS it carries the __Host- prefix,
// so no other name under the same domain can read or plant it. A session token never appears in an address.
//
// One script of our own (/account.js, src/account-client.js) runs here and nowhere else on the server: passkeys need
// the browser's API. The pages allow scripts from their own address only, and none inline.
import http from "node:http";
import { readFileSync } from "node:fs";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { WindowLimiter } from "./limits.mjs";
import { AuthError } from "./accounts.mjs";
import { RECOVERY_CODES, sha256 } from "./account-store.mjs";
import { MAX_PASSKEYS, Passkeys, passkeyName } from "./passkeys.mjs";
import { clientIp, cookies, esc, isHttps, listen, readForm, readJson, when } from "./web-util.mjs";
import { ASSETS, accountPage } from "./account-look.mjs";
import { normalEmail } from "./mail.mjs";
import { privacyBody } from "./privacy.mjs";

export const ACCOUNT_DEFAULTS = Object.freeze({
  enabled: false, host: "127.0.0.1", port: 4321, origin: "", secureCookie: "auto", trustProxy: false, sessionDays: 14,
  freshMinutes: 10, loginPerIpPerMinute: 10, requestsPerMinute: 120, keyFile: "", siteName: "SWGB Remastered", siteUrl: "",
  operator: "", contact: "", privacyDraft: true, backupDays: 14
});

// The pages' own headers (the other listeners keep web-util's, which allow no script at all).
export const ACCOUNT_HEADERS = Object.freeze({
  "content-security-policy": "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'unsafe-inline'; img-src 'self' data:; font-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  // "same-origin", not "no-referrer": with that one a browser calls the origin of its own form posts "null"
  "referrer-policy": "same-origin",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  "x-robots-tag": "noindex, nofollow",
  "cache-control": "no-store"
});

const SESSION = "mm_account";
const PRE = "mm_account_pre";    // the CSRF token of the forms shown before a sign-in
const STEP = "mm_account_step";  // a sign-in whose password was right and whose second step is still to come
const STEP_MS = 5 * 60_000;
const CODES_MS = 10 * 60_000;
const SCRIPT = readFileSync(new URL("./account-client.js", import.meta.url));
const SCRIPT_TAG = `<script src="/account.js" defer></script>`;

const same = (a, b) => {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const [x, y] = [Buffer.from(a), Buffer.from(b)];
  return x.length === y.length && timingSafeEqual(x, y);
};
const csrfOf = (token) => createHmac("sha256", token).update("csrf").digest("base64url");

// What a page says after a change. An address names one of these; it never carries the text itself.
const NOTES = Object.freeze({
  reset: "The password is changed and you are signed in. Every other sign-in of this account has ended.",
  emailsent: "We sent a message to that address. Open the link in it to confirm the address; it works for 24 hours.",
  emailoff: "The email address is removed.",
  emailon: "The email address is confirmed.",
  mailbusy: "Too many messages were asked for, so none was sent and nothing was changed. Try again in an hour.",
  linked: "The game is signed in. You can go back to it; this page can be closed.",
  password: "The password is changed. Every other sign-in of this account has ended.",
  recovered: "The password is changed and you are signed in. Every other sign-in of this account has ended. That recovery code is used up.",
  ended: "That sign-in has ended.",
  totp: "The authenticator app is on. From now on a sign-in with the password asks for its code. Every other sign-in of this account has ended.",
  totpoff: "The authenticator app is removed. Every other sign-in of this account has ended.",
  wrongcode: "That code was not right. Wait for the app's next code and try again.",
  passkey: "The passkey is added. Every other sign-in of this account has ended.",
  passkeyoff: "The passkey is removed. Every other sign-in of this account has ended.",
  renamed: "Renamed."
});

// Where a sign-in or a confirmation may send the browser afterwards: our own pages only.
const NEXT = new Set(["/", "/password", "/sessions", "/recovery-codes", "/two-step", "/link", "/email", "/data", "/delete"]);
const nextOf = (value) => (NEXT.has(String(value ?? "")) ? String(value) : "/");
const LINK_TRIES = 10;  // wrong game codes one account may type in a quarter of an hour
const agoText = (ms) => (ms < 60_000 ? "less than a minute ago" : `${Math.floor(ms / 60_000)} minute${ms < 120_000 ? "" : "s"} ago`);
const PRE_PATHS = new Set(["/login", "/recover", "/login/step", "/recover/mail"]);
const LINK_PATHS = new Set(["/reset", "/email/confirm"]);  // where a mailed link leads, signed in or not
const CONFIRM_MS = 24 * 3_600_000;  // a link that confirms an address
const RESET_MS = 30 * 60_000;       // a link that resets a password
// Mail in an hour: links asked for by one account, by one network address, to one mailbox; links in all; and notices
// in all, counted apart so that a flood of links cannot keep a notice of a changed password from going out.
const MAILS = Object.freeze({ perAccount: 3, perIp: 10, perMailbox: 5, links: 200, notices: 200 });
// said before a sign-in (fixed words for a code in the address, never the address's own text)
const PRE_NOTES = Object.freeze({
  deleted: "The account is deleted.",
  mailed: "If that account has a confirmed email address, a link is on its way to it. It works for 30 minutes.",
  confirmed: "The email address is confirmed."
});
// the account's own menu, and which entry each page's title belongs to
const TABS = [["/", "Overview"], ["/link", "Game sign-in"], ["/password", "Password"], ["/two-step", "Two-step sign-in"], ["/sessions", "Signed in"], ["/recovery-codes", "Recovery codes"], ["/email", "Email"], ["/data", "Your data"]];
const TAB_OF = { "Your account": "/", "Sign in to the game": "/link", "Password": "/password", "Two-step sign-in": "/two-step", "Where you are signed in": "/sessions", "Recovery codes": "/recovery-codes", "Email": "/email", "Your data": "/data", "Delete the account": "/data" };
const SIGNED_IN_PATHS = new Set(["/confirm", "/recovery-codes/new"]);  // pages of ours that are no place to arrive at
const API_PATHS = new Set(["/passkeys/sign-in/options", "/passkeys/sign-in/verify", "/passkeys/register/options", "/passkeys/register/verify"]);

// "Firefox on Windows" from a User-Agent, for the list of sign-ins (the whole string is never shown).
export function describeAgent(agent) {
  const a = String(agent ?? "");
  const browser = /Edg\//.test(a) ? "Edge" : /OPR\//.test(a) ? "Opera" : /Firefox\//.test(a) ? "Firefox" : /Chrome\//.test(a) ? "Chrome" : /Safari\//.test(a) ? "Safari" : "A browser";
  const system = /Windows/.test(a) ? "Windows" : /Android/.test(a) ? "Android" : /iPhone|iPad/.test(a) ? "iOS" : /Mac OS X/.test(a) ? "macOS" : /Linux/.test(a) ? "Linux" : "";
  return system ? `${browser} on ${system}` : browser;
}

// A browser offers passkeys on https pages, and on http://localhost for development.
export const passkeyOrigin = (origin) => {
  if (!origin) return false;
  const o = new URL(origin);
  return o.protocol === "https:" || o.hostname === "localhost";
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// Things kept for a few minutes in memory (a sign-in between its two steps, a passkey challenge, recovery codes
// waiting to be shown once): gone at their time, and never more than `max` of them.
class Short {
  constructor(now, max = 20_000) {
    this.now = now;
    this.max = max;
    this.map = new Map();
  }
  set(key, value, ms) {
    if (this.map.size >= this.max) this.sweep();
    if (this.map.size >= this.max) this.map.delete(this.map.keys().next().value);
    this.map.delete(key);
    this.map.set(key, { value, expires: this.now() + ms });
  }
  get(key) {
    const e = this.map.get(key);
    if (!e) return null;
    if (e.expires <= this.now()) {
      this.map.delete(key);
      return null;
    }
    return e.value;
  }
  take(key) {
    const value = this.get(key);
    this.map.delete(key);
    return value;
  }
  delete(key) {
    this.map.delete(key);
  }
  sweep() {
    for (const [key, e] of this.map) if (e.expires <= this.now()) this.map.delete(key);
  }
}

export class AccountServer {
  constructor({ mm, config = {}, now = () => Date.now(), log = null, mailer = null }) {
    this.mailer = mailer;              // src/mail.mjs, or anything with send({ to, subject, text }); null: no email
    this.mm = mm;
    this.store = mm.store;
    this.accounts = mm.accounts;
    this.db = mm.store.acct;
    this.config = { ...ACCOUNT_DEFAULTS, ...config };
    this.now = now;
    this.log = log;
    this.loginLimit = new WindowLimiter({ limit: this.config.loginPerIpPerMinute, windowMs: 60_000, now });
    this.linkTries = new WindowLimiter({ limit: LINK_TRIES, windowMs: 15 * 60_000, now });  // wrong game codes, per account
    const hourly = (limit) => new WindowLimiter({ limit, windowMs: 3_600_000, now });
    this.mailLimits = { account: hourly(MAILS.perAccount), ip: hourly(MAILS.perIp), mailbox: hourly(MAILS.perMailbox), links: hourly(MAILS.links), notices: hourly(MAILS.notices) };
    // a sign-in between its two steps is over when the account's sign-ins are ended (its password may have changed)
    this.accounts.enders.push((playerId) => {
      for (const [key, e] of this.steps.map) if (e.value.playerId === playerId) this.steps.map.delete(key);
    });
    this.requestLimit = new WindowLimiter({ limit: this.config.requestsPerMinute, windowMs: 60_000, now });
    this.steps = new Short(now);       // sha256(step cookie) -> { playerId, name, next, waiting }
    this.challenges = new Short(now);  // who asked -> the passkey challenge they were given
    this.newCodes = new Short(now);    // session hash -> recovery codes to show once
    this.passkeys = null;
    this.sweepTimer = null;
    this.preKey = randomBytes(32);     // signs the tokens of the forms before a sign-in (a restart makes those forms stale)
  }

  async start() {
    this.server = http.createServer((req, res) => {
      this.route(req, res).catch((error) => {
        if (!res.headersSent) this.html(req, res, error.status ?? 500, this.page("Error", `<section class="note bad"><p class="bad">${esc(error.status ? error.message : "Something went wrong.")}</p></section>`));
        if (!error.status) this.log?.event("error", "account_error", { error: error.message });
      });
    });
    this.server.headersTimeout = 10_000;
    this.server.requestTimeout = 15_000;
    this.port = await listen(this.server, this.config.port, this.config.host);
    this.usePasskeys();
    // An https address means a proxy in front: without trustProxy every visitor looks like the proxy, and the limits
    // per network address would count them all as one.
    if (String(this.config.origin).startsWith("https:") && !this.config.trustProxy)
      this.log?.event("warn", "account_proxy", { message: "account.origin is https but account.trustProxy is off: set it to true behind the reverse proxy" });
    this.sweepTimer = setInterval(() => [this.loginLimit, this.requestLimit, this.linkTries, ...Object.values(this.mailLimits), this.steps, this.challenges, this.newCodes].forEach((l) => l.sweep()), 60_000);
    this.sweepTimer.unref();
    return this;
  }

  // Passkeys belong to the pages' own name, so there are none until the config says what it is (account.origin).
  usePasskeys() {
    // the game may now offer "Sign in with browser"; with the pages' address known it is told which page to open
    this.mm.browserUrl = this.config.origin ? `${this.config.origin}/link` : "";
    // ... and where the pages for "Manage account" and "Forgot password?" are (whole addresses: the game adds nothing)
    this.mm.accountPages = this.config.origin ? { account: `${this.config.origin}/`, recover: `${this.config.origin}/recover` } : null;
    this.passkeys = passkeyOrigin(this.config.origin) ? new Passkeys({ db: this.db, origin: this.config.origin, rpName: this.config.siteName, now: this.now }) : null;
  }

  async stop() {
    clearInterval(this.sweepTimer);
    this.mm.browserUrl = null;
    this.mm.accountPages = null;
    if (this.server) await new Promise((resolve) => this.server.close(resolve));
  }

  // ---- answers ----------------------------------------------------------------------------------------------------
  secure(req) {
    // (pages whose own address is https are served over TLS by something in front, whatever that proxy tells us)
    return this.config.secureCookie === true || (this.config.secureCookie === "auto" && (isHttps(req, this.config.trustProxy) || String(this.config.origin).startsWith("https:")));
  }

  headers(req, extra = {}) {
    return { ...ACCOUNT_HEADERS, ...(this.secure(req) ? { "strict-transport-security": "max-age=31536000" } : {}), ...extra };
  }

  html(req, res, status, body, headers = {}) {
    res.writeHead(status, this.headers(req, { "content-type": "text/html; charset=utf-8", ...headers })).end(body);
  }

  json(req, res, status, body, headers = {}) {
    res.writeHead(status, this.headers(req, { "content-type": "application/json", ...headers })).end(JSON.stringify(body));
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
    return [this.cookie(req, SESSION, token, Math.round(ttlMs / 1000)), this.cookie(req, PRE, "", 0), this.cookie(req, STEP, "", 0)];
  }

  // The sign-in between its two steps that this browser is in, or null.
  step(req) {
    const token = cookies(req)[this.cookieName(req, STEP)];
    if (!token) return null;
    const key = sha256(token);
    const value = this.steps.get(key);
    return value ? { ...value, key } : null;
  }

  // ---- requests ---------------------------------------------------------------------------------------------------
  async route(req, res) {
    const url = new URL(req.url, "http://account.invalid");
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const ip = clientIp(req, this.config.trustProxy);
    // the pages answer on their own name only (a passkey belongs to that name)
    if (this.config.origin && req.headers.host !== new URL(this.config.origin).host) throw new HttpError(421, "This is not the account pages' address.");
    if (!this.requestLimit.take(ip)) return this.html(req, res, 429, this.page("Slow down", "<section><p>Too many requests; wait a minute.</p></section>"), { "retry-after": "60" });
    if (req.method !== "GET" && req.method !== "POST") throw new HttpError(405, "Not allowed.");
    if (req.method === "POST") {
      // a form sent from another site is refused before anything is read
      const origin = req.headers.origin;
      const site = req.headers["sec-fetch-site"];
      // ("null" is what a browser sends when it was told to keep the page's address to itself; then its own word
      // that the form is this site's, which a page cannot set, has to be there)
      const ours = origin === undefined || origin === this.origin(req) || (origin === "null" && site === "same-origin");
      if (!ours || (site !== undefined && site !== "same-origin" && site !== "none")) throw new HttpError(403, "That form came from another site.");
    }
    if (path === "/account.js" && req.method === "GET") return res.writeHead(200, this.headers(req, { "content-type": "text/javascript; charset=utf-8" })).end(SCRIPT);
    // the look's own files (two fonts, the icon): the same for everyone, so a browser may keep them
    if (ASSETS.has(path) && req.method === "GET") {
      const [type, bytes] = ASSETS.get(path);
      return res.writeHead(200, this.headers(req, { "content-type": type, "cache-control": "public, max-age=86400" })).end(bytes);
    }
    let s = this.session(req);
    const pre = cookies(req)[this.cookieName(req, PRE)];
    if (API_PATHS.has(path)) return this.api(req, res, path, s, pre, ip);
    const form = req.method === "POST" ? await readForm(req) : null;
    if (form) s = this.session(req);  // the body took its time to come: the session may have been ended meanwhile
    if (path === "/privacy" && req.method === "GET") return this.html(req, res, 200, this.page(`Privacy - ${this.config.siteName} account`, privacyBody(this.config, Boolean(this.mailOn))));
    if (LINK_PATHS.has(path)) return this.mailLink(req, res, path, url, form, pre, ip);
    // before a sign-in
    if (PRE_PATHS.has(path)) {
      if (s) return this.redirect(req, res, "/");
      if (path === "/recover/mail" && !form) return this.redirect(req, res, "/recover");
      if (path === "/login/step" && !this.step(req)) return this.redirect(req, res, "/login");
      if (form && !(this.madePre(pre) && same(form.csrf, pre))) return this.preForm(req, res, path, { error: "The form expired; try again.", status: 403 });
      if (!form) return this.preForm(req, res, path, { next: url.searchParams.get("next"), note: PRE_NOTES[url.searchParams.get("done")] ?? "" });
      if (!this.loginLimit.take(ip)) return this.preForm(req, res, path, { error: "Too many tries; wait a minute.", status: 429 });
      if (path === "/login") return this.login(req, res, form, ip);
      if (path === "/recover/mail") return this.recoverMail(req, res, form, ip);
      return path === "/recover" ? this.recover(req, res, form, ip) : this.loginStep(req, res, form, ip);
    }
    if (!s) {
      // only a page of ours leads to the sign-in; anything else a browser asks for by itself (an icon) is just not there
      if (req.method === "GET" && NEXT.has(path)) return this.redirect(req, res, path === "/" ? "/login" : `/login?next=${encodeURIComponent(path)}`);
      if (req.method === "GET" && !SIGNED_IN_PATHS.has(path)) throw new HttpError(404, "Not found.");
      if (req.method === "GET") return this.redirect(req, res, "/login");
      throw new HttpError(401, "Sign in again.");
    }
    if (form && !same(form.csrf, s.csrf)) throw new HttpError(403, "The form expired; go back and reload.");
    const done = url.searchParams.get("done");
    const note = NOTES[done] ?? "";
    // changes to how the account signs in ask for a fresh sign-in first
    if ((path === "/two-step" || path.startsWith("/two-step/") || path === "/passkeys/rename" || path === "/passkeys/remove" || (path === "/password" && this.accounts.protection(s.playerId).any)) && !s.fresh)
      return this.redirect(req, res, `/confirm?next=${encodeURIComponent(path === "/password" ? path : "/two-step")}`);
    // so do the email address, the download and the deletion
    const again = { "POST /email": "/email", "POST /email/remove": "/email", "POST /email/resend": "/email", "GET /link": "/link", "POST /link": "/link", "POST /link/confirm": "/link", "POST /data/download": "/data", "GET /delete": "/delete", "POST /delete": "/delete" }[`${req.method} ${path}`];
    if (again && !s.fresh) return this.redirect(req, res, `/confirm?next=${encodeURIComponent(again)}`);
    switch (`${req.method} ${path}`) {
      case "GET /": return this.html(req, res, 200, this.frame(s, "Your account", this.homeBody(s), note));
      case "POST /logout":
        this.db.closeWebSession(s.playerId, s.hash);
        return this.redirect(req, res, "/login", { "set-cookie": this.cookie(req, SESSION, "", 0) });
      case "GET /confirm": return this.confirmPage(req, res, s, nextOf(url.searchParams.get("next")));
      case "POST /confirm": return this.confirm(req, res, s, form, ip);
      case "GET /link": return this.linkPage(req, res, s, { note });
      case "POST /link": return this.link(req, res, s, form, ip, false);
      case "POST /link/confirm": return this.link(req, res, s, form, ip, true);
      case "GET /email": return this.emailPage(req, res, s, { note });
      case "POST /email": return this.emailSet(req, res, s, form, ip);
      case "POST /email/resend": return this.emailSet(req, res, s, { address: this.db.email(s.playerId)?.address ?? "" }, ip, true);
      case "POST /email/remove": return this.emailRemove(req, res, s);
      case "GET /data": return this.html(req, res, 200, this.frame(s, "Your data", this.dataBody(s), note));
      case "POST /data/download": return this.download(req, res, s, ip);
      case "GET /delete": return this.deletePage(req, res, s);
      case "POST /delete": return this.deleteAccount(req, res, s, form, ip);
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
      case "GET /recovery-codes/new": return this.showNewCodes(req, res, s);
      case "GET /two-step": return this.html(req, res, 200, this.frame(s, "Two-step sign-in", this.twoStepBody(s), note, done === "wrongcode"));
      case "POST /two-step/authenticator/start": return this.changed(req, res, s, () => this.accounts.totpStart(s.playerId), "/two-step");
      case "POST /two-step/authenticator/confirm": return this.totpConfirm(req, res, s, form);
      case "POST /two-step/authenticator/remove":
        this.accounts.totpRemove(s.playerId);
        this.accounts.protectionChanged(s.playerId, { keepWeb: s.hash });
        this.notice(s.playerId, "the authenticator app was removed from the account");
        return this.redirect(req, res, "/two-step?done=totpoff");
      case "POST /passkeys/rename":
        this.db.renamePasskey(s.playerId, Number(form.id), passkeyName(form.name));
        return this.redirect(req, res, "/two-step?done=renamed");
      case "POST /passkeys/remove":
        if (this.db.removePasskey(s.playerId, Number(form.id))) {
          this.accounts.protectionChanged(s.playerId, { keepWeb: s.hash });
          this.notice(s.playerId, "a passkey was removed from the account");
        }
        this.log?.event("info", "passkey_removed", { player: s.player.name });
        return this.redirect(req, res, "/two-step?done=passkeyoff");
      default: throw new HttpError(404, "Not found.");
    }
  }

  // A change that may be refused with words for the person (an AuthError): done, then on to `to`.
  changed(req, res, s, change, to) {
    try {
      change();
    } catch (error) {
      if (!(error instanceof AuthError)) throw error;
      throw new HttpError(400, `${error.message[0].toUpperCase()}${error.message.slice(1)}.`);
    }
    return this.redirect(req, res, to);
  }

  // ---- signing in -------------------------------------------------------------------------------------------------
  // The token of the forms before a sign-in: random, and signed so that only one made here is taken back.
  newPre() {
    const random = randomBytes(18).toString("base64url");
    return `${random}.${createHmac("sha256", this.preKey).update(random).digest("base64url")}`;
  }

  madePre(token) {
    const [, random, mac] = /^([\w-]{24})\.([\w-]{43})$/.exec(String(token ?? "")) ?? [];
    return Boolean(random) && same(mac, createHmac("sha256", this.preKey).update(random).digest("base64url"));
  }

  passkeyButton(kind, csrf, label, next = "") {
    return this.passkeys ? `<button type="button" data-passkey="${kind}" data-csrf="${esc(csrf)}" data-next="${esc(next)}">${label}</button>` : "";
  }

  // The forms before a sign-in (the sign-in itself, its second step, a lost password), each with a fresh CSRF token
  // in the form and in a cookie.
  preForm(req, res, path, { error = "", status = 200, next = "", note = "" } = {}) {
    // The token this browser already has stays in use (a second tab, or a reload, must not make the first form
    // stale); only a token this server made is kept.
    const had = cookies(req)[this.cookieName(req, PRE)];
    const csrf = this.madePre(had) ? had : this.newPre();
    const hidden = `<input type="hidden" name="csrf" value="${esc(csrf)}">`;
    const bad = `${note ? `<p>${esc(note)}</p>` : ""}${error ? `<p class="bad">${esc(error)}</p>` : ""}`;
    let title = "Sign in";
    let body;
    if (path === "/login") {
      body = `<div class="login"><h1>Sign in</h1>${bad}
${this.passkeys ? `<p>${this.passkeyButton("sign-in", csrf, "Sign in with a passkey", nextOf(next))}</p><p id="passkey-note" class="bad"></p><p class="muted">or with your password:</p>` : ""}
<form method="post" action="/login">${hidden}<input type="hidden" name="next" value="${esc(nextOf(next))}">
<label>Account name<br><input name="name" autocomplete="username" required maxlength="64"></label>
<label>Password<br><input name="password" type="password" autocomplete="current-password" required></label>
<button>Sign in</button></form>
<p><a href="/recover">Lost your password?</a></p>
<p class="muted">This is the account you play online with. New accounts are made in the game.</p></div>`;
    } else if (path === "/login/step") {
      const pending = this.step(req);
      const p = this.accounts.protection(pending.playerId);
      const once = Boolean(pending.waiting && !pending.how);  // a recovery code was the first step
      title = "One more step";
      body = `<div class="login"><h1>One more step</h1>${bad}
<p>This account has two-step sign-in.${pending.waiting ? " Your new password is set once this step is done." : ""}</p>
${p.passkeys ? `<p>${this.passkeyButton("sign-in", csrf, "Use a passkey", pending.next)}</p><p id="passkey-note" class="bad"></p>` : ""}
${once && !p.totp ? "<p>Use your passkey. A recovery code already stood for the password, and a second one is not taken: one sheet of codes is never the whole account.</p>"
    : `<form method="post" action="/login/step">${hidden}
<label>${once ? "Code from your authenticator app (not another recovery code)" : p.totp ? "Code from your authenticator app, or a recovery code" : "A recovery code"}<br>
<input name="code" autocomplete="one-time-code" required maxlength="40" autofocus></label>
<button>Continue</button></form>`}
<p><a href="/login">Start again</a></p></div>`;
    } else {
      title = "Lost your password";
      body = `<div class="login"><h1>Lost your password</h1>${bad}
<p>With one of your recovery codes you can set a new password. Each code works once.</p>
<form method="post" action="/recover">${hidden}
<label>Account name<br><input name="name" autocomplete="username" required maxlength="64"></label>
<label>Recovery code<br><input name="code" autocomplete="off" required maxlength="40" placeholder="XXXX-XXXX-XXXX-XXXX"></label>
<label>New password<br><input name="password" type="password" autocomplete="new-password" required></label>
<label>New password again<br><input name="again" type="password" autocomplete="new-password" required></label>
<button>Set the new password</button></form>
${this.mailOn ? `<h2>Or by email</h2><p>If you gave the account an email address and confirmed it, we send a link to it.</p>
<form method="post" action="/recover/mail">${hidden}
<label>Account name<br><input name="name" autocomplete="username" required maxlength="64"></label>
<button>Send me a link</button></form>` : ""}
<p><a href="/login">Back to signing in</a></p>
<p class="muted">Without a recovery code${this.mailOn ? " or a confirmed email address" : ""} we cannot tell that an account is yours, so we cannot reset its password.</p></div>`;
    }
    this.html(req, res, status, this.page(`${title} - ${this.config.siteName} account`, `${body}${this.passkeys ? SCRIPT_TAG : ""}`), { "set-cookie": this.cookie(req, PRE, csrf, 900) });
  }

  // What a refused sign-in says: the same words for a wrong name as for a wrong password.
  refusal(error) {
    if (!(error instanceof AuthError)) throw error;
    const locked = error.reason === "account_locked" || error.reason === "step_locked";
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
    // with two-step sign-in the password is half of it: nothing is signed in yet
    if (this.accounts.protection(playerId).any) return this.startStep(req, res, { playerId, name, next: nextOf(form.next), waiting: null });
    return this.signedIn(req, res, { playerId, name, next: nextOf(form.next) }, "password", ip);
  }

  startStep(req, res, pending) {
    const token = randomBytes(32).toString("base64url");
    this.steps.set(sha256(token), pending, STEP_MS);
    return this.redirect(req, res, "/login/step", { "set-cookie": this.cookie(req, STEP, token, Math.round(STEP_MS / 1000)) });
  }

  loginStep(req, res, form, ip) {
    const pending = this.step(req);
    let how;
    try {
      // after a recovery code stood for the password, another one is not the second step
      how = this.accounts.secondStep(pending.playerId, form.code, { recovery: !(pending.waiting && !pending.how) });
    } catch (error) {
      this.log?.event("warn", "account_login_refused", { name: pending.name, ip, reason: error.reason });
      return this.preForm(req, res, "/login/step", this.refusal(error));
    }
    return this.signedIn(req, res, pending, `password and ${how}`, ip);
  }

  // The sign-in is whole: a waiting new password is put in place, the browser gets its session.
  signedIn(req, res, pending, method, ip, answer = null) {
    if (pending.key) this.steps.delete(pending.key);
    if (pending.waiting) {
      this.accounts.finishRecovery(pending.playerId, pending.waiting);
      this.notice(pending.playerId, "the password of the account was changed");
    }
    if (pending.name) this.accounts.signedIn(pending.name);
    this.log?.event("info", "account_login", { player: this.store.player(pending.playerId)?.name, ip, method });
    const next = pending.waiting ? `/?done=${pending.how ? "reset" : "recovered"}` : pending.next;
    const headers = { "set-cookie": this.open(req, pending.playerId, pending.waiting ? `${pending.how ?? "recovery code"}, ${method}` : method) };
    return answer ? answer(next, headers) : this.redirect(req, res, next, headers);
  }

  recover(req, res, form, ip) {
    const name = String(form.name ?? "").slice(0, 64);
    if (form.password !== form.again) return this.preForm(req, res, "/recover", { error: "The two new passwords are not the same.", status: 400 });
    let r;
    try {
      r = this.accounts.recoverPassword(name, form.code, form.password);
    } catch (error) {
      this.log?.event("warn", "account_recover_refused", { name, ip, reason: error.reason });
      if (error.reason === "bad_new_password") return this.preForm(req, res, "/recover", { error: `${error.message}.`, status: 400 });
      return this.preForm(req, res, "/recover", this.refusal(error));
    }
    // the recovery code stood for the password; an account with two-step sign-in still owes its second step
    if (r.waiting) return this.startStep(req, res, { playerId: r.playerId, name, next: "/", waiting: r.waiting });
    return this.redirect(req, res, "/?done=recovered", { "set-cookie": this.open(req, r.playerId, "recovery code") });
  }

  // ---- passkeys: the requests the script makes --------------------------------------------------------------------
  async api(req, res, path, s, pre, ip) {
    const fail = (status, error) => this.json(req, res, status, { error });
    try {
      if (req.method !== "POST") return fail(405, "Not allowed.");
      if (!this.passkeys) return fail(404, "Passkeys are not set up on this server.");
      if (!/^application\/json\b/.test(String(req.headers["content-type"] ?? ""))) return fail(415, "Not allowed.");
      if (!(s ? same(req.headers["x-csrf"], s.csrf) : this.madePre(pre) && same(req.headers["x-csrf"], pre))) return fail(403, "The page expired; reload it.");
      const body = await readJson(req);
      if (s && !(s = this.session(req))) return fail(401, "Sign in again.");  // ended while the body came
      const who = s ? `s:${s.hash}` : `p:${sha256(pre)}`;
      switch (path) {
        case "/passkeys/sign-in/options": {
          if (!this.loginLimit.take(ip)) return fail(429, "Too many tries; wait a minute.");
          const options = await this.passkeys.authenticationOptions();
          this.challenges.set(`get:${who}`, options.challenge, STEP_MS);
          return this.json(req, res, 200, options);
        }
        case "/passkeys/sign-in/verify": {
          const challenge = this.challenges.take(`get:${who}`);  // one answer per challenge
          if (!challenge) return fail(400, "That took too long; try again.");
          const playerId = await this.passkeys.authenticate(body.response, challenge);
          if (s) {  // someone signed in confirms it is them: the passkey must be this account's
            if (playerId !== s.playerId) return fail(401, "That passkey was not accepted.");
            this.db.confirmWebSession(s.hash, this.now());
            return this.json(req, res, 200, { next: nextOf(body.next) });
          }
          // as the second step of a sign-in (or of a lost password) it must be that account's passkey
          const pending = this.step(req);
          if (pending && pending.playerId !== playerId) return fail(401, "That passkey was not accepted.");
          return this.signedIn(req, res, pending ?? { playerId, next: nextOf(body.next) }, "passkey", ip, (next, headers) => this.json(req, res, 200, { next }, headers));
        }
        case "/passkeys/register/options": {
          if (!s) return fail(401, "Sign in again.");
          if (!s.fresh) return fail(403, "Reload the page and confirm it is you.");
          const options = await this.passkeys.registrationOptions(s.player);
          this.challenges.set(`create:${who}`, options.challenge, STEP_MS);
          return this.json(req, res, 200, options);
        }
        default: {  // /passkeys/register/verify
          if (!s) return fail(401, "Sign in again.");
          if (!s.fresh) return fail(403, "Reload the page and confirm it is you.");
          const challenge = this.challenges.take(`create:${who}`);
          if (!challenge) return fail(400, "That took too long; try again.");
          await this.passkeys.register(s.player, body.response, challenge, body.name);
          this.log?.event("info", "passkey_added", { player: s.player.name });
          const codes = this.accounts.protectionChanged(s.playerId, { keepWeb: s.hash, added: true });
          this.notice(s.playerId, "a passkey was added to the account");
          if (codes) this.newCodes.set(s.hash, codes, CODES_MS);
          return this.json(req, res, 200, { next: codes ? "/recovery-codes/new" : "/two-step?done=passkey" });
        }
      }
    } catch (error) {
      if (error instanceof AuthError) {
        this.log?.event("warn", "passkey_refused", { ip, reason: error.reason });
        return fail(error.reason === "too_many_passkeys" ? 400 : 401, `${error.message[0].toUpperCase()}${error.message.slice(1)}.`);
      }
      if (error.status) return fail(error.status, "Bad request.");
      this.log?.event("error", "account_error", { error: error.message });
      return fail(500, "Something went wrong.");
    }
  }

  // ---- a fresh sign-in before a sensitive change ------------------------------------------------------------------
  // The password again; with two-step sign-in also a code, or instead of both a passkey.
  confirmPage(req, res, s, next, error = "", status = 200) {
    const p = this.accounts.protection(s.playerId);
    this.html(req, res, status, this.frame(s, "Confirm it is you", `<section><h2>Confirm it is you</h2>${error ? `<p class="bad">${esc(error)}</p>` : ""}
${p.passkeys ? `<p>${this.passkeyButton("sign-in", s.csrf, "Use a passkey", next)}</p><p id="passkey-note" class="bad"></p><p class="muted">or:</p>` : ""}
<form method="post" action="/confirm" class="stack">${this.csrf(s)}<input type="hidden" name="next" value="${esc(next)}">
<label>Password<br><input name="password" type="password" autocomplete="current-password" required></label>
${p.any ? `<label>${p.totp ? "Code from your authenticator app, or a recovery code" : "A recovery code"}<br><input name="code" autocomplete="one-time-code" required maxlength="40"></label>` : ""}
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
    if (this.accounts.protection(s.playerId).any) {
      try {
        this.accounts.secondStep(s.playerId, form.code);
      } catch (error) {
        const r = this.refusal(error);
        return this.confirmPage(req, res, s, next, r.error, r.status);
      }
    }
    this.db.confirmWebSession(s.hash, this.now());
    return this.redirect(req, res, next);
  }

  // ---- "Sign in with browser": the game shows a code, the player types it here ------------------------------------
  // The code comes in a form's body only, never in an address: a link that carried one could be sent to someone, and
  // their confirming it would sign the sender's game in to their account.
  linkPage(req, res, s, { note = "", error = "", status = 200, waiting = null, code = "" } = {}) {
    const body = waiting
      ? `<section><h2>Sign the game in?</h2>
<p>A game is waiting to be signed in as <b>${esc(s.player.name)}</b>:</p>
<table><tr><th>Asked</th><td>${agoText(this.now() - waiting.at)}</td></tr>
<tr><th>From</th><td>${waiting.ip === clientIp(req, this.config.trustProxy) ? "the same network address as this browser" : "<b>a different network address than this browser</b> (another network, or another place)"}</td></tr>
<tr><th>Game version</th><td>${esc(waiting.client || "not said")}</td></tr></table>
<p><b>Only go on if you pressed "Sign in with browser" in your own game just now.</b> If someone else gave you this code, stop:
it would let them play as you. Nobody from the team will ever ask you to type a code here.</p>
<form class="inline" method="post" action="/link/confirm">${this.csrf(s)}<input type="hidden" name="code" value="${esc(code)}"><button>Sign the game in</button></form>
<p><a href="/link">No, stop</a></p></section>`
      : `<section><h2>Sign in to the game</h2>${error ? `<p class="bad">${esc(error)}</p>` : ""}
<p>In the game, press <b>Sign in with browser</b>. It shows a code: type it here.</p>
<form class="stack" method="post" action="/link">${this.csrf(s)}
<label>Code from the game<br><input name="code" autocomplete="off" autocapitalize="characters" spellcheck="false" required maxlength="20" placeholder="XXXX-XXXX" autofocus></label>
<button>Continue</button></form>
<p class="muted">The code works once and for a few minutes. Only type a code that your own game shows you.</p></section>`;
    this.html(req, res, status, this.frame(s, "Sign in to the game", body, note));
  }

  // confirmed false: the typed code is looked up and what waits is shown; true: the player said yes.
  link(req, res, s, form, ip, confirmed) {
    const none = "That code is not waiting. Check it, or press Sign in with browser in the game again for a new one.";
    if (this.linkTries.blocked(s.playerId)) return this.linkPage(req, res, s, { error: "Too many wrong codes; try again in a quarter of an hour.", status: 429 });
    if (!this.loginLimit.take(ip)) return this.linkPage(req, res, s, { error: "Too many tries; wait a minute.", status: 429 });
    const miss = () => {
      this.linkTries.add(s.playerId);
      this.log?.event("warn", "browser_login_refused", { player: s.player.name, ip, reason: "no_such_code" });
      return this.linkPage(req, res, s, { error: none, status: 404 });
    };
    if (!confirmed) {
      const waiting = this.mm.browserLoginWaiting(form.code);
      return waiting ? this.linkPage(req, res, s, { waiting, code: String(form.code) }) : miss();
    }
    const result = this.mm.browserLoginApprove(form.code, s.playerId, s.method);
    if (result.ok) {
      this.log?.event("info", "browser_login_approved", { player: s.player.name, ip });
      return this.redirect(req, res, "/link?done=linked");
    }
    if (result.refused === undefined) return miss();
    return this.linkPage(req, res, s, { error: `The game was not signed in: ${result.refused}.`, status: 403 });
  }

  // ---- email: the address, the links, the notices ------------------------------------------------------------------
  // Mail needs a mail service and the pages' own address (a link has to lead somewhere).
  get mailOn() {
    return Boolean(this.mailer && this.config.origin);
  }

  // May a link be mailed? Counts it against the account, the asker's address, the mailbox and the hour, or counts
  // nothing and says no.
  mayMailLink(account, ip, to) {
    const m = this.mailLimits;
    const keys = [[m.account, account], [m.ip, ip], [m.mailbox, to.toLowerCase()], [m.links, "all"]];
    if (keys.some(([limit, key]) => limit.blocked(key))) return false;
    for (const [limit, key] of keys) limit.take(key);
    return true;
  }

  // Sends without making anyone wait (and without telling the page whether it arrived).
  mail(to, subject, lines) {
    const text = [...lines, "", `${this.config.siteName} account pages: ${this.config.origin}`].join("\n");
    Promise.resolve().then(() => this.mailer.send({ to, subject, text })).then(
      () => this.log?.event("info", "mail_sent", { subject }),
      (error) => this.log?.event("error", "mail_failed", { subject, error: error.message }));
  }

  // A notice of a change, to the account's confirmed address (taken before the change, where the change removes it).
  notice(playerId, what, address = null) {
    if (!this.mailOn) return;
    const to = address ?? this.confirmedEmail(playerId);
    if (!to) return;
    const m = this.mailLimits;
    if (!m.notices.take("all") || !m.mailbox.take(`n:${to.toLowerCase()}`)) return void this.log?.event("warn", "mail_dropped", { subject: what });
    const name = this.store.player(playerId)?.name ?? "";
    this.mail(to, `Your ${this.config.siteName} account: ${what}`, [`Hello${name ? ` ${name}` : ""},`, "", `${what[0].toUpperCase()}${what.slice(1)}.`, "",
      "If this was you, there is nothing to do.", "If it was not you, sign in, change your password and look at where the account is signed in."]);
  }

  confirmedEmail(playerId) {
    const e = this.db.email(playerId);
    return e?.confirmed ? e.address : null;
  }

  emailPage(req, res, s, { note = "", error = "", status = 200 } = {}) {
    const e = this.db.email(s.playerId);
    const body = !this.mailOn
      ? `<section><h2>Email</h2><p>Email is not set up on this server. A lost password can be reset with a recovery code.</p></section>`
      : `<section><h2>Email address</h2>${error ? `<p class="bad">${esc(error)}</p>` : ""}
<p>For a lost password and for notices about your account's security: nothing else is sent, and nobody sees the address.</p>
${e ? `<p><b>${esc(e.address)}</b>: ${e.confirmed ? "confirmed." : "not confirmed yet. Open the link in the message we sent; until then the address is not used."}</p>
<form class="inline" method="post" action="/email/remove">${this.csrf(s)}<button>Remove the address</button></form>
${e.confirmed ? "" : `<form class="inline" method="post" action="/email/resend">${this.csrf(s)}<button>Send the message again</button></form>`}` : "<p>No address yet.</p>"}
<form class="stack" method="post" action="/email">${this.csrf(s)}
<label>${e ? "A different address" : "Email address"}<br><input name="address" type="email" autocomplete="email" required maxlength="254"></label>
<button>${e ? "Change the address" : "Add the address"}</button></form>
<p class="muted">A link sent to this address can set a new password. It never switches off two-step sign-in.</p>
<p class="muted">Changing or removing the address signs the account out everywhere else, the game too: not in the middle of a match.</p></section>`;
    this.html(req, res, status, this.frame(s, "Email", body, note, note === NOTES.mailbusy));
  }

  emailSet(req, res, s, form, ip, again = false) {
    if (!this.mailOn) throw new HttpError(400, "Email is not set up on this server.");
    const address = normalEmail(form.address);
    if (!address) return this.emailPage(req, res, s, { error: "That does not look like an email address.", status: 400 });
    const old = this.confirmedEmail(s.playerId);
    if (again && old) return this.redirect(req, res, "/email");
    // no message, no change: the page never says "sent" for a message that did not go
    if (!this.mayMailLink(s.playerId, ip, address)) return this.redirect(req, res, "/email?done=mailbusy");
    if (!again) {
      if (old && old !== address) this.notice(s.playerId, "the email address of the account was changed", old);
      this.db.setEmail(s.playerId, address, this.now());
      this.accounts.signOutEverywhere(s.playerId, { keepWeb: s.hash, reason: "the account's email address was changed" });
    }
    const token = this.db.newMailToken(s.playerId, "confirm", address, this.now(), CONFIRM_MS);
    // (to an address nobody has confirmed: the message names no account, so it cannot carry a player's chosen words)
    this.mail(address, `Confirm your email address for ${this.config.siteName}`, ["Hello,", "",
      `this address was added to a ${this.config.siteName} account. To confirm it, open:`, "", `${this.config.origin}/email/confirm?t=${token}`, "",
      "The link works for 24 hours. If this was not you, ignore this message: the address is not used unless it is confirmed."]);
    this.log?.event("info", "email_set", { player: s.player.name });
    return this.redirect(req, res, "/email?done=emailsent");
  }

  emailRemove(req, res, s) {
    const old = this.confirmedEmail(s.playerId);
    if (this.db.removeEmail(s.playerId)) {
      if (old) this.notice(s.playerId, "the email address of the account was removed", old);
      this.accounts.signOutEverywhere(s.playerId, { keepWeb: s.hash, reason: "the account's email address was changed" });
      this.log?.event("info", "email_removed", { player: s.player.name });
    }
    return this.redirect(req, res, "/email?done=emailoff");
  }

  // "Send me a link": the same answer whether or not there is such an account, an address, or room under the limits.
  recoverMail(req, res, form, ip) {
    if (!this.mailOn) throw new HttpError(404, "Email is not set up on this server.");
    const name = String(form.name ?? "").slice(0, 64);
    // The page answers first, the same for every name; the looking-up, the link and the message come after, so the
    // time the answer takes tells nothing either.
    setImmediate(() => {
      try {
        const player = this.store.playerByName(name);
        const address = player ? this.confirmedEmail(player.id) : null;
        // (the limits before the link: a link that is not mailed must not replace one that was)
        const sent = Boolean(address) && this.mayMailLink(`reset:${player.id}`, ip, address);
        if (sent) {
          const token = this.db.newMailToken(player.id, "reset", address, this.now(), RESET_MS);
          this.mail(address, `Reset the password of your ${this.config.siteName} account`, [`Hello ${player.name},`, "",
            `a new password was asked for the ${this.config.siteName} account ${player.name}. To set one, open:`, "", `${this.config.origin}/reset?t=${token}`, "",
            "The link works once, for 30 minutes. If the account has two-step sign-in, that is still asked for.",
            "If you did not ask for this, ignore this message: your password stays as it is."]);
        } else this.db.idleMailToken(this.now());
        this.log?.event("info", "reset_mail", { name, ip, sent });
      } catch (error) {
        this.log?.event("error", "reset_mail_failed", { error: error.message });
      }
    });
    return this.redirect(req, res, "/recover?done=mailed");
  }

  // Where a mailed link leads: /email/confirm?t=… and /reset?t=…. The page that opens only shows a form; the token
  // is used when that form is sent (a mail service that opens links to look at them must not use one up), and it
  // travels on in the form, not in an address.
  mailLink(req, res, path, url, form, pre, ip) {
    const kind = path === "/reset" ? "reset" : "confirm";
    const token = String((form ? form.t : url.searchParams.get("t")) ?? "");
    const had = this.madePre(pre) ? pre : this.newPre();
    const show = (body, status = 200) => this.html(req, res, status, this.page(`${kind === "reset" ? "A new password" : "Confirm your address"} - ${this.config.siteName} account`,
      `<div class="login">${body}</div>`), { "set-cookie": this.cookie(req, PRE, had, 900) });
    const dead = () => show(`<h1>That link does not work</h1><p>It may be used up, too old, or replaced by a newer one.</p>
<p><a href="${kind === "reset" ? "/recover" : "/email"}">${kind === "reset" ? "Ask for a new link" : "To the email page"}</a></p>`, 404);
    if (form && !(this.madePre(pre) && same(form.csrf, pre))) return show(`<h1>The form expired</h1><p>Open the link from the message again.</p>`, 403);
    if (form && !this.loginLimit.take(ip)) return show(`<h1>Too many tries</h1><p>Wait a minute, then open the link again.</p>`, 429);
    const found = this.db.mailToken(token, kind, this.now());
    if (!found) return dead();
    // A new password is set by someone who is signed out: this browser's sign-in (of this or another account) would
    // swallow the second step that may follow. The link is not used up by this.
    const here = kind === "reset" ? this.session(req) : null;
    if (here) return show(`<h1>Sign out first</h1><p>This browser is signed in as <b>${esc(here.player.name)}</b>. Sign out, then open the link from the message again.</p>
<form method="post" action="/logout">${this.csrf(here)}<button>Sign out</button></form>`, 409);
    const hidden = `<input type="hidden" name="csrf" value="${esc(had)}"><input type="hidden" name="t" value="${esc(token)}">`;
    const name = esc(this.store.player(found.playerId)?.name ?? "");
    if (kind === "confirm") {
      if (!form) return show(`<h1>Confirm your address</h1><p>Use <b>${esc(found.address)}</b> for the account <b>${name}</b>?</p>
<form method="post" action="/email/confirm">${hidden}<button>Confirm the address</button></form>`);
      const used = this.db.useMailToken(token, "confirm", this.now());
      if (!used || !this.db.confirmEmail(used.playerId, used.address, this.now())) return dead();
      this.log?.event("info", "email_confirmed", { player: this.store.player(used.playerId)?.name });
      return this.redirect(req, res, this.session(req)?.playerId === used.playerId ? "/email?done=emailon" : "/login?done=confirmed");
    }
    const { passwordMin } = this.store.rules;
    const ask = (error = "", status = 200) => show(`<h1>A new password</h1>${error ? `<p class="bad">${esc(error)}</p>` : ""}<p>For the account <b>${name}</b>.</p>
<form method="post" action="/reset">${hidden}
<label>New password (at least ${passwordMin} characters)<br><input name="password" type="password" autocomplete="new-password" required></label>
<label>New password again<br><input name="again" type="password" autocomplete="new-password" required></label>
<button>Set the new password</button></form>`, status);
    if (!form) return ask();
    if (form.password !== form.again) return ask("The two new passwords are not the same.", 400);
    let r;
    try {
      r = this.accounts.resetByMail(token, form.password);
    } catch (error) {
      if (!(error instanceof AuthError)) throw error;
      this.log?.event("warn", "account_reset_refused", { ip, reason: error.reason });
      return error.reason === "bad_new_password" ? ask(`${error.message}.`, 400) : dead();
    }
    // the link stood for the password; an account with two-step sign-in still owes its second step
    if (r.waiting) return this.startStep(req, res, { playerId: r.playerId, name: r.name, next: "/", waiting: r.waiting, how: "email link" });
    this.notice(r.playerId, "the password of the account was changed");
    return this.redirect(req, res, "/?done=reset", { "set-cookie": this.open(req, r.playerId, "email link") });
  }

  // ---- your data, and the end of the account ------------------------------------------------------------------------
  dataBody(s) {
    return `<section><h2>Download your data</h2>
<p>One file with what this service keeps about your account: the account itself, your games and ratings, friends, messages, where it is signed in, and what moderators decided about it. What others recorded about you (reports, the moderators' log) is not in it.</p>
<form method="post" action="/data/download">${this.csrf(s)}<button>Download my data</button></form>
<p class="muted">The file holds your messages and network addresses: keep it to yourself. What is kept and for how long: <a href="/privacy">privacy</a>.</p></section>
<section><h2>Delete the account</h2><p>Removes the account and what belongs to it, for good.</p><p><a href="/delete">Delete this account</a></p></section>`;
  }

  download(req, res, s, ip) {
    const data = this.store.data.export(s.playerId, this.now());
    this.log?.event("info", "account_download", { player: s.player.name, ip });
    res.writeHead(200, this.headers(req, { "content-type": "application/json; charset=utf-8",
      "content-disposition": `attachment; filename="${s.player.name.replace(/[^A-Za-z0-9_.-]/g, "_")}-account-data.json"` })).end(JSON.stringify(data, null, 2));
  }

  deletePage(req, res, s, error = "", status = 200) {
    const banned = Boolean(this.store.mod.activeBan({ playerId: s.playerId }, this.now()));
    this.html(req, res, status, this.frame(s, "Delete the account", `<section><h2>Delete the account ${esc(s.player.name)}</h2>${error ? `<p class="bad">${esc(error)}</p>` : ""}
<p><b>This cannot be undone.</b></p>
<p>Removed at once: your ratings and season records, friends, messages, the email address, passkeys and every sign-in, entries in tournaments that have not begun, and the replays you uploaded.</p>
<p>Kept, without your name: the games you played stay in the other players' histories under "Deleted player" and a number, and so do your place in a tournament that is running and the reports you filed about other players. Copies in backups go when the backups run out (${Number(this.config.backupDays)} days).</p>
<p>The name ${esc(s.player.name)} stays reserved for 90 days; after that anyone can take it.</p>
${banned ? "<p><b>This account is banned.</b> Its name stays reserved and its last network address is kept until the ban ends (the address for 90 days at most), so that a new account is no way around it; everything else is removed now.</p>" : ""}
<form class="stack" method="post" action="/delete">${this.csrf(s)}
<label>To go on, type the account's name<br><input name="name" autocomplete="off" required maxlength="64"></label>
<button>Delete this account for good</button></form>
<p><a href="/data">No, keep it</a></p></section>`));
  }

  deleteAccount(req, res, s, form, ip) {
    if (String(form.name ?? "").trim().toLowerCase() !== s.player.name.toLowerCase()) return this.deletePage(req, res, s, "That is not this account's name.", 400);
    const address = this.confirmedEmail(s.playerId);
    const name = s.player.name;
    try {
      this.accounts.deleteAccount(s.playerId);
    } catch (error) {
      if (!(error instanceof AuthError)) throw error;
      return this.deletePage(req, res, s, `${error.message[0].toUpperCase()}${error.message.slice(1)}.`, 409);
    }
    if (address && this.mailOn && this.mailLimits.notices.take("all")) this.mail(address, `Your ${this.config.siteName} account was deleted`, [`Hello ${name},`, "", `the ${this.config.siteName} account ${name} was deleted, as asked on the account pages.`,
      "This is the last message to this address; it is no longer kept."]);
    this.log?.event("info", "account_deleted_page", { ip });
    return this.redirect(req, res, "/login?done=deleted", { "set-cookie": this.cookie(req, SESSION, "", 0) });
  }

  // ---- pages ------------------------------------------------------------------------------------------------------
  page(title, body, tabs = "") {
    return accountPage(title, body, { siteName: this.config.siteName, siteUrl: this.config.siteUrl, tabs });
  }

  frame(s, title, body, note = "", bad = false) {
    const at = TAB_OF[title] ?? "";
    const tabs = `<nav aria-label="Account">${TABS.map(([path, label]) => `<a href="${path}"${path === at ? ' aria-current="page"' : ""}>${label}</a>`).join("")}</nav>
<form class="inline who" method="post" action="/logout">${this.csrf(s)}<span>Signed in as <b>${esc(s.player.name)}</b></span> <button>Sign out</button></form>`;
    return this.page(`${title} - ${this.config.siteName} account`,
      `${note ? `<section class="note${bad ? " bad" : ""}"><p${bad ? ' class="bad"' : ""}>${esc(note)}</p></section>` : ""}${body}${this.passkeys ? SCRIPT_TAG : ""}`, tabs);
  }

  csrf(s) {
    return `<input type="hidden" name="csrf" value="${esc(s.csrf)}">`;
  }

  homeBody(s) {
    const left = this.db.recoveryCodesLeft(s.playerId);
    const web = this.db.webSessions(s.playerId, this.now()).length;
    const game = this.db.gameSessions(s.playerId, Date.now()).length;
    const p = this.accounts.protection(s.playerId);
    const email = this.db.email(s.playerId);
    const has = [p.totp ? "an authenticator app" : "", p.passkeys ? `${p.passkeys} passkey${p.passkeys === 1 ? "" : "s"}` : ""].filter(Boolean).join(" and ");
    return `<section><h2>${esc(s.player.name)}</h2><p>This is the account you play online with.</p></section>
<section><h2>Password</h2><p><a href="/password">Change the password</a></p></section>
<section><h2>Two-step sign-in</h2><p>${p.any ? `On: ${has}.` : "Off: the password alone signs in."} <a href="/two-step">${p.any ? "Change it" : "Add an authenticator app or a passkey"}</a></p></section>
<section><h2>Recovery codes</h2><p>${left ? `${left} of ${RECOVERY_CODES} codes are unused.` : "You have no recovery codes. <b>Without one, a lost password cannot be reset.</b>"}
<a href="/recovery-codes">${left ? "See or replace them" : "Make recovery codes"}</a></p></section>
<section><h2>Where you are signed in</h2><p>${web} browser${web === 1 ? "" : "s"} and ${game} game sign-in${game === 1 ? "" : "s"}. <a href="/sessions">See them</a></p></section>
${this.mailOn ? `<section><h2>Email</h2><p>${email ? `${esc(email.address)}${email.confirmed ? "" : " (not confirmed yet)"}.` : "No address: a lost password can then only be reset with a recovery code."} <a href="/email">${email ? "Change it" : "Add an address"}</a></p></section>` : ""}
<section><h2>Your data</h2><p><a href="/data">Download what we keep, or delete the account</a></p></section>`;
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
    this.notice(s.playerId, "the password of the account was changed");
    return this.redirect(req, res, "/?done=password", { "set-cookie": this.open(req, s.playerId, s.method) });
  }

  sessionsBody(s) {
    const end = (kind, hash) => `<form class="inline" method="post" action="/sessions/end">${this.csrf(s)}<input type="hidden" name="kind" value="${kind}">
<input type="hidden" name="id" value="${esc(hash.slice(0, 16))}"><button>Sign out</button></form>`;
    const web = this.db.webSessions(s.playerId, this.now());
    const game = this.db.gameSessions(s.playerId, Date.now());
    return `<section><h2>Browsers</h2><table><tr><th>Browser</th><th>Address</th><th>Signed in</th><th>With</th><th>Last seen</th><th></th></tr>
${web.map((w) => `<tr><td>${esc(describeAgent(w.agent))}${w.hash === s.hash ? " <b>(this one)</b>" : ""}</td><td>${esc(w.ip ?? "")}</td>
<td>${when(w.createdAt)}</td><td>${esc(w.method)}</td><td>${when(w.seenAt)}</td><td>${w.hash === s.hash ? "" : end("web", w.hash)}</td></tr>`).join("")}</table></section>
<section><h2>The game</h2><p class="muted">A game that keeps you signed in stays so for 30 days.</p>
<table><tr><th>Program</th><th>Address</th><th>Signed in</th><th>With</th><th>Last used</th><th></th></tr>
${game.length ? game.map((g) => `<tr><td>${g.client ? `Game ${esc(g.client)}` : "Game"}</td><td>${esc(g.ip ?? "")}</td><td>${when(g.createdAt)}</td><td>${esc(g.method ?? "")}</td><td>${when(g.seenAt)}</td>
<td>${end("game", g.hash)}</td></tr>`).join("") : `<tr><td class="muted" colspan="6">The game is not signed in anywhere.</td></tr>`}</table>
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
<p>A recovery code sets a new password when you have lost yours, or stands in for your authenticator app or passkey when you have lost that: one or the other in a sign-in, never both. Each code works once. We keep no copy that can be shown again, so store them where you will find them: a password manager, or on paper.</p>
<p>${left ? `${left} of ${RECOVERY_CODES} codes are unused.` : "You have no recovery codes."}</p>
<form method="post" action="/recovery-codes">${this.csrf(s)}<button>${left ? "Replace them with ten new codes" : "Make ten recovery codes"}</button></form>
<p class="muted">${left ? "New codes make the old ones useless. " : ""}Making codes signs the account out everywhere else, the game too: not in the middle of a match.</p></section>`;
  }

  codesPage(req, res, s, codes, why = "") {
    return this.html(req, res, 200, this.frame(s, "Recovery codes", `<section><h2>Your new recovery codes</h2>${why ? `<p>${esc(why)}</p>` : ""}
<p><b>Save them now.</b> They are shown this once; older codes no longer work.</p>
<code class="codes">${codes.map(esc).join("\n")}</code>
<p><a href="/">Done</a></p></section>`));
  }

  newRecoveryCodes(req, res, s) {
    if (!s.fresh) return this.redirect(req, res, "/confirm?next=%2Frecovery-codes");
    const codes = this.db.newRecoveryCodes(s.playerId, this.now());
    this.accounts.signOutEverywhere(s.playerId, { keepWeb: s.hash, reason: "the account's recovery codes were replaced" });
    this.notice(s.playerId, "new recovery codes were made for the account");
    this.log?.event("info", "recovery_codes_made", { player: s.player.name });
    return this.codesPage(req, res, s, codes);
  }

  // The codes made when the account got its first second step, shown once.
  showNewCodes(req, res, s) {
    const codes = this.newCodes.take(s.hash);
    if (!codes) return this.redirect(req, res, "/recovery-codes");
    return this.codesPage(req, res, s, codes, "Two-step sign-in is on, and every other sign-in of this account has ended. If you ever lose your authenticator app or passkey, one of these codes lets you in.");
  }

  // ---- two-step sign-in: the authenticator app and the passkeys ---------------------------------------------------
  twoStepBody(s) {
    const p = this.accounts.protection(s.playerId);
    const row = this.db.totp(s.playerId);
    const post = (path, fields, label) => `<form class="inline" method="post" action="${path}">${this.csrf(s)}${fields}<button>${label}</button></form>`;
    let app;
    if (!this.accounts.key) app = `<p class="muted">Authenticator apps are not set up on this server.</p>`;
    else if (p.totp) app = `<p>On since ${when(row.confirmedAt)} UTC. A sign-in with the password asks for the app's code.</p>${post("/two-step/authenticator/remove", "", "Remove the authenticator app")}`;
    else if (row) {
      const setup = this.accounts.totpPending(s.playerId);
      app = `<ol><li>In your authenticator app, add an account with this setup key (time-based, 6 digits):<br><code class="key">${esc(setup.key.match(/.{1,4}/g).join(" "))}</code><br>
On a phone with the app installed you can <a href="${esc(setup.uri)}">open it in the app</a> instead.</li>
<li>Type the code the app now shows:<br>${post("/two-step/authenticator/confirm", `<input name="code" autocomplete="one-time-code" inputmode="numeric" maxlength="7" required size="8">`, "Switch it on")}</li></ol>
${post("/two-step/authenticator/start", "", "Start again with a new key")}`;
    } else app = `<p>An app on your phone (or your password manager) shows a new six-digit code every half minute. A sign-in with the password then asks for it.</p>${post("/two-step/authenticator/start", "", "Set up an authenticator app")}`;
    const keys = this.db.passkeys(s.playerId);
    const list = keys.length ? `<table><tr><th>Name</th><th>Added</th><th>Last used</th><th>Kept</th><th></th></tr>${keys.map((k) => `<tr>
<td>${post("/passkeys/rename", `<input type="hidden" name="id" value="${k.id}"><input name="name" value="${esc(k.name)}" maxlength="40" size="18">`, "Rename")}</td>
<td>${when(k.createdAt)}</td><td>${k.usedAt ? when(k.usedAt) : "never"}</td><td>${k.backedUp ? "synced between your devices" : "on one device"}</td>
<td>${post("/passkeys/remove", `<input type="hidden" name="id" value="${k.id}">`, "Remove")}</td></tr>`).join("")}</table>` : "<p>No passkeys yet.</p>";
    const add = !this.passkeys ? `<p class="muted">Passkeys are not set up on this server.</p>`
      : keys.length >= MAX_PASSKEYS ? `<p class="muted">An account has at most ${MAX_PASSKEYS} passkeys.</p>`
      : `<p><input id="passkey-name" placeholder="A name, such as My laptop" maxlength="40" size="24"> ${this.passkeyButton("register", s.csrf, "Add a passkey")}</p><p id="passkey-note" class="bad"></p>`;
    return `<section><h2>Two-step sign-in</h2><p>${p.any ? "<b>On.</b> The password alone signs in nowhere: not here, not in the game, not on the admin pages. In the game, use <b>Sign in with browser</b>."
      : "<b>Off.</b> Add an authenticator app or a passkey, and the password alone no longer signs in."}</p></section>
<section><h2>Passkeys</h2><p>A passkey signs you in with your fingerprint, face or PIN (Windows Hello, a phone, a security key). It needs no password and no code.</p>${list}${add}</section>
<section><h2>Authenticator app</h2>${app}</section>
<section><h2>Recovery codes</h2><p>${this.db.recoveryCodesLeft(s.playerId)} of ${RECOVERY_CODES} unused. If you lose your phone or passkey, a recovery code lets you in. <a href="/recovery-codes">See or replace them</a></p></section>`;
  }

  totpConfirm(req, res, s, form) {
    let ok;
    try {
      ok = this.accounts.totpConfirm(s.playerId, form.code);
    } catch (error) {
      if (!(error instanceof AuthError)) throw error;
      throw new HttpError(error.reason === "step_locked" ? 429 : 400, `${error.message[0].toUpperCase()}${error.message.slice(1)}.`);
    }
    if (!ok) return this.redirect(req, res, "/two-step?done=wrongcode");
    const codes = this.accounts.protectionChanged(s.playerId, { keepWeb: s.hash, added: true });
    this.notice(s.playerId, "an authenticator app was added to the account");
    if (!codes) return this.redirect(req, res, "/two-step?done=totp");
    this.newCodes.set(s.hash, codes, CODES_MS);
    return this.redirect(req, res, "/recovery-codes/new");
  }
}
