// What the service holds about one account, as a download, and the account's deletion.
//
// Deleting removes everything personal. Finished matches stay for the other players, so the row in `players` stays
// too, as a stone in place of the person: the name becomes "Deleted player N" at once, the password is gone, nothing
// else is left with it. The name is reserved for 90 days, kept only as a hash, so that nobody poses as its former
// owner straight away. A banned player is "held": the name's hash stays reserved and the last network address stays
// until the ban ends, so that deleting is no way around a ban; finishDeletions() completes those when their time
// comes. (The address stays for 90 days at most: addresses change hands.)
import { randomBytes } from "node:crypto";
import { sha256 } from "./account-store.mjs";

export const DELETED = "Deleted player";
export const RESERVE_MS = 90 * 86_400_000;
const nameHash = (name) => sha256(`name:${String(name).toLowerCase()}`);
const ACTIVE = "lifted_at IS NULL AND (ends_at IS NULL OR ends_at > ?)";
const HELD = Number.MAX_SAFE_INTEGER;  // reserved_names.until while a ban holds the name
// Names the service itself acts under in the records (who banned, who set a role): a player who took one of these
// as an account name does not rewrite the service's own records by deleting the account.
const SERVICE_NAMES = new Set(["operator", "config", "player", "server"]);
const stone = (id) => `${DELETED} ${id}`;

export class AccountData {
  constructor(db) {
    this.db = db;
    // held_for: the deleted account a ban keeps this name for (until then `until` is far away)
    db.exec("CREATE TABLE IF NOT EXISTS reserved_names (name_hash TEXT PRIMARY KEY, until INTEGER NOT NULL, held_for INTEGER)");
    if (!db.prepare("PRAGMA table_info(reserved_names)").all().some((c) => c.name === "held_for")) db.exec("ALTER TABLE reserved_names ADD COLUMN held_for INTEGER");
    // players.deleted_at: when the account was deleted (a column added to older databases)
    if (!db.prepare("PRAGMA table_info(players)").all().some((c) => c.name === "deleted_at")) db.exec("ALTER TABLE players ADD COLUMN deleted_at INTEGER");
  }

  has(table) {
    return Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
  }

  all(sql, ...args) {
    return this.db.prepare(sql).all(...args).map((r) => ({ ...r }));
  }

  // ---- reserved names ---------------------------------------------------------------------------------------------
  nameReserved(name, now) {
    return Boolean(this.db.prepare("SELECT 1 FROM reserved_names WHERE name_hash = ? AND until > ?").get(nameHash(name), now));
  }

  sweep(now) {
    this.db.prepare("DELETE FROM reserved_names WHERE until <= ?").run(now);
    return this.finishDeletions(now);
  }

  // A deleted account that a ban still holds, found by the name it had or by its stone's name: { id, name } (the
  // stone's name) or null. For staff who lift such a ban.
  held(name) {
    const numbered = new RegExp(`^${DELETED} (\\d+)$`, "i").exec(String(name).trim());
    const row = numbered
      ? this.db.prepare("SELECT held_for AS id FROM reserved_names WHERE held_for = ?").get(Number(numbered[1]))
      : this.db.prepare("SELECT held_for AS id FROM reserved_names WHERE name_hash = ? AND held_for IS NOT NULL").get(nameHash(name));
    return row ? { id: row.id, name: stone(row.id) } : null;
  }

