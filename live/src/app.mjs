/**
 * HTTP app for the Catalyst 2026 live coding-time leaderboard.
 * Routes: public board (/live, /api/leaderboard, /api/stream), WakaTime OAuth
 * (/auth/wakatime, /auth/wakatime/callback), onboarding (/welcome),
 * self-service (/me, disconnect) and organizer tools (/admin).
 */
import http from "node:http";
import path from "node:path";
import { LIVE_DIR } from "./config.mjs";
import { openDb, get, run, all, transaction, nowIso } from "./db.mjs";
import {
  sendJson,
  sendRedirect,
  serveStatic,
  readForm,
} from "./http.mjs";
import {
  cleanDisplayName,
  cleanTeamName,
  cleanUsername,
  renderMe,
  renderWelcome,
  renderAdminPage,
  sendErrorPage,
  sendPage,
} from "./views.mjs";
import { buildSnapshot } from "./scoring.mjs";
import {
  createSession,
  sessionCookie,
  clearSessionCookie,
  getSession,
  destroySession,
  verifyCsrf,
  createOAuthState,
  consumeOAuthState,
  pruneExpired,
  isAdmin,
  saveAccountTokens,
  readAccountTokens,
  resolveOAuthUser,
} from "./auth.mjs";
import { SseHub } from "./sse.mjs";
import { WakaTimeClient } from "./wakatime.mjs";
import { SyncService } from "./sync.mjs";
import { seedMock, startMockHeartbeats } from "./mock.mjs";
import { syncRosterFile, syncRosterUrl } from "./roster.mjs";

const PUBLIC_DIR = path.join(LIVE_DIR, "public");
const MAX_TEAM_NAME = 40;

function snapshotKey(snap) {
  const { generated_at: _ignored, ...rest } = snap;
  return JSON.stringify(rest);
}

function findOrCreateTeam(db, rawName, userId) {
  const clean = cleanTeamName(rawName);
  if (!clean.ok) return { error: clean.error };
  const existing = get(db, "SELECT * FROM teams WHERE name = ? COLLATE NOCASE", clean.value);
  if (existing) {
    if (existing.deleted_at) {
      // Retired names are stored with a suffix, so this should not happen; revive just in case.
      run(db, "UPDATE teams SET deleted_at = NULL, merged_into_id = NULL WHERE id = ?", existing.id);
    }
    return { id: existing.id, name: existing.name };
  }
  const result = run(
    db,
    "INSERT INTO teams (name, created_at, created_by_user_id) VALUES (?, ?, ?)",
    clean.value,
    nowIso(),
    userId,
  );
  return { id: result.lastInsertRowid, name: clean.value };
}

