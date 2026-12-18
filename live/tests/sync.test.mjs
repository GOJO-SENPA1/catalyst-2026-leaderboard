import test from "node:test";
import assert from "node:assert/strict";
import { openDb, run, get } from "../src/db.mjs";
import { makeCfg, startFakeWakaTime, quietLogger } from "./helpers.mjs";
import { WakaTimeClient } from "../src/wakatime.mjs";
import { SyncService } from "../src/sync.mjs";
import { saveAccountTokens, readAccountTokens } from "../src/auth.mjs";
import { buildSnapshot } from "../src/scoring.mjs";

const NOW_LATE = Date.parse("2026-12-20T08:45:00+05:45");
const sec = (iso) => Date.parse(iso) / 1000;

function mkUser(db, { username = "alice", display = "Alice", team = "Alpha Bits" } = {}) {
  const now = new Date(NOW_LATE).toISOString();
  let teamRow = get(db, "SELECT id FROM teams WHERE name = ?", team);
  if (!teamRow) {
    const r = run(db, "INSERT INTO teams (name, created_at) VALUES (?, ?)", team, now);
    teamRow = { id: r.lastInsertRowid };
  }
  const r = run(
    db,
    `INSERT INTO users (public_id, wakatime_username, username_verified, display_name, team_id, created_at, updated_at)
     VALUES (?, ?, 1, ?, ?, ?, ?)`,
    `pub_${username}`,
    username,
    display,
    teamRow.id,
    now,
    now,
  );
  return r.lastInsertRowid;
}

async function setup(extraEnv = {}) {
  const fake = await startFakeWakaTime();
  const cfg = makeCfg({
    ...fake.env,
    SYNC_FAILURE_BASE_MS: "1000",
    SYNC_FAILURE_MAX_MS: "8000",
    ...extraEnv,
  });
  const db = openDb(cfg.dbPath);
  let nowMs = NOW_LATE;
  const clock = () => nowMs;
  const wakatime = new WakaTimeClient(cfg, { sleep: async () => {} });
  const changes = [];
  const sync = new SyncService({
    db,
    cfg,
    wakatime,
    clock,
    logger: quietLogger(),
    onChange: () => changes.push(nowMs),
  });
  return {
    fake,
    cfg,
    db,
    wakatime,
    sync,
    changes,
    clock,
    get now() { return nowMs; },
    setNow(v) { nowMs = v; },
    async teardown() {
      sync.stop();
      db.close();
      await fake.close();
    },
  };
}

test("sync clips durations to the event window and stores heartbeat state", async () => {
  const t = await setup();
  try {
    const userId = mkUser(t.db);
    t.fake.registerAccess("acc-1", { id: "wt-1", username: "alice", display_name: "Alice" });
    t.fake.setDurations("acc-1", "2026-12-19", [
      { time: sec("2026-12-19T08:30:00+05:45"), duration: 3600, editor: "VS Code" }, // 1800s clipped
      { time: sec("2026-12-19T10:00:00+05:45"), duration: 3600, editor: "VS Code" },
      { time: sec("2026-12-19T23:00:00+05:45"), duration: 600, editor: "Neovim" },
    ]);
    t.fake.setDurations("acc-1", "2026-12-20", [
      { time: sec("2026-12-20T07:30:00+05:45"), duration: 3600, editor: "Neovim" },
    ]);
    t.fake.setHeartbeats("acc-1", "2026-12-20", [
      { time: sec("2026-12-20T08:43:00+05:45"), category: "coding", project: "catalyst-live", language: "TypeScript" },
      { time: sec("2026-12-20T08:44:00+05:45"), category: "browsing", project: "web", language: "HTML" },
      { time: sec("2026-12-20T08:40:00+05:45"), category: "debugging", project: "other", language: "Go" },
    ]);
    saveAccountTokens(t.db, t.cfg, userId, { accessToken: "acc-1", refreshToken: "ref-1", expiresIn: 3600, scopes: "read_summaries read_heartbeats" }, NOW_LATE);

    const result = await t.sync.syncAccount(userId);
    assert.equal(result.ok, true);
    assert.equal(result.stale, false);
    assert.equal(result.totalSeconds, 1800 + 3600 + 600 + 3600);
    assert.equal(result.changed, true);

    const stats = get(t.db, "SELECT * FROM user_stats WHERE user_id = ?", userId);
    assert.equal(stats.total_seconds, 9600);
    assert.deepEqual(JSON.parse(stats.editors_json), [
      { name: "VS Code", seconds: 5400 },
      { name: "Neovim", seconds: 4200 },
    ]);
    assert.equal(stats.latest_editor, "Neovim");
    assert.equal(stats.heartbeat_time, sec("2026-12-20T08:43:00+05:45"));
    assert.equal(stats.heartbeat_project, "catalyst-live");
    assert.equal(stats.heartbeat_language, "TypeScript");
    assert.equal(stats.heartbeat_category, "coding");

    const acc = get(t.db, "SELECT * FROM wakatime_accounts WHERE user_id = ?", userId);
    assert.equal(acc.stale, 0);
    assert.equal(acc.needs_reconnect, 0);
    assert.equal(acc.last_error, null);
    assert.equal(acc.last_sync_ok_at, NOW_LATE);
    // Tokens are encrypted at rest.
    assert.notEqual(acc.access_token_enc, "acc-1");
    assert.ok(!acc.access_token_enc.includes("acc-1"));
    assert.deepEqual(readAccountTokens(t.db, t.cfg, acc), { accessToken: "acc-1", refreshToken: "ref-1" });

    // WakaTime requests: event dates with timezone + slice_by=editor, heartbeats for today.
    const durationReqs = t.fake.requests.filter((r) => r.path === "/api/v1/users/current/durations");
    assert.deepEqual(durationReqs.map((r) => r.query.date).sort(), ["2026-12-19", "2026-12-20"]);
    for (const r of durationReqs) {
      assert.equal(r.query.timezone, "Asia/Kathmandu");
      assert.equal(r.query.slice_by, "editor");
    }
    const hbReq = t.fake.requests.find((r) => r.path === "/api/v1/users/current/heartbeats");
    assert.equal(hbReq.query.date, "2026-12-20");

    const snap = buildSnapshot(t.db, t.cfg, NOW_LATE);
    assert.equal(snap.individuals[0].seconds, 9600);
    assert.equal(snap.individuals[0].active, true);
    assert.equal(snap.individuals[0].current_editor, "Neovim");
    assert.equal(snap.individuals[0].project, null); // show_project defaults off

    // Re-syncing identical data reports no change.
    const again = await t.sync.syncAccount(userId, { force: true });
    assert.equal(again.ok, true);
    assert.equal(again.changed, false);
  } finally {
    await t.teardown();
  }
});

