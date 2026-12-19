"""Participant enrollment: invite a GitHub username into the event org.

Used by the public /join page. Needs a token with admin:org (classic) or
Organization members: read and write (fine-grained). Never logs the token.
"""
import re

from . import config
from . import db
from .github import GitHubError, RateLimited

LOGIN_RE = re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$")
NO_TOKEN_DETAIL = "No GITHUB_TOKEN on the server: the invite is queued for an organiser."


def normalize_login(value):
    login = (value or "").strip().lstrip("@").strip()
    if not LOGIN_RE.match(login) or login.endswith("-") or "--" in login:
        raise ValueError("Enter a GitHub username (letters, numbers and single hyphens, up to 39 chars).")
    return login


def _upsert(conn, login, display_name, team, status, detail, now_iso):
    existing = db.row(conn, "SELECT id, status, detail, created_at FROM enrollments WHERE github_login=?",
                      (login.lower(),))
    if existing:
        # Never downgrade a good status on a re-submit.
        if existing["status"] in ("invited", "already_member") and status not in ("invited", "already_member"):
            return existing["status"], existing["detail"]
        conn.execute(
            """UPDATE enrollments SET display_name=?, team=?, status=?, detail=?, updated_at=?
               WHERE github_login=?""",
            (display_name, team, status, detail, now_iso, login.lower()),
        )
    else:
        conn.execute(
            """INSERT INTO enrollments (github_login, display_name, team, status, detail, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)""",
            (login.lower(), display_name, team, status, detail, now_iso, now_iso),
        )
    conn.commit()
    return status, detail


def enroll(conn, gh, org, login, display_name=None, team=None, now=None):
    """Invite `login` to the org. Returns {"login", "status", "detail"}.

    status: invited | already_member | pending (no token / queued) | failed
    gh may be None (no token) or a GitHub client / test double exposing
    org_membership(org, login) and invite_org(org, login).
    """
    login = normalize_login(login)
    display_name = (display_name or "").strip()[:120] or None
    team = (team or "").strip()[:120] or None
    now_iso = config.iso(now or config.now_utc())
    key = login.lower()

    if gh is None:
        status, detail = _upsert(conn, login, display_name, team, "pending", NO_TOKEN_DETAIL, now_iso)
        return {"login": login, "status": status, "detail": detail}

    try:
        # GitHub's PUT membership does not reject unknown names, so check the account exists first.
        if hasattr(gh, "get_user") and gh.get_user(login) is None:
            status, detail = "failed", "No GitHub account named \"%s\". Check the spelling, then try again." % login
        else:
            membership = gh.org_membership(org, login)
            state = (membership or {}).get("state")
            if state == "active":
                status, detail = "already_member", "Already a member of %s." % org
            elif state == "pending":
                status, detail = "invited", "Invitation already sent. Check GitHub notifications or email to accept."
            else:
                gh.invite_org(org, login)
                status, detail = "invited", "Invitation sent. Accept it at github.com/orgs/%s/invitation." % org
    except RateLimited:
        status, detail = "failed", "GitHub rate limit. Try again in a few minutes."
    except GitHubError as exc:
        msg = str(exc)[:220]
        if "invitation rate limit" in msg.lower() or "secondary rate limit" in msg.lower():
            status = "pending"
            detail = ("GitHub's org invitation limit (50 per 24 hours) is full right now. "
                      "The request is saved — an organiser will add you to the org manually.")
        elif "422" in msg:
            status, detail = "invited", "GitHub already has a pending invitation for this username."
        elif "404" in msg:
            status, detail = "failed", "GitHub could not find that username. Check the spelling."
        elif "403" in msg:
            status, detail = "failed", "The org could not send the invite (check token admin:org scope and org name)."
        else:
            status, detail = "failed", "GitHub: " + msg
    except Exception:
        status, detail = "failed", "Unexpected error sending the invite. Tell an organiser."

    status, detail = _upsert(conn, login, display_name, team, status, detail, now_iso)
    return {"login": login, "status": status, "detail": detail}


def list_enrollments(conn):
    return [dict(r) for r in
            db.rows(conn, "SELECT * FROM enrollments ORDER BY id DESC")]