async function checkWakaTimeUsername(wakatime, cfg, username) {
  if (cfg.mock) return { ok: true };
  try {
    const exists = await wakatime.userExists(username);
    if (!exists) {
      return { ok: false, error: `No WakaTime account named "${username}". Check the spelling, then try again.` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: "Could not verify that WakaTime username with WakaTime right now. Try again in a moment." };
  }
}

function uniqueUsername(db, username, excludeUserId) {
  const row = get(
    db,
    "SELECT id FROM users WHERE wakatime_username = ? COLLATE NOCASE AND id != ?",
    username,
    excludeUserId || 0,
  );
  return !row;
}

function retireTeamName(db, team) {
  const retired = `${team.name} [deleted #${team.id}]`.slice(0, 120);
  return retired;
}

export function createApp(overrides = {}) {
  const cfg = overrides.cfg;
  if (!cfg) throw new Error("createApp requires cfg");
  const clock = overrides.clock || (() => Date.now());
  const logger = overrides.logger || console;
  const db = overrides.db || openDb(cfg.dbPath);
  const wakatime = overrides.wakatime || new WakaTimeClient(cfg);
  const sse = overrides.sse || new SseHub({ keepaliveMs: cfg.sseKeepaliveMs, debounceMs: cfg.sseDebounceMs, logger });

  const getSnapshot = () => buildSnapshot(db, cfg, clock());
  const pushSnapshot = () => sse.scheduleBroadcast(getSnapshot);

  const syncService = overrides.syncService || new SyncService({
    db,
    cfg,
    wakatime,
    clock,
    logger,
    onChange: pushSnapshot,
  });

  if (cfg.mock) {
    seedMock(db, clock());
  }

  let lastBroadcastKey = "";
  const timers = [];

  if (cfg.mock && overrides.startMockTimer !== false) {
    const t = startMockHeartbeats(db, cfg, pushSnapshot);
    timers.push(t);
  }

  const activeDecayTimer = setInterval(() => {
    if (sse.clientCount === 0) return;
    const snap = getSnapshot();
    const key = snapshotKey(snap);
    if (key !== lastBroadcastKey) {
      lastBroadcastKey = key;
      sse.broadcastNow(snap);
    }
  }, 5000);
  if (activeDecayTimer.unref) activeDecayTimer.unref();
  timers.push(activeDecayTimer);

  // Team picker roster from the main Catalyst leaderboard (team names only).
  if (cfg.teamSeedFile) {
    syncRosterFile(db, cfg.teamSeedFile, logger);
  }
  if (cfg.teamSeedUrl) {
    const runRosterSync = () => {
      syncRosterUrl(db, cfg.teamSeedUrl, { logger }).catch((err) => {
        logger.warn?.(`team roster sync failed: ${err.message}`);
      });
    };
    runRosterSync();
    const rosterTimer = setInterval(runRosterSync, Math.max(60_000, cfg.teamSeedIntervalMs));
    if (rosterTimer.unref) rosterTimer.unref();
    timers.push(rosterTimer);
  }

  // ---- small route helpers --------------------------------------------
  const freshUser = (session) => get(db, "SELECT * FROM users WHERE id = ?", session.id);

  function requireSession(req, res, { redirectToAuth = true } = {}) {
    const session = getSession(db, cfg, req, clock());
    if (!session) {
      if (redirectToAuth) sendRedirect(res, cfg.mock ? "/live" : "/auth/wakatime");
      return null;
    }
    return session;
  }

  function requireAdmin(req, res) {
    const session = getSession(db, cfg, req, clock());
    if (!session) {
      sendRedirect(res, cfg.mock ? "/live" : "/auth/wakatime");
      return null;
    }
    if (!isAdmin(cfg, session)) {
      sendErrorPage(res, cfg, 403, "Admins only", "This page is limited to allowlisted WakaTime usernames.");
      return null;
    }
    return session;
  }

  function handleCsrfFailure(res) {
    sendErrorPage(res, cfg, 403, "Request blocked", "The form expired or the request came from another origin. Go back, reload the page and try again.");
  }

  function savedMessage(code) {
    const map = {
      renamed: "Team renamed.",
      merged: "Teams merged.",
      deleted: "Team deleted; members moved to no team.",
      hidden: "Participant hidden from the public board.",
      unhidden: "Participant is visible on the public board again.",
    };
    return map[code] || "";
  }

  // ---- request handler -------------------------------------------------
  async function handle(req, res) {
    const host = req.headers.host || `localhost:${cfg.port}`;
    let url;
    try {
      url = new URL(req.url, `http://${host}`);
    } catch {
      sendErrorPage(res, cfg, 400, "Bad request", "The request URL could not be parsed.");
      return;
    }
    const pathname = url.pathname;
    const method = (req.method || "GET").toUpperCase();
    const nowMs = clock();

    // Static assets (never .html; pages are rendered below).
    if (method === "GET" || method === "HEAD") {
      if (serveStatic(res, PUBLIC_DIR, pathname)) return;
    }

    if (method === "GET" && pathname === "/") {
      sendRedirect(res, "/live");
      return;
    }

    if (method === "GET" && pathname === "/live") {
      sendPage(res, cfg, "live.html", {});
      return;
    }

    if (method === "GET" && pathname === "/guide") {
      sendPage(res, cfg, "guide.html", {});
      return;
    }

    if (method === "GET" && pathname === "/api/leaderboard") {
      sendJson(res, 200, getSnapshot());
      return;
    }

    if (method === "GET" && pathname === "/api/stream") {
      sse.add(req, res, getSnapshot);
      return;
    }

    // ---- OAuth -------------------------------------------------------
    if (method === "GET" && pathname === "/auth/wakatime") {
      if (cfg.mock) {
        sendRedirect(res, "/live");
        return;
      }
      if (!cfg.oauthConfigured) {
        sendErrorPage(
          res,
          cfg,
          503,
          "WakaTime is not configured yet",
          "Set WAKATIME_CLIENT_ID, WAKATIME_CLIENT_SECRET and TOKEN_ENCRYPTION_KEY on the server, then restart it.",
        );
        return;
      }
      pruneExpired(db, nowMs);
      const state = createOAuthState(db, cfg, cfg.redirectUri, nowMs);
      const authorize = new URL(cfg.wakatime.authorizeUrl);
      authorize.searchParams.set("client_id", cfg.wakatime.clientId);
      authorize.searchParams.set("response_type", "code");
      authorize.searchParams.set("redirect_uri", cfg.redirectUri);
      authorize.searchParams.set("scope", cfg.wakatime.scopes);
      authorize.searchParams.set("state", state);
      sendRedirect(res, authorize.toString());
      return;
    }

    if (method === "GET" && pathname === "/auth/wakatime/callback") {
      if (!cfg.oauthConfigured) {
        sendErrorPage(res, cfg, 503, "WakaTime is not configured", "OAuth credentials are missing on the server.");
        return;
      }
      const state = url.searchParams.get("state") || "";
      const stateRow = consumeOAuthState(db, state, nowMs);
      if (!stateRow) {
        sendErrorPage(res, cfg, 400, "Sign-in expired", "The WakaTime sign-in link expired or was already used. Start again from the live board.");
        return;
      }
      const oauthError = url.searchParams.get("error");
      if (oauthError) {
        sendErrorPage(res, cfg, 400, "WakaTime sign-in cancelled", "WakaTime did not approve the request. Nothing was changed.");
        return;
      }
      const code = url.searchParams.get("code") || "";
      if (!code) {
        sendErrorPage(res, cfg, 400, "Missing authorization code", "WakaTime did not return an authorization code. Start again from the live board.");
        return;
      }
      let tokens;
      try {
        tokens = await wakatime.exchangeCode({ code, redirectUri: stateRow.redirect_uri });
      } catch (err) {
        logger.warn?.("WakaTime token exchange failed:", err.message);
        sendErrorPage(res, cfg, 502, "WakaTime sign-in failed", "We could not exchange the authorization code with WakaTime. Please try again.");
        return;
      }
      let profile = null;
      try {
        profile = await wakatime.getProfile(tokens.accessToken);
      } catch (err) {
        logger.warn?.("WakaTime profile fetch failed:", err.message);
      }
      const existingSession = getSession(db, cfg, req, nowMs);
      const userId = resolveOAuthUser(db, cfg, { profile, sessionUser: existingSession }, nowMs);
      saveAccountTokens(db, cfg, userId, tokens, nowMs);
      if (existingSession) destroySession(db, cfg, req);
      const session = createSession(db, cfg, userId, nowMs);
      syncService.queueImmediate(userId);
      pushSnapshot();
      sendRedirect(res, "/welcome", 302, {
        "Set-Cookie": sessionCookie(cfg, session.token, session.maxAgeSeconds),
      });
      return;
    }

    // ---- onboarding --------------------------------------------------
    if (method === "GET" && pathname === "/welcome") {
      const session = requireSession(req, res);
      if (!session) return;
      const user = freshUser(session) || session;
      renderWelcome(res, cfg, {
        user,
        teams: all(db, "SELECT id, name FROM teams WHERE deleted_at IS NULL ORDER BY name COLLATE NOCASE"),
        csrf: session.csrf_token,
      });
      return;
    }

    if (method === "POST" && pathname === "/welcome") {
      const session = requireSession(req, res, { redirectToAuth: false });
      if (!session) return;
      const form = await readForm(req);
      if (!verifyCsrf(req, form, session, cfg)) return handleCsrfFailure(res);
      const user = freshUser(session);
      const values = {
        display_name: form.get("display_name") || "",
        team_id: form.get("team_id") || "",
        team_name: form.get("team_name") || "",
      };
      const teams = all(db, "SELECT id, name FROM teams WHERE deleted_at IS NULL ORDER BY name COLLATE NOCASE");
      const fail = (error) => renderWelcome(res, cfg, { user, teams, csrf: session.csrf_token, error, values }, 400);

      const name = cleanDisplayName(values.display_name);
      if (!name.ok) return fail(name.error);

      let username = user.wakatime_username;
      let usernameVerified = user.username_verified;
      if (!user.username_verified) {
        const parsed = cleanUsername(form.get("wakatime_username"));
        if (!parsed.ok) return fail(parsed.error);
        if (!uniqueUsername(db, parsed.value, user.id)) {
          return fail("That WakaTime username is already linked to another participant. If this is you, sign in from your own session or contact an organizer.");
        }
        const check = await checkWakaTimeUsername(wakatime, cfg, parsed.value);
        if (!check.ok) return fail(check.error);
        username = parsed.value;
        usernameVerified = 0;
      }

      let teamId = null;
      const requestedTeam = String(values.team_name || "").trim();
      if (requestedTeam) {
        const result = findOrCreateTeam(db, requestedTeam, user.id);
        if (result.error) return fail(result.error);
        teamId = result.id;
      } else if (values.team_id) {
        const chosen = get(db, "SELECT id FROM teams WHERE id = ? AND deleted_at IS NULL", Number(values.team_id));
        if (!chosen) return fail("Pick a team from the list or create a new one.");
        teamId = chosen.id;
      } else {
        return fail("Pick a team or create a new one so the team board includes you.");
      }

      run(
        db,
        `UPDATE users SET display_name = ?, wakatime_username = ?, username_verified = ?,
                          team_id = ?, updated_at = ? WHERE id = ?`,
        name.value,
        username,
        usernameVerified,
        teamId,
        nowIso(nowMs),
        user.id,
      );
      pushSnapshot();
      sendRedirect(res, "/live", 303);
      return;
    }

    // ---- self-service ------------------------------------------------
    if (method === "GET" && pathname === "/me") {
      const session = requireSession(req, res);
      if (!session) return;
      const user = freshUser(session) || session;
      renderMe(res, cfg, {
        user,
        teams: all(db, "SELECT id, name FROM teams WHERE deleted_at IS NULL ORDER BY name COLLATE NOCASE"),
        csrf: session.csrf_token,
        admin: isAdmin(cfg, user),
        flash: url.searchParams.get("saved") === "1" ? "saved" : "",
      });
      return;
    }

    if (method === "POST" && pathname === "/me") {
      const session = requireSession(req, res, { redirectToAuth: false });
      if (!session) return;
      const form = await readForm(req);
      if (!verifyCsrf(req, form, session, cfg)) return handleCsrfFailure(res);
      const user = freshUser(session);
      const teams = all(db, "SELECT id, name FROM teams WHERE deleted_at IS NULL ORDER BY name COLLATE NOCASE");
      const fail = (error) => renderMe(res, cfg, { user, teams, csrf: session.csrf_token, admin: isAdmin(cfg, user), error }, 400);

      const name = cleanDisplayName(form.get("display_name"));
      if (!name.ok) return fail(name.error);

      let username = user.wakatime_username;
      let usernameVerified = user.username_verified;
      if (!user.username_verified) {
        const parsed = cleanUsername(form.get("wakatime_username"));
        if (!parsed.ok) return fail(parsed.error);
        if (!uniqueUsername(db, parsed.value, user.id)) {
          return fail("That WakaTime username is already linked to another participant.");
        }
        const check = await checkWakaTimeUsername(wakatime, cfg, parsed.value);
        if (!check.ok) return fail(check.error);
        username = parsed.value;
        usernameVerified = 0;
      }

      let teamId = user.team_id || null;
      const requestedTeam = String(form.get("team_name") || "").trim();
      if (requestedTeam) {
        const result = findOrCreateTeam(db, requestedTeam, user.id);
        if (result.error) return fail(result.error);
        teamId = result.id;
      } else if (form.has("team_id")) {
        const raw = form.get("team_id") || "";
        if (!raw) {
          teamId = null;
        } else {
          const chosen = get(db, "SELECT id FROM teams WHERE id = ? AND deleted_at IS NULL", Number(raw));
          if (!chosen) return fail("That team no longer exists. Pick another or create a new one.");
          teamId = chosen.id;
        }
      }

      run(
        db,
        `UPDATE users SET display_name = ?, wakatime_username = ?, username_verified = ?,
                          team_id = ?, show_project = ?, opted_out = ?, updated_at = ?
          WHERE id = ?`,
        name.value,
        username,
        usernameVerified,
        teamId,
        form.has("show_project") ? 1 : 0,
        form.has("opted_out") ? 1 : 0,
        nowIso(nowMs),
        user.id,
      );
      pushSnapshot();
      sendRedirect(res, "/me?saved=1", 303);
      return;
    }

    if (method === "POST" && pathname === "/me/disconnect") {
      const session = requireSession(req, res, { redirectToAuth: false });
      if (!session) return;
      const form = await readForm(req);
      if (!verifyCsrf(req, form, session, cfg)) return handleCsrfFailure(res);

      const account = get(db, "SELECT * FROM wakatime_accounts WHERE user_id = ?", session.id);
      if (account && cfg.oauthConfigured) {
        let token = null;
        try {
          const tokens = readAccountTokens(db, cfg, account);
          token = tokens.accessToken || tokens.refreshToken;
        } catch {
          token = null;
        }
        if (token) {
          try {
            await wakatime.revoke({ token });
          } catch (err) {
            logger.warn?.("WakaTime revoke failed (deleting local data anyway):", err.message);
          }
        }
      }
      run(db, "DELETE FROM users WHERE id = ?", session.id);
      pushSnapshot();
      sendRedirect(res, "/live?disconnected=1", 303, { "Set-Cookie": clearSessionCookie(cfg) });
      return;
    }

    // ---- admin -------------------------------------------------------
    if (method === "GET" && pathname === "/admin") {
      const session = requireAdmin(req, res);
      if (!session) return;
      renderAdminPage(db, res, cfg, {
        adminUser: freshUser(session) || session,
        csrf: session.csrf_token,
        flash: savedMessage(url.searchParams.get("done")),
      });
      return;
    }

    let m;
    if (method === "POST" && (m = pathname.match(/^\/admin\/teams\/(\d+)\/rename$/))) {
      const session = requireAdmin(req, res);
      if (!session) return;
      const form = await readForm(req);
      if (!verifyCsrf(req, form, session, cfg)) return handleCsrfFailure(res);
      const teamId = Number(m[1]);
      const team = get(db, "SELECT * FROM teams WHERE id = ? AND deleted_at IS NULL", teamId);
      if (!team) {
        sendErrorPage(res, cfg, 404, "Team not found", "That team does not exist or was already retired.");
        return;
      }
      const clean = cleanTeamName(form.get("name"));
      if (!clean.ok) {
        sendErrorPage(res, cfg, 400, "Invalid team name", clean.error);
        return;
      }
      const clash = get(db, "SELECT id FROM teams WHERE name = ? COLLATE NOCASE AND id != ?", clean.value, teamId);
      if (clash) {
        sendErrorPage(res, cfg, 409, "Team name already exists", "Team names are unique. Pick a different name or merge the teams.");
        return;
      }
      run(db, "UPDATE teams SET name = ? WHERE id = ?", clean.value, teamId);
      pushSnapshot();
      sendRedirect(res, "/admin?done=renamed", 303);
      return;
    }

    if (method === "POST" && pathname === "/admin/teams/merge") {
      const session = requireAdmin(req, res);
      if (!session) return;
      const form = await readForm(req);
      if (!verifyCsrf(req, form, session, cfg)) return handleCsrfFailure(res);
      const sourceId = Number(form.get("source_id"));
      const targetId = Number(form.get("target_id"));
      if (!sourceId || !targetId || sourceId === targetId) {
        sendErrorPage(res, cfg, 400, "Choose two different teams", "Pick a source team and a different target team to merge into.");
        return;
      }
      const source = get(db, "SELECT * FROM teams WHERE id = ? AND deleted_at IS NULL", sourceId);
      const target = get(db, "SELECT * FROM teams WHERE id = ? AND deleted_at IS NULL", targetId);
      if (!source || !target) {
        sendErrorPage(res, cfg, 404, "Team not found", "One of the teams no longer exists.");
        return;
      }
      transaction(db, () => {
        run(db, "UPDATE users SET team_id = ? WHERE team_id = ?", targetId, sourceId);
        run(
          db,
          "INSERT INTO retired_team_names (name, retired_at) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET retired_at = excluded.retired_at",
          source.name,
          nowIso(nowMs),
        );
        run(
          db,
          "UPDATE teams SET deleted_at = ?, merged_into_id = ?, name = ? WHERE id = ?",
          nowIso(nowMs),
          targetId,
          retireTeamName(db, source),
          sourceId,
        );
      });
      pushSnapshot();
      sendRedirect(res, "/admin?done=merged", 303);
      return;
    }

    if (method === "POST" && (m = pathname.match(/^\/admin\/teams\/(\d+)\/delete$/))) {
      const session = requireAdmin(req, res);
      if (!session) return;
      const form = await readForm(req);
      if (!verifyCsrf(req, form, session, cfg)) return handleCsrfFailure(res);
      const teamId = Number(m[1]);
      const team = get(db, "SELECT * FROM teams WHERE id = ? AND deleted_at IS NULL", teamId);
      if (!team) {
        sendErrorPage(res, cfg, 404, "Team not found", "That team does not exist or was already retired.");
        return;
      }
      transaction(db, () => {
        run(db, "UPDATE users SET team_id = NULL WHERE team_id = ?", teamId);
        run(
          db,
          "INSERT INTO retired_team_names (name, retired_at) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET retired_at = excluded.retired_at",
          team.name,
          nowIso(nowMs),
        );
        run(db, "UPDATE teams SET deleted_at = ?, name = ? WHERE id = ?", nowIso(nowMs), retireTeamName(db, team), teamId);
      });
      pushSnapshot();
      sendRedirect(res, "/admin?done=deleted", 303);
      return;
    }

    if (method === "POST" && (m = pathname.match(/^\/admin\/users\/(\d+)\/hide$/))) {
      const session = requireAdmin(req, res);
      if (!session) return;
      const form = await readForm(req);
      if (!verifyCsrf(req, form, session, cfg)) return handleCsrfFailure(res);
      const userId = Number(m[1]);
      const target = get(db, "SELECT id FROM users WHERE id = ?", userId);
      if (!target) {
        sendErrorPage(res, cfg, 404, "Participant not found", "That participant no longer exists.");
        return;
      }
      const hidden = form.get("hidden") === "1" ? 1 : 0;
      run(db, "UPDATE users SET hidden_by_admin = ?, updated_at = ? WHERE id = ?", hidden, nowIso(nowMs), userId);
      pushSnapshot();
      sendRedirect(res, hidden ? "/admin?done=hidden" : "/admin?done=unhidden", 303);
      return;
    }

    // ---- 404 ---------------------------------------------------------
    if (pathname.startsWith("/api/")) {
      sendJson(res, 404, { error: "not found" });
      return;
    }
    sendErrorPage(res, cfg, 404, "Not found", "That page does not exist on the live service.");
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      if (err && err.statusCode === 413) {
        if (!res.headersSent) sendErrorPage(res, cfg, 413, "Too large", "That form submission was too large.");
        else res.end();
        return;
      }
      logger.warn?.("request error:", err && err.message ? err.message : String(err));
      try {
        if (!res.headersSent) sendErrorPage(res, cfg, 500, "Server error", "Something went wrong. Try again.");
        else if (!res.writableEnded) res.end();
      } catch {
        /* ignore */
      }
    });
  });

  if (cfg.runSync && !cfg.mock) {
    syncService.start();
  }

  function close() {
    syncService.stop();
    for (const t of timers) {
      try {
        clearInterval(t);
        clearTimeout(t);
      } catch {
        /* ignore */
      }
    }
    sse.close();
    try {
      db.close();
    } catch {
      /* ignore */
    }
  }

  return { cfg, db, server, sse, syncService, wakatime, getSnapshot, pushSnapshot, close };
}

// Re-export a few helpers for tests.
export { snapshotKey, uniqueUsername, PUBLIC_DIR };
