/**
 * Team roster sync from the main Catalyst leaderboard's public teams.json.
 *
 * The leaderboard publishes site/teams.json (team names only). Importing it
 * seeds/extends the live board's team picker while never deleting or renaming
 * teams participants already picked. Sources:
 *   TEAM_SEED_FILE  local JSON file (Docker image copies site/teams.json)
 *   TEAM_SEED_URL   HTTP(S) JSON URL (default site: .../teams.json)
 */
import fs from "node:fs";
import { get, run, nowIso } from "./db.mjs";

const MAX_NAME = 40;

export function cleanRosterName(raw) {
  return String(raw ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_NAME);
}

/** Accepts an array of strings, an array of {name|team}, or {teams:[...]}. */
export function parseTeamNames(data) {
  let arr = data;
  if (data && !Array.isArray(data) && typeof data === "object" && Array.isArray(data.teams)) {
    arr = data.teams;
  }
  if (!Array.isArray(arr)) return [];
  const names = [];
  for (const item of arr) {
    let raw = "";
    if (typeof item === "string") raw = item;
    else if (item && typeof item === "object") raw = item.name ?? item.team ?? "";
    const name = cleanRosterName(raw);
    if (name) names.push(name);
  }
  return names;
}

export function importTeamNames(db, names, { createdBy = null, nowMs = Date.now() } = {}) {
  let added = 0;
  let skipped = 0;
  const now = nowIso(nowMs);
  for (const raw of names || []) {
    const name = cleanRosterName(raw);
    if (!name) continue;
    const existing = get(db, "SELECT id FROM teams WHERE name = ? COLLATE NOCASE", name);
    const retired = get(db, "SELECT name FROM retired_team_names WHERE name = ? COLLATE NOCASE", name);
    if (existing || retired) {
      skipped += 1;
      continue;
    }
    run(
      db,
      "INSERT INTO teams (name, created_at, created_by_user_id) VALUES (?, ?, ?)",
      name,
      now,
      createdBy,
    );
    added += 1;
  }
  return { added, skipped };
}

export function syncRosterFile(db, file, logger = null) {
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    const result = importTeamNames(db, parseTeamNames(data));
    if (result.added > 0) logger?.log?.(`team roster file: added ${result.added} team(s) (${result.skipped} already present)`);
    return result;
  } catch (err) {
    logger?.warn?.(`team roster file skipped (${file}): ${err.message}`);
    return { added: 0, skipped: 0, error: err.message };
  }
}

export async function syncRosterUrl(db, url, { logger = null, fetchImpl = globalThis.fetch, timeoutMs = 10_000 } = {}) {
  try {
    const parsed = new URL(String(url));
    if (!["http:", "https:"].includes(parsed.protocol)) throw new Error("unsupported protocol");
    const res = await fetchImpl(parsed.toString(), {
      headers: { Accept: "application/json", "User-Agent": "catalyst-2026-live" },
      signal: AbortSignal.timeout(timeoutMs),
      cache: "no-store",
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const result = importTeamNames(db, parseTeamNames(data));
    if (result.added > 0) logger?.log?.(`team roster url: added ${result.added} team(s) (${result.skipped} already present)`);
    return result;
  } catch (err) {
    logger?.warn?.(`team roster url skipped (${url}): ${err.message}`);
    return { added: 0, skipped: 0, error: err.message };
  }
}
