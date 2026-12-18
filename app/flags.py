"""Fair-play flags. Advisory only: a flag never changes a score.

Rules implemented:
  repo_not_created_by_us, fork_of_team_repo, commits_before_kickoff,
  giant_first_commit, force_push_or_history_rewrite, non_team_pusher,
  committed_secrets, inactive_member.
"""
import hashlib
import re
from datetime import timedelta

from . import config
from . import db

SEVERITY = {
    "repo_not_created_by_us": "serious",
    "fork_of_team_repo": "serious",
    "commits_before_kickoff": "warn",
    "giant_first_commit": "warn",
    "force_push_or_history_rewrite": "serious",
    "non_team_pusher": "warn",
    "committed_secrets": "serious",
    "inactive_member": "info",
    "inactive_member_dawn": "warn",
    "team_carried_by_one": "warn",
    "commit_farming": "warn",
}


def _fp(*parts):
    return hashlib.sha256("|".join(str(p) for p in parts).encode()).hexdigest()[:16]


def _redact(match):
    text = match.group(0)
    if len(text) <= 8:
        return text[:2] + "…"
    return text[:6] + "…" + "(%d chars)" % len(text)


# ---- individual rules ----------------------------------------------
def rule_repo_not_created_by_us(team, members, commits, cfg, ctx):
    out = []
    org = (cfg["event"].get("github_org") or "").lower()
    full = (team.get("repo_full_name") or "").lower()
    team_repos = {(o.get("repo_full_name") or "").lower() for o in ctx.get("other_teams", [])}
    parent = (team.get("repo_parent") or "").lower()
    if team.get("repo_fork") and (not parent or parent not in team_repos):
        out.append({
            "rule": "repo_not_created_by_us",
            "fingerprint": _fp("fork", parent or "unknown"),
            "evidence": {"repo": team.get("repo_full_name"), "parent": team.get("repo_parent"),
                         "fork": True},
            "explanation": "This repo is a fork of %s, a repo outside the Catalyst 2026 org. "
                           "Forked or outside code is not built here in the window."
                           % (team.get("repo_parent") or "another repo"),
        })
    submitted = (team.get("submitted_repo") or "").strip().strip("/").lower()
    if submitted and full and submitted != full:
        out.append({
            "rule": "repo_not_created_by_us",
            "fingerprint": _fp(submitted),
            "evidence": {"submitted_repo": team.get("submitted_repo"),
                         "created_repo": team.get("repo_full_name")},
            "explanation": "The repo submitted for judging (%s) is not the repo we created at kickoff (%s)."
                           % (team.get("submitted_repo"), team.get("repo_full_name")),
        })
    elif submitted and not full:
        out.append({
            "rule": "repo_not_created_by_us",
            "fingerprint": _fp(submitted),
            "evidence": {"submitted_repo": team.get("submitted_repo")},
            "explanation": "The repo submitted for judging (%s) was not created by the kickoff script."
                           % team.get("submitted_repo"),
        })
    if full and org and not full.startswith(org + "/"):
        out.append({
            "rule": "repo_not_created_by_us",
            "fingerprint": _fp(full),
            "evidence": {"repo_full_name": team.get("repo_full_name"), "org": cfg["event"]["github_org"]},
            "explanation": "The repo %s sits outside the event org %s." % (team.get("repo_full_name"),
                                                                          cfg["event"]["github_org"]),
        })
    return out


