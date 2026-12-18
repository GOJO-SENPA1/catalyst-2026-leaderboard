/**
 * Pure scoring/aggregation for WakaTime durations and heartbeats, plus the
 * public snapshot builder. No network or clock access except parameters.
 *
 * Event-window scoring: each duration is clipped to the event window before
 * summing, so pre-event and post-event minutes never count.
 */
import { all } from "./db.mjs";

const NON_CODING_CATEGORIES = new Set(["browsing", "communicating", "researching", "learning", "notes"]);

export function normalizeEditor(name) {
  const cleaned = String(name || "").trim();
  return cleaned || "Unknown editor";
}

/** Seconds of a WakaTime duration item that overlap [windowStartMs, windowEndMs). */
export function clipDurationSeconds(item, windowStartMs, windowEndMs) {
  if (!item || typeof item !== "object") return 0;
  const startSec = Number(item.time);
  let durationSec = Number(item.duration);
  if (!Number.isFinite(startSec) || !Number.isFinite(durationSec) || durationSec <= 0) return 0;
  // WakaTime returns time as epoch seconds; tolerate milliseconds just in case.
  const startMs = startSec > 1e12 ? startSec : startSec * 1000;
  const endMs = startMs + durationSec * 1000;
  const overlapMs = Math.min(endMs, windowEndMs) - Math.max(startMs, windowStartMs);
  return overlapMs > 0 ? overlapMs / 1000 : 0;
}

/**
 * Aggregate durations fetched with slice_by=editor across the event dates.
 * Returns clipped total seconds, per-editor totals, and the most recent editor.
 */
export function aggregateDurations(items, { windowStartMs, windowEndMs }) {
  const editorTotals = new Map();
  let totalSeconds = 0;
  let latestEditor = null;
  let latestEditorEnd = null;
  let durationCount = 0;

  for (const item of Array.isArray(items) ? items : []) {
    if (!item || typeof item !== "object") continue;
    const startSec = Number(item.time);
    const durationSec = Number(item.duration);
    if (!Number.isFinite(startSec) || !Number.isFinite(durationSec) || durationSec <= 0) continue;
    const startMs = startSec > 1e12 ? startSec : startSec * 1000;
    const endMs = startMs + durationSec * 1000;
    const editor = normalizeEditor(item.editor);

    if (latestEditorEnd === null || endMs > latestEditorEnd) {
      latestEditorEnd = endMs;
      latestEditor = editor;
    }

    const overlap = clipDurationSeconds(item, windowStartMs, windowEndMs);
    if (overlap <= 0) continue;
    durationCount += 1;
    totalSeconds += overlap;
    editorTotals.set(editor, (editorTotals.get(editor) || 0) + overlap);
  }

  const editors = Array.from(editorTotals.entries())
    .map(([name, seconds]) => ({ name, seconds: Math.round(seconds * 100) / 100 }))
    .sort((a, b) => b.seconds - a.seconds || a.name.localeCompare(b.name));

  return {
    totalSeconds: Math.round(totalSeconds * 100) / 100,
    editors,
    latestEditor,
    latestEditorEnd: latestEditorEnd === null ? null : Math.round(latestEditorEnd),
    durationCount,
  };
}

/**
 * Pick the latest coding heartbeat. Non-coding categories (browsing, notes,
 * etc.) do not make someone "now coding".
 */
export function summarizeHeartbeats(heartbeats) {
  let latest = null;
  for (const hb of Array.isArray(heartbeats) ? heartbeats : []) {
    if (!hb || typeof hb !== "object") continue;
    const time = Number(hb.time);
    if (!Number.isFinite(time) || time <= 0) continue;
    const category = String(hb.category || "").trim().toLowerCase();
    if (category && NON_CODING_CATEGORIES.has(category)) continue;
    if (!latest || time > latest.time) {
      latest = {
        time,
        project: hb.project ? String(hb.project) : null,
        language: hb.language ? String(hb.language) : null,
        category: hb.category ? String(hb.category) : null,
      };
    }
  }
  return latest;
}

