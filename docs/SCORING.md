# Scoring map: where every point comes from

How Catalyst 2026 turns real repo activity into a 0–100 score, and exactly which real data
feeds each point. No typing time, no editor telemetry — git history and repo contents only.

## Pipeline

```
teams.csv ──kickoff.py──▶ teams, team_members (roster, kickoff_at)
GitHub REST ──poller (120s)──▶ commits, commit_files, repo_events, repo_activity, http_cache
GitHub trees/blobs at 4 checkpoints ──▶ checkpoints, checkpoint_files
                                          │
                                          ▼
                        app/score.py  (pure functions, config.json weights)
                                          │
                                          ▼
                        scores  (rhythm, teamwork, checkpoints, consistency, total, detail JSON)
                                          │
            public board (activity only) / admin (breakdown) / CSV export
```

Every component is recomputed from stored rows after every poll cycle. Same rows in, same
number out.

## Component map

| Component | Max | Real data (source → table.column) | Function | Config |
|---|---|---|---|---|
| A. Commit rhythm | 30 | commits per repo: `commit.author.date` → `commits.author_date` | `score.compute_rhythm` | `scoring.rhythm.*` |
| B. Teamwork balance | 20 | `commits.author_login` × `team_members.github_login` | `score.compute_teamwork` | `scoring.teamwork.meaningful_share` |
| C. Checkpoint progress | 30 | snapshots at 17:00/23:00/06:00/09:00 NPT → `checkpoints.files`, `checkpoints.lines` | `score.compute_checkpoints` | `scoring.checkpoints.*` |
| D. MVP → final consistency | 20 | `checkpoint_files.content` at cp0 (17:00) vs cp3 (09:00) | `score.compute_consistency`, `mvp_file_diff` | `scoring.consistency.*` |
| Flags | 0 | all of the above | `app/flags.py` | `flags.*` |

Weights live in `config.json → scoring.weights` and sum to 100.

## A. Commit rhythm — 30 points (set aside for now)

- Window 24 h → 48 half-hour buckets.
- `steady = 24 × (buckets with ≥1 commit) / 48`
- `early = 6 × min(1, buckets with a commit in the first 3 h after kickoff / 3)`
- `commits.author_date` (UTC) must fall inside the window; commits outside are ignored here.
- Seed example: 200 commits in the last 20 minutes → 1 bucket → ~0.5. 40 commits spread over
  the day → high.

## B. Teamwork balance — 20 points (current logic)

Real data: every commit's `author_login` in the repo, compared against the roster
(`team_members.github_login`, loaded from `teams.csv` by `kickoff.py`, or seeded).

Steps in `score.compute_teamwork(roster, commits, cfg)`:

1. Count commits per **roster** account. Commits by accounts not on the roster are ignored here
   (they raise the `non_team_pusher` flag instead).
2. Roster size ≤ 1 (solo team) → **10** (midpoint; solo teams are neither advantaged nor punished).
3. `total = 0` (no commits) → **0**.
4. `contributors` = roster accounts with ≥1 commit.
   - exactly one contributor among several rostered members → **10**, and the others are flagged
     `inactive_member` at 23:00. Zero-commit members are **not** part of the balance deduction.
5. Otherwise `share = account commits / team commits` for each contributor.
   `meaningful` = contributors with `share ≥ 0.15`.
   `score = 20 × meaningful / contributors`.

Worked examples (verified with the real function):

| Roster | Commits per account | Shares | Meaningful | Points |
|---|---|---|---|---|
| a, b | 50, 50 | 50 / 50 | a, b | **20.0** |
| a, b | 85, 15 | 85 / 15 | a, b | **20.0** (both ≥ 15%) |
| a, b | 86, 14 | 86 / 14 | a only | **10.0** |
| a, b, c | 50, 40, 10 | 50 / 40 / 10 | a, b | **13.3** |
| a, b, c, d | 70, 10, 10, 10 | 70 / 10 / 10 / 10 | a only | **5.0** |
| a, b, c, d | 20, 0, 0, 0 | one contributor | — | **10.0** + 3 inactive flags |
| a (solo) | 12 | 100 | — | **10.0** |
| a, b | 0 | — | — | **0.0** |

Seed DB examples: Byte Bhai (roster 4, contributors a=5 b=5) → 20.0; Null Pointers (solo, 1 member)
→ 10.0; Koshi Coders (4 accounts 4/4/3/3) → 20.0.

