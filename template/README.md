# Catalyst 2026 — team repo

This repo was created at kickoff from the event template. Everything here is yours.
**The full rulebook is the authority:** https://catalyst-2026-320.netlify.app/rulebook.pdf

## Rules in one screen

1. **Teams are 2 to 4 people.** No solo entry; registered singles are matched into a team
   before or at the event. Your roster locks at kickoff, Sat 19 Dec 10:00. One team per person.
2. **Build in the window.** Kickoff, Sat 19 Dec 10:00 → repo freeze, Sun 20 Dec 09:00. Commits
   before kickoff or after the deadline are flagged and do not count.
3. **Your own project.** Start from this template only. No forking or cloning other repos, no
   copying another team's code, no pre-built projects. Libraries (npm, pip) and public APIs are
   allowed if you declare them.
4. **AI tools are allowed — understanding is not optional.** Declare the models, APIs and
   sponsor tools you used when you submit.
5. **Commit from your rostered GitHub account only.** Never rewrite history (no force push,
   rebase or amend of shared history), no commit bots or empty-commit farming, no secrets in
   the repo (use environment variables).
6. **Teamwork is mandatory.** Every member commits their own meaningful work. A member with
   zero commits at 23:00 is flagged; still nothing at the 06:00 dawn review can mean
   disqualification after two judges agree.
7. **Data and conduct.** Public, synthetic or authorised non-sensitive data only. No patient
   or personal data. Respect the venue, staff and other teams.

## Checkpoints and deadlines

- **Sat 19 Dec** — 08:30–09:30 arrival and opening · 09:30–10:00 briefing · **10:00 kickoff,
  roster lock** · **12:00 idea submission deadline**
- **Sat 17:00** MVP checkpoint · **23:00** midnight milestone
- **Sun 20 Dec 06:00** dawn review · **09:00** launch gate: final submission including the
  video, repo freeze · then grand defence and awards

Be present with your live project at every checkpoint. Late work is not judged; late final
submissions score zero on the launch gate.

## Running your project

Add your commands to `.catalyst.json`:

```json
{ "team_id": "team-01", "install_command": "npm ci", "build_command": "npm run build", "run_command": "npm start" }
```
