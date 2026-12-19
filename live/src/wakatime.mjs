/**
 * WakaTime OAuth + REST client with a global rate limiter and backoff.
 *
 * Rate guidance from WakaTime: fewer than 10 requests/second averaged over
 * 5 minutes. The default here is 6 req/s with at most 2 requests in flight;
 * all API and OAuth calls share the same limiter.
 */
export class WakaTimeError extends Error {
  constructor(message, status = 0) {
    super(message);
    this.name = "WakaTimeError";
    this.status = status;
  }
}

export class UnauthorizedError extends WakaTimeError {
  constructor(message = "WakaTime rejected the access token") {
    super(message, 401);
    this.name = "UnauthorizedError";
  }
}

export class TokenError extends WakaTimeError {
  constructor(message, status = 0, oauthError = "", oauthDescription = "") {
    super(message, status);
    this.name = "TokenError";
    this.oauthError = oauthError;
    this.oauthDescription = oauthDescription;
  }
}

function sleepDefault(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function retryAfterMs(resp, attempt) {
  const header = resp && resp.headers ? resp.headers.get("retry-after") : null;
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 120_000);
    const at = Date.parse(header);
    if (Number.isFinite(at)) return Math.min(Math.max(at - Date.now(), 0), 120_000);
  }
  const backoff = 500 * 2 ** attempt;
  return Math.min(backoff, 30_000);
}

/** Spacing-based limiter (requests start at most `ratePerSec` per second) + concurrency cap. */
export class RequestLimiter {
  constructor(ratePerSec = 6, maxConcurrency = 2, sleep = sleepDefault) {
    this.ratePerSec = ratePerSec > 0 ? ratePerSec : 6;
    this.spacingMs = 1000 / this.ratePerSec;
    this.maxConcurrency = Math.max(1, maxConcurrency);
    this.sleep = sleep;
    this.nextSlot = 0;
    this.active = 0;
    this.waiters = [];
  }

  async acquire() {
    if (this.active >= this.maxConcurrency) {
      await new Promise((resolve) => this.waiters.push(resolve));
    }
    this.active += 1;
    const now = Date.now();
    const slot = Math.max(now, this.nextSlot);
    this.nextSlot = slot + this.spacingMs;
    const delay = slot - now;
    if (delay > 0) await this.sleep(delay);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active -= 1;
      const next = this.waiters.shift();
      if (next) next();
    };
  }
}

export class WakaTimeClient {
  constructor(cfg, { fetchImpl = globalThis.fetch, sleep = sleepDefault } = {}) {
    this.cfg = cfg.wakatime;
    this.fetchImpl = fetchImpl;
    this.sleep = sleep;
    this.limiter = new RequestLimiter(this.cfg.ratePerSecond, this.cfg.maxConcurrency, sleep);
  }

