from datetime import timedelta

from app import config, db, flags, ingest
from conftest import add_commit, text_files


def mk_team(conn, cfg, start, name="Team", slug=None, members=("alice", "bob"), **fields):
    slug = slug or "team-" + name.lower().replace(" ", "-")
    tid = ingest.create_team(conn, name, slug, fields.pop("repo_full_name", f"catafork/{slug}"),
                             kickoff_at=fields.pop("kickoff_at", start + timedelta(minutes=10)))
    for m in members:
        ingest.add_member(conn, tid, m, email=f"{m}@example.com")
    if fields:
        cols = ", ".join(f"{k}=?" for k in fields)
        conn.execute(f"UPDATE teams SET {cols} WHERE id=?", (*fields.values(), tid))
        conn.commit()
    return tid


def rule_names(conn, team_id, cfg, now):
    flags.evaluate_team_flags(conn, team_id, cfg, now)
    return {f["rule"] for f in flags.flags_for_team(conn, team_id)}


def test_clean_team_has_no_flags(conn, cfg, start):
    tid = mk_team(conn, cfg, start)
    add_commit(conn, tid, start + timedelta(hours=1), "alice")
    add_commit(conn, tid, start + timedelta(hours=2), "bob")
    now = start + timedelta(hours=5)
    assert rule_names(conn, tid, cfg, now) == set()


def test_flag_repo_not_created_by_us(conn, cfg, start):
    tid = mk_team(conn, cfg, start, submitted_repo="sneaky/our-final")
    add_commit(conn, tid, start + timedelta(hours=1), "alice")
    assert "repo_not_created_by_us" in rule_names(conn, tid, cfg, start + timedelta(hours=2))
    f = [x for x in flags.flags_for_team(conn, tid) if x["rule"] == "repo_not_created_by_us"][0]
    assert f["severity"] == "serious" and "sneaky/our-final" in f["explanation"]


def test_flag_fork_of_team_repo(conn, cfg, start):
    a = mk_team(conn, cfg, start, name="Original", slug="team-original", tree_sha="tree-orig")
    b = mk_team(conn, cfg, start, name="Copy", slug="team-copy", repo_fork=1,
                repo_parent="catafork/team-original", tree_sha="tree-orig")
    add_commit(conn, a, start + timedelta(hours=1), "alice")
    add_commit(conn, b, start + timedelta(hours=1), "alice")
    now = start + timedelta(hours=2)
    assert "fork_of_team_repo" in rule_names(conn, b, cfg, now)
    assert "fork_of_team_repo" in rule_names(conn, a, cfg, now)  # identical tree


def test_flag_commits_before_kickoff(conn, cfg, start):
    tid = mk_team(conn, cfg, start)
    add_commit(conn, tid, start + timedelta(minutes=1), "alice")  # kickoff is start+10m
    assert "commits_before_kickoff" in rule_names(conn, tid, cfg, start + timedelta(hours=2))
    f = [x for x in flags.flags_for_team(conn, tid) if x["rule"] == "commits_before_kickoff"][0]
    assert "author_date" in json_loads(f["evidence"])["triggered_by"]


def test_flag_giant_first_commit(conn, cfg, start):
    tid = mk_team(conn, cfg, start)
    add_commit(conn, tid, start + timedelta(hours=1), "alice", files_changed=45, additions=10)
    assert "giant_first_commit" in rule_names(conn, tid, cfg, start + timedelta(hours=2))
    assert "giant_first_commit" not in rule_names(
        conn, mk_team(conn, cfg, start, name="Normal", slug="team-normal"), cfg, start)


def test_flag_force_push(conn, cfg, start):
    tid = mk_team(conn, cfg, start)
    add_commit(conn, tid, start + timedelta(hours=1), "alice")
    ingest.record_event(conn, tid, "history_rewrite", {"shas": ["deadbeef1234"], "head": "abc"})
    names = rule_names(conn, tid, cfg, start + timedelta(hours=2))
    assert "force_push_or_history_rewrite" in names


