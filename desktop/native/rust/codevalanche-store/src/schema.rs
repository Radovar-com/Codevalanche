//! Schema versions and forward-only migrations.
//!
//! `PRAGMA user_version` is the schema version. Each migration runs in its own
//! `BEGIN IMMEDIATE` transaction together with the `user_version` bump and a
//! row in `schema_migrations`, so a crash leaves the database at exactly one of
//! the versions, never between two. A database newer than [`LATEST_VERSION`]
//! is refused ([`StoreError::SchemaTooNew`]); there are no down-migrations.
//!
//! Rules for adding a migration: append to [`MIGRATIONS`] with the next
//! free version, never edit or reorder an existing entry (a shipped database
//! has already run it). Versions are strictly ascending but need not be dense:
//! version 3 (missions) and version 4 (text usage) were written on separate
//! branches. A migration whose version is missing from
//! `schema_migrations` is applied even when `user_version` is already past it,
//! so a database that ran 4 before 3 existed still gets 3 once it lands.

use rusqlite::{Connection, TransactionBehavior};

use crate::error::{Result, StoreError};
use crate::fsutil::now_ms;

/// `PRAGMA application_id` of every store file ("CVST"). A database carrying
/// another non-zero id is not ours and is never touched.
pub const APPLICATION_ID: i32 = 0x4356_5354;

pub(crate) struct Migration {
    pub version: u32,
    pub name: &'static str,
    pub sql: &'static str,
    /// `true` only when a build that stops BEFORE this migration can still
    /// open, read and write a database that ran it: new tables, or new
    /// columns with defaults that older code never needs to fill. Then a
    /// rollback to the previous version keeps working on the newer file
    /// (update risk 2, audit 8 Nov 2026). Renames, drops, new NOT NULL columns
    /// without a default and changed meanings are `false`.
    pub older_builds_can_open: bool,
    /// Further statements run after `sql`, one by one, in the same
    /// transaction (n10 A1: a migration that moves data is proved step by
    /// step, so an interruption after any step leaves the old file intact).
    pub steps: &'static [&'static str],
}