The admin team page shows: score, mode (`balance` / `solo` / `single-contributor` / `no-commits`),
per-account shares and the meaningful member list.

## C. Checkpoint progress — 30 points

Real data: a snapshot per team at **17:00, 23:00, 06:00, 09:00 NPT**. Each snapshot is built from
the repo tree at the head commit known at that time: every text file is fetched
(`/git/trees/{sha}?recursive=1` + `/git/blobs/{sha}`), stored in `checkpoint_files`, and counted.

- `size_i = files_i + lines_i` for checkpoint i.
- `delta_i = size_i − size_{i−1}` (size_0 = 0).
- Increment is **meaningful** when `delta_i ≥ max(10, 1% of final size)`.
- `score = 30 × meaningful_count / 4`.
- Missing snapshot (downtime) = not meaningful and listed in `missing`.
- Empty at 17:00 and 23:00, full at 06:00 → 1 meaningful increment → 7.5.

## D. MVP → final consistency — 20 points

Real data: `checkpoint_files.content` at checkpoint 0 (17:00, the MVP cut) vs checkpoint 3
(09:00, final). No network needed: contents are stored.

- `file_overlap` = MVP files that still exist at final ÷ MVP files.
- `line_overlap` = MVP lines still present at final (difflib `SequenceMatcher` matching blocks) ÷ MVP lines.
- `persist = 0.5 × file_overlap + 0.5 × line_overlap`; `score = 20 × persist`.
- `mvp_vanished`: persist < 10% → **0**.
- `final_appeared_from_nowhere`: >70% of final lines are new after the MVP cut, line overlap < 20%,
  and final ≥ 300 lines → **halve**.
- No MVP at 17:00 (empty repo) → **0**.

Admin shows the numbers as percentages and a per-file **MVP → final diff**:
path, MVP lines, final lines, lines kept %, status `kept / changed / rewritten / removed`.

## Flags — 0 points, advisory

Eight rules (`app/flags.py`), each row: team, rule, severity, evidence JSON, plain-English
explanation. A flag never changes a score. Two different judge ids must confirm before any
disqualification; admin can ignore. Honest caveat printed in admin: copy-pasting someone else's
code into a fresh repo cannot be proven automatically.

## Attaching real data: GitHub → DB field map

| What | GitHub call | Where it lands |
|---|---|---|
| Repo created, fork, parent, default branch | `GET /repos/{org}/{repo}` | `teams.repo_created_at` (and `kickoff_at` from kickoff), `repo_fork`, `repo_parent`, `default_branch` |
| Commit list | `GET /repos/{org}/{repo}/commits?sha=main&per_page=100` | `commits.sha`, `author_login` (author.login), `author_email`, `author_name`, `author_date` (commit.author.date), `committer_date`, `message` |
| Commit detail (first poll of each sha) | `GET /repos/{org}/{repo}/commits/{sha}` | `commits.files_changed`, `additions`, `deletions`; `commit_files.path/additions/deletions/patch` |
| Push / head change | commit list head vs stored `teams.head_sha` | `repo_events(kind='push', {from,to})` |
| Force push / history rewrite | previously seen sha gone from the branch | `repo_events(kind='history_rewrite', {shas, head})` |
| PRs and issues | `GET /repos/{org}/{repo}/pulls`, `/issues` (throttled 10 min) | `repo_activity(kind='pulls'/'issues', total, open, items)` |
| GitHub secret scanning | `GET /repos/{org}/{repo}/secret-scanning/alerts` | `repo_events(kind='secret_scanning', {alerts})` |
| Checkpoint snapshot | tree + blobs at head sha | `checkpoints(files, lines, dirs)`, `checkpoint_files(path, lines, content, sha256)` |
| Run check | snapshot written to temp dir, `unshare -n` if available | `checkpoints.run_ok`, `run_output` |
| Roster | `teams.csv` → `kickoff.py` | `teams.name/repo_slug/repo_full_name/kickoff_at`, `team_members.github_login/email` |

To attach real data end-to-end:

```bash
export GITHUB_TOKEN=…            # repo + org access
python kickoff.py --csv teams.csv            # creates org repos, collaborators, kickoff_at
./run.sh                                     # worker polls, snapshots, scores, flags every cycle
python -m app.worker --once                  # or one cycle by hand
```

To test the scoring with real-looking data without GitHub, write rows into the same tables
(see `seed.py` for a complete example of teams, members, commits, commit_files, checkpoints,
checkpoint_files, repo_events) and run `python -m app.worker --once` to recompute.
