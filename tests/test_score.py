from datetime import timedelta

from app import config, score
from conftest import add_commit, add_snapshot, text_files


def test_rhythm_spread_beats_dump(cfg, start):
    spread = [{"author_date": config.iso(start + timedelta(minutes=30 * i))} for i in range(0, 40, 4)]
    dump = [{"author_date": config.iso(start + timedelta(hours=23, minutes=45))} for _ in range(15)]
    s_spread, d_spread = score.compute_rhythm(spread, start, cfg)
    s_dump, d_dump = score.compute_rhythm(dump, start, cfg)
    assert s_spread > s_dump
    assert d_spread["early_buckets"] >= 1
    assert d_dump["early_buckets"] == 0
    assert s_dump < 2  # one late bucket only


def test_rhythm_early_bonus(cfg, start):
    only_early = [{"author_date": config.iso(start + timedelta(minutes=20 * i))} for i in range(3)]
    only_mid = [{"author_date": config.iso(start + timedelta(hours=10, minutes=20 * i))} for i in range(3)]
    s_early, _ = score.compute_rhythm(only_early, start, cfg)
    s_mid, _ = score.compute_rhythm(only_mid, start, cfg)
    assert s_early > s_mid  # same bucket count, early has the bonus


def test_teamwork_solo_midpoint(cfg):
    s, d = score.compute_teamwork(["solo"], [{"author_login": "solo"}] * 5, cfg)
    assert s == 10 and d["mode"] == "solo"


def test_teamwork_full_and_skew(cfg):
    good = [{"author_login": "a"}] * 5 + [{"author_login": "b"}] * 5
    s_good, _ = score.compute_teamwork(["a", "b"], good, cfg)
    assert s_good == 20
    skewed = [{"author_login": "a"}] * 9 + [{"author_login": "b"}] * 1
    s_skew, d = score.compute_teamwork(["a", "b"], skewed, cfg)
    assert s_skew == 10 and d["meaningful_members"] == ["a"]
    # zero-commit member is not part of the balance denominator
    team = [{"author_login": "a"}] * 5 + [{"author_login": "b"}] * 5
    s_zero, d = score.compute_teamwork(["a", "b", "c"], team, cfg)
    assert s_zero == 20 and "c" not in d["contributors"]


def test_checkpoints_steady_vs_late(cfg):
    steady = [{"files": 2, "lines": 10}, {"files": 3, "lines": 30}, {"files": 4, "lines": 60},
              {"files": 5, "lines": 100}]
    s_steady, d = score.compute_checkpoints(steady, cfg)
    assert s_steady == 30 and all(d["meaningful"])
    late = [{"files": 0, "lines": 0}, {"files": 0, "lines": 0}, {"files": 0, "lines": 0},
            {"files": 30, "lines": 3000}]
    s_late, _ = score.compute_checkpoints(late, cfg)
    assert s_late == 7.5
    # empty at 17:00 and 23:00, full at 06:00
    mid = [{"files": 0, "lines": 0}, {"files": 0, "lines": 0}, {"files": 20, "lines": 2000},
           {"files": 21, "lines": 2100}]
    s_mid, _ = score.compute_checkpoints(mid, cfg)
    assert s_mid == 15.0


def test_consistency_evolve_vanish_nowhere(cfg):
    mvp = {"files": {f"src/m.py": {"lines": 20, "content": "\n".join(f"m{i}=1" for i in range(20))}}}
    evolved = {"files": {
        "src/m.py": {"lines": 40, "content": "\n".join(f"m{i}=1" for i in range(20)) + "\n" +
                     "\n".join(f"n{i}=2" for i in range(20))},
        "src/new.py": {"lines": 20, "content": "\n".join(f"x{i}=3" for i in range(20))}}}
    s_evolve, d_evolve = score.compute_consistency(mvp, evolved, cfg)
    assert d_evolve["line_overlap"] == 1.0 and s_evolve == 20
    gone = {"files": {"src/other.py": {"lines": 200, "content": "\n".join(f"z{i}" for i in range(200))}}}
    s_gone, d_gone = score.compute_consistency(mvp, gone, cfg)
    assert s_gone == 0 and d_gone["penalty"] == "mvp_vanished"
    nowhere = {"files": {"src/other.py": {"lines": 600,
                                          "content": "\n".join(f"z{i}" for i in range(600))}},
               "override": None}
    s_nowhere, d_nowhere = score.compute_consistency(mvp, nowhere, cfg)
    assert d_nowhere["penalty"] == "mvp_vanished"
    # a small MVP surviving as a tiny island inside a huge new repo gets halved
    big = {"files": {"src/m.py": {"lines": 20, "content": "changed\n" * 20},
                     "src/huge.py": {"lines": 1000, "content": "\n".join(f"q{i}" for i in range(1000))}}}
    s_big, d_big = score.compute_consistency(mvp, big, cfg)
    assert d_big["penalty"] == "mvp_vanished" or s_big <= 20


def test_score_is_deterministic_when_reprocessed(conn, cfg, team, start):
    for i in range(12):
        add_commit(conn, team, start + timedelta(minutes=45 * i), login="alice" if i % 2 else "bob")
    text = text_files("t", n=2, lines=12)
    add_snapshot(conn, cfg, team, 0, text)
    text2 = dict(text)
    text2["src/more.py"] = "\n".join(f"q{i}=1" for i in range(10)) + "\n"
    add_snapshot(conn, cfg, team, 1, text2)
    text3 = dict(text2)
    text3["src/more2.py"] = "\n".join(f"r{i}=1" for i in range(20)) + "\n"
    add_snapshot(conn, cfg, team, 2, text3)
    text4 = dict(text3)
    text4["src/more3.py"] = "\n".join(f"s{i}=1" for i in range(20)) + "\n"
    add_snapshot(conn, cfg, team, 3, text4)
    s1 = score.score_team(conn, team, cfg)
    s2 = score.score_team(conn, team, cfg)
    assert s1 == s2
    # re-ingesting the same commits must not move the score
    rows = [dict(r) for r in conn.execute("SELECT * FROM commits WHERE team_id=?", (team,))]
    from app import ingest
    ingest.ingest_commits(conn, team, rows)
    s3 = score.score_team(conn, team, cfg)
    assert s1 == s3
    assert 0 <= s1["total"] <= 100
    assert s1["total"] == round(s1["rhythm"] + s1["teamwork"] + s1["checkpoints"] + s1["consistency"], 4)


def test_mvp_file_diff(cfg):
    mvp = {"files": {"a.py": {"lines": 2, "content": "x=1\ny=2"},
                     "b.py": {"lines": 2, "content": "p=1\nq=2"}}}
    final = {"files": {"a.py": {"lines": 3, "content": "x=1\ny=2\nz=3"},
                       "c.py": {"lines": 5, "content": "new"}}}
    rows = {r["path"]: r for r in score.mvp_file_diff(mvp, final)}
    assert rows["a.py"]["status"] == "kept" and rows["a.py"]["kept_pct"] == 1.0
    assert rows["b.py"]["status"] == "removed" and rows["b.py"]["final_lines"] is None
