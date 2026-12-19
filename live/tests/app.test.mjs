import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { get, run } from "../src/db.mjs";
import {
  makeCfg,
  startApp,
  startFakeWakaTime,
  quietLogger,
  httpReq,
  formBody,
  cookieFromResponse,
  csrfFromHtml,
} from "./helpers.mjs";
import { readAccountTokens } from "../src/auth.mjs";

const NOW = Date.parse("2026-12-20T08:45:00+05:45"); // event still open until 09:00 NPT
const ORIGIN = "http://localhost:3000";
const sec = (iso) => Date.parse(iso) / 1000;

async function login(app, fake, base, { code, access, refresh, profile = null, expiresIn = 3600 }) {
  fake.issueCode(code, { profile, access, refresh, expiresIn });
  const start = await httpReq(base, "/auth/wakatime");
  assert.equal(start.status, 302);
  const state = new URL(start.headers.get("location")).searchParams.get("state");
  const cb = await httpReq(base, `/auth/wakatime/callback?state=${encodeURIComponent(state)}&code=${encodeURIComponent(code)}`);
  assert.equal(cb.status, 302);
  assert.equal(cb.headers.get("location"), "/welcome");
  const cookie = cookieFromResponse(cb, "catalyst_live_session");
  assert.ok(cookie, "session cookie set");
  return { cookie, state, start, cb };
}

