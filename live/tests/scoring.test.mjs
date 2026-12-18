import test from "node:test";
import assert from "node:assert/strict";
import {
  clipDurationSeconds,
  aggregateDurations,
  summarizeHeartbeats,
  buildSnapshot,
} from "../src/scoring.mjs";
import { openDb, run, get } from "../src/db.mjs";
import { makeCfg, TEST_NOW } from "./helpers.mjs";

const WIN_START = Date.parse("2026-12-19T09:00:00+05:45");
const WIN_END = Date.parse("2026-12-20T09:00:00+05:45");
const sec = (iso) => Date.parse(iso) / 1000;

function dur(startIso, seconds, editor) {
  return { time: sec(startIso), duration: seconds, editor };
}

test("clipDurationSeconds clips before, inside, spanning and after the window", () => {
  // Before the window entirely
  assert.equal(
    clipDurationSeconds({ time: sec("2026-12-19T07:30:00+05:45"), duration: 3600 }, WIN_START, WIN_END),
    0,
  );
  // Starts before, ends inside: clips to 30 min
  assert.equal(
    clipDurationSeconds({ time: sec("2026-12-19T08:30:00+05:45"), duration: 3600 }, WIN_START, WIN_END),
    1800,
  );
  // Starts inside, ends after: clips to end
  assert.equal(
    clipDurationSeconds({ time: sec("2026-12-20T08:30:00+05:45"), duration: 3600 }, WIN_START, WIN_END),
    1800,
  );
  // Entirely inside
  assert.equal(
    clipDurationSeconds({ time: sec("2026-12-19T12:00:00+05:45"), duration: 1200 }, WIN_START, WIN_END),
    1200,
  );
  // Entirely after
  assert.equal(
    clipDurationSeconds({ time: sec("2026-12-20T09:30:00+05:45"), duration: 1800 }, WIN_START, WIN_END),
    0,
  );
  assert.equal(clipDurationSeconds({ time: "x", duration: 10 }, WIN_START, WIN_END), 0);
  assert.equal(clipDurationSeconds({ time: sec("2026-12-19T12:00:00+05:45"), duration: -5 }, WIN_START, WIN_END), 0);
});

test("aggregateDurations clips to the event window and groups by editor", () => {
  const items = [
    dur("2026-12-19T08:30:00+05:45", 3600, "VS Code"), // 30m before, 30m in-window
    dur("2026-12-19T10:00:00+05:45", 5400, "VS Code"),
    dur("2026-12-19T12:00:00+05:45", 900, "Neovim"),
    dur("2026-12-20T08:00:00+05:45", 7200, "Zed"), // 1h in-window then clipped
    dur("2026-12-20T09:30:00+05:45", 6000, "Vim"), // after window
    { time: sec("2026-12-19T13:00:00+05:45"), duration: 100 }, // missing editor -> Unknown editor
  ];
  const result = aggregateDurations(items, { windowStartMs: WIN_START, windowEndMs: WIN_END });
  assert.equal(result.totalSeconds, 1800 + 5400 + 900 + 3600 + 100);
  assert.deepEqual(result.editors, [
    { name: "VS Code", seconds: 7200 },
    { name: "Zed", seconds: 3600 },
    { name: "Neovim", seconds: 900 },
    { name: "Unknown editor", seconds: 100 },
  ]);
  // Latest editor by end time across all items includes post-window durations.
  assert.equal(result.latestEditor, "Vim");
  assert.equal(result.durationCount, 5);
});

test("summarizeHeartbeats ignores non-coding categories and picks the latest coding one", () => {
  const hbs = [
    { time: 1000, category: "coding", project: "p1", language: "Go" },
    { time: 1100, category: "browsing", project: "web", language: "HTML" },
    { time: 1050, category: "debugging", project: "p2", language: "Python" },
    { time: 1200, category: "communicating", project: "chat", language: null },
    { time: 900, category: "notes", project: "notes", language: "Markdown" },
  ];
  const latest = summarizeHeartbeats(hbs);
  assert.equal(latest.time, 1050);
  assert.equal(latest.category, "debugging");
  assert.equal(latest.project, "p2");
  assert.equal(latest.language, "Python");
  assert.equal(summarizeHeartbeats([{ time: 50, category: "browsing" }]), null);
  assert.equal(summarizeHeartbeats([]), null);
});

