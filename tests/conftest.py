import os
import sys
from datetime import timedelta

import pytest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

from app import checkpoints, config, db, ingest, score  # noqa: E402


@pytest.fixture(scope="session")
def cfg():
    return config.load_config(os.path.join(ROOT, "config.json"))


@pytest.fixture()
def conn(tmp_path):
    c = db.connect(str(tmp_path / "test.db"))
    db.init_db(c)
    yield c
    c.close()


@pytest.fixture()
def start(cfg):
    return config.parse_ts(cfg["event"]["window_start"])


@pytest.fixture()
def team(conn, cfg, start):
    tid = ingest.create_team(conn, "Test Team", "team-test", "catalyst-2026/team-test",
                             kickoff_at=start + timedelta(minutes=10))
    ingest.add_member(conn, tid, "alice", email="alice@example.com")
    ingest.add_member(conn, tid, "bob", email="bob@example.com")
    return tid


_sha = [0]


def add_commit(conn, team_id, when, login="alice", message="commit", **kw):
    _sha[0] += 1
    c = {
        "sha": kw.pop("sha", "sha%06d" % _sha[0]),
        "author_login": login,
        "author_email": kw.pop("author_email", f"{login}@example.com"),
        "author_name": login.title(),
        "author_date": config.iso(when),
        "committer_date": kw.pop("committer_date", config.iso(when)),
        "committer_login": login,
        "message": message,
        "files_changed": kw.pop("files_changed", 1),
        "additions": kw.pop("additions", 10),
        "deletions": 0,
        "files": kw.pop("files", []),
    }
    c.update(kw)
    ingest.ingest_commits(conn, team_id, [c])
    return c


def add_snapshot(conn, cfg, team_id, key, files, **kw):
    norm = checkpoints.normalize_files([{"path": p, "content": c} for p, c in files.items()])
    at = config.parse_ts(cfg["scoring"]["checkpoints"]["at"][key])
    return checkpoints.store_checkpoint(conn, team_id, key, cfg, norm, taken_at=at + timedelta(minutes=1),
                                        **kw)


def text_files(tag, n=2, lines=12):
    out = {}
    for i in range(n):
        out[f"src/{tag}_{i}.py"] = "\n".join([f"# {tag} {i}"] + [f"x{j} = {j}" for j in range(lines)]) + "\n"
    return out
