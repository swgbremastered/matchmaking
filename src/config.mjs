// Every option of the service, from a JSON config file (--config FILE or SWGB_MM_CONFIG), then the command line on
// top. config.example.json is the container's config (TLS on, everything listed).
// A config file may give any subset: objects merge key by key with the defaults.
import { readFileSync } from "node:fs";

export const DEFAULTS = Object.freeze({
  host: "127.0.0.1",               // the TCP + UDP address (0.0.0.0 in the container)
  port: 4317,                      // TCP control + relay, and the same number on UDP (the hole-punch rendezvous)
  db: "data/matchmaking.db",       // a relative path is taken from the package folder
  minQueueMs: 15_000,
  ffaPlayers: 4,
  acceptMs: 30_000,
  corroborationMs: 60_000,
  testMaps: false,
  tls: {
    enabled: false,                // true: the control link is TLS only (plain connections may only open a relay)
    cert: "",                      // PEM certificate chain (fullchain.pem)
    key: "",                       // PEM private key (privkey.pem)
    reloadSeconds: 60,             // how often the files are checked; a changed certificate is used by new connections
    minVersion: "TLSv1.2",
    handshakeMs: 10_000
  },
  health: {
    enabled: true,
    host: "127.0.0.1",             // the health listener (HTTP GET /health); not for the internet
    port: 4318
  },
  limits: {
    maxConnections: 2000,          // open TCP connections in all (control + relay)
    maxConnectionsPerIp: 16,       // a household behind one address: a few players, each a control link and relays
    maxLineBytes: 64 * 1024,       // one JSON message (a replay chunk is 32 KiB of base64)
    authTimeoutMs: 30_000,         // a control connection that has not logged in by then is closed
    messagesPerSecond: 40,         // per connection, a token bucket (burst = 2 s worth)
    loginPerIpPerMinute: 20,       // log-in and resume attempts per address
    registerPerIpPerHour: 10,      // new accounts per address
    loginFailuresPerAccount: 8,    // failed log-ins per account name in loginLockoutMinutes, then refused for that long
    loginLockoutMinutes: 15,
    chatPerMinute: 30,             // lobby chat, party chat and direct messages per player
    chatBurst: 8,
    udpPerIpPerSecond: 50,         // rendezvous datagrams per address
    maxRelays: 500,                // relay tokens waiting at once
    roomPasswordPerIpPerMinute: 10 // wrong-or-right lobby password tries per address
  },
  accounts: {
    maxAccounts: 50_000,           // registrations stop at this many accounts
    nameMin: 3,
    nameMax: 24,
    passwordMin: 8,
    passwordMax: 128,
    reservedNames: ["admin", "administrator", "root", "system", "server", "moderator", "mod", "support", "swgb",
      "matchmaking", "official", "staff", "null", "undefined"]
  },
  replays: {
    maxBytes: 16 * 1024 * 1024,    // the largest replay kept
    retentionDays: 30,             // replays older than this are deleted (0 = keep forever)
    sweepMinutes: 60               // how often old replays are looked for (and once at start)
  },
  messages: {
    chatMax: 200,                  // characters in a lobby / party chat line
    dmMax: 300                     // characters in a direct message
  },
  log: {
    level: "info"                  // debug | info | warn | error; JSON lines on stdout
  },
  moderation: {
    admins: [],                    // account names made admins at start (existing accounts only; see README.md)
    staffTwoStep: false,           // true: moderators' and admins' powers in the game need two-step sign-in on the account
                                   // (the game then signs in through the browser); the dashboard needs it always
    reportsPerHour: 5,             // player reports per reporter
    reportMax: 300,                // characters in a report's reason
    reasonMax: 300,                // characters in a ban's or a mute's reason
    moderatorMaxBanDays: 30,       // the longest ban a moderator gives (admins: any, or permanent)
    moderatorMaxMuteDays: 30,
    sweepSeconds: 15               // how often bans made by src/admin.mjs are looked for (online players are closed)
  },
  admin: {
    enabled: false,                // the admin dashboard (HTTP); see HOSTING.md before opening it to anything
    host: "127.0.0.1",
    port: 4319,
    secureCookie: "auto",          // "auto": Secure when the request came over TLS (trustProxy: X-Forwarded-Proto); true; false
    trustProxy: false,             // behind a reverse proxy on the same host: take X-Forwarded-For / -Proto from it
    sessionHours: 12,
    loginPerIpPerMinute: 10
  },
  account: {
    enabled: false,                // the account pages (HTTP): sign-in, password, sign-ins, recovery codes; see HOSTING.md
    host: "127.0.0.1",
    port: 4321,
    origin: "",                    // the pages' public address (https://account.example.com); set: they answer on that name only,
                                   // and passkeys are made for that name (it must never change afterwards)
    keyFile: "",                   // a file with 32 random bytes (base64 or hex) that seals authenticator setup keys; keep it
                                   // outside the database's folder and its backups. Empty: no authenticator apps
    siteName: "SWGB Remastered",   // the name on the pages, in authenticator apps and in passkey prompts
    siteUrl: "",                   // the website's address, e.g. https://example.com: the pages' header then shows the
                                   // website's menu and links back to it. Empty: no menu
    operator: "",                  // who runs the service, named on the privacy page (a person or an organisation)
    contact: "",                   // how to reach them about privacy (an email address or a web address), on that page
    privacyDraft: true,            // the privacy page says it is a draft until someone who may decide has read it
    backupDays: 14,                // how long database backups are kept (HOSTING.md), as the pages tell players
    mail: {                        // email for lost passwords and notices; needs origin. Empty host: no email
      host: "",                    // the mail service (SMTP)
      port: 587,
      security: "starttls",        // "starttls" (port 587) or "tls" (port 465); "none" only for a service on this machine
      user: "",                    // its user name; the password comes from passwordFile or the environment's
      passwordFile: "",            // SWGB_MM_MAIL_PASSWORD; there is no password option here on purpose
      from: ""                     // the sender's address, one the service may send from
    },
    secureCookie: "auto",          // as admin.secureCookie
    trustProxy: false,             // behind a reverse proxy on the same host: take X-Forwarded-For / -Proto from it
    sessionDays: 14,               // a browser stays signed in this long
    freshMinutes: 10,              // a sensitive change asks for the password again after this long
    loginPerIpPerMinute: 10,       // sign-in, lost-password and confirm tries per address
    requestsPerMinute: 120         // every request, per address
  },
  web: {
    enabled: false,                // the public read-only pages and JSON API (leaderboards, profiles, matches, tournaments)
    host: "127.0.0.1",
    port: 4320,
    trustProxy: false,             // behind a reverse proxy: the rate limit takes the address from X-Forwarded-For
    requestsPerMinute: 60,         // per address
    cacheSeconds: 30,              // Cache-Control max-age
    replays: false                 // true: /matches/<id>/replay downloads the stored replay
  },
  discord: {
    webhookUrl: "",                // a channel webhook (https://discord.com/api/webhooks/...); empty: no posts
    queueNotices: true,            // a post when a player waits in the ranked 1v1 queue
    resultNotices: true,           // a post when a ranked 1v1 result is confirmed
    perPlayerPerHour: 6,           // posts naming one player per hour, at most
    timeoutMs: 10_000,
    siteUrl: ""                    // the public pages' address (https://stats.example.com): results link to the match
  },
  live: {
    enabled: true,                 // running matches can be watched (never those of a lobby with a password)
    delaySeconds: 120,             // how far behind the game a watcher is, so that nobody can tell a player what they see
    maxBytes: 32 * 1024 * 1024,    // the longest recording passed on (kept in memory while somebody watches)
    maxWatchers: 50                // per match
  },
  tournaments: {
    maxPlayers: 64,                // the largest bracket a tournament may ask for
    retrySeconds: 30,              // a tournament match not taken up is offered again after this
    defaultNoShowMinutes: 10,      // a player not there this long after their match is ready loses by walkover
    maxOpen: 20                    // tournaments in registration or running at once
  },
  seasons: {
    enabled: false,                // calendar quarters (UTC); at a quarter's end ratings are kept and soft-reset
    softReset: 0.5,                // the new rating: start + (old - start) * softReset (0: everyone back to the start)
    checkMinutes: 10
  }
});

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

