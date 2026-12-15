/**
 * Append-only migrations for the `jarl` namespace. Requires the knowledge `projects` table
 * (`ensureJarlSchema` applies it first).
 */
export const JARL_MIGRATIONS: readonly string[] = [
  `
  -- Numbers handed out so far: 'seq' orders messages and events together, 'job' names jobs.
  -- Kept apart from the rows, so purging a project never makes a cursor or a job id come back.
  CREATE TABLE jarl_counters (
    name TEXT PRIMARY KEY,
    value INTEGER NOT NULL
  );
  INSERT INTO jarl_counters (name, value) VALUES ('seq', 0), ('job', 0);

  CREATE TABLE jarl_jobs (
    number INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    -- The message that started it. Unique: reading a message twice never starts two jobs.
    source_seq INTEGER NOT NULL UNIQUE,
    title TEXT NOT NULL,
    request TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN (
      'working', 'needs_you', 'delivered', 'stopped', 'failed'
    )),
    phase TEXT NOT NULL,
    intake_id TEXT,
    spec_id TEXT,
    plan_id TEXT,
    execution_id TEXT,
    needs_json TEXT NOT NULL DEFAULT '[]',
    summary TEXT NOT NULL,
    -- What a restart must know about steps in flight (see JobState).
    state_json TEXT NOT NULL DEFAULT '{}',
    -- Stopped while its run was open: the run still has to be cancelled.
    cancel_pending INTEGER NOT NULL DEFAULT 0 CHECK (cancel_pending IN (0, 1)),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    finished_at TEXT
  );
  CREATE INDEX jarl_jobs_project ON jarl_jobs(project_id, created_at);
  CREATE INDEX jarl_jobs_open ON jarl_jobs(number) WHERE finished_at IS NULL;
  CREATE INDEX jarl_jobs_due ON jarl_jobs(number) WHERE finished_at IS NULL OR cancel_pending = 1;

  CREATE TABLE jarl_messages (
    seq INTEGER PRIMARY KEY,
    project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
    job_id TEXT REFERENCES jarl_jobs(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('user', 'jarl')),
    text TEXT NOT NULL,
    source TEXT,
    -- User messages: 'pending' until their reply is stored in the same transaction.
    state TEXT NOT NULL CHECK (state IN ('pending', 'done')),
    input_json TEXT NOT NULL DEFAULT '{}',
    -- What the interpreter read, and the exact change being made, so a restart repeats neither.
    intent_json TEXT,
    effect_json TEXT,
    reply_to INTEGER UNIQUE,
    -- The sender's idempotency key: a key is one message.
    key TEXT UNIQUE,
    -- Where the message stands in its job's history. A message whose job was only known once it
    -- was read stands with its reply, so a cursor between the two misses neither.
    job_seq INTEGER,
    created_at TEXT NOT NULL
  );
  CREATE INDEX jarl_messages_job ON jarl_messages(job_id, job_seq, seq);
  CREATE INDEX jarl_messages_project ON jarl_messages(project_id);
  -- Messages that match no project: deleted with any project, and after a week.
  CREATE INDEX jarl_messages_unmatched ON jarl_messages(created_at) WHERE project_id IS NULL;
  CREATE INDEX jarl_messages_pending ON jarl_messages(seq) WHERE state = 'pending';

  CREATE TABLE jarl_grants (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    granted_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    revoked_by TEXT,
    revoked_at TEXT
  );
  CREATE INDEX jarl_grants_project ON jarl_grants(project_id);
  CREATE UNIQUE INDEX jarl_grants_one ON jarl_grants(project_id) WHERE revoked_at IS NULL;

  CREATE TABLE jarl_events (
    seq INTEGER PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    job_id TEXT NOT NULL REFERENCES jarl_jobs(id) ON DELETE CASCADE,
    type TEXT NOT NULL,
    text TEXT NOT NULL,
    reason TEXT,
    confidence REAL,
    actor TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX jarl_events_job ON jarl_events(job_id, seq);
  CREATE INDEX jarl_events_project ON jarl_events(project_id);
  CREATE TRIGGER jarl_events_append_only BEFORE UPDATE ON jarl_events
  BEGIN
    SELECT RAISE(ABORT, 'jarl events are append-only');
  END;
  `,
];
