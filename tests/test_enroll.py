import base64
import os

import pytest

from app import enroll
from app.github import GitHubError


class FakeGH:
    def __init__(self, state=None, invite_error=None):
        self.state = state
        self.invite_error = invite_error
        self.invited = []

    def org_membership(self, org, login):
        if self.state is None:
            return None
        return {"state": self.state}

    def invite_org(self, org, login):
        if self.invite_error:
            raise self.invite_error
        self.invited.append((org, login))
        return {"state": "pending"}


def test_invite_new_login(conn):
    gh = FakeGH()
    res = enroll.enroll(conn, gh, "catalyst-2026", "alice-dev", "Alice", "Team A")
    assert res["status"] == "invited"
    assert gh.invited == [("catalyst-2026", "alice-dev")]
    row = conn.execute("SELECT * FROM enrollments WHERE github_login='alice-dev'").fetchone()
    assert row["status"] == "invited" and row["display_name"] == "Alice" and row["team"] == "Team A"


def test_already_member_and_pending_not_reinvited(conn):
    gh = FakeGH(state="active")
    res = enroll.enroll(conn, gh, "catalyst-2026", "bob")
    assert res["status"] == "already_member" and gh.invited == []
    gh2 = FakeGH(state="pending")
    res2 = enroll.enroll(conn, gh2, "catalyst-2026", "@carol")
    assert res2["status"] == "invited" and gh2.invited == []
    assert conn.execute("SELECT github_login FROM enrollments WHERE github_login='carol'").fetchone()


def test_no_token_queues_pending(conn):
    res = enroll.enroll(conn, None, "catalyst-2026", "dave")
    assert res["status"] == "pending" and "queued" in res["detail"]
    assert conn.execute("SELECT * FROM enrollments WHERE github_login='dave'").fetchone()["status"] == "pending"


def test_invalid_login(conn):
    with pytest.raises(ValueError):
        enroll.enroll(conn, FakeGH(), "catalyst-2026", "bad login!")
    with pytest.raises(ValueError):
        enroll.enroll(conn, FakeGH(), "catalyst-2026", "")
    with pytest.raises(ValueError):
        enroll.enroll(conn, FakeGH(), "catalyst-2026", "trailing-")


def test_invite_error_is_failed_and_resent_recovers(conn):
    gh = FakeGH(invite_error=GitHubError("403 Forbidden: missing admin:org"))
    res = enroll.enroll(conn, gh, "catalyst-2026", "erin")
    assert res["status"] == "failed"
    ok = enroll.enroll(conn, FakeGH(), "catalyst-2026", "erin")
    assert ok["status"] == "invited"
    assert conn.execute("SELECT status FROM enrollments WHERE github_login='erin'").fetchone()[0] == "invited"


def test_resubmit_without_token_does_not_downgrade(conn):
    enroll.enroll(conn, FakeGH(), "catalyst-2026", "frank")
    res = enroll.enroll(conn, None, "catalyst-2026", "frank")
    assert res["status"] == "invited"


def test_join_page_and_admin_enrollments(cfg, tmp_path, monkeypatch):
    monkeypatch.setenv("GITHUB_TOKEN", "")
    from app.views import create_app
    app = create_app(cfg, db_file=str(tmp_path / "join.db"))
    c = app.test_client()
    r = c.get("/join")
    assert r.status_code == 200 and b"Join the room" in r.data
    r = c.post("/join", data={"login": "gita-dev", "name": "Gita", "team": "Koshi Coders"})
    assert r.status_code == 200 and b"queued" in r.data
    r = c.post("/join", data={"login": "no spaces allowed"})
    assert r.status_code == 400
    # admin list is protected and shows the row
    assert c.get("/admin/enrollments").status_code == 401
    auth = {"Authorization": "Basic " + base64.b64encode(b"admin:catalyst").decode()}
    monkeypatch.setenv("ADMIN_USER", "admin")
    monkeypatch.setenv("ADMIN_PASSWORD", "catalyst")
    r = c.get("/admin/enrollments", headers=auth)
    assert r.status_code == 200 and b"gita-dev" in r.data


class FakeGHWithUsers(FakeGH):
    def __init__(self, existing=True, **kw):
        super().__init__(**kw)
        self.existing = existing

    def get_user(self, login):
        return {"login": login} if self.existing else None


def test_unknown_github_account_rejected_before_invite(conn):
    gh = FakeGHWithUsers(existing=False)
    res = enroll.enroll(conn, gh, "catafork", "sdafasdfdsaf", "name", "aditya")
    assert res["status"] == "failed"
    assert "No GitHub account" in res["detail"]
    assert gh.invited == []


def test_existing_account_still_invited(conn):
    gh = FakeGHWithUsers(existing=True)
    res = enroll.enroll(conn, gh, "catafork", "realuser")
    assert res["status"] == "invited"
    assert gh.invited == [("catafork", "realuser")]

def test_invite_rate_limit_queues_pending(conn):
    err = GitHubError('403 https://api.github.com/orgs/catafork/memberships/newuser: '
                      '{"message":"You have exceeded the organization invitation rate limit of 50 per 24 hours."}')
    gh = FakeGHWithUsers(existing=True, invite_error=err)
    res = enroll.enroll(conn, gh, "catafork", "rateduser", "Rate User", "Team R")
    assert res["status"] == "pending"
    assert "50 per 24 hours" in res["detail"]
    row = conn.execute("SELECT * FROM enrollments WHERE github_login='rateduser'").fetchone()
    assert row is not None and row["status"] == "pending"


class FallbackGH(FakeGHWithUsers):
    def __init__(self, capped_org="catafork", **kw):
        super().__init__(existing=True, **kw)
        self.capped_org = capped_org

    def invite_org(self, org, login):
        if org == self.capped_org:
            raise GitHubError('403 https://api.github.com/orgs/%s/memberships/%s: '
                              '{"message":"You have exceeded the organization invitation rate limit of 50 per 24 hours."}' % (org, login))
        return super().invite_org(org, login)


def test_rate_limited_primary_falls_back_to_backup_org(conn):
    gh = FallbackGH()
    res = enroll.enroll(conn, gh, "catafork", "backupuser", "Backup User", "Team B",
                        fallback_org="PROJECT-MEDUSA")
    assert res["status"] == "invited"
    assert "PROJECT-MEDUSA" in res["detail"]
    assert gh.invited == [("PROJECT-MEDUSA", "backupuser")]
    row = conn.execute("SELECT * FROM enrollments WHERE github_login='backupuser'").fetchone()
    assert row["status"] == "invited"


def test_primary_org_used_when_not_capped(conn):
    gh = FallbackGH(capped_org="nobody")
    res = enroll.enroll(conn, gh, "catafork", "normaluser", fallback_org="PROJECT-MEDUSA")
    assert res["status"] == "invited"
    assert gh.invited == [("catafork", "normaluser")]
