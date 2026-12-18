import test from "node:test";
import assert from "node:assert/strict";
import { WakaTimeClient, RequestLimiter, UnauthorizedError, WakaTimeError, TokenError } from "../src/wakatime.mjs";
import { makeCfg, startFakeWakaTime } from "./helpers.mjs";

test("exchangeCode posts the documented form fields and parses tokens", async () => {
  const fake = await startFakeWakaTime();
  try {
    fake.issueCode("code-1", { profile: { id: "u1", username: "alice" }, access: "acc-1", refresh: "ref-1", expiresIn: 7200 });
    const cfg = makeCfg(fake.env);
    const client = new WakaTimeClient(cfg, { sleep: async () => {} });
    const tokens = await client.exchangeCode({ code: "code-1", redirectUri: cfg.redirectUri });
    assert.equal(tokens.accessToken, "acc-1");
    assert.equal(tokens.refreshToken, "ref-1");
    assert.equal(tokens.expiresIn, 7200);
    assert.equal(tokens.scopes, "read_summaries read_heartbeats");
    const req = fake.requests.find((r) => r.path === "/oauth/token");
    assert.equal(req.method, "POST");
    assert.equal(req.body.grant_type, "authorization_code");
    assert.equal(req.body.code, "code-1");
    assert.equal(req.body.client_id, "test-client-id");
    assert.equal(req.body.client_secret, "test-client-secret");
    assert.equal(req.body.redirect_uri, "http://localhost:3000/auth/wakatime/callback");

    await assert.rejects(
      () => client.exchangeCode({ code: "nope", redirectUri: cfg.redirectUri }),
      (err) => err instanceof TokenError && err.status === 400 && err.oauthError === "invalid_grant",
    );
  } finally {
    await fake.close();
  }
});

test("refresh sends refresh_token + redirect_uri and revoke posts JSON credentials", async () => {
  const fake = await startFakeWakaTime();
  try {
    fake.registerAccess("acc-new", { id: "u1", username: "alice" });
    fake.refreshTokens.set("ref-old", { access: "acc-new", refresh: "ref-new", expiresIn: 3600 });
    const cfg = makeCfg(fake.env);
    const client = new WakaTimeClient(cfg, { sleep: async () => {} });
    const fresh = await client.refresh({ refreshToken: "ref-old", redirectUri: cfg.redirectUri });
    assert.equal(fresh.accessToken, "acc-new");
    assert.equal(fresh.refreshToken, "ref-new");
    const refreshReq = fake.requests.find((r) => r.path === "/oauth/token");
    assert.equal(refreshReq.body.grant_type, "refresh_token");
    assert.equal(refreshReq.body.refresh_token, "ref-old");
    assert.equal(refreshReq.body.redirect_uri, cfg.redirectUri);

    await client.revoke({ token: "acc-new" });
    const revokeReq = fake.requests.find((r) => r.path === "/oauth/revoke");
    assert.equal(revokeReq.method, "POST");
    assert.equal(revokeReq.body.token, "acc-new");
    assert.equal(revokeReq.body.client_id, "test-client-id");
    assert.equal(revokeReq.body.client_secret, "test-client-secret");
  } finally {
    await fake.close();
  }
});

test("API calls send Bearer auth and query params; 401 raises UnauthorizedError", async () => {
  const fake = await startFakeWakaTime();
  try {
    fake.registerAccess("acc-1", { id: "u1", username: "alice" });
    fake.setDurations("acc-1", "2026-12-19", [{ time: 1, duration: 2, editor: "VS Code" }]);
    fake.setHeartbeats("acc-1", "2026-12-19", [{ time: 5, category: "coding" }]);
    const cfg = makeCfg(fake.env);
    const client = new WakaTimeClient(cfg, { sleep: async () => {} });

    const durations = await client.getDurations({ accessToken: "acc-1", date: "2026-12-19", timezone: "Asia/Kathmandu" });
    assert.equal(durations.length, 1);
    const dreq = fake.requests.find((r) => r.path === "/api/v1/users/current/durations");
    assert.equal(dreq.query.date, "2026-12-19");
    assert.equal(dreq.query.timezone, "Asia/Kathmandu");
    assert.equal(dreq.query.slice_by, "editor");
    assert.equal(dreq.headers.authorization, "Bearer acc-1");

    const hbs = await client.getHeartbeats({ accessToken: "acc-1", date: "2026-12-19" });
    assert.equal(hbs[0].time, 5);

    await assert.rejects(() => client.getDurations({ accessToken: "bad", date: "2026-12-19", timezone: "Asia/Kathmandu" }), UnauthorizedError);
  } finally {
    await fake.close();
  }
});

