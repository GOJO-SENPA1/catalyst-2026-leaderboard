"""Checkpoints: repo snapshots at four fixed times, plus a cheap run check.

A checkpoint stores file paths, line counts, content (for text files up to a
cap), and the result of trying to run the project with no network.
"""
import base64
import hashlib
import os
import shutil
import subprocess
import tempfile

from . import config
from . import db

MAX_CONTENT_BYTES = 200_000
TEXT_EXT_BLOCKLIST = {
    ".png", ".jpg", ".jpeg", ".gif", ".pdf", ".zip", ".gz", ".tar", ".mp4", ".mov",
    ".ico", ".woff", ".woff2", ".ttf", ".otf", ".eot", ".so", ".dll", ".exe", ".bin",
}


def is_text(path):
    ext = os.path.splitext(path)[1].lower()
    return ext not in TEXT_EXT_BLOCKLIST


def normalize_files(entries):
    """entries: iterable of {path, content(bytes|str|None)} -> normalized dict."""
    out = {}
    for e in entries:
        path = e.get("path")
        if not path:
            continue
        content = e.get("content")
        if isinstance(content, bytes):
            try:
                content = content.decode("utf-8")
            except UnicodeDecodeError:
                content = None
        if content is not None and len(content) > MAX_CONTENT_BYTES:
            content = content[:MAX_CONTENT_BYTES]
        lines = len(content.splitlines()) if content is not None else 0
        out[path] = {"content": content, "lines": lines}
    return out


def snapshot_from_github(gh, full_name, sha):
    """Fetch every text blob of a tree at sha. Returns normalized files dict."""
    tree = gh.tree(full_name, sha)
    entries = []
    for item in tree.get("tree") or []:
        if item.get("type") != "blob":
            continue
        path = item.get("path") or ""
        if not is_text(path):
            continue
        raw = gh.blob(full_name, item.get("sha"))
        entries.append({"path": path, "content": raw})
    return normalize_files(entries)


def stats(files):
    lines = sum(f["lines"] for f in files.values())
    dirs = {os.path.dirname(p) for p in files if os.path.dirname(p)}
    return {"files": len(files), "lines": lines, "dirs": len(dirs)}


def store_checkpoint(conn, team_id, key, cfg, files, commit_sha=None, taken_at=None,
                     run_ok=None, run_output=None):
    sched = cfg["scoring"]["checkpoints"]["at"][key]
    st = stats(files)
    taken_iso = config.iso(taken_at or config.now_utc())
    cur = conn.execute(
        """INSERT INTO checkpoints (team_id, key, takes_at, taken_at, commit_sha, files, lines, dirs,
                                    run_ok, run_output)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(team_id, key) DO UPDATE SET taken_at=excluded.taken_at,
             commit_sha=excluded.commit_sha, files=excluded.files, lines=excluded.lines,
             dirs=excluded.dirs, run_ok=excluded.run_ok, run_output=excluded.run_output""",
        (team_id, key, config.iso(sched), taken_iso, commit_sha, st["files"], st["lines"],
         st["dirs"], None if run_ok is None else (1 if run_ok else 0), run_output),
    )
    if cur.lastrowid:
        cp_id = cur.lastrowid
    else:
        cp_id = db.row(conn, "SELECT id FROM checkpoints WHERE team_id=? AND key=?",
                       (team_id, key))["id"]
    conn.execute("DELETE FROM checkpoint_files WHERE checkpoint_id=?", (cp_id,))
    for path, f in files.items():
        content = f.get("content")
        conn.execute(
            """INSERT INTO checkpoint_files (checkpoint_id, path, sha256, lines, content)
               VALUES (?, ?, ?, ?, ?)""",
            (cp_id, path,
             hashlib.sha256((content or "").encode()).hexdigest() if content is not None else None,
             f["lines"], content),
        )
    conn.commit()
    return cp_id


def due_keys(cfg, now):
    out = []
    for key, at in enumerate(cfg["scoring"]["checkpoints"]["at"]):
        if config.parse_ts(at) <= now:
            out.append((key, at))
    return out


