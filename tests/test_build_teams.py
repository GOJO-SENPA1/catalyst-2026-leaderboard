import importlib.util
import os

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_spec = importlib.util.spec_from_file_location("build_teams", os.path.join(ROOT, "scripts", "build_teams.py"))
bt = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(bt)


def dt(name, members):
    return {"name": name, "key": bt.norm(name), "members": members,
            "member_keys": {bt.norm(m) for m in members}, "confirmed": len(members)}


def e(login, name="", team="", status="invited", at="2026-12-19T01:00:00Z"):
    return {"login": login, "display_name": name, "team": team, "status": status, "at": at}


def test_grouping_matching_solo_and_new_team():
    directory = [dt("404 FOUNDERS", ["Aaditya Karna", "Abhay Sah"]),
                 dt("alpha", ["Bhupendra kumar sah", "Mithlesh Kumar Yadav"])]
    enr = [
        e("aaditya123", "Aaditya Karna", "404 founders", at="2026-12-19T01:00:00Z"),
        e("abhay_s", "Abhay Sah", "404 FOUNDERS", at="2026-12-19T01:01:00Z"),
        e("bhupendra", "BHUPENDRA  KUMAR SAH", "", at="2026-12-19T01:02:00Z"),  # matched by name
        e("randomguy", "Unknown Person", "", at="2026-12-19T01:03:00Z"),       # solo
        e("ghost", "Ghost", "", status="failed"),                             # ignored
        e("newbie", "New", "Brand New Team", at="2026-12-19T01:04:00Z"),       # new team
    ]
    rows, report, _names = bt.build(directory, enr)
    by = {r["team"]: r["members"] for r in rows}
    assert by["404 FOUNDERS"] == ["aaditya123", "abhay_s"]
    assert by["alpha"] == ["bhupendra"]
    assert "Solo randomguy" not in by
    assert [x["login"] for x in report["singles"]] == ["randomguy"]
    assert by["Brand New Team"] == ["newbie"]
    assert "ghost" not in [m for ms in by.values() for m in ms]
    assert report["enrollments"] == 5
    assert [x["typed"] for x in report["unknown_team"]] == ["Brand New Team"]
    assert [x["login"] for x in report["matched_by_name"]] == ["bhupendra"]
    slugs = [r["repo_slug"] for r in rows]
    assert len(slugs) == len(set(slugs)) and all(s.startswith("team-") for s in slugs)


def test_duplicate_login_prefers_invited_and_deduplicates():
    enr = [e("alice", "Alice", "Alpha", "pending", "2026-12-19T01:00:00Z"),
           e("alice", "Alice", "Alpha", "invited", "2026-12-19T01:05:00Z"),
           e("alice", "Alice", "Other", "pending", "2026-12-19T00:30:00Z")]
    rows, report, _ = bt.build([], enr)
    assert [r["members"] for r in rows] == [["alice"]]
    assert report["enrollments"] == 1


def test_oversized_and_directory_gaps_reported():
    directory = [dt("Big Team", ["A", "B", "C", "D", "E", "F"]), dt("Empty Team", ["X"])]
    enr = [e("m%d" % i, "", "Big Team") for i in range(6)]
    rows, report, _ = bt.build(directory, enr)
    assert len(rows[0]["members"]) == 6  # never dropped, just reported
    assert report["oversized"] and report["oversized"][0]["team"] == "Big Team"
    assert {g["team"] for g in report["directory_gaps"]} == {"Empty Team"}


def test_ambiguous_name_not_guessed_single_goes_to_singles():
    directory = [dt("One", ["Sam"]), dt("Two", ["Sam"])]
    rows, report, _ = bt.build(directory, [e("sam99", "Sam", "")])
    assert rows == []
    assert report["ambiguous_name"]
    assert [x["login"] for x in report["singles"]] == ["sam99"]


def test_undersized_team_reported_not_dropped():
    directory = [dt("Lonely", ["X"])]
    rows, report, _ = bt.build(directory, [e("lonely1", "X", "Lonely")])
    assert rows[0]["members"] == ["lonely1"]
    assert report["undersized"] == [{"team": "Lonely", "members": 1, "needs": "2–4 per rulebook"}]
