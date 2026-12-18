"""GitHub REST client: conditional requests with ETag, backoff on 403/429.

Only what the poller and kickoff need. Every GET is cached by URL + params in
http_cache and revalidated with If-None-Match, so re-polling is cheap on quota.
"""
import base64
import json
import time
import urllib.parse

import requests

from . import config
from . import db

API = "https://api.github.com"


class GitHubError(Exception):
    pass


class RateLimited(GitHubError):
    pass


class GitHub:
    def __init__(self, token=None, conn=None, sleep=time.sleep, base=API, session=None):
        self.token = token if token is not None else config.TOKEN
        self.conn = conn
        self.sleep = sleep
        self.base = base
        self.session = session or requests.Session()

    # ---- low level -------------------------------------------------
    def _cache_get(self, key):
        if self.conn is None:
            return None
        r = db.row(self.conn, "SELECT etag, body FROM http_cache WHERE url=?", (key,))
        return r if r and r["etag"] else None

    def _cache_put(self, key, etag, body_text, last_modified=None):
        if self.conn is None:
            return
        self.conn.execute(
            """INSERT INTO http_cache (url, etag, last_modified, body, fetched_at)
               VALUES (?, ?, ?, ?, ?)
               ON CONFLICT(url) DO UPDATE SET etag=excluded.etag,
                 last_modified=excluded.last_modified, body=excluded.body,
                 fetched_at=excluded.fetched_at""",
            (key, etag, last_modified, body_text, config.iso(config.now_utc())),
        )
        self.conn.commit()

    def get(self, path, params=None, raw=False):
        """GET with ETag revalidation. Returns parsed JSON (or bytes/text if raw)."""
        params = {k: v for k, v in (params or {}).items() if v is not None}
        key = path + ("?" + urllib.parse.urlencode(sorted(params.items())) if params else "")
        url = path if path.startswith("http") else self.base + path
        cached = self._cache_get(key)
        headers = {
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "catalyst-2026-leaderboard",
        }
        if self.token:
            headers["Authorization"] = "Bearer " + self.token
        if cached:
            headers["If-None-Match"] = cached["etag"]

        last_error = None
        for attempt in range(3):
            try:
                resp = self.session.get(url, params=None if path.startswith("http") else params,
                                        headers=headers, timeout=30)
            except requests.RequestException as exc:
                last_error = exc
                self.sleep(min(2 ** attempt, 8))
                continue
            if resp.status_code == 304 and cached:
                body = cached["body"]
                return raw and body or (json.loads(body) if not raw else body)
            if resp.status_code in (403, 429):
                remaining = resp.headers.get("X-RateLimit-Remaining")
                retry_after = resp.headers.get("Retry-After")
                if remaining == "0" or retry_after or resp.status_code == 429:
                    wait = float(retry_after) if retry_after else None
                    if wait is None or wait > 30:
                        raise RateLimited(
                            "GitHub rate limit: remaining=%s retry_after=%s" % (remaining, retry_after)
                        )
                    self.sleep(wait)
                    continue
                last_error = GitHubError("403: %s" % resp.text[:200])
                self.sleep(min(2 ** attempt, 8))
                continue
            if resp.status_code >= 500:
                last_error = GitHubError("%s: %s" % (resp.status_code, resp.text[:200]))
                self.sleep(min(2 ** attempt, 8))
                continue
            if resp.status_code >= 400:
                raise GitHubError("%s %s: %s" % (resp.status_code, url, resp.text[:200]))
            if raw:
                return resp.content
            data = resp.json()
            etag = resp.headers.get("ETag")
            if etag:
                self._cache_put(key, etag, resp.text, resp.headers.get("Last-Modified"))
            return data
        raise GitHubError("request failed after retries: %s" % last_error)

    def request(self, method, path, params=None, body=None):
        url = self.base + path
        headers = {
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "catalyst-2026-leaderboard",
        }
        if self.token:
            headers["Authorization"] = "Bearer " + self.token
        resp = self.session.request(method, url, params=params, json=body, headers=headers, timeout=30)
        if resp.status_code >= 400:
            raise GitHubError("%s %s: %s" % (resp.status_code, url, resp.text[:300]))
        return resp.json() if resp.content else None

    def get_optional(self, path, params=None):
        """GET that returns None on 404 instead of raising."""
        try:
            return self.get(path, params)
        except GitHubError as exc:
            if str(exc).startswith("404"):
                return None
            raise

    # ---- org membership (join page) ---------------------------------
    def get_user(self, username):
        """None when no GitHub account has this login."""
        return self.get_optional("/users/%s" % username)

    def org_membership(self, org, username):
        """None if the user is not a member and has no pending invitation."""
        return self.get_optional("/orgs/%s/memberships/%s" % (org, username))

    def invite_org(self, org, username, role="member"):
        return self.request("PUT", "/orgs/%s/memberships/%s" % (org, username),
                            body={"role": role})

    # ---- repo reads ------------------------------------------------
    def repo(self, full_name):
        return self.get("/repos/" + full_name)

    def org_repos(self, org):
        return self.get("/orgs/%s/repos" % org, {"per_page": 100, "type": "all"})

    def list_commits(self, full_name, branch="main", per_page=100, max_pages=10):
        out = []
        for page in range(1, max_pages + 1):
            chunk = self.get(
                "/repos/%s/commits" % full_name,
                {"sha": branch, "per_page": per_page, "page": page},
            )
            out.extend(chunk)
            if len(chunk) < per_page:
                break
        return out

    def commit_detail(self, full_name, sha):
        return self.get("/repos/%s/commits/%s" % (full_name, sha))

    def compare(self, full_name, base, head):
        return self.get("/repos/%s/compare/%s...%s" % (full_name, base, head))

    def tree(self, full_name, sha, recursive=True):
        data = self.get("/repos/%s/git/trees/%s" % (full_name, sha),
                        {"recursive": "1" if recursive else None})
        return data

    def blob(self, full_name, sha):
        data = self.get("/repos/%s/git/blobs/%s" % (full_name, sha))
        if data.get("encoding") == "base64":
            return base64.b64decode(data["content"])
        return data.get("content", "").encode("utf-8", "replace")

    # ---- writes (kickoff only) --------------------------------------
    def create_from_template(self, template, owner, name, description=""):
        return self.request(
            "POST",
            "/repos/%s/generate" % template,
            body={"owner": owner, "name": name, "description": description, "private": False},
        )

    def add_collaborator(self, full_name, login, permission="push"):
        return self.request(
            "PUT", "/repos/%s/collaborators/%s" % (full_name, login), body={"permission": permission}
        )

    def pulls(self, full_name):
        return self.get("/repos/%s/pulls" % full_name, {"state": "all", "per_page": 100})

    def issues(self, full_name):
        return self.get("/repos/%s/issues" % full_name, {"state": "all", "per_page": 100})

    def secret_scanning_alerts(self, full_name):
        return self.get("/repos/%s/secret-scanning/alerts" % full_name,
                        {"state": "open", "per_page": 100})

    def get_file(self, full_name, path):
        return self.get("/repos/%s/contents/%s" % (full_name, path))

    def put_file(self, full_name, path, content, message, sha=None):
        body = {"message": message, "content": base64.b64encode(content.encode()).decode()}
        if sha:
            body["sha"] = sha
        return self.request("PUT", "/repos/%s/contents/%s" % (full_name, path), body=body)

    def rate_limit(self):
        return self.get("/rate_limit")
