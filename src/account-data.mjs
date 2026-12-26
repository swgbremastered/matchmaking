// What the service holds about one account, as a download, and the account's deletion.
//
// Deleting removes everything personal. Finished matches stay for the other players, so the row in `players` stays
// too, as a stone in place of the person: the name becomes "Deleted player N", the password is gone, nothing else is
// left with it. The name is reserved for 90 days (kept as a hash) so that nobody poses as its former owner straight
// away. A banned player's name and last address are kept until the ban ends ("held"), so that deleting is no way
// around a ban; finishDeletions() completes those when their time comes.
import { randomBytes } from "node:crypto";
import { sha256 } from "./account-store.mjs";

export const DELETED = "Deleted player";
export const RESERVE_MS = 90 * 86_400_000;
const nameHash = (name) => sha256(`name:${String(name).toLowerCase()}`);
const ACTIVE = "lifted_at IS NULL AND (ends_at IS NULL OR ends_at > ?)";

export class AccountData {
  constructor(db) {
    this.db = db;
    db.exec("CREATE TABLE IF NOT EXISTS reserved_names (name_hash TEXT PRIMARY KEY, until INTEGER NOT NULL)");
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
      about: "Everything this service keeps about your account. Secrets (your password's hash, sign-in tokens, passkey keys, the authenticator's setup key) are not included.",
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
  // { name, held } or null when there is no such (undeleted) account. held: banned now, so the name and the last
  // address stay until the ban ends.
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
      this.db.prepare("UPDATE players SET pw_salt = ?, pw_hash = ?, created_at = 0, deleted_at = ? WHERE id = ?")
        .run(randomBytes(16).toString("hex"), randomBytes(32).toString("hex"), now, id);
      this.scrub(id, p.name, held ? [] : [...addresses]);
      if (!held) this.finish(id, p.name, now);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return { name: p.name, held };
  }

  // The name leaves the row, is reserved, and what a ban kept goes too.
  finish(id, name, now) {
    this.db.prepare("DELETE FROM bans WHERE player_id = ?").run(id);
    this.db.prepare("DELETE FROM player_addresses WHERE player_id = ?").run(id);
    this.db.prepare("UPDATE players SET name = ? WHERE id = ?").run(`${DELETED} ${id}`, id);
    this.db.prepare("INSERT OR REPLACE INTO reserved_names (name_hash, until) VALUES (?, ?)").run(nameHash(name), now + RESERVE_MS);
  }

  // Deleted accounts that were held by a ban which has ended meanwhile: how many were finished.
  finishDeletions(now) {
    const held = this.all(`SELECT id, name FROM players p WHERE deleted_at IS NOT NULL AND name NOT LIKE '${DELETED} %'
      AND NOT EXISTS (SELECT 1 FROM bans b WHERE b.player_id = p.id AND ${ACTIVE})`, now);
    for (const p of held) {
      const addresses = this.db.prepare("SELECT ip FROM player_addresses WHERE player_id = ?").all(p.id).map((r) => r.ip);
      this.db.exec("BEGIN");
      try {
        this.finish(p.id, p.name, now);
        this.scrub(p.id, p.name, addresses);
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    }
    return held.length;
  }

  // The name (and these addresses) out of what other rows say in words: who did something, to whom, and why.
  // Whole words only, any case. What other players wrote to each other is theirs and is not touched.
  scrub(id, name, addresses) {
    // (a name may hold . _ - itself, so "bob" is not taken out of "bob.b" or "bob-2"; an address not out of a longer one)
    const quote = (w) => String(w).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const named = new RegExp(`(?<![A-Za-z0-9_-]|[A-Za-z0-9]\\.)${quote(name)}(?![A-Za-z0-9_-]|\\.[A-Za-z0-9])`, "gi");
    const numbered = addresses.length ? new RegExp(`(?<![0-9A-Fa-f:.])(?:${addresses.map(quote).join("|")})(?![0-9A-Fa-f:]|\\.[0-9])`, "gi") : null;
    const clean = (text) => (numbered ? text.replace(numbered, "(removed)") : text).replace(named, DELETED);
    this.db.prepare("UPDATE audit_log SET actor = ? WHERE actor_id = ?").run(DELETED, id);
    this.db.prepare("UPDATE audit_log SET target = ? WHERE target_id = ?").run(DELETED, id);
    // (a ban on an address alone is the service's own record and keeps its address)
    const mine = `id IN (SELECT match_id FROM match_players WHERE player_id = ${Number(id)})`;
    const columns = [["audit_log", "id", ["actor", "target", "detail"]], ["bans", "id", ["reason", "by_name", "lifted_by"]], ["mutes", "id", ["reason", "by_name", "lifted_by"]],
      ["reports", "id", ["reason", "handled_by", "note"]], ["player_roles", "player_id", ["set_by"]], ["matches", "id", ["detail"], mine], ["tournaments", "id", ["name", "created_by"]]];
    for (const [table, key, cols, where] of columns) {
      if (!this.has(table)) continue;
      for (const col of cols) {
        for (const row of this.db.prepare(`SELECT ${key} AS k, ${col} AS v FROM ${table} WHERE ${col} IS NOT NULL${where ? ` AND ${where}` : ""}`).all()) {
          const text = String(row.v);
          const next = clean(text);
          if (next !== text) this.db.prepare(`UPDATE ${table} SET ${col} = ? WHERE ${key} = ?`).run(next, row.k);
        }
      }
    }
  }
}