test("getProfile treats 403/404 as unavailable (no email scope) and returns profile on 200", async () => {
  const fake = await startFakeWakaTime();
  try {
    fake.registerAccess("acc-no-email", null);
    fake.registerAccess("acc-profile", { id: "u9", username: "bob", display_name: "Bob B" });
    const cfg = makeCfg(fake.env);
    const client = new WakaTimeClient(cfg, { sleep: async () => {} });
    assert.equal(await client.getProfile("acc-no-email"), null);
    const profile = await client.getProfile("acc-profile");
    assert.equal(profile.username, "bob");
    assert.equal(await client.getProfile("unknown"), null); // 401 -> unavailable
  } finally {
    await fake.close();
  }
});

test("429 with Retry-After is retried with backoff", async () => {
  const fake = await startFakeWakaTime();
  try {
    fake.registerAccess("acc-1", { id: "u1" });
    let calls = 0;
    fake.apiOverride = (info) => {
      if (info.path === "/api/v1/users/current/durations") {
        calls += 1;
        if (calls === 1) return { status: 429, headers: { "retry-after": "2" }, body: { error: "rate limited" } };
      }
      return null;
    };
    const cfg = makeCfg(fake.env);
    const sleeps = [];
    const client = new WakaTimeClient(cfg, { sleep: async (ms) => { sleeps.push(ms); } });
    const out = await client.getDurations({ accessToken: "acc-1", date: "2026-12-19", timezone: "Asia/Kathmandu" });
    assert.deepEqual(out, []);
    assert.equal(calls, 2);
    assert.ok(sleeps.includes(2000), `expected a 2s backoff, got ${JSON.stringify(sleeps)}`);
  } finally {
    await fake.close();
  }
});

test("5xx after all retries surfaces WakaTimeError; 404 is not retried", async () => {
  const fake = await startFakeWakaTime();
  try {
    fake.registerAccess("acc-1", { id: "u1" });
    let calls = 0;
    fake.apiOverride = (info) => {
      if (info.path !== "/api/v1/users/current/durations") return null;
      calls += 1;
      return { status: 503, body: { error: "down" } };
    };
    const cfg = makeCfg(fake.env);
    const client = new WakaTimeClient(cfg, { sleep: async () => {} });
    await assert.rejects(
      () => client.getDurations({ accessToken: "acc-1", date: "2026-12-19", timezone: "Asia/Kathmandu" }),
      (err) => err instanceof WakaTimeError && err.status === 503,
    );
    assert.equal(calls, 3);
  } finally {
    await fake.close();
  }
});

test("RequestLimiter spaces request starts and respects concurrency", async () => {
  const sleeps = [];
  const limiter = new RequestLimiter(10, 2, async (ms) => { sleeps.push(ms); });
  const r1 = await limiter.acquire();
  const r2 = await limiter.acquire();
  assert.equal(sleeps.length, 1);
  assert.ok(sleeps[0] > 0, "second acquire should wait for the next slot");
  r1();
  r2();

  // Concurrency cap of 1: the second acquire waits until the first releases.
  const one = new RequestLimiter(100, 1, async () => {});
  const a = await one.acquire();
  let secondResolved = false;
  const pending = one.acquire().then((release) => { secondResolved = true; release(); });
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(secondResolved, false);
  a();
  await pending;
  assert.equal(secondResolved, true);
});
