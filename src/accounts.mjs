// Who is signed in: the one place that decides it, for the game's log-in, the admin dashboard and the account pages.
// A door (the game, the dashboard, a page) asks here and never checks a password itself, so a rule added here holds
// at every door.
//
// Wrong tries count per account name in one counter shared by all doors (the game's limits.loginFailuresPerAccount in
// limits.loginLockoutMinutes): eight wrong passwords in the game leave none for the pages. A refusal never says
// whether the name exists.
import { WindowLimiter } from "./limits.mjs";
import { normalCode } from "./account-store.mjs";
import { base32Encode, matchStep, newSecret, otpauthUri, seal, unseal } from "./totp.mjs";

// A refusal with a reason for the log (never shown) and a message for the person.
export class AuthError extends Error {
  constructor(reason, message, extra) {
    super(message);
    this.reason = reason;
    this.extra = extra;  // goes along in the game protocol's error message
  }
}

export const nameKey = (name) => String(name ?? "").slice(0, 64).toLowerCase();

// Wrong second-step codes per account: a few in a quarter of an hour, and a cap per day. A six-digit code can be
// guessed, so the tries must stay rare for someone who already has the password; nobody else gets this far, so the
// lock cannot be used to keep a stranger's account shut.
export const STEP_TRIES = Object.freeze({ perQuarterHour: 5, perDay: 20 });

export class Accounts {
  // key: the 32 bytes that seal authenticator setup keys (the config's account.keyFile), or null: no authenticator
  // codes on this server.
  constructor({ store, mm = null, now = () => Date.now(), log = null, failures = null, key = null, issuer = "SWGB Remastered" }) {
    this.store = store;
    this.db = store.acct;
    this.mm = mm;
    this.now = now;
    this.log = log;
    this.key = key;
    this.issuer = issuer;
    this.failures = failures ?? new WindowLimiter({ limit: 0, windowMs: 60_000, now });
    this.stepFailures = new WindowLimiter({ limit: STEP_TRIES.perQuarterHour, windowMs: 15 * 60_000, now });
    this.stepFailuresDay = new WindowLimiter({ limit: STEP_TRIES.perDay, windowMs: 86_400_000, now });
    this.enders = [];  // (playerId) => void: sessions kept elsewhere (the admin dashboard's, in memory)
  }

  sweep() {
    this.stepFailures.sweep();
    this.stepFailuresDay.sweep();
  }

  // ---- two-step sign-in -------------------------------------------------------------------------------------------
  // What protects the account beyond its password. With either, a password alone signs in nowhere.
  protection(playerId) {
    const totp = Boolean(this.db.totp(playerId)?.confirmedAt);
    const passkeys = this.db.passkeyCount(playerId);
    return { totp, passkeys, any: totp || passkeys > 0 };
  }

  // The game's log-in and any other door that takes a password only: an account with two-step sign-in is sent to
  // the browser. Called after the password was right, so the answer tells a stranger nothing.
  refusePasswordAlone(playerId) {
    if (this.protection(playerId).any)
      throw new AuthError("two_step", "this account has two-step sign-in: use \"Sign in with browser\"", { twoStep: true });
  }

  totpSecret(playerId, row) {
    if (!this.key) throw new AuthError("no_key", "authenticator codes are not set up on this server");
    return unseal(this.key, row.secret, `totp:${playerId}`);
  }

  // A new setup key, not in use until a code from it is confirmed. Returns what the player's app needs.
  totpStart(playerId) {
    if (!this.key) throw new AuthError("no_key", "authenticator codes are not set up on this server");
    if (this.db.totp(playerId)?.confirmedAt) throw new AuthError("has_totp", "this account already has an authenticator app; remove it first");
    const secret = newSecret();
    this.db.putPendingTotp(playerId, seal(this.key, secret, `totp:${playerId}`), this.now());
    return this.totpSetup(playerId, secret);
  }

  // The setup key waiting to be confirmed, or null.
  totpPending(playerId) {
    const row = this.db.totp(playerId);
    return row && !row.confirmedAt ? this.totpSetup(playerId, this.totpSecret(playerId, row)) : null;
  }

  totpSetup(playerId, secret) {
    return { key: base32Encode(secret), uri: otpauthUri({ issuer: this.issuer, account: this.store.player(playerId).name, secret }) };
  }

