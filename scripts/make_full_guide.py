#!/usr/bin/env python3
"""Build the Catalyst 2026 full participant guide (HTML + CSS + PDF).

Outputs:
  live/public/guide.html  + live/public/guide.css   (served at /guide on the live app)
  live/public/guide.pdf                              (served at /guide.pdf)
  site/full-guide.pdf                                (served on the main Catalyst site)
  ~/Downloads/Catalyst_2026_Full_Participant_Guide.pdf
"""
import pathlib, shutil, subprocess, tempfile

ROOT = pathlib.Path("/home/xenos/projects/catalyst-2026-leaderboard")
LIVE_PUBLIC = ROOT / "live" / "public"
SITE = ROOT / "site"
DOWNLOADS = pathlib.Path("/home/xenos/Downloads")

CSS = r"""
:root {
  --ink: #191923; --paper: #fffaf3; --navy: #0b1230; --panel: #111a44; --text: #f3efe2;
  --muted: #aab3d4; --amber: #ffc928; --pink: #ffd7e7; --yellow: #fff3bf; --blue: #d8f1ff;
  --mint: #d9fbee; --orange: #ffe6c7; --red: #ffd4d0; --magenta: #e62f78;
}
* { box-sizing: border-box; }
html { scroll-behavior: smooth; }
body { margin: 0; font-family: 'Noto Sans', 'Segoe UI', system-ui, -apple-system, 'Noto Sans Devanagari', sans-serif; }
a { color: inherit; }

/* ---------- screen (live dashboard dark theme) ---------- */
@media screen {
body.screen { background: var(--navy); color: var(--text); line-height: 1.55; font-size: 16px; }
.screen .wrap { max-width: 960px; margin: 0 auto; padding: 20px 18px 70px; }
.screen .bar { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap;
  border-bottom: 1.5px solid rgba(243,239,226,.18); padding: 6px 0 14px; font-size: 13px; color: var(--muted); }
.screen .bar a { color: var(--amber); text-decoration: none; font-weight: 700; }
.screen .brand { display: inline-flex; align-items: center; gap: 8px; color: var(--text); font-weight: 800; }
.screen .dot { width: 9px; height: 9px; border-radius: 50%; background: var(--amber); display: inline-block; }
.screen .hero { padding: 30px 0 8px; }
.screen .eyebrow { font-size: 12px; letter-spacing: .2em; text-transform: uppercase; color: var(--amber); font-weight: 800; }
.screen h1 { font-size: clamp(34px, 6vw, 52px); line-height: 1.02; margin: 10px 0 10px; letter-spacing: -.02em; }
.screen h1 span { color: var(--amber); display: block; }
.screen .sub { color: var(--muted); font-size: 18px; max-width: 760px; margin: 0 0 16px; }
.screen .cta { display: flex; gap: 10px; flex-wrap: wrap; margin: 14px 0 6px; }
.screen .btn { display: inline-block; padding: 10px 18px; border: 1.5px solid var(--amber); color: var(--amber);
  border-radius: 6px; text-decoration: none; font-weight: 800; font-size: 14px; letter-spacing: .03em; }
.screen .btn.solid { background: var(--amber); color: var(--navy); }
.screen section { margin-top: 36px; }
.screen h2 { font-size: 26px; line-height: 1.15; margin: 8px 0 10px; }
.screen h2 .num { color: var(--amber); margin-right: 8px; font-family: ui-monospace, 'DejaVu Sans Mono', monospace; }
.screen h3 { font-size: 18px; margin: 20px 0 6px; color: var(--amber); }
.screen p { margin: 0 0 10px; }
.screen .card { background: var(--panel); border: 1px solid rgba(243,239,226,.14); border-radius: 12px; padding: 14px 16px; margin: 10px 0; }
.screen .card.amber { border-color: rgba(255,201,40,.5); }
.screen .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(230px, 1fr)); gap: 12px; margin: 10px 0; }
.screen .kv { background: var(--panel); border: 1px solid rgba(243,239,226,.14); border-radius: 12px; padding: 10px 14px; }
.screen .kv .k { font-size: 11px; letter-spacing: .14em; text-transform: uppercase; color: var(--amber); font-weight: 800; }
.screen .kv .v { font-size: 15px; font-weight: 700; margin-top: 2px; }
.screen .kv .v small { display: block; font-weight: 400; color: var(--muted); font-size: 13px; margin-top: 3px; }
.screen table { width: 100%; border-collapse: collapse; margin: 10px 0 14px; font-size: 14.5px; }
.screen th { background: rgba(255,201,40,.16); color: var(--amber); text-align: left; padding: 7px 9px; font-size: 12px; letter-spacing: .07em; text-transform: uppercase; }
.screen td { border-bottom: 1px solid rgba(243,239,226,.12); padding: 7px 9px; vertical-align: top; }
.screen td.c, .screen th.c { text-align: center; white-space: nowrap; }
.screen ul, .screen ol { margin: 4px 0 12px 20px; padding: 0; }
.screen li { margin-bottom: 5px; }
.screen code { font-family: ui-monospace, 'DejaVu Sans Mono', Menlo, monospace; font-size: .9em; background: rgba(255,201,40,.12); padding: 1px 5px; border-radius: 4px; color: var(--yellow); }
.screen a.link { color: var(--amber); }
.screen .warn { border-left: 4px solid #ff6b5e; background: rgba(255,107,94,.12); border-radius: 0 10px 10px 0; padding: 10px 14px; margin: 10px 0; }
.screen .ok { border-left: 4px solid #47d7a5; background: rgba(71,215,165,.1); border-radius: 0 10px 10px 0; padding: 10px 14px; margin: 10px 0; }
.screen .steps { counter-reset: step; list-style: none; margin-left: 0; }
.screen .steps > li { counter-increment: step; position: relative; padding-left: 40px; margin-bottom: 12px; }
.screen .steps > li::before { content: counter(step); position: absolute; left: 0; top: 1px; width: 26px; height: 26px; border-radius: 50%;
  background: var(--amber); color: var(--navy); font-weight: 800; display: flex; align-items: center; justify-content: center; font-size: 13px; }
.screen .toc { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 8px; margin: 14px 0; }
.screen .toc a { display: block; padding: 8px 12px; border: 1px solid rgba(243,239,226,.16); border-radius: 8px; text-decoration: none; font-size: 14px; color: var(--text); }
.screen .toc a:hover { border-color: var(--amber); color: var(--amber); }
.screen .foot { margin-top: 46px; border-top: 1.5px solid rgba(243,239,226,.18); padding-top: 14px; color: var(--muted); font-size: 13px; }

}

/* ---------- print (A4 PDF) ---------- */
@page { size: A4; margin: 13mm 12mm 13mm 12mm; }
@media print {
  body { background: #fff; color: var(--ink); font-size: 9.2pt; line-height: 1.36; }
  .wrap { max-width: none; padding: 0; margin: 0; }
  .bar { display: flex; justify-content: space-between; align-items: center; border-bottom: 2.5px solid var(--ink);
    padding-bottom: 6px; font-size: 8pt; font-weight: 700; letter-spacing: .08em; text-transform: uppercase; flex-wrap: nowrap; }
  .bar a { color: inherit; text-decoration: none; }
  .dot { display: none; }
  .hero { padding: 14mm 0 4mm; }
  .eyebrow { font-size: 9pt; letter-spacing: .2em; text-transform: uppercase; color: var(--magenta); font-weight: 800; }
  .hero h1 { font-size: 34pt; line-height: 1.02; margin: 6px 0 8px; letter-spacing: -.5px; }
  .hero h1 span { color: var(--magenta); display: block; }
  .sub { font-size: 12pt; color: #3b3b4a; max-width: 165mm; margin: 0 0 8px; }
  .cta { display: none; }
  section { margin-top: 14px; }
  h2 { font-size: 16pt; margin: 12px 0 5px; line-height: 1.15; }
  h2 .num { color: var(--magenta); font-family: ui-monospace, 'DejaVu Sans Mono', monospace; margin-right: 6px; }
  h3 { font-size: 11pt; margin: 10px 0 3px; color: #0b1230; }
  p { margin: 0 0 5px; }
  .card, .kv { border: 1.6px solid var(--ink); border-radius: 9px; padding: 7px 10px; margin: 6px 0; background: #fff; break-inside: avoid; }
  .card.amber { background: var(--yellow); }
  .grid { display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 6px; margin: 6px 0; }
  .grid.four { grid-template-columns: 1fr 1fr; }
  .kv { background: #f4f2ea; border-width: 1.3px; }
  .kv .k { font-size: 7pt; letter-spacing: .12em; text-transform: uppercase; font-weight: 800; color: #8b6a00; }
  .kv .v { font-size: 9pt; font-weight: 700; margin-top: 1px; }
  .kv .v small { display: block; font-weight: 400; color: #4a4a5a; font-size: 8pt; margin-top: 1px; }
  table { width: 100%; border-collapse: collapse; margin: 5px 0 8px; font-size: 8.3pt; }
  th { background: var(--ink); color: #fff; text-align: left; padding: 4px 6px; font-size: 7.4pt; letter-spacing: .06em; text-transform: uppercase; }
  td { border-bottom: 1px solid #d4d4de; padding: 4px 6px; vertical-align: top; }
  tr { break-inside: avoid; }
  td.c, th.c { text-align: center; white-space: nowrap; }
  ul, ol { margin: 3px 0 7px 16px; padding: 0; }
  li { margin-bottom: 2px; }
  code { font-family: 'DejaVu Sans Mono', monospace; font-size: 8pt; background: #f1eee2; padding: .3px 3px; border-radius: 2px; }
  a.link { color: inherit; text-decoration: none; font-weight: 700; }
  .warn { background: var(--red); border-left: 3.5px solid #b3261e; border-radius: 0 8px 8px 0; padding: 6px 9px; margin: 6px 0; break-inside: avoid; }
  .ok { background: var(--mint); border-left: 3.5px solid #12805c; border-radius: 0 8px 8px 0; padding: 6px 9px; margin: 6px 0; break-inside: avoid; }
  .steps { counter-reset: step; list-style: none; margin-left: 0; }
  .steps > li { counter-increment: step; position: relative; padding-left: 26px; margin-bottom: 6px; break-inside: avoid; }
  .steps > li::before { content: counter(step); position: absolute; left: 0; top: 0; width: 17px; height: 17px; border-radius: 50%;
    background: var(--ink); color: #fff; font-weight: 700; display: flex; align-items: center; justify-content: center; font-size: 8pt; }
  .toc { display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 4px; margin: 8px 0; font-size: 8.4pt; }
  .toc a { display: block; border: 1px solid #cfcfdc; border-radius: 5px; padding: 3px 7px; text-decoration: none; }
  .foot { margin-top: 14px; border-top: 2px solid var(--ink); padding-top: 5px; font-size: 7.6pt; color: #55556a; }
  .pagebreak { break-before: page; }
}
"""