def rule_fork_of_team_repo(team, members, commits, cfg, ctx):
    out = []
    team_repos = {(o.get("repo_full_name") or "").lower() for o in ctx.get("other_teams", [])}
    parent = (team.get("repo_parent") or "")
    if team.get("repo_fork") and parent and parent.lower() in team_repos:
        out.append({
            "rule": "fork_of_team_repo",
            "fingerprint": _fp("fork", parent),
            "evidence": {"repo": team.get("repo_full_name"), "parent": parent,
                         "fork": True},
            "explanation": "This repo is a fork of another Catalyst 2026 team's repo (%s)." % parent,
        })
    tree = team.get("tree_sha")
    if tree:
        for other in ctx.get("other_teams", []):
            if other["id"] != team["id"] and other.get("tree_sha") == tree:
                out.append({
                    "rule": "fork_of_team_repo",
                    "fingerprint": _fp("tree", tree, other["name"]),
                    "evidence": {"tree_sha": tree, "same_tree_as": other["name"],
                                 "other_repo": other.get("repo_full_name")},
                    "explanation": "This repo has the identical git tree to %s's repo. One of them is a copy."
                                   % other["name"],
                })
    return out


def rule_commits_before_kickoff(team, members, commits, cfg, ctx):
    out = []
    kickoff = team.get("kickoff_at") or team.get("repo_created_at")
    if not kickoff:
        return out
    k = config.parse_ts(kickoff)
    for c in commits:
        fields = []
        if c.get("author_date") and config.parse_ts(c["author_date"]) < k:
            fields.append("author_date")
        if c.get("committer_date") and config.parse_ts(c["committer_date"]) < k:
            fields.append("committer_date")
        if fields:
            out.append({
                "rule": "commits_before_kickoff",
                "fingerprint": _fp(c["sha"]),
                "evidence": {"sha": c["sha"], "triggered_by": fields,
                             "author_date": c["author_date"],
                             "committer_date": c["committer_date"],
                             "kickoff_at": kickoff,
                             "author_login": c["author_login"]},
                "explanation": "Commit %s is dated before the repo existed at kickoff (%s); triggered by %s."
                               % (c["sha"][:7], config.fmt_kt(kickoff), " and ".join(fields)),
            })
    return out


def rule_giant_first_commit(team, members, commits, cfg, ctx):
    out = []
    if not commits:
        return out
    ordered = sorted(commits, key=lambda c: (c.get("author_date") or c.get("committer_date") or ""))
    first = ordered[0]
    th = cfg["flags"]["giant_first_commit"]
    files = first.get("files_changed") or 0
    lines = (first.get("additions") or 0)
    if files >= th["files"] or lines >= th["lines"]:
        out.append({
            "rule": "giant_first_commit",
            "fingerprint": _fp(first["sha"]),
            "evidence": {"sha": first["sha"], "files_changed": files, "additions": lines,
                         "threshold_files": th["files"], "threshold_lines": th["lines"],
                         "author_login": first["author_login"]},
            "explanation": "The first commit (%s) added %d files and %d lines in one go. That usually means "
                           "the code was written before the event." % (first["sha"][:7], files, lines),
        })
    return out


def rule_force_push_or_history_rewrite(team, members, commits, cfg, ctx):
    out = []
    for ev in ctx.get("events", []):
        if ev["kind"] in ("history_rewrite", "force_push"):
            payload = {}
            try:
                payload = __import__("json").loads(ev["payload"] or "{}")
            except Exception:
                pass
            shas = payload.get("shas") or []
            out.append({
                "rule": "force_push_or_history_rewrite",
                "fingerprint": _fp(ev["kind"], ",".join(shas) or ev["payload"]),
                "evidence": {"kind": ev["kind"], "shas": shas, "observed_at": ev["observed_at"]},
                "explanation": "%d commit(s) that were seen before are no longer on the branch: %s. "
                               "History was rewritten." % (len(shas), ", ".join(s[:7] for s in shas[:5]) or "-"),
            })
    return out