async function welcome(app, base, cookie, fields, { csrf } = {}) {
  let token = csrf;
  if (!token) {
    const page = await httpReq(base, "/welcome", { headers: { Cookie: cookie } });
    assert.equal(page.status, 200);
    token = csrfFromHtml(page.text);
    assert.ok(token, "welcome page has csrf token");
  }
  return httpReq(base, "/welcome", {
    method: "POST",
    headers: {
      Cookie: cookie,
      Origin: ORIGIN,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: formBody({ _csrf: token, ...fields }),
  });
}

async function setupApp(extraEnv = {}, overrides = {}) {
  const fake = await startFakeWakaTime();
  const cfg = makeCfg({ ...fake.env, ...extraEnv });
  const started = await startApp(cfg, { clock: () => NOW, logger: quietLogger(), ...overrides });
  const cleanup = async () => {
    await started.close();
    await fake.close();
  };
  return { fake, cfg, ...started, cleanup };
}

test("OAuth: authorize redirect params, single-use state, encrypted token storage, welcome prefill", async () => {
  const t = await setupApp();
  try {
    t.fake.issueCode("code-alice", {
      profile: { id: "wt-alice", username: "alice", display_name: "Alice W" },
      access: "alice-access",
      refresh: "alice-refresh",
    });
    const authStart = await httpReq(t.base, "/auth/wakatime");
    assert.equal(authStart.status, 302);
    const loc = new URL(authStart.headers.get("location"));
    assert.equal(loc.origin + loc.pathname, `${t.fake.base}/oauth/authorize`);
    assert.equal(loc.searchParams.get("client_id"), "test-client-id");
    assert.equal(loc.searchParams.get("response_type"), "code");
    assert.equal(loc.searchParams.get("redirect_uri"), t.cfg.redirectUri);
    assert.equal(loc.searchParams.get("scope"), "read_summaries read_heartbeats");
    assert.ok(!/email/.test(loc.searchParams.get("scope")));
    const state = loc.searchParams.get("state");
    assert.ok(state && state.length > 20);

    const bad = await httpReq(t.base, `/auth/wakatime/callback?state=unknown&code=code-alice`);
    assert.equal(bad.status, 400);
    assert.equal(cookieFromResponse(bad, "catalyst_live_session"), null);

    const cb = await httpReq(t.base, `/auth/wakatime/callback?state=${encodeURIComponent(state)}&code=code-alice`);
    assert.equal(cb.status, 302);
    assert.equal(cb.headers.get("location"), "/welcome");
    const setCookie = cb.headers.getSetCookie().find((c) => c.startsWith("catalyst_live_session="));
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Lax/);
    assert.match(setCookie, /Path=\//);
    const cookie = cookieFromResponse(cb, "catalyst_live_session");
    assert.ok(cookie);

    // Replaying the same state is rejected.
    const replay = await httpReq(t.base, `/auth/wakatime/callback?state=${encodeURIComponent(state)}&code=code-alice`);
    assert.equal(replay.status, 400);

    const user = get(t.app.db, "SELECT * FROM users WHERE wakatime_username = ?", "alice");
    assert.ok(user);
    assert.equal(user.username_verified, 1);
    assert.equal(user.display_name, "Alice W");
    const account = get(t.app.db, "SELECT * FROM wakatime_accounts WHERE user_id = ?", user.id);
    assert.ok(!account.access_token_enc.includes("alice-access"));
    assert.ok(!account.access_token_enc.includes("alice-refresh"));
    assert.deepEqual(readAccountTokens(t.app.db, t.cfg, account), {
      accessToken: "alice-access",
      refreshToken: "alice-refresh",
    });

    const page = await httpReq(t.base, "/welcome", { headers: { Cookie: cookie } });
    assert.equal(page.status, 200);
    assert.equal(csrfFromHtml(page.text) !== null, true);
    assert.match(page.text, /value="Alice W"/);
    assert.match(page.text, /Connected as @alice/);
    assert.match(page.text, /readonly/);
  } finally {
    await t.cleanup();
  }
});

test("OAuth without email scope: profile is unavailable and /welcome asks for the username", async () => {
  const t = await setupApp();
  try {
    t.fake.issueCode("code-np", { profile: null, access: "np-access", refresh: "np-refresh" });
    const { cookie } = await login(t.app, t.fake, t.base, {
      code: "code-np",
      access: "np-access",
      refresh: "np-refresh",
      profile: null,
    });
    const user = get(t.app.db, "SELECT * FROM users");
    assert.equal(user.wakatime_username, null);
    assert.equal(user.username_verified, 0);

    const page = await httpReq(t.base, "/welcome", { headers: { Cookie: cookie } });
    assert.equal(page.status, 200);
    assert.match(page.text, /name="wakatime_username"/);
    assert.ok(!/Connected as @/.test(page.text));

    // Missing username is rejected with a form error.
    const noName = await welcome(t.app, t.base, cookie, {
      wakatime_username: "",
      display_name: "Teen Dev",
      team_name: "Solo Team",
    });
    assert.equal(noName.status, 400);
    assert.match(noName.text, /WakaTime username/);

    // A username that does not exist on WakaTime is rejected and never saved.
    const unknown = await welcome(t.app, t.base, cookie, {
      wakatime_username: "no_such_waka_user_zz9",
      display_name: "Teen Dev",
      team_name: "Solo Team",
    });
    assert.equal(unknown.status, 400);
    assert.match(unknown.text, /No WakaTime account named/);
    assert.equal(get(t.app.db, "SELECT wakatime_username FROM users WHERE id = ?", user.id).wakatime_username, null);

    // If WakaTime cannot be reached for the lookup, reject rather than accept unverified.
    t.fake.apiOverride = (info) => {
      if (info.path === "/api/v1/users/teen_coder") return { status: 500, body: { error: "down" } };
      return null;
    };
    const lookupDown = await welcome(t.app, t.base, cookie, {
      wakatime_username: "teen_coder",
      display_name: "Teen Dev",
      team_name: "Solo Team",
    });
    assert.equal(lookupDown.status, 400);
    assert.match(lookupDown.text, /Could not verify that WakaTime username/);
    assert.equal(get(t.app.db, "SELECT wakatime_username FROM users WHERE id = ?", user.id).wakatime_username, null);
    t.fake.apiOverride = null;

    // A real WakaTime account is accepted.
    t.fake.publicUsers.add("teen_coder");
    const ok = await welcome(t.app, t.base, cookie, {
      wakatime_username: "teen_coder",
      display_name: "Teen Dev",
      team_name: "Solo Team",
    });
    assert.equal(ok.status, 303);
    assert.equal(ok.headers.get("location"), "/live");
    const updated = get(t.app.db, "SELECT * FROM users WHERE id = ?", user.id);
    assert.equal(updated.wakatime_username, "teen_coder");
    assert.equal(updated.username_verified, 0);
    assert.equal(updated.display_name, "Teen Dev");
    assert.ok(updated.team_id);
  } finally {
    await t.cleanup();
  }
});

test("me POST rejects a WakaTime username that does not exist", async () => {
  const t = await setupApp();
  try {
    t.fake.issueCode("me-np", { profile: null, access: "me-np-acc" });
    const { cookie } = await login(t.app, t.fake, t.base, { code: "me-np", access: "me-np-acc", profile: null });
    const page = await httpReq(t.base, "/me", { headers: { Cookie: cookie } });
    assert.equal(page.status, 200);
    const csrf = csrfFromHtml(page.text);
    const missing = await httpReq(t.base, "/me", {
      method: "POST",
      headers: { Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/x-www-form-urlencoded" },
      body: formBody({ _csrf: csrf, wakatime_username: "ghost_user_zz9", display_name: "Ghost", team_name: "Solo Team" }),
    });
    assert.equal(missing.status, 400);
    assert.match(missing.text, /No WakaTime account named/);
    assert.equal(get(t.app.db, "SELECT wakatime_username FROM users").wakatime_username, null);
  } finally {
    await t.cleanup();
  }
});

test("welcome POST enforces CSRF and origin, validates names, and reuses teams case-insensitively", async () => {
  const t = await setupApp();
  try {
    t.fake.issueCode("c1", { profile: { id: "w1", username: "u1" }, access: "a1" });
    const { cookie: c1 } = await login(t.app, t.fake, t.base, { code: "c1", access: "a1", profile: { id: "w1", username: "u1" } });
    const page = await httpReq(t.base, "/welcome", { headers: { Cookie: c1 } });
    const csrf = csrfFromHtml(page.text);

    const noCsrf = await httpReq(t.base, "/welcome", {
      method: "POST",
      headers: { Cookie: c1, Origin: ORIGIN, "Content-Type": "application/x-www-form-urlencoded" },
      body: formBody({ display_name: "X", team_name: "T", wakatime_username: "u1" }),
    });
    assert.equal(noCsrf.status, 403);

    const badOrigin = await httpReq(t.base, "/welcome", {
      method: "POST",
      headers: { Cookie: c1, Origin: "https://evil.example", "Content-Type": "application/x-www-form-urlencoded" },
      body: formBody({ _csrf: csrf, display_name: "X", team_name: "T", wakatime_username: "u1" }),
    });
    assert.equal(badOrigin.status, 403);

    const emptyName = await welcome(t.app, t.base, c1, {
      display_name: "   ",
      team_id: "",
      team_name: "Koshi Coders",
    }, { csrf });
    assert.equal(emptyName.status, 400);
    assert.match(emptyName.text, /Display name is required/);

    const noTeam = await welcome(t.app, t.base, c1, {
      display_name: "U One",
      team_id: "",
      team_name: "",
    }, { csrf });
    assert.equal(noTeam.status, 400);
    assert.match(noTeam.text, /Pick a team or create a new one/);

    const created = await welcome(t.app, t.base, c1, {
      display_name: "U One",
      team_id: "",
      team_name: "Koshi Coders",
    }, { csrf });
    assert.equal(created.status, 303);
    assert.equal(created.headers.get("location"), "/live");
    const team1 = get(t.app.db, "SELECT * FROM teams WHERE name = ? COLLATE NOCASE", "Koshi Coders");
    assert.ok(team1);
    const u1 = get(t.app.db, "SELECT * FROM users WHERE wakatime_username = 'u1'");
    assert.equal(u1.team_id, team1.id);
    assert.equal(u1.display_name, "U One");

    // Second participant picks the existing team by id.
    t.fake.issueCode("c2", { profile: { id: "w2", username: "u2" }, access: "a2" });
    const { cookie: c2 } = await login(t.app, t.fake, t.base, { code: "c2", access: "a2", profile: { id: "w2", username: "u2" } });
    const joined = await welcome(t.app, t.base, c2, {
      display_name: "U Two",
      team_id: String(team1.id),
      team_name: "",
    });
    assert.equal(joined.status, 303);
    const u2 = get(t.app.db, "SELECT * FROM users WHERE wakatime_username = 'u2'");
    assert.equal(u2.team_id, team1.id);

    // Third participant creates a case-variant of the same name: reuses the team.
    t.fake.issueCode("c3", { profile: { id: "w3", username: "u3" }, access: "a3" });
    const { cookie: c3 } = await login(t.app, t.fake, t.base, { code: "c3", access: "a3", profile: { id: "w3", username: "u3" } });
    const variant = await welcome(t.app, t.base, c3, {
      display_name: "U Three",
      team_id: "",
      team_name: "koshi CODERS",
    });
    assert.equal(variant.status, 303);
    const teams = t.app.db.prepare("SELECT * FROM teams WHERE name = ? COLLATE NOCASE").all("Koshi Coders");
    assert.equal(teams.length, 1);
    const u3 = get(t.app.db, "SELECT * FROM users WHERE wakatime_username = 'u3'");
    assert.equal(u3.team_id, team1.id);
  } finally {
    await t.cleanup();
  }
});

test("leaderboard, SSE push and self-service privacy toggles", async () => {
  const t = await setupApp();
  try {
    // Alice and Bob connect and onboard.
    t.fake.issueCode("ca", { profile: { id: "wa", username: "alice" }, access: "alice-access" });
    const { cookie: ca } = await login(t.app, t.fake, t.base, { code: "ca", access: "alice-access", profile: { id: "wa", username: "alice" } });
    await welcome(t.app, t.base, ca, { display_name: "Alice", team_name: "Alpha Bits" });
    const alice = get(t.app.db, "SELECT * FROM users WHERE wakatime_username = 'alice'");
    t.fake.issueCode("cb", { profile: { id: "wb", username: "bob" }, access: "bob-access" });
    const { cookie: cb } = await login(t.app, t.fake, t.base, { code: "cb", access: "bob-access", profile: { id: "wb", username: "bob" } });
    await welcome(t.app, t.base, cb, { display_name: "Bob", team_name: "Alpha Bits" });
    const bob = get(t.app.db, "SELECT * FROM users WHERE wakatime_username = 'bob'");

    // WakaTime data: Alice 30 min clipped into the window + active coding heartbeat.
    t.fake.setDurations("alice-access", "2026-12-20", [
      { time: sec("2026-12-20T08:30:00+05:45"), duration: 3600, editor: "VS Code" }, // 1800s until 09:00
    ]);
    t.fake.setHeartbeats("alice-access", "2026-12-20", [
      { time: sec("2026-12-20T08:43:00+05:45"), category: "coding", project: "catalyst-live", language: "TypeScript" },
    ]);
    t.fake.setHeartbeats("bob-access", "2026-12-20", []);
    await t.app.syncService.syncAccount(alice.id);
    await t.app.syncService.syncAccount(bob.id);

    const lb = await httpReq(t.base, "/api/leaderboard");
    assert.equal(lb.status, 200);
    assert.equal(lb.headers.get("cache-control"), "no-store");
    assert.equal(lb.json.individuals.length, 2);
    const a = lb.json.individuals[0];
    assert.equal(a.name, "Alice");
    assert.equal(a.team, "Alpha Bits");
    assert.equal(a.seconds, 1800);
    assert.equal(a.active, true);
    assert.equal(a.current_editor, "VS Code");
    assert.equal(a.project, null); // hidden by default
    assert.equal(a.language, "TypeScript");
    const b = lb.json.individuals[1];
    assert.equal(b.name, "Bob");
    assert.equal(b.seconds, 0);
    assert.equal(b.active, false);
    assert.equal(lb.json.teams[0].seconds, 1800);

    // SSE: initial snapshot, then a push after a change.
    const events = [];
    const sseReq = http.get(t.base + "/api/stream", (res) => {
      assert.equal(res.statusCode, 200);
      assert.match(res.headers["content-type"], /text\/event-stream/);
      let buf = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf("\n\n")) >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const m = block.match(/^event: snapshot\ndata: (.*)$/m);
          if (m) events.push(JSON.parse(m[1]));
        }
      });
    });
    const waitFor = async (fn, ms = 2000) => {
      const start = Date.now();
      while (!fn()) {
        if (Date.now() - start > ms) throw new Error("timed out waiting");
        await new Promise((r) => setTimeout(r, 15));
      }
    };
    await waitFor(() => events.length >= 1);
    assert.equal(events[0].individuals[0].name, "Alice");

    // /me: show project then opt out.
    const mePage = await httpReq(t.base, "/me", { headers: { Cookie: ca } });
    assert.equal(mePage.status, 200);
    const meCsrf = csrfFromHtml(mePage.text);
    const save1 = await httpReq(t.base, "/me", {
      method: "POST",
      headers: { Cookie: ca, Origin: ORIGIN, "Content-Type": "application/x-www-form-urlencoded" },
      body: formBody({ _csrf: meCsrf, wakatime_username: "alice", display_name: "Alice", team_id: String(alice.team_id), show_project: "1" }),
    });
    assert.equal(save1.status, 303);
    let snap = await httpReq(t.base, "/api/leaderboard");
    assert.equal(snap.json.individuals[0].project, "catalyst-live");
    assert.equal(snap.json.individuals[0].show_project, undefined);
    await waitFor(() => events.some((e) => e.individuals[0] && e.individuals[0].project === "catalyst-live"));

    const save2 = await httpReq(t.base, "/me", {
      method: "POST",
      headers: { Cookie: ca, Origin: ORIGIN, "Content-Type": "application/x-www-form-urlencoded" },
      body: formBody({ _csrf: meCsrf, wakatime_username: "alice", display_name: "Alice", team_id: String(alice.team_id), show_project: "1", opted_out: "1" }),
    });
    assert.equal(save2.status, 303);
    snap = await httpReq(t.base, "/api/leaderboard");
    assert.deepEqual(snap.json.individuals.map((p) => p.name), ["Bob"]);
    assert.equal(snap.json.teams[0].seconds, 0);
    assert.equal(snap.json.teams[0].member_count, 1);
    assert.equal(snap.json.teams[0].active_count, 0);
    await waitFor(() => events.some((e) => e.individuals.length === 1 && e.individuals[0].name === "Bob"));

    sseReq.destroy();
    await waitFor(() => t.app.sse.clientCount === 0);
  } finally {
    await t.cleanup();
  }
});

