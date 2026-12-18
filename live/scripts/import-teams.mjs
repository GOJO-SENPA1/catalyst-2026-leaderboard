#!/usr/bin/env node
/**
 * Seed teams from a CSV or JSON list so the team picker starts populated.
 *
 *   node scripts/import-teams.mjs --csv ../teams.csv
 *   node scripts/import-teams.mjs --json ../site/teams.json
 *   node scripts/import-teams.mjs --csv ../teams.csv --db /data/live.db
 *
 * CSV: uses the column named "team" (case-insensitive) or the first column.
 * JSON: an array of strings or objects with a name/team field.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openDb, get, run, nowIso } from "../src/db.mjs";
import { loadConfig } from "../src/config.mjs";

const LIVE_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function parseArgs(argv) {
  const out = { csv: null, json: null, db: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--csv") out.csv = argv[++i];
    else if (a === "--json") out.json = argv[++i];
    else if (a === "--db") out.db = argv[++i];
    else if (a === "--help" || a === "-h") {
      console.log("Usage: node scripts/import-teams.mjs (--csv FILE | --json FILE) [--db PATH]");
      process.exit(0);
    } else {
      console.error(`Unknown argument: ${a}`);
      process.exit(1);
    }
  }
  return out;
}

function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n") {
      row.push(field);
      field = "";
      rows.push(row);
      row = [];
    } else if (ch !== "\r") {
      field += ch;
    }
  }
  if (field.length || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c.trim() !== ""));
}

function namesFromCsv(file) {
  const rows = parseCsv(fs.readFileSync(file, "utf8"));
  if (!rows.length) return [];
  const header = rows[0].map((c) => c.trim().toLowerCase());
  let col = header.findIndex((h) => h === "team" || h === "team_name" || h === "team name");
  let start = 1;
  if (col === -1) {
    col = 0;
    // no header row recognised: treat first row as data
    start = 0;
  }
  return rows.slice(start).map((r) => (r[col] || "").trim()).filter(Boolean);
}

function namesFromJson(file) {
  const data = JSON.parse(fs.readFileSync(file, "utf8"));
  const arr = Array.isArray(data) ? data : Array.isArray(data && data.teams) ? data.teams : [];
  return arr
    .map((item) => {
      if (typeof item === "string") return item.trim();
      if (item && typeof item === "object") return String(item.name || item.team || "").trim();
      return "";
    })
    .filter(Boolean);
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.csv && !args.json) {
    console.error("Pass --csv FILE or --json FILE");
    process.exit(1);
  }
  let cfg = null;
  try {
    cfg = loadConfig();
  } catch {
    cfg = null;
  }
  const dbPath = path.resolve(args.db || (cfg ? cfg.dbPath : path.join(LIVE_DIR, "data", "live.db")));
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const names = args.csv ? namesFromCsv(path.resolve(args.csv)) : namesFromJson(path.resolve(args.json));
  const db = openDb(dbPath);
  let added = 0;
  let skipped = 0;
  const now = nowIso();
  for (const raw of names) {
    const name = String(raw).replace(/[\u0000-\u001f\u007f]/g, "").replace(/\s+/g, " ").trim().slice(0, 40);
    if (!name) continue;
    const existing = get(db, "SELECT id FROM teams WHERE name = ? COLLATE NOCASE", name);
    if (existing) {
      skipped += 1;
      continue;
    }
    run(db, "INSERT INTO teams (name, created_at) VALUES (?, ?)", name, now);
    added += 1;
  }
  db.close();
  console.log(`Imported teams into ${dbPath}: ${added} added, ${skipped} already present (${names.length} read).`);
}

main();
