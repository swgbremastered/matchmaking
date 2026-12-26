// "Sign in with browser": the codes that connect a waiting game to a signed-in browser.
//
// The game asks for a code on its own connection and shows it; the player types it on the account pages, where they
// are signed in (with a passkey or two steps, if the account has them), and confirms. The waiting connection is then
// logged in. A code is never part of a link (a link with a code in it could be sent to someone, whose sign-in the
// sender's game would then get), works once, lives a few minutes, and belongs to the connection that asked: when that
// connection closes, logs in another way or asks again, the code is gone.
import { randomBytes } from "node:crypto";

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";  // no 0/O, 1/I
const LENGTH = 8;                                      // 32^8: 40 bits, against a handful of codes waiting at a time

export function newLoginCode() {
  let out = "";
  for (const byte of randomBytes(LENGTH)) out += ALPHABET[byte & 31];
  return out;
}

// As typed: any case, with or without the dash or spaces. "" when it cannot be a code.
export function normalLoginCode(code) {
  const c = String(code ?? "").toUpperCase().replace(/[\s-]/g, "");
  return c.length === LENGTH && [...c].every((ch) => ALPHABET.includes(ch)) ? c : "";
}

export const shownLoginCode = (code) => `${code.slice(0, 4)}-${code.slice(4)}`;

export class BrowserLogins {
  constructor({ now = () => Date.now(), ttlMs = 5 * 60_000, maxWaiting = 500, maxPerAddress = 5 } = {}) {
    this.now = now;
    this.ttlMs = ttlMs;
    this.maxWaiting = maxWaiting;
    this.maxPerAddress = maxPerAddress;
    this.waiting = new Map();  // code -> { code, conn, ip, client, at, expiresAt }
  }

  of(conn) {
    for (const entry of this.waiting.values()) if (entry.conn === conn) return entry;
    return null;
  }

  // A new code for this connection, in place of any it had. null when too many are waiting.
  ask(conn) {
    this.drop(conn);
    this.sweep();
    let sameAddress = 0;
    for (const entry of this.waiting.values()) if (entry.ip === conn.ip) sameAddress += 1;
    if (this.waiting.size >= this.maxWaiting || sameAddress >= this.maxPerAddress) return null;
    let code = newLoginCode();
    while (this.waiting.has(code)) code = newLoginCode();
    const at = this.now();
    const entry = { code, conn, ip: conn.ip, client: conn.version || "", at, expiresAt: at + this.ttlMs };
    this.waiting.set(code, entry);
    return entry;
  }

  // The waiting entry for a typed code, or null (wrong, used, expired: nobody is told which).
  find(typed) {
    const entry = this.waiting.get(normalLoginCode(typed));
    if (!entry) return null;
    if (entry.expiresAt <= this.now()) {
      this.waiting.delete(entry.code);
      return null;
    }
    return entry;
  }

  // The same, and the code is used up.
  take(typed) {
    const entry = this.find(typed);
    if (entry) this.waiting.delete(entry.code);
    return entry;
  }

  drop(conn) {
    const entry = this.of(conn);
    if (entry) this.waiting.delete(entry.code);
    return entry;
  }

  sweep() {
    const t = this.now();
    for (const [code, entry] of this.waiting) if (entry.expiresAt <= t || entry.conn.socket.destroyed) this.waiting.delete(code);
  }
}
