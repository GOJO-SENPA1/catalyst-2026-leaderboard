# ForkWatch integration (deep audit flags)

The leaderboard's eight core fair-play flags live in `app/flags.py` and are computed from the
GitHub API data the poller already stores. **ForkWatch** (the vendored `forkwatch/` package,
from `https://github.com/vessel-69/git-checker`) adds a deeper, independent audit of each team
repository's actual git history. Findings from ForkWatch are written into the same `flags`
table, so they appear on the admin team page, the flags CSV and the two-judge confirm/ignore
workflow exactly like every other flag. They never change a score.

## How it is connected

`app/forkwatch_bridge.py` runs inside the existing worker cycle (`app/worker.py → run_cycle`)
after scores and core flags:

1. Every `forkwatch.interval_seconds` (default 300) it selects up to
   `forkwatch.teams_per_run` (default 24) team repos, round-robin (cursor in `kv`), so a
   76-team org is covered in a few cycles without blocking one poll for long.
2. Each repo is mirrored with `git clone --bare` / `git fetch --prune --force` into
   `.forkwatch/teams/team-<id>` using `GITHUB_TOKEN` only via git's env header (never
   logged, never in a URL). It never writes to team repos and never checks out a worktree.
3. One ForkWatch **local target** scan runs per batch, with `range` covering the commits
   already ingested for the team when possible (falling back to `HEAD`), so ForkWatch's
   checks run over the team's real history. ForkWatch keeps its own state DB
   (`forkwatch/state.db`) to detect non-fast-forward history rewrites across audits.
4. Findings at or above `forkwatch.min_severity` are mapped to leaderboard flags:
   - rule name `forkwatch_<rule_id>` (for example `forkwatch_secret_aws_access_key`,
     `forkwatch_risky_remote_pipe_shell`, `forkwatch_wf_untrusted_interpolation`,
     `forkwatch_local_history_rewrite`)
   - severity critical/high → `serious`, medium → `warn`, low/info → `info`
   - fingerprint is ForkWatch's stable finding fingerprint; the flag upsert preserves any
     judge actions already taken
   - evidence JSON: `source: "forkwatch"`, `rule_id`, `category`, `certainty`,
     `forkwatch_severity`, coordinates (`commit`, `branch`, `path`, `line`), the redacted
     evidence line and compacted details. ForkWatch redacts secret values in the evidence
     line by default; raw secret values are never written to leaderboard flags.

All failures (clone/fetch error, invalid repo name, scan error, missing dependency) are
isolated per team or returned in the summary; `maybe_run` never raises, so a ForkWatch problem
cannot break polling, checkpoints, scoring or the other flags.

## What ForkWatch adds beyond the core flags

| Rule family | Examples | Why it matters |
|---|---|---|
| Secrets (heuristic) | `SECRET_PRIVATE_KEY`, `SECRET_AWS_ACCESS_KEY`, `SECRET_GITHUB_TOKEN`, `SECRET_STRIPE_LIVE`, `SECRET_OPENAI_KEY`, `SECRET_GENERIC_HIGH_ENTROPY` | wider token coverage than the six core regexes; evidence line is redacted |
| Risky code (heuristic) | `RISKY_REMOTE_PIPE_SHELL`, `RISKY_BASE64_PIPE_SHELL`, `RISKY_SECRET_EXFIL`, `RISKY_POWERSHELL_DOWNLOAD_EXEC` | catches `curl \| bash`, base64-to-shell and token exfil patterns in added lines |
| GitHub Actions workflow (structural + heuristic) | `WF_PULL_REQUEST_TARGET`, `WF_PULL_REQUEST_TARGET_HEAD_CHECKOUT`, `WF_UNTRUSTED_INTERPOLATION`, `WF_UNPINNED_ACTION`, `WF_SELF_HOSTED_RUNNER`, `WF_WRITE_ALL_PERMISSIONS` | workflow security risks; requires PyYAML (in `requirements.txt`) |
| History (exact) | `LOCAL_HISTORY_REWRITE` (also `LOCAL_BRANCH_UNIQUE_COMMITS`, `COMMIT_TIMESTAMP_ANOMALY`) | independent force-push/rewrite detection from git graph snapshots |

`SENSITIVE_PATH_CHANGED` is emitted for ordinary build-file edits (`package.json`,
`Dockerfile`, `Makefile`, …) and is ignored by default for this event, along with
informational divergence and parse-error rules. See `forkwatch.ignore_rules` below.

