// Passkeys (WebAuthn). Every check of what a browser sends back is done by @simplewebauthn/server, the server's one
// outside library: the challenge, the origin, the site the passkey belongs to, the signature, the counter. Nothing of
// that is home-made here; this file only keeps the records and asks the library.
//
// A passkey belongs to one host name (the RP ID): the name of the account pages, taken from the config's
// account.origin and never from a request. Moving the pages to another name makes every passkey useless.
//
// Every passkey here is a discoverable one made and used with user verification (a PIN, a fingerprint, a face), so
// it is a whole sign-in by itself and the sign-in needs no account name: there is nothing to probe names with.
import { generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse } from "@simplewebauthn/server";
import { AuthError } from "./accounts.mjs";

// EdDSA, ES256, RS256: what authenticators offer today. Named here so the list never changes with the library.
const ALGORITHMS = [-8, -7, -257];
export const MAX_PASSKEYS = 10;
const refused = () => new AuthError("bad_passkey", "that passkey was not accepted");

export const passkeyName = (value) => String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 40) || "Passkey";

export class Passkeys {
  constructor({ db, origin, rpName = "SWGB Remastered", now = () => Date.now() }) {
    this.db = db;
    this.origin = origin;
    this.rpId = new URL(origin).hostname;
    this.rpName = rpName;
    this.now = now;
  }

  // What the browser needs to make a passkey for this account. The caller keeps options.challenge for register().
  registrationOptions(player) {
    return generateRegistrationOptions({
      rpName: this.rpName, rpID: this.rpId, userName: player.name, userDisplayName: player.name,
      userID: Buffer.from(this.db.passkeyHandle(player.id), "base64url"), attestationType: "none", supportedAlgorithmIDs: ALGORITHMS,
      excludeCredentials: this.db.passkeys(player.id).map((p) => ({ id: p.credentialId, transports: p.transports })),
      authenticatorSelection: { residentKey: "required", userVerification: "required" }
    });
  }

  async register(player, response, challenge, name) {
    if (this.db.passkeyCount(player.id) >= MAX_PASSKEYS) throw new AuthError("too_many_passkeys", `an account has at most ${MAX_PASSKEYS} passkeys`);
    let result;
    try {
      result = await verifyRegistrationResponse({ response, expectedChallenge: challenge, expectedOrigin: this.origin, expectedRPID: this.rpId,
        requireUserVerification: true, supportedAlgorithmIDs: ALGORITHMS });
    } catch {
      throw refused();
    }
    if (!result.verified) throw refused();
    const { credential, credentialDeviceType, credentialBackedUp } = result.registrationInfo;
    if (this.db.passkeyByCredential(credential.id)) throw refused();
    this.db.addPasskey(player.id, { credentialId: credential.id, publicKey: credential.publicKey, counter: credential.counter,
      transports: (response?.response?.transports ?? []).filter((t) => /^[a-z-]{1,16}$/.test(t)).slice(0, 8), name: passkeyName(name),
      deviceType: credentialDeviceType, backedUp: credentialBackedUp, now: this.now() });
  }

  // No list of passkeys and no name: the browser offers the ones it holds for this site.
  authenticationOptions() {
    return generateAuthenticationOptions({ rpID: this.rpId, userVerification: "required", allowCredentials: [] });
  }

  // The account a passkey's answer proves. The refusal is the same whatever was wrong with it.
  async authenticate(response, challenge) {
    const passkey = this.db.passkeyByCredential(response?.id);
    if (!passkey) throw refused();
    let result;
    try {
      result = await verifyAuthenticationResponse({ response, expectedChallenge: challenge, expectedOrigin: this.origin, expectedRPID: this.rpId,
        requireUserVerification: true, credential: { id: passkey.credentialId, publicKey: passkey.publicKey, counter: passkey.counter, transports: passkey.transports } });
    } catch {
      throw refused();
    }
    if (!result.verified) throw refused();
    // the account the authenticator says it is for must be the one the passkey is kept under
    const handle = response?.response?.userHandle;
    if (handle && handle !== passkey.handle) throw refused();
    this.db.usedPasskey(passkey.id, { counter: result.authenticationInfo.newCounter, backedUp: result.authenticationInfo.credentialBackedUp, now: this.now() });
    return passkey.playerId;
  }
}
