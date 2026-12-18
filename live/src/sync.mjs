/**
 * Background WakaTime sync worker.
 *
 * - Durations are fetched per event-window local date with slice_by=editor,
 *   then clipped to the event window.
 * - Heartbeats provide live status: latest coding heartbeat, project, language.
 * - Cadence: active users ~45s, recent ~2min, idle ~5min (configurable).
 * - On errors the last good totals stay and the account is marked stale.
 * - On 401/expired tokens the refresh token is used once; permanent auth
 *   failure sets needs_reconnect and stops hammering WakaTime.
 */
import { all, get, run, nowIso } from "./db.mjs";
import { dateInTimeZone, localDatesForRange } from "./config.mjs";
import { aggregateDurations, summarizeHeartbeats } from "./scoring.mjs";
import { UnauthorizedError, TokenError } from "./wakatime.mjs";
import { deriveKey, encrypt, decrypt } from "./crypto.mjs";

export class NeedsReconnectError extends Error {
  constructor(message) {
    super(message);
    this.name = "NeedsReconnectError";
  }
}

function sanitizeError(err) {
  return String((err && err.message) || err || "unknown error")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
    .slice(0, 300);
}

function isPermanentAuthError(err) {
  if (err instanceof NeedsReconnectError) return true;
  if (err instanceof UnauthorizedError) return true;
  if (err instanceof TokenError) {
    if ([400, 401, 403].includes(err.status)) return true;
    return ["invalid_grant", "invalid_token", "unauthorized_client"].includes(err.oauthError);
  }
  return false;
}

export class SyncService {
  constructor({ db, cfg, wakatime, clock = () => Date.now(), logger = console, onChange = () => {} }) {
    this.db = db;
    this.cfg = cfg;
    this.wakatime = wakatime;
    this.clock = clock;
    this.logger = logger;
    this.onChange = onChange;
    this.inFlight = new Set();
    this.immediate = new Set();
    this.timer = null;
    this.stopped = true;
  }