  // ---- the download -----------------------------------------------------------------------------------------------
  // Everything kept about the account, in plain names. Secrets are not data about the person and are left out: the
  // password's hash, session tokens' hashes, passkeys' keys, the authenticator's setup key, recovery codes' hashes.
  export(id, now) {
    const p = this.db.prepare("SELECT id, name, created_at FROM players WHERE id = ? AND deleted_at IS NULL").get(id);
    if (!p) return null;
    const iso = (ms) => (ms ? new Date(ms).toISOString() : null);
    const name = (pid) => this.db.prepare("SELECT name FROM players WHERE id = ?").get(pid)?.name ?? null;
    const email = this.has("emails") ? this.db.prepare("SELECT address, created_at, confirmed_at FROM emails WHERE player_id = ?").get(id) : null;
    const totp = this.db.prepare("SELECT created_at, confirmed_at FROM totp WHERE player_id = ?").get(id);
    return {
      about: "What this service keeps about your account. Not included: secrets (your password's hash, sign-in tokens, passkey keys, the authenticator's setup key) and what others recorded about you (reports by other players, the moderators' log).",
      made: iso(now),
      account: { id: p.id, name: p.name, created: iso(p.created_at), role: this.db.prepare("SELECT role FROM player_roles WHERE player_id = ?").get(id)?.role ?? "player",
        lastAddress: this.db.prepare("SELECT ip, at FROM player_addresses WHERE player_id = ?").all(id).map((r) => ({ address: r.ip, at: iso(r.at) }))[0] ?? null },
      email: email ? { address: email.address, added: iso(email.created_at), confirmed: iso(email.confirmed_at) } : null,
      signIn: {
        authenticatorApp: totp?.confirmed_at ? { since: iso(totp.confirmed_at) } : null,
        passkeys: this.all("SELECT name, created_at, used_at, device_type, backed_up FROM passkeys WHERE player_id = ? ORDER BY id", id)
          .map((r) => ({ name: r.name, added: iso(r.created_at), lastUsed: iso(r.used_at), kept: r.backed_up ? "synced" : "on one device" })),
        recoveryCodes: this.all("SELECT created_at, used_at FROM recovery_codes WHERE player_id = ?", id).map((r) => ({ made: iso(r.created_at), used: iso(r.used_at) })),
        browsers: this.all("SELECT created_at, seen_at, expires_at, ip, agent, method FROM web_sessions WHERE player_id = ? ORDER BY created_at", id)
          .map((r) => ({ since: iso(r.created_at), lastSeen: iso(r.seen_at), until: iso(r.expires_at), address: r.ip, browser: r.agent, how: r.method })),
        games: this.all("SELECT created_at, seen_at, ip, client, method FROM game_session_info WHERE player_id = ? ORDER BY created_at", id)
          .map((r) => ({ since: iso(r.created_at), lastSeen: iso(r.seen_at), address: r.ip, game: r.client, how: r.method }))
      },
      ratings: this.all("SELECT pool, rating, peak, wins, losses, streak FROM ratings WHERE player_id = ? ORDER BY pool", id),
      seasons: this.has("season_records") ? this.all("SELECT season, pool, rating, peak, wins, losses, rank FROM season_records WHERE player_id = ? ORDER BY season, pool", id) : [],
      matches: this.all(`SELECT m.id, m.kind, m.queue, m.map_id, m.ranked, m.status, m.created_at, m.completed_at, mp.slot, mp.team, mp.rating_before, mp.rating_after, mp.outcome
        FROM match_players mp JOIN matches m ON m.id = mp.match_id WHERE mp.player_id = ? ORDER BY m.created_at`, id)
        .map((r) => ({ id: r.id, kind: r.kind, queue: r.queue, map: r.map_id, ranked: Boolean(r.ranked), status: r.status, started: iso(r.created_at), ended: iso(r.completed_at),
          slot: r.slot, team: r.team, ratingBefore: r.rating_before, ratingAfter: r.rating_after, outcome: r.outcome })),
      replaysUploaded: this.all("SELECT match_id, size, at FROM replays WHERE uploader_id = ? ORDER BY at", id).map((r) => ({ match: r.match_id, bytes: r.size, at: iso(r.at) })),
      tournaments: this.has("tournament_players") ? this.all(`SELECT t.id, t.name, t.status, tp.rating, tp.seed, tp.registered_at FROM tournament_players tp
        JOIN tournaments t ON t.id = tp.tournament_id WHERE tp.player_id = ? ORDER BY tp.registered_at`, id)
        .map((r) => ({ id: r.id, name: r.name, status: r.status, rating: r.rating, seed: r.seed, entered: iso(r.registered_at) })) : [],
      friends: this.all("SELECT friend_id AS other, state, created_at, 'you asked' AS side FROM friends WHERE player_id = ? UNION ALL SELECT player_id, state, created_at, 'they asked' FROM friends WHERE friend_id = ?", id, id)
        .map((r) => ({ name: name(r.other), state: r.state, side: r.side, since: iso(r.created_at) })),
      messages: this.all("SELECT from_id, to_id, text, at FROM direct_messages WHERE from_id = ? OR to_id = ? ORDER BY id", id, id)
        .map((r) => ({ from: name(r.from_id), to: name(r.to_id), text: r.text, at: iso(r.at) })),
      moderation: {
        bans: this.all("SELECT reason, created_at, ends_at, lifted_at FROM bans WHERE player_id = ? ORDER BY id", id).map((r) => ({ reason: r.reason, from: iso(r.created_at), until: iso(r.ends_at), lifted: iso(r.lifted_at) })),
        mutes: this.all("SELECT scope, reason, created_at, ends_at, lifted_at FROM mutes WHERE player_id = ? ORDER BY id", id)
          .map((r) => ({ scope: r.scope, reason: r.reason, from: iso(r.created_at), until: iso(r.ends_at), lifted: iso(r.lifted_at) })),
        reportsYouFiled: this.all("SELECT target_id, reason, match_id, created_at, status FROM reports WHERE reporter_id = ? ORDER BY id", id)
          .map((r) => ({ about: name(r.target_id), reason: r.reason, match: r.match_id, at: iso(r.created_at), status: r.status }))
      }
    };
  }

