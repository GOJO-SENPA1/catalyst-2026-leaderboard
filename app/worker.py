"""Background worker: poll -> checkpoints -> scores -> flags, every interval.

Run inside the server (default) or standalone:
    python -m app.worker            # loop forever
    python -m app.worker --once     # one cycle, prints a summary
"""
import argparse
import json
import sys
import time

from . import checkpoints as cp_mod
from . import config
from . import db
from . import flags as flags_mod
from . import forkwatch_bridge
from . import score as score_mod
from .ingest import Poller
from .github import GitHub, RateLimited


def run_cycle(conn, cfg, gh=None, now=None):
    """One full pass. `gh=None` skips the network parts (seed and tests)."""
    now = now or config.now_utc()
    out = {"polled": None, "checkpoints": [], "scores": 0, "flags": 0, "error": None}
    if gh is not None:
        poller = Poller(conn, gh, cfg, now_fn=lambda: now)
        try:
            out["polled"] = poller.poll_all()
        except RateLimited as exc:
            out["error"] = "rate_limited: %s" % exc
        except Exception as exc:
            out["error"] = str(exc)
            out["polled"] = {"error": str(exc)}
    out["checkpoints"] = cp_mod.take_due_checkpoints(conn, cfg, now, gh=gh)
    scores = score_mod.score_all(conn, cfg, now=now)
    out["scores"] = len(scores)
    out["flags"] = flags_mod.evaluate_all(conn, cfg, now=now)
    fw = forkwatch_bridge.maybe_run(conn, cfg, now=now)
    if fw is not None:
        out["forkwatch"] = fw
    return out


def loop(cfg, gh_factory=None, sleep=time.sleep, max_cycles=None):
    interval = cfg["poll"]["interval_seconds"]
    cycles = 0
    while max_cycles is None or cycles < max_cycles:
        conn = db.connect()
        db.init_db(conn)
        try:
            gh = gh_factory(conn) if gh_factory else GitHub(conn=conn)
            res = run_cycle(conn, cfg, gh=gh)
            print(config.iso(config.now_utc()), "cycle:", json.dumps({k: v for k, v in res.items() if k != "polled"}))
        except Exception as exc:  # never let one bad cycle kill the loop
            print(config.iso(config.now_utc()), "cycle error:", exc, file=sys.stderr)
        finally:
            conn.close()
        cycles += 1
        if max_cycles is not None and cycles >= max_cycles:
            break
        sleep(interval)


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument("--once", action="store_true")
    args = parser.parse_args(argv)
    cfg = config.load_config()
    if args.once:
        conn = db.connect()
        db.init_db(conn)
        gh = GitHub(conn=conn) if config.TOKEN else None
        res = run_cycle(conn, cfg, gh=gh)
        conn.close()
        print(json.dumps(res, indent=2, default=str))
        return 0
    loop(cfg)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
