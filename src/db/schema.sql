-- fec-analyst database schema.
--
-- Forward-only migrations. Every statement is idempotent. The engine runs
-- this file on open; new tables append, existing tables are never dropped.
--
-- Design rules:
--   * entities are kind-polymorphic: candidate, committee, donor, industry, race.
--   * briefs are the durable record of every skill run; (entity_id, skill, cycle)
--     is the natural key. A re-run overwrites the previous brief for that tuple.
--   * annotations are free-text user notes per entity, carried into future briefs.
--   * watchlist is a flat list of entity_ids plus the cycles we care about.
--
-- Amounts are stored as REAL (USD dollars). FEC reports dollars, not cents;
-- precision beyond the cent isn't meaningful for campaign finance aggregates.

CREATE TABLE IF NOT EXISTS entities (
  entity_id   TEXT PRIMARY KEY,       -- "{kind}:{fec_id_or_hash}", e.g. "candidate:S2MT00012"
  kind        TEXT NOT NULL CHECK (kind IN ('candidate','committee','donor','industry','race')),
  fec_id      TEXT,                   -- nullable: donors/industries have no FEC id
  display     TEXT NOT NULL,
  metadata    TEXT,                   -- JSON blob (party, office, state, district, employer, ...)
  first_seen  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_seen   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE INDEX IF NOT EXISTS idx_entities_kind ON entities(kind);
CREATE INDEX IF NOT EXISTS idx_entities_fec_id ON entities(fec_id) WHERE fec_id IS NOT NULL;

-- Briefs: one row per (entity, skill, cycle). Storing the full envelope as
-- JSON keeps the schema stable across skill iterations while still letting us
-- index on the key dimensions.
CREATE TABLE IF NOT EXISTS briefs (
  brief_id      INTEGER PRIMARY KEY AUTOINCREMENT,
  entity_id     TEXT NOT NULL REFERENCES entities(entity_id),
  skill         TEXT NOT NULL,
  cycle         INTEGER NOT NULL,
  generated_at  TEXT NOT NULL,
  schema_version INTEGER NOT NULL,
  envelope_json TEXT NOT NULL,        -- full Brief<TData> as JSON
  markdown      TEXT NOT NULL,
  UNIQUE (entity_id, skill, cycle)
);

CREATE INDEX IF NOT EXISTS idx_briefs_entity ON briefs(entity_id);
CREATE INDEX IF NOT EXISTS idx_briefs_skill_cycle ON briefs(skill, cycle);

-- Annotations: free-text user notes per entity. Carried into future briefs
-- by the skill that composes narrative output.
CREATE TABLE IF NOT EXISTS annotations (
  annotation_id INTEGER PRIMARY KEY AUTOINCREMENT,
  entity_id     TEXT NOT NULL REFERENCES entities(entity_id),
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  note          TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_annotations_entity ON annotations(entity_id, created_at);

-- Watchlist: entities flagged for scheduled re-runs and diff detection.
CREATE TABLE IF NOT EXISTS watchlist (
  entity_id   TEXT PRIMARY KEY REFERENCES entities(entity_id),
  cycles      TEXT NOT NULL,         -- JSON array of cycle years, e.g. "[2024,2026]"
  added_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
