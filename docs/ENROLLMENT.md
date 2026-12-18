# Enrollment: participants join, teams build themselves

The join page (`/join.html` on Netlify, `/join` in the Flask app) collects, per participant:

- **GitHub username** (required) — the account that will push to the team repo
- **Name** (optional) — matched against the original form export to find their team
- **Team name** (optional, autocompletes from the 102 teams in the form export)

Before inviting, the server checks `GET /users/{login}` exists (GitHub's PUT membership accepts unknown names, so this check is required); unknown accounts get a clear error and are not stored.

Every enrollment is invited to the `catafork` org (they accept at
`github.com/orgs/catafork/invitation`) and stored in Netlify Blobs.

## Turning enrollments into teams (no manual roster)

```bash
./scripts/sync_enrollments.sh          # shows the plan (dry run)
./scripts/sync_enrollments.sh --apply  # creates repos, adds collaborators, pushes data
```

What it does:

1. `node scripts/fetch_enrollments.mjs` → `enrollments.json` (Netlify Blobs; local DB
   enrollments are merged too).
2. `python scripts/build_teams.py` → `teams.csv` + `site/teams.json`:
   - **Team typed** → matched to the directory case-insensitively. An unknown name becomes a new
     team, never dropped.
   - **No team typed, name matches a directory member name** → assigned to that person's team
     (only when unambiguous).
   - **Still no team** → listed under `singles` to be matched by organisers (Rulebook 2: teams are 2–4, no solo entry). Nobody is dropped.
   - Failed invite rows are ignored. Pending rows (no token yet) are included.
   - The JSON report lists: `singles` to match, name-matched placements, newly typed teams,
     oversized (>4) and undersized (<2) teams (kept and warned), and directory teams with **zero** enrolled GitHub
     accounts (so organisers can chase the confirmed members who have not joined yet).
3. `python kickoff.py --csv teams.csv` → creates each new team's repo from
   `catafork/team-template`, adds the members as collaborators, writes `.catalyst.json`
   `team_id`, stores `kickoff_at`. Re-running only **adds new members** to existing teams
   (`kickoff.sync_team_members`); it never duplicates or removes anyone.
4. `./scripts/push_data_branch.sh` → sends the updated `catalyst.db` to the `data` branch.
5. The 5-minute `netlify-refresh` workflow polls, scores, updates the public board.

## Team-size and name rules

- Rulebook: teams are **2 to 4** people, no solo entry. The directory has some teams of 5–6 and
  some size-1 entries: all are kept and listed under `oversized`/`undersized` for organisers to fix.
- `site/teams.json` is the public autocomplete list (team names only, no member names).
- The directory CSV contains minors' real names; it lives only in `.private/team-directory.csv`
  (gitignored), never in the public repo.
