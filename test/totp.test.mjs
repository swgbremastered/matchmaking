// Authenticator codes: the standards' own examples, the time window, one use per code, the sealed setup key.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { base32Decode, base32Encode, codeAt, matchStep, otpauthUri, readKey, seal, stepOf, unseal } from "../src/totp.mjs";

test("authenticator codes match RFC 4226 and RFC 6238's examples", () => {
  const secret = Buffer.from("12345678901234567890");
  // RFC 4226 appendix D: HOTP values for counters 0 to 9
  assert.deepEqual(Array.from({ length: 10 }, (_, i) => codeAt(secret, i)),
    ["755224", "287082", "359152", "969429", "338314", "254676", "287922", "162583", "399871", "520489"]);
  // RFC 6238 appendix B: SHA-1, eight digits, at these seconds
  for (const [seconds, code] of [[59, "94287082"], [1111111109, "07081804"], [1111111111, "14050471"], [1234567890, "89005924"], [2000000000, "69279037"], [20000000000, "65353130"]])
    assert.equal(codeAt(secret, stepOf(seconds * 1000), { digits: 8 }), code);
  // and its SHA-256 and SHA-512 rows, with their longer keys
  assert.equal(codeAt(Buffer.from("12345678901234567890123456789012"), stepOf(59_000), { digits: 8, algorithm: "sha256" }), "46119246");
  assert.equal(codeAt(Buffer.from("1234567890123456789012345678901234567890123456789012345678901234"), stepOf(59_000), { digits: 8, algorithm: "sha512" }), "90693936");
});

test("base32 (RFC 4648's examples) and the link an authenticator app reads", () => {
  for (const [plain, coded] of [["f", "MY"], ["fo", "MZXQ"], ["foo", "MZXW6"], ["foob", "MZXW6YQ"], ["fooba", "MZXW6YTB"], ["foobar", "MZXW6YTBOI"]]) {
    assert.equal(base32Encode(Buffer.from(plain)), coded);
    assert.equal(base32Decode(coded).toString(), plain);
  }
  const bytes = randomBytes(20);
  assert.deepEqual(base32Decode(base32Encode(bytes).toLowerCase().match(/.{4}/g).join(" ")), bytes);  // as typed by hand
  assert.throws(() => base32Decode("not base32!"), /not base32/);
  assert.equal(otpauthUri({ issuer: "SWGB Remastered", account: "mmtest_a", secret: Buffer.from("12345678901234567890") }),
    "otpauth://totp/SWGB%20Remastered:mmtest_a?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&issuer=SWGB%20Remastered&algorithm=SHA1&digits=6&period=30");
});

test("a code is taken for the half minute before, now and after, never an older one, and only once", () => {
  const secret = randomBytes(20);
  const now = 1_800_000_000_000;
  const step = stepOf(now);
  assert.equal(matchStep(secret, codeAt(secret, step), now), step);
  assert.equal(matchStep(secret, codeAt(secret, step - 1), now), step - 1);
  assert.equal(matchStep(secret, codeAt(secret, step + 1), now), step + 1);
  assert.equal(matchStep(secret, codeAt(secret, step - 2), now), null);
  assert.equal(matchStep(secret, codeAt(secret, step + 2), now), null);
  // after a code was taken, neither it nor an earlier one works
  assert.equal(matchStep(secret, codeAt(secret, step), now, step), null);
  assert.equal(matchStep(secret, codeAt(secret, step - 1), now, step), null);
  assert.equal(matchStep(secret, codeAt(secret, step + 1), now, step), step + 1);
  for (const junk of ["", "12345", "1234567", "abcdef", null, undefined, "12 456"]) assert.equal(matchStep(secret, junk, now), null);
});

test("the setup key is sealed with the server's key and tied to its account", () => {
  const key = randomBytes(32);
  const secret = randomBytes(20);
  const sealed = seal(key, secret, "totp:7");
  assert.ok(!sealed.includes(secret));
  assert.deepEqual(unseal(key, sealed, "totp:7"), secret);
  assert.notDeepEqual(seal(key, secret, "totp:7"), sealed);  // a fresh nonce each time
  assert.throws(() => unseal(key, sealed, "totp:8"));        // copied to another account
  assert.throws(() => unseal(randomBytes(32), sealed, "totp:7"));
  sealed[sealed.length - 1] ^= 1;
  assert.throws(() => unseal(key, sealed, "totp:7"));        // changed
  assert.deepEqual(readKey(`${key.toString("base64")}\n`), key);
  assert.deepEqual(readKey(key.toString("hex")), key);
  assert.throws(() => readKey("too short"), /32 random bytes/);
});
