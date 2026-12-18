import test from "node:test";
import assert from "node:assert/strict";
import { openDb, run, get } from "../src/db.mjs";
import { resolveOAuthUser } from "../src/auth.mjs";
import { makeCfg } from "./helpers.mjs";

function mkUser(db, { username, verified = 0, wtId = null, display = null } = {}) {
  const now = "2026-12-19T00:00:00.000Z";
  return run(
    db,
    `INSERT INTO users (public_id, wakatime_user_id, wakatime_username, username_verified,
                        display_name, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    `pub-${Math.random().toString(36).slice(2)}`,
    wtId,
    username,
    verified,
    display,
    now,
    now,
  ).lastInsertRowid;
}

test("a verified profile takes its username back from an unverified squatter", () => {
  const db = openDb(":memory:");
  const cfg = makeCfg();
  const squatter = mkUser(db, { username: "alice", verified: 0, display: "Squatter" });
  const id = resolveOAuthUser(db, cfg, { profile: { id: "wt-alice", username: "alice", display_name: "Alice" } });
  assert.notEqual(id, squatter);
  const old = get(db, "SELECT * FROM users WHERE id = ?", squatter);
  assert.equal(old.wakatime_username, null);
  const real = get(db, "SELECT * FROM users WHERE id = ?", id);
  assert.equal(real.wakatime_username, "alice");
  assert.equal(real.username_verified, 1);
  assert.equal(real.wakatime_user_id, "wt-alice");
  db.close();
});

test("re-auth reuses the verified user by WakaTime id or username", () => {
  const db = openDb(":memory:");
  const cfg = makeCfg();
  const first = resolveOAuthUser(db, cfg, { profile: { id: "wt-1", username: "bob", display_name: "Bob" } });
  const byName = resolveOAuthUser(db, cfg, { profile: { id: "wt-1", username: "bob" } });
  const byUsernameOnly = resolveOAuthUser(db, cfg, { profile: { id: null, username: "BOB" } });
  assert.equal(byName, first);
  assert.equal(byUsernameOnly, first);
  assert.equal(get(db, "SELECT COUNT(*) AS n FROM users").n, 1);
  db.close();
});

test("signed-in session keeps its identity and renames over an unverified squatter", () => {
  const db = openDb(":memory:");
  const cfg = makeCfg();
  const sessionUser = { id: mkUser(db, { username: "newbie", verified: 0 }) };
  const squatter = mkUser(db, { username: "carol", verified: 0 });
  const id = resolveOAuthUser(db, cfg, {
    profile: { id: "wt-carol", username: "carol", display_name: "Carol" },
    sessionUser,
  });
  assert.equal(id, sessionUser.id);
  assert.equal(get(db, "SELECT wakatime_username FROM users WHERE id = ?", squatter).wakatime_username, null);
  const me = get(db, "SELECT * FROM users WHERE id = ?", sessionUser.id);
  assert.equal(me.wakatime_username, "carol");
  assert.equal(me.username_verified, 1);
  assert.equal(me.display_name, "Carol");
  db.close();
});

test("without a profile each OAuth login creates a fresh unverified participant", () => {
  const db = openDb(":memory:");
  const cfg = makeCfg();
  const a = resolveOAuthUser(db, cfg, { profile: null });
  const b = resolveOAuthUser(db, cfg, { profile: null });
  assert.notEqual(a, b);
  assert.equal(get(db, "SELECT COUNT(*) AS n FROM users").n, 2);
  assert.equal(get(db, "SELECT username_verified FROM users WHERE id = ?", a).username_verified, 0);
  db.close();
});

test("PUBLIC_ORIGIN must be an origin without path, query or hash", () => {
  assert.throws(() => makeCfg({ PUBLIC_ORIGIN: "https://example.com/app" }), /must not include a path|Invalid PUBLIC_ORIGIN/);
  assert.throws(() => makeCfg({ PUBLIC_ORIGIN: "ftp://example.com" }), /Invalid PUBLIC_ORIGIN/);
  assert.equal(makeCfg({ PUBLIC_ORIGIN: "https://example.com" }).redirectUri, "https://example.com/auth/wakatime/callback");
});
