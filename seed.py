#!/usr/bin/env python3
"""Seed the database with fake teams, commits and checkpoints so the whole
thing can be demoed and tested before the event.

Usage:
  python seed.py --teams 24 --reset
Then for a demo during the event window:
  CATALYST_NOW=2026-12-20T10:30:00+05:45 python -m app
"""
import argparse
import hashlib
import os
import random
from datetime import timedelta

from app import checkpoints as cp_mod
from app import config, db, ingest, worker

NAMES = [
    "Alpha Bits", "Birat Builders", "Koshi Coders", "Null Pointers", "Team Pipal",
    "Byte Bhai", "Momo Mechanics", "Saptakoshi Solvers", "Data Didi", "Lambda Lads",
    "Himalayan Hackers", "Sano Genius", "Dharan Devs", "Itahari Innovators",
    "Morang Makers", "Coder Chai", "Rato Robots", "NePal Nerds", "Tarahara Tech",
    "Bijay Brigade", "Mitho Models", "Karnali Kernels", "Terai Transformers", "Hack Chautari",
]


def sha(*parts):
    return hashlib.sha1("|".join(parts).encode()).hexdigest()


def code(tag, n_files, n_lines, prefix=""):
    files = {}
    for i in range(n_files):
        lines = [f"# {prefix}{tag} file {i}"]
        lines += [f"{tag}_{i}_{j} = {j * 3}" for j in range(n_lines)]
        files[f"src/{prefix}{tag}_{i}.py"] = "\n".join(lines) + "\n"
    return files


def snapshot_files(files):
    return cp_mod.normalize_files([{"path": p, "content": c} for p, c in files.items()])


def make_commit(team_id, when, login, email, message, files=None, additions=None, deletions=0):
    return {
        "sha": sha(str(team_id), config.iso(when), login, message),
        "author_login": login,
        "author_email": email,
        "author_name": login.title(),
        "author_date": config.iso(when),
        "committer_date": config.iso(when),
        "committer_login": login,
        "message": message,
        "files_changed": len(files) if files else 1,
        "additions": additions if additions is not None else 12,
        "deletions": deletions,
        "files": files or [],
    }


