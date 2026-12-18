#!/usr/bin/env bash
# Push the local catalyst.db (after kickoff.py) to the `data` branch so the
# Netlify refresh workflow starts from your real teams instead of an empty DB.
# Usage: ./scripts/push_data_branch.sh
set -euo pipefail
cd "$(dirname "$0")/.."
[ -f catalyst.db ] || { echo "no catalyst.db here yet (run kickoff.py first)"; exit 1; }
python3 - <<'PY'
import sqlite3
c = sqlite3.connect("catalyst.db")
n = c.execute("SELECT COUNT(*) FROM teams").fetchone()[0]
print("local catalyst.db teams:", n)
PY
git fetch -q origin data:refs/heads/data --force
rm -rf /tmp/catalyst-data
git worktree prune
git worktree add -q -f /tmp/catalyst-data data
cp catalyst.db /tmp/catalyst-data/catalyst.db
git -C /tmp/catalyst-data add -f catalyst.db
git -C /tmp/catalyst-data commit -q -m "data: teams db $(date -u +%Y-%m-%dT%H:%M:%SZ)" || echo "no db change"
git -C /tmp/catalyst-data push -q origin data
git worktree remove -f /tmp/catalyst-data
echo "pushed catalyst.db to the data branch"
