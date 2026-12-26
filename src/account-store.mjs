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
    `);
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
  sweep(now) {
    this.db.prepare("DELETE FROM web_sessions WHERE expires_at <= ?").run(now);
    this.db.prepare("DELETE FROM game_session_info WHERE token_hash NOT IN (SELECT token_hash FROM sessions)").run();
  }
}