def take_due_checkpoints(conn, cfg, now, gh=None):
    """Take any checkpoints that are due and not yet stored for every team.

    With gh=None (tests, seed) checkpoints are stored directly by callers.
    """
    taken = []
    for team in db.rows(conn, "SELECT * FROM teams"):
        for key, at in due_keys(cfg, now):
            existing = db.row(conn, "SELECT taken_at FROM checkpoints WHERE team_id=? AND key=?",
                              (team["id"], key))
            if existing and existing["taken_at"]:
                continue
            files = {}
            commit_sha = team["head_sha"]
            if gh is not None and team["repo_full_name"] and commit_sha:
                try:
                    files = snapshot_from_github(gh, team["repo_full_name"], commit_sha)
                except Exception:
                    files = {}
            run_ok, run_output = (None, None)
            if gh is not None and files:
                run_ok, run_output = run_in_sandbox(files, cfg)
            store_checkpoint(conn, team["id"], key, cfg, files, commit_sha=commit_sha,
                             taken_at=now, run_ok=run_ok, run_output=run_output)
            taken.append({"team": team["name"], "key": key})
    return taken


# ---- the run check ---------------------------------------------------
def _detect_commands(files):
    """Return (install, build, run) shell commands or (None, None, None)."""
    cfg_marker = files.get(".catalyst.json")
    marker = {}
    if cfg_marker and cfg_marker.get("content"):
        try:
            import json
            marker = json.loads(cfg_marker["content"])
        except Exception:
            marker = {}
    paths = set(files)
    if marker.get("run_command"):
        return (marker.get("install_command"), marker.get("build_command"), marker["run_command"])
    if "package.json" in paths:
        install = "npm ci" if "package-lock.json" in paths else "npm install"
        build = "npm run build --if-present"
        run = "npm start"
        return install, build, run
    if "requirements.txt" in paths:
        return "pip install -r requirements.txt", None, marker.get("run_command") or "python app.py"
    if "go.mod" in paths:
        return "go mod download", "go build ./...", "go run ."
    return None, None, None


def _write_tree(files, dest):
    for path, f in files.items():
        content = f.get("content")
        if content is None:
            continue
        target = os.path.join(dest, path)
        os.makedirs(os.path.dirname(target), exist_ok=True)
        with open(target, "w", encoding="utf-8") as fh:
            fh.write(content)


def run_in_sandbox(files, cfg):
    """Try to build and run the project with no network, in a temp dir.

    Returns (ok: bool|None, output: str). ok=None means the check could not run.
    """
    mode = cfg.get("checkpoint_analysis", {}).get("run_check", "auto")
    timeout = cfg.get("checkpoint_analysis", {}).get("run_timeout_seconds", 120)
    if mode == "off":
        return None, "run check disabled"
    install, build, run = _detect_commands(files)
    if not run:
        return None, "no run command detected (add run_command to .catalyst.json)"
    tmp = tempfile.mkdtemp(prefix="catalyst-run-")
    try:
        _write_tree(files, tmp)
        env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": tmp, "CI": "1"}
        prefix = []
        if mode in ("auto", "unshare") and shutil.which("unshare"):
            prefix = ["unshare", "-n", "--"]
        elif mode in ("auto", "unshare"):
            return None, "sandbox unavailable: unshare not found (no-network run skipped)"
        lines = []
        for cmd in [install, build, run]:
            if not cmd:
                continue
            proc = subprocess.run(prefix + ["sh", "-lc", cmd], cwd=tmp, env=env,
                                  stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                  timeout=timeout, text=True)
            lines.extend(proc.stdout.splitlines())
            if proc.returncode != 0:
                return False, "\n".join(lines[:20])
        return True, "\n".join(lines[:20])
    except subprocess.TimeoutExpired:
        return False, "timeout after %ss" % timeout
    except Exception as exc:
        return None, "run check error: %s" % exc
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