pub(crate) const MIGRATIONS: &[Migration] = &[
    Migration {
        version: 1,
        older_builds_can_open: false,
        steps: &[],
        name: "documents-events",
        sql: r#"
CREATE TABLE schema_migrations (
  version       INTEGER PRIMARY KEY,
  name          TEXT    NOT NULL,
  applied_at_ms INTEGER NOT NULL
);

-- Typed key-value documents, one namespace (`domain`) per product area.
-- `kind` names the body's shape and version (e.g. `settings.v1`) so a later
-- lot can upgrade bodies without guessing. `revision` backs optimistic writes.
CREATE TABLE documents (
  domain        TEXT    NOT NULL CHECK (length(domain) > 0),
  key           TEXT    NOT NULL,
  kind          TEXT    NOT NULL CHECK (length(kind) > 0),
  body          TEXT    NOT NULL CHECK (json_valid(body)),
  revision      INTEGER NOT NULL CHECK (revision >= 1),
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (domain, key)
) WITHOUT ROWID;

-- Append-only event log. `seq` is global and strictly increasing; `stream_seq`
-- is dense per stream (1, 2, 3...). Rows can never be changed or removed.
CREATE TABLE events (
  seq            INTEGER PRIMARY KEY AUTOINCREMENT,
  stream         TEXT    NOT NULL CHECK (length(stream) > 0),
  stream_seq     INTEGER NOT NULL CHECK (stream_seq >= 1),
  kind           TEXT    NOT NULL CHECK (length(kind) > 0),
  body           TEXT    NOT NULL CHECK (json_valid(body)),
  recorded_at_ms INTEGER NOT NULL,
  UNIQUE (stream, stream_seq)
);

CREATE TRIGGER events_append_only_update BEFORE UPDATE ON events
BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;

CREATE TRIGGER events_append_only_delete BEFORE DELETE ON events
BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;
"#,
    },
    Migration {
        version: 2,
        older_builds_can_open: false,
        steps: &[],
        name: "import-provenance",
        sql: r#"
-- One row per old-profile file imported: (relative path, SHA-256). Same path
-- and same hash again = nothing to do (idempotent re-runs).
CREATE TABLE import_files (
  source_path    TEXT    NOT NULL,
  content_hash   TEXT    NOT NULL,
  format         TEXT    NOT NULL,
  class          TEXT    NOT NULL,
  items          INTEGER NOT NULL,
  skipped_lines  INTEGER NOT NULL,
  imported_at_ms INTEGER NOT NULL,
  PRIMARY KEY (source_path, content_hash)
) WITHOUT ROWID;

-- Which event came from which old line (path + line content + occurrence), so
-- a grown log adds only its new lines.
CREATE TABLE import_event_origins (
  origin TEXT    PRIMARY KEY,
  seq    INTEGER NOT NULL REFERENCES events (seq)
) WITHOUT ROWID;
"#,
    },
    Migration {
        version: 3,
        older_builds_can_open: false,
        steps: &[],
        name: "missions",
        sql: r#"
-- Missions v2 (Projects): one row per project (a workspace with a coordinator
-- conversation). `settings`, `autonomy` and `data_policy` are the owner's
-- choices as JSON, each with the revision the UI sends back.
CREATE TABLE missions_projects (
  workspace_id                TEXT    PRIMARY KEY CHECK (length(workspace_id) > 0),
  tenant_id                   TEXT    NOT NULL,
  owner_id                    TEXT    NOT NULL,
  coordinator_conversation_id TEXT    NOT NULL,
  lifecycle                   TEXT    NOT NULL CHECK (lifecycle IN ('active','stopped','archived')),
  model_id                    TEXT,
  settings                    TEXT    NOT NULL CHECK (json_valid(settings)),
  settings_revision           INTEGER NOT NULL DEFAULT 0,
  autonomy                    TEXT    CHECK (autonomy IS NULL OR json_valid(autonomy)),
  autonomy_revision           INTEGER NOT NULL DEFAULT 0,
  data_policy                 TEXT    CHECK (data_policy IS NULL OR json_valid(data_policy)),
  data_policy_revision        INTEGER NOT NULL DEFAULT 0,
  coordinator_run_id          TEXT,
  revision                    INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  migrated_from               TEXT,
  created_at_ms               INTEGER NOT NULL,
  updated_at_ms               INTEGER NOT NULL
) WITHOUT ROWID;

-- One row per helper agent; its conversation is a normal conversation.
CREATE TABLE missions_agents (
  agent_id            TEXT    PRIMARY KEY CHECK (length(agent_id) > 0),
  workspace_id        TEXT    NOT NULL REFERENCES missions_projects (workspace_id),
  conversation_id     TEXT    NOT NULL,
  title               TEXT    NOT NULL,
  instructions        TEXT    NOT NULL,
  state               TEXT    NOT NULL CHECK (state IN
                        ('queued','starting','working','waiting','idle','done','failed','cancelled')),
  run_id              TEXT,
  worktree_path       TEXT,
  waiting_reason      TEXT,
  last_answer         TEXT,
  unread              INTEGER NOT NULL DEFAULT 1 CHECK (unread IN (0, 1)),
  restarts            INTEGER NOT NULL DEFAULT 0,
  nudged_at_ms        INTEGER,
  observed_seq        INTEGER NOT NULL DEFAULT 0,
  last_activity_at_ms INTEGER,
  revision            INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at_ms       INTEGER NOT NULL,
  updated_at_ms       INTEGER NOT NULL,
  UNIQUE (workspace_id, conversation_id)
) WITHOUT ROWID;
CREATE INDEX missions_agents_workspace ON missions_agents (workspace_id, created_at_ms);

-- Messages waiting for an agent (`recipient` = agent id) or the coordinator
-- (`recipient` = 'coordinator'). Delivered rows are kept as history.
CREATE TABLE missions_inbox (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id     TEXT    NOT NULL,
  recipient        TEXT    NOT NULL,
  kind             TEXT    NOT NULL,
  body             TEXT    NOT NULL,
  created_at_ms    INTEGER NOT NULL,
  delivered_at_ms  INTEGER,
  delivered_run_id TEXT
);
CREATE INDEX missions_inbox_pending ON missions_inbox (workspace_id, recipient, delivered_at_ms);

-- What the app already wrote in the coordinator chat, so a result is posted
-- once even across restarts.
CREATE TABLE missions_posts (
  post_id       TEXT    PRIMARY KEY,
  workspace_id  TEXT    NOT NULL,
  agent_id      TEXT    NOT NULL,
  run_id        TEXT,
  kind          TEXT    NOT NULL,
  message_id    TEXT    NOT NULL,
  created_at_ms INTEGER NOT NULL
) WITHOUT ROWID;

-- The tokens each coordinator or agent run reported when its turn ended
-- (the Usage view). A run's later report replaces its earlier one.
CREATE TABLE missions_usage (
  run_id             TEXT    PRIMARY KEY,
  workspace_id       TEXT    NOT NULL,
  conversation_id    TEXT    NOT NULL,
  model_id           TEXT,
  input_tokens       INTEGER,
  output_tokens      INTEGER,
  cache_read_tokens  INTEGER,
  cache_write_tokens INTEGER,
  total_tokens       INTEGER NOT NULL,
  recorded_at_ms     INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX missions_usage_workspace ON missions_usage (workspace_id);
"#,
    },
    Migration {
        version: 4,
        older_builds_can_open: false,
        steps: &[],
        name: "text-usage",
        sql: r#"
-- One row per text-model call: what the usage views show (provider, model,
-- tokens, time). Counts are NULL when the provider did not report them. No
-- prompt, no answer, no credential is ever stored here. There are no spend
-- reservations: the amounts shown are display-only.
CREATE TABLE text_usage (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  recorded_at_ms        INTEGER NOT NULL,
  provider              TEXT    NOT NULL CHECK (length(provider) > 0),
  model_id              TEXT    NOT NULL CHECK (length(model_id) > 0),
  outcome               TEXT    NOT NULL CHECK (outcome IN ('success', 'failure')),
  input_tokens          INTEGER CHECK (input_tokens IS NULL OR input_tokens >= 0),
  output_tokens         INTEGER CHECK (output_tokens IS NULL OR output_tokens >= 0),
  total_tokens          INTEGER CHECK (total_tokens IS NULL OR total_tokens >= 0),
  cache_read_tokens     INTEGER CHECK (cache_read_tokens IS NULL OR cache_read_tokens >= 0),
  cache_creation_tokens INTEGER CHECK (cache_creation_tokens IS NULL OR cache_creation_tokens >= 0),
  reasoning_tokens      INTEGER CHECK (reasoning_tokens IS NULL OR reasoning_tokens >= 0),
  usage_source          TEXT,
  latency_ms            INTEGER NOT NULL CHECK (latency_ms >= 0),
  billing_mode          TEXT,
  request_id            TEXT
);
CREATE INDEX text_usage_by_time ON text_usage (recorded_at_ms);
CREATE INDEX text_usage_by_model ON text_usage (provider, model_id, recorded_at_ms);
"#,
    },
    Migration {
        version: 5,
        older_builds_can_open: false,
        steps: &[],
        name: "missions_agent_fifo",
        sql: r#"
-- Older rows lack insertion order. Preserve their visible order on upgrade.
ALTER TABLE missions_agents ADD COLUMN creation_order INTEGER NOT NULL DEFAULT 0;
WITH ordered AS (
  SELECT agent_id, ROW_NUMBER() OVER (
    PARTITION BY workspace_id ORDER BY created_at_ms, agent_id
  ) AS position
  FROM missions_agents
)
UPDATE missions_agents
SET creation_order = (SELECT position FROM ordered WHERE ordered.agent_id = missions_agents.agent_id);
CREATE UNIQUE INDEX missions_agents_fifo ON missions_agents (workspace_id, creation_order);
"#,
    },
    Migration {
        version: 6,
        // New tables only: the public 1.1.69 (at 5) opens and writes the file
        // as before. One version for the stage (K12.4): approvals and the
        // journal of external actions together.
        older_builds_can_open: true,
        steps: &[],
        name: "missions_approvals_and_external_actions",
        sql: r#"
-- n10 S3 (K7.6-K7.8): one row per "Yes" the owner gave on a protected action.
-- `action` is the exact action the owner saw (JSON); `action_hash` its
-- SHA-256, so a lookup never trusts a near match. A row is used at most once
-- (`consumed_at_ms`), only between `granted_at_ms` and `expires_at_ms`, and
-- never after Stop on its run (`revoked_at_ms`). Rows are never deleted.
CREATE TABLE missions_approvals (
  approval_id    TEXT    PRIMARY KEY CHECK (length(approval_id) > 0),
  workspace_id   TEXT    NOT NULL,
  agent_id       TEXT    NOT NULL,
  run_id         TEXT    NOT NULL CHECK (length(run_id) > 0),
  harness        TEXT    NOT NULL,
  kind           TEXT    NOT NULL CHECK (length(kind) > 0),
  action         TEXT    NOT NULL CHECK (json_valid(action)),
  action_hash    TEXT    NOT NULL CHECK (length(action_hash) = 64),
  granted_at_ms  INTEGER NOT NULL,
  expires_at_ms  INTEGER NOT NULL CHECK (expires_at_ms > granted_at_ms),
  consumed_at_ms INTEGER,
  revoked_at_ms  INTEGER
) WITHOUT ROWID;
CREATE INDEX missions_approvals_by_run ON missions_approvals (run_id, action_hash);

-- n10 S3 (K7.9, K7.10): the journal of actions that leave the computer. The
-- row is written BEFORE the action is sent (`pending`), then becomes
-- `succeeded`, `failed` or `unknown` (the app stopped in between). A
-- `pending` or `unknown` action is never retried on its own.
CREATE TABLE missions_external_actions (
  action_id     TEXT    PRIMARY KEY CHECK (length(action_id) > 0),
  workspace_id  TEXT    NOT NULL,
  agent_id      TEXT    NOT NULL,
  run_id        TEXT    NOT NULL,
  approval_id   TEXT,
  kind          TEXT    NOT NULL CHECK (length(kind) > 0),
  target        TEXT    NOT NULL,
  action        TEXT    NOT NULL CHECK (json_valid(action)),
  action_hash   TEXT    NOT NULL CHECK (length(action_hash) = 64),
  state         TEXT    NOT NULL CHECK (state IN ('pending', 'succeeded', 'failed', 'unknown')),
  result        TEXT    CHECK (result IS NULL OR json_valid(result)),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX missions_external_actions_by_workspace ON missions_external_actions (workspace_id, created_at_ms);
CREATE INDEX missions_external_actions_by_state ON missions_external_actions (state);

-- n10 S3 (K7.5, RV1-S3 m2): the owner's "read only" mark on an agent's MCP
-- tool, per project and exact tool name. "Remove" sets `unmarked_at_ms`;
-- marking again clears it. Rows are never deleted.
CREATE TABLE missions_tool_marks (
  workspace_id   TEXT    NOT NULL CHECK (length(workspace_id) > 0),
  tool           TEXT    NOT NULL CHECK (length(tool) > 5 AND length(tool) <= 256 AND substr(tool, 1, 5) = 'mcp__'),
  marked_at_ms   INTEGER NOT NULL,
  unmarked_at_ms INTEGER,
  PRIMARY KEY (workspace_id, tool)
) WITHOUT ROWID;
"#,
    },
    Migration {
        version: 7,
        // New tables and two new columns with defaults: a build at 6 still
        // opens and writes the file; what it writes in the settings JSON is
        // reconciled at the next open of this build (K12.6).
        older_builds_can_open: true,
        steps: A1_STEPS,
        name: "missions_turn_ledger",
        sql: "",
    },
    Migration {
        version: 8,
        // n10 stage 4 (E1, E2), one version for the stage (K12.4, MIGRARI.md):
        // a new nullable column and a new table. A build at 7 still opens and
        // writes the file: it never reads the column (its rows get NULL, read
        // by this build as an older event) and never touches the table.
        older_builds_can_open: true,
        steps: &[],
        name: "missions_stage4_events_questions",
        sql: r#"
-- n10 E1 (K8.1, E1.2): the fixed type of an event for the coordinator. Its
-- priority (decide, inform, quiet) comes from that type in code, never from a
-- model. NULL: a row written before this version (read as it was then).
ALTER TABLE missions_inbox ADD COLUMN event_kind TEXT;

-- n10 E2 (E2.1-E2.5, K7.7): a question the coordinator put to the owner on a
-- card. `request_id` is the hash over the project, the coordinator turn and
-- the question (E2.2). It ends exactly once: an option chosen, dismissed by
-- the owner, or the project deleted (E2.3). Rows are never deleted. An answer
-- here is never an approval (E2.6): approvals live in missions_approvals.
CREATE TABLE missions_owner_questions (
  request_id    TEXT    PRIMARY KEY CHECK (length(request_id) = 64),
  workspace_id  TEXT    NOT NULL CHECK (length(workspace_id) > 0),
  run_id        TEXT    NOT NULL,
  question      TEXT    NOT NULL CHECK (length(question) > 0),
  options       TEXT    NOT NULL CHECK (json_valid(options) AND json_type(options) = 'array'),
  recommended   INTEGER NOT NULL CHECK (recommended >= 0),
  state         TEXT    NOT NULL CHECK (state IN ('open', 'answered', 'dismissed', 'deleted')),
  chosen        INTEGER,
  note          TEXT,
  created_at_ms INTEGER NOT NULL,
  ended_at_ms   INTEGER,
  CHECK ((state = 'open') = (ended_at_ms IS NULL)),
  CHECK ((state = 'answered') = (chosen IS NOT NULL))
) WITHOUT ROWID;
CREATE INDEX missions_owner_questions_by_workspace ON missions_owner_questions (workspace_id, state, created_at_ms);
"#,
    },
    Migration {
        // n10 stage 6, I1 + I2 (MIGRARI-REZERVARI.md: 10 is C-I1's; 8 is
        // C-3's, 9 C-D1's, integrated in that order): new tables only, so an
        // older build opens and writes the file as before.
        version: 10,
        older_builds_can_open: true,
        steps: STAGE6_STEPS,
        name: "missions_stage6",
        sql: "",
    },
    Migration {
        version: 11,
        // n10 D1 (K6.11; MIGRARI-REZERVARI.md: 9 was reserved, 10 landed
        // first, so D1 takes 11 to stay after it): three new columns on the checks, all without a
        // default and never read by older code: an older build still opens and
        // writes the file, its rows simply have no evidence.
        older_builds_can_open: true,
        steps: &[],
        name: "n10_d1_check_evidence",
        sql: r#"
ALTER TABLE missions_checks ADD COLUMN kind TEXT CHECK (kind IS NULL OR kind IN ('command','recompute','cross','read'));
ALTER TABLE missions_checks ADD COLUMN evidence_json TEXT CHECK (evidence_json IS NULL OR json_valid(evidence_json));
ALTER TABLE missions_checks ADD COLUMN stale_reason TEXT;
"#,
    },
    Migration {
        version: 12,
        // n10 I3 (MIGRARI-REZERVARI.md: 12 is C-6's port of SOL-D's I3): the
        // routines the Coordinator proposes on the owner's Da/Nu card, and the
        // scheduled runs they start. New tables only, so an older build opens
        // and writes the file as before.
        older_builds_can_open: true,
        steps: &[],
        name: "n10_i3_routines",
        sql: r#"
CREATE TABLE IF NOT EXISTS missions_routine_proposals (
  request_id   TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  proposal     TEXT NOT NULL CHECK (json_valid(proposal)),
  state        TEXT NOT NULL CHECK (state IN ('open','accepted','declined')),
  routine_id   TEXT
);
CREATE INDEX IF NOT EXISTS missions_routine_proposals_workspace ON missions_routine_proposals (workspace_id, state);
CREATE TABLE IF NOT EXISTS missions_scheduled_runs (
  run_id        TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL,
  routine_id    TEXT NOT NULL,
  delivery_id   TEXT NOT NULL UNIQUE,
  start_payload TEXT NOT NULL CHECK (json_valid(start_payload)),
  tool_payload  TEXT NOT NULL CHECK (json_valid(tool_payload))
);
"#,
    },
];

/// n10 stage 6: one step per package, each a new table (K12.4: one version
/// for the build).
pub(crate) const STAGE6_STEPS: &[&str] = &[
    // n10_i1 (I1.1, I1.4): the agents a queued agent waits for, and what each
    // one was when it started (its turn, requirement revision, candidate
    // commit and newest check), so a later change of it is noticed.
    r#"
CREATE TABLE IF NOT EXISTS missions_dependencies (
  workspace_id    TEXT    NOT NULL,
  agent_id        TEXT    NOT NULL,
  depends_on      TEXT    NOT NULL,
  position        INTEGER NOT NULL,
  created_at_ms   INTEGER NOT NULL,
  started_at_ms   INTEGER,
  turn_no         INTEGER,
  requirement_rev INTEGER,
  candidate       TEXT,
  check_id        INTEGER,
  failed_told     INTEGER NOT NULL DEFAULT 0,
  stale_told_at_ms INTEGER,
  PRIMARY KEY (agent_id, depends_on)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS missions_dependencies_by_project ON missions_dependencies (workspace_id, depends_on);
"#,
    // n10_i2 (I2.3-I2.5): the owner's budget for the project: tokens, or a
    // threshold of one plan window. It only announces (owner, 15 Nov 2026).
    r#"
CREATE TABLE IF NOT EXISTS missions_budgets (
  workspace_id    TEXT    PRIMARY KEY,
  kind            TEXT    NOT NULL CHECK (kind IN ('tokens', 'planPercent')),
  amount          INTEGER NOT NULL CHECK (amount > 0),
  plan_window     TEXT,
  since_ms        INTEGER NOT NULL,
  told_80_at_ms   INTEGER,
  told_100_at_ms  INTEGER,
  updated_at_ms   INTEGER NOT NULL
) WITHOUT ROWID;
"#,
];

/// The version of the n10 A1 migration (registry `MIGRARI.md`: 7).
pub(crate) const A1_VERSION: u32 = 7;

/// n10 A1 (K1, K2, K4.1, K12): the turn ledger, the checks, deliveries and
/// steps that lived only in the settings JSON, and the agent's requirement
/// revision. Each entry is one step of the same transaction. The old JSON is
/// copied, never moved: `settings` stays byte for byte (K12.5), so a build at
/// 6 reads it as before. History is not invented: turns from before the
/// migration get `origin = 'unknown'`, no start time, and the end the agent's
/// stored state already said.
pub(crate) const A1_STEPS: &[&str] = &[
    // 1. One row per turn of an agent's conversation, whoever started it (K1).
    r#"
CREATE TABLE missions_turns (
  workspace_id    TEXT    NOT NULL,
  agent_id        TEXT    NOT NULL,
  turn_no         INTEGER NOT NULL CHECK (turn_no >= 1),
  run_id          TEXT    NOT NULL UNIQUE CHECK (length(run_id) > 0),
  retry_of_run_id TEXT,
  origin          TEXT    NOT NULL CHECK (origin IN
                    ('coordinator','restart','harness','peer','owner','unknown')),
  requirement_rev INTEGER NOT NULL DEFAULT 1 CHECK (requirement_rev >= 1),
  started_at_ms   INTEGER,
  ended_at_ms     INTEGER,
  "end"           TEXT    CHECK ("end" IS NULL OR "end" IN ('finished','failed','interrupted','stopped')),
  answer          TEXT,
  error           TEXT,
  error_class     TEXT,
  report_json     TEXT    CHECK (report_json IS NULL OR json_valid(report_json)),
  facts_json      TEXT    NOT NULL DEFAULT '{}' CHECK (json_valid(facts_json)),
  PRIMARY KEY (workspace_id, agent_id, turn_no)
) WITHOUT ROWID;
"#,
    // 2. Every check of an agent, newest last. `stale_at_ms`: a later
    //    requirement revision made a pass stale (K4.2); the row is kept.
    r#"
CREATE TABLE missions_checks (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id    TEXT    NOT NULL,
  agent_id        TEXT    NOT NULL,
  turn_no         INTEGER,
  run_id          TEXT,
  requirement_rev INTEGER,
  outcome         TEXT    NOT NULL CHECK (outcome IN ('passed','failed','unable','passed_legacy')),
  note            TEXT,
  tests           INTEGER,
  round           INTEGER,
  at_ms           INTEGER,
  stale_at_ms     INTEGER,
  legacy_json     TEXT    CHECK (legacy_json IS NULL OR json_valid(legacy_json)),
  created_at_ms   INTEGER NOT NULL
);
CREATE INDEX missions_checks_by_agent ON missions_checks (workspace_id, agent_id, id);
"#,
    // 3. The delivery (merge) of an agent's work, newest last.
    r#"
CREATE TABLE missions_deliveries (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id    TEXT    NOT NULL,
  agent_id        TEXT    NOT NULL,
  turn_no         INTEGER,
  requirement_rev INTEGER,
  state           TEXT    NOT NULL,
  reason          TEXT,
  detail_json     TEXT    CHECK (detail_json IS NULL OR json_valid(detail_json)),
  at_ms           INTEGER,
  legacy_json     TEXT    CHECK (legacy_json IS NULL OR json_valid(legacy_json)),
  created_at_ms   INTEGER NOT NULL
);
CREATE INDEX missions_deliveries_by_agent ON missions_deliveries (workspace_id, agent_id, id);
"#,
    // 4. The coordinator's steps for an agent, in order.
    r#"
CREATE TABLE missions_steps (
  workspace_id TEXT    NOT NULL,
  agent_id     TEXT    NOT NULL,
  position     INTEGER NOT NULL CHECK (position >= 0),
  text         TEXT    NOT NULL,
  done         INTEGER NOT NULL DEFAULT 0 CHECK (done IN (0, 1)),
  PRIMARY KEY (workspace_id, agent_id, position)
) WITHOUT ROWID;
"#,
    // 5. K4.1: the requirement revision (from 1) and the expected result
    //    (NULL: the task title stands for it).
    r#"
ALTER TABLE missions_agents ADD COLUMN requirement_rev INTEGER NOT NULL DEFAULT 1 CHECK (requirement_rev >= 1);
ALTER TABLE missions_agents ADD COLUMN expected TEXT;
"#,
    // 6. One turn (turn_no 1, origin unknown) per agent that has a run. Its
    //    end is what the stored state already says; an agent still running
    //    keeps an open turn for the start-up reconciliation.
    r#"
INSERT OR IGNORE INTO missions_turns
  (workspace_id, agent_id, turn_no, run_id, origin, requirement_rev, started_at_ms, ended_at_ms, "end", answer, facts_json)
SELECT workspace_id, agent_id, 1, run_id, 'unknown', 1, NULL,
       CASE WHEN state IN ('idle','done','failed','cancelled') THEN updated_at_ms END,
       CASE state WHEN 'idle' THEN 'finished' WHEN 'done' THEN 'finished'
                  WHEN 'failed' THEN 'failed' WHEN 'cancelled' THEN 'stopped' END,
       last_answer, '{"legacy":true}'
FROM missions_agents
WHERE run_id IS NOT NULL AND length(run_id) > 0;
"#,
    // 7. The last check of each agent from the JSON. A pass stays a pass
    //    (n10-NATIV, Maintainer 15 Nov 2026: an update makes nothing "old", as in
    //    1.1.69.2); an outcome this build does not know becomes `unable`.
    //    The JSON entry is kept whole.
    r#"
INSERT INTO missions_checks
  (workspace_id, agent_id, outcome, note, tests, round, at_ms, legacy_json, created_at_ms)
SELECT p.workspace_id, c.key,
       CASE json_extract(c.value, '$.outcome')
         WHEN 'passed' THEN 'passed' WHEN 'failed' THEN 'failed' ELSE 'unable' END,
       json_extract(c.value, '$.note'), json_extract(c.value, '$.tests'),
       json_extract(c.value, '$.round'), json_extract(c.value, '$.atMs'),
       json(c.value), CAST(strftime('%s','now') AS INTEGER) * 1000
FROM missions_projects p, json_each(p.settings, '$.agentChecks') c
WHERE json_type(p.settings, '$.agentChecks') = 'object' AND c.type = 'object';
"#,
    // 8. The last merge of each agent from the JSON, as it was.
    r#"
INSERT INTO missions_deliveries
  (workspace_id, agent_id, state, reason, at_ms, legacy_json, created_at_ms)
SELECT p.workspace_id, m.key,
       COALESCE(json_extract(m.value, '$.state'), 'unknown'),
       json_extract(m.value, '$.reason'), json_extract(m.value, '$.atMs'),
       json(m.value), CAST(strftime('%s','now') AS INTEGER) * 1000
FROM missions_projects p, json_each(p.settings, '$.agentMerges') m
WHERE json_type(p.settings, '$.agentMerges') = 'object' AND m.type = 'object';
"#,
    // 9. The steps of each agent from the JSON, in their order.
    r#"
INSERT OR IGNORE INTO missions_steps (workspace_id, agent_id, position, text, done)
SELECT p.workspace_id, a.key, s.key,
       CASE s.type WHEN 'object' THEN COALESCE(json_extract(s.value, '$.text'), '') ELSE s.value END,
       CASE WHEN s.type = 'object' AND json_extract(s.value, '$.done') IN (1, 'true') THEN 1 ELSE 0 END
FROM missions_projects p, json_each(p.settings, '$.agentSteps') a, json_each(a.value) s
WHERE json_type(p.settings, '$.agentSteps') = 'object' AND a.type = 'array'
  AND s.type IN ('object', 'text');
"#,
    // n10 A3 (K8.4-K8.6, K8.11, A3.1), in the same version as the rest of
    // stage 2 (registry MIGRARI.md: 7). New tables only; nothing is copied.
    // The wake batch: the exact events and the exact request, saved before
    // the start, so a crash resends the same group and nothing else.
    r#"
CREATE TABLE IF NOT EXISTS missions_wake_batches (
  batch_id      TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL,
  event_ids     TEXT NOT NULL,
  request       TEXT NOT NULL,
  request_hash  TEXT NOT NULL,
  state         TEXT NOT NULL CHECK (state IN ('prepared', 'started', 'delivered', 'failed', 'set_aside')),
  run_id        TEXT,
  -- K8.11: the first batch its events were in; a batch that re-sends the
  -- events of a failed one inherits it, and once-only tool keys use it.
  family        TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS missions_wake_batches_open ON missions_wake_batches (workspace_id, state);
CREATE INDEX IF NOT EXISTS missions_wake_batches_run ON missions_wake_batches (run_id);
"#,
    // State the engine kept only in memory (K8.6): wake failure counters,
    // the next try, what was told once. One JSON value per key.
    r#"
CREATE TABLE IF NOT EXISTS missions_watch_state (
  workspace_id  TEXT NOT NULL,
  key           TEXT NOT NULL,
  value         TEXT NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, key)
) WITHOUT ROWID;
"#,
    // A tool call of a turn started by a wake batch (K8.11): another run of
    // the same batch gets the saved result instead of doing it again.
    r#"
CREATE TABLE IF NOT EXISTS missions_tool_calls (
  call_key      TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL,
  batch_id      TEXT NOT NULL,
  run_id        TEXT NOT NULL,
  tool          TEXT NOT NULL,
  result        TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS missions_tool_calls_age ON missions_tool_calls (created_at_ms);
"#,
    // A3.1: a card for the owner, with the events it carries (never lost).
    r#"
CREATE TABLE IF NOT EXISTS missions_owner_cards (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id  TEXT NOT NULL,
  kind          TEXT NOT NULL,
  ref           TEXT NOT NULL,
  event_ids     TEXT NOT NULL,
  resolved      INTEGER NOT NULL DEFAULT 0,
  created_at_ms INTEGER NOT NULL,
  UNIQUE (workspace_id, kind, ref)
);
"#,
    // K8.6: the settled turns of watched conversations wait here, not in a
    // queue in memory capped at 64, until the engine took each one.
    r#"
CREATE TABLE IF NOT EXISTS missions_settled_turns (
  run_id          TEXT PRIMARY KEY,
  workspace_id    TEXT NOT NULL,
  turn            TEXT NOT NULL CHECK (json_valid(turn)),
  state           TEXT NOT NULL CHECK (state IN ('queued', 'delivered')),
  created_at_ms   INTEGER NOT NULL,
  delivered_at_ms INTEGER
);
CREATE INDEX IF NOT EXISTS missions_settled_turns_queue ON missions_settled_turns (workspace_id, state, created_at_ms);
"#,
];

/// Test seam (n10 A1-20): how many steps the A1 migration has.
#[cfg(test)]
pub(crate) fn a1_migration_step_count() -> usize {
    A1_STEPS.len()
}

pub const LATEST_VERSION: u32 = MIGRATIONS[MIGRATIONS.len() - 1].version;

/// The lowest schema version a build must know to open a database this build
/// wrote: the newest migration older builds cannot open. Stored in the file
/// (`schema_compat`), so an OLDER build with this code can tell an additive
/// change it may open from one it must refuse.
pub const OLDEST_COMPATIBLE_READER: u32 = {
    let mut oldest = 0;
    let mut i = 0;
    while i < MIGRATIONS.len() {
        if !MIGRATIONS[i].older_builds_can_open && MIGRATIONS[i].version > oldest {
            oldest = MIGRATIONS[i].version;
        }
        i += 1;
    }
    oldest
};

/// Outside the numbered migrations on purpose: creating it never moves
/// `user_version`, so builds released before it (which refuse any newer
/// `user_version`) open the file exactly as before.
const COMPAT_TABLE: &str = "CREATE TABLE IF NOT EXISTS schema_compat (
  id             INTEGER PRIMARY KEY CHECK (id = 1),
  readable_by    INTEGER NOT NULL,
  schema_version INTEGER NOT NULL
)";

/// `(readable_by, schema_version)` as the last build that knew every
/// migration recorded them, if any.
pub(crate) fn recorded_compat(conn: &Connection) -> Option<(u32, u32)> {
    conn.query_row("SELECT readable_by, schema_version FROM schema_compat WHERE id = 1", [], |r| {
        Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?))
    })
    .ok()
    .and_then(|(floor, version)| Some((u32::try_from(floor).ok()?, u32::try_from(version).ok()?)))
}

/// A database newer than this build that this build may still open: the build
/// that brought the file to `version` recorded that every migration after
/// [`LATEST_VERSION`] is additive. A record written at another version (a
/// stale one, from before the file moved on) proves nothing and is refused.
pub(crate) fn newer_but_readable(conn: &Connection, version: u32) -> bool {
    version > LATEST_VERSION
        && recorded_compat(conn).is_some_and(|(floor, recorded)| recorded == version && floor <= LATEST_VERSION)
}

/// Records [`OLDEST_COMPATIBLE_READER`] when this build knows every migration
/// the file ran (never lowers what a newer build wrote).
fn record_compat(conn: &Connection) -> Result<()> {
    if user_version(conn)? > LATEST_VERSION {
        return Ok(());
    }
    let version = user_version(conn)?;
    if recorded_compat(conn) == Some((OLDEST_COMPATIBLE_READER, version)) {
        return Ok(());
    }
    conn.execute_batch(COMPAT_TABLE)?;
    conn.execute(
        "INSERT INTO schema_compat (id, readable_by, schema_version) VALUES (1, ?1, ?2)
         ON CONFLICT(id) DO UPDATE SET readable_by = excluded.readable_by, schema_version = excluded.schema_version",
        [OLDEST_COMPATIBLE_READER, version],
    )?;
    Ok(())
}

pub(crate) fn user_version(conn: &Connection) -> Result<u32> {
    let v: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    u32::try_from(v).map_err(|_| StoreError::InvalidInput(format!("user_version {v}")))
}

pub(crate) fn application_id(conn: &Connection) -> Result<i32> {
    Ok(conn.query_row("PRAGMA application_id", [], |r| r.get(0))?)
}

/// The migrations a database has run: none for a new file.
fn recorded_versions(conn: &Connection, current: u32) -> Result<Vec<u32>> {
    if current == 0 {
        return Ok(Vec::new());
    }
    let mut statement = conn.prepare("SELECT version FROM schema_migrations ORDER BY version")?;
    let rows = statement.query_map([], |row| row.get::<_, u32>(0))?;
    Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
}

/// The versions of every migration this build knows, ascending.
pub fn migration_versions() -> Vec<u32> {
    MIGRATIONS.iter().map(|m| m.version).collect()
}

/// Backup points (K12.2, K12.8). A point `p` is a schema version: before the
/// first migration numbered above `p` runs on an existing database, the store
/// takes a copy of the whole file next to it ([`crate::pre_migration`]) and
/// does not migrate past `p` without one. `5` is the last version shipped
/// before the n10 mandate, so its first migration is copied before. `6` is
/// A1's (registry point 6, K12.8): the A1 migration (7) moves data, so a file
/// already at 6 is copied again before it. `7`: a copy before the tables of
/// stage 4 (n10 E1/E2, migration 8) and stage 6 (migration 10) (MIGRARI.md: a
/// copy of the current version before every increase). A file entering at 5
/// is copied once, at 5, which covers all. Ascending; never remove or lower an entry.
pub(crate) const PRE_MIGRATION_BACKUP_POINTS: &[u32] = &[5, 6, 7];

/// The backup points in force (tests may move them, see `pre_migration::faults`).
pub(crate) fn backup_points() -> Vec<u32> {
    #[cfg(test)]
    if let Some(points) = crate::pre_migration::faults::points_override() {
        return points;
    }
    PRE_MIGRATION_BACKUP_POINTS.to_vec()
}

#[cfg(test)]
/// The migrations of stage 1 of the mandate: after the first backup point and
/// up to the second one, if any. A1a.5: these may only add.
pub(crate) fn stage_one_migrations() -> &'static [Migration] {
    let first = PRE_MIGRATION_BACKUP_POINTS[0];
    let next = PRE_MIGRATION_BACKUP_POINTS
        .get(1)
        .copied()
        .unwrap_or(u32::MAX);
    let start = MIGRATIONS
        .iter()
        .position(|m| m.version > first)
        .unwrap_or(MIGRATIONS.len());
    let end = MIGRATIONS
        .iter()
        .position(|m| m.version > next)
        .unwrap_or(MIGRATIONS.len());
    &MIGRATIONS[start..end.max(start)]
}

