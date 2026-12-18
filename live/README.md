# Catalyst 2026 — Live coding-time leaderboard (`/live`)

> Rulebook: [docs/Catalyst_2026_Rulebook.pdf](../docs/Catalyst_2026_Rulebook.pdf). "KittyTime" in the rulebook refers to this live code-time board; the commit-based leaderboard stays separate.

A small, dependency-free Node service that adds a public live board to the existing
Catalyst 2026 site. Participants sign in with **WakaTime**, pick a display name and team,
and the board shows code time **clipped to the event window**, per-editor splits, and who
is **coding right now**.

- **Stack:** Node ≥ 22.5 with built-in `node:sqlite` (24 LTS recommended; older Node 22
  releases may need `NODE_OPTIONS=--experimental-sqlite`), `node:http`, `fetch`, `node:crypto`.
  **No npm dependencies** (the root `package.json` is for the static Netlify site only).
- **Storage:** one SQLite file in WAL mode under `DATA_DIR` (mount a persistent disk).
- **Sync:** one background worker in the same process; no external cron.
- **Public board:** dark projector-first UI in the same visual language as the main board.
- **Privacy:** OAuth tokens are encrypted at rest and never sent to a browser. Scopes are
  only `read_summaries` + `read_heartbeats` (no email, no write).

```
https://catalyst-2026-320.netlify.app/      (existing static board)
        |  footer link "Live code time ->" (/live)
        v
Netlify function /live (netlify/functions/live.mjs)
        |  302 to process.env.LIVE_URL; holding page if LIVE_URL is unset
        v
https://<node-host>/live                   (this service)
        |- /auth/wakatime                 -> WakaTime OAuth (state + callback)
        |- /welcome                       -> display name + team picker
        |- /me                            -> settings, opt-out, project visibility, disconnect
        |- /admin                         -> team cleanup, hide participants, sync errors
        |- /api/leaderboard               -> public snapshot JSON (polling fallback)
        |- /api/stream                    -> SSE snapshots pushed on change

Team picker roster <- https://catalyst-2026-320.netlify.app/teams.json (hourly) + baked-in site/teams.json
```

## Quickstart (demo mode, no WakaTime needed)

```bash
cd live
npm run dev            # MOCK_MODE=1 node server.mjs  -> http://localhost:3000/live
```

Mock mode seeds 12 fake participants in 6 teams and keeps two "now coding". It is
**refused when `NODE_ENV=production`**.

Real local server without OAuth credentials starts too, but `/auth/wakatime` returns 503
with a clear message until the three WakaTime env vars are set.

## Environment variables