test("WakaTime outage keeps last good totals and marks the account stale", async () => {
  const t = await setup();
  try {
    const userId = mkUser(t.db);
    t.fake.registerAccess("acc-1", { id: "wt-1", username: "alice" });
    t.fake.setDurations("acc-1", "2026-12-19", [{ time: sec("2026-12-19T10:00:00+05:45"), duration: 1200, editor: "VS Code" }]);
    t.fake.setHeartbeats("acc-1", "2026-12-20", []);
    saveAccountTokens(t.db, t.cfg, userId, { accessToken: "acc-1", refreshToken: "ref-1", expiresIn: 3600 }, NOW_LATE);
    const ok = await t.sync.syncAccount(userId);
    assert.equal(ok.ok, true);
    assert.equal(ok.totalSeconds, 1200);

    t.fake.apiOverride = (info) => {
      if (info.path.includes("/durations")) return { status: 500, body: { error: "boom" } };
      return null;
    };
    t.setNow(NOW_LATE + 60_000);
    const failed = await t.sync.syncAccount(userId);
    assert.equal(failed.ok, false);
    assert.match(failed.error, /500/);

    const stats = get(t.db, "SELECT * FROM user_stats WHERE user_id = ?", userId);
    assert.equal(stats.total_seconds, 1200); // last good total preserved
    const acc = get(t.db, "SELECT * FROM wakatime_accounts WHERE user_id = ?", userId);
    assert.equal(acc.stale, 1);
    assert.match(acc.last_error, /500/);
    assert.equal(acc.needs_reconnect, 0);
    assert.ok(acc.next_attempt_at > t.now, "failure sets a backoff timestamp");
    assert.equal(acc.refresh_failures, 1);

    // Recovery clears stale/error and applies new totals.
    t.fake.apiOverride = null;
    t.fake.setDurations("acc-1", "2026-12-19", [{ time: sec("2026-12-19T10:00:00+05:45"), duration: 1800, editor: "VS Code" }]);
    t.setNow(NOW_LATE + 120_000);
    const recovered = await t.sync.syncAccount(userId, { force: true });
    assert.equal(recovered.ok, true);
    assert.equal(recovered.totalSeconds, 1800);
    const acc2 = get(t.db, "SELECT * FROM wakatime_accounts WHERE user_id = ?", userId);
    assert.equal(acc2.stale, 0);
    assert.equal(acc2.last_error, null);
    assert.equal(acc2.refresh_failures, 0);
    assert.equal(acc2.next_attempt_at, null);
  } finally {
    await t.teardown();
  }
});

