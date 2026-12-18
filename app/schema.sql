CREATE TABLE IF NOT EXISTS teams (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  repo_slug TEXT NOT NULL UNIQUE,
  repo_full_name TEXT,
  kickoff_at TEXT,
  repo_created_at TEXT,
  repo_fork INTEGER DEFAULT 0,
  repo_parent TEXT,
  default_branch TEXT DEFAULT 'main',
  head_sha TEXT,
  head_seen_at TEXT,
  tree_sha TEXT,
  submitted_repo TEXT,
  disqualified INTEGER DEFAULT 0,
  dq_reason TEXT,
  dq_judge1 TEXT,
  dq_judge2 TEXT,
  dq_at TEXT,
  created_at TEXT
);

CREATE TABLE IF NOT EXISTS team_members (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  github_login TEXT,
  email TEXT,
  name TEXT,
  UNIQUE(team_id, github_login)
);

CREATE TABLE IF NOT EXISTS commits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  sha TEXT NOT NULL,
  author_login TEXT,
  author_email TEXT,
  author_name TEXT,
  author_date TEXT,
  committer_date TEXT,
  committer_login TEXT,
  message TEXT,
  files_changed INTEGER,
  additions INTEGER,
  deletions INTEGER,
  first_seen_at TEXT,
  UNIQUE(team_id, sha)
);

CREATE TABLE IF NOT EXISTS commit_files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  commit_id INTEGER NOT NULL REFERENCES commits(id) ON DELETE CASCADE,
  path TEXT,
  additions INTEGER,
  deletions INTEGER,
  patch TEXT
);

CREATE TABLE IF NOT EXISTS repo_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  payload TEXT,
  observed_at TEXT,
  UNIQUE(team_id, kind, payload)
);

CREATE TABLE IF NOT EXISTS checkpoints (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  key INTEGER NOT NULL,
  takes_at TEXT NOT NULL,
  taken_at TEXT,
  commit_sha TEXT,
  files INTEGER,
  lines INTEGER,
  dirs INTEGER,
  run_ok INTEGER,
  run_output TEXT,
  UNIQUE(team_id, key)
);

CREATE TABLE IF NOT EXISTS checkpoint_files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  checkpoint_id INTEGER NOT NULL REFERENCES checkpoints(id) ON DELETE CASCADE,
  path TEXT,
  sha256 TEXT,
  lines INTEGER,
  content TEXT
);

CREATE TABLE IF NOT EXISTS scores (
  team_id INTEGER PRIMARY KEY REFERENCES teams(id) ON DELETE CASCADE,
  computed_at TEXT,
  rhythm REAL, teamwork REAL, checkpoints REAL, consistency REAL, total REAL,
  detail TEXT
);

CREATE TABLE IF NOT EXISTS flags (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  rule TEXT NOT NULL,
  severity TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  evidence TEXT,
  explanation TEXT,
  status TEXT NOT NULL DEFAULT 'unresolved',
  created_at TEXT,
  updated_at TEXT,
  UNIQUE(team_id, rule, fingerprint)
);

CREATE TABLE IF NOT EXISTS flag_actions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  flag_id INTEGER NOT NULL REFERENCES flags(id) ON DELETE CASCADE,
  judge TEXT NOT NULL,
  action TEXT NOT NULL,
  at TEXT NOT NULL,
  UNIQUE(flag_id, judge, action)
);

CREATE TABLE IF NOT EXISTS admin_actions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  actor TEXT,
  action TEXT NOT NULL,
  team_id INTEGER,
  payload TEXT
);

CREATE TABLE IF NOT EXISTS http_cache (
  url TEXT PRIMARY KEY,
  etag TEXT,
  last_modified TEXT,
  body TEXT,
  fetched_at TEXT
);

CREATE TABLE IF NOT EXISTS poll_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at TEXT,
  finished_at TEXT,
  status TEXT,
  detail TEXT
);

CREATE TABLE IF NOT EXISTS kv (
  k TEXT PRIMARY KEY,
  v TEXT
);

CREATE TABLE IF NOT EXISTS repo_activity (
  team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  total INTEGER,
  open INTEGER,
  items TEXT,
  observed_at TEXT,
  PRIMARY KEY (team_id, kind)
);

CREATE TABLE IF NOT EXISTS enrollments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  github_login TEXT NOT NULL UNIQUE,
  display_name TEXT,
  team TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  detail TEXT,
  created_at TEXT,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS deductions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  points REAL NOT NULL,
  reason TEXT NOT NULL,
  judge TEXT NOT NULL,
  created_at TEXT NOT NULL
);