  async #request(url, { method = "GET", headers = {}, body, retryOn = [429, 500, 502, 503, 504, 202] } = {}) {
    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const release = await this.limiter.acquire();
      let resp;
      try {
        resp = await this.fetchImpl(url, {
          method,
          headers,
          body,
          signal: AbortSignal.timeout(this.cfg.timeoutMs),
        });
      } catch (err) {
        lastError = new WakaTimeError(`network error: ${err.message}`);
        if (attempt < 2) {
          await this.sleep(500 * 2 ** attempt);
          continue;
        }
        throw lastError;
      } finally {
        release();
      }
      if (retryOn.includes(resp.status) && attempt < 2) {
        const wait = retryAfterMs(resp, attempt);
        try {
          await resp.text();
        } catch {
          /* ignore */
        }
        await this.sleep(wait);
        continue;
      }
      const text = await resp.text();
      return { status: resp.status, headers: resp.headers, text };
    }
    throw lastError || new WakaTimeError("request failed after retries");
  }

  #apiUrl(path, params) {
    const base = this.cfg.apiBase.replace(/\/+$/, "");
    const url = new URL(base + path);
    for (const [k, v] of Object.entries(params || {})) {
      if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
    }
    return url.toString();
  }

  async apiGet(accessToken, path, params) {
    const url = this.#apiUrl(path, params);
    const res = await this.#request(url, {
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${accessToken}`,
        "User-Agent": "catalyst-2026-live",
      },
    });
    if (res.status === 401) throw new UnauthorizedError();
    if (res.status < 200 || res.status >= 300) {
      let detail = "";
      try {
        const parsed = JSON.parse(res.text);
        detail = parsed?.error || parsed?.errors?.[0] || "";
      } catch {
        /* ignore */
      }
      throw new WakaTimeError(`WakaTime API ${res.status}${detail ? `: ${String(detail).slice(0, 160)}` : ""}`, res.status);
    }
    try {
      return JSON.parse(res.text);
    } catch {
      throw new WakaTimeError("WakaTime API returned invalid JSON", res.status);
    }
  }

  async #tokenPost(url, data, { retryOn = [429, 500, 502, 503, 504] } = {}) {
    const body = new URLSearchParams(data).toString();
    const res = await this.#request(url, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": "catalyst-2026-live",
      },
      body,
      retryOn,
    });
    let parsed = null;
    try {
      parsed = JSON.parse(res.text);
    } catch {
      parsed = null;
    }
    if (res.status < 200 || res.status >= 300) {
      const oauthError = parsed?.error || "";
      const desc = parsed?.error_description || "";
      throw new TokenError(
        `WakaTime OAuth ${res.status}${oauthError ? `: ${oauthError}` : ""}${desc ? ` (${String(desc).slice(0, 120)})` : ""}`,
        res.status,
        oauthError,
        desc,
      );
    }
    if (!parsed || !parsed.access_token) {
      throw new TokenError("WakaTime OAuth response did not include an access token", res.status);
    }
    return {
      accessToken: parsed.access_token,
      refreshToken: parsed.refresh_token || null,
      tokenType: parsed.token_type || "Bearer",
      scopes: parsed.scope || "",
      expiresIn: Number.isFinite(Number(parsed.expires_in)) ? Number(parsed.expires_in) : null,
      raw: parsed,
    };
  }

  async exchangeCode({ code, redirectUri }) {
    return this.#tokenPost(this.cfg.tokenUrl, {
      grant_type: "authorization_code",
      client_id: this.cfg.clientId,
      client_secret: this.cfg.clientSecret,
      redirect_uri: redirectUri,
      code,
    });
  }

  async refresh({ refreshToken, redirectUri }) {
    if (!refreshToken) throw new TokenError("No refresh token stored", 0, "no_refresh_token");
    return this.#tokenPost(this.cfg.tokenUrl, {
      grant_type: "refresh_token",
      client_id: this.cfg.clientId,
      client_secret: this.cfg.clientSecret,
      redirect_uri: redirectUri,
      refresh_token: refreshToken,
    });
  }

  async revoke({ token }) {
    const res = await this.#request(this.cfg.revokeUrl, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "User-Agent": "catalyst-2026-live",
      },
      body: JSON.stringify({
        client_id: this.cfg.clientId,
        client_secret: this.cfg.clientSecret,
        token,
      }),
    });
    if (res.status < 200 || res.status >= 300) {
      throw new WakaTimeError(`WakaTime revoke failed: ${res.status}`, res.status);
    }
    return true;
  }

  /**
   * Public lookup: does a WakaTime account with this username exist?
   * WakaTime's /users/{username} endpoint answers 200 for real accounts and 404 otherwise,
   * without needing an access token. Network/auth/rate errors throw WakaTimeError.
   */
  async userExists(username) {
    const url = this.#apiUrl(`/users/${encodeURIComponent(username)}`);
    const res = await this.#request(url, {
      headers: { Accept: "application/json", "User-Agent": "catalyst-2026-live" },
    });
    if (res.status === 200) {
      try {
        const parsed = JSON.parse(res.text);
        if (parsed && parsed.data) return true;
      } catch {
        /* fall through: a 200 is still an existing account response */
      }
      return true;
    }
    if (res.status === 404 || res.status === 410) return false;
    throw new WakaTimeError(`WakaTime user lookup failed: ${res.status}`, res.status);
  }

  /** Profile needs the `email` scope on some accounts; treat 401/403/404 as "unavailable". */
  async getProfile(accessToken) {
    try {
      const json = await this.apiGet(accessToken, "/users/current");
      return json && json.data ? json.data : null;
    } catch (err) {
      if (err instanceof WakaTimeError && [401, 403, 404].includes(err.status)) return null;
      throw err;
    }
  }

  async getDurations({ accessToken, date, timezone, sliceBy = "editor" }) {
    const json = await this.apiGet(accessToken, "/users/current/durations", {
      date,
      timezone,
      slice_by: sliceBy,
    });
    return Array.isArray(json?.data) ? json.data : [];
  }

  async getHeartbeats({ accessToken, date }) {
    const json = await this.apiGet(accessToken, "/users/current/heartbeats", { date });
    return Array.isArray(json?.data) ? json.data : [];
  }
}