BODY = r'''
<header class="bar">
  <span class="brand"><span class="dot"></span> Arniko Hack Club · Catalyst 2026</span>
  <span><a href="/live">← Live code time</a> · <span>Full participant guide</span></span>
</header>

<div class="wrap">
  <div class="hero">
    <div class="eyebrow">Catalyst 2026 · Participant guide</div>
    <h1>Everything you need<span>for the 24 hours.</span></h1>
    <p class="sub">One guide to the event: schedule, your team, GitHub and the repo, the live build board, WakaTime live code time, the idea round, judging and prizes, the rules, and who to ask. Sat 19 → Sun 20 December 2026 · Saptakoshi Party Palace, Biratnagar · Asia/Kathmandu (NPT).</p>
    <div class="cta">
      <a class="btn solid" href="/guide.pdf">Download this guide (PDF)</a>
      <a class="btn" href="/live">Live code time board →</a>
      <a class="btn" href="https://catalyst-2026-320.netlify.app/">Main board</a>
      <a class="btn" href="https://catalyst-2026-ideas.netlify.app/results">Idea round results</a>
    </div>
    <div class="toc">
      <a href="#s1">1 · At a glance</a>
      <a href="#s2">2 · Run of show</a>
      <a href="#s3">3 · First 60 minutes</a>
      <a href="#s4">4 · GitHub, repo &amp; commits</a>
      <a href="#s5">5 · Live build board &amp; fair play</a>
      <a href="#s6">6 · Live code time + WakaTime</a>
      <a href="#s7">7 · Idea round &amp; Phase 1 results</a>
      <a href="#s8">8 · Judging criteria &amp; prizes</a>
      <a href="#s9">9 · Rules, conduct &amp; enforcement</a>
      <a href="#s10">10 · Contacts &amp; links</a>
    </div>
  </div>

  <section id="s1">
    <h2><span class="num">01</span>At a glance</h2>
    <div class="grid">
      <div class="kv"><div class="k">Event window</div><div class="v">Sat 19 Dec 09:00 → Sun 20 Dec 09:00 NPT<small>24 hours. Commits before kickoff or after the deadline do not count.</small></div></div>
      <div class="kv"><div class="k">Venue</div><div class="v">Saptakoshi Party Palace, Biratnagar<small>Track A · AI and Automation. Bring your registration confirmation / ID.</small></div></div>
      <div class="kv"><div class="k">Teams</div><div class="v">2 to 4 people, one entry<small>No solo entry. Roster locks at kickoff (Sat 10:00). No proxies or off-site builders.</small></div></div>
      <div class="kv"><div class="k">Your repo</div><div class="v">One official repo per team<small>Created by organisers in the <code>catafork</code> GitHub org at kickoff. Public. The submission is that repo.</small></div></div>
      <div class="kv"><div class="k">Your build board</div><div class="v">catalyst-2026-320.netlify.app<small>Live build activity (git history only) + join page + rulebook.</small></div></div>
      <div class="kv"><div class="k">Your live code time</div><div class="v">/live on the same site<small>WakaTime code time inside the event window, per editor and per team, plus who is coding now.</small></div></div>
    </div>
    <h3>Tracks and niches</h3>
    <p>Every team builds for one niche. The three tracks are AI for Business and Industry, AI Agents and Workflow Automation, and AI for Education and Everyday Life; AI Marketing (M) is open to any track.</p>
    <table>
      <tr><th>Code</th><th>Niche</th><th>Track</th></tr>
      <tr><td>1A</td><td>Local retail &amp; shops</td><td>Business &amp; Industry</td></tr>
      <tr><td>1B</td><td>Agriculture &amp; food supply</td><td>Business &amp; Industry</td></tr>
      <tr><td>1C</td><td>Health clinics &amp; pharmacies</td><td>Business &amp; Industry</td></tr>
      <tr><td>1D</td><td>Tourism, hospitality &amp; events</td><td>Business &amp; Industry</td></tr>
      <tr><td>2A</td><td>WhatsApp &amp; chat agents for small businesses</td><td>Agents &amp; Workflow Automation</td></tr>
      <tr><td>2B</td><td>Back-office workflow agents</td><td>Agents &amp; Workflow Automation</td></tr>
      <tr><td>2C</td><td>Research &amp; decision assistants</td><td>Agents &amp; Workflow Automation</td></tr>
      <tr><td>2D</td><td>Civic &amp; government service guides</td><td>Agents &amp; Workflow Automation</td></tr>
      <tr><td>3A</td><td>AI tutor for Nepali students</td><td>Education &amp; Everyday Life</td></tr>
      <tr><td>3B</td><td>Nepali language &amp; accessibility</td><td>Education &amp; Everyday Life</td></tr>
      <tr><td>3C</td><td>Daily life &amp; local utilities</td><td>Education &amp; Everyday Life</td></tr>
      <tr><td>3D</td><td>Student money &amp; wellbeing</td><td>Education &amp; Everyday Life</td></tr>
      <tr><td>M</td><td>AI Marketing</td><td>Any track</td></tr>
    </table>
  </section>

  <section id="s2">
    <h2><span class="num">02</span>Run of show</h2>
    <p>Times are Nepal time (Asia/Kathmandu, UTC+05:45). If anything here differs from the official Rulebook PDF or an organiser's announcement, the Rulebook and the organisers win.</p>
    <table>
      <tr><th>When</th><th>Phase</th><th>What happens</th><th>What you do</th></tr>
      <tr><td>Sat 08:30–09:30</td><td>Arrival &amp; opening</td><td>Registration, repo setup, seating, inauguration.</td><td>Check in with ID, confirm your roster, get your GitHub invite accepted.</td></tr>
      <tr><td>Sat 09:30–10:00</td><td>Briefing</td><td>FAQ, judging criteria, the niche explained. Roster locks at 10:00.</td><td>Listen, ask questions, make sure every member is on the roster.</td></tr>
      <tr><td>Sat 10:00–12:00</td><td>Phase 1 · Idea validation</td><td>Teams prepare and submit their idea. Idea form closes 12:00 PM.</td><td>Submit one idea per team (team name, 2–4 members, niche, title, description) — see section 7.</td></tr>
      <tr><td>Sat 13:00</td><td>Idea results</td><td>Idea-validation selections announced.</td><td>Check the organisers' announcement and the public results page.</td></tr>
      <tr><td>Sat 17:00</td><td>Phase 2 · MVP checkpoint</td><td>Teams show a working MVP live. Board checkpoint snapshot.</td><td>Core loop must run for real — no staged data. Commit early and often.</td></tr>
      <tr><td>Sat 23:00</td><td>Phase 3 · Midnight milestone</td><td>Progress check. No cuts at night.</td><td>Be present with the live project. Zero-commit members are flagged here.</td></tr>
      <tr><td>Sun 06:00</td><td>Phase 4 · Dawn review</td><td>Progress check with the judges. No cuts.</td><td>Show real progress. Members still at zero commits must now contribute.</td></tr>
      <tr><td>Sun 09:00</td><td>Phase 5 · Launch gate</td><td>Repo freezes. Final submission, including the video, is due.</td><td>Final commit before 09:00. Submit repo + demo + video. No edits until the defence unless a judge approves.</td></tr>
      <tr><td>After the gate</td><td>Phase 6 · Grand defence &amp; finale</td><td>Finalists defend the product live to the judges; awards and Expo.</td><td>Be ready to explain any part of the project.</td></tr>
    </table>
    <div class="ok"><b>No cuts at night.</b> The 23:00 midnight milestone and the 06:00 dawn review are progress checks. Sleeping through a checkpoint is not an excuse — be there with the live project.</div>
  </section>

  <section id="s3">
    <h2><span class="num">03</span>First 60 minutes checklist</h2>
    <ol class="steps">
      <li><b>Check in.</b> Bring your registration confirmation or ID. Every rostered member must be present at the venue.</li>
      <li><b>Join the GitHub org.</b> Open <a class="link" href="https://catalyst-2026-320.netlify.app/join.html">catalyst-2026-320.netlify.app/join.html</a>, enter your <b>GitHub username</b> (only real GitHub accounts are accepted — the form checks GitHub), and accept the invitation. It arrives in GitHub notifications or email at <code>github.com/orgs/catafork/invitation</code>.</li>
      <li><b>Find your team repo.</b> Organisers create one public repo per team in the <code>catafork</code> org at kickoff. Push only there, from your own rostered GitHub account.</li>
      <li><b>Connect WakaTime live code time.</b> Install the WakaTime plugin for your editor or AI tool, then open <a class="link" href="/live">/live</a> → <b>Connect WakaTime</b> and set display name + team. Full steps in section 6.</li>
      <li><b>Submit your idea by 12:00.</b> Use the idea form at <a class="link" href="https://catalyst-2026-ideas.netlify.app/">catalyst-2026-ideas.netlify.app</a> (closed after 12:00). Results and scores are published at <a class="link" href="https://catalyst-2026-ideas.netlify.app/results">/results</a>.</li>
      <li><b>Plan your 24 hours.</b> Commit early and steadily, keep every member contributing, and aim for a working MVP by 17:00. Record a short demo video for the final submission.</li>
    </ol>
  </section>

  <section id="s4">
    <h2><span class="num">04</span>GitHub, your repo &amp; commits</h2>
    <div class="grid four">
      <div class="card"><b>One official repo.</b> Created by organisers in the <code>catafork</code> org at kickoff and public. Your submission is that repo — code in other repos, private repos, accounts or Drive does not count.</div>
      <div class="card"><b>Start from scratch.</b> The only starter code allowed is the official team template. No forks, no cloning other repos, no pre-built projects or boilerplate from outside. Open-source libraries and public APIs are fine — declare what you use.</div>
      <div class="card"><b>Commit in the window, from your account.</b> Commits count only between kickoff and Sun 09:00 from your own rostered GitHub account. No backdating, no commits from non-roster accounts.</div>
      <div class="card"><b>Keep history intact.</b> No force pushes, rebasing, amending shared history, or deleting commits/branches. No commit bots or empty/whitespace commit spam.</div>
    </div>
    <ul>
      <li><b>Every member contributes.</b> Each rostered member must write and commit meaningful code. One person cannot carry the team. A member with zero commits at 23:00 is flagged; still zero at 06:00 can lead to disqualification after two judges agree.</li>
      <li><b>Never commit secrets.</b> No API keys, tokens, passwords or <code>.env</code> files — use environment variables. The repo is public; a leaked key is flagged and may be disabled without notice.</li>
      <li><b>AI tools are allowed and expected.</b> Disclose the models, APIs and sponsor tools you use (ElevenLabs, Scrimba, gen.xyz, etc.). You must understand and be able to explain your code — a project generated before the event is not yours.</li>
      <li><b>Don't touch other teams.</b> No PRs into other teams' repos, no pushing to repos you are not on, no tampering with the leaderboard, KittyTime or the event network.</li>
    </ul>
  </section>

  <section id="s5" class="pagebreak">
    <h2><span class="num">05</span>Live build board &amp; fair play</h2>
    <p>The public build board at <a class="link" href="https://catalyst-2026-320.netlify.app/">catalyst-2026-320.netlify.app</a> ranks teams on <b>observable building activity</b> from git history only — there is no keystroke, typing-time or editor tracking on this board. It refreshes every few minutes.</p>
    <table>
      <tr><th>Score component</th><th class="c">Points</th><th>What it rewards / measures</th></tr>
      <tr><td><b>A · Commit rhythm</b></td><td class="c">30</td><td>Commits spread across the 24 hours (48 half-hour buckets) plus a bonus for early work in the first 3 hours after kickoff. 200 commits in the last 20 minutes scores low.</td></tr>
      <tr><td><b>B · Teamwork balance</b></td><td class="c">20</td><td>Every rostered member has a meaningful share (at least 15% of team commits). A single person carrying the team scores lower; solo teams get the midpoint.</td></tr>
      <tr><td><b>C · Checkpoint progress</b></td><td class="c">30</td><td>Genuine growth between the four snapshots: Sat 17:00, Sat 23:00, Sun 06:00, Sun 09:00. Empty early and full late scores low.</td></tr>
      <tr><td><b>D · MVP → final consistency</b></td><td class="c">20</td><td>How much of the 17:00 MVP survives to the 09:00 final. An MVP that vanishes or a final that appears from nowhere is penalised.</td></tr>
    </table>
    <h3>Fair-play flags (advisory — never automatic)</h3>
    <p>An independent audit watches for: repo not created by organisers; fork of another team; commits before kickoff; giant first commit (40+ files or 1,500+ lines); force push / history rewrite; non-roster pushers; committed secrets; inactive member at 23:00. Deeper checks (ForkWatch) cover secret patterns, risky code, workflows and history rewrites.</p>
    <div class="card amber"><b>A flag never changes your score automatically.</b> Flags are reviewed by humans. Disqualification requires two judges to independently agree; the lead organiser has the final say. Copy-pasting someone else's code into a fresh repo cannot be proven automatically — that stays a judge call. Remember the honest route is simply to build it here, in the window, in your own repo.</div>
  </section>

  <section id="s6">
    <h2><span class="num">06</span>Live code time board (KittyTime) + WakaTime</h2>
    <p>The live code time board at <a class="link" href="/live">catalyst-2026-320.netlify.app/live</a> (redirects to the event host) shows each participant's <b>code time inside the event window</b>, per editor and per team, plus who is coding right now. No custom extension: use the normal WakaTime plugin, then connect it once.</p>
    <div class="grid four">
      <div class="kv"><div class="k">What counts</div><div class="v">Code time inside 09:00 → 09:00<small>AI coding counts. Time before or after the window is clipped out.</small></div></div>
      <div class="kv"><div class="k">What you need</div><div class="v">WakaTime account + plugin<small>Cursor, VS Code, JetBrains, Neovim/Vim, Zed, Sublime, Claude Code, Codex, Copilot and more.</small></div></div>
      <div class="kv"><div class="k">Setup time</div><div class="v">About 2 minutes<small>One WakaTime approval, then set display name and team.</small></div></div>
    </div>

    <h3>Quick start — 4 steps</h3>
    <ol class="steps">
      <li><b>Install WakaTime for your editor or AI tool.</b> Install the official plugin for what you actually use (Cursor, VS Code, JetBrains, Neovim/Vim, Zed, Sublime, Claude Code, Codex, Copilot and more). Plugin list: <code>wakatime.com/plugins</code>. Make sure it is logged in and sending heartbeats.</li>
      <li><b>Create or sign in to your free WakaTime account.</b> Go to <code>wakatime.com</code> and sign up or log in. Your plugin should now be recording activity — check your WakaTime dashboard if unsure.</li>
      <li><b>Open the live board and click “Connect WakaTime”.</b> Go to <a class="link" href="/live">catalyst-2026-320.netlify.app/live</a> and click <b>Connect WakaTime</b>. Approve the read-only request on WakaTime: scopes <code>read_summaries</code> and <code>read_heartbeats</code>. We never ask for your email or write access, and your WakaTime API key is never shared with us.</li>
      <li><b>Set your board profile and join your team.</b> On the welcome page, enter your <b>WakaTime username</b> (the part after <code>@</code> in <code>wakatime.com/@yourname</code> — free accounts may show a UUID; copy it exactly). It must be a real WakaTime account: the form checks it and rejects unknown names. Set the display name shown on the board (max 40 chars), pick your team from the list or create it with your team's exact name, then save. Change any of this later in <b>My settings</b> (<code>/me</code>).</li>
    </ol>
    <div class="ok"><b>Keep coding.</b> Totals update only when WakaTime syncs — usually within 45–120 seconds while active, up to 5 minutes when idle. There are no fake ticking timers. “Now coding” appears when your latest coding heartbeat is within 5 minutes.</div>

    <h3>What you will see on the board</h3>
    <ul>
      <li><b>Now coding:</b> participants whose latest coding heartbeat is within 5 minutes, with current editor and language.</li>
      <li><b>Individuals:</b> rank, display name with your team underneath, active state, current editor, clipped code time and an expandable per-editor split.</li>
      <li><b>Teams:</b> combined team code time, member count, active count, top contributor and editor split.</li>
    </ul>

    <h3>Settings &amp; privacy</h3>
    <ul>
      <li><b>My settings (<code>/me</code>):</b> change display name or team, opt out of the leaderboard, hide project names, disconnect WakaTime.</li>
      <li><b>Tokens:</b> OAuth tokens are encrypted at rest (AES-256-GCM) and never sent to a browser. Only <code>read_summaries</code> + <code>read_heartbeats</code> are requested.</li>
      <li><b>Opt-out:</b> removes you from the individual board, “Now coding”, team totals and editor breakdowns. Disconnecting revokes the WakaTime token and deletes stored data.</li>
    </ul>

    <h3>Troubleshooting</h3>
    <table>
      <tr><th>Problem</th><th>Fix</th></tr>
      <tr><td>My time shows 0m</td><td>The board only counts time inside the event window (19 Dec 09:00 → 20 Dec 09:00 NPT). Check your WakaTime plugin is sending heartbeats, then wait ~45–120 seconds.</td></tr>
      <tr><td>I'm not on the board</td><td>Finish the welcome page or My settings: display name and team must be saved. Reconnect WakaTime if your session expired.</td></tr>
      <tr><td>“Now coding” vanished</td><td>No coding heartbeat in the last 5 minutes (idle, browsing or away). Keep coding with the plugin active.</td></tr>
      <tr><td>AI tools</td><td>WakaTime supports Claude Code, Codex, Cursor, Copilot and more. Enable WakaTime for the AI tool you use. AI coding counts; browser-only chat without a plugin is not tracked.</td></tr>
      <tr><td>Find my WakaTime username</td><td>Click your avatar in WakaTime → open your profile. The URL is <code>wakatime.com/@&lt;username&gt;</code>; use everything after <code>@</code> (free accounts may be a UUID).</td></tr>
      <tr><td>“No WakaTime account named …”</td><td>Check the spelling or copy the exact username/UUID from your WakaTime profile URL. The board only accepts real WakaTime accounts.</td></tr>
      <tr><td>Username already linked</td><td>That WakaTime username is attached to another participant. Sign in from your own session or contact an organiser.</td></tr>
      <tr><td>Time looks stale / needs reconnect</td><td>Wait a couple of minutes; if it persists, reconnect WakaTime from <code>/me</code> and tell an organiser. Last good totals are kept while WakaTime is unreachable.</td></tr>
    </table>
  </section>

  <section id="s7" class="pagebreak">
    <h2><span class="num">07</span>Idea round &amp; Phase 1 results</h2>
    <p>At Phase 1 (Sat 10:00–12:00) every team submits <b>one idea</b>: team name, 2–4 members, one niche, idea title and a written description (20–10,000 characters). The idea form at <a class="link" href="https://catalyst-2026-ideas.netlify.app/">catalyst-2026-ideas.netlify.app</a> closed at 12:00 PM on 19 December.</p>
    <div class="card">
      <b>Phase 1 is judged on:</b> Problem and relevance (is it a real problem in the niche, with a clear user, and a scope a team can finish?), Use of AI (does AI do real work — a model, agent or workflow at the centre, not a wrapper?), and whether the team can build it within the event.
    </div>
    <h3>How ideas were selected</h3>
    <p>All 64 live submissions (62 unique teams after merging two resubmissions) were scored on three 0–10 axes derived from the Phase 1 criteria: <b>Real-world help</b> (40%), <b>Niche match</b> (25%), and <b>Better than others</b> (35%, covering real AI work, differentiation and buildability in the 24-hour window).</p>
    <p><b>Weighted total = 4 × Real-world help + 2.5 × Niche match + 3.5 × Better than others (out of 100).</b> Teams were taken in rank order until the organising team's 120-member budget was reached at rank 35 (Team Algorythms, 78.75); rank 36 (Delta — EkTap, 78.0) was added by organiser decision — <b>36 teams / 123 members selected</b>. First team outside: rank 37 Team SR (77.5). No tie crosses the cut.</p>
    <div class="grid">
      <div class="kv"><div class="k">Full results &amp; every score</div><div class="v"><a class="link" href="https://catalyst-2026-ideas.netlify.app/results">catalyst-2026-ideas.netlify.app/results</a><small>All 62 teams ranked, scores, why selected or eliminated, and each original submission text.</small></div></div>
      <div class="kv"><div class="k">Public report PDF</div><div class="v"><a class="link" href="https://catalyst-2026-ideas.netlify.app/Catalyst_2026_Phase1_Selection_Report.pdf">Phase 1 Selection Report (PDF)</a><small>Full written rationale for the top 36 and why the other 26 were eliminated or disqualified.</small></div></div>
      <div class="kv"><div class="k">What next</div><div class="v">Build the MVP by 17:00<small>Selected teams continue to the MVP checkpoint. The idea you submitted is the problem you are building.</small></div></div>
    </div>
    <p><b>Later submissions.</b> The MVP at 17:00 is shown live. The final submission at Sun 09:00 includes your repo (code, README, live link) and a short demo video, plus disclosure of the AI tools and models used. Late final submissions score zero on the launch gate.</p>
  </section>

  <section id="s8">
    <h2><span class="num">08</span>Judging criteria &amp; prizes</h2>
    <p>Every judge scores each criterion from 0 to 10. The weighted total out of 100 gives the ranking; ties go to the higher Working prototype score. The judges' decision is final.</p>
    <table>
      <tr><th>Criterion</th><th class="c">Weight</th><th>What judges look for</th><th>When it lands</th></tr>
      <tr><td><b>Problem and relevance</b></td><td class="c">20</td><td>A real problem in the niche, a clear user, and a scope a team can finish during the event.</td><td>Idea validation, MVP, final, defence</td></tr>
      <tr><td><b>Working prototype</b></td><td class="c">30</td><td>Does it run? Is the core loop demonstrable without staged data?</td><td>MVP (main score), final, defence</td></tr>
      <tr><td><b>Use of AI</b></td><td class="c">20</td><td>The AI does real work: a model, an agent or a workflow at the centre of the product, not a wrapper.</td><td>Idea validation, MVP, final, defence</td></tr>
      <tr><td><b>Technical quality</b></td><td class="c">15</td><td>Reliable, sensible architecture, handles real inputs, a repository another person can run.</td><td>Final, defence</td></tr>
      <tr><td><b>Impact and usefulness</b></td><td class="c">15</td><td>Would the user come back? Is the idea plausible beyond the demo?</td><td>Final, defence</td></tr>
    </table>
    <div class="warn"><b>No staged demos or fake data.</b> What you show at a checkpoint must be your real, running project. Hidden hard-coded results presented as working AI is cheating.</div>
    <h3>Gates</h3>
    <ul>
      <li><b>Phase 1 · Idea validation:</b> problem &amp; relevance, use of AI, and whether the team can build it.</li>
      <li><b>Phase 2 · MVP:</b> working prototype is the main score — the core loop runs live.</li>
      <li><b>Phase 5 · Launch gate:</b> final submission including the video; all five criteria.</li>
      <li><b>Phase 6 · Grand defence:</b> finalists defend the product to the judges live; all five criteria.</li>
    </ul>
    <h3>Awards</h3>
    <ul>
      <li><b>Winner, 2nd and 3rd</b> are awarded at the finale from the finalists; top teams go to the <b>Biratnagar Expo</b>.</li>
      <li><b>Prize pool:</b> NPR 40,000 across the track and special awards, announced at the closing.</li>
      <li><b>Partner prizes:</b> one year of Scrimba Pro for 10 winners, one month of n8n Cloud Pro for 170 participants, a free .xyz domain for 150 participants. Sponsor prize eligibility depends on declaring the tools you used.</li>
    </ul>
  </section>

  <section id="s9" class="pagebreak">
    <h2><span class="num">09</span>Rules, conduct &amp; enforcement</h2>
    <p>By entering the venue or submitting anything, you and your team agree to the official Rulebook. Read the full <a class="link" href="https://catalyst-2026-320.netlify.app/rulebook.pdf">Rulebook PDF</a>. If you are unsure whether something is allowed, ask an organiser before you do it.</p>
    <h3>The short version</h3>
    <ul>
      <li><b>Teams:</b> 2–4 registered people, one team, roster locked at kickoff. Every member present at the venue for the build and checkpoints. No proxies, no forming new teams mid-event, no sharing members.</li>
      <li><b>Your own project:</b> start from scratch in your official repo; libraries and public APIs allowed; no forks, clones, pre-built projects or outside repos; AI tools allowed and must be declared; no outsourcing, no sharing solutions between teams.</li>
      <li><b>Git:</b> commit only in the window, from your own account, in the official repo; never rewrite history; no commit farming; no secrets; every member contributes real code; be able to explain any part of the project.</li>
      <li><b>Checkpoints &amp; submissions:</b> idea by Sat 12:00; MVP 17:00; midnight 23:00; dawn 06:00; final submission including video by Sun 09:00. Deadlines are strict; late work is not judged.</li>
      <li><b>Conduct:</b> respect everyone — no harassment, bullying, slurs, threats or discrimination. No weapons, alcohol, drugs or tobacco/vaping. Look after the venue and follow volunteers; sign out if you leave.</li>
      <li><b>Zero tolerance:</b> cheating, sabotage, bribing/pressuring judges or sponsors, ghost members, staged demos, impersonation. Report problems to any volunteer or organiser immediately.</li>
    </ul>
    <h3>How rules are enforced</h3>
    <table>
      <tr><th>Penalty</th><th>When it applies</th></tr>
      <tr><td><b>Warning / flag</b></td><td>First, minor or unclear breach (e.g. missed checkpoint, a flagged commit). Recorded by judges; does not alone change points.</td></tr>
      <tr><td><b>Points deduction</b></td><td>Breaches that affect fairness (e.g. gaming commit activity, late submission). Applied to the team's tally and shown on the leaderboard.</td></tr>
      <tr><td><b>Disqualification</b></td><td>Forking or cloning repos, outside repos, pre-built projects, rewriting history, commit farming, ghost members, outsourcing, staged demos, sabotage, impersonation, or repeated breaches. Needs two judges to agree (immediate safety/conduct removal can be done at once). Removed from competition, no points, no prizes, no Birat Expo slot.</td></tr>
    </table>
    <p><b>Appeals:</b> raise an appeal in person with the lead organiser before the finale; the decision is final. The repo, history and KittyTime data may be audited at any time.</p>
    <p><b>Comms:</b> the event website and your team's one WhatsApp group — there is no Discord.</p>
  </section>

  <section id="s10">
    <h2><span class="num">10</span>Contacts &amp; links</h2>
    <table>
      <tr><th>What</th><th>Where</th></tr>
      <tr><td>Main event site / live build board</td><td><a class="link" href="https://catalyst-2026-320.netlify.app/">catalyst-2026-320.netlify.app</a></td></tr>
      <tr><td>Join the GitHub org (catafork)</td><td><a class="link" href="https://catalyst-2026-320.netlify.app/join.html">catalyst-2026-320.netlify.app/join.html</a></td></tr>
      <tr><td>Live code time board (WakaTime)</td><td><a class="link" href="/live">catalyst-2026-320.netlify.app/live</a></td></tr>
      <tr><td>My settings / disconnect WakaTime</td><td><code>/me</code> on the live board</td></tr>
      <tr><td>Idea submission site (closed) &amp; results</td><td><a class="link" href="https://catalyst-2026-ideas.netlify.app/">catalyst-2026-ideas.netlify.app</a> · <a class="link" href="https://catalyst-2026-ideas.netlify.app/results">/results</a></td></tr>
      <tr><td>Phase 1 selection report</td><td><a class="link" href="https://catalyst-2026-ideas.netlify.app/Catalyst_2026_Phase1_Selection_Report.pdf">PDF report</a></td></tr>
      <tr><td>Official Rulebook</td><td><a class="link" href="https://catalyst-2026-320.netlify.app/rulebook.pdf">rulebook.pdf</a></td></tr>
      <tr><td>WakaTime quick guide (2 pages)</td><td><a class="link" href="https://catalyst-2026-320.netlify.app/participant-guide.pdf">participant-guide.pdf</a></td></tr>
      <tr><td>This full guide</td><td><a class="link" href="/guide">/guide</a> (HTML) · <a class="link" href="/guide.pdf">/guide.pdf</a> · <a class="link" href="https://catalyst-2026-320.netlify.app/full-guide.pdf">full-guide.pdf</a></td></tr>
      <tr><td>Organiser</td><td>Ansh Bohara · +977 9714535284 · <b>catalysthackathon2026@gmail.com</b></td></tr>
      <tr><td>Web &amp; social</td><td>arnikohackclub.com/catalyst-2026 · Instagram @catalysthackathon2026</td></tr>
    </table>
    <div class="card">Put together by Arniko Hack Club for Catalyst 2026 participants. Times and details follow the 19–20 December 2026 Rulebook and organiser announcements — if anything here differs, the Rulebook and the organisers' on-site announcement win. Ask an organiser before you do anything you are unsure about.</div>
  </section>

  <div class="foot">
    Catalyst 2026 · Participant Guide · 19–20 December 2026 · Saptakoshi Party Palace, Biratnagar · Arniko Hack Club · arnikohackclub.com · +977 9714535284<br>
    Links: main board catalyst-2026-320.netlify.app · live code time /live · ideas &amp; results catalyst-2026-ideas.netlify.app · this guide /guide
  </div>
</div>
'''

