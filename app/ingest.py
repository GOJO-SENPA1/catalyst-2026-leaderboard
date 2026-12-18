"""Idempotent ingestion: turn GitHub API data into rows.

Everything is inserted with INSERT OR IGNORE keyed on natural ids (team, sha),
so re-polling the same data never double counts.
"""
import json
import re

from . import config
from . import db

TRUNCATE_PATCH = 50000


def _login(value):
    return (value or "").strip().lower() or None


def create_team(conn, name, repo_slug, repo_full_name=None, kickoff_at=None, now=None):
    now = config.iso(now or config.now_utc())
    cur = conn.execute(
        """INSERT INTO teams (name, repo_slug, repo_full_name, kickoff_at, repo_created_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?)""",
        (name, repo_slug, repo_full_name, config.iso(kickoff_at) if kickoff_at else None,
         config.iso(kickoff_at) if kickoff_at else None, now),
    )
    conn.commit()
    return cur.lastrowid


def add_member(conn, team_id, login, email=None, name=None):
    conn.execute(
        """INSERT INTO team_members (team_id, github_login, email, name)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(team_id, github_login) DO UPDATE SET
             email=COALESCE(excluded.email, team_members.email),
             name=COALESCE(excluded.name, team_members.name)""",
        (team_id, _login(login), (email or "").lower() or None, name),
    )
    conn.commit()


def apply_repo_meta(conn, team_id, meta):
    """meta is a GitHub repo object (or the same shape from a fixture)."""
    parent = (meta.get("parent") or {}).get("full_name")
    conn.execute(
        """UPDATE teams SET repo_fork=?, repo_parent=?, repo_created_at=?,
                 default_branch=? WHERE id=?""",
        (1 if meta.get("fork") else 0, parent,
         _iso_or_none(meta.get("created_at")),
         meta.get("default_branch") or "main", team_id),
    )
    conn.commit()


def _iso_or_none(value):
    return config.iso(value) if value else None


def normalize_commit(summary, detail=None):
    """Flatten a GitHub commit list item (+ optional detail) into our commit dict."""
    c = (detail or summary).get("commit") or {}
    author = c.get("author") or {}
    committer = c.get("committer") or {}
    stats = (detail or {}).get("stats") or {}
    files = []
    for f in (detail or {}).get("files") or []:
        patch = f.get("patch")
        if patch and len(patch) > TRUNCATE_PATCH:
            patch = patch[:TRUNCATE_PATCH]
        files.append({
            "path": f.get("filename"),
            "additions": f.get("additions"),
            "deletions": f.get("deletions"),
            "patch": patch,
        })
    author_login = (summary.get("author") or {}).get("login")
    if not author_login:
        author_login = (detail or {}).get("author", {}).get("login") if isinstance((detail or {}).get("author"), dict) else None
    committer_login = (summary.get("committer") or {}).get("login")
    if not committer_login:
        committer_login = (detail or {}).get("committer", {}).get("login") if isinstance((detail or {}).get("committer"), dict) else None
    return {
        "sha": summary.get("sha") or (detail or {}).get("sha"),
        "author_login": author_login,
        "author_email": author.get("email"),
        "author_name": author.get("name"),
        "author_date": author.get("date"),
        "committer_date": committer.get("date"),
        "committer_login": committer_login,
        "message": (c.get("message") or "")[:500],
        "files_changed": stats.get("total", len(files) or None),
        "additions": stats.get("additions"),
        "deletions": stats.get("deletions"),
        "files": files,
    }


