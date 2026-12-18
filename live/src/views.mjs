/**
 * Server-rendered pages: templates in public/*.html with {{escaped}} and
 * {{{raw}}} placeholders. All user-controlled strings are escaped.
 */
import fs from "node:fs";
import path from "node:path";
import { LIVE_DIR } from "./config.mjs";
import { all } from "./db.mjs";
import { escapeHtml, securityHeaders, sendHtml } from "./http.mjs";

const PUBLIC_DIR = path.join(LIVE_DIR, "public");

export function renderTemplate(name, vars) {
  const file = path.join(PUBLIC_DIR, name);
  let html = fs.readFileSync(file, "utf8");
  for (const [key, value] of Object.entries(vars || {})) {
    const rawPattern = new RegExp(`\\{\\{\\{\\s*${key}\\s*\\}\\}\\}`, "g");
    const escPattern = new RegExp(`\\{\\{\\s*${key}\\s*\\}\\}`, "g");
    html = html.replace(rawPattern, () => String(value ?? ""));
    html = html.replace(escPattern, () => escapeHtml(value ?? ""));
  }
  return html;
}

export function sendPage(res, cfg, name, vars, status = 200) {
  const html = renderTemplate(name, vars);
  sendHtml(res, status, html, securityHeaders(cfg));
}

export function sendErrorPage(res, cfg, status, title, message) {
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} — Catalyst 2026 live</title><meta name="color-scheme" content="dark">
<link rel="stylesheet" href="/forms.css"></head>
<body><header class="top"><div class="brand"><span class="dot"></span> Catalyst 2026 · Live code time</div>
<a href="/live">← Live board</a></header>
<div class="wrap"><main class="card"><div class="eyebrow">${status}</div>
<h1>${escapeHtml(title)}</h1><p class="lead">${escapeHtml(message)}</p>
<p><a class="btn primary" href="/live">Back to the live board</a></p></main></div></body></html>`;
  sendHtml(res, status, html, securityHeaders(cfg));
}

export function fmtLocal(ms, timeZone) {
  if (ms === null || ms === undefined || !Number.isFinite(Number(ms))) return "—";
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hour12: false,
    }).format(new Date(Number(ms))).replace(",", "");
  } catch {
    return new Date(Number(ms)).toISOString();
  }
}

export function fmtDuration(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  if (s === 0) return "0m";
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m`;
  if (m > 0) return `${m}m ${s % 60}s`;
  return `${s % 60}s`;
}

export function cleanDisplayName(value) {
  const name = String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, "").replace(/\s+/g, " ").trim();
  if (!name) return { ok: false, error: "Display name is required." };
  if (name.length > 40) return { ok: false, error: "Display name must be 40 characters or fewer." };
  return { ok: true, value: name };
}

export function cleanTeamName(value) {
  const name = String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, "").replace(/\s+/g, " ").trim();
  if (!name) return { ok: false, error: "Team name is empty." };
  if (name.length > 40) return { ok: false, error: "Team name must be 40 characters or fewer." };
  return { ok: true, value: name };
}

export function cleanUsername(value) {
  const username = String(value ?? "").trim().replace(/^@+/, "");
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(username)) {
    return { ok: false, error: "WakaTime username: start with a letter or number; up to 64 letters, numbers, dot, dash or underscore." };
  }
  return { ok: true, value: username };
}

function teamOptions(teams, selectedId) {
  const selected = Number(selectedId) || 0;
  return teams
    .map(
      (t) =>
        `<option value="${escapeHtml(t.id)}"${Number(t.id) === selected ? " selected" : ""}>${escapeHtml(t.name)}</option>`,
    )
    .join("");
}

function usernameField(user) {
  const username = String(user.wakatime_username || "");
  const verified = Boolean(user.username_verified);
  if (verified && username) {
    return `<label>WakaTime username
      <span class="hint">Connected as @${escapeHtml(username)} (verified from WakaTime).</span>
      <input name="wakatime_username" value="${escapeHtml(username)}" readonly>
    </label>`;
  }
  return `<label>WakaTime username
    <span class="hint">Your public WakaTime username (used to recognize you and for admin access). Letters, numbers, dot, dash, underscore.</span>
    <input name="wakatime_username" value="${escapeHtml(username)}" maxlength="64" required pattern="[A-Za-z0-9][A-Za-z0-9_.\\-]{0,63}" autocomplete="off">
  </label>`;
}

export function renderWelcome(res, cfg, { user, teams, csrf, error = "", values = {} }, status = 200) {
  const displayName = values.display_name !== undefined ? values.display_name : user.display_name || "";
  const teamName = values.team_name || "";
  const errorBlock = error ? `<div class="msg err" role="alert">${escapeHtml(error)}</div>` : "";
  sendPage(res, cfg, "welcome.html", {
    csrf,
    display_name: displayName,
    team_name: teamName,
    team_options: teamOptions(teams, values.team_id),
    username_field: usernameField(user),
    error_block: errorBlock,
  }, status);
}

