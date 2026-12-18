"""Flask app: public board (JSON + page) and admin views."""
import csv
import io
import json
import os
from functools import wraps

from flask import Flask, Response, abort, g, jsonify, redirect, render_template, request, url_for

from . import config
from . import db
from . import flags as flags_mod
from . import score as score_mod

DEFAULT_ADMIN_USER = "admin"
DEFAULT_ADMIN_PASSWORD = "catalyst"


def create_app(cfg=None, db_file=None):
    app = Flask(__name__)
    app.config["CFG"] = cfg or config.load_config()
    app.config["DB_FILE"] = db_file or config.db_path()
    conn = db.connect(app.config["DB_FILE"])
    db.init_db(conn)
    conn.close()

    def get_conn():
        if "conn" not in g:
            g.conn = db.connect(app.config["DB_FILE"])
            g.conn.row_factory = __import__("sqlite3").Row
        return g.conn

    @app.teardown_appcontext
    def close_conn(exc):
        conn = g.pop("conn", None)
        if conn is not None:
            conn.close()

    def admin_required(fn):
        @wraps(fn)
        def wrapper(*args, **kwargs):
            auth = request.authorization
            user = os.environ.get("ADMIN_USER", DEFAULT_ADMIN_USER)
            password = os.environ.get("ADMIN_PASSWORD", DEFAULT_ADMIN_PASSWORD)
            if not auth or auth.username != user or auth.password != password:
                return Response("Login required", 401,
                                {"WWW-Authenticate": 'Basic realm="Catalyst 2026 admin"'})
            return fn(*args, **kwargs)
        return wrapper

    # ---- ranking helpers -------------------------------------------
    def ranked_teams(conn, cfg, now=None):
        cfg = cfg or app.config["CFG"]
        now = now or config.now_utc()
        rows = db.rows(conn, """
            SELECT t.*, COALESCE(s.total, 0) AS total, s.rhythm, s.teamwork,
                   s.checkpoints, s.consistency, s.detail
            FROM teams t LEFT JOIN scores s ON s.team_id = t.id
            ORDER BY t.disqualified ASC, total DESC, t.name COLLATE NOCASE ASC
        """)
        window_start, window_end = config.window(cfg)
        hour_ago = now.timestamp() - 3600
        out = []
        bands = cfg["board"]["rank_bands"]
        for i, r in enumerate(rows, start=1):
            d = dict(r)
            commits = db.rows(conn, "SELECT author_date FROM commits WHERE team_id=?", (d["id"],))
            last_hour = 0
            for c in commits:
                if c["author_date"]:
                    t = config.parse_ts(c["author_date"])
                    if t.timestamp() > hour_ago and t <= now:
                        last_hour += 1
            cp = db.row(conn, "SELECT COUNT(*) AS n FROM checkpoints WHERE team_id=? AND taken_at IS NOT NULL",
                        (d["id"],))["n"]
            d["commits_last_hour"] = last_hour
            d["checkpoints_hit"] = cp
            d["checkpoint_total"] = len(cfg["scoring"]["checkpoints"]["at"])
            d["band"] = band_for(i, bands)
            d["position"] = i
            out.append(d)
        return out

    def band_for(position, bands):
        labels = ["Top %d" % bands[0]]
        for i in range(len(bands) - 1):
            labels.append("%d–%d" % (bands[i] + 1, bands[i + 1]))
        labels.append("%d+" % (bands[-1] + 1))
        for i, edge in enumerate(bands):
            if position <= edge:
                return labels[i]
        return labels[-1]

    # ---- public board ----------------------------------------------
    @app.get("/")
    def board_page():
        return render_template("board.html", cfg=app.config["CFG"])

    @app.get("/api/board")
    def board_api():
        cfg = app.config["CFG"]
        now = config.now_utc()
        conn = get_conn()
        teams = ranked_teams(conn, cfg, now)
        payload = {
            "generated_at": config.iso(now),
            "refresh_seconds": cfg["board"]["refresh_seconds"],
            "event": {"name": cfg["event"]["name"], "venue": cfg["event"]["venue"],
                      "window_start": cfg["event"]["window_start"],
                      "window_end": cfg["event"]["window_end"]},
            "as_of": config.iso(now),
            "teams": [
                {"name": t["name"], "commits_last_hour": t["commits_last_hour"],
                 "checkpoints_hit": t["checkpoints_hit"],
                 "checkpoint_total": t["checkpoint_total"], "band": t["band"]}
                for t in teams if not t["disqualified"]
            ],
        }
        resp = jsonify(payload)
        resp.headers["Cache-Control"] = "no-store"
        return resp

    @app.get("/healthz")
    def healthz():
        return jsonify({"ok": True, "time": config.iso(config.now_utc())})

    # ---- admin -----------------------------------------------------
    @app.get("/admin")
    @admin_required
    def admin_index():
        cfg = app.config["CFG"]
        conn = get_conn()
        teams = ranked_teams(conn, cfg)
        flags = {t["id"]: flags_mod.flags_for_team(conn, t["id"]) for t in teams}
        last_poll = db.row(conn, "SELECT * FROM poll_log ORDER BY id DESC LIMIT 1")
        gap = None
        if last_poll and last_poll["finished_at"]:
            age = (config.now_utc() - config.parse_ts(last_poll["finished_at"])).total_seconds()
            gap = int(age)
        return render_template("admin.html", cfg=cfg, teams=teams, flags_by_team=flags,
                               last_poll=last_poll, poll_age=gap)

    @app.get("/admin/team/<int:team_id>")
    @admin_required
    def admin_team(team_id):
        cfg = app.config["CFG"]
        conn = get_conn()
        team = db.row(conn, "SELECT * FROM teams WHERE id=?", (team_id,))
        if not team:
            abort(404)
        team = dict(team)
        members = [dict(r) for r in
                   db.rows(conn, "SELECT * FROM team_members WHERE team_id=?", (team_id,))]
        commits = [dict(r) for r in
                   db.rows(conn, "SELECT * FROM commits WHERE team_id=? ORDER BY author_date", (team_id,))]
        s = db.row(conn, "SELECT * FROM scores WHERE team_id=?", (team_id,))
        score = dict(s) if s else None
        detail = json.loads(score["detail"]) if score and score["detail"] else {}
        cps = [dict(r) for r in
               db.rows(conn, "SELECT * FROM checkpoints WHERE team_id=? ORDER BY key", (team_id,))]
        team_flags = []
        for f in flags_mod.flags_for_team(conn, team_id):
            f = dict(f)
            f["actions"] = flags_mod.flag_actions(conn, f["id"])
            try:
                f["evidence_pretty"] = json.dumps(json.loads(f["evidence"] or "{}"), indent=2)
            except Exception:
                f["evidence_pretty"] = f["evidence"]
            team_flags.append(f)
        polls = [dict(r) for r in db.rows(conn, "SELECT * FROM poll_log ORDER BY id DESC LIMIT 12")]
        activity = {r["kind"]: dict(r) for r in
                    db.rows(conn, "SELECT * FROM repo_activity WHERE team_id=?", (team_id,))}
        data = score_mod.load_team_data(conn, team_id, cfg)
        mvp_i = cfg["scoring"]["consistency"]["mvp_checkpoint"]
        final_i = cfg["scoring"]["consistency"]["final_checkpoint"]
        mvp_diff = score_mod.mvp_file_diff(data["snapshots"][mvp_i], data["snapshots"][final_i])
        return render_template("team.html", cfg=cfg, team=team, members=members, commits=commits,
                               score=score, detail=detail, checkpoints=cps, flags=team_flags,
                               polls=polls, activity=activity, mvp_diff=mvp_diff)

    @app.post("/admin/flag/<int:flag_id>")
    @admin_required
    def admin_flag_action(flag_id):
        action = request.form.get("action")
        judge = request.form.get("judge", "").strip()
        conn = get_conn()
        try:
            res = flags_mod.act_on_flag(conn, flag_id, judge, action)
        except ValueError as exc:
            return Response(str(exc), 400)
        conn.execute("INSERT INTO admin_actions (at, actor, action, team_id, payload) VALUES (?,?,?,?,?)",
                     (config.iso(config.now_utc()), judge, "flag_" + action, res["team_id"],
                      json.dumps(res)))
        conn.commit()
        return redirect(url_for("admin_team", team_id=res["team_id"]))

    @app.post("/admin/team/<int:team_id>/disqualify")
    @admin_required
    def admin_disqualify(team_id):
        conn = get_conn()
        team = db.row(conn, "SELECT * FROM teams WHERE id=?", (team_id,))
        if not team:
            abort(404)
        reason = (request.form.get("reason") or "").strip()
        judge1 = (request.form.get("judge1") or "").strip()
        judge2 = (request.form.get("judge2") or "").strip()
        if not reason or not judge1 or not judge2 or judge1.lower() == judge2.lower():
            return Response("Disqualification needs a reason and two different judge ids.", 400)
        now = config.iso(config.now_utc())
        conn.execute(
            """UPDATE teams SET disqualified=1, dq_reason=?, dq_judge1=?, dq_judge2=?, dq_at=?
               WHERE id=?""", (reason, judge1, judge2, now, team_id))
        conn.execute("INSERT INTO admin_actions (at, actor, action, team_id, payload) VALUES (?,?,?,?,?)",
                     (now, judge1, "disqualify", team_id,
                      json.dumps({"reason": reason, "judge1": judge1, "judge2": judge2})))
        conn.commit()
        return redirect(url_for("admin_team", team_id=team_id))

    @app.post("/admin/team/<int:team_id>/reinstate")
    @admin_required
    def admin_reinstate(team_id):
        conn = get_conn()
        now = config.iso(config.now_utc())
        conn.execute("""UPDATE teams SET disqualified=0, dq_reason=NULL, dq_judge1=NULL,
                        dq_judge2=NULL, dq_at=NULL WHERE id=?""", (team_id,))
        conn.execute("INSERT INTO admin_actions (at, actor, action, team_id, payload) VALUES (?,?,?,?,?)",
                     (now, request.form.get("judge", "admin"), "reinstate", team_id, "{}"))
        conn.commit()
        return redirect(url_for("admin_team", team_id=team_id))

    @app.get("/admin/export/standings.csv")
    @admin_required
    def export_standings():
        cfg = app.config["CFG"]
        conn = get_conn()
        teams = ranked_teams(conn, cfg)
        buf = io.StringIO()
        w = csv.writer(buf)
        w.writerow(["rank", "team", "repo", "status", "total", "rhythm", "teamwork",
                    "checkpoints", "consistency", "open_flags", "confirmed_flags"])
        for t in teams:
            fl = flags_mod.flags_for_team(conn, t["id"])
            open_n = sum(1 for f in fl if f["status"] == "unresolved")
            conf_n = sum(1 for f in fl if f["status"] == "confirmed")
            w.writerow([t["position"], t["name"], t["repo_full_name"] or "",
                        "disqualified" if t["disqualified"] else "active",
                        round(t["total"], 2),
                        round(t["rhythm"] or 0, 2), round(t["teamwork"] or 0, 2),
                        round(t["checkpoints"] or 0, 2), round(t["consistency"] or 0, 2),
                        open_n, conf_n])
        return Response(buf.getvalue(), mimetype="text/csv",
                        headers={"Content-Disposition": "attachment; filename=standings.csv"})

    @app.get("/admin/export/flags.csv")
    @admin_required
    def export_flags():
        conn = get_conn()
        buf = io.StringIO()
        w = csv.writer(buf)
        w.writerow(["team", "rule", "severity", "status", "explanation", "evidence",
                    "confirmations", "created_at", "updated_at"])
        rows = db.rows(conn, """
            SELECT f.*, t.name AS team_name FROM flags f JOIN teams t ON t.id=f.team_id
            ORDER BY t.name, f.rule""")
        for r in rows:
            acts = flags_mod.flag_actions(conn, r["id"])
            conf = "; ".join("%s@%s" % (a["judge"], a["at"]) for a in acts if a["action"] == "confirm")
            w.writerow([r["team_name"], r["rule"], r["severity"], r["status"],
                        r["explanation"], r["evidence"], conf, r["created_at"], r["updated_at"]])
        return Response(buf.getvalue(), mimetype="text/csv",
                        headers={"Content-Disposition": "attachment; filename=flags.csv"})

    @app.get("/admin/polls")
    @admin_required
    def admin_polls():
        conn = get_conn()
        polls = [dict(r) for r in db.rows(conn, "SELECT * FROM poll_log ORDER BY id DESC LIMIT 100")]
        return render_template("polls.html", polls=polls, cfg=app.config["CFG"])

    return app
