import test from "node:test";
import assert from "node:assert/strict";
import { deriveKey, encrypt, decrypt, randomToken, safeEqual, sha256Hex } from "../src/crypto.mjs";

test("deriveKey accepts hex, base64 and passphrases consistently", () => {
  const bytes = Buffer.alloc(32, 7);
  const hexKey = deriveKey(bytes.toString("hex"));
  const b64Key = deriveKey(bytes.toString("base64"));
  const passKey = deriveKey("some long passphrase");
  assert.equal(hexKey.length, 32);
  assert.deepEqual(hexKey, bytes);
  assert.deepEqual(b64Key, bytes);
  assert.equal(passKey.length, 32);
  assert.deepEqual(deriveKey("some long passphrase"), passKey);
  assert.throws(() => deriveKey(""), /required/);
});

test("encrypt/decrypt round trip and tamper/wrong-key rejection", () => {
  const key = deriveKey("key-one");
  const other = deriveKey("key-two");
  const payload = encrypt("waka_tok_secret_value", key);
  assert.match(payload, /^v1\./);
  assert.ok(!payload.includes("waka_tok_secret_value"));
  assert.equal(decrypt(payload, key), "waka_tok_secret_value");
  // Random IV -> different ciphertext each time.
  const payload2 = encrypt("waka_tok_secret_value", key);
  assert.notEqual(payload, payload2);
  assert.equal(decrypt(payload2, key), "waka_tok_secret_value");
  assert.throws(() => decrypt(payload, other));
  const parts = payload.split(".");
  parts[3] = parts[3].slice(0, -2) + (parts[3].endsWith("AA") ? "BB" : "AA");
  assert.throws(() => decrypt(parts.join("."), key));
  assert.equal(encrypt(null, key), null);
  assert.equal(decrypt(null, key), null);
});

test("randomToken, sha256Hex and safeEqual", () => {
  const a = randomToken(16);
  const b = randomToken(16);
  assert.notEqual(a, b);
  assert.equal(Buffer.from(a, "base64url").length, 16);
  assert.equal(sha256Hex("x").length, 64);
  assert.equal(safeEqual("abc", "abc"), true);
  assert.equal(safeEqual("abc", "abd"), false);
  assert.equal(safeEqual("abc", "abcd"), false);
  assert.equal(safeEqual(null, "abc"), false);
});
