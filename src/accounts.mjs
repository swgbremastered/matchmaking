// Who is signed in: the one place that decides it, for the game's log-in, the admin dashboard and the account pages.
// A door (the game, the dashboard, a page) asks here and never checks a password itself, so a rule added here holds
// at every door.
//
// Wrong tries count per account name in one counter shared by all doors (the game's limits.loginFailuresPerAccount in
// limits.loginLockoutMinutes): eight wrong passwords in the game leave none for the pages. A refusal never says
// whether the name exists.
import { WindowLimiter } from "./limits.mjs";

// A refusal with a reason for the log (never shown) and a message for the person.
export class AuthError extends Error {
  constructor(reason, message, extra) {
    super(message);
    this.reason = reason;
    this.extra = extra;  // goes along in the game protocol's error message
  }
}

export const nameKey = (name) => String(name ?? "").slice(0, 64).toLowerCase();

export class Accounts {
  constructor({ store, mm = null, now = () => Date.now(), log = null, failures = null }) {
    this.store = store;
    this.db = store.acct;
    this.mm = mm;
    this.now = now;
    this.log = log;
    this.failures = failures ?? new WindowLimiter({ limit: 0, windowMs: 60_000, now });
    this.enders = [];  // (playerId) => void: sessions kept elsewhere (the admin dashboard's, in memory)
  }

  // ---- the password -----------------------------------------------------------------------------------------------
  // The account's id when the password is right. Counts a wrong try; refuses a locked name before looking.
  passwordStep(name, password) {
    const key = nameKey(name);
    if (this.failures.blocked(key)) throw new AuthError("account_locked", "too many failed log-ins for that name; try again later");
    try {
      return this.store.verifyPassword(name, password);
    } catch {
      this.failures.add(key);
      throw new AuthError("bad_password", "wrong name or password");
    }
  }

  // The whole sign-in went through: the name's wrong tries are forgotten.
  signedIn(name) {
    this.failures.clear(nameKey(name));
  }

  // ---- sessions ---------------------------------------------------------------------------------------------------
  // Ends every sign-in of the account: the account pages' sessions (but keepWeb, this browser's), the game's
  // "keep me signed in" tokens, the game connection that is open now, and the admin dashboard's.
  signOutEverywhere(playerId, { keepWeb = "", reason = "signed out from the account page" } = {}) {
    this.db.closeWebSessions(playerId, keepWeb);
    this.db.closeGameSessions(playerId);
    this.mm?.disconnect(playerId, { t: "signed_out", reason });
    for (const end of this.enders) end(playerId);
  }

  // One game session by the start of its hash. The connection that is open now may be the one that used it, so it is
  // closed; another session of the same account signs straight back in.
  closeGameSession(playerId, hashPrefix) {
    if (!this.db.closeGameSession(playerId, hashPrefix)) return false;
    this.mm?.disconnect(playerId, { t: "signed_out", reason: "signed out from the account page" });
    return true;
  }

  // ---- changes ----------------------------------------------------------------------------------------------------
  // A new password ends every other sign-in (the caller opens a new session for the browser that asked).
  changePassword(playerId, password) {
    this.store.setPassword(playerId, password);
    this.signOutEverywhere(playerId, { reason: "the account's password was changed" });
    this.log?.event("info", "password_changed", { player: this.store.player(playerId)?.name });
  }

  // A lost password: the name, one recovery code and the new password. The code is used up only when everything else
  // is in order, and the refusal is the same for a wrong name as for a wrong code.
  recoverPassword(name, code, password) {
    const key = nameKey(name);
    if (this.failures.blocked(key)) throw new AuthError("account_locked", "too many failed tries for that name; try again later");
    try {
      this.store.checkPassword(password);
    } catch (error) {
      throw new AuthError("bad_new_password", error.message);
    }
    const player = this.store.playerByName(name);
    if (!this.db.useRecoveryCode(player?.id ?? null, code, this.now())) {
      this.failures.add(key);
      throw new AuthError("bad_recovery", "wrong name or recovery code");
    }
    this.failures.clear(key);
    this.changePassword(player.id, password);
    this.log?.event("info", "password_recovered", { player: player.name });
    return player.id;
  }
}
