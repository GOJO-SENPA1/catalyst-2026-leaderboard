#!/usr/bin/env python3
"""Auto-build teams.csv from enrollments: the join page collects GitHub username,
display name and team name; nobody is left out.

Sources merged:
  - enrollments.json  (from Netlify Blobs via scripts/fetch_enrollments.mjs)
  - enrollments table (local Flask /join, if catalyst.db has it)
  - team directory CSV (.private/team-directory.csv, from the form export: team
    names, confirmed counts, member real names)

Rules:
  - team typed by participant: matched case-insensitively to the directory;
    an unknown typed name creates that team (never dropped).
  - no team typed, but display name matches a directory member name exactly:
    assigned to that member's team (only when unambiguous).
  - still no team: goes to the "singles" list for organisers to match (Rulebook 2:
    teams are 2 to 4 people; there is no solo entry). Nobody is silently dropped.
  - participants with failed invite status are ignored; pending/invited/member kept.
  - entries outside the size band (<2 or >4) are kept and reported (not silently cut).

Outputs:
  - teams.csv      team,members,repo_slug   (feed directly to kickoff.py)
  - site/teams.json  team names only        (datalist for the join page)
  - a JSON report (stdout) listing unmatched names, singles to match, size warnings, gaps in
    directory teams (confirmed members without an enrolled GitHub account).
"""
import argparse
import csv
import json
import os
import re
import sqlite3
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
VALID_STATUS = {"invited", "already_member", "pending"}
MAX_TEAM = 4
SLUG_RE = re.compile(r"[^a-z0-9]+")


def norm(s):
    return re.sub(r"\s+", " ", (s or "").strip()).casefold()


def load_directory(path):
    teams = []
    if not path or not os.path.exists(path):
        return teams
    with open(path, newline="", encoding="utf-8-sig") as f:
        for row in csv.DictReader(f):
            name = (row.get("Team name") or "").strip()
            if not name:
                continue
            members = [m.strip() for m in (row.get("Member names") or "").split(";") if m.strip()]
            try:
                confirmed = int((row.get("Confirmed members") or "").strip() or len(members))
            except ValueError:
                confirmed = len(members)
            teams.append({
                "name": name, "key": norm(name), "members": members,
                "member_keys": {norm(m) for m in members if m.strip()},
                "confirmed": confirmed, "status": (row.get("Status") or "").strip(),
            })
    return teams


def load_local_enrollments(db_path):
    if not db_path or not os.path.exists(db_path):
        return []
    try:
        conn = sqlite3.connect(db_path)
        conn.row_factory = sqlite3.Row
        rows = conn.execute("SELECT github_login, display_name, team, status, updated_at FROM enrollments").fetchall()
        conn.close()
    except sqlite3.Error:
        return []
    return [{"login": r["github_login"], "display_name": r["display_name"], "team": r["team"],
             "status": r["status"], "at": r["updated_at"]} for r in rows]


def load_enrollments(path, db_path=None):
    items = []
    if path and os.path.exists(path):
        with open(path, encoding="utf-8") as f:
            items.extend(json.load(f))
    items.extend(load_local_enrollments(db_path))
    return items


def slug_for(name, used):
    base = SLUG_RE.sub("-", name.lower()).strip("-") or "team"
    base = ("team-" + base)[:80].rstrip("-")
    slug, i = base, 2
    while slug in used:
        slug = "%s-%d" % (base, i)
        i += 1
    used.add(slug)
    return slug