  // The first code from the app switches the authenticator on. false: a wrong code (it counts as a wrong try).
  totpConfirm(playerId, code) {
    const row = this.db.totp(playerId);
    if (!row || row.confirmedAt) throw new AuthError("no_pending_totp", "start the set-up again");
    this.checkStepLock(playerId);
    const step = matchStep(this.totpSecret(playerId, row), digits(code), this.now());
    if (step === null || !this.db.confirmTotp(playerId, step, this.now())) {
      this.stepFailed(playerId);
      return false;
    }
    this.log?.event("info", "totp_added", { player: this.store.player(playerId)?.name });
    return true;
  }

  totpRemove(playerId) {
    if (this.db.removeTotp(playerId)) this.log?.event("info", "totp_removed", { player: this.store.player(playerId)?.name });
  }

  checkStepLock(playerId) {
    const key = `step:${playerId}`;
    if (this.stepFailures.blocked(key) || this.stepFailuresDay.blocked(key)) throw new AuthError("step_locked", "too many wrong codes; try again later");
  }

  stepFailed(playerId) {
    this.stepFailures.add(`step:${playerId}`);
    this.stepFailuresDay.add(`step:${playerId}`);
  }

  // The second step with something typed: a code from the authenticator app, or a recovery code. Returns which it
  // was. Each authenticator code and each recovery code is taken once.
  // recovery false: a recovery code is not taken (it already stood for the password in this sign-in: one sheet of
  // codes is never the whole of an account with two-step sign-in).
  secondStep(playerId, code, { recovery = true } = {}) {
    this.checkStepLock(playerId);
    const typed = String(code ?? "");
    let how = null;
    if (!recovery && !/^\d{6}$/.test(digits(typed)) && normalCode(typed))
      throw new AuthError("need_other_step", "a recovery code already stood for the password: now use the authenticator app or a passkey");
    if (/^\d{6}$/.test(digits(typed))) {
      const row = this.db.totp(playerId);
      if (row?.confirmedAt && this.key) {
        const step = matchStep(this.totpSecret(playerId, row), digits(typed), this.now(), row.lastStep);
        if (step !== null && this.db.takeTotpStep(playerId, step)) how = "authenticator code";
      }
    } else if (normalCode(typed) && this.db.useRecoveryCode(playerId, typed, this.now())) how = "recovery code";
    if (!how) {
      this.stepFailed(playerId);
      this.log?.event("warn", "second_step_refused", { player: this.store.player(playerId)?.name });
      throw new AuthError("bad_code", "wrong code");
    }
    return how;
  }

  // A second step was added or taken away: every other sign-in ends (a kept game session from before two-step
  // sign-in must not outlive it). The first time an account gets one, it also gets recovery codes if it has none;
  // they are returned to be shown once.
  protectionChanged(playerId, { keepWeb = "", added = false } = {}) {
    this.signOutEverywhere(playerId, { keepWeb, reason: "the account's sign-in settings were changed" });
    return added && this.db.recoveryCodesLeft(playerId) === 0 ? this.db.newRecoveryCodes(playerId, this.now()) : null;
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
    this.db.dropMailTokens(playerId, "reset");  // a link asked for under the old password is over
    this.signOutEverywhere(playerId, { reason: "the account's password was changed" });
    this.log?.event("info", "password_changed", { player: this.store.player(playerId)?.name });
  }

  // A lost password: the name, one recovery code and the new password. The code is used up only when everything else
  // is in order, and the refusal is the same for a wrong name as for a wrong code.
  // One recovery code stands for one thing, here the password. On an account with two-step sign-in the second step
  // is still to come: the new password is returned as `waiting` (salt and hash) and put in place by
  // finishRecovery() after it. Without two-step sign-in it is in place when this returns.
  recoverPassword(name, code, password) {
    const key = nameKey(name);
    if (this.failures.blocked(key)) throw new AuthError("account_locked", "too many failed tries for that name; try again later");
    let record;
    try {
      record = this.store.passwordRecord(password);
    } catch (error) {
      throw new AuthError("bad_new_password", error.message);
    }
    const player = this.store.playerByName(name);
    if (!this.db.useRecoveryCode(player?.id ?? null, code, this.now())) {
      this.failures.add(key);
      throw new AuthError("bad_recovery", "wrong name or recovery code");
    }
    this.failures.clear(key);
    if (this.protection(player.id).any) return { playerId: player.id, waiting: record };
    this.finishRecovery(player.id, record);
    return { playerId: player.id, waiting: null };
  }

