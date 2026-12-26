// The account pages' own records, in the same SQLite file as the accounts: the browser sessions of the account
// pages, what is known about each game session (when and from where it was opened), and recovery codes. Every table
// is new (no column is added to an existing one), so an older image of the server opens the database and simply never
// looks at them.
//
// Nothing here is a secret in the clear: a session is kept as the SHA-256 of its token, a recovery code as the
// SHA-256 of the code (a code is 80 random bits, so a fast hash is enough).
import { createHash, randomBytes } from "node:crypto";

export const sha256 = (value) => createHash("sha256").update(value).digest("hex");

// Recovery codes: 16 characters of an alphabet without look-alikes (no I, L, O, U, 0, 1), shown in groups of four.
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTVWXYZ23456789";
export const RECOVERY_CODES = 10;

export function newRecoveryCode() {
  let out = "";
  while (out.length < 16) {
    const byte = randomBytes(1)[0];
    if (byte < 240) out += CODE_ALPHABET[byte % 30];  // 240 = 8 * 30: no bias
  }
  return out.match(/.{4}/g).join("-");
}

// What the player typed, as the code was made: upper case, no spaces or dashes. "" when it cannot be a code.
export function normalCode(code) {
  const c = String(code ?? "").toUpperCase().replace(/[\s-]/g, "");
  return c.length === 16 && [...c].every((ch) => CODE_ALPHABET.includes(ch)) ? c : "";
}

const codeHash = (playerId, code) => sha256(`recovery:${playerId}:${code}`);

