"""Wiring tests: static site -> live redirect, roster bake-in, config switches."""
from pathlib import Path

from app import config

ROOT = Path(__file__).resolve().parent.parent


def test_site_footer_links_live_and_join():
    index = (ROOT / "site" / "index.html").read_text(encoding="utf-8")
    assert '<a class="live" href="/live">Live code time →</a>' in index
    assert '<a class="join" href="join.html">Join the room →</a>' in index
    css = (ROOT / "site" / "board.css").read_text(encoding="utf-8")
    assert ".foot-actions" in css
    assert ".live{" in css and ":hover" in css


def test_netlify_live_function_and_link_script_present():
    fn = (ROOT / "netlify" / "functions" / "live.mjs").read_text(encoding="utf-8")
    assert 'export const config = { path: "/live" }' in fn
    assert "resolveLiveTarget" in fn
    assert "LIVE_URL" in fn
    assert '"/live"' in fn
    script = (ROOT / "live" / "scripts" / "link-site.mjs").read_text(encoding="utf-8")
    assert "/env/LIVE_URL" in script
    assert "live/index.html" not in script  # sanity: refers to the repo site path
    assert "site" in script and "index.html" in script


def test_live_dockerfile_bakes_rosters_and_config_enables_forkwatch():
    dockerfile = (ROOT / "live" / "Dockerfile").read_text(encoding="utf-8")
    assert "COPY site/teams.json /app/teams.json" in dockerfile
    assert "TEAM_SEED_FILE=/app/teams.json" in dockerfile
    assert "TEAM_SEED_URL=https://catalyst-2026-320.netlify.app/teams.json" in dockerfile
    cfg = config.load_config(ROOT / "config.json")
    assert cfg["forkwatch"]["enabled"] is True
    assert cfg["forkwatch"]["clone_base_url"] == "https://github.com"
    assert cfg["forkwatch"].get("dir") == ".forkwatch"
