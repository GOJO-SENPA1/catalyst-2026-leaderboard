"""SQLite access and small query helpers."""
import json
import os
import sqlite3

from . import config

SCHEMA = os.path.join(os.path.dirname(os.path.abspath(__file__)), "schema.sql")


def connect(path=None):
    path = path or config.db_path()
    conn = sqlite3.connect(path, timeout=30)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys=ON")
    return conn


def init_db(conn):
    with open(SCHEMA, encoding="utf-8") as f:
        conn.executescript(f.read())
    conn.commit()


def rows(conn, sql, params=()):
    return conn.execute(sql, params).fetchall()


def row(conn, sql, params=()):
    return conn.execute(sql, params).fetchone()


def upsert_kv(conn, key, value):
    conn.execute(
        "INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v=excluded.v",
        (key, value),
    )


def get_kv(conn, key, default=None):
    r = row(conn, "SELECT v FROM kv WHERE k=?", (key,))
    return r["v"] if r else default


def dumps(obj):
    return json.dumps(obj, separators=(",", ":"), sort_keys=True)
