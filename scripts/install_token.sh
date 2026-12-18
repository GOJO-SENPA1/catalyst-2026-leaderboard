#!/usr/bin/env bash
# Install a GitHub token everywhere Catalyst 2026 needs it.
#
#   ./scripts/install_token.sh ghp_xxxxxxxx
#
# 1. Local .env (chmod 600, gitignored) for kickoff.py and the Flask worker.
# 2. Netlify site env GITHUB_TOKEN (+ GITHUB_ORG) for the /api/join function.
# 3. GitHub Actions secret EVENT_GITHUB_TOKEN for the 5-minute board refresh.
# 4. Re-deploys the Netlify site so the function sees the new env.
#
# Token needs: repo, admin:org, read:org (classic) from the org owner account.
set -euo pipefail
TOKEN="${1:?usage: install_token.sh <github-pat>}"
cd "$(dirname "$0")/.."
[[ "$TOKEN" == ghp_* || "$TOKEN" == github_pat_* ]] || echo "warn: that does not look like a GitHub token"

# 1. local .env
touch .env && chmod 600 .env
if grep -q '^GITHUB_TOKEN=' .env; then
  python3 - "$TOKEN" <<'PY'
import re, sys
t = sys.argv[1]
s = open('.env').read()
s = re.sub(r'^GITHUB_TOKEN=.*$', 'GITHUB_TOKEN=' + t, s, flags=re.M)
open('.env', 'w').write(s)
PY
else
  printf 'GITHUB_TOKEN=%s\n' "$TOKEN" >> .env
fi
echo "1/4 wrote GITHUB_TOKEN to .env (gitignored)"

# 2. Netlify function env (requires: npx netlify-cli login, and this folder linked)
NETLIFY="npx --yes netlify-cli@27"
$NETLIFY env:set GITHUB_TOKEN "$TOKEN" >/dev/null && echo "2/4 set GITHUB_TOKEN on Netlify"
$NETLIFY env:set GITHUB_ORG "${GITHUB_ORG:-catalyst-2026}" >/dev/null && echo "   set GITHUB_ORG on Netlify"

# 3. GitHub Actions secret for the refresh workflow
REPO=$(git remote get-url origin | sed -E 's#.*github\.com[:/]([^/]+/[^.]+)(\.git)?#\1#')
if [ -n "$REPO" ]; then
  gh secret set EVENT_GITHUB_TOKEN -R "$REPO" --body "$TOKEN" >/dev/null && echo "3/4 set GitHub Actions secret EVENT_GITHUB_TOKEN on $REPO"
  gh secret set NETLIFY_SITE_ID -R "$REPO" --body "6d188adc-ef72-46e1-aff2-1d8a4e54a551" >/dev/null && echo "   set NETLIFY_SITE_ID secret"
  echo "   NOTE: set NETLIFY_AUTH_TOKEN secret too (Netlify → User settings → Applications → Personal access tokens)"
else
  echo "3/4 skipped: no GitHub origin remote"
fi

# 4. redeploy so the join function picks up the env
$NETLIFY deploy --prod --no-build --dir=site --functions=netlify/functions \
  --site 6d188adc-ef72-46e1-aff2-1d8a4e54a551 --message "Token env set" 2>&1 | grep -E "Production URL|Deploy (failed|is live)" || true
echo "4/4 redeployed https://catalyst-2026-320.netlify.app"
