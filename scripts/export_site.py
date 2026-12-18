#!/usr/bin/env python3
"""Export the public board JSON for the static Netlify site.

Reads catalyst.db (or --db), writes site/board.json with activity-only data:
team name, commits in the last 5 minutes, checkpoints hit, rank band. No scores,
no flags, no member data. Respects CATALYST_NOW like the Flask app.

Usage: python scripts/export_site.py [--db catalyst.db] [--out site]
"""
import argparse
import json
import os
import sqlite3
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

from app import config  # noqa: E402


def ranked(conn, cfg, now):
    rows = conn.execute("""
        SELECT t.*, COALESCE(s.total, 0) AS total
        FROM teams t LEFT JOIN scores s ON s.team_id = t.id
        WHERE COALESCE(t.disqualified, 0) = 0
        ORDER BY total DESC, t.name COLLATE NOCASE ASC
    """).fetchall()
    window_start, window_end = config.window(cfg)
    recent_seconds = cfg["board"].get("recent_window_minutes", 5) * 60
    hour_ago = now.timestamp() - recent_seconds
    bands = cfg["board"]["rank_bands"]
    out = []
    bucket_seconds = cfg["scoring"]["rhythm"]["bucket_minutes"] * 60
    n_buckets = int((window_end - window_start).total_seconds() // bucket_seconds)
    cp_total = len(cfg["scoring"]["checkpoints"]["at"])
    for i, r in enumerate(rows, start=1):
        last_hour = 0
        buckets = [0] * max(1, n_buckets)
        for c in conn.execute("SELECT author_date FROM commits WHERE team_id=?", (r["id"],)):
            if c["author_date"]:
                t = config.parse_ts(c["author_date"])
                if hour_ago < t.timestamp() <= now.timestamp():
                    last_hour += 1
                if window_start <= t <= window_end:
                    idx = int((t - window_start).total_seconds() // bucket_seconds)
                    if 0 <= idx < len(buckets):
                        buckets[idx] += 1
        cp_rows = {x["key"]: x["taken_at"] for x in
                   conn.execute("SELECT key, taken_at FROM checkpoints WHERE team_id=?", (r["id"],))}
        cp_flags = [bool(cp_rows.get(k)) for k in range(cp_total)]
        cp = sum(cp_flags)
        band = band_for(i, bands)
        out.append({
            "name": r["name"],
            "commits_recent": last_hour,
            "checkpoints_hit": cp,
            "checkpoint_total": cp_total,
            "checkpoint_flags": cp_flags,
            "spark": buckets,
            "band": band,
        })
    return out


def band_for(position, bands):
    if position <= bands[0]:
        return "Top %d" % position
    labels = []
    for k in range(len(bands) - 1):
        labels.append("%d–%d" % (bands[k] + 1, bands[k + 1]))
    labels.append("%d+" % (bands[-1] + 1))
    for j, edge in enumerate(bands[1:]):
        if position <= edge:
            return labels[j]
    return labels[-1]


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--db", default=os.path.join(ROOT, "catalyst.db"))
    ap.add_argument("--out", default=os.path.join(ROOT, "site"))
    ap.add_argument("--config", default=None)
    args = ap.parse_args(argv)
    cfg = config.load_config(args.config)
    now = config.now_utc()
    conn = sqlite3.connect(args.db)
    conn.row_factory = sqlite3.Row
    teams = ranked(conn, cfg, now)
    conn.close()
    payload = {
        "generated_at": config.iso(now),
        "refresh_seconds": cfg["board"]["refresh_seconds"],
        "recent_window_minutes": cfg["board"].get("recent_window_minutes", 5),
        "event": {"name": cfg["event"]["name"], "venue": cfg["event"]["venue"],
                  "window_start": cfg["event"]["window_start"],
                  "window_end": cfg["event"]["window_end"]},
        "as_of": config.iso(now),
        "teams": teams,
    }
    os.makedirs(args.out, exist_ok=True)
    out = os.path.join(args.out, "board.json")
    with open(out, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=1)
    print("wrote %s: %d teams at %s" % (out, len(teams), payload["as_of"]))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