/// Versions this build knows that the database has not run yet, ascending.
pub(crate) fn pending_versions(conn: &Connection) -> Result<Vec<u32>> {
    let recorded = recorded_versions(conn, user_version(conn)?)?;
    Ok(MIGRATIONS
        .iter()
        .map(|m| m.version)
        .filter(|v| !recorded.contains(v))
        .collect())
}

/// Versions the database has run (from `schema_migrations`).
pub(crate) fn recorded(conn: &Connection) -> Result<Vec<u32>> {
    recorded_versions(conn, user_version(conn)?)
}

/// Applies every pending migration. Returns the versions applied, in order.
pub(crate) fn migrate(conn: &mut Connection) -> Result<Vec<u32>> {
    migrate_through(conn, None)
}

/// Applies the pending migrations numbered up to `limit` (all when `None`).
/// A held migration (no pre-migration copy) stops at its backup point.
pub(crate) fn migrate_through(conn: &mut Connection, limit: Option<u32>) -> Result<Vec<u32>> {
    let current = user_version(conn)?;
    if current > LATEST_VERSION && !newer_but_readable(conn, current) {
        return Err(StoreError::SchemaTooNew {
            found: current,
            supported: LATEST_VERSION,
        });
    }
    let applied = apply(conn, MIGRATIONS, limit, None)?;
    record_compat(conn)?;
    Ok(applied)
}

