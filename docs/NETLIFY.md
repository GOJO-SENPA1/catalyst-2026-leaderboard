# Deploying the public site to Netlify

**Live now:** https://catalyst-2026-320.netlify.app — board `/`, join page `/join.html`
(Netlify project `catalyst-2026-320`, id `6d188adc-ef72-46e1-aff2-1d8a4e54a551`, team `gojo-senpa1`).

The public site (`site/` + `netlify/functions/`) is separate from the Flask app:

- **site/** — static public board (`index.html` reads `board.json`, activity only) and `join.html`.
- **netlify/functions/join.mjs** — `/api/join` invites a GitHub username to the org.
- The Flask server stays on the event machine for the admin view, worker, SQLite and CSV exports.

## One-time setup

1. Authenticate the CLI: `npx netlify-cli@27 login` (opens the browser; click Authorize).
2. Create and link the site:
   ```bash
   npx netlify-cli@27 sites:create --name catalyst-2026
   npx netlify-cli@27 link
   ```
3. Set runtime env for the join function (Netlify dashboard → Site → Environment variables, or CLI):
   ```bash
   npx netlify-cli@27 env:set GITHUB_TOKEN=ghp_...   # admin:org + repo
   npx netlify-cli@27 env:set GITHUB_ORG=catalyst-2026
   ```
   Without `GITHUB_TOKEN` the join page answers `pending` (queued for an organiser).
4. Repository secrets for the auto-refresh workflow:
   - `EVENT_GITHUB_TOKEN` — PAT with org repo access (+ `admin:org` if you want org data)
   - `NETLIFY_AUTH_TOKEN` — Netlify personal access token
   - `NETLIFY_SITE_ID` — Site → Site configuration → Site details → API ID

## Deploy

```bash
python3 scripts/export_site.py --db catalyst.db --out site
npx netlify-cli@27 deploy --prod --no-build \
  --dir=site --functions=netlify/functions --site 6d188adc-ef72-46e1-aff2-1d8a4e54a551
```

`--no-build` is required: the CLI otherwise tries the site's default build command.

## Auto-refresh (event day)

`.github/workflows/netlify-refresh.yml` runs every 5 minutes: restores `catalyst.db` from the
`data` branch, runs `python -m app.worker --once` with the event token, exports `site/board.json`,
saves the DB back to `data`, and deploys. The `data` branch is created on first run.

Netlify Functions are stateless; the admin view and the poller are not public there.