test("401 on durations refreshes the token once, stores rotated tokens and retries", async () => {
  const t = await setup();
  try {
    const userId = mkUser(t.db);
    t.fake.refreshTokens.set("refresh-bob", { access: "fresh-acc", refresh: "fresh-ref", expiresIn: 7200 });
    t.fake.registerAccess("fresh-acc", { id: "wt-b", username: "bob", display_name: "Bob" });
    t.fake.setDurations("fresh-acc", "2026-12-19", [{ time: sec("2026-12-19T10:00:00+05:45"), duration: 900, editor: "Zed" }]);
    t.fake.setHeartbeats("fresh-acc", "2026-12-20", []);
    saveAccountTokens(t.db, t.cfg, userId, { accessToken: "expired-acc", refreshToken: "refresh-bob", expiresIn: 3600 }, NOW_LATE);

    const result = await t.sync.syncAccount(userId);
    assert.equal(result.ok, true);
    assert.equal(result.totalSeconds, 900);

    const refreshReq = t.fake.requests.find((r) => r.path === "/oauth/token");
    assert.ok(refreshReq, "refresh request was sent");
    assert.equal(refreshReq.body.grant_type, "refresh_token");
    assert.equal(refreshReq.body.refresh_token, "refresh-bob");
    assert.equal(refreshReq.body.redirect_uri, t.cfg.redirectUri);
    // Exactly one refresh even though several requests needed auth.
    assert.equal(t.fake.requests.filter((r) => r.path === "/oauth/token").length, 1);

    const acc = get(t.db, "SELECT * FROM wakatime_accounts WHERE user_id = ?", userId);
    assert.deepEqual(readAccountTokens(t.db, t.cfg, acc), { accessToken: "fresh-acc", refreshToken: "fresh-ref" });
    assert.equal(acc.expires_at, NOW_LATE + 7200 * 1000);
    assert.equal(acc.needs_reconnect, 0);
    assert.equal(acc.stale, 0);
  } finally {
    await t.teardown();
  }
});

test("proactive refresh happens before the access token expires", async () => {
  const t = await setup();
  try {
    const userId = mkUser(t.db);
    t.fake.refreshTokens.set("soon-ref", { access: "new-acc", refresh: "new-ref", expiresIn: 3600 });
    t.fake.registerAccess("new-acc", { id: "wt-c", username: "cara" });
    t.fake.setDurations("new-acc", "2026-12-19", [{ time: sec("2026-12-19T10:00:00+05:45"), duration: 600, editor: "Vim" }]);
    // expires_in 30s -> inside the 60s proactive refresh margin.
    saveAccountTokens(t.db, t.cfg, userId, { accessToken: "old-acc", refreshToken: "soon-ref", expiresIn: 30 }, NOW_LATE);
    const result = await t.sync.syncAccount(userId);
    assert.equal(result.ok, true);
    assert.equal(result.totalSeconds, 600);
    assert.equal(t.fake.requests.filter((r) => r.path === "/oauth/token").length, 1);
    assert.ok(t.fake.requests.every((r) => r.token !== "old-acc"), "old token was never used");
  } finally {
    await t.teardown();
  }
});

test("invalid refresh token marks needs_reconnect and stops retrying", async () => {
  const t = await setup();
  try {
    const userId = mkUser(t.db);
    saveAccountTokens(t.db, t.cfg, userId, { accessToken: "bad-access", refreshToken: "bad-refresh", expiresIn: 3600 }, NOW_LATE);
    const result = await t.sync.syncAccount(userId);
    assert.equal(result.ok, false);
    assert.equal(result.needsReconnect, true);
    const acc = get(t.db, "SELECT * FROM wakatime_accounts WHERE user_id = ?", userId);
    assert.equal(acc.needs_reconnect, 1);
    assert.equal(acc.stale, 1);
    assert.match(acc.last_error, /OAuth 400|invalid_grant/i);
    assert.equal(get(t.db, "SELECT * FROM user_stats WHERE user_id = ?", userId), undefined);

    const countBefore = t.fake.requests.length;
    const second = await t.sync.syncAccount(userId);
    assert.equal(second.needsReconnect, true);
    assert.equal(t.fake.requests.length, countBefore, "needs_reconnect accounts are not hammered");

    // Admin/participant reconnect fixes it: new tokens restore syncing.
    t.fake.registerAccess("good-acc", { id: "wt-1", username: "alice" });
    t.fake.setDurations("good-acc", "2026-12-19", [{ time: sec("2026-12-19T10:00:00+05:45"), duration: 300, editor: "Vim" }]);
    saveAccountTokens(t.db, t.cfg, userId, { accessToken: "good-acc", refreshToken: "good-ref", expiresIn: 3600 }, NOW_LATE);
    const third = await t.sync.syncAccount(userId);
    assert.equal(third.ok, true);
    assert.equal(third.totalSeconds, 300);
  } finally {
    await t.teardown();
  }
});

test("cadence: active ~45s, recent ~2min, idle ~5min", async () => {
  const t = await setup();
  try {
    const active = { heartbeat_time: (NOW_LATE - 60_000) / 1000 };
    const recent = { heartbeat_time: (NOW_LATE - 30 * 60_000) / 1000 };
    const idle = { heartbeat_time: (NOW_LATE - 3 * 3600_000) / 1000 };
    assert.equal(t.sync.cadenceFor(active, NOW_LATE), 45_000);
    assert.equal(t.sync.cadenceFor(recent, NOW_LATE), 120_000);
    assert.equal(t.sync.cadenceFor(idle, NOW_LATE), 300_000);
  } finally {
    await t.teardown();
  }
});
