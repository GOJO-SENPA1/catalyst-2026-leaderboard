#!/usr/bin/env bash
# One command: pull enrollments from Netlify Blobs, rebuild teams.csv,
# kick off new teams / add newly enrolled members, push the DB to the data branch.
#
#   ./scripts/sync_enrollments.sh          # dry run: prints the plan only
#   ./scripts/sync_enrollments.sh --apply  # creates repos + adds collaborators + pushes data
set -euo pipefail
cd "$(dirname "$0")/.."
APPLY=0
[[ "${1:-}" == "--apply" ]] && APPLY=1

(command -v node >/dev/null && node scripts/fetch_enrollments.mjs) || echo "node fetch skipped"
if [ -x .venv/bin/python ]; then PY=.venv/bin/python; else PY=python3; fi
$PY scripts/build_teams.py --directory .private/team-directory.csv \
  --enrollments enrollments.json --db catalyst.db --out teams.csv --public-teams site/teams.json

if [ "$APPLY" = "1" ]; then
  $PY kickoff.py --csv teams.csv
  ./scripts/push_data_branch.sh
  echo "done: repos created/updated. The Netlify refresh workflow polls every 5 minutes;"
  echo "or run: $PY -m app.worker --once"
else
  echo "--- dry run (pass --apply to create repos and add collaborators) ---"
  $PY kickoff.py --csv teams.csv --dry-run
fi
