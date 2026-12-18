#!/usr/bin/env bash
# One command to run the board locally: installs deps into .venv and starts
# the server + background worker. See README.md for env vars.
set -euo pipefail
cd "$(dirname "$0")"
if [ ! -d .venv ]; then python3 -m venv .venv; fi
. .venv/bin/activate
pip install -q -r requirements.txt
if [ ! -f catalyst.db ]; then
  echo "No database yet. For a demo run: python seed.py --reset"
  echo "For the real event:    python kickoff.py --csv teams.csv"
fi
exec python -m app
