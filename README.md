# Catalyst 2026 — Leaderboard + Fair-Play Tracker

Live leaderboard and fair-play tracker for **Catalyst 2026**, a 24-hour AI hackathon run by
Arniko Hack Club at Saptakoshi Party Palace, Biratnagar, Nepal.

- **Event window:** Saturday 19 December 2026, 09:00 → Sunday 20 December 2026, 09:00,
  Asia/Kathmandu (UTC+05:45). All timestamps are stored in UTC and displayed in Kathmandu time.
- **Teams:** ~76 teams of 1–4, teenagers with laptops, shared venue wifi, little GitHub experience.
  The system assumes people break things by accident.
- **Read-only against team repos.** The app never writes to a team repo.
- **Scores come from git history and repo contents only.** No keystroke, editor or coding-time
  tracking of any kind. Flags are advisory and never change a score.

**Public site:** https://catalyst-2026-320.netlify.app (static board) · join link
https://catalyst-2026-320.netlify.app/join.html · deploy notes in [docs/NETLIFY.md](docs/NETLIFY.md).

**Rulebook:** [docs/Catalyst_2026_Rulebook.pdf](docs/Catalyst_2026_Rulebook.pdf) (also served at https://catalyst-2026-320.netlify.app/rulebook.pdf).

## Quickstart (one command)

```bash
./run.sh                      # creates .venv, installs deps, starts server + worker on :8080
```

Then open:

- Public board: http://localhost:8080/  (projector URL)
- Admin (judges): http://localhost:8080/admin  (basic auth, default `admin` / `catalyst`)

No data yet? For a demo with fake teams and commits:

```bash
python seed.py --reset                       # 24 fake teams, commits, checkpoints, flags
CATALYST_NOW=2026-12-20T03:00:00Z ./run.sh   # view the seeded data as if it were 08:45 NPT on 20 Dec
```

For a live event: create the PAT and install it with `./scripts/install_token.sh ghp_...`
(see [docs/TOKENS.md](docs/TOKENS.md)), set up the org and template repo
(see [docs/GITHUB_ORG.md](docs/GITHUB_ORG.md)), run `python kickoff.py --csv teams.csv`,
then `./run.sh`.

## Live code-time board (optional, WakaTime)

A separate small Node service in [`live/`](live/README.md) adds a public `/live` coding-time
leaderboard powered by WakaTime (OAuth, durations clipped to the event window, per-editor
breakdown, Now coding panel, teams, SSE with polling fallback, self-service settings, admin).

- It runs on its **own always-on host** with a persistent disk; the static Netlify site stays as-is.
- Event window/timezone come from this repo's `config.json`; the team picker syncs the
  leaderboard's public `site/teams.json` roster.
- The site is already wired: footer `Live code time →` links `/live`, and
  `netlify/functions/live.mjs` redirects `/live` to `process.env.LIVE_URL` (a friendly holding
  page if unset). Set the target once the Node host exists:
  `node live/scripts/link-site.mjs https://<node-host>` (writes `LIVE_URL` to the Netlify
  site via API, or prints the env value to paste).
- Setup, env vars, WakaTime callback registration, Docker and the operator runbook: [live/README.md](live/README.md).
- Local demo without WakaTime: `cd live && npm run dev` → http://localhost:3000/live
- Full end-to-end walkthrough of every component and data flow: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `GITHUB_TOKEN` | — | Poller + kickoff + secret scanning + `/join` org invites. Needs `repo` scope and org access; add `admin:org` so the join page can invite participants to the org. Never logged. |
| `ADMIN_USER` / `ADMIN_PASSWORD` | `admin` / `catalyst` | Basic auth for `/admin`. Change before the event. |
| `HOST` / `PORT` | `0.0.0.0` / `8080` | Server bind. |
| `RUN_WORKER` | `1` | `0` = do not start the background poller inside the server. |
| `CATALYST_NOW` | real clock | Pin the clock (ISO), for demos and tests. |
| `CATALYST_DB` | `./catalyst.db` | SQLite path. |
| `CATALYST_CONFIG` | `./config.json` | Config path. |

GitHub org, template repo, event window, weights and every threshold live in `config.json`
(see **Config** below).

## Operator runbook (10 lines for event night)

1. `export GITHUB_TOKEN=… ADMIN_PASSWORD=…` then `./run.sh`. Confirm http://HOST:8080/ loads on the projector.
2. Admin → Teams: last poll banner is green. If red, check the token and run `python -m app.worker --once`.
3. `tail -f` the server log; each worker cycle prints `cycle: {…}`. Errors never kill the loop.
4. Checkpoints fire automatically at 17:00, 23:00, 06:00 and 09:00 NPT. Verify them on any team page.
5. If wifi drops: the poller retries, and the gap shows in Admin → Poll log. Gaps are never scored as inactivity.
6. Share the join link (`http://HOST:8080/join`); check Admin → Enrollments for rows stuck pending/failed.
7. Judges: open a team, read the flag and its evidence. Two different judge ids must `Confirm` before a DQ.
8. Do not edit scores by hand; if something is wrong, fix the data or config and let it recompute.
9. To disqualify: team page → reason + two judge ids. To undo: Reinstate.
10. Export Admin → Standings CSV and Flags CSV, and back up `cp catalyst.db backup-$(date +%H%M).db`.

## How it works

1. **Kickoff** (`kickoff.py`) creates one repo per team from the template in one GitHub org
   (`config.json → event.github_org`), adds members as collaborators, and stores the repo
   creation timestamp. That timestamp is the authoritative kickoff marker.
2. **Poller** (`app/worker.py`, every 120 s) reads per repo: metadata (fork/tree), commits,
   commit details (files + patches), push events (head changes), pull requests + issues (counts
   and titles, throttled to 10 minutes in `repo_activity`), and GitHub secret-scanning alerts
   where the repo has them. Force push / history rewrite is detected as commits that were seen
   before and are no longer on the branch. All GETs use ETag revalidation, back off on
   403/429, and log every poll in `poll_log`. Ingestion is idempotent on `(team, sha)`.
3. **Checkpoints** (`app/checkpoints.py`) snapshot each repo at four fixed times: 17:00, 23:00,
   06:00 and 09:00 NPT (the last is the launch gate / repo freeze). Each stores files, lines,
   directories and file contents for text files; and a cheap run check.
4. **Scores** (`app/score.py`, 0–100) and **flags** (`app/flags.py`) are recomputed after every
   cycle. Scores are pure functions of stored rows: recomputing the same data gives the same numbers.
5. **Views** (`app/views.py`): public board (auto-refreshing), participant join page, admin
   (teams, team detail, enrollments, flags, overrides), CSVs.
6. **Enrollment** (`app/enroll.py`, public `/join`): a participant enters their GitHub username;
   we invite them to the event org (`PUT /orgs/{org}/memberships/{login}`) and store the row in
   `enrollments`. Admin sees every row on `/admin/enrollments`. No token → queued pending for an
   organiser to invite by hand.

## Scoring (0–100)

Weights live in `config.json → scoring.weights` (defaults 30 / 20 / 30 / 20). Each component is
shown separately in the admin view so judges see why a team ranks where it does.
Full data-to-points map (which GitHub field / DB column feeds which point): [docs/SCORING.md](docs/SCORING.md).

### A. Commit rhythm — 30 points

The window is cut into 48 half-hour buckets.
- `steady = 24 × (buckets with ≥1 commit) / 48`
- `early = 6 × min(1, buckets with a commit in the first 3 hours after kickoff / 3)`
- Score = steady + early. 200 commits in the last 20 minutes buys one bucket (~0.5).

### B. Teamwork balance — 20 points

- Solo team (1 rostered member): **10** (midpoint, neither advantaged nor punished).
- Compute each contributing member's share of roster commits. Full marks when every contributing
  member has at least `meaningful_share` (15%). `score = 20 × meaningful_contributors / contributors`.
- Members with zero commits are **excluded** from the balance and raised as an `inactive_member` flag instead.
- One contributing member among several (or zero commits): midpoint / zero respectively.

### C. Checkpoint progress — 30 points

At each of the four checkpoints, size = `lines + files`. An increment is meaningful when it is at
least `max(10, 1% of final size)`. `score = 30 × meaningful_increments / 4`. Missing checkpoints
(downtime) count as not-meaningful and are listed in the detail.

### D. MVP-to-final consistency — 20 points

Compares the 17:00 snapshot (MVP cut) with the final 09:00 snapshot.
- `file_overlap` = files present at 17:00 that still exist at final.
- `line_overlap` = lines written at 17:00 that still appear in the final file (difflib matching blocks).
- `persist = 0.5 × file_overlap + 0.5 × line_overlap`; `score = 20 × persist`.
- The admin team page shows the MVP-to-final diff per file (lines at 17:00, lines at final,
  lines kept %, status: kept / changed / rewritten / removed).
- `mvp_vanished`: persist < 10% → 0.
- `final_appeared_from_nowhere`: >70% of final lines are new after the cut, line overlap <20% and
  final ≥ 300 lines → score halved.
- No MVP at 17:00 (empty repo) → 0.

## Fair-play flags

All flags are advisory. **A flag never changes a score.** A flag is `unresolved` until two
different judge ids confirm it; then it is `confirmed`. An admin can `ignore` a flag (one judge).
Stored per flag: team, rule, severity, fingerprint, evidence (JSON with shas/timestamps/logins),
one-line plain-English explanation, every judge action with timestamp.

| Rule | Severity | Fires when |
|---|---|---|
| `repo_not_created_by_us` | serious | submitted repo ≠ kickoff-created repo, repo sits outside the event org, or it is a fork of an outside repo |
| `fork_of_team_repo` | serious | repo is a GitHub fork of another Catalyst team's repo, or its git tree is identical to another team's |
| `commits_before_kickoff` | warn | author date or committer date earlier than repo creation; explains which field triggered |
| `giant_first_commit` | warn | first commit ≥ 40 files or ≥ 1,500 lines (config) |
| `force_push_or_history_rewrite` | serious | a previously seen commit is no longer on the branch |
| `non_team_pusher` | warn | commit author account is not on the roster |
| `committed_secrets` | serious | diff matches a key/token pattern, or GitHub secret scanning raised an alert; says **rotate**, not just delete |
| `inactive_member` | info | rostered member has zero commits at the 23:00 checkpoint |
| `inactive_member_dawn` | warn | same member still has zero commits at the 06:00 dawn review (Rulebook 22: DQ possible after two judges) |
| `team_carried_by_one` | warn | one member made ≥90% of ≥8 commits (Rulebook 21) |
| `commit_farming` | warn | ≥5 empty commits, or ≥20 commits within 10 minutes (Rulebook 17) |

Honest caveat, printed in the admin UI: **copy-pasting someone else's code into a fresh repo
cannot be proven automatically.** That stays a judge call. The tool does not pretend otherwise.

### Deep audit flags (ForkWatch)

The worker also runs **ForkWatch** (vendored in `forkwatch/`, from
`https://github.com/vessel-69/git-checker`) against team repositories on a rotating schedule.
Its findings become ordinary advisory flags named `forkwatch_<rule_id>` in the same `flags`
table, so they show on the team page with evidence and the two-judge confirm/ignore actions.
Coverage: richer secret formats, risky code (`curl | bash`, base64-to-shell, secret exfil),
GitHub Actions workflow risks (`pull_request_target`, untrusted interpolation, unpinned
actions, write-all, self-hosted runners) and an independent exact history-rewrite check.
Flag severity maps critical/high → `serious`, medium → `warn`, low/info → `info`; secret
evidence is redacted by ForkWatch and raw values are never stored.

Cadence, selection, severity threshold and ignored noise rules live in
`config.json → forkwatch` (`interval_seconds`, `teams_per_run`, `min_severity`,
`ignore_rules`). Mirrors, ForkWatch state DB and reports live under gitignored `.forkwatch/`
(cached between GitHub Actions runs). Full details and manual run commands:
[docs/FORKWATCH.md](docs/FORKWATCH.md).

## Checkpoints, and "does it still run"

Cheap and boring. At each checkpoint the repo is snapshotted. The run check detects
`package.json` / `requirements.txt` / `go.mod` (or `.catalyst.json` `run_command`), installs
from a lockfile when present, runs build/start with **no network** (`unshare -n`; if unavailable
it records "not run" instead of guessing), a 120 s timeout, and stores ok/fail plus the first 20
lines of output. **Run failures are information for judges, never a penalty.**

## Config (`config.json`)

Every threshold and weight lives here. `scoring.weights` sum to 100.

| Key | Default | Meaning |
|---|---|---|
| `event.window_start` / `window_end` | 19 Dec 09:00 / 20 Dec 09:00 +05:45 | The event window, in Kathmandu time. Stored as UTC. |
| `event.github_org` | `catafork` | The one org every team repo lives in. |
| `event.template_repo` | `catafork/team-template` | Template used by `kickoff.py`. |
| `poll.interval_seconds` | `120` | Poller cadence (every 2 minutes). |
| `poll.max_pages` / `per_page` | 10 / 100 | Commit list pagination limit. |
| `poll.collect_pulls_issues` / `pulls_issues_every_seconds` | true / 600 | Throttle for PRs, issues and secret-scanning alerts. |
| `scoring.weights.{rhythm,teamwork,checkpoints,consistency}` | 30 / 20 / 30 / 20 | Component weights out of 100. |
| `scoring.rhythm.bucket_minutes` | `30` | 24 h = 48 buckets. |
| `scoring.rhythm.early_window_hours` | `3` | Early bonus window after kickoff. |
| `scoring.rhythm.early_full_buckets` | `3` | Early buckets needed for full early bonus. |
| `scoring.rhythm.steady_share` | `0.8` | Share of the 30 points on coverage; rest on early bonus. |
| `scoring.teamwork.meaningful_share` | `0.15` | A member's share counts as meaningful from 15%. |
| `scoring.checkpoints.at` | 17:00, 23:00, 06:00, 09:00 +05:45 | The four snapshot times (last is the launch gate). |
| `scoring.checkpoints.min_increment_abs` / `min_increment_share` | 10 / 0.01 | An increment is meaningful if ≥ 10 units or 1% of final size. |
| `scoring.consistency.mvp_checkpoint` / `final_checkpoint` | 0 / 3 | Which snapshots are MVP and final. |
| `scoring.consistency.vanish_threshold` | `0.10` | Persist below 10% = MVP vanished → 0. |
| `scoring.consistency.burst_threshold` | `0.70` | >70% of final lines new after the MVP cut… |
| `scoring.consistency.burst_max_line_overlap` | `0.20` | …and line overlap below 20%… |
| `scoring.consistency.burst_min_final_lines` | `300` | …and final ≥ 300 lines = "from nowhere" → halve. |
| `flags.giant_first_commit.files` / `lines` | 40 / 1500 | Giant first commit thresholds. |
| `flags.inactive_at` | 19 Dec 23:00 +05:45 | Inactive-member flag checkpoint. |
| `flags.secrets_patterns` | 6 regexes | Secret pattern set (GitHub tokens, OpenAI, AWS, Slack, private key, generic). |
| `checkpoint_analysis.run_check` | `auto` | `auto`/`unshare`/`off`; no-network run at each checkpoint. |
| `checkpoint_analysis.run_timeout_seconds` | `120` | Run-check timeout. |
| `board.refresh_seconds` | `15` | Board auto-refresh without a page reload. |
| `board.rank_bands` | `[10, 25, 50]` | Rank band edges: Top 10, 11–25, 26–50, 51+. |
| `forkwatch.enabled` | `true` in repo config | Run the ForkWatch deep audit from the worker. |
| `forkwatch.interval_seconds` / `teams_per_run` | `300` / `24` | Audit cadence and round-robin batch size. |
| `forkwatch.min_severity` | `medium` | Minimum ForkWatch severity to emit a flag. |
| `forkwatch.ignore_rules` | noise rules | ForkWatch rule IDs skipped (e.g. `SENSITIVE_PATH_CHANGED`). |
| `forkwatch.dir` | `.forkwatch` | Mirrors, state DB, runtime config and reports (gitignored). |
| `admin.require_two_judges` | true | Two distinct judge ids to confirm a flag. |

## Kickoff

```bash
python kickoff.py --csv teams.csv --org catafork --template catafork/team-template
python kickoff.py --csv teams.csv --dry-run     # prints what it would do
```

`teams.csv`: `team,members,repo_slug` (`members` = semicolon-separated GitHub logins).
Creates each repo from the template, adds collaborators, writes the team's `.catalyst.json`
marker, and records `kickoff_at` from the repo's `created_at`.

`template/` in this repo is the template to push to `event.template_repo`: a rules README,
`.catalyst.json` (`team_id`, `install_command`, `build_command`, `run_command`) and a `starter/` folder.
Nothing else.

## Seed data

```bash
python seed.py --reset --teams 24
```

Generates fake teams (steady, late dump, solo, inactive member, giant first commit, pre-kickoff
commit, committed secret, fork pair, non-team pusher, history rewrite, outside submitted repo,
no MVP, vanished MVP), commits, four checkpoints each, then scores and flags. Deterministic.

## Tests

```bash
python -m pytest -q
```

44 tests: idempotent ingestion and polling, history rewrite detection, each of the eight flags
firing on a synthetic case (and a clean team firing none), fork-of-team vs fork-of-outside,
secret-scanning alerts, the two-judge flag workflow, score components (spread vs dump, solo
midpoint, skew, checkpoints, consistency cases, per-file MVP diff), score stability when the
same data is re-processed, the ForkWatch bridge (finding-to-flag mapping with redaction,
history rewrite across audits, interval/rotation/error isolation, worker hook), and the
site/live wiring (`/live` link, Netlify redirect function, Docker roster bake-in).

## Exports

- `/admin/export/standings.csv` — rank, team, repo, status, total, the four components, flag counts.
- `/admin/export/flags.csv` — team, rule, severity, status, explanation, evidence JSON, confirmations, timestamps.

## Layout

```
config.json          every threshold and weight
run.sh               one command to run
kickoff.py           create org repos from teams.csv
template/            what goes into the org template repo (README rules, .catalyst.json, starter/)
seed.py              fake teams / commits / checkpoints for demos and tests
docs/SCORING.md      how every point is calculated + GitHub-to-DB data map
docs/GITHUB_ORG.md   creating the org, template repo, token, smoke test
docs/TOKENS.md       creating the real PAT and installing it everywhere
docs/ENROLLMENT.md   join page -> auto teams -> kickoff pipeline
docs/FORKWATCH.md    ForkWatch deep-audit bridge: rules, config, manual runs, limits
docs/ARCHITECTURE.md how the board, ForkWatch, live WakaTime service and Netlify fit together
forkwatch/           vendored ForkWatch scanner (from vessel-69/git-checker)
netlify/functions/live.mjs  /live -> LIVE_URL redirect (with holding page when unset)
app/
  config.py          clock (CATALYST_NOW), timezone helpers, config loading
  db.py, schema.sql  SQLite schema and helpers
  github.py          REST client: ETag cache, backoff, rate-limit handling
  ingest.py          idempotent ingestion + Poller
  checkpoints.py     snapshots at four times + run check
  score.py           the four score components
  flags.py           the eight fair-play rules + judge workflow
  forkwatch_bridge.py  ForkWatch audits -> advisory forkwatch_* flags
  enroll.py          /join: invite a GitHub username to the org, track enrollment
  worker.py          background loop: poll -> checkpoints -> scores -> flags -> ForkWatch
  views.py           public board, API, admin, overrides, CSV exports
  templates/, static/
tests/
```

## Notes and defaults we picked

- **SQLite** in one file; **Flask**; one background worker thread inside the server process
  (or `python -m app.worker` standalone). Small enough to debug at 3 AM.
- **Admin auth** is HTTP Basic with env credentials (defaults `admin`/`catalyst` — change them).
- **"Commits · last 5 min"** counts commits authored within the last 5 minutes before the current
  clock (set `board.recent_window_minutes` to change). With `CATALYST_NOW` pinned, the whole board behaves as if it were that time.
- **Public board** shows team name, commits in the last 5 minutes, checkpoints hit (x/4) and a rank
  band only. No scores, no flags, no member data. Two judges' confirmations are stored as judge
  ids; the DQ form requires two different ids and a reason.
- **Run check** needs `unshare` for the no-network sandbox; without it, it records "not run"
  rather than running untrusted code with network access.
