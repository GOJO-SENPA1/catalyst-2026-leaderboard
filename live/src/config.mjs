/**
 * Configuration loading for the Catalyst 2026 live coding-time leaderboard.
 *
 * Reads event settings from the Catalyst repo's root config.json (or
 * CATALYST_CONFIG), with env overrides. Secrets only come from env; nothing
 * here is ever written to disk or logged.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const LIVE_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const DEFAULT_EVENT = {
  name: "Catalyst 2026",
  timezone: "Asia/Kathmandu",
  window_start: "2026-12-19T09:00:00+05:45",
  window_end: "2026-12-20T09:00:00+05:45",
};

function loadEnvFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return;
  }
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    // Existing process env always wins over .env files.
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

export function loadEnvFiles() {
  loadEnvFile(path.join(LIVE_DIR, ".env"));
  loadEnvFile(path.join(LIVE_DIR, "..", ".env"));
}

function parseBool(value, fallback = false) {
  if (value === undefined || value === null || value === "") return fallback;
  return !["0", "false", "no", "off"].includes(String(value).trim().toLowerCase());
}

function parsePositiveInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function findRootConfig(env) {
  const candidates = [];
  if (env.CATALYST_CONFIG) candidates.push(path.resolve(env.CATALYST_CONFIG));
  candidates.push(path.join(LIVE_DIR, "..", "config.json"));
  candidates.push(path.join(LIVE_DIR, "config.json"));
  candidates.push(path.resolve(process.cwd(), "config.json"));
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      /* keep looking */
    }
  }
  return null;
}

function readRootEvent(env) {
  const file = findRootConfig(env);
  if (!file) return { ...DEFAULT_EVENT };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    const event = parsed && typeof parsed === "object" ? parsed.event || {} : {};
    return {
      ...DEFAULT_EVENT,
      ...Object.fromEntries(
        Object.entries(event).filter(([k]) => ["name", "timezone", "window_start", "window_end"].includes(k)),
      ),
    };
  } catch (err) {
    throw new Error(`Could not read event config from ${file}: ${err.message}`);
  }
}

/**
 * Build the runtime config. `env` is process.env by default; callers/tests can
 * pass a custom object and set `loadFiles: false`.
 */