HTML = f'''<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Catalyst 2026 — Participant Guide</title>
<meta name="description" content="Full Catalyst 2026 participant guide: schedule, teams, GitHub repo rules, live build board, WakaTime live code time setup, idea round results, judging, prizes, rules and contacts.">
<meta name="color-scheme" content="dark light">
<link rel="stylesheet" href="guide.css">
</head>
<body class="screen">
{BODY}
</body>
</html>
'''

def main():
    (LIVE_PUBLIC / "guide.css").write_text(CSS, encoding="utf-8")
    (LIVE_PUBLIC / "guide.html").write_text(HTML, encoding="utf-8")
    # Print-safe copy without fixed-position/screen-only pieces (CSS handles @media print)
    with tempfile.TemporaryDirectory() as td:
        h = pathlib.Path(td) / "guide.html"
        (pathlib.Path(td) / "guide.css").write_text(CSS, encoding="utf-8")
        h.write_text(HTML, encoding="utf-8")
        pdf = pathlib.Path(td) / "guide.pdf"
        subprocess.run(["chromium", "--headless=new", "--no-sandbox", "--disable-gpu",
                        "--no-pdf-header-footer", f"--print-to-pdf={pdf}", h.as_uri()],
                       check=True, capture_output=True, timeout=120)
        shutil.copy(pdf, LIVE_PUBLIC / "guide.pdf")
        shutil.copy(pdf, SITE / "full-guide.pdf")
        shutil.copy(pdf, DOWNLOADS / "Catalyst_2026_Full_Participant_Guide.pdf")
    print("guide html/css/pdf written")

if __name__ == "__main__":
    main()
