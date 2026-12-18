from datetime import timedelta

import kickoff
from app import ingest


class FakeGH:
    def __init__(self):
        self.added = []

    def add_collaborator(self, full_name, login, permission="push"):
        self.added.append((full_name, login, permission))


def test_sync_team_members_adds_only_new_and_is_idempotent(conn, cfg, start):
    tid = ingest.create_team(conn, "Team One", "team-one", "catafork/team-one",
                             kickoff_at=start + timedelta(minutes=5))
    ingest.add_member(conn, tid, "alice")
    team = conn.execute("SELECT * FROM teams WHERE id=?", (tid,)).fetchone()
    gh = FakeGH()
    new = kickoff.sync_team_members(conn, gh, team, ["alice", "bob", "carol", "BOB"])
    assert new == ["bob", "carol", "BOB"]
    assert [x[1] for x in gh.added] == ["bob", "carol", "BOB"]
    assert [x[2] for x in gh.added] == ["push", "push", "push"]
    # rerun: nobody new, no calls
    gh2 = FakeGH()
    assert kickoff.sync_team_members(conn, gh2, team, ["alice", "bob", "carol"]) == []
    assert gh2.added == []


def test_sync_team_members_dry_run_makes_no_api_calls(conn, cfg, start):
    tid = ingest.create_team(conn, "Team Two", "team-two", "catafork/team-two",
                             kickoff_at=start + timedelta(minutes=5))
    team = conn.execute("SELECT * FROM teams WHERE id=?", (tid,)).fetchone()
    gh = FakeGH()
    assert kickoff.sync_team_members(conn, gh, team, ["dave"], dry_run=True) == ["dave"]
    assert gh.added == []
    assert conn.execute("SELECT COUNT(*) FROM team_members WHERE team_id=?", (tid,)).fetchone()[0] == 0
