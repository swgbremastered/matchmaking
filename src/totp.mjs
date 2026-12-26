// Authenticator-app codes (TOTP, RFC 6238 over RFC 4226's HOTP): HMAC-SHA-1, 30-second steps, six digits, which is
// what every authenticator app reads from a setup key. And the sealing of the setup key at rest: the server has to
// read it to check a code, so it is kept encrypted (AES-256-GCM) with a key that lives in a file outside the
// database and its backups.
import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const STEP_SECONDS = 30;
export const DIGITS = 6;
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(bytes) {
  let bits = 0, value = 0, out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    value &= (1 << bits) - 1;
  }
  if (bits) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(text) {
  let bits = 0, value = 0;
  const out = [];
  for (const ch of String(text).toUpperCase().replace(/[\s=-]/g, "")) {
    const i = B32.indexOf(ch);
    if (i < 0) throw new Error("not base32");
    value = ((value << 5) | i) & 0xfff;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

// The code of one time step (RFC 4226 section 5.3: dynamic truncation).
export function codeAt(secret, step, { digits = DIGITS, algorithm = "sha1" } = {}) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac(algorithm, secret).update(counter).digest();
  const at = mac[mac.length - 1] & 15;
  const number = (((mac[at] & 0x7f) << 24) | (mac[at + 1] << 16) | (mac[at + 2] << 8) | mac[at + 3]) >>> 0;
  return String(number % 10 ** digits).padStart(digits, "0");
}

export const stepOf = (ms) => Math.floor(ms / 1000 / STEP_SECONDS);

// The time step this code belongs to: the current one, the one before or the one after (a phone's clock may be
// half a minute off), and only a step later than `after` (the last one a code was accepted for: each code works
// once). null when it is none of them. Every candidate is compared, whatever the outcome.
export function matchStep(secret, code, nowMs, after = -1) {
  const given = Buffer.from(String(code ?? "").padEnd(DIGITS, " ").slice(0, DIGITS));
  const well = /^\d{6}$/.test(String(code ?? ""));
  let found = null;
  for (const step of [stepOf(nowMs) - 1, stepOf(nowMs), stepOf(nowMs) + 1]) {
    const ok = timingSafeEqual(Buffer.from(codeAt(secret, step)), given);
    if (ok && well && step > after && found === null) found = step;
  }
  return found;
}

export const newSecret = () => randomBytes(20);

// What an authenticator app takes as a link or a QR code.
export function otpauthUri({ issuer, account, secret }) {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
  return `otpauth://totp/${label}?secret=${base32Encode(secret)}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=${DIGITS}&period=${STEP_SECONDS}`;
}

// ---- the setup key at rest ---------------------------------------------------------------------------------------
// The file's content: 32 random bytes as base64 (openssl rand -base64 32) or as 64 hex digits.
export function readKey(text) {
  const t = String(text).trim();
  const key = /^[0-9a-fA-F]{64}$/.test(t) ? Buffer.from(t, "hex") : Buffer.from(t, "base64");
  if (key.length !== 32) throw new Error("the account key file must hold 32 random bytes as base64 or hex (openssl rand -base64 32)");
  return key;
}

// iv (12) | tag (16) | ciphertext. `bound` ties the sealed value to its owner: a row copied to another account does
// not open.
export function seal(key, plain, bound) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(bound));
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
}

export function unseal(key, sealed, bound) {
  const data = Buffer.from(sealed);
  const decipher = createDecipheriv("aes-256-gcm", key, data.subarray(0, 12));
  decipher.setAAD(Buffer.from(bound));
  decipher.setAuthTag(data.subarray(12, 28));
  return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]);
}
