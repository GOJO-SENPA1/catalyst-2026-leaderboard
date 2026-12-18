import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import liveHandler, { resolveLiveTarget, config as liveConfig } from "../../netlify/functions/live.mjs";

const LIVE_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const REPO_ROOT = path.dirname(LIVE_DIR);

async function withLiveUrl(value, fn) {
  const prev = process.env.LIVE_URL;
  if (value === undefined) delete process.env.LIVE_URL;
  else process.env.LIVE_URL = value;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.LIVE_URL;
    else process.env.LIVE_URL = prev;
  }
}

test("resolveLiveTarget normalizes origins, full URLs and rejects placeholders", () => {
  assert.equal(resolveLiveTarget("https://catalyst-live.onrender.com"), "https://catalyst-live.onrender.com/live");
  assert.equal(resolveLiveTarget("https://catalyst-live.onrender.com/"), "https://catalyst-live.onrender.com/live");
  assert.equal(resolveLiveTarget("https://catalyst-live.onrender.com/live"), "https://catalyst-live.onrender.com/live");
  assert.equal(resolveLiveTarget("https://example.com/live/"), "https://example.com/live");
  assert.equal(resolveLiveTarget("catalyst-live.example.com"), "https://catalyst-live.example.com/live");
  assert.equal(resolveLiveTarget("http://localhost:3000"), "http://localhost:3000/live");
  assert.equal(resolveLiveTarget("http://127.0.0.1:3000/live"), "http://127.0.0.1:3000/live");
  assert.equal(resolveLiveTarget(""), null);
  assert.equal(resolveLiveTarget("https://<node-host>"), null);
  assert.equal(resolveLiveTarget("ftp://example.com"), null);
  assert.equal(resolveLiveTarget("http://example.com"), null); // plain HTTP only for localhost
  assert.equal(resolveLiveTarget("https://user:pass@example.com"), null);
});

test("Netlify /live function redirects when LIVE_URL is set, holds without it, rejects POST", async () => {
  assert.deepEqual(liveConfig, { path: "/live" });

  const missing = await withLiveUrl(undefined, async () => liveHandler(new Request("https://site.test/live")));
  assert.equal(missing.status, 503);
  assert.match(missing.headers.get("content-type"), /text\/html/);
  assert.match(await missing.text(), /Live code time is not open yet/);

  const placeholder = await withLiveUrl("https://<node-host>", async () => liveHandler(new Request("https://site.test/live")));
  assert.equal(placeholder.status, 503);

  const redirect = await withLiveUrl("https://catalyst-live.onrender.com", async () =>
    liveHandler(new Request("https://site.test/live")),
  );
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.get("location"), "https://catalyst-live.onrender.com/live");
  assert.equal(redirect.headers.get("cache-control"), "no-store");

  const post = await withLiveUrl("https://catalyst-live.onrender.com", async () =>
    liveHandler(new Request("https://site.test/live", { method: "POST" })),
  );
  assert.equal(post.status, 405);
});

test("the static site links to /live and the function lives beside the join function", () => {
  const index = fs.readFileSync(path.join(REPO_ROOT, "site", "index.html"), "utf8");
  assert.match(index, /<a class="live" href="\/live">Live code time →<\/a>/);
  assert.match(index, /<a class="join" href="join\.html">Join the room →<\/a>/);
  assert.ok(fs.existsSync(path.join(REPO_ROOT, "netlify", "functions", "live.mjs")));
  // The live page links back to the main board and join page.
  const liveHtml = fs.readFileSync(path.join(LIVE_DIR, "public", "live.html"), "utf8");
  assert.match(liveHtml, /https:\/\/catalyst-2026-320\.netlify\.app\//);
  assert.match(liveHtml, /href="\/me"/);
});
