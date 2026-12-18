"""Configuration and clock helpers.

All timestamps are stored in UTC and shown in Asia/Kathmandu (UTC+05:45).
CATALYST_NOW overrides "now" for demos and tests.
"""
import json
import os
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
KATHMANDU = ZoneInfo("Asia/Kathmandu")


def _load_dotenv():
    """Read KEY=VALUE lines from ROOT/.env into os.environ (never overriding)."""
    path = os.path.join(ROOT, ".env")
    try:
        with open(path, encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                key, val = line.split("=", 1)
                key = key.strip()
                val = val.strip().strip('"').strip("'")
                if key and key not in os.environ:
                    os.environ[key] = val
    except FileNotFoundError:
        pass


_load_dotenv()


def config_path():
    return os.environ.get("CATALYST_CONFIG") or os.path.join(ROOT, "config.json")


def load_config(path=None):
    with open(path or config_path(), encoding="utf-8") as f:
        return json.load(f)


def db_path():
    return os.environ.get("CATALYST_DB") or os.path.join(ROOT, "catalyst.db")


TOKEN = os.environ.get("GITHUB_TOKEN", "")


def parse_ts(value):
    """Parse an ISO timestamp (aware) into an aware UTC datetime."""
    if isinstance(value, datetime):
        dt = value
    else:
        dt = datetime.fromisoformat(value)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def iso(dt):
    """UTC ISO string, second precision."""
    return parse_ts(dt).strftime("%Y-%m-%dT%H:%M:%SZ")


def now_utc():
    override = os.environ.get("CATALYST_NOW")
    if override:
        return parse_ts(override)
    return datetime.now(timezone.utc)


def to_kt(dt):
    return parse_ts(dt).astimezone(KATHMANDU)


def fmt_kt(dt, fmt="%d %b %H:%M"):
    return to_kt(dt).strftime(fmt)


def window(cfg):
    e = cfg["event"]
    return parse_ts(e["window_start"]), parse_ts(e["window_end"])


def event_clock(cfg, now=None):
    """Effective 'now': the real clock, or CATALYST_NOW, clamped only for board as-of."""
    return now or now_utc()


def add_seconds(dt, seconds):
    return parse_ts(dt) + timedelta(seconds=seconds)
