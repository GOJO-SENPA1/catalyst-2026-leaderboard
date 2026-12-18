"""The score: 0 to 100 across four components. Pure functions over DB rows.

Weights and thresholds come from config.json. Nothing here touches the network
and nothing modifies team repos.
"""
import difflib
import json
from datetime import timedelta

from . import config
from . import db


def _clamp(x, lo=0.0, hi=1.0):
    return max(lo, min(hi, x))


# ---- A. commit rhythm ------------------------------------------------
def compute_rhythm(commits, kickoff, cfg):
    scfg = cfg["scoring"]["rhythm"]
    w = cfg["scoring"]["weights"]["rhythm"]
    start, end = config.window(cfg)
    bucket_seconds = scfg["bucket_minutes"] * 60
    total_buckets = int((end - start).total_seconds() // bucket_seconds)
    buckets, early = set(), set()
    early_end = kickoff + timedelta(hours=scfg["early_window_hours"])
    for c in commits:
        ts = c["author_date"] or c["committer_date"]
        if not ts:
            continue
        t = config.parse_ts(ts)
        if t < start or t > end:
            continue
        idx = int((t - start).total_seconds() // bucket_seconds)
        if 0 <= idx < total_buckets:
            buckets.add(idx)
        if kickoff <= t <= early_end:
            early.add(int((t - kickoff).total_seconds() // bucket_seconds))
    coverage = len(buckets) / total_buckets if total_buckets else 0.0
    steady_w = w * scfg.get("steady_share", 0.8)
    early_w = w - steady_w
    full = max(1, scfg.get("early_full_buckets", 3))
    early_frac = _clamp(len(early) / full)
    score = round(steady_w * coverage + early_w * early_frac, 4)
    return score, {
        "active_buckets": len(buckets),
        "total_buckets": total_buckets,
        "coverage": round(coverage, 4),
        "early_buckets": len(early),
        "early_full_buckets": full,
        "early_frac": round(early_frac, 4),
        "steady_points": round(steady_w * coverage, 4),
        "early_points": round(early_w * early_frac, 4),
    }


# ---- B. teamwork balance --------------------------------------------
def compute_teamwork(member_logins, commits, cfg):
    w = cfg["scoring"]["weights"]["teamwork"]
    threshold = cfg["scoring"]["teamwork"]["meaningful_share"]
    roster = sorted({(m or "").lower() for m in member_logins if m})
    counts = {}
    for c in commits:
        login = (c["author_login"] or "").lower()
        if login in roster:
            counts[login] = counts.get(login, 0) + 1
    detail = {"roster": roster, "counts": counts, "threshold": threshold}
    if len(roster) <= 1:
        detail["mode"] = "solo"
        detail["note"] = "Solo team: midpoint, neither advantaged nor punished."
        return round(w * 0.5, 4), detail
    total = sum(counts.values())
    detail["total_roster_commits"] = total
    if total == 0:
        detail["mode"] = "no-commits"
        return 0.0, detail
    contributors = [m for m in roster if counts.get(m, 0) > 0]
    detail["contributors"] = contributors
    if len(contributors) == 1:
        detail["mode"] = "single-contributor"
        detail["note"] = "One contributing member: midpoint; inactive members are flagged, not deducted."
        return round(w * 0.5, 4), detail
    shares = {m: counts[m] / total for m in contributors}
    good = [m for m in contributors if shares[m] >= threshold]
    score = w * len(good) / len(contributors)
    detail.update({
        "mode": "balance",
        "shares": {m: round(s, 4) for m, s in shares.items()},
        "meaningful_members": good,
        "score": round(score, 4),
    })
    return round(score, 4), detail


# ---- C. checkpoint progress ----------------------------------------
def compute_checkpoints(snapshots, cfg):
    ccfg = cfg["scoring"]["checkpoints"]
    w = cfg["scoring"]["weights"]["checkpoints"]
    n = len(ccfg["at"])
    sizes = []
    missing = []
    prev = 0
    for i, snap in enumerate(snapshots):
        if snap is None:
            missing.append(i)
            sizes.append(prev)
            continue
        size = (snap.get("lines") or 0) + (snap.get("files") or 0)
        sizes.append(size)
        prev = size
    final = sizes[-1] if sizes else 0
    if final <= 0:
        return 0.0, {"sizes": sizes, "missing": missing, "meaningful": [False] * n,
                     "note": "No content at the final checkpoint."}
    min_inc = max(ccfg["min_increment_abs"], ccfg["min_increment_share"] * final)
    meaningful = []
    deltas = []
    last = 0
    for i, s in enumerate(sizes):
        d = s - last
        deltas.append(d)
        ok = (i not in missing) and d >= min_inc
        meaningful.append(ok)
        last = s
    score = w * sum(meaningful) / n
    return round(score, 4), {
        "sizes": sizes,
        "deltas": deltas,
        "meaningful": meaningful,
        "min_increment": round(min_inc, 2),
        "missing": missing,
        "points_per_checkpoint": round(w / n, 4),
    }


# ---- D. MVP to final consistency -----------------------------------
def _matching_lines(old_lines, new_lines):
    if not old_lines or not new_lines:
        return 0
    sm = difflib.SequenceMatcher(None, old_lines, new_lines, autojunk=False)
    return sum(b.size for b in sm.get_matching_blocks() if b.size)


def compute_consistency(snap_mvp, snap_final, cfg):
    w = cfg["scoring"]["weights"]["consistency"]
    ccfg = cfg["scoring"]["consistency"]
    if snap_mvp is None or snap_final is None:
        return 0.0, {"note": "MVP or final snapshot missing.", "complete": False}
    mvp_files = snap_mvp.get("files") or {}
    final_files = snap_final.get("files") or {}
    if not mvp_files:
        return 0.0, {"note": "No MVP at the 17:00 cut.", "complete": True,
                     "file_overlap": 0.0, "line_overlap": 0.0}
    mvp_lines_total = sum((f.get("lines") or 0) for f in mvp_files.values())
    final_lines_total = sum((f.get("lines") or 0) for f in final_files.values())
    matched = 0
    for path, f in mvp_files.items():
        old = (f.get("content") or "").splitlines()
        if not old:
            continue
        if path not in final_files:
            continue
        new = (final_files[path].get("content") or "").splitlines()
        matched += _matching_lines(old, new)
    both_files = len(set(mvp_files) & set(final_files))
    file_overlap = both_files / len(mvp_files)
    line_overlap = matched / mvp_lines_total if mvp_lines_total else 0.0
    persist = 0.5 * file_overlap + 0.5 * line_overlap if mvp_lines_total else file_overlap
    new_after = _clamp(1 - (matched / final_lines_total)) if final_lines_total else 0.0
    score = w * persist
    penalty = None
    if persist < ccfg["vanish_threshold"]:
        score = 0.0
        penalty = "mvp_vanished"
    elif (new_after > ccfg["burst_threshold"]
          and line_overlap < ccfg["burst_max_line_overlap"]
          and final_lines_total >= ccfg["burst_min_final_lines"]):
        score *= 0.5
        penalty = "final_appeared_from_nowhere"
    return round(score, 4), {
        "complete": True,
        "file_overlap": round(file_overlap, 4),
        "line_overlap": round(line_overlap, 4),
        "persist": round(persist, 4),
        "new_after_mvp": round(new_after, 4),
        "mvp_files": len(mvp_files),
        "final_files": len(final_files),
        "mvp_lines": mvp_lines_total,
        "final_lines": final_lines_total,
        "matched_lines": matched,
        "penalty": penalty,
    }


def mvp_file_diff(snap_mvp, snap_final):
    """Per-file view of the MVP -> final comparison, for the admin page."""
    if not snap_mvp or not snap_final:
        return []
    final_files = snap_final.get("files") or {}
    rows = []
    for path, f in sorted((snap_mvp.get("files") or {}).items()):
        old_lines = (f.get("content") or "").splitlines()
        entry = {"path": path, "mvp_lines": f.get("lines") or 0, "final_lines": None,
                 "matched_lines": 0, "kept_pct": 0.0, "status": "removed"}
        nf = final_files.get(path)
        if nf is not None:
            new_lines = (nf.get("content") or "").splitlines()
            matched = _matching_lines(old_lines, new_lines) if old_lines else 0
            if not old_lines:
                pct = 1.0
            else:
                pct = matched / len(old_lines)
            status = "kept" if pct >= 0.999 else ("changed" if matched else "rewritten")
            entry.update(final_lines=nf.get("lines") or 0, matched_lines=matched,
                         kept_pct=round(pct, 3), status=status)
        rows.append(entry)
    return rows


# ---- orchestration -------------------------------------------------
def load_team_data(conn, team_id, cfg):
    team = db.row(conn, "SELECT * FROM teams WHERE id=?", (team_id,))
    members = [r["github_login"] for r in
               db.rows(conn, "SELECT github_login FROM team_members WHERE team_id=?", (team_id,))
               if r["github_login"]]
    commits = [dict(r) for r in
               db.rows(conn, "SELECT * FROM commits WHERE team_id=? ORDER BY author_date", (team_id,))]
    snapshots = []
    for key in range(len(cfg["scoring"]["checkpoints"]["at"])):
        cp = db.row(conn, "SELECT * FROM checkpoints WHERE team_id=? AND key=?", (team_id, key))
        if not cp or cp["taken_at"] is None:
            snapshots.append(None)
            continue
        files = {}
        for f in db.rows(conn, "SELECT path, lines, content FROM checkpoint_files WHERE checkpoint_id=?", (cp["id"],)):
            files[f["path"]] = {"lines": f["lines"] or 0, "content": f["content"]}
        snapshots.append({"files": files, "lines": cp["lines"] or 0, "files_count": cp["files"] or 0,
                          "run_ok": cp["run_ok"]})
    return {"team": dict(team), "members": members, "commits": commits, "snapshots": snapshots}


def compute_score(data, cfg):
    team = data["team"]
    commits = data["commits"]
    kickoff = config.parse_ts(team["kickoff_at"] or cfg["event"]["window_start"])
    rhythm, rhythm_d = compute_rhythm(commits, kickoff, cfg)
    teamwork, teamwork_d = compute_teamwork(data["members"], commits, cfg)
    snaps = []
    for s in data["snapshots"]:
        if s is None:
            snaps.append(None)
        else:
            snaps.append({"files": s.get("files_count", len(s.get("files", {}))),
                          "lines": s.get("lines", 0)})
    checkpoints, checkpoints_d = compute_checkpoints(snaps, cfg)
    mvp_i = cfg["scoring"]["consistency"]["mvp_checkpoint"]
    final_i = cfg["scoring"]["consistency"]["final_checkpoint"]
    consistency, consistency_d = compute_consistency(data["snapshots"][mvp_i],
                                                      data["snapshots"][final_i], cfg)
    total = round(rhythm + teamwork + checkpoints + consistency, 4)
    return {
        "rhythm": rhythm, "teamwork": teamwork, "checkpoints": checkpoints,
        "consistency": consistency, "total": total,
        "detail": {"rhythm": rhythm_d, "teamwork": teamwork_d,
                   "checkpoints": checkpoints_d, "consistency": consistency_d},
    }


def score_team(conn, team_id, cfg, now=None):
    data = load_team_data(conn, team_id, cfg)
    result = compute_score(data, cfg)
    conn.execute(
        """INSERT INTO scores (team_id, computed_at, rhythm, teamwork, checkpoints, consistency, total, detail)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(team_id) DO UPDATE SET computed_at=excluded.computed_at,
             rhythm=excluded.rhythm, teamwork=excluded.teamwork, checkpoints=excluded.checkpoints,
             consistency=excluded.consistency, total=excluded.total, detail=excluded.detail""",
        (team_id, config.iso(now or config.now_utc()), result["rhythm"], result["teamwork"],
         result["checkpoints"], result["consistency"], result["total"], json.dumps(result["detail"])),
    )
    conn.commit()
    return result


def score_all(conn, cfg, now=None):
    out = {}
    for t in db.rows(conn, "SELECT id FROM teams"):
        out[t["id"]] = score_team(conn, t["id"], cfg, now=now)
    return out
