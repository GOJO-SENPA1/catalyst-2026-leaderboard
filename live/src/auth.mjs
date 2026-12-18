/**
 * Sessions, CSRF/origin checks, OAuth state, token persistence and admin gate.
 */
import {
  deriveKey,
  encrypt,
  decrypt,
  randomToken,
  sha256Hex,
  safeEqual,
  publicId,
} from "./crypto.mjs";
import { originAllowed, parseCookies, serializeCookie } from "./http.mjs";
import { get, run, userBySession, nowIso } from "./db.mjs";

export function createSession(db, cfg, userId, nowMs = Date.now()) {
  const token = randomToken(32);
  const csrf = randomToken(24);
  const expiresAt = nowMs + cfg.sessionTtlMs;
  run(
    db,
    "INSERT INTO sessions (id, user_id, csrf_token, created_at, expires_at) VALUES (?, ?, ?, ?, ?)",
    sha256Hex(token),
    userId,
    csrf,
    nowMs,
    expiresAt,
  );
  return { token, csrf, maxAgeSeconds: Math.floor(cfg.sessionTtlMs / 1000) };
}

export function sessionCookie(cfg, token, maxAgeSeconds) {
  return serializeCookie(cfg.sessionCookie, token, {
    maxAgeSeconds,
    secure: cfg.cookieSecure,
    sameSite: "Lax",
    httpOnly: true,
  });
}

export function clearSessionCookie(cfg) {
  return serializeCookie(cfg.sessionCookie, "", {
    maxAgeSeconds: 0,
    secure: cfg.cookieSecure,
    sameSite: "Lax",
    httpOnly: true,
  });
}

export function getSession(db, cfg, req, nowMs = Date.now()) {
  const cookies = parseCookies(req.headers.cookie);
  const token = cookies[cfg.sessionCookie];
  if (!token) return null;
  const row = userBySession(db, sha256Hex(token), nowMs);
  if (!row) return null;
  return { ...row, session_token: token };
}

export function destroySession(db, cfg, req) {
  const cookies = parseCookies(req.headers.cookie);
  const token = cookies[cfg.sessionCookie];
  if (token) run(db, "DELETE FROM sessions WHERE id = ?", sha256Hex(token));
}

export function verifyCsrf(req, form, session, cfg) {
  if (!session) return false;
  if (!originAllowed(req, cfg)) return false;
  const submitted = form.get("_csrf") || "";
  return safeEqual(submitted, session.csrf_token);
}

export function createOAuthState(db, cfg, redirectUri, nowMs = Date.now()) {
  const state = randomToken(32);
  run(
    db,
    "INSERT INTO oauth_states (state, redirect_uri, created_at, expires_at) VALUES (?, ?, ?, ?)",
    state,
    redirectUri,
    nowMs,
    nowMs + cfg.oauthStateTtlMs,
  );
  return state;
}

/** Single-use state check: always deletes the row, valid or not. */
export function consumeOAuthState(db, state, nowMs = Date.now()) {
  if (!state) return null;
  const row = get(db, "SELECT * FROM oauth_states WHERE state = ?", state);
  if (!row) return null;
  run(db, "DELETE FROM oauth_states WHERE state = ?", state);
  if (row.expires_at <= nowMs) return null;
  return row;
}

export function pruneExpired(db, nowMs = Date.now()) {
  run(db, "DELETE FROM oauth_states WHERE expires_at <= ?", nowMs);
  run(db, "DELETE FROM sessions WHERE expires_at <= ?", nowMs);
}

export function isAdmin(cfg, user) {
  if (!user) return false;
  const username = String(user.wakatime_username || "").trim().toLowerCase();
  return Boolean(username && cfg.adminUsernames.includes(username));
}

function accountFields(tokens, cfg, nowMs) {
  const key = deriveKey(cfg.tokenEncryptionKey);
  return {
    accessEnc: encrypt(tokens.accessToken, key),
    refreshEnc: tokens.refreshToken ? encrypt(tokens.refreshToken, key) : null,
    scopes: tokens.scopes || "",
    tokenType: tokens.tokenType || "Bearer",
    expiresAt: tokens.expiresIn ? nowMs + tokens.expiresIn * 1000 : null,
  };
}

export function saveAccountTokens(db, cfg, userId, tokens, nowMs = Date.now()) {
  const enc = accountFields(tokens, cfg, nowMs);
  run(
    db,
    `INSERT INTO wakatime_accounts
       (user_id, access_token_enc, refresh_token_enc, scopes, token_type, expires_at,
        needs_reconnect, stale, last_error, refresh_failures, next_attempt_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 0, 0, NULL, 0, NULL, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       access_token_enc = excluded.access_token_enc,
       refresh_token_enc = COALESCE(excluded.refresh_token_enc, wakatime_accounts.refresh_token_enc),
       scopes = excluded.scopes,
       token_type = excluded.token_type,
       expires_at = excluded.expires_at,
       needs_reconnect = 0,
       stale = 0,
       last_error = NULL,
       refresh_failures = 0,
       next_attempt_at = NULL,
       updated_at = excluded.updated_at`,
    userId,
    enc.accessEnc,
    enc.refreshEnc,
    enc.scopes,
    enc.tokenType,
    enc.expiresAt,
    nowIso(nowMs),
  );
}

