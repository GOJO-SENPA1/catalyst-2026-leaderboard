// Fetch every enrollment from the Netlify Blobs store into enrollments.json.
// Uses the Netlify personal access token (env or .env): NETLIFY_AUTH_TOKEN + NETLIFY_SITE_ID.
//
//   node scripts/fetch_enrollments.mjs [out.json]
import fs from "node:fs";
import { getStore } from "@netlify/blobs";

try { process.loadEnvFile(".env"); } catch (_) { /* no .env is fine */ }

const siteID = process.env.NETLIFY_SITE_ID;
const token = process.env.NETLIFY_AUTH_TOKEN;
if (!siteID || !token) {
  console.error("Set NETLIFY_SITE_ID and NETLIFY_AUTH_TOKEN (env or .env).");
  process.exit(1);
}
const outPath = process.argv[2] || "enrollments.json";
const store = getStore({ name: "enrollments", siteID, token, consistency: "strong" });
const { blobs } = await store.list();
const rows = [];
for (const b of blobs) {
  const v = await store.get(b.key, { type: "json" });
  if (v) rows.push(v);
}
rows.sort((a, b) => String(a.at || "").localeCompare(String(b.at || "")));
fs.writeFileSync(outPath, JSON.stringify(rows, null, 1));
console.log(`wrote ${rows.length} enrollments to ${outPath}`);
for (const r of rows) {
  console.log(`  ${r.login}  team=${r.team || "-"}  name=${r.display_name || "-"}  ${r.status}`);
}
