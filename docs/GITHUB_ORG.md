# Setting up the GitHub org for Catalyst 2026

The leaderboard expects **one GitHub org** holding one repo per team, all created by
`kickoff.py` from one template repo. This is how to set that up before the event.

## 1. Create the org

1. Go to github.com → `+` (top right) → **New organization** → **Free**.
2. Name it. The config default is `catalyst-2026`. GitHub org names are global: if it is
   taken, pick another (e.g. `catalyst-2026-np`) and use that name everywhere below.
3. Finish the wizard. You are the org owner (needed to create repos and add collaborators).

No extra org features are required. A free org is enough for public team repos.

## 2. Create the template repo

The template must contain **only** the three things from `template/` in this repo:
`README.md` (event rules), `.catalyst.json` (team marker), `starter/`.

```bash
cd ~/projects/catalyst-2026-leaderboard

# create an empty public repo in the org
gh repo create catalyst-2026/team-template --public \
  --description "Catalyst 2026 team template"

# push the template/ folder contents into it
git clone https://github.com/catalyst-2026/team-template.git /tmp/team-template
cp -r template/. /tmp/team-template/
cd /tmp/team-template
git add -A
git commit -m "Catalyst 2026 team template"
git push
```

The template repo must be **public** (the `--public` above). Do not put anything else in it
(no finished code, no keys). `team_id` in `.catalyst.json` is a placeholder; `kickoff.py`
rewrites it per team.

## 3. Point config.json at the org

In `config.json`:

```json
"event": {
  "github_org": "catalyst-2026",
  "template_repo": "catalyst-2026/team-template"
}
```

If you chose a different org name, change both. Commit that to the app repo.

## 4. Create the token

The app and kickoff need a token that can:

- create repos in the org from the template (`generate` API),
- add collaborators (`PUT .../collaborators/{login}`),
- read code, commits, PRs, issues, secret-scanning alerts.

**Easiest: classic PAT** from the org owner account (Settings → Developer settings →
Personal access tokens → Tokens (classic)), scopes:

- `repo` (full)
- `read:org`

If the org uses SAML SSO or third-party token restrictions, open the org's
**Settings → Security** and authorize the token.

**Fine-grained alternative:** resource owner = the org, repositories = All repositories,
permissions: Administration read/write (create repos, add collaborators), Contents
read/write (`.catalyst.json`), Pull requests read, Issues read, Secret scanning alerts read,
Organization members read/write (`/join` invites), Metadata read. Org owners may have to
approve the token.

Classic token needs **`admin:org`** as well as `repo` if you want the `/join` page to invite
participants into the org.

Put the token in the environment only, never in the repo:

```bash
export GITHUB_TOKEN=ghp_...
# or: cp .env.example .env  and fill GITHUB_TOKEN there
```

## 5. Org settings to check

- **Member privileges → Allow members to invite outside collaborators**: on. Team members
  are added as outside collaborators (push permission) by `kickoff.py`.
- **Repo creation**: the token owner must be allowed to create repos in the org (owner or
  member with create-repository permission).
- **Secret scanning** on public repos is on by default. The poller tolerates it being off
  (API 403/404 is ignored).
- Do **not** enable duplicate/extra protections that block the token's `PUT` of the
  `.catalyst.json` marker at kickoff.

## 6. Smoke test before the event

Put one test row in `teams.csv` (replace with your GitHub login), then dry-run, then run:

```bash
export GITHUB_TOKEN=ghp_...

# shows what would be created, no API calls
python kickoff.py --csv teams.csv --dry-run

# real run: creates org/team-slug, adds collaborators, sets .catalyst.json, stores kickoff_at
python kickoff.py --csv teams.csv

# start the app with the poller; watch /admin -> Poll log and the team page
./run.sh
```

Check: the repo appears in the org, `.catalyst.json` has `team_id` = the team's repo slug,
the member is invited as collaborator (they must accept the invitation to push), and in
`/admin` the team's poll status is ok.

Clean up the test team: delete the repo in the org (and remove the row from
`teams.csv`/DB) before the event.

## 7. Enrolling participants (`/join`)

The app has a public join page. Give participants the link:

```
http://<HOST>:8080/join
```

They enter their GitHub username (name and team optional) and submit. The server calls
`GET /orgs/{org}/memberships/{login}` then `PUT /orgs/{org}/memberships/{login}`
(role `member`) so GitHub sends them an organization invitation. They accept it at
`github.com/orgs/<org>/invitation` (or from GitHub notifications / email). Status per row is
stored in `enrollments` and listed at **Admin → Enrollments** (`/admin/enrollments`):

- `invited` — invitation sent (or already pending)
- `already_member` — already in the org
- `pending` — no token on the server; an organiser has to invite by hand
- `failed` — token lacks the scope, wrong org name, etc. (detail shown)

Token scope for invites: classic PAT `admin:org` (plus `repo`), or fine-grained
"Organization members: read and write". If the org restricts membership to invited users, the
PUT endpoint still works for org owners/members with that permission; the invitee must accept.

After they accept, they are in the org; `kickoff.py` still adds them to their team repo as a
collaborator (same as before).

## 8. What kickoff.py does, per team

1. `POST /repos/catalyst-2026/team-template/generate` with `{owner, name: repo_slug, private: false}`.
2. Rewrites `.catalyst.json` with `team_id` = repo slug.
3. `PUT /repos/.../collaborators/{login}` for each member in the row, `push` permission.
4. Inserts the team and members into the DB with `kickoff_at` = the repo's `created_at`
   (falling back to the current time). **That timestamp is the authoritative kickoff marker.**