export function renderMe(res, cfg, { user, teams, csrf, admin = false, flash = "", error = "" }, status = 200) {
  const messages = [];
  if (flash === "saved") messages.push('<div class="msg ok" role="status">Settings saved.</div>');
  if (flash === "username") messages.push('<div class="msg ok" role="status">Username saved.</div>');
  if (error) messages.push(`<div class="msg err" role="alert">${escapeHtml(error)}</div>`);
  const footerLinks = [
    admin ? '<a href="/admin">Admin →</a>' : "",
    '<a href="https://catalyst-2026-320.netlify.app/">Main Catalyst board</a>',
    '<a href="https://catalyst-2026-320.netlify.app/join.html">Join the room</a>',
  ]
    .filter(Boolean)
    .join(" · ");
  sendPage(res, cfg, "me.html", {
    csrf,
    display_name: user.display_name || "",
    team_options: teamOptions(teams, user.team_id),
    username_field: usernameField(user),
    show_project_checked: user.show_project ? "checked" : "",
    opted_out_checked: user.opted_out ? "checked" : "",
    flash: messages.join(""),
    error_block: "",
    footer_links: footerLinks,
  }, status);
}

/**
 * Admin page renderer. Kept as one function so every table reads the same DB
 * snapshot and every form carries the CSRF token.
 */