def seed(conn, cfg, n_teams=24, rng=None):
    rng = rng or random.Random(2026)
    start, end = config.window(cfg)
    cp_times = [config.parse_ts(x) for x in cfg["scoring"]["checkpoints"]["at"]]
    org = cfg["event"]["github_org"]

    traits = ["steady", "steady", "late_dump", "solo", "inactive", "giant_first",
              "pre_kickoff", "secrets", "fork", "outsider", "rewrite", "submitted_elsewhere",
              "no_mvp", "vanish"]

    teams = []
    for i in range(n_teams):
        name = NAMES[i % len(NAMES)] + ("" if i < len(NAMES) else " %d" % (i // len(NAMES) + 1))
        slug = "team-%02d" % (i + 1)
        trait = traits[i % len(traits)] if i < len(traits) else rng.choice(traits[:6])
        kickoff = start + timedelta(minutes=5 + rng.randint(0, 20))
        tid = ingest.create_team(conn, name, slug, repo_full_name=f"{org}/{slug}",
                                 kickoff_at=kickoff)
        members = [f"team{i + 1}_a", f"team{i + 1}_b"]
        if trait != "solo":
            members.append(f"team{i + 1}_c")
            members.append(f"team{i + 1}_d")
        for m in members:
            ingest.add_member(conn, tid, m, email=f"{m}@example.com")
        teams.append({"id": tid, "name": name, "slug": slug, "kickoff": kickoff,
                      "members": members, "trait": trait})

    # fork pair: team with trait fork copies the previous team's tree
    for i, t in enumerate(teams):
        if t["trait"] == "fork" and i > 0:
            conn.execute("UPDATE teams SET repo_fork=1, repo_parent=? WHERE id=?",
                         (f"{org}/{teams[i - 1]['slug']}", t["id"]))

    commits_by_team = {}
    for t in teams:
        t["commits"] = []
        members = t["members"]
        trait = t["trait"]
        n_commits = {"late_dump": 14, "steady": 22}.get(trait, 10)
        if trait == "late_dump":
            times = [end - timedelta(minutes=rng.randint(2, 28)) for _ in range(n_commits)]
        elif trait == "steady":
            times = sorted(t["kickoff"] + timedelta(minutes=int((end - t["kickoff"]).total_seconds() / 60 * k / n_commits))
                           for k in range(n_commits))
        else:
            times = sorted(t["kickoff"] + timedelta(minutes=rng.randint(30, int((end - t["kickoff"]).total_seconds() / 60) - 30))
                           for _ in range(n_commits))
        for k, when in enumerate(times):
            if trait == "solo":
                login = members[0]
            elif trait == "inactive":
                login = members[0] if k % 2 == 0 else members[1]
            elif trait == "giant_first":
                login = members[k % 2]
            else:
                login = members[k % len(members)]
            files = []
            if trait == "secrets" and k == 3:
                files = [{"path": "config.py", "additions": 3, "deletions": 0,
                          "patch": '+AWS_KEY = "AKIAIOSFODNN7EXAMPLE"\n+other = 1'}]
            if trait == "giant_first" and k == 0:
                files = [{"path": f"src/gen_{j}.py", "additions": 60, "deletions": 0,
                          "patch": "+" + "x = 1\n" * 60} for j in range(60)]
            adds = 60 if trait == "giant_first" and k == 0 else 12
            c = make_commit(t["id"], when, login, f"{login}@example.com", f"commit {k}", files=files,
                            additions=adds)
            t["commits"].append(c)
        if trait == "pre_kickoff":
            c = make_commit(t["id"], t["kickoff"] - timedelta(hours=1), members[0],
                            f"{members[0]}@example.com", "initial import", additions=80)
            t["commits"].append(c)
        if trait == "outsider":
            c = make_commit(t["id"], t["kickoff"] + timedelta(hours=2), "random_stranger",
                            "stranger@example.com", "helping hand", additions=25)
            t["commits"].append(c)
        ingest.ingest_commits(conn, t["id"], t["commits"], now=end)

        if trait == "rewrite":
            old = sha(str(t["id"]), "old-history")
            ingest.record_event(conn, t["id"], "history_rewrite",
                                {"shas": [old, sha(str(t["id"]), "old-history-2")],
                                 "head": t["commits"][-1]["sha"] if t["commits"] else None}, now=end)
        if trait == "submitted_elsewhere":
            conn.execute("UPDATE teams SET submitted_repo=? WHERE id=?",
                         ("outside-org/%s-final" % t["slug"], t["id"]))
        conn.execute("UPDATE teams SET head_sha=?, tree_sha=?, repo_created_at=?, head_seen_at=? WHERE id=?",
                     (t["commits"][-1]["sha"] if t["commits"] else None,
                      sha("tree", str(t["id"]), trait), config.iso(t["kickoff"]), config.iso(end), t["id"]))
        conn.commit()

    # checkpoints
    for t in teams:
        trait = t["trait"]
        base = code(t["slug"], 2, 12)
        for key, at in enumerate(cp_times):
            if trait == "late_dump" and key < 3:
                files = {}
            elif trait == "no_mvp" and key == 0:
                files = {}
            elif trait == "vanish" and key == 3:
                files = code("replacement_" + t["slug"], 3, 20)
            else:
                files = dict(base)
                files[f"src/step_{key}.py"] = "\n".join(
                    [f"# {t['slug']} step {key}"] + [f"step_{key}_{j} = {j}" for j in range(12 + key * 6)]
                ) + "\n"
                if trait == "steady" and key >= 1:
                    for k in range(1, key + 1):
                        files[f"src/feature_{k}.py"] = "\n".join(
                            [f"# feature {k}"] + [f"f{k}_{j} = {j}" for j in range(10)]
                        ) + "\n"
            cp_mod.store_checkpoint(conn, t["id"], key, cfg, snapshot_files(files),
                                    commit_sha=t["commits"][-1]["sha"] if t["commits"] else None,
                                    taken_at=at + timedelta(minutes=2), run_ok=True,
                                    run_output="npm start: ok (seed)")
    return teams


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--teams", type=int, default=24)
    ap.add_argument("--reset", action="store_true")
    args = ap.parse_args(argv)
    cfg = config.load_config()
    path = config.db_path()
    if args.reset and os.path.exists(path):
        os.remove(path)
    conn = db.connect(path)
    db.init_db(conn)
    if db.row(conn, "SELECT COUNT(*) AS n FROM teams")["n"]:
        print("database already has teams; use --reset")
        return 0
    teams = seed(conn, cfg, n_teams=args.teams)
    now = config.parse_ts(cfg["event"]["window_end"]) + timedelta(hours=1)
    res = worker.run_cycle(conn, cfg, gh=None, now=now)
    print("seeded %d teams; scores=%s flags=%s" % (len(teams), res["scores"], res["flags"]))
    print("demo: CATALYST_NOW=%s python -m app" % config.iso(now))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