def test_flag_non_team_pusher(conn, cfg, start):
    tid = mk_team(conn, cfg, start)
    add_commit(conn, tid, start + timedelta(hours=1), "stranger", author_email="stranger@x.com")
    assert "non_team_pusher" in rule_names(conn, tid, cfg, start + timedelta(hours=2))


def test_flag_committed_secrets(conn, cfg, start):
    tid = mk_team(conn, cfg, start)
    add_commit(conn, tid, start + timedelta(hours=1), "alice", files=[
        {"path": "config.py", "additions": 2, "deletions": 0,
         "patch": '+KEY = "AKIAIOSFODNN7EXAMPLE"'}])
    names = rule_names(conn, tid, cfg, start + timedelta(hours=2))
    assert "committed_secrets" in names
    f = [x for x in flags.flags_for_team(conn, tid) if x["rule"] == "committed_secrets"][0]
    assert "Rotate the key" in f["explanation"]
    assert "AKIAIOSFODNN7EXAMPLE" not in f["evidence"]  # redacted


def test_flag_inactive_member(conn, cfg, start):
    tid = mk_team(conn, cfg, start)
    add_commit(conn, tid, start + timedelta(hours=1), "alice")
    cutoff = config.parse_ts(cfg["flags"]["inactive_at"])
    assert "inactive_member" not in rule_names(conn, tid, cfg, cutoff - timedelta(hours=1))
    names = rule_names(conn, tid, cfg, cutoff + timedelta(minutes=5))
    assert "inactive_member" in names
    f = [x for x in flags.flags_for_team(conn, tid) if x["rule"] == "inactive_member"][0]
    assert "bob" in f["explanation"]


def test_flags_are_advisory_and_need_two_judges(conn, cfg, start):
    tid = mk_team(conn, cfg, start)
    add_commit(conn, tid, start + timedelta(hours=1), "stranger", author_email="s@x.com")
    rule_names(conn, tid, cfg, start + timedelta(hours=2))
    f = [x for x in flags.flags_for_team(conn, tid) if x["rule"] == "non_team_pusher"][0]
    fid = f["id"]
    # one judge: still unresolved
    r1 = flags.act_on_flag(conn, fid, "judge-a", "confirm")
    assert r1["status"] == "unresolved" and r1["confirmations"] == 1
    # same judge again does not count
    r2 = flags.act_on_flag(conn, fid, "judge-a", "confirm")
    assert r2["status"] == "unresolved"
    # second distinct judge confirms
    r3 = flags.act_on_flag(conn, fid, "judge-b", "confirm")
    assert r3["status"] == "confirmed" and r3["confirmations"] == 2
    acts = flags.flag_actions(conn, fid)
    assert {a["judge"] for a in acts} == {"judge-a", "judge-b"}
    assert all(a["at"] for a in acts)


def test_ignore_flag(conn, cfg, start):
    tid = mk_team(conn, cfg, start)
    add_commit(conn, tid, start + timedelta(hours=1), "stranger", author_email="s@x.com")
    rule_names(conn, tid, cfg, start + timedelta(hours=2))
    f = [x for x in flags.flags_for_team(conn, tid) if x["rule"] == "non_team_pusher"][0]
    res = flags.act_on_flag(conn, f["id"], "judge-a", "ignore")
    assert res["status"] == "ignored"


def json_loads(text):
    import json
    return json.loads(text)


def test_flag_fork_of_outside_repo_is_repo_not_created_by_us(conn, cfg, start):
    tid = mk_team(conn, cfg, start, name="Outside Fork", slug="team-outside-fork",
                  repo_fork=1, repo_parent="someone-else/random-repo")
    add_commit(conn, tid, start + timedelta(hours=1), "alice")
    names = rule_names(conn, tid, cfg, start + timedelta(hours=2))
    assert "repo_not_created_by_us" in names
    assert "fork_of_team_repo" not in names