  // ---- deletion ---------------------------------------------------------------------------------------------------
  // { name, stone, held } or null when there is no such (undeleted) account. held: banned now, so the name stays
  // reserved and the last address stays until the ban ends.
  delete(id, now) {
    const p = this.db.prepare("SELECT id, name FROM players WHERE id = ? AND deleted_at IS NULL").get(id);
    if (!p) return null;
    const held = Boolean(this.db.prepare(`SELECT 1 FROM bans WHERE player_id = ? AND ${ACTIVE}`).get(id, now));
    const addresses = new Set();
    for (const table of ["player_addresses", "web_sessions", "game_session_info"])
      for (const r of this.db.prepare(`SELECT ip FROM ${table} WHERE player_id = ?`).all(id)) if (r.ip) addresses.add(r.ip);
    this.db.exec("BEGIN");
    try {
      for (const table of ["ratings", "sessions", "game_session_info", "web_sessions", "recovery_codes", "totp", "passkeys", "passkey_users", "emails", "mail_tokens",
        "player_roles", "mutes", "season_records"])
        if (this.has(table)) this.db.prepare(`DELETE FROM ${table} WHERE player_id = ?`).run(id);
      this.db.prepare("DELETE FROM friends WHERE player_id = ? OR friend_id = ?").run(id, id);
      this.db.prepare("DELETE FROM direct_messages WHERE from_id = ? OR to_id = ?").run(id, id);
      this.db.prepare("DELETE FROM replays WHERE uploader_id = ?").run(id);
      this.db.prepare("DELETE FROM reports WHERE target_id = ?").run(id);
      // a tournament that has not begun loses the entry; one that has keeps its bracket, under the stone's name
      if (this.has("tournament_players"))
        this.db.prepare("DELETE FROM tournament_players WHERE player_id = ? AND tournament_id IN (SELECT id FROM tournaments WHERE started_at IS NULL)").run(id);
      this.db.prepare(`DELETE FROM bans WHERE player_id = ? AND NOT (${ACTIVE})`).run(id, now);
      if (!held) this.db.prepare("DELETE FROM player_addresses WHERE player_id = ?").run(id);
      this.scrub(id, p.name, [...addresses]);
      this.db.prepare("UPDATE players SET name = ?, pw_salt = ?, pw_hash = ?, created_at = 0, deleted_at = ? WHERE id = ?")
        .run(stone(id), randomBytes(16).toString("hex"), randomBytes(32).toString("hex"), now, id);
      this.db.prepare("INSERT OR REPLACE INTO reserved_names (name_hash, until, held_for) VALUES (?, ?, ?)").run(nameHash(p.name), held ? HELD : now + RESERVE_MS, held ? id : null);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return { name: p.name, stone: stone(id), held };
  }

  // Deleted accounts that a ban held and whose ban has ended meanwhile (run out, or lifted): the ban's rows and the
  // address go, and the name's 90 days begin. How many were finished.
  finishDeletions(now) {
    const done = this.all(`SELECT held_for AS id FROM reserved_names r WHERE held_for IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM bans b WHERE b.player_id = r.held_for AND ${ACTIVE})`, now);
    for (const { id } of done) {
      this.db.exec("BEGIN");
      try {
        this.db.prepare("DELETE FROM bans WHERE player_id = ?").run(id);
        this.db.prepare("DELETE FROM player_addresses WHERE player_id = ?").run(id);
        this.db.prepare("UPDATE reserved_names SET until = ?, held_for = NULL WHERE held_for = ?").run(now + RESERVE_MS, id);
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    }
    // an address held with a long ban goes after 90 days all the same
    this.db.prepare("DELETE FROM player_addresses WHERE player_id IN (SELECT id FROM players WHERE deleted_at IS NOT NULL AND deleted_at <= ?)").run(now - RESERVE_MS);
    return done.length;
  }

  // The name (and these addresses) out of the records that stay.
  // - Where a column holds exactly a name (who banned, who set a role), an equal name is replaced.
  // - Words are searched only in rows that are the account's own: what was recorded about it or by it, the reports
  //   it filed. JSON is read as JSON, never as text, and only its words are changed, never its keys.
  // What other people wrote about other accounts is theirs and is not searched.
  scrub(id, name, addresses) {
    // (a name may hold . _ - itself, so "bob" is not taken out of "bob.b" or "bob-2"; an address not out of a longer one)
    const quote = (w) => String(w).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const named = new RegExp(`(?<![A-Za-z0-9_-]|[A-Za-z0-9]\\.)${quote(name)}(?![A-Za-z0-9_-]|\\.[A-Za-z0-9])`, "gi");
    const numbered = addresses.length ? new RegExp(`(?<![0-9A-Fa-f:.])(?:${addresses.map(quote).join("|")})(?![0-9A-Fa-f:]|\\.[0-9])`, "gi") : null;
    const clean = (text) => (numbered ? String(text).replace(numbered, "(removed)") : String(text)).replace(named, DELETED);
    // (the words in it, never its keys: those are the record's own shape)
    const walk = (v) => (typeof v === "string" ? clean(v) : Array.isArray(v) ? v.map(walk)
      : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)])) : v);
    const cleanJson = (text) => {
      try {
        return JSON.stringify(walk(JSON.parse(text)));
      } catch {
        return null;  // not JSON after all: nothing of it is kept
      }
    };
    const rewrite = (table, column, how, where, args) => {
      if (!this.has(table)) return;
      for (const row of this.db.prepare(`SELECT id AS k, ${column} AS v FROM ${table} WHERE ${column} IS NOT NULL AND (${where})`).all(...args)) {
        const next = how(String(row.v));
        if (next !== row.v) this.db.prepare(`UPDATE ${table} SET ${column} = ? WHERE id = ?`).run(next, row.k);
      }
    };
    const acted = !SERVICE_NAMES.has(name.toLowerCase());  // do rows that say this name mean this account?
    const is = (column) => `${column} = ? COLLATE NOCASE`;
    // the account's own rows, in words
    rewrite("audit_log", "detail", cleanJson, "actor_id = ? OR target_id = ?", [id, id]);
    // (a match's details are the other players' record too, and hold slots and results, no names: left as they are)
    rewrite("bans", "reason", clean, acted ? `player_id = ? OR ${is("by_name")} OR ${is("lifted_by")}` : "player_id = ?", acted ? [id, name, name] : [id]);
    for (const column of ["reason", "note"]) rewrite("reports", column, clean, acted ? `reporter_id = ? OR ${is("handled_by")}` : "reporter_id = ?", acted ? [id, name] : [id]);
    if (acted) {
      rewrite("mutes", "reason", clean, `${is("by_name")} OR ${is("lifted_by")}`, [name, name]);
      rewrite("tournaments", "name", clean, is("created_by"), [name]);
    }
    // the name itself, where a column holds one
    this.db.prepare("UPDATE audit_log SET actor = ? WHERE actor_id = ?").run(DELETED, id);
    this.db.prepare("UPDATE audit_log SET target = ? WHERE target_id = ?").run(DELETED, id);
    if (!acted) return;
    for (const [table, columns] of [["bans", ["by_name", "lifted_by"]], ["mutes", ["by_name", "lifted_by"]], ["reports", ["handled_by"]], ["player_roles", ["set_by"]], ["tournaments", ["created_by"]]])
      if (this.has(table)) for (const column of columns) this.db.prepare(`UPDATE ${table} SET ${column} = ? WHERE ${column} = ? COLLATE NOCASE`).run(DELETED, name);
  }
}