export function renderAdminPage(db, res, cfg, { adminUser, csrf, flash = "", error = "" }) {
  const tz = cfg.event.timezone;
  const messages = [];
  if (flash) messages.push(`<div class="msg ok" role="status">${escapeHtml(flash)}</div>`);
  if (error) messages.push(`<div class="msg err" role="alert">${escapeHtml(error)}</div>`);

  const users = all(
    db,
    `SELECT u.*, t.name AS team_name, s.total_seconds, s.editors_json, s.heartbeat_time,
            a.last_sync_at, a.last_sync_ok_at, a.last_error, a.needs_reconnect, a.stale,
            a.expires_at
       FROM users u
       LEFT JOIN teams t ON t.id = u.team_id AND t.deleted_at IS NULL
       LEFT JOIN user_stats s ON s.user_id = u.id
       LEFT JOIN wakatime_accounts a ON a.user_id = u.id
      ORDER BY COALESCE(s.total_seconds, 0) DESC, u.id ASC`,
  );
  const teams = all(db, "SELECT * FROM teams WHERE deleted_at IS NULL ORDER BY name COLLATE NOCASE ASC");
  const accountCount = users.filter((u) => u.last_sync_at !== null && u.last_sync_at !== undefined || u.expires_at !== null).length;
  const needsReconnect = users.filter((u) => u.needs_reconnect).length;
  const staleCount = users.filter((u) => u.stale).length;
  const errorRows = all(
    db,
    `SELECT u.id, u.display_name, u.wakatime_username, a.needs_reconnect, a.stale, a.last_error,
            a.last_sync_at, a.last_sync_ok_at
       FROM users u JOIN wakatime_accounts a ON a.user_id = u.id
      WHERE a.needs_reconnect = 1 OR (a.last_error IS NOT NULL AND a.last_error != '')
      ORDER BY a.needs_reconnect DESC, u.id ASC`,
  );

  const summary = [
    ["Participants", users.length],
    ["Active teams", teams.length],
    ["Connected accounts", accountCount],
    ["Needs reconnect", needsReconnect],
    ["Stale sync", staleCount],
  ]
    .map(([label, value]) => `<div class="stat"><div class="v">${escapeHtml(value)}</div><div class="l">${escapeHtml(label)}</div></div>`)
    .join("");

  let errorHtml = "";
  if (!errorRows.length) {
    errorHtml = '<div class="empty">No sync or token errors. Every connected account is healthy.</div>';
  } else {
    errorHtml =
      '<table class="data"><thead><tr><th>Participant</th><th>State</th><th>Last error</th><th>Last sync</th><th>Last good sync</th></tr></thead><tbody>' +
      errorRows
        .map((r) => {
          const name = escapeHtml(r.display_name || r.wakatime_username || `User ${r.id}`);
          const uname = r.wakatime_username ? ` <span class="muted">@${escapeHtml(r.wakatime_username)}</span>` : "";
          const state = r.needs_reconnect
            ? '<span class="pill bad">needs reconnect</span>'
            : '<span class="pill warn">stale</span>';
          return `<tr><td>${name}${uname}</td><td>${state}</td><td class="err">${escapeHtml(r.last_error || "")}</td>` +
            `<td class="nowrap">${escapeHtml(fmtLocal(r.last_sync_at, tz))}</td>` +
            `<td class="nowrap">${escapeHtml(fmtLocal(r.last_sync_ok_at, tz))}</td></tr>`;
        })
        .join("") +
      "</tbody></table>";
  }

  const memberCounts = new Map(
    all(db, "SELECT team_id, COUNT(*) AS n FROM users WHERE team_id IS NOT NULL GROUP BY team_id").map((r) => [r.team_id, r.n]),
  );
  let teamHtml = "";
  if (!teams.length) {
    teamHtml = '<div class="empty">No teams yet. Participants create them on /welcome or /me.</div>';
  } else {
    teamHtml =
      '<table class="data"><thead><tr><th>Team</th><th class="num">Members</th><th>Created</th><th>Rename</th><th>Merge into</th><th>Delete</th></tr></thead><tbody>' +
      teams
        .map((t) => {
          const renameForm =
            `<form method="post" action="/admin/teams/${t.id}/rename" class="inline-form">` +
            `<input type="hidden" name="_csrf" value="${escapeHtml(csrf)}">` +
            `<input name="name" value="${escapeHtml(t.name)}" maxlength="40" required aria-label="New name for ${escapeHtml(t.name)}">` +
            '<button class="btn sm" type="submit">Rename</button></form>';
          const others = teams.filter((o) => o.id !== t.id);
          const mergeForm = others.length
            ? `<form method="post" action="/admin/teams/merge" class="inline-form">` +
              `<input type="hidden" name="_csrf" value="${escapeHtml(csrf)}">` +
              `<input type="hidden" name="source_id" value="${t.id}">` +
              `<select name="target_id" required aria-label="Merge ${escapeHtml(t.name)} into">` +
              '<option value="">— target team —</option>' +
              others.map((o) => `<option value="${o.id}">${escapeHtml(o.name)}</option>`).join("") +
              "</select>" +
              '<button class="btn sm" type="submit">Merge</button></form>'
            : '<span class="muted">—</span>';
          const deleteForm =
            `<form method="post" action="/admin/teams/${t.id}/delete" class="inline-form">` +
            `<input type="hidden" name="_csrf" value="${escapeHtml(csrf)}">` +
            '<button class="btn sm danger" type="submit">Delete</button></form>';
          return `<tr><td><b>${escapeHtml(t.name)}</b></td><td class="num">${escapeHtml(memberCounts.get(t.id) || 0)}</td>` +
            `<td class="nowrap">${escapeHtml(fmtLocal(Date.parse(t.created_at), tz))}</td>` +
            `<td>${renameForm}</td><td>${mergeForm}</td><td>${deleteForm}</td></tr>`;
        })
        .join("") +
      "</tbody></table>";
  }

  const userRows =
    users.length === 0
      ? '<div class="empty">No participants have connected WakaTime yet.</div>'
      : '<table class="data"><thead><tr><th>Participant</th><th>Team</th><th class="num">Code time</th><th>Status</th><th>Last sync</th><th>Visibility</th></tr></thead><tbody>' +
        users
          .map((u) => {
            const name = escapeHtml(u.display_name || "—");
            const uname = u.wakatime_username
              ? `<div class="muted">@${escapeHtml(u.wakatime_username)}${u.username_verified ? " · verified" : " · entered"}</div>`
              : '<div class="muted">no username yet</div>';
            const pills = [];
            if (u.needs_reconnect) pills.push('<span class="pill bad">needs reconnect</span>');
            else if (u.stale) pills.push('<span class="pill warn">stale</span>');
            else if (u.last_sync_at) pills.push('<span class="pill ok">synced</span>');
            else pills.push('<span class="pill mut">not synced</span>');
            if (u.opted_out) pills.push('<span class="pill mut">opted out</span>');
            if (u.hidden_by_admin) pills.push('<span class="pill bad">hidden by admin</span>');
            const err = u.last_error ? `<div class="err">${escapeHtml(u.last_error)}</div>` : "";
            const toggleValue = u.hidden_by_admin ? "0" : "1";
            const toggleLabel = u.hidden_by_admin ? "Unhide" : "Hide";
            const hideForm =
              `<form method="post" action="/admin/users/${u.id}/hide" class="inline-form">` +
              `<input type="hidden" name="_csrf" value="${escapeHtml(csrf)}">` +
              `<input type="hidden" name="hidden" value="${toggleValue}">` +
              `<button class="btn sm" type="submit">${toggleLabel}</button></form>`;
            return `<tr><td>${name}${uname}</td><td>${escapeHtml(u.team_name || "—")}</td>` +
              `<td class="num">${escapeHtml(fmtDuration(u.total_seconds))}</td>` +
              `<td>${pills.join(" ")}${err}</td>` +
              `<td class="nowrap">${escapeHtml(fmtLocal(u.last_sync_at, tz))}</td>` +
              `<td>${hideForm}</td></tr>`;
          })
          .join("") +
        "</tbody></table>";

  sendPage(res, cfg, "admin.html", {
    admin_name: adminUser.display_name || adminUser.wakatime_username || `User ${adminUser.id}`,
    admin_username_suffix: adminUser.wakatime_username ? ` (@${adminUser.wakatime_username})` : "",
    flash: messages.join(""),
    summary,
    error_count: errorRows.length,
    error_rows: errorHtml,
    team_count: teams.length,
    team_rows: teamHtml,
    user_count: users.length,
    user_rows: userRows,
    timezone: tz,
  });
}