export function loadConfig({ env = process.env, loadFiles = true } = {}) {
  if (loadFiles) loadEnvFiles();

  const rootEvent = readRootEvent(env);
  const event = {
    name: env.LIVE_EVENT_NAME || env.EVENT_NAME || rootEvent.name || DEFAULT_EVENT.name,
    timezone: env.LIVE_EVENT_TIMEZONE || env.EVENT_TIMEZONE || rootEvent.timezone || DEFAULT_EVENT.timezone,
    windowStart: env.LIVE_EVENT_START || env.EVENT_START || rootEvent.window_start || DEFAULT_EVENT.window_start,
    windowEnd: env.LIVE_EVENT_END || env.EVENT_END || rootEvent.window_end || DEFAULT_EVENT.window_end,
  };
  const windowStartMs = Date.parse(event.windowStart);
  const windowEndMs = Date.parse(event.windowEnd);
  if (!Number.isFinite(windowStartMs) || !Number.isFinite(windowEndMs) || windowEndMs <= windowStartMs) {
    throw new Error(
      `Invalid event window: start=${JSON.stringify(event.windowStart)} end=${JSON.stringify(event.windowEnd)}`,
    );
  }
  // Validate timezone early so bad config fails at boot, not at the first API call.
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: event.timezone }).format(new Date(windowStartMs));
  } catch {
    throw new Error(`Invalid event timezone: ${JSON.stringify(event.timezone)}`);
  }

  const port = parsePositiveInt(env.PORT, 3000);
  const host = env.HOST || "0.0.0.0";
  let publicOrigin = String(env.PUBLIC_ORIGIN || `http://localhost:${port}`).trim().replace(/\/+$/, "");
  try {
    const u = new URL(publicOrigin);
    if (!["http:", "https:"].includes(u.protocol)) throw new Error("bad protocol");
    if (u.pathname && u.pathname !== "/") throw new Error("must not include a path");
    if (u.search || u.hash) throw new Error("must not include query or hash");
    publicOrigin = u.origin;
  } catch (err) {
    throw new Error(`Invalid PUBLIC_ORIGIN (${JSON.stringify(env.PUBLIC_ORIGIN)}): use scheme://host[:port] with no path`);
  }

  const mock = parseBool(env.MOCK_MODE, false);
  if (mock && String(env.NODE_ENV || "").toLowerCase() === "production") {
    throw new Error("MOCK_MODE is a development/demo feature and is disabled in production");
  }

  const dataDir = path.resolve(env.DATA_DIR || path.join(LIVE_DIR, "data"));
  const teamSeedFileRaw = (env.TEAM_SEED_FILE || "").trim();
  const teamSeedFile = teamSeedFileRaw
    ? (path.isAbsolute(teamSeedFileRaw) ? teamSeedFileRaw : path.resolve(LIVE_DIR, teamSeedFileRaw))
    : "";
  const teamSeedUrl = (env.TEAM_SEED_URL || "").trim();
  const teamSeedIntervalMs = parsePositiveInt(env.TEAM_SEED_INTERVAL_MS, 60 * 60 * 1000);
  const wakatimeClientId = (env.WAKATIME_CLIENT_ID || "").trim();
  const wakatimeClientSecret = (env.WAKATIME_CLIENT_SECRET || "").trim();
  const tokenEncryptionKey = (env.TOKEN_ENCRYPTION_KEY || "").trim();

  const adminUsernames = String(env.ADMIN_WAKATIME_USERNAMES || "")
    .split(/[,\s]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  const apiBase = String(env.WAKATIME_API_BASE || "https://api.wakatime.com/api/v1").replace(/\/+$/, "");

  return {
    env: String(env.NODE_ENV || "development"),
    host,
    port,
    publicOrigin,
    dataDir,
    dbPath: env.DB_PATH ? path.resolve(env.DB_PATH) : path.join(dataDir, "live.db"),
    teamSeedFile,
    teamSeedUrl,
    teamSeedIntervalMs,
    mock,
    runSync: parseBool(env.RUN_SYNC, true),
    event: {
      name: event.name,
      timezone: event.timezone,
      windowStart: event.windowStart,
      windowEnd: event.windowEnd,
      windowStartMs,
      windowEndMs,
    },
    wakatime: {
      clientId: wakatimeClientId,
      clientSecret: wakatimeClientSecret,
      apiBase,
      authorizeUrl: env.WAKATIME_AUTHORIZE_URL || "https://wakatime.com/oauth/authorize",
      tokenUrl: env.WAKATIME_TOKEN_URL || "https://wakatime.com/oauth/token",
      revokeUrl: env.WAKATIME_REVOKE_URL || "https://wakatime.com/oauth/revoke",
      scopes: (env.WAKATIME_SCOPES || "read_summaries read_heartbeats").trim(),
      timeoutMs: parsePositiveInt(env.WAKATIME_TIMEOUT_MS, 20000),
      ratePerSecond: Number(env.WAKATIME_RATE_PER_SEC) > 0 ? Number(env.WAKATIME_RATE_PER_SEC) : 6,
      maxConcurrency: parsePositiveInt(env.WAKATIME_CONCURRENCY, 2),
    },
    tokenEncryptionKey,
    redirectUri: `${publicOrigin}/auth/wakatime/callback`,
    adminUsernames,
    sessionCookie: "catalyst_live_session",
    sessionTtlMs: parsePositiveInt(env.SESSION_TTL_SECONDS, 7 * 24 * 3600) * 1000,
    oauthStateTtlMs: 10 * 60 * 1000,
    sync: {
      tickMs: parsePositiveInt(env.SYNC_TICK_MS, 1000),
      activeRefreshMs: parsePositiveInt(env.SYNC_ACTIVE_MS, 45_000),
      recentRefreshMs: parsePositiveInt(env.SYNC_RECENT_MS, 120_000),
      idleRefreshMs: parsePositiveInt(env.SYNC_IDLE_MS, 300_000),
      activeWindowMs: parsePositiveInt(env.SYNC_ACTIVE_WINDOW_MS, 15 * 60_000),
      recentWindowMs: parsePositiveInt(env.SYNC_RECENT_WINDOW_MS, 60 * 60_000),
      onlineWindowMs: 5 * 60_000,
      concurrency: parsePositiveInt(env.SYNC_CONCURRENCY, 4),
      failureBaseMs: parsePositiveInt(env.SYNC_FAILURE_BASE_MS, 30_000),
      failureMaxMs: parsePositiveInt(env.SYNC_FAILURE_MAX_MS, 30 * 60_000),
    },
    sseKeepaliveMs: parsePositiveInt(env.SSE_KEEPALIVE_MS, 15_000),
    sseDebounceMs: parsePositiveInt(env.SSE_DEBOUNCE_MS, 250),
    get oauthConfigured() {
      return Boolean(this.wakatime.clientId && this.wakatime.clientSecret && this.tokenEncryptionKey);
    },
    get cookieSecure() {
      return this.publicOrigin.startsWith("https://");
    },
  };
}

/** YYYY-MM-DD of an instant in a given IANA timezone. */
export function dateInTimeZone(ms, timeZone) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(ms));
  const get = (type) => parts.find((p) => p.type === type)?.value;
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/** Add whole days to a YYYY-MM-DD string (calendar arithmetic, no timezone shift). */
export function addDays(dateStr, days) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

/**
 * Local calendar dates in `timeZone` overlapped by [startMs, endMs).
 * For the Catalyst window this is [2026-12-19, 2026-12-20] in Asia/Kathmandu.
 */
export function localDatesForRange(startMs, endMs, timeZone) {
  if (!(endMs > startMs)) return [];
  const first = dateInTimeZone(startMs, timeZone);
  const last = dateInTimeZone(endMs - 1, timeZone);
  const dates = [];
  let cur = first;
  for (let guard = 0; guard < 4000; guard += 1) {
    dates.push(cur);
    if (cur === last) break;
    cur = addDays(cur, 1);
  }
  return dates;
}