## Configuration (`config.json → forkwatch`)

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `false` in code; `true` in repo `config.json` | Turn the bridge on/off. |
| `interval_seconds` | `600` in code; `300` in repo config | Minimum seconds between audits. |
| `teams_per_run` | `24` | Max teams per audit; round-robin. |
| `min_severity` | `medium` | `info`/`low`/`medium`/`high`/`critical`; findings below it are dropped. |
| `ignore_rules` | noise rules listed above | ForkWatch rule IDs to skip (case-insensitive). |
| `ignore_categories` | `[]` | ForkWatch categories to skip (`secret`, `risky_code`, `workflow`, `history`, `sensitive_path`). |
| `git_timeout_seconds` | `180` | Timeout for clone/fetch and ForkWatch git operations. |
| `clone_base_url` | `https://github.com` | Base URL used to build `<base>/<owner>/<repo>.git` (tests use `file://`). |
| `dir` | `.forkwatch` | Working directory for mirrors, state DB, runtime config and reports; relative to repo root. Gitignored. |
| `rewrite_event_ttl_days` | `7` | ForkWatch TTL for persistent rewrite events. |
| `max_patch_bytes` | `10000000` | ForkWatch patch size guard. |
| `checks` | `{}` | Optional ForkWatch `[checks]` overrides (`sensitive_paths`, `workflow`, `secrets`, `risky_code`). |

ForkWatch reports are written to `.forkwatch/reports/forkwatch-report.{json,md}`, and its
state/mirrors live under `.forkwatch/`. On GitHub Actions the refresh workflow restores and
saves `.forkwatch` with `actions/cache` (key `forkwatch-<run_id>`, restore prefix `forkwatch-`);
locally the directory just persists. Add `.forkwatch/` to backups if you want audit history.

## Manual runs

```bash
# audit a specific team now
.venv/bin/python -m app.forkwatch_bridge --team 3

# audit every team now (ignore teams_per_run)
.venv/bin/python -m app.forkwatch_bridge --all

# one interval-aware pass (same path the worker uses)
.venv/bin/python -m app.forkwatch_bridge --once
```

The CLI prints the summary JSON: `teams_scanned`, `findings_total`, `flags_written`,
`findings_filtered`, `team_errors`, `scan_errors`, report paths and the last summary is also
stored in `kv` (`forkwatch.last_summary`) and `forkwatch.last_run`.

## Tests

`tests/test_forkwatch_bridge.py` builds real local bare git repos (no network) and proves:

- a repo with a piped-curl script, a GitHub Actions workflow with `pull_request_target` +
  PR-head checkout + untrusted interpolation + write-all, and an AWS-shaped key produces
  `forkwatch_risky_...`, `forkwatch_wf_...` and `forkwatch_secret_aws_access_key` flags;
- the raw secret value never appears in the flag row, explanation or evidence JSON;
- flags land in `flags`, are returned by `flags_for_team` and use the normal two-judge
  confirm workflow (re-audit preserves confirmed status);
- `min_severity` and `ignore_rules` filter findings;
- a force-pushed history rewrite between audits produces `forkwatch_local_history_rewrite`
  (`exact` certainty);
- interval skipping, round-robin rotation, invalid repo/missing remote isolation and
  disabled mode behave; and `worker.run_cycle` includes the ForkWatch pass.

Run:

```bash
.venv/bin/python -m pytest -q tests/test_forkwatch_bridge.py
.venv/bin/python -m pytest -q
```

## Operator notes and limits

- PyYAML (`PyYAML>=6.0` in `requirements.txt`) is required for structural workflow audits;
  `run.sh` and the GitHub Actions workflow install it. Without it, ForkWatch reports workflow
  audit errors per workflow instead of guessing.
- Audits are advisory only. Heuristic secret/risky-code findings can be false positives
  (documentation snippets, test fixtures); judges review the evidence before acting.
- The mirror fetch uses force ref updates on purpose so ForkWatch can see rewrites; ForkWatch's
  state DB must persist between audits for rewrite detection. If `.forkwatch/` is lost, the
  next audit establishes a new baseline (the core `force_push_or_history_rewrite` flag from the
  poller is unaffected).
- ForkWatch scans the team's default branch history reachable from the range/HEAD; branches
  are compared by ref snapshots for rewrites but only the scanned range/HEAD is diff-analyzed.
- No team repo is ever modified. Mirrors are bare and local to `.forkwatch/teams/`.
