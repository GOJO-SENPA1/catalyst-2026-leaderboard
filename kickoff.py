#!/usr/bin/env python3
"""Kickoff: create one repo per team from the template, add members, record the
creation timestamp. That timestamp is the authoritative kickoff marker.

Usage:
  python kickoff.py --csv teams.csv --org catalyst-2026 --template catalyst-2026/team-template
  python kickoff.py --csv teams.csv --dry-run

teams.csv columns: team, members, repo_slug
  members is a semicolon separated list of GitHub logins.
"""
import argparse
import csv
import os
import sys

from app import config, db, ingest
from app.github import GitHub


def read_teams(path):
    out = []
    with open(path, newline="", encoding="utf-8") as f:
        for row in csv.DictReader(f):
            team = (row.get("team") or "").strip()
            slug = (row.get("repo_slug") or "").strip()
            members = [m.strip() for m in (row.get("members") or "").split(";") if m.strip()]
            if not team:
                continue
            if not slug:
                slug = "team-" + "".join(ch.lower() if ch.isalnum() else "-" for ch in team).strip("-")
            out.append({"team": team, "slug": slug, "members": members})
    return out


def sync_team_members(conn, gh, team_row, logins, dry_run=False):
    """Add newly rostered GitHub logins to an existing team's repo + DB.

    Returns the list of logins that were (or would be) added. Existing members
    are never touched, so the first kickoff can be re-run as people enroll.
    """
    known = {r["github_login"] for r in
             db.rows(conn, "SELECT github_login FROM team_members WHERE team_id=?",
                     (team_row["id"],)) if r["github_login"]}
    new = []
    for login in logins:
        if login.strip().lower() not in known:
            new.append(login.strip())
    if dry_run or gh is None:
        return new
    for login in new:
        gh.add_collaborator(team_row["repo_full_name"], login, permission="push")
        ingest.add_member(conn, team_row["id"], login)
    return new


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--csv", default="teams.csv")
    ap.add_argument("--org", default=None)
    ap.add_argument("--template", default=None)
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args(argv)

    cfg = config.load_config()
    org = args.org or cfg["event"]["github_org"]
    template = args.template or cfg["event"]["template_repo"]
    teams = read_teams(args.csv)
    print("kickoff: %d teams -> org %s (template %s)%s" % (len(teams), org, template,
                                                           " [dry run]" if args.dry_run else ""))
    conn = db.connect()
    db.init_db(conn)
    gh = None if args.dry_run else GitHub(conn=conn)

    created = 0
    for t in teams:
        existing = db.row(conn, "SELECT * FROM teams WHERE name=?", (t["team"],))
        if existing:
            new = sync_team_members(conn, gh, existing, t["members"], dry_run=args.dry_run)
            if not new:
                print("  ok (exists): %s" % t["team"])
            elif args.dry_run:
                print("  would add %s to %s" % (", ".join(new), t["team"]))
            else:
                print("  added %s to %s" % (", ".join(new), t["team"]))
            continue
        if args.dry_run:
            print("  would create %s/%s and add %s" % (org, t["slug"], ", ".join(t["members"]) or "no members"))
            continue
        repo = gh.create_from_template(template, org, t["slug"],
                                       description="%s — %s" % (cfg["event"]["name"], t["team"]))
        full_name = repo["full_name"]
        kickoff_at = repo.get("created_at") or config.iso(config.now_utc())
        try:
            import json as _json
            existing = gh.get_file(full_name, ".catalyst.json")
            marker = {"team_id": t["slug"], "install_command": "", "build_command": "", "run_command": ""}
            gh.put_file(full_name, ".catalyst.json", _json.dumps(marker, indent=2) + "\n",
                        "Set team marker", sha=existing.get("sha"))
        except Exception as exc:
            print("  warn: could not set .catalyst.json yet (%s)" % exc)
        for login in t["members"]:
            gh.add_collaborator(full_name, login, permission="push")
        team_id = ingest.create_team(conn, t["team"], t["slug"], repo_full_name=full_name,
                                     kickoff_at=kickoff_at)
        for login in t["members"]:
            ingest.add_member(conn, team_id, login)
        created += 1
        print("  created %s (%s)" % (full_name, kickoff_at))
    print("done: %d created" % created)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
