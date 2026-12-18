"""ForkWatch bridge: audit Catalyst team repositories with the vendored ForkWatch
scanner (https://github.com/vessel-69/git-checker) and surface its findings as
advisory fair-play flags in the leaderboard.

How it works:
  - every configured interval (config.json -> forkwatch), pick up to
    `teams_per_run` team repos round-robin;
  - mirror each repo with `git clone --bare` / `git fetch` into `.forkwatch/teams/`
    (no working tree, never writes to team repos);
  - run one ForkWatch local-target scan per batch with `range` covering the
    commits ingested for the team (falling back to HEAD), so ForkWatch's secret,
    risky-code, workflow, sensitive-path and history-rewrite checks run against
    the team's actual history;
  - map findings at/above `min_severity` into the `flags` table as
    `forkwatch_<rule_id>` (critical/high -> serious, medium -> warn, low/info -> info).
    Flags stay advisory and go through the same two-judge confirm/ignore workflow
    as every other flag.

ForkWatch's own JSON/Markdown reports and state DB live under `.forkwatch/`
(gitignored). Failures (clone, fetch, scan) never raise out of maybe_run and never
break a worker cycle; they are returned in the summary for the operator log.
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import sys
from pathlib import Path
from typing import Any, Iterable

from . import config, db

try:  # vendored at repo root
    from forkwatch.config import load_config as load_forkwatch_config
    from forkwatch.engine import Scanner
    from forkwatch.gitutil import run_git
except Exception as _import_exc:  # pragma: no cover - surfaced at runtime
    load_forkwatch_config = None
    Scanner = None
    run_git = None
    _IMPORT_ERROR = str(_import_exc)
else:
    _IMPORT_ERROR = None

ROOT = Path(config.ROOT)

DEFAULTS: dict[str, Any] = {
    "enabled": False,
    "interval_seconds": 600,
    "teams_per_run": 24,
    "min_severity": "medium",
    # Noise rules for a 24h event: benign build-file edits and informational
    # fork-divergence facts. Everything else ForkWatch emits is kept.
    "ignore_rules": [
        "SENSITIVE_PATH_CHANGED",
        "LOCAL_BRANCH_UNIQUE_COMMITS",
        "FORK_UNIQUE_COMMITS",
        "WF_YAML_PARSE_ERROR",
        "WF_TOO_LARGE_TO_AUDIT",
        "PATCH_TOO_LARGE_TO_SCAN",
        "REF_UPDATE_UNVERIFIABLE",
    ],
    "ignore_categories": [],
    "git_timeout_seconds": 180,
    "clone_base_url": "https://github.com",
    "dir": ".forkwatch",
    "rewrite_event_ttl_days": 7,
    "max_patch_bytes": 10_000_000,
}

SEVERITY_RANK = {"info": 0, "low": 1, "medium": 2, "high": 3, "critical": 4}
FLAG_SEVERITY = {
    "critical": "serious",
    "high": "serious",
    "medium": "warn",
    "low": "info",
    "info": "info",
}
LAST_RUN_KEY = "forkwatch.last_run"
CURSOR_KEY = "forkwatch.cursor"
LAST_SUMMARY_KEY = "forkwatch.last_summary"
_CLONE_RE = __import__("re").compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")


def section(cfg: dict[str, Any]) -> dict[str, Any]:
    raw = cfg.get("forkwatch") if isinstance(cfg, dict) else None
    out = dict(DEFAULTS)
    if isinstance(raw, dict):
        out.update({k: v for k, v in raw.items() if v is not None})
    return out


def base_dir(cfg: dict[str, Any], sec: dict[str, Any] | None = None) -> Path:
    sec = sec or section(cfg)
    p = Path(str(sec.get("dir") or ".forkwatch")).expanduser()
    return p if p.is_absolute() else (ROOT / p)


def _flag_severity(fw_severity: str) -> str:
    return FLAG_SEVERITY.get(str(fw_severity or "").lower(), "warn")


def _flag_rule(rule_id: str) -> str:
    return "forkwatch_" + str(rule_id or "finding").lower()


def _compact(value: Any, *, max_str: int = 1200, max_list: int = 25, max_items: int = 30) -> Any:
    if isinstance(value, str):
        return value if len(value) <= max_str else value[: max_str - 1] + "…"
    if isinstance(value, list):
        out = [_compact(v, max_str=max_str, max_list=max_list, max_items=max_items) for v in value[:max_list]]
        if len(value) > max_list:
            out.append(f"… {len(value) - max_list} more")
        return out
    if isinstance(value, dict):
        items = list(value.items())[:max_items]
        out = {str(k): _compact(v, max_str=max_str, max_list=max_list, max_items=max_items) for k, v in items}
        if len(value) > max_items:
            out["_truncated_keys"] = len(value) - max_items
        return out
    return value


def _flag_from_finding(finding: dict[str, Any], team: dict[str, Any]) -> dict[str, Any]:
    rule_id = str(finding.get("rule_id") or "FINDING")
    fw_severity = str(finding.get("severity") or "medium").lower()
    title = str(finding.get("title") or rule_id)
    commit = finding.get("commit")
    path = finding.get("path")
    line = finding.get("line")
    branch = finding.get("branch")
    loc = []
    if commit:
        loc.append(str(commit)[:7])
    if path:
        loc.append(f"{path}:{line}" if line is not None else str(path))
    if branch and not str(branch).startswith("team-"):
        loc.append(str(branch))
    explanation = f"ForkWatch [{rule_id}] {title}"
    if loc:
        explanation += " (" + ", ".join(loc) + ")"
    explanation = explanation[:900]
    evidence = {
        "source": "forkwatch",
        "rule_id": rule_id,
        "category": finding.get("category"),
        "certainty": finding.get("certainty"),
        "forkwatch_severity": fw_severity,
        "title": title,
        "target_id": finding.get("target_id"),
        "team_repo": team.get("repo_full_name"),
        "branch": branch,
        "commit": commit,
        "path": path,
        "line": line,
        "evidence": _compact(str(finding.get("evidence") or "")),
        "details": _compact(finding.get("details") or {}),
        "first_seen": finding.get("first_seen"),
        "last_seen": finding.get("last_seen"),
    }
    fingerprint = str(finding.get("fingerprint") or "").strip()
    if not fingerprint:
        import hashlib

        fingerprint = hashlib.sha256(
            f"{team.get('id')}|{rule_id}|{commit}|{path}|{line}".encode("utf-8", "replace")
        ).hexdigest()[:40]
    return {
        "rule": _flag_rule(rule_id),
        "severity": _flag_severity(fw_severity),
        "fingerprint": fingerprint,
        "evidence": evidence,
        "explanation": explanation,
    }


def _valid_repo(full_name: str | None) -> bool:
    if not full_name or not isinstance(full_name, str):
        return False
    name = full_name.strip()
    return bool(_CLONE_RE.match(name)) and all(seg not in (".", "..") for seg in name.split("/"))


def _token() -> str:
    return os.environ.get("GITHUB_TOKEN") or config.TOKEN or ""


def _mirror_repo(url: str, dest: Path, token: str, timeout: int) -> None:
    """Clone or force-fetch a bare mirror so refs/heads mirrors the remote exactly.

    Force updates are deliberate: ForkWatch compares ref snapshots between scans to
    detect non-fast-forward history rewrites.
    """
    env = os.environ.copy()
    env.setdefault("GIT_TERMINAL_PROMPT", "0")
    if url.startswith(("https://", "http://")) and token:
        from forkwatch.gitutil import git_env_for_url

        env = git_env_for_url(url, token)
    if (dest / "HEAD").exists():
        run_git(["remote", "set-url", "origin", url], cwd=dest, timeout=min(timeout, 60), check=False)
        probe = run_git(["remote", "get-url", "origin"], cwd=dest, timeout=min(timeout, 60), check=False)
        if probe.returncode != 0:
            run_git(["remote", "add", "origin", url], cwd=dest, timeout=min(timeout, 60))
        run_git(
            ["fetch", "--quiet", "--no-tags", "--prune", "--force", "origin", "+refs/heads/*:refs/heads/*"],
            cwd=dest,
            env=env,
            timeout=timeout,
        )
    else:
        if dest.exists():
            shutil.rmtree(dest)
        dest.parent.mkdir(parents=True, exist_ok=True)
        run_git(["clone", "--quiet", "--bare", "--no-tags", url, str(dest)], env=env, timeout=timeout)
        run_git(["config", "gc.auto", "0"], cwd=dest, timeout=30, check=False)


def _range_expression(conn, mirror: Path, team_id: int) -> str:
    """Audit from the earliest ingested commit onward when it is an ancestor of HEAD.

    Falls back to HEAD (all history) for repos with a single root commit or when
    the ingested range is not reachable from the mirror's HEAD branch.
    """
    try:
        r = db.row(
            conn,
            """SELECT sha FROM commits
               WHERE team_id=? AND sha IS NOT NULL AND TRIM(sha) != ''
               ORDER BY COALESCE(author_date, ''), id LIMIT 1""",
            (team_id,),
        )
    except Exception:
        r = None
    if not r:
        return "HEAD"
    sha = str(r["sha"]).strip()
    has_commit = run_git(["rev-parse", "--verify", "--quiet", f"{sha}^{{commit}}"], cwd=mirror, check=False, timeout=30)
    if has_commit.returncode != 0:
        return "HEAD"
    parent = run_git(["rev-parse", "--verify", "--quiet", f"{sha}^"], cwd=mirror, check=False, timeout=30)
    if parent.returncode != 0:
        return "HEAD"
    anc = run_git(["merge-base", "--is-ancestor", sha, "HEAD"], cwd=mirror, check=False, timeout=60)
    if anc.returncode != 0:
        return "HEAD"
    return f"{sha}^..HEAD"


def _filter_settings(sec: dict[str, Any]) -> tuple[int, set[str], set[str]]:
    min_sev = str(sec.get("min_severity") or "medium").lower()
    if min_sev not in SEVERITY_RANK:
        min_sev = "medium"
    min_rank = SEVERITY_RANK[min_sev]
    ignore_rules = set()
    for r in sec.get("ignore_rules") or []:
        ignore_rules.add(str(r).strip().upper())
    ignore_cats = set()
    for c in sec.get("ignore_categories") or []:
        ignore_cats.add(str(c).strip().lower())
    return min_rank, ignore_rules, ignore_cats


def _upsert_flag(conn, team_id: int, flag: dict[str, Any], now_iso: str) -> None:
    conn.execute(
        """INSERT INTO flags (team_id, rule, severity, fingerprint, evidence, explanation,
                              status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'unresolved', ?, ?)
           ON CONFLICT(team_id, rule, fingerprint) DO UPDATE SET
             severity=excluded.severity, evidence=excluded.evidence,
             explanation=excluded.explanation, updated_at=excluded.updated_at""",
        (
            team_id,
            flag["rule"],
            flag["severity"],
            flag["fingerprint"],
            json.dumps(flag["evidence"], sort_keys=True, default=str),
            flag["explanation"],
            now_iso,
            now_iso,
        ),
    )


def audit_teams(
    conn,
    cfg: dict[str, Any],
    now=None,
    *,
    team_ids: Iterable[int] | None = None,
    limit: int | None = None,
    clone_base_url: str | None = None,
) -> dict[str, Any]:
    """Run one ForkWatch audit over the selected teams and write flags.

    `team_ids` pins the exact teams (tests, manual runs). Otherwise up to `limit`
    teams are taken round-robin using a cursor in the kv table.
    """
    if _IMPORT_ERROR:
        raise RuntimeError(f"ForkWatch is not importable: {_IMPORT_ERROR}")
    sec = section(cfg)
    now = now or config.now_utc()
    now_iso = config.iso(now)
    root = base_dir(cfg, sec)
    mirror_root = root / "teams"
    report_dir = root / "reports"
    runtime_cfg_path = root / "runtime-config.json"
    root.mkdir(parents=True, exist_ok=True)

    all_teams = [
        dict(r)
        for r in db.rows(
            conn,
            """SELECT id, name, repo_full_name FROM teams
               WHERE repo_full_name IS NOT NULL AND TRIM(repo_full_name) != ''
               ORDER BY id""",
        )
    ]
    if team_ids is not None:
        wanted = {int(t) for t in team_ids}
        chosen = [t for t in all_teams if t["id"] in wanted]
    elif limit and len(all_teams) > limit:
        try:
            cursor = int(db.get_kv(conn, CURSOR_KEY, "0") or 0) % len(all_teams)
        except Exception:
            cursor = 0
        chosen = [all_teams[(cursor + i) % len(all_teams)] for i in range(limit)]
        db.upsert_kv(conn, CURSOR_KEY, str((cursor + limit) % len(all_teams)))
    else:
        chosen = all_teams

    summary: dict[str, Any] = {
        "ran": True,
        "at": now_iso,
        "teams_selected": len(chosen),
        "teams_scanned": 0,
        "findings_total": 0,
        "flags_written": 0,
        "findings_filtered": 0,
        "scan_errors": [],
        "team_errors": [],
        "report_json": None,
        "report_md": None,
    }
    if not chosen:
        return summary

    token = _token()
    base_url = str(clone_base_url or sec.get("clone_base_url") or "https://github.com").rstrip("/")
    timeout = max(10, int(sec.get("git_timeout_seconds") or 180))
    targets: list[dict[str, Any]] = []
    target_team: dict[str, dict[str, Any]] = {}

    for team in chosen:
        repo = str(team.get("repo_full_name") or "").strip()
        if not _valid_repo(repo):
            summary["team_errors"].append(
                {"team_id": team["id"], "team": team.get("name"), "stage": "repo_name",
                 "message": f"invalid repo_full_name: {repo!r}"}
            )
            continue
        url = f"{base_url}/{repo}.git"
        mirror = mirror_root / f"team-{team['id']}"
        try:
            _mirror_repo(url, mirror, token, timeout)
        except Exception as exc:
            summary["team_errors"].append(
                {"team_id": team["id"], "team": team.get("name"), "stage": "mirror",
                 "message": str(exc)[:500]}
            )
            continue
        target_id = f"team-{team['id']}"
        targets.append({
            "id": target_id,
            "type": "local",
            "path": str(mirror),
            "range": _range_expression(conn, mirror, team["id"]),
        })
        target_team[target_id] = team

    if not targets:
        return summary

    raw_cfg = {
        "settings": {
            "state_db": str(root / "state.db"),
            "cache_dir": str(root / "cache"),
            "report_dir": str(report_dir),
            "fail_on_severity": "none",
            "max_workers": 1,
            "git_timeout": timeout,
            "scan_branches": "all",
            "rewrite_event_ttl_days": int(sec.get("rewrite_event_ttl_days") or 7),
            "strict_exact": False,
            "allow_partial": True,
            "redact_secrets": True,
            "max_patch_bytes": int(sec.get("max_patch_bytes") or 10_000_000),
        },
        "checks": sec.get("checks") if isinstance(sec.get("checks"), dict) else {},
        "targets": targets,
        "notify": {"github": {"enabled": False}, "webhook": {"enabled": False}},
    }
    tmp = runtime_cfg_path.with_name(runtime_cfg_path.name + f".tmp.{os.getpid()}")
    tmp.write_text(json.dumps(raw_cfg, indent=2, sort_keys=True), encoding="utf-8")
    tmp.replace(runtime_cfg_path)

    fw_cfg = load_forkwatch_config(runtime_cfg_path)
    scanner = Scanner(fw_cfg, allow_partial=True)
    report, _exit_code, json_out, md_out = scanner.run(
        no_notify=True,
        output_dir=str(report_dir),
        json_path=str(report_dir / "forkwatch-report.json"),
        md_path=str(report_dir / "forkwatch-report.md"),
    )
    summary["teams_scanned"] = len(targets)
    summary["report_json"] = str(json_out)
    summary["report_md"] = str(md_out)
    summary["scan_errors"] = [
        {k: v for k, v in e.items() if k in ("target_id", "stage", "branch", "commit", "path", "message")}
        for e in (report.get("scan_errors") or [])[:30]
    ]

    findings = report.get("findings") or []
    summary["findings_total"] = len(findings)
    min_rank, ignore_rules, ignore_cats = _filter_settings(sec)
    for finding in findings:
        target = target_team.get(str(finding.get("target_id")))
        if not target:
            summary["findings_filtered"] += 1
            continue
        rule_id = str(finding.get("rule_id") or "").upper()
        category = str(finding.get("category") or "").lower()
        rank = SEVERITY_RANK.get(str(finding.get("severity") or "info").lower(), 0)
        if rule_id in ignore_rules or category in ignore_cats or rank < min_rank:
            summary["findings_filtered"] += 1
            continue
        flag = _flag_from_finding(finding, target)
        _upsert_flag(conn, target["id"], flag, now_iso)
        summary["flags_written"] += 1

    conn.commit()
    return summary


def maybe_run(
    conn,
    cfg: dict[str, Any],
    now=None,
    *,
    force: bool = False,
    team_ids: Iterable[int] | None = None,
    limit: int | None = None,
    clone_base_url: str | None = None,
) -> dict[str, Any] | None:
    """Interval-gated entry point used by the worker loop.

    Returns None when disabled. Never raises: failures are returned in the summary
    so one bad ForkWatch run cannot interrupt polling/scoring/flags.
    """
    sec = section(cfg)
    if not sec.get("enabled"):
        return None
    now = now or config.now_utc()
    now_ts = now.timestamp()
    interval = max(30, int(sec.get("interval_seconds") or 600))
    last_raw = db.get_kv(conn, LAST_RUN_KEY)
    if not force and last_raw is not None:
        try:
            last = float(last_raw)
        except (TypeError, ValueError):
            last = None
        if last is not None and 0 <= (now_ts - last) < interval:
            return {"skipped": "interval", "next_in_seconds": int(interval - (now_ts - last))}
    if limit is None and team_ids is None:
        try:
            limit = max(1, int(sec.get("teams_per_run") or 24))
        except (TypeError, ValueError):
            limit = 24
    try:
        summary = audit_teams(
            conn,
            cfg,
            now,
            team_ids=team_ids,
            limit=limit,
            clone_base_url=clone_base_url,
        )
    except Exception as exc:
        summary = {
            "ran": False,
            "at": config.iso(now),
            "error": str(exc)[:500],
            "teams_selected": 0,
            "teams_scanned": 0,
            "findings_total": 0,
            "flags_written": 0,
        }
    db.upsert_kv(conn, LAST_RUN_KEY, str(now_ts))
    db.upsert_kv(conn, LAST_SUMMARY_KEY, db.dumps(summary))
    conn.commit()
    return summary


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Run ForkWatch against Catalyst team repos and write flags.")
    parser.add_argument("--once", action="store_true", help="Run now, ignoring the configured interval")
    parser.add_argument("--all", action="store_true", help="Ignore teams_per_run and audit every team")
    parser.add_argument("--team", type=int, action="append", dest="team_ids", default=None,
                        help="Limit to a team id (repeatable)")
    parser.add_argument("--db", default=None, help="SQLite path (default CATALYST_DB / catalyst.db)")
    parser.add_argument("--config", default=None, help="config.json path")
    parser.add_argument("--clone-base-url", default=None, help="Override clone base URL (default https://github.com)")
    args = parser.parse_args(argv)

    conn = db.connect(args.db)
    db.init_db(conn)
    try:
        cfg = config.load_config(args.config)
        now = config.now_utc()
        if args.team_ids:
            summary = audit_teams(
                conn, cfg, now, team_ids=args.team_ids, clone_base_url=args.clone_base_url,
            )
            db.upsert_kv(conn, LAST_RUN_KEY, str(now.timestamp()))
            db.upsert_kv(conn, LAST_SUMMARY_KEY, db.dumps(summary))
            conn.commit()
        elif args.all:
            summary = audit_teams(conn, cfg, now, clone_base_url=args.clone_base_url)
            db.upsert_kv(conn, LAST_RUN_KEY, str(now.timestamp()))
            db.upsert_kv(conn, LAST_SUMMARY_KEY, db.dumps(summary))
            conn.commit()
        else:
            summary = maybe_run(conn, cfg, force=args.once, clone_base_url=args.clone_base_url)
            if summary is None:
                summary = {"skipped": "disabled"}
        print(json.dumps(summary, indent=2, default=str))
        return 0
    finally:
        conn.close()


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