def rule_non_team_pusher(team, members, commits, cfg, ctx):
    out = []
    logins = {(m.get("github_login") or "").lower() for m in members if m.get("github_login")}
    emails = {(m.get("email") or "").lower() for m in members if m.get("email")}
    for c in commits:
        login = (c.get("author_login") or "").lower()
        email = (c.get("author_email") or "").lower()
        known = (login in logins) if login else (email in emails)
        if not known:
            who = login or email or "unknown author"
            out.append({
                "rule": "non_team_pusher",
                "fingerprint": _fp(c["sha"], who),
                "evidence": {"sha": c["sha"], "login": c.get("author_login"),
                             "email": c.get("author_email"), "roster": sorted(logins)},
                "explanation": "Commit %s is authored by %s, who is not on the team roster."
                               % (c["sha"][:7], who),
            })
    return out


def rule_committed_secrets(team, members, commits, cfg, ctx):
    out = []
    patterns = [(p["name"], re.compile(p["regex"])) for p in cfg["flags"]["secrets_patterns"]]
    for ev in ctx.get("events", []):
        if ev["kind"] == "secret_scanning":
            try:
                alerts = __import__("json").loads(ev["payload"] or "{}").get("alerts") or []
            except Exception:
                alerts = []
            for a in alerts:
                out.append({
                    "rule": "committed_secrets",
                    "fingerprint": _fp("ghsa", a.get("number"), a.get("secret_type"), a.get("path")),
                    "evidence": {"source": "github_secret_scanning", "alert": a},
                    "explanation": "GitHub secret scanning raised an alert: %s in %s. Rotate the key now; "
                                   "deleting the commit is not enough."
                                   % (a.get("secret_type") or "secret", a.get("path") or "the repo"),
                })
    for c in commits:
        for f in c.get("files", []):
            patch = f.get("patch") or ""
            if not patch:
                continue
            for name, rx in patterns:
                m = rx.search(patch)
                if m:
                    out.append({
                        "rule": "committed_secrets",
                        "fingerprint": _fp(c["sha"], f.get("path"), name),
                        "evidence": {"sha": c["sha"], "path": f.get("path"), "pattern": name,
                                     "match": _redact(m)},
                        "explanation": "A %s was committed in %s (%s). Rotate the key now; deleting the commit "
                                       "is not enough." % (name.replace("_", " "), f.get("path"),
                                                           c["sha"][:7]),
                    })
    return out


def rule_inactive_member(team, members, commits, cfg, ctx):
    out = []
    cutoff = cfg["flags"].get("inactive_at")
    if not cutoff:
        return out
    now = ctx["now"]
    cutoff_dt = config.parse_ts(cutoff)
    if now < cutoff_dt:
        return out
    counts = {}
    for c in commits:
        ts = c.get("author_date") or c.get("committer_date")
        if ts and config.parse_ts(ts) <= cutoff_dt:
            login = (c.get("author_login") or "").lower()
            counts[login] = counts.get(login, 0) + 1
    for m in members:
        login = (m.get("github_login") or "").lower()
        if login and counts.get(login, 0) == 0:
            out.append({
                "rule": "inactive_member",
                "fingerprint": _fp(login),
                "evidence": {"github_login": m.get("github_login"), "cutoff": cutoff,
                             "commits": 0},
                "explanation": "%s has no commits at the 23:00 checkpoint. They may still be contributing "
                               "design or research." % m.get("github_login"),
            })
    # Rulebook 22: still no real contribution by the 06:00 dawn review -> DQ possible after two judges.
    dawn = cfg["flags"].get("dawn_at")
    if dawn:
        dawn_dt = config.parse_ts(dawn)
        if now >= dawn_dt:
            dawn_counts = {}
            for c in commits:
                ts = c.get("author_date") or c.get("committer_date")
                if ts and config.parse_ts(ts) <= dawn_dt:
                    login = (c.get("author_login") or "").lower()
                    dawn_counts[login] = dawn_counts.get(login, 0) + 1
            for m in members:
                login = (m.get("github_login") or "").lower()
                if login and dawn_counts.get(login, 0) == 0:
                    out.append({
                        "rule": "inactive_member_dawn",
                        "fingerprint": _fp("dawn", login),
                        "evidence": {"github_login": m.get("github_login"), "dawn_at": dawn,
                                     "commits": 0},
                        "explanation": "%s still has no commits at the 06:00 dawn review (flagged at 23:00). "
                                       "The team must explain it; disqualification is possible after two judges agree."
                                       % m.get("github_login"),
                    })
    return out


