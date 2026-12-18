import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { all, openDb, run } from "../src/db.mjs";
import { parseTeamNames, importTeamNames, syncRosterFile } from "../src/roster.mjs";
import { makeCfg, makeTempDir, startApp, httpReq } from "./helpers.mjs";

function tempJson(value) {
  const dir = makeTempDir("catalyst-roster-");
  const file = path.join(dir, "teams.json");
  fs.writeFileSync(file, JSON.stringify(value));
  return file;
}

async function waitFor(fn, ms = 2000) {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > ms) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 15));
  }
}

test("parseTeamNames handles strings, objects, {teams}, blanks and 40-char cap", () => {
  assert.deepEqual(parseTeamNames([" Alpha Bits ", "Koshi   Coders", "", 42, null]), [
    "Alpha Bits",
    "Koshi Coders",
  ]);
  assert.deepEqual(parseTeamNames({ teams: [{ name: "Team A" }, { team: "Team B" }] }), ["Team A", "Team B"]);
  const long = "x".repeat(80);
  assert.equal(parseTeamNames([long])[0].length, 40);
  assert.deepEqual(parseTeamNames(null), []);
});

test("importTeamNames is case-insensitive idempotent and skips existing teams", () => {
  const cfg = makeCfg();
  const db = openDb(cfg.dbPath);
  assert.deepEqual(importTeamNames(db, ["Koshi Coders", "koshi coders", "Alpha Bits"], { nowMs: 1 }), {
    added: 2,
    skipped: 1,
  });
  assert.deepEqual(importTeamNames(db, ["KOSHI CODERS", "New Team"]), { added: 1, skipped: 1 });
  assert.deepEqual(
    all(db, "SELECT name FROM teams ORDER BY name").map((r) => r.name),
    ["Alpha Bits", "Koshi Coders", "New Team"],
  );
  // A team an admin retired is not resurrected by the next roster sync.
  run(db, "INSERT INTO retired_team_names (name, retired_at) VALUES ('Retired Team', 'x')");
  assert.deepEqual(importTeamNames(db, ["retired team", "Another Team"]), { added: 1, skipped: 1 });
  assert.deepEqual(
    all(db, "SELECT name FROM teams ORDER BY name").map((r) => r.name),
    ["Alpha Bits", "Another Team", "Koshi Coders", "New Team"],
  );
  db.close();
});

test("startup imports TEAM_SEED_FILE into the team picker", async () => {
  const file = tempJson(["Koshi Coders", "Alpha Bits", "koshi coders"]);
  const cfg = makeCfg({ TEAM_SEED_FILE: file });
  const started = await startApp(cfg);
  try {
    const names = all(started.app.db, "SELECT name FROM teams ORDER BY name").map((r) => r.name);
    assert.deepEqual(names, ["Alpha Bits", "Koshi Coders"]);
  } finally {
    await started.close();
  }
});

test("TEAM_SEED_URL is fetched at startup and understands {teams:[...]}", async () => {
  const server = http.createServer((req, res) => {
    const body = JSON.stringify({ teams: [{ name: "Remote Team" }, "Second Team"] });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(body);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const cfg = makeCfg({ TEAM_SEED_URL: `http://127.0.0.1:${port}/teams.json` });
  const started = await startApp(cfg);
  try {
    await waitFor(() =>
      all(started.app.db, "SELECT name FROM teams ORDER BY name").some((r) => r.name === "Remote Team"),
    );
    const names = all(started.app.db, "SELECT name FROM teams ORDER BY name").map((r) => r.name);
    assert.deepEqual(names, ["Remote Team", "Second Team"]);
  } finally {
    await started.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("unreachable TEAM_SEED_URL and unreadable file are non-fatal", async () => {
  const cfg = makeCfg({
    TEAM_SEED_URL: "http://127.0.0.1:1/teams.json",
    TEAM_SEED_FILE: "/nonexistent/teams.json",
  });
  const started = await startApp(cfg);
  try {
    const lb = await httpReq(started.base, "/api/leaderboard");
    assert.equal(lb.status, 200);
    assert.equal(lb.json.individuals.length, 0);
    assert.equal(syncRosterFile(started.app.db, "/nonexistent/teams.json").added, 0);
  } finally {
    await started.close();
  }
});