def test_flag_secret_scanning_alert(conn, cfg, start):
    tid = mk_team(conn, cfg, start)
    add_commit(conn, tid, start + timedelta(hours=1), "alice")
    ingest.record_event(conn, tid, "secret_scanning", {"alerts": [
        {"number": 1, "secret_type": "github_personal_access_token", "path": "config.py", "state": "open"}]})
    names = rule_names(conn, tid, cfg, start + timedelta(hours=2))
    assert "committed_secrets" in names
    f = [x for x in flags.flags_for_team(conn, tid) if x["rule"] == "committed_secrets"][0]
    assert "GitHub secret scanning" in f["explanation"] and "Rotate" in f["explanation"]


def test_inactive_member_dawn_check(conn, cfg, start):
    tid = mk_team(conn, cfg, start)
    add_commit(conn, tid, start + timedelta(hours=1), "alice")
    dawn = config.parse_ts(cfg["flags"]["dawn_at"])
    # at the 23:00 cutoff: inactive_member only
    names = rule_names(conn, tid, cfg, config.parse_ts(cfg["flags"]["inactive_at"]) + timedelta(minutes=5))
    assert "inactive_member" in names and "inactive_member_dawn" not in names
    # at dawn: bob still zero -> dawn flag
    names = rule_names(conn, tid, cfg, dawn + timedelta(minutes=5))
    assert "inactive_member_dawn" in names
    f = [x for x in flags.flags_for_team(conn, tid) if x["rule"] == "inactive_member_dawn"][0]
    assert "two judges" in f["explanation"]
    # if bob commits between 23:00 and dawn, no dawn flag
    tid2 = mk_team(conn, cfg, start, name="Dawn OK", slug="team-dawn-ok")
    add_commit(conn, tid2, start + timedelta(hours=1), "alice")
    add_commit(conn, tid2, config.parse_ts(cfg["flags"]["inactive_at"]) + timedelta(hours=2), "bob")
    names2 = rule_names(conn, tid2, cfg, dawn + timedelta(minutes=5))
    assert "inactive_member_dawn" not in names2


def test_team_carried_by_one(conn, cfg, start):
    tid = mk_team(conn, cfg, start)
    for i in range(12):
        add_commit(conn, tid, start + timedelta(minutes=30 + i * 20), "alice")
    add_commit(conn, tid, start + timedelta(minutes=45), "bob")
    names = rule_names(conn, tid, cfg, start + timedelta(hours=5))
    assert "team_carried_by_one" in names
    f = [x for x in flags.flags_for_team(conn, tid) if x["rule"] == "team_carried_by_one"][0]
    assert "92%" in f["explanation"]  # 12 of 13
    # balanced team: no flag
    tid2 = mk_team(conn, cfg, start, name="Balanced", slug="team-balanced")
    for i in range(10):
        add_commit(conn, tid2, start + timedelta(minutes=30 + i * 30), "alice" if i % 2 else "bob")
    assert "team_carried_by_one" not in rule_names(conn, tid2, cfg, start + timedelta(hours=5))


def test_commit_farming_empty_and_burst(conn, cfg, start):
    tid = mk_team(conn, cfg, start)
    for i in range(6):
        add_commit(conn, tid, start + timedelta(hours=1, minutes=i * 20), "alice", additions=0, files=[])
    names = rule_names(conn, tid, cfg, start + timedelta(hours=4))
    assert "commit_farming" in names
    farm = [x for x in flags.flags_for_team(conn, tid) if x["rule"] == "commit_farming"]
    assert any("empty commits" in x["explanation"] for x in farm)
    # burst: 20 commits in 6 minutes
    tid2 = mk_team(conn, cfg, start, name="Burst", slug="team-burst")
    for i in range(20):
        add_commit(conn, tid2, start + timedelta(hours=2, seconds=i * 20), "alice", additions=5)
    names2 = rule_names(conn, tid2, cfg, start + timedelta(hours=4))
    farm2 = [x for x in flags.flags_for_team(conn, tid2) if x["rule"] == "commit_farming"]
    assert any("commits in" in x["explanation"] and "burst" not in x["rule"] for x in farm2)