def ingest_commits(conn, team_id, commits, now=None, commit_details=None):
    """Insert commits for a team, idempotently.

    commits: list of normalized commit dicts (see normalize_commit).
    commit_details: optional {sha: normalized detail dict} merged when a commit
    already exists but its file list was not stored (catch-up).
    Returns {"new": int, "skipped": int}.
    """
    now_iso = config.iso(now or config.now_utc())
    new = 0
    skipped = 0
    for c in commits:
        c = dict(c)
        if commit_details and c["sha"] in commit_details:
            d = commit_details[c["sha"]]
            for k in ("files", "additions", "deletions", "files_changed"):
                if c.get(k) is None and d.get(k) is not None:
                    c[k] = d[k]
        cur = conn.execute(
            """INSERT OR IGNORE INTO commits
               (team_id, sha, author_login, author_email, author_name, author_date,
                committer_date, committer_login, message, files_changed, additions,
                deletions, first_seen_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (team_id, c["sha"],
             _login(c.get("author_login")), (c.get("author_email") or "").lower() or None,
             c.get("author_name"),
             _iso_or_none(c.get("author_date")), _iso_or_none(c.get("committer_date")),
             _login(c.get("committer_login")), c.get("message") or "",
             c.get("files_changed"), c.get("additions"), c.get("deletions"), now_iso),
        )
        if cur.rowcount:
            new += 1
            commit_id = cur.lastrowid
            for f in c.get("files") or []:
                conn.execute(
                    """INSERT INTO commit_files (commit_id, path, additions, deletions, patch)
                       VALUES (?, ?, ?, ?, ?)""",
                    (commit_id, f.get("path"), f.get("additions"), f.get("deletions"), f.get("patch")),
                )
        else:
            skipped += 1
    conn.commit()
    return {"new": new, "skipped": skipped}


def record_activity(conn, team_id, kind, total, open_count, items, now=None):
    conn.execute(
        """INSERT INTO repo_activity (team_id, kind, total, open, items, observed_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(team_id, kind) DO UPDATE SET total=excluded.total, open=excluded.open,
             items=excluded.items, observed_at=excluded.observed_at""",
        (team_id, kind, total, open_count, db.dumps(items[:50]), config.iso(now or config.now_utc())),
    )
    conn.commit()


def record_event(conn, team_id, kind, payload, now=None):
    cur = conn.execute(
        """INSERT OR IGNORE INTO repo_events (team_id, kind, payload, observed_at)
           VALUES (?, ?, ?, ?)""",
        (team_id, kind, db.dumps(payload), config.iso(now or config.now_utc())),
    )
    conn.commit()
    return cur.rowcount > 0


def commit_rows(conn, team_id):
    return db.rows(conn, "SELECT * FROM commits WHERE team_id=? ORDER BY author_date", (team_id,))


def commit_shas(conn, team_id):
    return {r["sha"] for r in db.rows(conn, "SELECT sha FROM commits WHERE team_id=?", (team_id,))}


class Poller:
    """Polls one or all teams. `gh` is app.github.GitHub or a test double with the
    same methods (repo, list_commits, commit_detail)."""

    def __init__(self, conn, gh, cfg, now_fn=None):
        self.conn = conn
        self.gh = gh
        self.cfg = cfg
        self.now_fn = now_fn or config.now_utc

    def poll_team(self, team):
        now = self.now_fn()
        full = team["repo_full_name"]
        result = {"team": team["name"], "new": 0, "disappeared": 0, "error": None}
        if not full:
            result["error"] = "no repo_full_name"
            return result
        meta = self.gh.repo(full)
        apply_repo_meta(self.conn, team["id"], meta)
        branch = meta.get("default_branch") or team["default_branch"] or "main"
        listing = self.gh.list_commits(full, branch=branch,
                                       per_page=self.cfg["poll"]["per_page"],
                                       max_pages=self.cfg["poll"]["max_pages"])
        known = commit_shas(self.conn, team["id"])
        remote = []
        for item in listing:
            sha = item.get("sha")
            if not sha:
                continue
            if sha in known:
                remote.append(self._summary_commit(item))
            else:
                try:
                    detail = self.gh.commit_detail(full, sha)
                except Exception:
                    detail = None
                if detail is not None:
                    remote.append(normalize_commit(item, detail))
        res = ingest_commits(self.conn, team["id"], remote, now=now)
        result["new"] = res["new"]

        # History rewrite: a commit we saw before is no longer on the branch.
        truncated = len(listing) >= self.cfg["poll"]["per_page"] * self.cfg["poll"]["max_pages"]
        remote_shas = {i.get("sha") for i in listing}
        disappeared = sorted(known - remote_shas) if (known and not truncated) else []
        if disappeared:
            record_event(self.conn, team["id"], "history_rewrite",
                         {"shas": disappeared, "head": listing[0]["sha"] if listing else None}, now=now)
        result["disappeared"] = len(disappeared)

        head = listing[0]["sha"] if listing else None
        tree_sha = None
        prev_head = team["head_sha"]
        if prev_head and head and prev_head != head:
            record_event(self.conn, team["id"], "push", {"from": prev_head, "to": head}, now=now)
        if head:
            try:
                commit_detail = self.gh.commit_detail(full, head)
                tree_sha = (commit_detail.get("commit") or {}).get("tree", {}).get("sha")
            except Exception:
                tree_sha = None
        self._collect_pulls_issues(team, full, now)
        self.conn.execute(
            "UPDATE teams SET head_sha=?, head_seen_at=?, tree_sha=? WHERE id=?",
            (head, config.iso(now), tree_sha, team["id"]),
        )
        self.conn.commit()
        return result

    def _collect_pulls_issues(self, team, full, now):
        """Pull requests and issues, throttled. Optional when the client lacks the methods."""
        pcfg = self.cfg["poll"]
        if not pcfg.get("collect_pulls_issues", True):
            return
        if not (hasattr(self.gh, "pulls") and hasattr(self.gh, "issues")):
            return
        every = pcfg.get("pulls_issues_every_seconds", 600)
        last = db.row(self.conn, "SELECT MAX(observed_at) AS t FROM repo_activity WHERE team_id=?",
                      (team["id"],))
        if last and last["t"] and (now - config.parse_ts(last["t"])).total_seconds() < every:
            return
        try:
            pulls = self.gh.pulls(full) or []
            record_activity(self.conn, team["id"], "pulls", len(pulls),
                            sum(1 for p in pulls if p.get("state") == "open"),
                            [{"number": p.get("number"), "title": p.get("title"), "state": p.get("state")}
                             for p in pulls], now=now)
            issues = [i for i in (self.gh.issues(full) or []) if "pull_request" not in i]
            record_activity(self.conn, team["id"], "issues", len(issues),
                            sum(1 for i in issues if i.get("state") == "open"),
                            [{"number": i.get("number"), "title": i.get("title"), "state": i.get("state")}
                             for i in issues], now=now)
        except Exception:
            pass  # community data is a nicety; never fail a poll over it
        if hasattr(self.gh, "secret_scanning_alerts"):
            try:
                alerts = self.gh.secret_scanning_alerts(full) or []
                if alerts:
                    record_event(self.conn, team["id"], "secret_scanning", {
                        "alerts": [{"number": a.get("number"),
                                    "secret_type": a.get("secret_type") or a.get("type"),
                                    "path": a.get("first_location_detected", {}).get("path")
                                    if isinstance(a.get("first_location_detected"), dict)
                                    else a.get("path"),
                                    "state": a.get("state")}
                                   for a in alerts[:50]]
                    }, now=now)
            except Exception:
                pass  # API 404/403 when scanning is off for the repo

    @staticmethod
    def _summary_commit(item):
        c = item.get("commit") or {}
        return {
            "sha": item.get("sha"),
            "author_login": (item.get("author") or {}).get("login"),
            "author_email": (c.get("author") or {}).get("email"),
            "author_name": (c.get("author") or {}).get("name"),
            "author_date": (c.get("author") or {}).get("date"),
            "committer_date": (c.get("committer") or {}).get("date"),
            "committer_login": (item.get("committer") or {}).get("login"),
            "message": (c.get("message") or "")[:500],
        }

    def poll_all(self):
        started = config.iso(self.now_fn())
        summary = {"teams": [], "errors": []}
        try:
            teams = db.rows(self.conn, "SELECT * FROM teams ORDER BY id")
            for team in teams:
                try:
                    r = self.poll_team(team)
                    summary["teams"].append(r)
                except Exception as exc:  # keep going, log the failure
                    summary["errors"].append({"team": team["name"], "error": str(exc)})
            status = "ok" if not summary["errors"] else "partial"
        except Exception as exc:
            summary["errors"].append({"team": None, "error": str(exc)})
            status = "failed"
        finished = config.iso(self.now_fn())
        self.conn.execute(
            "INSERT INTO poll_log (started_at, finished_at, status, detail) VALUES (?,?,?,?)",
            (started, finished, status, db.dumps(summary)),
        )
        self.conn.commit()
        return summary


def last_successful_poll(conn):
    return db.row(conn, "SELECT * FROM poll_log WHERE status IN ('ok','partial') ORDER BY id DESC LIMIT 1")