  // A lost password, by a link sent to the account's confirmed email address. The link stands for the password only:
  // an account with two-step sign-in still owes its second step, as with a recovery code (see recoverPassword).
  resetByMail(token, password) {
    let record;
    try {
      record = this.store.passwordRecord(password);
    } catch (error) {
      throw new AuthError("bad_new_password", error.message);
    }
    const found = this.db.useMailToken(token, "reset", this.now());
    if (!found) throw new AuthError("bad_link", "that link does not work any more; ask for a new one");
    const name = this.store.player(found.playerId).name;
    this.failures.clear(nameKey(name));
    if (this.protection(found.playerId).any) return { playerId: found.playerId, name, waiting: record };
    this.finishRecovery(found.playerId, record);
    return { playerId: found.playerId, name, waiting: null };
  }

  // ---- the end of an account ---------------------------------------------------------------------------------------
  // Out of everything that is running (party, queue, lobby, open connections, every sign-in), then out of the
  // database (src/account-data.mjs). { name, held } or null.
  deleteAccount(playerId) {
    if (!this.store.player(playerId)) return null;
    // An admin is made and unmade at the server, and so is its end: a name listed in the settings would make whoever
    // registers it next an admin.
    if (this.store.mod.role(playerId) === "admin") throw new AuthError("is_admin", "an admin account is not deleted here: ask the server's operator to take the role away first");
    this.mm?.partyLeave(playerId);
    this.signOutEverywhere(playerId, { reason: "the account was deleted" });
    this.mm?.presence.delete(playerId);
    this.stepFailures.clear(`step:${playerId}`);
    this.stepFailuresDay.clear(`step:${playerId}`);
    const done = this.store.data.delete(playerId, this.now());
    if (done) {
      this.failures.clear(nameKey(done.name));
      this.store.mod.audit({ actor: "player", action: "account_deleted", targetId: playerId, target: "Deleted player", detail: { held: done.held }, now: this.now() });
      this.log?.event("info", "account_deleted", { id: playerId, held: done.held });
      this.mm?.forgetPlayer(playerId, done.stone);
      this.mm?.refreshPresence();
    }
    return done;
  }

  // ---- the operator at the server's own shell (src/admin.mjs), above every role ------------------------------------
  operatorTarget(name) {
    const player = this.store.playerByName(name);
    if (!player) throw new Error("no such player");
    return player;
  }

  operatorStatus(name) {
    const player = this.operatorTarget(name);
    const p = this.protection(player.id);
    return { name: player.name, role: this.store.mod.role(player.id), authenticator: p.totp, passkeys: p.passkeys, recoveryCodes: this.db.recoveryCodesLeft(player.id) };
  }

  // An authenticator set up from the shell, in use at once (for an admin before the account pages are reachable).
  // Whoever reads the output holds the account's second step: it is for the account's owner only.
  operatorAuthenticator(name) {
    const player = this.operatorTarget(name);
    if (!this.key) throw new Error("authenticator codes need the config's account.keyFile (or --key FILE)");
    const secret = newSecret();
    this.db.putTotp(player.id, seal(this.key, secret, `totp:${player.id}`), this.now());
    const recoveryCodes = this.protectionChanged(player.id, { added: true });
    this.store.mod.audit({ actor: "operator", action: "authenticator_set", targetId: player.id, target: player.name, now: this.now() });
    return { name: player.name, ...this.totpSetup(player.id, secret), ...(recoveryCodes ? { recoveryCodes } : {}) };
  }

  // A player who lost every second step and every recovery code, and whom the operator knows to be the owner: the
  // authenticator and the passkeys go, the password stays.
  operatorTwoStepOff(name) {
    const player = this.operatorTarget(name);
    const had = this.protection(player.id);
    this.db.removeTotp(player.id);
    this.db.removePasskeys(player.id);
    this.protectionChanged(player.id);
    this.store.mod.audit({ actor: "operator", action: "two_step_off", targetId: player.id, target: player.name, detail: { authenticator: had.totp, passkeys: had.passkeys }, now: this.now() });
    return { name: player.name, removed: { authenticator: had.totp, passkeys: had.passkeys } };
  }

  finishRecovery(playerId, record) {
    this.store.setPasswordRecord(playerId, record);
    this.db.dropMailTokens(playerId, "reset");
    this.signOutEverywhere(playerId, { reason: "the account's password was changed" });
    this.log?.event("info", "password_recovered", { player: this.store.player(playerId)?.name });
  }
}

const digits = (code) => String(code ?? "").replace(/\s/g, "");