def rule_team_carried_by_one(team, members, commits, cfg, ctx):
    """Rulebook 21: one person cannot carry the team."""
    out = []
    ccfg = cfg["flags"].get("carried_by_one") or {}
    share_min = ccfg.get("share", 0.9)
    min_commits = ccfg.get("min_commits", 8)
    roster = {(m.get("github_login") or "").lower() for m in members if m.get("github_login")}
    if len(roster) < 2 or len(commits) < min_commits:
        return out
    counts = {}
    for c in commits:
        login = (c.get("author_login") or "").lower()
        if login in roster:
            counts[login] = counts.get(login, 0) + 1
    total = sum(counts.values())
    if total < min_commits or not counts:
        return out
    top, n = max(counts.items(), key=lambda kv: kv[1])
    share = n / total
    if share >= share_min:
        out.append({
            "rule": "team_carried_by_one",
            "fingerprint": _fp(top, n, total),
            "evidence": {"login": top, "commits": n, "total": total,
                         "share": round(share, 3), "counts": counts},
            "explanation": "%s made %d of %d commits (%d%%). Rulebook 21: one person cannot carry the "
                           "team; judges may review for disqualification." % (top, n, total, round(share * 100)),
        })
    return out


def rule_commit_farming(team, members, commits, cfg, ctx):
    """Rulebook 17: empty-commit spam or a burst of pointless commits."""
    out = []
    fcfg = cfg["flags"].get("commit_farming") or {}
    empty_min = fcfg.get("empty_min", 5)
    burst_n = fcfg.get("burst_commits", 20)
    burst_min = fcfg.get("burst_minutes", 10)
    empties = []
    for c in commits:
        if not (c.get("files") or []) and (c.get("additions") or 0) == 0 and (c.get("deletions") or 0) == 0:
            empties.append(c["sha"])
    if len(empties) >= empty_min:
        out.append({
            "rule": "commit_farming",
            "fingerprint": _fp("empty", len(empties)),
            "evidence": {"kind": "empty_commits", "count": len(empties), "shas": empties[:10]},
            "explanation": "%d empty commits (no file changes). Rulebook 17 bans empty or spam commits; "
                           "they do not count." % len(empties),
        })
    stamps = sorted(config.parse_ts(c["author_date"]) for c in commits if c.get("author_date"))
    j = 0
    for i in range(len(stamps)):
        while stamps[i] - stamps[j] > timedelta(minutes=burst_min):
            j += 1
        if i - j + 1 >= burst_n:
            out.append({
                "rule": "commit_farming",
                "fingerprint": _fp("burst", i - j + 1, config.iso(stamps[j])),
                "evidence": {"kind": "burst", "commits": i - j + 1,
                             "window_minutes": burst_min, "first": config.iso(stamps[j]),
                             "last": config.iso(stamps[i])},
                "explanation": "%d commits in %d minutes. Rulebook 17 treats commit bursts that exist to "
                               "inflate activity as farming; judges review whether the work is real."
                               % (i - j + 1, burst_min),
            })
            break
    return out


RULE_FUNCS = [
    rule_repo_not_created_by_us,
    rule_fork_of_team_repo,
    rule_commits_before_kickoff,
    rule_giant_first_commit,
    rule_force_push_or_history_rewrite,
    rule_non_team_pusher,
    rule_committed_secrets,
    rule_inactive_member,
    rule_team_carried_by_one,
    rule_commit_farming,
]
RULES = [f.__name__.replace("rule_", "") for f in RULE_FUNCS]