/// A step observer of the A1 migration: called with 0 inside its
/// transaction before its first step, then with the number of each step
/// done. An error aborts the transaction (test seam, n10 A1-20/21).
pub(crate) type A1Observer<'a> = &'a mut dyn FnMut(usize) -> Result<()>;

/// [`migrate_through`] with an observer on the A1 migration's steps.
pub(crate) fn migrate_through_with_a1_observer(
    conn: &mut Connection,
    limit: Option<u32>,
    observer: A1Observer<'_>,
) -> Result<Vec<u32>> {
    let current = user_version(conn)?;
    if current > LATEST_VERSION && !newer_but_readable(conn, current) {
        return Err(StoreError::SchemaTooNew {
            found: current,
            supported: LATEST_VERSION,
        });
    }
    let applied = apply(conn, MIGRATIONS, limit, Some(observer))?;
    record_compat(conn)?;
    Ok(applied)
}

/// Test-only: runs `migrations` (not this build's list) on `conn`, the same
/// way a real migration runs. A1a.5 checks candidate migrations with it.
#[cfg(test)]
pub(crate) fn apply_migrations(
    conn: &mut Connection,
    migrations: &[Migration],
) -> Result<Vec<u32>> {
    apply(conn, migrations, None, None)
}

fn apply(
    conn: &mut Connection,
    migrations: &[Migration],
    limit: Option<u32>,
    mut observer: Option<A1Observer<'_>>,
) -> Result<Vec<u32>> {
    let current = user_version(conn)?;
    let recorded = recorded_versions(conn, current)?;
    let mut applied = Vec::new();
    for m in migrations
        .iter()
        .filter(|m| !recorded.contains(&m.version) && limit.is_none_or(|l| m.version <= l))
    {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        // Re-read inside the write lock: another opener may have migrated
        // between our read and the lock.
        if recorded_versions(&tx, user_version(&tx)?)?.contains(&m.version) {
            continue;
        }
        tx.execute_batch(m.sql)?;
        let observed = m.version == A1_VERSION;
        if observed {
            if let Some(observe) = observer.as_mut() {
                observe(0)?;
            }
        }
        for (i, step) in m.steps.iter().enumerate() {
            tx.execute_batch(step)?;
            if observed {
                if let Some(observe) = observer.as_mut() {
                    observe(i + 1)?;
                }
            }
        }
        tx.execute(
            "INSERT INTO schema_migrations (version, name, applied_at_ms) VALUES (?1, ?2, ?3)",
            rusqlite::params![m.version, m.name, now_ms()],
        )?;
        let top = user_version(&tx)?.max(m.version);
        tx.execute_batch(&format!(
            "PRAGMA user_version = {}; PRAGMA application_id = {};",
            top, APPLICATION_ID
        ))?;
        tx.commit()?;
        applied.push(m.version);
    }
    Ok(applied)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versions_are_unique_and_ascending() {
        for pair in MIGRATIONS.windows(2) {
            assert!(
                pair[0].version < pair[1].version,
                "migration {} out of order",
                pair[1].name
            );
        }
        assert_eq!(MIGRATIONS[0].version, 1);
    }
}
