/**
 * Demo/mock mode: seeds deterministic fake participants so the board can be
 * developed and shown without WakaTime credentials. Disabled in production.
 */
import { get, run, all } from "./db.mjs";
import { publicId } from "./crypto.mjs";

const MOCK_TEAMS = [
  "Alpha Bits",
  "Birat Builders",
  "Koshi Coders",
  "Null Pointers",
  "Himalayan Hackers",
  "Yeti Coders",
];

const MOCK_USERS = [
  { name: "Aarav Sharma", username: "aarav_codes", team: 1, total: 43_200, editors: { "VS Code": 30_000, Neovim: 9_000, Cursor: 4_200 }, active: 20, project: "catalyst-dashboard", language: "TypeScript" },
  { name: "Sita Rai", username: "sita_builds", team: 1, total: 39_600, editors: { "VS Code": 26_000, Zed: 10_000, Vim: 3_600 }, active: 90, project: "alpha-bits-ml", language: "Python" },
  { name: "Bibek Thapa", username: "bibek_dev", team: 2, total: 37_800, editors: { "JetBrains": 22_000, "VS Code": 15_800 }, active: 0, project: "koshi-tracker", language: "Kotlin" },
  { name: "Anisha Gurung", username: "anisha_g", team: 2, total: 35_100, editors: { "VS Code": 20_100, Neovim: 15_000 }, active: 260, project: "catalyst-api", language: "Go" },
  { name: "Rohan Karki", username: "rohan_k", team: 3, total: 31_500, editors: { "VS Code": 18_000, Cursor: 13_500 }, active: 1800, project: "null-pointers-app", language: "JavaScript" },
  { name: "Puja Limbu", username: "puja_code", team: 3, total: 28_400, editors: { Zed: 16_400, "VS Code": 12_000 }, active: 7200, project: "koshi-ui", language: "Rust" },
  { name: "Kiran Bhattarai", username: "kiran_hacks", team: 4, total: 25_200, editors: { Neovim: 20_000, Vim: 5_200 }, active: 0, project: "himalaya-map", language: "C" },
  { name: "Maya Tamang", username: "maya_t", team: 4, total: 22_900, editors: { "VS Code": 14_900, JetBrains: 8_000 }, active: 30, project: "yeti-scheduler", language: "Python" },
  { name: "Dipesh Rai", username: "dipesh_dev", team: 5, total: 19_300, editors: { "VS Code": 12_000, Cursor: 7_300 }, active: 0, project: "hackers-web", language: "TypeScript" },
  { name: "Sneha Shrestha", username: "sneha_s", team: 5, total: 16_800, editors: { "VS Code": 9_800, Zed: 7_000 }, active: 0, project: "catalyst-bot", language: "Python" },
  { name: "Nabin Adhikari", username: "nabin_a", team: 6, total: 13_700, editors: { Vim: 8_700, "VS Code": 5_000 }, active: 0, project: "yeti-cli", language: "Go" },
  { name: "Riya Magar", username: "riya_m", team: 6, total: 11_200, editors: { "VS Code": 11_200 }, active: 0, project: "solo-notes", language: "JavaScript" },
];

export function seedMock(db, nowMs = Date.now()) {
  const existing = get(db, "SELECT COUNT(*) AS n FROM users");
  if (existing && existing.n > 0) return false;
  const nowIso = new Date(nowMs).toISOString();
  db.exec("BEGIN IMMEDIATE");
  try {
    const teamIds = [];
    for (const name of MOCK_TEAMS) {
      const r = run(db, "INSERT INTO teams (name, created_at) VALUES (?, ?)", name, nowIso);
      teamIds.push(r.lastInsertRowid);
    }
    for (const u of MOCK_USERS) {
      const r = run(
        db,
        `INSERT INTO users (public_id, wakatime_username, username_verified, display_name,
                            team_id, show_project, created_at, updated_at)
         VALUES (?, ?, 1, ?, ?, ?, ?, ?)`,
        publicId(),
        u.username,
        u.name,
        teamIds[u.team - 1] || null,
        u.team === 4 ? 1 : 1,
        nowIso,
        nowIso,
      );
      const editors = Object.entries(u.editors)
        .map(([name, seconds]) => ({ name, seconds }))
        .sort((a, b) => b.seconds - a.seconds);
      const latestEditor = editors[0]?.name || null;
      const hbSec = u.active > 0 ? nowMs / 1000 - u.active : nowMs / 1000 - 9100;
      run(
        db,
        `INSERT INTO user_stats (user_id, total_seconds, editors_json, latest_editor,
                                 latest_editor_end, heartbeat_time, heartbeat_project,
                                 heartbeat_language, heartbeat_category, last_good_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'coding', ?, ?)`,
        r.lastInsertRowid,
        u.total,
        JSON.stringify(editors),
        latestEditor,
        (u.active > 0 ? hbSec : hbSec) + 120,
        hbSec,
        u.project,
        u.language,
        nowMs,
        nowIso,
      );
    }
    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* ignore */
    }
    throw err;
  }
  return true;
}

/**
 * Keep two demo participants "now coding" and rotate a third once, so the
 * Now coding strip stays alive in a demo. Only heartbeat times change; time
 * totals never tick.
 */
export function startMockHeartbeats(db, {}, onChange = () => {}) {
  const timer = setInterval(() => {
    const nowSec = Date.now() / 1000;
    const rows = all(db, "SELECT user_id, heartbeat_time FROM user_stats ORDER BY user_id LIMIT 4");
    rows.forEach((row, index) => {
      if (index === 0 || index === 1) {
        run(db, "UPDATE user_stats SET heartbeat_time = ? WHERE user_id = ?", nowSec - 25 - index * 10, row.user_id);
      }
    });
    onChange();
  }, 30_000);
  if (timer.unref) timer.unref();
  return timer;
}
