/**
 * Test helpers: temp config, app lifecycle, fake WakaTime server.
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.mjs";
import { createApp } from "../src/app.mjs";
import { WakaTimeClient } from "../src/wakatime.mjs";

export const TEST_NOW = Date.parse("2026-12-19T12:00:00+05:45"); // 06:15 UTC, mid-event

export function makeTempDir(prefix = "catalyst-live-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function makeCfg(env = {}) {
  const tmp = env.DATA_DIR || makeTempDir();
  const base = {
    NODE_ENV: "test",
    HOST: "127.0.0.1",
    PORT: "3000",
    PUBLIC_ORIGIN: "http://localhost:3000",
    DATA_DIR: tmp,
    WAKATIME_CLIENT_ID: "test-client-id",
    WAKATIME_CLIENT_SECRET: "test-client-secret",
    TOKEN_ENCRYPTION_KEY: "unit-test-encryption-key",
    ADMIN_WAKATIME_USERNAMES: "alice_admin",
    RUN_SYNC: "0",
    WAKATIME_RATE_PER_SEC: "200",
    WAKATIME_CONCURRENCY: "4",
    SYNC_TICK_MS: "60000",
    SSE_KEEPALIVE_MS: "150",
    SSE_DEBOUNCE_MS: "20",
  };
  return loadConfig({ env: { ...base, ...env }, loadFiles: false });
}

export function quietLogger() {
  const lines = [];
  const push = (level) => (...args) => lines.push([level, ...args].join(" "));
  return { lines, log: push("log"), info: push("info"), warn: push("warn"), error: push("error") };
}

export async function startApp(cfg, overrides = {}) {
  const logger = overrides.logger || quietLogger();
  const wakatime = overrides.wakatime || new WakaTimeClient(cfg, { sleep: async () => {} });
  const app = createApp({ cfg, logger, wakatime, ...overrides, ...(overrides.wakatime ? { wakatime } : {}) });
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const port = app.server.address().port;
  const base = `http://127.0.0.1:${port}`;
  async function close() {
    try {
      app.sse.close();
    } catch {
      /* ignore */
    }
    const closed = new Promise((resolve) => app.server.close(resolve));
    if (typeof app.server.closeAllConnections === "function") app.server.closeAllConnections();
    await closed;
    app.close();
  }
  return { app, base, port, close, logger };
}

export function formBody(fields) {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined || v === null) continue;
    if (Array.isArray(v)) v.forEach((x) => params.append(k, x));
    else params.set(k, v);
  }
  return params.toString();
}

export async function httpReq(base, pathname, { method = "GET", headers = {}, body, redirect = "manual" } = {}) {
  const res = await fetch(base + pathname, { method, headers, body, redirect });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: res.status, headers: res.headers, text, json };
}

export function cookieFromResponse(res, name) {
  const setCookies = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
  const list = setCookies.length ? setCookies : [res.headers.get("set-cookie") || ""];
  for (const c of list) {
    if (!c) continue;
    const first = c.split(";")[0];
    const eq = first.indexOf("=");
    if (eq > 0 && first.slice(0, eq) === name) return first;
  }
  return null;
}

export function csrfFromHtml(html) {
  const m = html.match(/name="_csrf"\s+value="([^"]+)"/);
  return m ? m[1] : null;
}