export class AccountStore {
  constructor(db) {
    this.db = db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS emails (
        player_id INTEGER PRIMARY KEY, address TEXT NOT NULL, created_at INTEGER NOT NULL, confirmed_at INTEGER);
      CREATE TABLE IF NOT EXISTS mail_tokens (
        token_hash TEXT PRIMARY KEY, player_id INTEGER NOT NULL, kind TEXT NOT NULL, address TEXT NOT NULL,
        created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS web_sessions (
        token_hash TEXT PRIMARY KEY, player_id INTEGER NOT NULL, created_at INTEGER NOT NULL, seen_at INTEGER NOT NULL,
        auth_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, ip TEXT, agent TEXT, method TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS web_sessions_player ON web_sessions (player_id);
      CREATE TABLE IF NOT EXISTS game_session_info (
        token_hash TEXT PRIMARY KEY, player_id INTEGER NOT NULL, created_at INTEGER NOT NULL, seen_at INTEGER NOT NULL,
        ip TEXT, client TEXT, method TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS game_session_info_player ON game_session_info (player_id);
      CREATE TABLE IF NOT EXISTS recovery_codes (
        player_id INTEGER NOT NULL, code_hash TEXT NOT NULL, created_at INTEGER NOT NULL, used_at INTEGER,
        PRIMARY KEY (player_id, code_hash));
      CREATE TABLE IF NOT EXISTS totp (
        player_id INTEGER PRIMARY KEY, secret BLOB NOT NULL, created_at INTEGER NOT NULL, confirmed_at INTEGER,
        last_step INTEGER NOT NULL DEFAULT -1);
      CREATE TABLE IF NOT EXISTS passkeys (
        id INTEGER PRIMARY KEY AUTOINCREMENT, player_id INTEGER NOT NULL, credential_id TEXT NOT NULL UNIQUE,
        public_key BLOB NOT NULL, counter INTEGER NOT NULL, transports TEXT, name TEXT NOT NULL, created_at INTEGER NOT NULL,
        used_at INTEGER, device_type TEXT, backed_up INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS passkeys_player ON passkeys (player_id);
      CREATE TABLE IF NOT EXISTS passkey_users (player_id INTEGER PRIMARY KEY, handle TEXT NOT NULL UNIQUE);
    `);
  }

  // ---- authenticator codes: the setup key (sealed, see totp.mjs) and the last time step a code was taken for ----
  totp(playerId) {
    const r = this.db.prepare("SELECT secret, created_at AS createdAt, confirmed_at AS confirmedAt, last_step AS lastStep FROM totp WHERE player_id = ?").get(playerId);
    return r ? { ...r, secret: Buffer.from(r.secret) } : null;
  }

  // A setup key that is not in use yet (it replaces an earlier unconfirmed one, never a confirmed one).
  putPendingTotp(playerId, sealed, now) {
    this.db.prepare("DELETE FROM totp WHERE player_id = ? AND confirmed_at IS NULL").run(playerId);
    this.db.prepare("INSERT INTO totp (player_id, secret, created_at) VALUES (?, ?, ?)").run(playerId, sealed, now);
  }

  // A setup key in use at once (the operator's command line: there is nobody to type a first code).
  putTotp(playerId, sealed, now) {
    this.db.prepare("INSERT OR REPLACE INTO totp (player_id, secret, created_at, confirmed_at, last_step) VALUES (?, ?, ?, ?, -1)").run(playerId, sealed, now, now);
  }

  confirmTotp(playerId, step, now) {
    return this.db.prepare("UPDATE totp SET confirmed_at = ?, last_step = ? WHERE player_id = ? AND confirmed_at IS NULL").run(now, step, playerId).changes === 1;
  }

  // true when `step` is later than every step taken before: two requests with the same code cannot both pass.
  takeTotpStep(playerId, step) {
    return this.db.prepare("UPDATE totp SET last_step = ? WHERE player_id = ? AND confirmed_at IS NOT NULL AND last_step < ?").run(step, playerId, step).changes === 1;
  }

  removeTotp(playerId) {
    return this.db.prepare("DELETE FROM totp WHERE player_id = ?").run(playerId).changes > 0;
  }

  // ---- passkeys -------------------------------------------------------------------------------------------------
  // The random handle a passkey carries for its account (never the name or the account's number).
  passkeyHandle(playerId) {
    const row = this.db.prepare("SELECT handle FROM passkey_users WHERE player_id = ?").get(playerId);
    if (row) return row.handle;
    const handle = randomBytes(32).toString("base64url");
    this.db.prepare("INSERT INTO passkey_users (player_id, handle) VALUES (?, ?)").run(playerId, handle);
    return handle;
  }

  passkeys(playerId) {
    return this.db.prepare(`SELECT id, credential_id AS credentialId, transports, name, created_at AS createdAt, used_at AS usedAt,
                            device_type AS deviceType, backed_up AS backedUp FROM passkeys WHERE player_id = ? ORDER BY id`).all(playerId)
      .map((r) => ({ ...r, transports: r.transports ? r.transports.split(",") : [], backedUp: Boolean(r.backedUp) }));
  }

  passkeyCount(playerId) {
    return this.db.prepare("SELECT COUNT(*) AS n FROM passkeys WHERE player_id = ?").get(playerId).n;
  }

  passkeyByCredential(credentialId) {
    const r = this.db.prepare(`SELECT p.id, p.player_id AS playerId, p.credential_id AS credentialId, p.public_key AS publicKey, p.counter, p.transports,
                               u.handle FROM passkeys p LEFT JOIN passkey_users u ON u.player_id = p.player_id WHERE p.credential_id = ?`).get(String(credentialId ?? ""));
    return r ? { ...r, publicKey: new Uint8Array(r.publicKey), transports: r.transports ? r.transports.split(",") : [] } : null;
  }

  addPasskey(playerId, { credentialId, publicKey, counter, transports = [], name, deviceType = null, backedUp = false, now }) {
    this.db.prepare(`INSERT INTO passkeys (player_id, credential_id, public_key, counter, transports, name, created_at, device_type, backed_up)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(playerId, credentialId, Buffer.from(publicKey), counter, transports.join(","), name, now, deviceType, backedUp ? 1 : 0);
  }

  usedPasskey(id, { counter, backedUp, now }) {
    this.db.prepare("UPDATE passkeys SET counter = ?, backed_up = ?, used_at = ? WHERE id = ?").run(counter, backedUp ? 1 : 0, now, id);
  }

  renamePasskey(playerId, id, name) {
    return this.db.prepare("UPDATE passkeys SET name = ? WHERE player_id = ? AND id = ?").run(name, playerId, id).changes === 1;
  }

  removePasskey(playerId, id) {
    return this.db.prepare("DELETE FROM passkeys WHERE player_id = ? AND id = ?").run(playerId, id).changes === 1;
  }

  removePasskeys(playerId) {
    this.db.prepare("DELETE FROM passkey_users WHERE player_id = ?").run(playerId);
    return Number(this.db.prepare("DELETE FROM passkeys WHERE player_id = ?").run(playerId).changes);
  }

  // ---- the account pages' browser sessions ------------------------------------------------------------------------
  openWebSession(playerId, { now, ttlMs, ip = null, agent = null, method = "password" }) {
    const token = randomBytes(32).toString("base64url");
    this.db.prepare(`INSERT INTO web_sessions (token_hash, player_id, created_at, seen_at, auth_at, expires_at, ip, agent, method)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(sha256(token), playerId, now, now, now, now + ttlMs, ip, agent, method);
    return token;
  }

  // The session behind a cookie's token, or null. seen_at moves at most once a minute.
  webSession(token, now) {
    if (typeof token !== "string" || !token || token.length > 128) return null;
    const hash = sha256(token);
    const row = this.db.prepare("SELECT * FROM web_sessions WHERE token_hash = ? AND expires_at > ?").get(hash, now);
    if (!row) return null;
    if (now - row.seen_at > 60_000) this.db.prepare("UPDATE web_sessions SET seen_at = ? WHERE token_hash = ?").run(now, hash);
    return { hash, playerId: row.player_id, createdAt: row.created_at, seenAt: row.seen_at, authAt: row.auth_at,
      expiresAt: row.expires_at, ip: row.ip, agent: row.agent, method: row.method };
  }

  // A fresh sign-in on a session that is already open (the password again, before a sensitive change).
  confirmWebSession(hash, now) {
    this.db.prepare("UPDATE web_sessions SET auth_at = ? WHERE token_hash = ?").run(now, hash);
  }

  webSessions(playerId, now) {
    return this.db.prepare(`SELECT token_hash AS hash, created_at AS createdAt, seen_at AS seenAt, ip, agent, method
                            FROM web_sessions WHERE player_id = ? AND expires_at > ? ORDER BY seen_at DESC`).all(playerId, now).map((r) => ({ ...r }));
  }

  // One session by the start of its hash (what a form names it by); true when one ended.
  closeWebSession(playerId, hashPrefix) {
    return this.db.prepare("DELETE FROM web_sessions WHERE player_id = ? AND substr(token_hash, 1, 16) = ?")
      .run(playerId, String(hashPrefix ?? "").slice(0, 16)).changes > 0;
  }

  closeWebSessions(playerId, exceptHash = "") {
    return Number(this.db.prepare("DELETE FROM web_sessions WHERE player_id = ? AND token_hash <> ?").run(playerId, exceptHash).changes);
  }

  // ---- game sessions (the rows are the store's `sessions`; this table says when and from where) ---------------
  noteGameSession(token, playerId, { now, ip = null, client = null, method = "password" }) {
    this.db.prepare(`INSERT OR REPLACE INTO game_session_info (token_hash, player_id, created_at, seen_at, ip, client, method)
                     VALUES (?, ?, ?, ?, ?, ?, ?)`).run(sha256(token), playerId, now, now, ip, client, method);
  }

  touchGameSession(token, { now, ip = null }) {
    this.db.prepare("UPDATE game_session_info SET seen_at = ?, ip = COALESCE(?, ip) WHERE token_hash = ?").run(now, ip, sha256(String(token ?? "")));
  }

  gameSessions(playerId, now) {
    return this.db.prepare(`SELECT s.token_hash AS hash, s.expires_at AS expiresAt, i.created_at AS createdAt, i.seen_at AS seenAt, i.ip, i.client, i.method
                            FROM sessions s LEFT JOIN game_session_info i ON i.token_hash = s.token_hash
                            WHERE s.player_id = ? AND s.expires_at > ? ORDER BY COALESCE(i.seen_at, 0) DESC`).all(playerId, now).map((r) => ({ ...r }));
  }

  closeGameSession(playerId, hashPrefix) {
    const prefix = String(hashPrefix ?? "").slice(0, 16);
    this.db.prepare("DELETE FROM game_session_info WHERE player_id = ? AND substr(token_hash, 1, 16) = ?").run(playerId, prefix);
    return this.db.prepare("DELETE FROM sessions WHERE player_id = ? AND substr(token_hash, 1, 16) = ?").run(playerId, prefix).changes > 0;
  }

  closeGameSessions(playerId) {
    this.db.prepare("DELETE FROM game_session_info WHERE player_id = ?").run(playerId);
    return Number(this.db.prepare("DELETE FROM sessions WHERE player_id = ?").run(playerId).changes);
  }

  // ---- recovery codes ---------------------------------------------------------------------------------------------
  // Ten new codes in place of the old ones; the codes themselves are returned once and never kept.
  newRecoveryCodes(playerId, now) {
    const codes = Array.from({ length: RECOVERY_CODES }, newRecoveryCode);
    this.db.exec("BEGIN");
    try {
      this.db.prepare("DELETE FROM recovery_codes WHERE player_id = ?").run(playerId);
      for (const code of codes)
        this.db.prepare("INSERT INTO recovery_codes (player_id, code_hash, created_at) VALUES (?, ?, ?)").run(playerId, codeHash(playerId, normalCode(code)), now);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return codes;
  }

  recoveryCodesLeft(playerId) {
    return this.db.prepare("SELECT COUNT(*) AS n FROM recovery_codes WHERE player_id = ? AND used_at IS NULL").get(playerId).n;
  }

  // true when the code was this player's and unused; it is used up by this call.
  useRecoveryCode(playerId, code, now) {
    const c = normalCode(code);
    // a player id that no account has still does one look-up, like a real one
    return this.db.prepare("UPDATE recovery_codes SET used_at = ? WHERE player_id = ? AND code_hash = ? AND used_at IS NULL")
      .run(now, playerId ?? -1, codeHash(playerId ?? -1, c || "-")).changes === 1;
  }

  // ---- upkeep -----------------------------------------------------------------------------------------------------
  // ---- the email address (for a lost password and for security notices; shown to nobody) ---------------------------
  email(playerId) {
    const r = this.db.prepare("SELECT address, created_at, confirmed_at FROM emails WHERE player_id = ?").get(playerId);
    return r ? { address: r.address, createdAt: r.created_at, confirmed: r.confirmed_at !== null } : null;
  }

  // A new address is not in use until its owner has confirmed it; links sent for the old one stop working.
  setEmail(playerId, address, now) {
    this.db.prepare("DELETE FROM mail_tokens WHERE player_id = ?").run(playerId);
    this.db.prepare("INSERT OR REPLACE INTO emails (player_id, address, created_at, confirmed_at) VALUES (?, ?, ?, NULL)").run(playerId, address, now);
  }

  removeEmail(playerId) {
    this.db.prepare("DELETE FROM mail_tokens WHERE player_id = ?").run(playerId);
    return this.db.prepare("DELETE FROM emails WHERE player_id = ?").run(playerId).changes > 0;
  }

  // A link's token: random, kept as its hash, for one kind of link ("confirm" | "reset") and one address. A newer
  // one of the same kind replaces the older.
  newMailToken(playerId, kind, address, now, ttlMs) {
    const token = randomBytes(32).toString("base64url");
    this.db.prepare("DELETE FROM mail_tokens WHERE player_id = ? AND kind = ?").run(playerId, kind);
    this.db.prepare("INSERT INTO mail_tokens (token_hash, player_id, kind, address, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(sha256(`mail:${kind}:${token}`), playerId, kind, address, now, now + ttlMs);
    return token;
  }

  // What a token stands for, if it is good now and its address is still the account's: { playerId, address } or null.
  // The same work on the database as newMailToken, for nobody: asking for a link costs the same time whether or not
  // one is made, so the time tells nothing about the name that was typed.
  idleMailToken(now) {
    this.db.prepare("DELETE FROM mail_tokens WHERE player_id = 0 AND kind = 'none'").run();
    this.db.prepare("INSERT INTO mail_tokens (token_hash, player_id, kind, address, created_at, expires_at) VALUES (?, 0, 'none', '', ?, ?)")
      .run(sha256(`mail:none:${randomBytes(32).toString("base64url")}`), now, now);
  }

  dropMailTokens(playerId, kind) {
    this.db.prepare("DELETE FROM mail_tokens WHERE player_id = ? AND kind = ?").run(playerId, kind);
  }

  mailToken(token, kind, now) {
    if (typeof token !== "string" || !token || token.length > 100) return null;
    const r = this.db.prepare(`SELECT t.player_id, t.address FROM mail_tokens t JOIN emails e ON e.player_id = t.player_id AND e.address = t.address
      WHERE t.token_hash = ? AND t.kind = ? AND t.expires_at > ?`).get(sha256(`mail:${kind}:${token}`), kind, now);
    return r ? { playerId: r.player_id, address: r.address } : null;
  }

  // The same, and the token is used up.
  useMailToken(token, kind, now) {
    const found = this.mailToken(token, kind, now);
    if (found) this.db.prepare("DELETE FROM mail_tokens WHERE token_hash = ?").run(sha256(`mail:${kind}:${token}`));
    return found;
  }

  confirmEmail(playerId, address, now) {
    return this.db.prepare("UPDATE emails SET confirmed_at = ? WHERE player_id = ? AND address = ?").run(now, playerId, address).changes > 0;
  }

  sweep(now) {
    this.db.prepare("DELETE FROM mail_tokens WHERE expires_at <= ?").run(now);
    this.db.prepare("DELETE FROM web_sessions WHERE expires_at <= ?").run(now);
    this.db.prepare("DELETE FROM game_session_info WHERE token_hash NOT IN (SELECT token_hash FROM sessions)").run();
  }
}
