# Getting the real GitHub token (and where it has to go)

One token does everything: polling the org repos, kickoff (create repos from the template, add
collaborators, write `.catalyst.json`), secret scanning, and inviting participants via `/api/join`.

The token must come from the **GitHub account that owns the `catalyst-2026` org** (create the org
first: [docs/GITHUB_ORG.md](GITHUB_ORG.md), step 1).

## 1. Create the token (classic PAT)

1. Open https://github.com/settings/tokens → **Generate new token** → **Generate new token (classic)**.
2. Note: `catalyst-2026 event token`. Expiration: **7 days** (the event is two days; do not use "No
   expiration").
3. Scopes:
   - `repo` — full (poll repos, create from template, add collaborators, write the team marker)
   - `admin:org` — invite participants to the org, read org membership
   - `read:org` — org listing
   - that is all; do not select `delete_repo`, `workflow`, or `admin:org_hook`
4. **Generate token** and copy it (`ghp_...`); it is shown once.
5. If the org has SAML SSO or third-party token restrictions: org → Settings → Security →
   authorize the token.

### Fine-grained alternative

Resource owner `catalyst-2026`, Repository access **All repositories**, permissions:
- Administration: read and write (create repos, add collaborators)
- Contents: read and write (`.catalyst.json`)
- Pull requests: read
- Issues: read
- Secret scanning alerts: read
- Organization members: read and write (invites)
- Metadata: read

## 2. Put it everywhere with one command

```bash
cd ~/projects/catalyst-2026-leaderboard
./scripts/install_token.sh ghp_xxxxxxxxxxxxxxxx
```

What the script does:

1. Writes `GITHUB_TOKEN=...` to `.env` (`chmod 600`, gitignored). `app/config.py` now loads `.env`
   automatically, so `kickoff.py`, `python -m app` and `python -m app.worker` all pick it up.
2. Sets `GITHUB_TOKEN` (and `GITHUB_ORG=catalyst-2026`) on the Netlify site so the deployed
   `/api/join` function sends real org invites.
3. Adds the GitHub Actions secrets `EVENT_GITHUB_TOKEN` (the PAT) and `NETLIFY_SITE_ID`.
4. Re-deploys the Netlify site so the function sees the new env.

Still manual (one value): add the Netlify **personal access token** as a repository secret so the
5-minute auto-refresh workflow can deploy:

- Create at https://app.netlify.com/user/applications#personal-access-tokens → **New access token**
  → copy.
- `gh secret set NETLIFY_AUTH_TOKEN -R GOJO-SENPA1/catalyst-2026-leaderboard` (paste when asked).

## 3. Remaining one-time steps (all in the org)

1. Create org `catalyst-2026` and the template repo (docs/GITHUB_ORG.md).
2. Dry-run then run kickoff:
   ```bash
   python kickoff.py --csv teams.csv --dry-run
   python kickoff.py --csv teams.csv
   ```
3. Put the initial `catalyst.db` on the `data` branch so the refresh workflow starts from it:
   ```bash
   git worktree add -b data /tmp/catalyst-data
   cp catalyst.db /tmp/catalyst-data/catalyst.db
   cd /tmp/catalyst-data && git add catalyst.db && git commit -m "initial data" && git push origin data
   ```
4. Verify: `./run.sh` → `/admin` poll banner green; Netlify join page returns `invited` for a test
   username (delete that row from `enrollments` / re-invite later).

## Safety

- Never commit the token or paste it in chat. `.env`, `.netlify/` and `catalyst.db` are gitignored.
- Rotate after the event: delete the PAT at github.com/settings/tokens, the Netlify PAT, and remove
  the GitHub secrets.
- The poller is read-only against team repos. Only `kickoff.py` writes (at repo creation: the
  `.catalyst.json` marker).