export function merge(base, over) {
  if (!isObject(over)) return structuredClone(base);
  const out = structuredClone(base);
  for (const [k, v] of Object.entries(over)) {
    if (!(k in base)) throw new Error(`unknown config option ${k}`);
    out[k] = isObject(base[k]) ? merge(base[k], v) : v;
  }
  return out;
}

const flags = {
  "--host": ["host", String], "--port": ["port", Number], "--db": ["db", String],
  "--min-queue-ms": ["minQueueMs", Number], "--ffa-players": ["ffaPlayers", Number], "--accept-ms": ["acceptMs", Number],
  "--corroboration-ms": ["corroborationMs", Number], "--tls-cert": ["tls.cert", String], "--tls-key": ["tls.key", String],
  "--health-host": ["health.host", String], "--health-port": ["health.port", Number]
};
const setPath = (o, path, value) => {
  const keys = path.split(".");
  let at = o;
  for (const k of keys.slice(0, -1)) at = at[k];
  at[keys.at(-1)] = value;
};

// A --tls-* option turns TLS on.
export function loadConfig(argv, env = process.env) {
  let file = env.SWGB_MM_CONFIG || "";
  const rest = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--config") file = argv[++i];
    else rest.push(argv[i]);
  }
  const config = merge(DEFAULTS, file ? JSON.parse(readFileSync(file, "utf8")) : {});
  for (let i = 0; i < rest.length; i += 1) {
    const a = rest[i];
    if (a === "--test-maps") config.testMaps = true;
    else if (a === "--no-health") config.health.enabled = false;
    else if (flags[a]) {
      const [path, type] = flags[a];
      if (i + 1 >= rest.length) throw new Error(`${a} needs a value`);
      setPath(config, path, type(rest[++i]));
      if (path.startsWith("tls.")) config.tls.enabled = true;
    } else throw new Error(`unknown option ${a}`);
  }
  validate(config);
  return { config, file };
}