def build(directory, enrollments):
    directory = [dict(t) for t in directory]
    by_key = {t["key"]: t for t in directory}
    name_to_teams = {}
    for t in directory:
        for mk in t["member_keys"]:
            name_to_teams.setdefault(mk, []).append(t)

    # one row per GitHub login; prefer invited/already_member over pending, newest last
    rank = {"already_member": 3, "invited": 2, "pending": 1}
    valid = {}
    for e in enrollments:
        login = (e.get("login") or "").strip().lower()
        status = (e.get("status") or "").lower()
        if not login or status not in VALID_STATUS:
            continue
        prev = valid.get(login)
        if prev is None or (rank.get(status, 0), e.get("at") or "") >= (rank.get(prev.get("status"), 0), prev.get("at") or ""):
            valid[login] = e

    grouped = {}   # team key -> list of logins
    team_obj = {}  # team key -> display name
    report = {"enrollments": len(valid), "teams": 0, "singles": [], "matched_by_name": [],
              "unknown_team": [], "ambiguous_name": [], "oversized": [], "undersized": [],
              "directory_gaps": [], "failed_ignored": []}

    for e in enrollments:
        if (e.get("status") or "").lower() not in VALID_STATUS and (e.get("login") or "").strip():
            report["failed_ignored"].append(e.get("login"))

    for login, e in sorted(valid.items()):
        raw_team = (e.get("team") or "").strip()
        display_name = (e.get("display_name") or "").strip()
        team = None
        if raw_team:
            team = by_key.get(norm(raw_team))
            if team is None:
                team = {"name": raw_team, "key": norm(raw_team), "members": [], "member_keys": set(),
                        "confirmed": 1, "new": True}
                by_key[team["key"]] = team
                directory.append(team)
                report["unknown_team"].append({"login": login, "typed": raw_team})
        elif display_name and norm(display_name) in name_to_teams:
            cands = name_to_teams[norm(display_name)]
            if len({c["key"] for c in cands}) == 1:
                team = cands[0]
                report["matched_by_name"].append({"login": login, "name": display_name, "team": team["name"]})
            else:
                report["ambiguous_name"].append({"login": login, "name": display_name,
                                                 "teams": [c["name"] for c in cands]})
        if team is None:
            # Rulebook 2: no solo entry. Organisers match registered singles into a team.
            report["singles"].append({"login": login, "name": display_name})
            continue
        else:
            team_obj[team["key"]] = team["name"]
            grouped.setdefault(team["key"], []).append(login)

    for key, names in grouped.items():
        if len(names) > MAX_TEAM:
            report["oversized"].append({"team": team_obj[key], "members": len(names),
                                        "limit": MAX_TEAM})
        elif len(names) < 2:
            report["undersized"].append({"team": team_obj[key], "members": len(names),
                                         "needs": "2–4 per rulebook"})
    enrolled_team_keys = set(grouped)
    for t in directory:
        if t["key"] not in enrolled_team_keys and not t.get("new"):
            report["directory_gaps"].append({"team": t["name"], "confirmed": t.get("confirmed", 0),
                                             "enrolled_github": 0})

    used = set()
    rows = []
    for key in sorted(grouped, key=lambda k: norm(team_obj[k])):
        name = team_obj[key]
        rows.append({"team": name, "members": sorted(grouped[key]),
                     "repo_slug": slug_for(name, used)})
    report["teams"] = len(rows)
    return rows, report, [t["name"] for t in directory]


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--directory", default=os.path.join(ROOT, ".private", "team-directory.csv"))
    ap.add_argument("--enrollments", default=os.path.join(ROOT, "enrollments.json"))
    ap.add_argument("--db", default=os.path.join(ROOT, "catalyst.db"))
    ap.add_argument("--out", default=os.path.join(ROOT, "teams.csv"))
    ap.add_argument("--public-teams", default=os.path.join(ROOT, "site", "teams.json"))
    args = ap.parse_args(argv)

    directory = load_directory(args.directory)
    enrollments = load_enrollments(args.enrollments, args.db)
    rows, report, names = build(directory, enrollments)

    with open(args.out, "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["team", "members", "repo_slug"])
        for r in rows:
            w.writerow([r["team"], ";".join(r["members"]), r["repo_slug"]])
    public = sorted({n for n in names if n}, key=str.casefold)
    os.makedirs(os.path.dirname(args.public_teams), exist_ok=True)
    with open(args.public_teams, "w", encoding="utf-8") as f:
        json.dump(public, f, ensure_ascii=False, indent=1)

    print("wrote %s: %d teams, %d enrolled GitHub users" % (args.out, len(rows), report["enrollments"]))
    print("wrote %s: %d team names" % (args.public_teams, len(public)))
    if report["singles"]:
        print("singles to match into teams (no team given): %s" % ", ".join(x["login"] for x in report["singles"]))
    if report["undersized"]:
        print("WARNING teams with fewer than 2 members: %s" % report["undersized"])
    if report["unknown_team"]:
        print("new teams typed by participants: %s" % ", ".join(x["typed"] for x in report["unknown_team"]))
    if report["oversized"]:
        print("WARNING oversized (>%d): %s" % (MAX_TEAM, report["oversized"]))
    if report["directory_gaps"]:
        print("directory teams with no enrolled GitHub account yet: %d (see report)" % len(report["directory_gaps"]))
    print(json.dumps(report, ensure_ascii=False, indent=1))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
