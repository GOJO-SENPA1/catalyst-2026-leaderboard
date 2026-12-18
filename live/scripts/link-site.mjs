#!/usr/bin/env node
/**
 * Wire the live board into the static Netlify site once the Node host exists:
 *   1. site/index.html  -> adds a "Live code time →" link (href="/live")
 *   2. netlify.toml     -> adds a 302 redirect /live -> <node-host>/live
 *
 *   node scripts/link-site.mjs https://catalyst-live.onrender.com
 *
 * Idempotent: running it again updates nothing if the pieces are already there.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const LIVE_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const REPO_ROOT = path.dirname(LIVE_DIR);
const INDEX = path.join(REPO_ROOT, "site", "index.html");
const NETLIFY = path.join(REPO_ROOT, "netlify.toml");

function usage() {
  console.log("Usage: node scripts/link-site.mjs https://<node-host>");
  process.exit(1);
}

const arg = process.argv[2];
if (!arg || arg === "--help" || arg === "-h") usage();
let origin;
try {
  origin = new URL(arg);
} catch {
  console.error(`Not a valid URL: ${arg}`);
  process.exit(1);
}
if (origin.protocol !== "https:" && origin.protocol !== "http:") {
  console.error("The live URL must be http(s).");
  process.exit(1);
}
if (arg.includes("<") || arg.includes(">")) {
  console.error("Replace <node-host> with the real hostname first.");
  process.exit(1);
}
origin.pathname = origin.pathname.replace(/\/+$/, "");
origin.hash = "";
origin.search = "";
const base = origin.toString().replace(/\/+$/, "");

// 1. site/index.html link
let indexHtml = fs.readFileSync(INDEX, "utf8");
if (indexHtml.includes('href="/live"')) {
  console.log("site/index.html already links to /live");
} else {
  const needle = '<a href="join.html">Join the room →</a>';
  if (!indexHtml.includes(needle)) {
    console.error("Could not find the Join link in site/index.html; add the /live link by hand.");
  } else {
    indexHtml = indexHtml.replace(needle, `${needle} · <a href="/live">Live code time →</a>`);
    fs.writeFileSync(INDEX, indexHtml);
    console.log("site/index.html: added Live code time → link");
  }
}

// 2. netlify.toml redirect
let toml = fs.readFileSync(NETLIFY, "utf8");
if (/from\s*=\s*"\/live"/.test(toml)) {
  console.log("netlify.toml already has a /live redirect");
} else {
  const block = `\n# Live code-time board (WakaTime Node service)\n[[redirects]]\n  from = "/live"\n  to = "${base}/live"\n  status = 302\n  force = false\n`;
  if (!toml.endsWith("\n")) toml += "\n";
  toml += block;
  fs.writeFileSync(NETLIFY, toml);
  console.log(`netlify.toml: added /live -> ${base}/live (302)`);
}
console.log("Done. Redeploy the Netlify site (the refresh workflow or netlify deploy) to apply.");