// ---- fake WakaTime server ---------------------------------------------
export async function startFakeWakaTime() {
  const fake = {
    requests: [],
    codes: new Map(), // code -> { access, refresh, expiresIn, scope }
    refreshTokens: new Map(), // refresh -> { access, refresh, expiresIn, scope, profile }
    accessTokens: new Map(), // access -> { username, id, display_name, emailScope } | null
    durations: new Map(), // access -> Map(date -> items[])
    heartbeats: new Map(), // access -> Map(date -> items[])
    apiOverride: null, // (reqInfo) => {status, headers, body} | null
    tokenOverride: null, // (form) => {status, body} | null
    revokeOverride: null,
    publicUsers: new Set(), // usernames that exist for unauthenticated /api/v1/users/<name>
    nextSeq: 1,
  };

  function registerAccess(access, profile) {
    fake.accessTokens.set(access, profile || null);
    if (!fake.durations.has(access)) fake.durations.set(access, new Map());
    if (!fake.heartbeats.has(access)) fake.heartbeats.set(access, new Map());
    return access;
  }

  fake.issueCode = (code, { profile = null, access, refresh, expiresIn = 3600, scope = "read_summaries read_heartbeats" } = {}) => {
    const acc = access || `access-${fake.nextSeq++}`;
    const ref = refresh === undefined ? `refresh-${fake.nextSeq++}` : refresh;
    fake.codes.set(code, { access: acc, refresh: ref, expiresIn, scope });
    registerAccess(acc, profile);
    return { access: acc, refresh: ref };
  };

  fake.registerAccess = registerAccess;
  fake.setDurations = (access, date, items) => {
    if (!fake.durations.has(access)) fake.durations.set(access, new Map());
    fake.durations.get(access).set(date, items);
  };
  fake.setHeartbeats = (access, date, items) => {
    if (!fake.heartbeats.has(access)) fake.heartbeats.set(access, new Map());
    fake.heartbeats.get(access).set(date, items);
  };

  function jsonResponse(res, status, body, headers = {}) {
    const text = JSON.stringify(body);
    res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text), ...headers });
    res.end(text);
  }

  async function readBody(req) {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    return Buffer.concat(chunks).toString("utf8");
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://fake.local");
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rawBody = Buffer.concat(chunks).toString("utf8");
    let parsedBody = null;
    try {
      parsedBody = rawBody ? JSON.parse(rawBody) : null;
    } catch {
      parsedBody = Object.fromEntries(new URLSearchParams(rawBody));
    }
    const auth = req.headers.authorization || "";
    const token = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : null;
    const info = {
      method: req.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams.entries()),
      headers: req.headers,
      body: parsedBody,
      token,
    };
    fake.requests.push(info);

    if (req.method === "POST" && url.pathname === "/oauth/token") {
      if (fake.tokenOverride) {
        const out = fake.tokenOverride(parsedBody || {});
        if (out) return jsonResponse(res, out.status || 200, out.body || {});
      }
      const form = parsedBody || {};
      if (form.grant_type === "authorization_code") {
        const entry = fake.codes.get(form.code);
        if (!entry) return jsonResponse(res, 400, { error: "invalid_grant", error_description: "bad code" });
        return jsonResponse(res, 200, {
          access_token: entry.access,
          refresh_token: entry.refresh,
          token_type: "Bearer",
          expires_in: entry.expiresIn,
          scope: entry.scope,
        });
      }
      if (form.grant_type === "refresh_token") {
        const entry = fake.refreshTokens.get(form.refresh_token);
        if (!entry) return jsonResponse(res, 400, { error: "invalid_grant", error_description: "bad refresh" });
        return jsonResponse(res, 200, {
          access_token: entry.access,
          refresh_token: entry.refresh,
          token_type: "Bearer",
          expires_in: entry.expiresIn ?? 3600,
          scope: entry.scope || "read_summaries read_heartbeats",
        });
      }
      return jsonResponse(res, 400, { error: "unsupported_grant_type" });
    }

    if (req.method === "POST" && url.pathname === "/oauth/revoke") {
      if (fake.revokeOverride) {
        const out = fake.revokeOverride(parsedBody || {});
        if (out) return jsonResponse(res, out.status || 200, out.body || {});
      }
      return jsonResponse(res, 200, {});
    }

    if (req.method === "GET" && url.pathname.startsWith("/api/v1/")) {
      if (fake.apiOverride) {
        const out = fake.apiOverride(info);
        if (out) {
          if (out.bodyRaw !== undefined) {
            res.writeHead(out.status || 200, { "Content-Type": "application/json", ...(out.headers || {}) });
            res.end(out.bodyRaw);
            return;
          }
          return jsonResponse(res, out.status || 200, out.body || {}, out.headers || {});
        }
      }
      const publicMatch = /^\/api\/v1\/users\/([^/]+)$/.exec(url.pathname);
      if (publicMatch && publicMatch[1] !== "current" && !token) {
        let name = publicMatch[1];
        try { name = decodeURIComponent(name); } catch { /* use raw */ }
        if (fake.publicUsers.has(name)) return jsonResponse(res, 200, { data: { username: name } });
        return jsonResponse(res, 404, { error: "not found" });
      }
      if (!token || !fake.accessTokens.has(token)) {
        return jsonResponse(res, 401, { error: "unauthorized" });
      }
      const profile = fake.accessTokens.get(token);
      if (url.pathname === "/api/v1/users/current") {
        if (!profile) return jsonResponse(res, 403, { error: "email scope required" });
        return jsonResponse(res, 200, { data: profile });
      }
      if (url.pathname === "/api/v1/users/current/durations") {
        const date = url.searchParams.get("date");
        const list = (fake.durations.get(token) && fake.durations.get(token).get(date)) || [];
        return jsonResponse(res, 200, { data: list });
      }
      if (url.pathname === "/api/v1/users/current/heartbeats") {
        const date = url.searchParams.get("date");
        const list = (fake.heartbeats.get(token) && fake.heartbeats.get(token).get(date)) || [];
        return jsonResponse(res, 200, { data: list });
      }
      return jsonResponse(res, 404, { error: "not found" });
    }

    jsonResponse(res, 404, { error: "not found" });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  fake.base = `http://127.0.0.1:${port}`;
  fake.env = {
    WAKATIME_API_BASE: `${fake.base}/api/v1`,
    WAKATIME_AUTHORIZE_URL: `${fake.base}/oauth/authorize`,
    WAKATIME_TOKEN_URL: `${fake.base}/oauth/token`,
    WAKATIME_REVOKE_URL: `${fake.base}/oauth/revoke`,
  };
  fake.close = () => new Promise((resolve) => server.close(resolve));
  return fake;
}