  start() {
    if (!this.cfg.runSync || this.timer) return;
    this.stopped = false;
    this.timer = setInterval(() => {
      this.tick().catch((err) => this.logger.warn?.("sync tick failed:", sanitizeError(err)));
    }, this.cfg.sync.tickMs);
    if (this.timer.unref) this.timer.unref();
    this.tick().catch((err) => this.logger.warn?.("sync tick failed:", sanitizeError(err)));
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  queueImmediate(userId) {
    this.immediate.add(userId);
    setImmediate(() => {
      this.tick().catch((err) => this.logger.warn?.("sync tick failed:", sanitizeError(err)));
    });
  }

  cadenceFor(account, nowMs) {
    const hb = Number(account.heartbeat_time);
    if (Number.isFinite(hb) && hb > 0) {
      const ageMs = nowMs - hb * 1000;
      if (ageMs <= this.cfg.sync.activeWindowMs) return this.cfg.sync.activeRefreshMs;
      if (ageMs <= this.cfg.sync.recentWindowMs) return this.cfg.sync.recentRefreshMs;
    }
    return this.cfg.sync.idleRefreshMs;
  }

  async tick() {
    if (this.stopped) return;
    const nowMs = this.clock();
    const accounts = all(
      this.db,
      `SELECT a.user_id, a.last_sync_at, a.next_attempt_at, a.needs_reconnect,
              s.heartbeat_time
         FROM wakatime_accounts a
         LEFT JOIN user_stats s ON s.user_id = a.user_id`,
    );
    const due = [];
    for (const acc of accounts) {
      if (this.inFlight.has(acc.user_id)) continue;
      const forced = this.immediate.has(acc.user_id);
      if (acc.needs_reconnect && !forced) continue;
      if (acc.next_attempt_at && nowMs < acc.next_attempt_at && !forced) continue;
      if (!forced) {
        if (acc.last_sync_at && nowMs - acc.last_sync_at < this.cadenceFor(acc, nowMs)) continue;
      }
      due.push(acc.user_id);
    }
    due.forEach((id) => this.immediate.delete(id));
    if (!due.length) return;

    const workers = [];
    const queue = due.slice();
    const concurrency = Math.max(1, Math.min(this.cfg.sync.concurrency, queue.length));
    for (let i = 0; i < concurrency; i += 1) {
      workers.push(
        (async () => {
          while (queue.length && !this.stopped) {
            const userId = queue.shift();
            if (this.inFlight.has(userId)) continue;
            try {
              await this.syncAccount(userId);
            } catch (err) {
              this.logger.warn?.(`sync worker error for user ${userId}:`, sanitizeError(err));
            }
          }
        })(),
      );
    }
    await Promise.all(workers);
  }

  /** For tests and admin "sync now": one pass over every connected account. */
  async syncAllOnce() {
    const accounts = all(this.db, "SELECT user_id FROM wakatime_accounts ORDER BY user_id");
    for (const acc of accounts) {
      await this.syncAccount(acc.user_id, { force: true });
    }
  }

  async syncAccount(userId, { force = false } = {}) {
    if (this.inFlight.has(userId)) return { ok: false, skipped: true };
    this.inFlight.add(userId);
    try {
      return await this.#doSync(userId, { force });
    } finally {
      this.inFlight.delete(userId);
    }
  }

  async #doSync(userId, { force }) {
    const account = get(this.db, "SELECT * FROM wakatime_accounts WHERE user_id = ?", userId);
    if (!account) return { ok: false, error: "no_account" };
    if (account.needs_reconnect && !force) return { ok: false, needsReconnect: true };
    const nowMs = this.clock();

    let tokens;
    try {
      tokens = this.#decryptAccount(account);
    } catch (err) {
      return this.#recordAuthFailure(userId, "Stored token could not be decrypted (encryption key changed?)");
    }

    const dates = localDatesForRange(
      this.cfg.event.windowStartMs,
      this.cfg.event.windowEndMs,
      this.cfg.event.timezone,
    );
    const today = dateInTimeZone(nowMs, this.cfg.event.timezone);
    const previousStats = get(this.db, "SELECT * FROM user_stats WHERE user_id = ?", userId);

    let accessToken = tokens.accessToken;
    let refreshed = false;
    const refreshIfNeeded = async () => {
      if (refreshed) throw new NeedsReconnectError("WakaTime rejected the refreshed token");
      refreshed = true;
      accessToken = await this.#refreshAccount(userId, account);
      return accessToken;
    };

    try {
      // Proactive refresh shortly before expiry.
      if (account.expires_at && nowMs >= account.expires_at - 60_000 && tokens.refreshToken) {
        await refreshIfNeeded();
      }

      const allDurations = [];
      for (const date of dates) {
        let page;
        try {
          page = await this.wakatime.getDurations({
            accessToken,
            date,
            timezone: this.cfg.event.timezone,
            sliceBy: "editor",
          });
        } catch (err) {
          if (err instanceof UnauthorizedError) {
            await refreshIfNeeded();
            page = await this.wakatime.getDurations({
              accessToken,
              date,
              timezone: this.cfg.event.timezone,
              sliceBy: "editor",
            });
          } else {
            throw err;
          }
        }
        allDurations.push(...page);
      }

      let heartbeats = [];
      let heartbeatError = null;
      try {
        heartbeats = await this.wakatime.getHeartbeats({ accessToken, date: today });
      } catch (err) {
        if (err instanceof UnauthorizedError) {
          try {
            await refreshIfNeeded();
            heartbeats = await this.wakatime.getHeartbeats({ accessToken, date: today });
          } catch (err2) {
            if (isPermanentAuthError(err2)) throw err2;
            heartbeatError = err2;
          }
        } else {
          heartbeatError = err;
        }
      }

      const agg = aggregateDurations(allDurations, {
        windowStartMs: this.cfg.event.windowStartMs,
        windowEndMs: this.cfg.event.windowEndMs,
      });
      const hb = summarizeHeartbeats(heartbeats);
      const hbTime = hb ? hb.time : null;
      const hbProject = hb ? hb.project : null;
      const hbLanguage = hb ? hb.language : null;
      const hbCategory = hb ? hb.category : null;

      const stale = heartbeatError ? 1 : 0;
      const lastError = heartbeatError
        ? `heartbeats: ${sanitizeError(heartbeatError)}`
        : null;

      run(
        this.db,
        `INSERT INTO user_stats
           (user_id, total_seconds, editors_json, latest_editor, latest_editor_end,
            heartbeat_time, heartbeat_project, heartbeat_language, heartbeat_category,
            last_good_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET
           total_seconds = excluded.total_seconds,
           editors_json = excluded.editors_json,
           latest_editor = excluded.latest_editor,
           latest_editor_end = excluded.latest_editor_end,
           heartbeat_time = excluded.heartbeat_time,
           heartbeat_project = excluded.heartbeat_project,
           heartbeat_language = excluded.heartbeat_language,
           heartbeat_category = excluded.heartbeat_category,
           last_good_at = excluded.last_good_at,
           updated_at = excluded.updated_at`,
        userId,
        agg.totalSeconds,
        JSON.stringify(agg.editors),
        agg.latestEditor,
        agg.latestEditorEnd,
        hbTime,
        hbProject,
        hbLanguage,
        hbCategory,
        nowMs,
        nowIso(nowMs),
      );

      run(
        this.db,
        `UPDATE wakatime_accounts
            SET last_sync_at = ?, last_sync_ok_at = ?, last_error = ?, stale = ?,
                needs_reconnect = 0, refresh_failures = 0, next_attempt_at = NULL,
                updated_at = ?
          WHERE user_id = ?`,
        nowMs,
        stale ? account.last_sync_ok_at : nowMs,
        lastError,
        stale,
        nowIso(nowMs),
        userId,
      );

      const changed = this.#statsChanged(previousStats, {
        totalSeconds: agg.totalSeconds,
        editors: agg.editors,
        hbTime,
        hbProject,
        hbLanguage,
      });
      if (changed) this.onChange();
      return { ok: true, stale: Boolean(stale), totalSeconds: agg.totalSeconds, changed };
    } catch (err) {
      if (isPermanentAuthError(err)) {
        return this.#recordAuthFailure(userId, sanitizeError(err));
      }
      const message = sanitizeError(err);
      const failures = (Number(account.refresh_failures) || 0) + 1;
      const backoff = Math.min(
        this.cfg.sync.failureBaseMs * 2 ** (failures - 1),
        this.cfg.sync.failureMaxMs,
      );
      run(
        this.db,
        `UPDATE wakatime_accounts
            SET last_sync_at = ?, last_error = ?, stale = 1, refresh_failures = ?,
                next_attempt_at = ?, updated_at = ?
          WHERE user_id = ?`,
        nowMs,
        message,
        failures,
        nowMs + backoff,
        nowIso(nowMs),
        userId,
      );
      this.logger.warn?.(`WakaTime sync failed for user ${userId}:`, message);
      return { ok: false, error: message, backoffMs: backoff };
    }
  }

  #statsChanged(prev, next) {
    if (!prev) return true;
    if (Math.abs(Number(prev.total_seconds || 0) - next.totalSeconds) > 0.001) return true;
    let prevEditors = [];
    try {
      prevEditors = JSON.parse(prev.editors_json || "[]");
    } catch {
      prevEditors = [];
    }
    if (JSON.stringify(prevEditors) !== JSON.stringify(next.editors)) return true;
    if ((prev.heartbeat_time ?? null) !== (next.hbTime ?? null)) return true;
    if ((prev.heartbeat_project ?? null) !== (next.hbProject ?? null)) return true;
    if ((prev.heartbeat_language ?? null) !== (next.hbLanguage ?? null)) return true;
    return false;
  }

  #decryptAccount(account) {
    const key = deriveKey(this.cfg.tokenEncryptionKey);
    return {
      accessToken: decrypt(account.access_token_enc, key),
      refreshToken: decrypt(account.refresh_token_enc, key),
    };
  }

  #recordAuthFailure(userId, message) {
    const nowMs = this.clock();
    run(
      this.db,
      `UPDATE wakatime_accounts
          SET needs_reconnect = 1, stale = 1, last_error = ?, last_sync_at = ?,
              updated_at = ?
        WHERE user_id = ?`,
      message,
      nowMs,
      nowIso(nowMs),
      userId,
    );
    this.logger.warn?.(`WakaTime account for user ${userId} needs reconnect:`, message);
    return { ok: false, needsReconnect: true, error: message };
  }

  async #refreshAccount(userId, account) {
    const tokens = this.#decryptAccount(account);
    if (!tokens.refreshToken) {
      throw new NeedsReconnectError("No refresh token stored; reconnect WakaTime");
    }
    const fresh = await this.wakatime.refresh({
      refreshToken: tokens.refreshToken,
      redirectUri: this.cfg.redirectUri,
    });
    const nowMs = this.clock();
    const key = deriveKey(this.cfg.tokenEncryptionKey);
    const expiresAt = fresh.expiresIn ? nowMs + fresh.expiresIn * 1000 : null;
    run(
      this.db,
      `UPDATE wakatime_accounts
          SET access_token_enc = ?, refresh_token_enc = COALESCE(?, refresh_token_enc),
              scopes = CASE WHEN ? != '' THEN ? ELSE scopes END,
              token_type = ?, expires_at = ?, updated_at = ?
        WHERE user_id = ?`,
      encrypt(fresh.accessToken, key),
      fresh.refreshToken ? encrypt(fresh.refreshToken, key) : null,
      fresh.scopes || "",
      fresh.scopes || "",
      fresh.tokenType || "Bearer",
      expiresAt,
      nowIso(nowMs),
      userId,
    );
    return fresh.accessToken;
  }
}