function seed(db) {
  const now = "2026-12-19T06:00:00.000Z";
  const t1 = run(db, "INSERT INTO teams (name, created_at) VALUES (?, ?)", "Alpha Bits", now).lastInsertRowid;
  const t2 = run(db, "INSERT INTO teams (name, created_at) VALUES (?, ?)", "Birat Builders", now).lastInsertRowid;
  const mk = (pid, name, username, team, opts = {}) =>
    run(
      db,
      `INSERT INTO users (public_id, wakatime_username, username_verified, display_name, team_id,
                          opted_out, hidden_by_admin, show_project, created_at, updated_at)
       VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
      pid,
      username,
      name,
      team,
      opts.opted_out || 0,
      opts.hidden || 0,
      opts.show_project || 0,
      now,
      now,
    ).lastInsertRowid;
  const mkv = (uid, total, editors, hb, opts = {}) =>
    run(
      db,
      `INSERT INTO user_stats (user_id, total_seconds, editors_json, latest_editor, latest_editor_end,
                               heartbeat_time, heartbeat_project, heartbeat_language, heartbeat_category,
                               last_good_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      uid,
      total,
      JSON.stringify(editors),
      opts.latest_editor ?? (editors[0] ? editors[0].name : null),
      (hb ?? 0) + 120,
      hb,
      opts.project || "proj",
      opts.language || "Python",
      "coding",
      TEST_NOW,
      now,
    );
  const mkacc = (uid) =>
    run(
      db,
      `INSERT INTO wakatime_accounts (user_id, access_token_enc, refresh_token_enc, scopes, token_type,
                                      expires_at, last_sync_at, last_sync_ok_at, updated_at)
       VALUES (?, 'enc', 'enc', 'read_summaries read_heartbeats', 'Bearer', ?, ?, ?, ?)`,
      uid,
      TEST_NOW + 3600000,
      TEST_NOW,
      TEST_NOW,
      now,
    );

  const a = mk("p_a", "Alice", "alice", t1, { show_project: 1 });
  mkv(a, 3600, [{ name: "VS Code", seconds: 3600 }], TEST_NOW / 1000 - 60, { project: "secret-proj" });
  mkacc(a);
  const b = mk("p_b", "Bob", "bob", t1);
  mkv(b, 7200, [{ name: "VS Code", seconds: 5000 }, { name: "Neovim", seconds: 2200 }], TEST_NOW / 1000 - 3600);
  mkacc(b);
  const c = mk("p_c", "Cara", "cara", t2);
  mkv(c, 1800, [{ name: "Zed", seconds: 1800 }], TEST_NOW / 1000 - 30);
  mkacc(c);
  const hidden = mk("p_h", "Hidden", "hidden", t2, { opted_out: 1 });
  mkv(hidden, 99999, [{ name: "VS Code", seconds: 99999 }], TEST_NOW / 1000 - 10);
  mkacc(hidden);
  const adminHidden = mk("p_x", "AdminHidden", "adminhidden", t2, { hidden: 1 });
  mkv(adminHidden, 88888, [{ name: "VS Code", seconds: 88888 }], TEST_NOW / 1000 - 10);
  mkacc(adminHidden);
  return { t1, t2, a, b, c };
}

test("buildSnapshot: ranking, teams, active, privacy and project gating", () => {
  const cfg = makeCfg();
  const db = openDb(":memory:");
  seed(db);
  const snap = buildSnapshot(db, cfg, TEST_NOW);
  // Hidden/opted-out users never appear.
  assert.deepEqual(snap.individuals.map((p) => p.name), ["Bob", "Alice", "Cara"]);
  assert.deepEqual(snap.individuals.map((p) => p.rank), [1, 2, 3]);
  assert.deepEqual(snap.individuals.map((p) => p.seconds), [7200, 3600, 1800]);

  const [bob, alice, cara] = snap.individuals;
  assert.equal(bob.team, "Alpha Bits");
  assert.equal(bob.active, false);
  assert.equal(cara.active, true);
  assert.equal(alice.active, true);
  // show_project gates the project name.
  assert.equal(alice.project, "secret-proj");
  assert.equal(bob.project, null);
  // language and editor pass through.
  assert.equal(alice.current_editor, "VS Code");
  assert.equal(cara.current_editor, "Zed");
  assert.equal(cara.language, "Python");

  // Team totals exclude opted-out/admin-hidden users.
  assert.deepEqual(snap.teams.map((t) => t.name), ["Alpha Bits", "Birat Builders"]);
  const alpha = snap.teams[0];
  assert.equal(alpha.seconds, 10800);
  assert.equal(alpha.member_count, 2);
  assert.equal(alpha.active_count, 1);
  assert.deepEqual(alpha.top, { name: "Bob", seconds: 7200 });
  assert.deepEqual(alpha.editors, [
    { name: "VS Code", seconds: 8600 },
    { name: "Neovim", seconds: 2200 },
  ]);
  const birat = snap.teams[1];
  assert.equal(birat.seconds, 1800);
  assert.equal(birat.member_count, 1);
  assert.equal(birat.active_count, 1);

  assert.equal(snap.counts.participants, 3);
  assert.equal(snap.counts.active, 2);
  assert.equal(snap.counts.teams, 2);
  assert.equal(snap.event.timezone, "Asia/Kathmandu");

  // Stable on recompute (same data, different now -> same totals/order).
  const snap2 = buildSnapshot(db, cfg, TEST_NOW + 1000);
  assert.deepEqual(snap2.individuals, snap.individuals);
  assert.deepEqual(snap2.teams, snap.teams);

  // Active decays after the 5-minute window (all three heartbeats are older by then).
  const later = buildSnapshot(db, cfg, TEST_NOW + 6 * 60 * 1000);
  assert.equal(later.individuals.find((p) => p.name === "Alice").active, false);
  assert.equal(later.counts.active, 0);
  db.close();
});

test("buildSnapshot active window is 5 minutes and missing account data is skipped", () => {
  const cfg = makeCfg();
  const db = openDb(":memory:");
  const now = "2026-12-19T06:00:00.000Z";
  const uid = run(
    db,
    "INSERT INTO users (public_id, wakatime_username, username_verified, display_name, created_at, updated_at) VALUES (?,?,?,?,?,?)",
    "p_1", "u1", 1, "Within", now, now,
  ).lastInsertRowid;
  run(
    db,
    `INSERT INTO user_stats (user_id, total_seconds, editors_json, latest_editor, heartbeat_time, updated_at)
     VALUES (?, 60, '[]', 'Vim', ?, ?)`,
    uid, (TEST_NOW - 4 * 60 * 1000) / 1000, now,
  );
  run(
    db,
    `INSERT INTO wakatime_accounts (user_id, access_token_enc, updated_at) VALUES (?, 'x', ?)`,
    uid, now,
  );
  // User without account/stats should not appear.
  run(
    db,
    "INSERT INTO users (public_id, display_name, created_at, updated_at) VALUES ('p_2','Ghost',?,?)",
    now, now,
  );
  const snap = buildSnapshot(db, cfg, TEST_NOW);
  assert.equal(snap.individuals.length, 1);
  assert.equal(snap.individuals[0].active, true);
  const second = buildSnapshot(db, cfg, TEST_NOW + 2 * 60 * 1000);
  assert.equal(second.individuals[0].active, false);
  db.close();
});