Copy `live/.env.example` to `live/.env` (or export in the host's env settings).
Never commit real values.

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `PUBLIC_ORIGIN` | prod | `http://localhost:$PORT` | Public origin of **this** service, no trailing slash. Callback = `${PUBLIC_ORIGIN}/auth/wakatime/callback`. |
| `PORT` / `HOST` | no | `3000` / `0.0.0.0` | Bind address. |
| `DATA_DIR` | prod | `./data` | Directory for `live.db` (persistent disk in production). |
| `WAKATIME_CLIENT_ID` | yes | — | WakaTime app App ID. Not secret. |
| `WAKATIME_CLIENT_SECRET` | yes | — | WakaTime app App Secret. Secret; env only. |
| `TOKEN_ENCRYPTION_KEY` | yes | — | 32 random bytes (base64: `openssl rand -base64 32`, or 64 hex chars). Encrypts tokens with AES-256-GCM. |
| `ADMIN_WAKATIME_USERNAMES` | recommended | — | Comma-separated WakaTime usernames allowed into `/admin`. |
| `CATALYST_CONFIG` | no | `../config.json` | Event window/timezone source (root Catalyst config). |
| `LIVE_EVENT_START` / `LIVE_EVENT_END` / `LIVE_EVENT_TIMEZONE` / `LIVE_EVENT_NAME` | no | root config | Optional overrides for the event window. |
| `RUN_SYNC` | no | `1` | `0` disables the background WakaTime sync loop. |
| `SYNC_ACTIVE_MS` / `SYNC_RECENT_MS` / `SYNC_IDLE_MS` | no | 45000 / 120000 / 300000 | Per-participant refresh cadence. |
| `WAKATIME_RATE_PER_SEC` / `WAKATIME_CONCURRENCY` | no | 6 / 2 | Global WakaTime request limiter (WakaTime guidance: < 10 req/s averaged over 5 min). |
| `TEAM_SEED_FILE` | no | — | JSON file of team names baked into the image (`/app/teams.json` in Docker, copied from `site/teams.json`). |
| `TEAM_SEED_URL` | no | — (Docker: `https://catalyst-2026-320.netlify.app/teams.json`) | Public leaderboard `teams.json` fetched at startup and every `TEAM_SEED_INTERVAL_MS` to refresh the team picker (adds missing names only). |
| `TEAM_SEED_INTERVAL_MS` | no | `3600000` | Roster URL refresh interval (minimum 60 s). |
| `MOCK_MODE` | no | `0` | Demo data; refused when `NODE_ENV=production`. |
| `NODE_ENV` | prod | `development` | `production` also disables mock mode. |

The event window comes from the root `config.json` (`event.window_start` … `event.window_end`,
`event.timezone`), so both boards time the same 24 hours (19 Dec 09:00 → 20 Dec 09:00 NPT).

## WakaTime app setup

App name: **catalyst-2026** at <https://wakatime.com/apps>.

1. **Regenerate the App Secret** with *Generate new secret key* → *Save*. The previous
   secret was exposed in a screenshot and must be treated as leaked. Put the new secret
   only in the host environment (`WAKATIME_CLIENT_SECRET`); never in chat, the repo, or a
   markdown file.
2. **Authorized Redirect URIs**: register
   `https://<actual-node-host>/auth/wakatime/callback` (no angle brackets, no trailing
   slash, exact match with `PUBLIC_ORIGIN`).
   - Do not leave a placeholder like `https://<node-host>/...` — WakaTime rejects it as
     `Invalid redirect url`.
   - Do not use the Netlify URL; the static site cannot complete OAuth.
   - For local testing try `http://localhost:3000/auth/wakatime/callback`. If WakaTime
     rejects non-HTTPS, use an HTTPS tunnel (e.g. `cloudflared tunnel --url http://localhost:3000`)
     and register the tunnel callback; tunnel URLs change per run.
3. Leave *Publish to Integrations Directory* off.
4. Scopes requested by the code: `read_summaries read_heartbeats`. No email scope, no
   write scopes.

The app secret is only ever sent server-to-server to `wakatime.com/oauth/token` and
`wakatime.com/oauth/revoke`.

## OAuth flow

1. `GET /auth/wakatime` creates a random single-use `state` (10 minute TTL in SQLite) and
   redirects to `https://wakatime.com/oauth/authorize?client_id=…&response_type=code&redirect_uri=…&scope=read_summaries+read_heartbeats&state=…`.
2. `GET /auth/wakatime/callback` consumes the state (replay or unknown state → 400), checks
   `error`, exchanges the code at `https://wakatime.com/oauth/token` with
   `client_id`, `client_secret`, `redirect_uri`, `grant_type=authorization_code`, `code`.
3. Tokens are encrypted with AES-256-GCM (`TOKEN_ENCRYPTION_KEY`) and stored in
   `wakatime_accounts`. `expires_at` comes from `expires_in`.
4. A session cookie (`HttpOnly; SameSite=Lax; Secure` on HTTPS, 7 days) is issued; its
   random token is stored only as a SHA-256 hash. A per-session CSRF token protects every
   POST, and POSTs must come from `PUBLIC_ORIGIN` (Origin/Referer check).
5. The user lands on `/welcome` to confirm display name and pick/create a team. The first
   sync starts immediately.

**Profile without email scope:** WakaTime's `/api/v1/users/current` is documented as
requiring the `email` scope, which this app deliberately does not request. The server
tries the profile endpoint; if WakaTime refuses (403), the user simply enters their
WakaTime username on `/welcome`. It is stored as `username_verified = 0` (shown as
"entered" in `/admin`). If a profile is available, username/display name are prefilled
and marked verified. `ADMIN_WAKATIME_USERNAMES` matches the stored username; organizers
should confirm admin accounts show "verified" in `/admin` or set the username themselves
if not.

## Event-window scoring and sync

- **Period:** only the event window from `config.json` (19 Dec 09:00 → 20 Dec 09:00 NPT).
  WakaTime "Today" resets at midnight and "Last 7 days" includes pre-event time, so
  neither is used for scores.
- **Durations:** for each local date overlapped by the window, the worker calls
  `GET /api/v1/users/current/durations?date=YYYY-MM-DD&timezone=Asia/Kathmandu&slice_by=editor`
  and sums only the overlap of each duration with `[window_start, window_end)`.
  Pre-event, post-event and out-of-window minutes never count. On 19–20 Dec this is two
  date requests per sync.
- **Heartbeats:** `GET /api/v1/users/current/heartbeats?date=YYYY-MM-DD` (today in the event
  timezone) gives latest **coding** heartbeat (project, language, category). Non-coding
  categories (`browsing`, `communicating`, `researching`, `learning`, `notes`) do not make
  someone "now coding".
- **"Now coding":** latest coding heartbeat within **5 minutes**; the current editor comes
  from the most recent duration slice. Totals change only when WakaTime data changes —
  there are no ticking/estimated timers.
- **Cadence:** active (heartbeat ≤ 15 min) every 45 s, recent (≤ 60 min) every 2 min,
  everyone else every 5 min. All requests share one spacing limiter (default 6 req/s,
  concurrency 2) and retry 429/5xx/202 with `Retry-After`/exponential backoff.
- **Refresh:** proactively before `expires_at` (60 s margin) and on a 401, using
  `grant_type=refresh_token` with the same `redirect_uri`. Rotated tokens are re-encrypted.
  On permanent auth failure (`invalid_grant`, 401/403 after refresh, missing refresh token)
  the account is flagged `needs_reconnect`, stale, and no longer polled; organizers see it
  under **Admin → Sync and token errors**. The participant reconnects by clicking
  *Connect WakaTime* again.
- **Errors:** on transient WakaTime errors the last good totals are kept, the account is
  marked `stale`, and the next attempt backs off exponentially (30 s → 30 min cap).
- **Revoke:** disconnect calls `POST https://wakatime.com/oauth/revoke` with the access
  token, then deletes the user, tokens, stats and sessions. Revoke failures are logged but
  local data is still deleted.

WakaTime app limits noted: 8 active OAuth tokens per user; new tokens limited to 10 per
user per hour. Reconnecting only happens on user action; one token per participant.

## Pages and API

| Route | Auth | Purpose |
|---|---|---|
| `GET /live` | public | Projector board: Kathmandu clock, LIVE/polling state, "Updated Xs ago", Now coding strip, Individuals/Teams tabs, team/editor/search filters, expandable per-editor bars. |
| `GET /api/leaderboard` | public | Current snapshot JSON (`Cache-Control: no-store`). |
| `GET /api/stream` | public | SSE `event: snapshot` on connect and after changes (debounced 250 ms), `retry: 3000`, keepalive every 15 s. The client falls back to polling the API every 10 s while SSE reconnects. |
| `GET /auth/wakatime` / `GET /auth/wakatime/callback` | public | OAuth start/callback. |
| `GET/POST /welcome` | session | Display name (1–40 chars), WakaTime username if unverified, existing team or create new (1–40 chars, case-insensitive unique). |
| `GET/POST /me` | session | Edit display name, username (if unverified), team, `show_project`, `opted_out`; disconnect/delete. |
| `GET /admin` | admin | Teams, participants, sync/token errors, hide/unhide. |
| `POST /admin/teams/:id/rename` | admin | Rename a team (case-insensitive unique). |
| `POST /admin/teams/merge` | admin | Move all members of `source_id` into `target_id`; source retired. |
| `POST /admin/teams/:id/delete` | admin | Members move to "No team"; team retired. |
| `POST /admin/users/:id/hide` | admin | `hidden=1` hides from public board without revoking WakaTime; `hidden=0` shows again. |

**Public snapshot fields:** display name, team name, code seconds, per-editor seconds,
active flag, current editor, language, current project **only if the participant enabled
"Show my current project"**, last heartbeat time. Opted-out and admin-hidden participants
are removed from individuals, Now coding, team totals, member/active counts, top
contributor and editor breakdowns.

**Privacy/security:** tokens AES-256-GCM at rest; session cookie hashed; CSRF + Origin
checks on all POSTs; HTML escaped server-side and in the board client; strict CSP
(`script-src 'self'`, no inline scripts/styles); `no-store` on HTML/JSON; the service never
writes to any other system. Static file handler refuses `.html` and path traversal.

## Deploy

Build from the **repo root** so the shared root `config.json` is included:

```bash
docker build -f live/Dockerfile -t catalyst-2026-live .
docker run -d --name catalyst-live -p 3000:3000 \
  -v catalyst-live-data:/data --env-file live/.env catalyst-2026-live
# or: fly launch / railway up / a small VPS with systemd
```

Requirements in production:

- **HTTPS public origin** (Render/Fly/Railway/VPS + TLS). Set `PUBLIC_ORIGIN=https://<host>`
  and `NODE_ENV=production`.
- **Persistent disk/volume** mounted at `DATA_DIR` (`/data`). SQLite WAL lives there.
- If behind a reverse proxy, disable response buffering for `/api/stream` and keep
  read timeouts > 60 s (SSE).
- Register `https://<host>/auth/wakatime/callback` in the WakaTime app after the host is
  known. Then set the env vars and restart.

The static site is already wired:

- `site/index.html` footer has `Live code time →` (`href="/live"`) next to `Join the room →`.
- `netlify/functions/live.mjs` serves `/live` and 302-redirects to `process.env.LIVE_URL`
  (origin like `https://catalyst-live.onrender.com` becomes `.../live`; a full `.../live` URL
  is kept). If `LIVE_URL` is unset or invalid it serves a styled "Live code time is not open
  yet" holding page (503) with a link back to the main board.

Set the target once the Node host exists:

```bash
node live/scripts/link-site.mjs https://<node-host>
```

The script verifies the footer link and writes `LIVE_URL` to the Netlify site through the
Netlify API (`NETLIFY_AUTH_TOKEN` + `NETLIFY_SITE_ID` from env, repo `.env`, or
`.netlify/state.json`; `--no-netlify` just prints the value). The 5-minute refresh workflow's
next Netlify deploy picks the env value up; redeploy immediately if you do not want to wait.
You can also set `LIVE_URL` by hand in Netlify → Site configuration → Environment variables.

Team picker roster: Docker copies `site/teams.json` to `/app/teams.json` and sets
`TEAM_SEED_FILE=/app/teams.json` plus `TEAM_SEED_URL=https://catalyst-2026-320.netlify.app/teams.json`.
On boot the service imports the file, fetches the public URL, then refreshes the URL hourly.
Imports only add missing team names (case-insensitive); existing and retired teams are kept.
For a manual seed outside Docker:

```bash
node live/scripts/import-teams.mjs --csv teams.csv      # team name in the "team" column (or column 1)
node live/scripts/import-teams.mjs --json site/teams.json
```

## Event-night runbook

1. Confirm `live/.env` has `PUBLIC_ORIGIN`, `WAKATIME_CLIENT_ID`, the **new**
   `WAKATIME_CLIENT_SECRET`, `TOKEN_ENCRYPTION_KEY`, `ADMIN_WAKATIME_USERNAMES`.
2. Start the container; logs must print the exact `Redirect URI` to register. Register it.
3. Run `node live/scripts/link-site.mjs https://<host>` to set Netlify `LIVE_URL`; confirm
   `https://catalyst-2026-320.netlify.app/live` redirects to `https://<host>/live` (if not
   yet, the holding page is shown until the next Netlify deploy).
4. Open `https://<host>/live` on the projector. Status reads `live` (SSE). The team picker
   should list the leaderboard team names from the roster sync.
5. Connect one test WakaTime account with an active editor plugin; approve scopes; set a
   display name and team; confirm a duration appears after the first sync (≤ 45 s).
6. Verify `https://<host>/me` can opt out/show project, and `/admin` shows the account as
   synced. Watch **Admin → Sync and token errors** during the event.
7. Remember: past a per-user 5-minute heartbeat gap that participant leaves "Now coding"
   automatically; total time never ticks on its own.
8. At close (09:00 NPT 20 Dec) the window ends; post-window durations are clipped out.

## Tests

```bash
cd live
npm test        # node --test tests/*.test.mjs
```

42 tests cover event-window clipping, editor/heartbeat aggregation, privacy filtering,
snapshot stability, AES-GCM round-trip, OAuth state/CSRF/origin, encrypted token storage,
verified-profile username reclaim, welcome/me/admin/disconnect flows, SSE push + polling
fallback data path, 401 refresh with rotated tokens, invalid refresh → `needs_reconnect`,
outage → stale + retained totals, 429 backoff, rate limiter, static/traversal/headers, 503
when OAuth is unconfigured, PUBLIC_ORIGIN validation, mock mode refusal in production,
team-roster import from file and URL, and the Netlify `/live` redirect function
(target normalization, holding page, 405, site footer link). Tests use a local fake
WakaTime HTTP server and local HTTP/git fixtures — no real WakaTime account and no external
network access needed.

## Known limits

- **One WakaTime app token per person**; if a participant revokes it in WakaTime, they must
  reconnect. `TOKEN_ENCRYPTION_KEY` rotation requires everyone to reconnect.
- **WakaTime rate limit is global for the app.** The limiter keeps average below 10 req/s;
  with hundreds of active participants sync cadence may extend.
- **No historical backfill.** Only durations for local dates overlapping the event window
  are requested; if the service is down past a date boundary those days are not refetched
  automatically (existing stored totals remain until the next successful sync).
- **Heartbeat dates use the event timezone** (`Asia/Kathmandu`), matching almost all
  participants. A participant in a very different timezone may see "Now coding" lag by a
  day-boundary until they reach the event date; totals are unaffected (durations carry
  explicit `timezone=`).
- **Username verification** depends on WakaTime returning a profile without the email
  scope; otherwise participants type their username and `/admin` labels it "entered".
- **Mock mode is demo only** and cannot start with `NODE_ENV=production`.
