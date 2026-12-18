import base64
import os

import pytest

from app.views import create_app


@pytest.fixture()
def client(cfg, tmp_path, monkeypatch):
    monkeypatch.setenv("ADMIN_USER", "admin")
    monkeypatch.setenv("ADMIN_PASSWORD", "catalyst")
    monkeypatch.setenv("GITHUB_TOKEN", "")
    app = create_app(cfg, db_file=str(tmp_path / "ded.db"))
    app.config["CFG"] = cfg
    c = app.test_client()
    auth = {"Authorization": "Basic " + base64.b64encode(b"admin:catalyst").decode()}
    return c, auth, tmp_path / "ded.db"


def _seed_two_teams(db_path, cfg):
    import sqlite3
    conn = sqlite3.connect(str(db_path))
    for name, total in (("Team A", 50.0), ("Team B", 40.0)):
        cur = conn.execute("INSERT INTO teams (name, repo_slug, repo_full_name) VALUES (?, ?, ?)",
                           (name, name.lower().replace(" ", "-"), "catafork/" + name.lower().replace(" ", "-")))
        conn.execute("INSERT INTO scores (team_id, computed_at, rhythm, teamwork, checkpoints, consistency, total, detail) "
                     "VALUES (?, '2026-12-19T00:00:00Z', 10, 10, 10, 10, ?, '{}')", (cur.lastrowid, total))
    conn.commit()
    ids = [r[0] for r in conn.execute("SELECT id FROM teams ORDER BY id")]
    conn.close()
    return ids


def test_deduction_lowers_tally_and_reorders(client, cfg):
    c, auth, dbp = client
    ids = _seed_two_teams(dbp, cfg)
    # without deduction: Team A (50) above Team B (40)
    r = c.get("/admin/export/standings.csv", headers=auth)
    rows = r.data.decode().strip().splitlines()
    assert rows[1].startswith("1,Team A,") and rows[1].split(",")[5] == "0"
    # deduct 15 from Team A -> 35, Team B (40) now first
    r = c.post("/admin/team/%d/deduct" % ids[0], headers=auth,
               data={"points": "15", "reason": "shared code between teams", "judge": "judge-a"})
    assert r.status_code == 302
    rows = c.get("/admin/export/standings.csv", headers=auth).data.decode().strip().splitlines()
    assert rows[1].startswith("1,Team B,")
    assert rows[2].startswith("2,Team A,")
    parts = rows[2].split(",")
    assert parts[4] == "35.0" and parts[5] == "15.0"  # total, deduction
    # visible on admin team page
    html = c.get("/admin/team/%d" % ids[0], headers=auth).data.decode()
    assert "Points deductions" in html and "shared code between teams" in html and "−15.0" in html
    # validation: zero points or missing reason rejected
    assert c.post("/admin/team/%d/deduct" % ids[0], headers=auth,
                  data={"points": "0", "reason": "x", "judge": "judge-a"}).status_code == 400
    assert c.post("/admin/team/%d/deduct" % ids[0], headers=auth,
                  data={"points": "5", "reason": "", "judge": "judge-a"}).status_code == 400


def test_deduction_removed_restores_order(client, cfg):
    c, auth, dbp = client
    ids = _seed_two_teams(dbp, cfg)
    c.post("/admin/team/%d/deduct" % ids[0], headers=auth,
           data={"points": "15", "reason": "test", "judge": "judge-a"})
    import sqlite3
    conn = sqlite3.connect(str(dbp))
    did = conn.execute("SELECT id FROM deductions WHERE team_id=?", (ids[0],)).fetchone()[0]
    conn.close()
    assert c.post("/admin/team/%d/deduct/%d/remove" % (ids[0], did), headers=auth,
                  data={"judge": "judge-b"}).status_code == 302
    rows = c.get("/admin/export/standings.csv", headers=auth).data.decode().strip().splitlines()
    assert rows[1].startswith("1,Team A,")