test("admin: allowlist gate, rename, merge, delete, hide/unhide, HTML escaping", async () => {
  const t = await setupApp();
  try {
    // Regular participant cannot access admin.
    t.fake.issueCode("normal", { profile: { id: "wn", username: "normal_user" }, access: "normal-acc" });
    const { cookie: normalCookie } = await login(t.app, t.fake, t.base, {
      code: "normal",
      access: "normal-acc",
      profile: { id: "wn", username: "normal_user" },
    });
    const denied = await httpReq(t.base, "/admin", { headers: { Cookie: normalCookie } });
    assert.equal(denied.status, 403);
    const deniedPost = await httpReq(t.base, "/admin/teams/1/rename", {
      method: "POST",
      headers: { Cookie: normalCookie, Origin: ORIGIN, "Content-Type": "application/x-www-form-urlencoded" },
      body: "name=hacked",
    });
    assert.equal(deniedPost.status, 403);

    // Allowlisted admin logs in.
    t.fake.issueCode("admin", { profile: { id: "wadm", username: "alice_admin" }, access: "admin-acc" });
    const { cookie: adminCookie } = await login(t.app, t.fake, t.base, {
      code: "admin",
      access: "admin-acc",
      profile: { id: "wadm", username: "alice_admin" },
    });
    const adminUser = get(t.app.db, "SELECT * FROM users WHERE wakatime_username = 'alice_admin'");
    const adminPage = await httpReq(t.base, "/admin", { headers: { Cookie: adminCookie } });
    assert.equal(adminPage.status, 200);
    const csrf = csrfFromHtml(adminPage.text);

    // Seed teams/users directly for admin operations.
    const now = new Date(NOW).toISOString();
    const teamA = run(t.app.db, "INSERT INTO teams (name, created_at) VALUES ('Team A', ?)", now).lastInsertRowid;
    const teamB = run(t.app.db, "INSERT INTO teams (name, created_at) VALUES ('Team B', ?)", now).lastInsertRowid;
    const teamC = run(t.app.db, "INSERT INTO teams (name, created_at) VALUES ('Team C', ?)", now).lastInsertRowid;
    const mk = (username, display, team) =>
      run(
        t.app.db,
        `INSERT INTO users (public_id, wakatime_username, username_verified, display_name, team_id, created_at, updated_at)
         VALUES (?, ?, 1, ?, ?, ?, ?)`,
        `pub-${username}`, username, display, team, now, now,
      ).lastInsertRowid;
    const p1 = mk("p1", "Person One", teamA);
    const p2 = mk("p2", "Person Two", teamC);
    mk("p3", "<script>alert(1)</script>", teamB);
    run(
      t.app.db,
      "INSERT INTO user_stats (user_id, total_seconds, editors_json, latest_editor, updated_at) VALUES (?, 100, '[]', 'Vim', ?)",
      p1,
      now,
    );

    const postAdmin = (path, fields, cookie = adminCookie) =>
      httpReq(t.base, path, {
        method: "POST",
        headers: { Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/x-www-form-urlencoded" },
        body: formBody({ _csrf: csrf, ...fields }),
      });

    // Rename A -> Renamed.
    const ren = await postAdmin(`/admin/teams/${teamA}/rename`, { name: "Renamed" });
    assert.equal(ren.status, 303);
    assert.equal(get(t.app.db, "SELECT name FROM teams WHERE id = ?", teamA).name, "Renamed");

    // Rename conflict is rejected with 409.
    const conflict = await postAdmin(`/admin/teams/${teamB}/rename`, { name: "renamed" });
    assert.equal(conflict.status, 409);

    // Merge Renamed -> Team B.
    const merge = await postAdmin("/admin/teams/merge", { source_id: teamA, target_id: teamB });
    assert.equal(merge.status, 303);
    assert.equal(get(t.app.db, "SELECT team_id FROM users WHERE id = ?", p1).team_id, teamB);
    const source = get(t.app.db, "SELECT * FROM teams WHERE id = ?", teamA);
    assert.ok(source.deleted_at);
    assert.match(source.name, /\[deleted #/);

    // Delete Team C: members move to No team.
    const del = await postAdmin(`/admin/teams/${teamC}/delete`, {});
    assert.equal(del.status, 303);
    assert.equal(get(t.app.db, "SELECT team_id FROM users WHERE id = ?", p2).team_id, null);
    assert.ok(get(t.app.db, "SELECT deleted_at FROM teams WHERE id = ?", teamC).deleted_at);
    assert.ok(get(t.app.db, "SELECT name FROM retired_team_names WHERE name = 'Team C' COLLATE NOCASE"));

    // Hide / unhide participant via admin.
    const hide = await postAdmin(`/admin/users/${p1}/hide`, { hidden: "1" });
    assert.equal(hide.status, 303);
    assert.equal(get(t.app.db, "SELECT hidden_by_admin FROM users WHERE id = ?", p1).hidden_by_admin, 1);
    let lb = await httpReq(t.base, "/api/leaderboard");
    assert.ok(!lb.json.individuals.some((p) => p.name === "Person One"));
    const unhide = await postAdmin(`/admin/users/${p1}/hide`, { hidden: "0" });
    assert.equal(unhide.status, 303);
    lb = await httpReq(t.base, "/api/leaderboard");
    assert.ok(lb.json.individuals.some((p) => p.name === "Person One"));
    // Team B total/member count excludes the hidden admin? Admin has no stats but is in no team.
    assert.ok(adminUser.id > 0);

    // Admin page escapes a malicious display name.
    const evil = await httpReq(t.base, "/admin", { headers: { Cookie: adminCookie } });
    assert.equal(evil.status, 200);
    assert.ok(!evil.text.includes("<script>alert(1)</script>"));
    assert.ok(evil.text.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  } finally {
    await t.cleanup();
  }
});

test("disconnect revokes the WakaTime token and deletes local data", async () => {
  const t = await setupApp();
  try {
    t.fake.issueCode("cd", { profile: { id: "wd", username: "dana" }, access: "dana-access", refresh: "dana-refresh" });
    const { cookie } = await login(t.app, t.fake, t.base, {
      code: "cd", access: "dana-access", refresh: "dana-refresh", profile: { id: "wd", username: "dana" },
    });
    await welcome(t.app, t.base, cookie, { display_name: "Dana", team_name: "Delete Team" });
    const user = get(t.app.db, "SELECT * FROM users WHERE wakatime_username = 'dana'");
    t.fake.setDurations("dana-access", "2026-12-20", [{ time: sec("2026-12-20T08:00:00+05:45"), duration: 600, editor: "VS Code" }]);
    await t.app.syncService.syncAccount(user.id);

    const me = await httpReq(t.base, "/me", { headers: { Cookie: cookie } });
    const csrf = csrfFromHtml(me.text);
    const disc = await httpReq(t.base, "/me/disconnect", {
      method: "POST",
      headers: { Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/x-www-form-urlencoded" },
      body: formBody({ _csrf: csrf }),
    });
    assert.equal(disc.status, 303);
    assert.equal(disc.headers.get("location"), "/live?disconnected=1");
    const cleared = disc.headers.getSetCookie().find((c) => c.startsWith("catalyst_live_session="));
    assert.match(cleared, /Max-Age=0/);
    const revoke = t.fake.requests.find((r) => r.path === "/oauth/revoke");
    assert.ok(revoke, "revoke called");
    assert.equal(revoke.body.token, "dana-access");

    assert.equal(get(t.app.db, "SELECT id FROM users WHERE id = ?", user.id), undefined);
    assert.equal(get(t.app.db, "SELECT user_id FROM wakatime_accounts WHERE user_id = ?", user.id), undefined);
    assert.equal(get(t.app.db, "SELECT user_id FROM user_stats WHERE user_id = ?", user.id), undefined);
    const lb = await httpReq(t.base, "/api/leaderboard");
    assert.equal(lb.json.individuals.length, 0);
    const after = await httpReq(t.base, "/me", { headers: { Cookie: cookie } });
    assert.equal(after.status, 302);
    assert.equal(after.headers.get("location"), "/auth/wakatime");
  } finally {
    await t.cleanup();
  }
});

test("security headers, static assets, traversal and 404s; missing OAuth config returns 503", async () => {
  const t = await setupApp();
  try {
    const live = await httpReq(t.base, "/live");
    assert.equal(live.status, 200);
    const csp = live.headers.get("content-security-policy");
    assert.match(csp, /default-src 'self'/);
    assert.match(csp, /script-src 'self'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.ok(!csp.includes("unsafe-inline"));
    assert.equal(live.headers.get("x-content-type-options"), "nosniff");
    assert.equal(live.headers.get("x-frame-options"), "DENY");
    assert.match(live.text, /\/live\.js/);
    assert.ok(!/<script>(?![^<]*src=)/.test(live.text), "no inline script blocks");

    const js = await httpReq(t.base, "/live.js");
    assert.equal(js.status, 200);
    assert.match(js.headers.get("content-type"), /javascript/);
    const css = await httpReq(t.base, "/live.css");
    assert.equal(css.status, 200);
    assert.match(css.headers.get("content-type"), /text\/css/);

    assert.equal((await httpReq(t.base, "/server.mjs")).status, 404);
    assert.equal((await httpReq(t.base, "/..%2fserver.mjs")).status, 404);
    assert.equal((await httpReq(t.base, "/live.html")).status, 404);
    const api404 = await httpReq(t.base, "/api/nope");
    assert.equal(api404.status, 404);
    assert.equal(api404.json.error, "not found");
    const root = await httpReq(t.base, "/");
    assert.equal(root.status, 302);
    assert.equal(root.headers.get("location"), "/live");
  } finally {
    await t.cleanup();
  }

  const fake = await startFakeWakaTime();
  const cfg = makeCfg({ ...fake.env, WAKATIME_CLIENT_ID: "", WAKATIME_CLIENT_SECRET: "", TOKEN_ENCRYPTION_KEY: "" });
  const started = await startApp(cfg, { clock: () => NOW, logger: quietLogger() });
  try {
    const r = await httpReq(started.base, "/auth/wakatime");
    assert.equal(r.status, 503);
    assert.match(r.text, /not configured/i);
  } finally {
    await started.close();
    await fake.close();
  }
});

test("mock mode serves demo data, redirects OAuth to /live and is refused in production", async () => {
  const cfg = makeCfg({ MOCK_MODE: "1", DATA_DIR: `${makeCfg().dataDir}-mock` });
  const started = await startApp(cfg, { logger: quietLogger(), startMockTimer: false });
  try {
    const lb = await httpReq(started.base, "/api/leaderboard");
    assert.equal(lb.status, 200);
    assert.equal(lb.json.individuals.length, 12);
    assert.equal(lb.json.teams.length, 6);
    assert.ok(lb.json.counts.active >= 1);
    const auth = await httpReq(started.base, "/auth/wakatime");
    assert.equal(auth.status, 302);
    assert.equal(auth.headers.get("location"), "/live");
  } finally {
    await started.close();
  }
  assert.throws(() => makeCfg({ MOCK_MODE: "1", NODE_ENV: "production" }), /disabled in production/);
});

test("participant guide: /guide HTML and /guide.pdf are served and linked", async () => {
  const t = await setupApp();
  try {
    const guide = await httpReq(t.base, "/guide");
    assert.equal(guide.status, 200);
    assert.match(guide.headers.get("content-type") || "", /text\/html/);
    assert.match(guide.text, /Participant guide/);
    assert.match(guide.text, /Connect WakaTime/);
    const pdf = await httpReq(t.base, "/guide.pdf");
    assert.equal(pdf.status, 200);
    assert.match(pdf.headers.get("content-type") || "", /application\/pdf/);
    const live = await httpReq(t.base, "/live");
    assert.match(live.text, /href="\/guide"/);
  } finally {
    await t.cleanup();
  }
});