export function readAccountTokens(db, cfg, account) {
  const key = deriveKey(cfg.tokenEncryptionKey);
  return {
    accessToken: decrypt(account.access_token_enc, key),
    refreshToken: decrypt(account.refresh_token_enc, key),
  };
}

/**
 * Find or create the app user for an OAuth callback.
 * WakaTime's /users/current needs the `email` scope, which we intentionally do
 * not request, so `profile` may be null; identity is then completed on /welcome.
 */
export function resolveOAuthUser(db, cfg, { profile, sessionUser }, nowMs = Date.now()) {
  const now = nowIso(nowMs);
  const wtId = profile && profile.id !== undefined && profile.id !== null ? String(profile.id) : null;
  const wtUsername =
    profile && profile.username ? String(profile.username).trim().toLowerCase() : null;
  const verified = wtUsername ? 1 : 0;

  let userId = null;
  if (sessionUser) {
    userId = sessionUser.id;
    if (wtId || wtUsername) {
      const other = get(
        db,
        `SELECT id, username_verified, wakatime_user_id FROM users
          WHERE id != ? AND (
            (? IS NOT NULL AND wakatime_user_id = ?) OR
            (? IS NOT NULL AND wakatime_username = ?)
          ) LIMIT 1`,
        userId,
        wtId,
        wtId,
        wtUsername,
        wtUsername,
      );
      if (other) {
        // Same WakaTime account or an already-verified name: sign in as that user.
        if ((wtId && other.wakatime_user_id === wtId) || other.username_verified) return other.id;
        // Someone squatted the username while unverified: release it for the real owner.
        run(db, "UPDATE users SET wakatime_username = NULL, updated_at = ? WHERE id = ? AND username_verified = 0", now, other.id);
      }
      run(
        db,
        `UPDATE users SET wakatime_user_id = COALESCE(?, wakatime_user_id),
                          wakatime_username = COALESCE(?, wakatime_username),
                          username_verified = MAX(username_verified, ?),
                          display_name = CASE WHEN COALESCE(display_name, '') = ''
                                              THEN COALESCE(?, display_name) ELSE display_name END,
                          updated_at = ?
          WHERE id = ?`,
        wtId,
        wtUsername,
        verified,
        prefillName(profile),
        now,
        userId,
      );
    }
    return userId;
  }

  if (wtId) {
    const row = get(db, "SELECT id FROM users WHERE wakatime_user_id = ?", wtId);
    if (row) userId = row.id;
  }
  if (!userId && wtUsername) {
    const row = get(
      db,
      "SELECT id, username_verified, wakatime_user_id FROM users WHERE wakatime_username = ?",
      wtUsername,
    );
    if (row) {
      if (row.username_verified || !wtId || row.wakatime_user_id === wtId) {
        userId = row.id;
      } else {
        // Unverified username squatted by a different WakaTime account: free it, create fresh.
        run(db, "UPDATE users SET wakatime_username = NULL, updated_at = ? WHERE id = ? AND username_verified = 0", now, row.id);
      }
    }
  }
  if (userId) {
    run(
      db,
      `UPDATE users SET wakatime_user_id = COALESCE(?, wakatime_user_id),
                        wakatime_username = COALESCE(?, wakatime_username),
                        username_verified = MAX(username_verified, ?),
                        display_name = CASE WHEN COALESCE(display_name, '') = ''
                                            THEN COALESCE(?, display_name) ELSE display_name END,
                        updated_at = ?
        WHERE id = ?`,
      wtId,
      wtUsername,
      verified,
      prefillName(profile),
      now,
      userId,
    );
    return userId;
  }

  let pid = publicId();
  for (let i = 0; i < 5; i += 1) {
    if (!get(db, "SELECT 1 FROM users WHERE public_id = ?", pid)) break;
    pid = publicId();
  }
  const result = run(
    db,
    `INSERT INTO users (public_id, wakatime_user_id, wakatime_username, username_verified,
                        display_name, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    pid,
    wtId,
    wtUsername,
    verified,
    prefillName(profile),
    now,
    now,
  );
  return result.lastInsertRowid;
}

function prefillName(profile) {
  if (!profile) return null;
  for (const candidate of [profile.display_name, profile.full_name, profile.username]) {
    const name = String(candidate || "").trim();
    if (name) return name.slice(0, 40);
  }
  return null;
}
