#!/usr/bin/env node
/**
 * Connect the static Catalyst site to the live WakaTime Node host.
 *
 * The site wiring is already in the repo:
 *   - site/index.html footer links to /live ("Live code time →")
 *   - netlify/functions/live.mjs serves /live and 302s to process.env.LIVE_URL
 *     (or a friendly holding page when LIVE_URL is not set yet)
 *
 * This script (1) makes sure the footer link exists, and (2) with a URL argument
 * sets LIVE_URL on the Netlify site through the Netlify API using
 * NETLIFY_AUTH_TOKEN and NETLIFY_SITE_ID (process env, repo .env, or
 * .netlify/state.json). No file edits or manual Netlify clicks are needed once
 * the Node host URL is known.
 *
 *   node live/scripts/link-site.mjs https://<node-host>
 *   node live/scripts/link-site.mjs https://<node-host> --no-netlify
 *   node live/scripts/link-site.mjs            # check wiring / print instructions
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const LIVE_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const REPO_ROOT = path.dirname(LIVE_DIR);
const INDEX = path.join(REPO_ROOT, "site", "index.html");
const LIVE_LINK = '<a class="live" href="/live">Live code time →</a>';
const NETLIFY_API = "https://api.netlify.com/api/v1";

function usage() {
  console.log("Usage: node live/scripts/link-site.mjs [https://<node-host>] [--no-netlify]");
}

function readEnvFile(file) {
  const out = {};
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return out;
  }
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || !line.includes("=")) continue;
    const eq = line.indexOf("=");
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key) out[key] = value;
  }
  return out;
}

function localEnv() {
  // Later files win within local files; real process env always wins afterwards.
  return {
    ...readEnvFile(path.join(REPO_ROOT, ".env")),
    ...readEnvFile(path.join(LIVE_DIR, ".env")),
  };
}

function normalizeLiveUrl(raw) {
  const value = String(raw || "").trim();
  if (!value) return null;
  if (/[<>\s]/.test(value)) return null;
  let url;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && /^(localhost|127\.0\.0\.1)$/i.test(url.hostname))) {
    return null;
  }
  if (url.username || url.password) return null;
  url.hash = "";
  url.search = "";
  url.pathname = url.pathname.replace(/\/+$/, "");
  return url.toString().replace(/\/+$/, "");
}

function ensureFooterLink() {
  let html = fs.readFileSync(INDEX, "utf8");
  if (html.includes('href="/live"')) {
    console.log("site/index.html already links to /live");
    return;
  }
  const joinRe = /<a\b[^>]*href="join\.html"[^>]*>[^<]*<\/a>/;
  const match = html.match(joinRe);
  if (!match) {
    throw new Error("Could not find the join.html link in site/index.html; add the /live link by hand.");
  }
  html = html.replace(joinRe, `${match[0]}\n    ${LIVE_LINK}`);
  fs.writeFileSync(INDEX, html);
  console.log("site/index.html: added Live code time → link");
}

function credentials(envFile) {
  const token = process.env.NETLIFY_AUTH_TOKEN || envFile.NETLIFY_AUTH_TOKEN || "";
  let siteId = process.env.NETLIFY_SITE_ID || envFile.NETLIFY_SITE_ID || "";
  if (!siteId) {
    try {
      const state = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, ".netlify", "state.json"), "utf8"));
      siteId = state.siteId || "";
    } catch {
      /* ignore */
    }
  }
  return { token, siteId };
}

async function api(token, method, pathname, body) {
  const res = await fetch(NETLIFY_API + pathname, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }
  if (!res.ok) {
    const detail = typeof parsed === "string" ? parsed : parsed && (parsed.message || JSON.stringify(parsed));
    throw new Error(`Netlify API ${method} ${pathname.split("?")[0]} -> ${res.status} ${String(detail || "").slice(0, 300)}`);
  }
  return parsed;
}

async function setNetlifyLiveUrl({ token, siteId, value }) {
  const site = await api(token, "GET", `/sites/${encodeURIComponent(siteId)}`);
  const accountSlug = site.account_slug || site.account_name;
  if (!accountSlug) throw new Error("Netlify site response had no account slug");
  const envVars = await api(token, "GET", `/sites/${encodeURIComponent(siteId)}/env`);
  const exists = Array.isArray(envVars) && envVars.some((e) => e.key === "LIVE_URL");
  const entry = {
    key: "LIVE_URL",
    scopes: ["builds", "functions", "runtime"],
    values: [{ value, context: "all" }],
  };
  if (exists) {
    await api(
      token,
      "PUT",
      `/accounts/${encodeURIComponent(accountSlug)}/env/LIVE_URL?site_id=${encodeURIComponent(siteId)}`,
      entry,
    );
  } else {
    await api(
      token,
      "POST",
      `/accounts/${encodeURIComponent(accountSlug)}/env?site_id=${encodeURIComponent(siteId)}`,
      [entry],
    );
  }
  return { accountSlug, siteName: site.name || siteId };
}

async function main() {
  const args = process.argv.slice(2);
  let noNetlify = false;
  let rawUrl = "";
  for (const arg of args) {
    if (arg === "--no-netlify") noNetlify = true;
    else if (arg === "--help" || arg === "-h") return usage();
    else if (!rawUrl) rawUrl = arg;
    else {
      console.error(`Unknown argument: ${arg}`);
      usage();
      process.exit(1);
    }
  }

  ensureFooterLink();
  console.log("netlify/functions/live.mjs handles /live -> LIVE_URL (no netlify.toml edit needed)");

  if (!rawUrl) {
    console.log("\nPass the Node host URL to set LIVE_URL on the Netlify site:");
    console.log("  node live/scripts/link-site.mjs https://<node-host>");
    console.log("Or set LIVE_URL manually in Netlify -> Site configuration -> Environment variables.");
    return;
  }
  const value = normalizeLiveUrl(rawUrl);
  if (!value) {
    console.error(`Not a usable live URL: ${rawUrl}`);
    console.error("Use https://<node-host> (or a full https://<node-host>/live). No placeholders or angle brackets.");
    process.exit(1);
  }

  if (noNetlify) {
    console.log(`\nSet this in Netlify -> Site configuration -> Environment variables:\n  LIVE_URL=${value}`);
    return;
  }

  const { token, siteId } = credentials(localEnv());
  if (!token || !siteId) {
    console.log(`\nNetlify credentials not found (NETLIFY_AUTH_TOKEN / NETLIFY_SITE_ID / .netlify/state.json).`);
    console.log(`Set this manually in Netlify -> Site configuration -> Environment variables:\n  LIVE_URL=${value}`);
    return;
  }
  try {
    const res = await setNetlifyLiveUrl({ token, siteId, value });
    console.log(`\nLIVE_URL=${value} set on Netlify site ${res.siteName} (${res.accountSlug}).`);
    console.log("The /live function will redirect after the next Netlify deploy (the 5-minute refresh workflow deploys automatically).");
  } catch (err) {
    console.error(`\nCould not update Netlify env automatically: ${err.message}`);
    console.error(`Set this manually in Netlify -> Site configuration -> Environment variables:\n  LIVE_URL=${value}`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