export function validate(c) {
  const posInt = (v, name) => {
    if (!Number.isInteger(v) || v < 0) throw new Error(`${name} must be a whole number >= 0`);
  };
  posInt(c.port, "port");
  if (c.port > 65535) throw new Error("port must be at most 65535");
  if (c.tls.enabled && (!c.tls.cert || !c.tls.key)) throw new Error("tls.enabled needs tls.cert and tls.key");
  for (const [k, v] of Object.entries(c.limits)) posInt(v, `limits.${k}`);
  for (const k of ["maxBytes", "retentionDays", "sweepMinutes"]) posInt(c.replays[k], `replays.${k}`);
  if (c.limits.maxLineBytes < 48 * 1024) throw new Error("limits.maxLineBytes must be at least 49152 (a replay chunk)");
  if (c.accounts.nameMin < 1 || c.accounts.nameMax < c.accounts.nameMin) throw new Error("accounts.nameMin / nameMax");
  if (c.accounts.passwordMin < 1 || c.accounts.passwordMax < c.accounts.passwordMin) throw new Error("accounts.passwordMin / passwordMax");
  if (!Array.isArray(c.accounts.reservedNames)) throw new Error("accounts.reservedNames must be a list");
  if (!Array.isArray(c.moderation.admins) || c.moderation.admins.some((n) => typeof n !== "string")) throw new Error("moderation.admins must be a list of names");
  for (const k of ["reportsPerHour", "reportMax", "reasonMax", "moderatorMaxBanDays", "moderatorMaxMuteDays", "sweepSeconds"]) posInt(c.moderation[k], `moderation.${k}`);
  if (c.moderation.sweepSeconds < 1) throw new Error("moderation.sweepSeconds must be at least 1");
  posInt(c.admin.port, "admin.port");
  if (!["auto", true, false].includes(c.admin.secureCookie)) throw new Error('admin.secureCookie: "auto" | true | false');
  if (!(c.admin.sessionHours > 0)) throw new Error("admin.sessionHours must be above 0");
  posInt(c.admin.loginPerIpPerMinute, "admin.loginPerIpPerMinute");
  for (const k of ["port", "requestsPerMinute", "cacheSeconds"]) posInt(c.web[k], `web.${k}`);
  for (const k of ["port", "loginPerIpPerMinute", "requestsPerMinute"]) posInt(c.account[k], `account.${k}`);
  if (!["auto", true, false].includes(c.account.secureCookie)) throw new Error('account.secureCookie: "auto" | true | false');
  if (!(c.account.sessionDays > 0)) throw new Error("account.sessionDays must be above 0");
  if (!(c.account.freshMinutes > 0)) throw new Error("account.freshMinutes must be above 0");
  if (typeof c.account.keyFile !== "string") throw new Error("account.keyFile is a file name");
  if (typeof c.account.siteName !== "string" || !c.account.siteName.trim() || c.account.siteName.length > 40) throw new Error("account.siteName is 1 to 40 characters");
  for (const key of ["operator", "contact"]) if (typeof c.account[key] !== "string" || c.account[key].length > 200) throw new Error(`account.${key} is a short text`);
  if (!(c.account.backupDays >= 0)) throw new Error("account.backupDays is a number of days");
  const mail = c.account.mail;
  if (mail.host) {
    // a mailed link carries a secret: it leads to an https address (or to this machine, for trying things out)
    if (c.account.origin && !/^https:\/\/|^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(c.account.origin)) throw new Error("account.mail needs an https account.origin: the links it sends carry secrets");
    if (!["tls", "starttls", "none"].includes(mail.security)) throw new Error('account.mail.security is "tls", "starttls" or "none"');
    if (!/^[^\s@]+@[^\s@]+$/.test(mail.from)) throw new Error("account.mail.from is the sender's email address");
    if (!(Number.isInteger(mail.port) && mail.port > 0 && mail.port < 65536)) throw new Error("account.mail.port is a port number");
  }
  if (c.account.siteUrl) {
    let u = null;
    try {
      u = new URL(c.account.siteUrl);
    } catch { /* refused below */ }
    if (!u || !/^https?:$/.test(u.protocol) || u.origin !== c.account.siteUrl) throw new Error("account.siteUrl is an address like https://example.com (no path, no trailing slash)");
  }
  if (c.account.origin) {
    let o = null;
    try {
      o = new URL(c.account.origin);
    } catch { /* refused below */ }
    if (!o || !/^https?:$/.test(o.protocol) || o.origin !== c.account.origin) throw new Error("account.origin is an address like https://account.example.com (no path, no trailing slash)");
  }
  if (c.discord.webhookUrl && !/^https:\/\//.test(c.discord.webhookUrl)) throw new Error("discord.webhookUrl must be an https:// address");
  for (const k of ["perPlayerPerHour", "timeoutMs"]) posInt(c.discord[k], `discord.${k}`);
  for (const k of ["delaySeconds", "maxBytes", "maxWatchers"]) posInt(c.live[k], `live.${k}`);
  for (const k of ["maxPlayers", "retrySeconds", "defaultNoShowMinutes", "maxOpen"]) posInt(c.tournaments[k], `tournaments.${k}`);
  if (c.tournaments.maxPlayers < 2 || c.tournaments.maxPlayers > 256) throw new Error("tournaments.maxPlayers is 2 to 256");
  if (!(c.seasons.softReset >= 0 && c.seasons.softReset <= 1)) throw new Error("seasons.softReset is 0 to 1");
  posInt(c.seasons.checkMinutes, "seasons.checkMinutes");
  if (!["debug", "info", "warn", "error"].includes(c.log.level)) throw new Error("log.level: debug | info | warn | error");
}
