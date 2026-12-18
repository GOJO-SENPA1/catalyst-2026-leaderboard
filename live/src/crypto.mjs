/**
 * Token encryption at rest (AES-256-GCM) and small random/compare helpers.
 * Plaintext OAuth tokens never leave this module except to the API client.
 */
import crypto from "node:crypto";

const VERSION = "v1";

/**
 * Accept a 32-byte key as 64 hex chars or base64/base64url, or derive a
 * 32-byte key from a passphrase with SHA-256. Returns a 32-byte Buffer.
 */
export function deriveKey(secret) {
  if (!secret || typeof secret !== "string") {
    throw new Error("TOKEN_ENCRYPTION_KEY is required");
  }
  const trimmed = secret.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, "hex");
  }
  for (const candidate of [trimmed, trimmed.replace(/-/g, "+").replace(/_/g, "/")]) {
    try {
      const buf = Buffer.from(candidate, "base64");
      if (buf.length === 32) return buf;
    } catch {
      /* try next */
    }
  }
  return crypto.createHash("sha256").update(trimmed, "utf8").digest();
}

export function encrypt(plaintext, key) {
  if (plaintext === undefined || plaintext === null) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(String(plaintext), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv.toString("base64url"), tag.toString("base64url"), ciphertext.toString("base64url")].join(".");
}

export function decrypt(payload, key) {
  if (!payload) return null;
  const parts = String(payload).split(".");
  if (parts.length !== 4 || parts[0] !== VERSION) {
    throw new Error("unsupported encrypted payload");
  }
  const iv = Buffer.from(parts[1], "base64url");
  const tag = Buffer.from(parts[2], "base64url");
  const ciphertext = Buffer.from(parts[3], "base64url");
  if (iv.length !== 12 || tag.length !== 16) throw new Error("corrupt encrypted payload");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

export function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString("base64url");
}

export function sha256Hex(value) {
  return crypto.createHash("sha256").update(String(value), "utf8").digest("hex");
}

export function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

/** Stable anonymous public id for a participant (not the DB row id). */
export function publicId() {
  return "u_" + crypto.randomBytes(9).toString("base64url");
}
