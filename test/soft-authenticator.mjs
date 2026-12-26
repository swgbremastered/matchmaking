// A passkey authenticator in software, for the tests: it makes ES256 passkeys and signs with them as a platform
// authenticator would (WebAuthn level 2, attestation "none"), so the server's library checks real signatures. The
// tests can also make it misbehave: another origin, no user verification, a counter that goes back, a wrong key.
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";

const sha256 = (data) => createHash("sha256").update(data).digest();
const b64 = (buffer) => Buffer.from(buffer).toString("base64url");

// CBOR, just what an attestation needs: whole numbers, byte strings, text, maps.
function cbor(value) {
  const head = (major, n) => {
    if (n < 24) return Buffer.from([(major << 5) | n]);
    if (n < 256) return Buffer.from([(major << 5) | 24, n]);
    return Buffer.from([(major << 5) | 25, n >> 8, n & 255]);
  };
  if (typeof value === "number") return value >= 0 ? head(0, value) : head(1, -1 - value);
  if (Buffer.isBuffer(value)) return Buffer.concat([head(2, value.length), value]);
  if (typeof value === "string") return Buffer.concat([head(3, Buffer.byteLength(value)), Buffer.from(value)]);
  if (value instanceof Map) return Buffer.concat([head(5, value.size), ...[...value].flatMap(([k, v]) => [cbor(k), cbor(v)])]);
  throw new Error("cbor: unsupported value");
}

const FLAG = { present: 0x01, verified: 0x04, attested: 0x40 };

export class SoftAuthenticator {
  constructor(origin) {
    this.origin = origin;
    this.passkeys = [];  // { id, privateKey, userHandle, rpId, counter }
  }

  clientData(type, challenge, origin) {
    return Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  }

  // navigator.credentials.create(): a new passkey for the options the server sent.
  create(options, { origin = this.origin, verified = true, rpId = options.rp.id } = {}) {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const jwk = publicKey.export({ format: "jwk" });
    const id = randomBytes(32);
    const cose = cbor(new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, "base64url")], [-3, Buffer.from(jwk.y, "base64url")]]));
    const length = Buffer.alloc(2);
    length.writeUInt16BE(id.length);
    const authData = Buffer.concat([sha256(rpId), Buffer.from([FLAG.present | (verified ? FLAG.verified : 0) | FLAG.attested]), Buffer.alloc(4),
      Buffer.alloc(16), length, id, cose]);
    const clientDataJSON = this.clientData("webauthn.create", options.challenge, origin);
    this.passkeys.push({ id, privateKey, userHandle: options.user.id, rpId: options.rp.id, counter: 0 });
    return { id: b64(id), rawId: b64(id), type: "public-key", clientExtensionResults: {}, authenticatorAttachment: "platform",
      response: { clientDataJSON: b64(clientDataJSON), transports: ["internal"],
        attestationObject: b64(cbor(new Map([["fmt", "none"], ["attStmt", new Map()], ["authData", authData]]))) } };
  }

  // navigator.credentials.get(): an answer signed with one of its passkeys (the last made, or `passkey`).
  get(options, { origin = this.origin, verified = true, passkey = this.passkeys.at(-1), counter = null, signWith = null, rpId = options.rpId } = {}) {
    passkey.counter = counter ?? passkey.counter + 1;
    const count = Buffer.alloc(4);
    count.writeUInt32BE(passkey.counter);
    const authenticatorData = Buffer.concat([sha256(rpId), Buffer.from([FLAG.present | (verified ? FLAG.verified : 0)]), count]);
    const clientDataJSON = this.clientData("webauthn.get", options.challenge, origin);
    const signature = sign("sha256", Buffer.concat([authenticatorData, sha256(clientDataJSON)]), signWith ?? passkey.privateKey);
    return { id: b64(passkey.id), rawId: b64(passkey.id), type: "public-key", clientExtensionResults: {}, authenticatorAttachment: "platform",
      response: { clientDataJSON: b64(clientDataJSON), authenticatorData: b64(authenticatorData), signature: b64(signature), userHandle: passkey.userHandle } };
  }
}