# ---- evaluation ----------------------------------------------------
def _team_context(conn, team, now, cfg):
    members = [dict(r) for r in
               db.rows(conn, "SELECT * FROM team_members WHERE team_id=?", (team["id"],))]
    commits = [dict(r) for r in
               db.rows(conn, "SELECT * FROM commits WHERE team_id=? ORDER BY author_date", (team["id"],))]
    for c in commits:
        c["files"] = [dict(r) for r in
                      db.rows(conn, "SELECT * FROM commit_files WHERE commit_id=?", (c["id"],))]
    events = [dict(r) for r in
              db.rows(conn, "SELECT * FROM repo_events WHERE team_id=?", (team["id"],))]
    others = [dict(r) for r in db.rows(conn, "SELECT id, name, repo_full_name, tree_sha FROM teams")]
    return {"now": now, "events": events, "other_teams": others}, members, commits


def evaluate_team_flags(conn, team_id, cfg, now=None):
    now = now or config.now_utc()
    team = dict(db.row(conn, "SELECT * FROM teams WHERE id=?", (team_id,)))
    ctx, members, commits = _team_context(conn, team, now, cfg)
    now_iso = config.iso(now)
    raised = []
    for fn in RULE_FUNCS:
        for f in fn(team, members, commits, cfg, ctx):
            f["severity"] = SEVERITY.get(f["rule"], "warn")
            raised.append(f)
            conn.execute(
                """INSERT INTO flags (team_id, rule, severity, fingerprint, evidence, explanation,
                                      status, created_at, updated_at)
                   VALUES (?, ?, ?, ?, ?, ?, 'unresolved', ?, ?)
                   ON CONFLICT(team_id, rule, fingerprint) DO UPDATE SET
                     severity=excluded.severity, evidence=excluded.evidence,
                     explanation=excluded.explanation, updated_at=excluded.updated_at""",
                (team_id, f["rule"], f["severity"], f["fingerprint"], db.dumps(f["evidence"]),
                 f["explanation"], now_iso, now_iso),
            )
    conn.commit()
    return raised


def evaluate_all(conn, cfg, now=None):
    total = 0
    for t in db.rows(conn, "SELECT id FROM teams"):
        total += len(evaluate_team_flags(conn, t["id"], cfg, now=now))
    return total


# ---- flag actions (advisory workflow) ------------------------------
def flags_for_team(conn, team_id):
    return [dict(r) for r in
            db.rows(conn, "SELECT * FROM flags WHERE team_id=? ORDER BY id", (team_id,))]


def flag_actions(conn, flag_id):
    return [dict(r) for r in
            db.rows(conn, "SELECT * FROM flag_actions WHERE flag_id=? ORDER BY id", (flag_id,))]


def act_on_flag(conn, flag_id, judge, action, now=None):
    """action = confirm | ignore. A flag is confirmed only after two distinct judges confirm."""
    judge = (judge or "").strip()
    if not judge:
        raise ValueError("judge id is required")
    if action not in ("confirm", "ignore"):
        raise ValueError("unknown action")
    now_iso = config.iso(now or config.now_utc())
    conn.execute(
        """INSERT OR IGNORE INTO flag_actions (flag_id, judge, action, at) VALUES (?, ?, ?, ?)""",
        (flag_id, judge, action, now_iso),
    )
    confirms = [a for a in flag_actions(conn, flag_id) if a["action"] == "confirm"]
    distinct = {a["judge"].lower() for a in confirms}
    flag = db.row(conn, "SELECT * FROM flags WHERE id=?", (flag_id,))
    if action == "ignore":
        status = "ignored"
    elif len(distinct) >= 2:
        status = "confirmed"
    else:
        status = "unresolved"
    conn.execute("UPDATE flags SET status=?, updated_at=? WHERE id=?", (status, now_iso, flag_id))
    conn.commit()
    return {"flag_id": flag_id, "status": status, "confirmations": len(distinct),
            "team_id": flag["team_id"]}