function parseEditors(json) {
  try {
    const arr = JSON.parse(json || "[]");
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((e) => e && typeof e.name === "string" && Number.isFinite(Number(e.seconds)))
      .map((e) => ({ name: e.name, seconds: Number(e.seconds) }))
      .sort((a, b) => b.seconds - a.seconds || a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

function publicName(row) {
  const display = String(row.display_name || "").trim();
  if (display) return display;
  const username = String(row.wakatime_username || "").trim();
  return username || "Participant";
}

function roundSeconds(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n) : 0;
}

/**
 * Build the public snapshot from the database. Opted-out and admin-hidden
 * users are excluded from individuals, teams (totals, counts, contributors),
 * the Now coding list and editor breakdowns.
 */
export function buildSnapshot(db, cfg, nowMs = Date.now()) {
  const rows = all(
    db,
    `SELECT u.id, u.public_id, u.wakatime_username, u.display_name, u.team_id,
            u.opted_out, u.hidden_by_admin, u.show_project,
            t.name AS team_name,
            s.total_seconds, s.editors_json, s.latest_editor, s.latest_editor_end,
            s.heartbeat_time, s.heartbeat_project, s.heartbeat_language,
            s.heartbeat_category, s.last_good_at,
            a.user_id AS account_user_id, a.needs_reconnect, a.stale, a.last_sync_ok_at
       FROM users u
       LEFT JOIN teams t ON t.id = u.team_id AND t.deleted_at IS NULL
       LEFT JOIN user_stats s ON s.user_id = u.id
       LEFT JOIN wakatime_accounts a ON a.user_id = u.id`,
  );

  const onlineWindowMs = cfg.sync.onlineWindowMs;
  const individuals = [];
  const teams = new Map();

  for (const row of rows) {
    if (row.opted_out || row.hidden_by_admin) continue;
    if (!row.account_user_id && !row.last_good_at && !row.total_seconds) continue;
    const name = publicName(row);
    const totalSeconds = roundSeconds(row.total_seconds);
    const editors = parseEditors(row.editors_json).map((e) => ({
      name: e.name,
      seconds: roundSeconds(e.seconds),
    }));
    const heartbeatMs = Number.isFinite(Number(row.heartbeat_time)) ? Number(row.heartbeat_time) * 1000 : null;
    const active = Boolean(heartbeatMs && nowMs - heartbeatMs <= onlineWindowMs && heartbeatMs <= nowMs + 60_000);
    const currentEditor = row.latest_editor || null;
    const project = row.show_project ? row.heartbeat_project || null : null;

    const person = {
      id: row.public_id,
      name,
      team: row.team_name || null,
      seconds: totalSeconds,
      editors,
      active,
      current_editor: currentEditor,
      language: row.heartbeat_language || null,
      project,
      last_heartbeat_at: heartbeatMs ? new Date(heartbeatMs).toISOString() : null,
    };
    individuals.push(person);

    if (row.team_id && row.team_name) {
      let team = teams.get(row.team_id);
      if (!team) {
        team = {
          name: row.team_name,
          seconds: 0,
          member_count: 0,
          active_count: 0,
          top: null,
          editors: new Map(),
        };
        teams.set(row.team_id, team);
      }
      team.seconds += totalSeconds;
      team.member_count += 1;
      if (active) team.active_count += 1;
      if (!team.top || totalSeconds > team.top.seconds) {
        team.top = { name, seconds: totalSeconds };
      }
      for (const e of editors) {
        team.editors.set(e.name, (team.editors.get(e.name) || 0) + e.seconds);
      }
    }
  }

  individuals.sort(
    (a, b) => b.seconds - a.seconds || a.name.localeCompare(b.name, "en") || a.id.localeCompare(b.id),
  );
  individuals.forEach((p, i) => {
    p.rank = i + 1;
  });

  const teamList = Array.from(teams.values())
    .map((t) => ({
      rank: 0,
      name: t.name,
      seconds: t.seconds,
      member_count: t.member_count,
      active_count: t.active_count,
      top: t.top && t.top.seconds > 0 ? t.top : null,
      editors: Array.from(t.editors.entries())
        .map(([name, seconds]) => ({ name, seconds: Math.round(seconds) }))
        .sort((a, b) => b.seconds - a.seconds || a.name.localeCompare(b.name)),
    }))
    .sort((a, b) => b.seconds - a.seconds || a.name.localeCompare(b.name, "en"));
  teamList.forEach((t, i) => {
    t.rank = i + 1;
  });

  return {
    generated_at: new Date(nowMs).toISOString(),
    event: {
      name: cfg.event.name,
      timezone: cfg.event.timezone,
      window_start: cfg.event.windowStart,
      window_end: cfg.event.windowEnd,
    },
    counts: {
      participants: individuals.length,
      active: individuals.filter((p) => p.active).length,
      teams: teamList.length,
    },
    individuals,
    teams: teamList,
  };
}
