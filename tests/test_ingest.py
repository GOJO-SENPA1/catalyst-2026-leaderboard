from datetime import timedelta

from app import config, db, ingest


class FakeGH:
    """In-memory GitHub double for the poller."""

    def __init__(self, commits, fork=False, parent=None, tree="tree-1"):
        self._commits = commits  # list of list-items (sha, author, dates)
        self._fork = fork
        self._parent = parent
        self._tree = tree

    def repo(self, full_name):
        return {"full_name": full_name, "fork": self._fork,
                "parent": {"full_name": self._parent} if self._parent else None,
                "default_branch": "main",
                "created_at": "2026-12-19T03:20:00Z"}

    def list_commits(self, full_name, branch="main", per_page=100, max_pages=10):
        return self._commits

    def commit_detail(self, full_name, sha):
        item = next(c for c in self._commits if c["sha"] == sha)
        return {"sha": sha, "commit": item["commit"], "author": item.get("author"),
                "committer": item.get("committer"),
                "stats": {"total": 1, "additions": 10, "deletions": 0},
                "files": [{"filename": "a.py", "additions": 10, "deletions": 0, "patch": "+a = 1"}]}


def item(sha, login="alice", when="2026-12-19T06:00:00Z"):
    return {"sha": sha, "author": {"login": login},
            "committer": {"login": login},
            "commit": {"author": {"name": login, "email": f"{login}@x.com", "date": when},
                       "committer": {"name": login, "email": f"{login}@x.com", "date": when},
                       "tree": {"sha": "tree-1"}, "message": "m"}}


def test_ingest_is_idempotent(conn, team, start):
    c = {"sha": "aaa111", "author_login": "alice", "author_email": "alice@example.com",
         "author_date": config.iso(start + timedelta(hours=1)),
         "committer_date": config.iso(start + timedelta(hours=1)),
         "message": "first", "files_changed": 2, "additions": 10, "deletions": 0,
         "files": [{"path": "a.py", "additions": 10, "deletions": 0, "patch": "+x=1"},
                   {"path": "b.py", "additions": 0, "deletions": 0, "patch": "+y=2"}]}
    r1 = ingest.ingest_commits(conn, team, [c])
    r2 = ingest.ingest_commits(conn, team, [c])
    r3 = ingest.ingest_commits(conn, team, [c, c])
    assert r1 == {"new": 1, "skipped": 0}
    assert r2 == {"new": 0, "skipped": 1}
    assert r3 == {"new": 0, "skipped": 2}
    assert db.row(conn, "SELECT COUNT(*) n FROM commits WHERE team_id=?", (team,))["n"] == 1
    assert db.row(conn, "SELECT COUNT(*) n FROM commit_files")["n"] == 2


def test_poller_idempotent_and_history_rewrite(conn, cfg, team, start):
    gh = FakeGH([item("c1"), item("c2")])
    p = ingest.Poller(conn, gh, cfg, now_fn=lambda: start + timedelta(hours=2))
    t = db.row(conn, "SELECT * FROM teams WHERE id=?", (team,))
    r1 = p.poll_team(db.row(conn, "SELECT * FROM teams WHERE id=?", (team,)))
    r2 = p.poll_team(db.row(conn, "SELECT * FROM teams WHERE id=?", (team,)))
    assert r1["new"] == 2 and r2["new"] == 0
    assert r1["disappeared"] == 0 and r2["disappeared"] == 0
    # force push: c2 disappears from the remote
    gh._commits = [item("c1"), item("c3")]
    r3 = p.poll_team(db.row(conn, "SELECT * FROM teams WHERE id=?", (team,)))
    assert r3["new"] == 1
    assert r3["disappeared"] == 1
    events = db.rows(conn, "SELECT * FROM repo_events WHERE team_id=? AND kind='history_rewrite'", (team,))
    assert len(events) == 1
    assert "c2" in events[0]["payload"]


def test_poll_log_written_on_poll_all(conn, cfg, team, start):
    gh = FakeGH([item("c1")])
    p = ingest.Poller(conn, gh, cfg, now_fn=lambda: start + timedelta(hours=2))
    res = p.poll_all()
    assert res["errors"] == []
    row = db.row(conn, "SELECT * FROM poll_log ORDER BY id DESC LIMIT 1")
    assert row["status"] == "ok"
