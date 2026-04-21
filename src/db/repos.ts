/**
 * Typed repository functions for fec-analyst's SQLite store.
 *
 * All cross-skill data access goes through this module. Skills import the
 * helpers they need; they never touch SQL directly. This keeps schema
 * changes localized and makes it obvious where a skill reads / writes
 * entity memory.
 */

import type { DbClient } from "./engine.ts";
import type { Brief, EntityId, EntityKind } from "../core/types.ts";

// ---------------------------------------------------------------------------
// Entities
// ---------------------------------------------------------------------------

export function entityKey(kind: EntityKind, id: string): string {
  return `${kind}:${id}`;
}

interface EntityRow {
  entity_id: string;
  kind: string;
  fec_id: string | null;
  display: string;
  metadata: string | null;
}

export interface StoredEntity extends EntityId {
  fec_id: string | null;
  metadata: Record<string, unknown>;
}

function toStoredEntity(row: EntityRow): StoredEntity {
  return {
    kind: row.kind as EntityKind,
    id: row.entity_id.slice(row.kind.length + 1),
    display: row.display,
    fec_id: row.fec_id,
    metadata: row.metadata ? (JSON.parse(row.metadata) as Record<string, unknown>) : {},
  };
}

export async function upsertEntity(
  db: DbClient,
  input: {
    kind: EntityKind;
    id: string;
    display: string;
    fec_id?: string | null;
    metadata?: Record<string, unknown>;
  },
): Promise<string> {
  const entity_id = entityKey(input.kind, input.id);
  await db.run(
    `INSERT INTO entities (entity_id, kind, fec_id, display, metadata)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(entity_id) DO UPDATE SET
       display   = excluded.display,
       fec_id    = excluded.fec_id,
       metadata  = excluded.metadata,
       last_seen = strftime('%Y-%m-%dT%H:%M:%fZ','now')`,
    [
      entity_id,
      input.kind,
      input.fec_id ?? null,
      input.display,
      input.metadata ? JSON.stringify(input.metadata) : null,
    ],
  );
  return entity_id;
}

export async function getEntity(db: DbClient, entity_id: string): Promise<StoredEntity | null> {
  const rows = await db.query<EntityRow>(
    `SELECT entity_id, kind, fec_id, display, metadata FROM entities WHERE entity_id = ?`,
    [entity_id],
  );
  return rows[0] ? toStoredEntity(rows[0]) : null;
}

// ---------------------------------------------------------------------------
// Briefs
// ---------------------------------------------------------------------------

interface BriefRow {
  brief_id: number;
  entity_id: string;
  skill: string;
  cycle: number;
  generated_at: string;
  schema_version: number;
  envelope_json: string;
  markdown: string;
}

export async function saveBrief<TData>(
  db: DbClient,
  brief: Brief<TData>,
): Promise<void> {
  const entity_id = entityKey(brief.entity.kind, brief.entity.id);
  await db.run(
    `INSERT INTO briefs (entity_id, skill, cycle, generated_at, schema_version, envelope_json, markdown)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(entity_id, skill, cycle) DO UPDATE SET
       generated_at   = excluded.generated_at,
       schema_version = excluded.schema_version,
       envelope_json  = excluded.envelope_json,
       markdown       = excluded.markdown`,
    [
      entity_id,
      brief.skill,
      brief.cycle,
      brief.generated_at,
      brief.schema_version,
      JSON.stringify(brief),
      brief.markdown,
    ],
  );
}

export async function loadLatestBrief<TData>(
  db: DbClient,
  opts: { entity_id: string; skill: string; cycle?: number },
): Promise<Brief<TData> | null> {
  const rows = opts.cycle !== undefined
    ? await db.query<BriefRow>(
        `SELECT * FROM briefs WHERE entity_id = ? AND skill = ? AND cycle = ? ORDER BY generated_at DESC LIMIT 1`,
        [opts.entity_id, opts.skill, opts.cycle],
      )
    : await db.query<BriefRow>(
        `SELECT * FROM briefs WHERE entity_id = ? AND skill = ? ORDER BY cycle DESC, generated_at DESC LIMIT 1`,
        [opts.entity_id, opts.skill],
      );
  if (!rows[0]) return null;
  return JSON.parse(rows[0].envelope_json) as Brief<TData>;
}

export async function listBriefsForEntity(
  db: DbClient,
  entity_id: string,
): Promise<
  Array<{ skill: string; cycle: number; generated_at: string; schema_version: number }>
> {
  return db.query(
    `SELECT skill, cycle, generated_at, schema_version FROM briefs WHERE entity_id = ? ORDER BY cycle DESC, generated_at DESC`,
    [entity_id],
  );
}

// ---------------------------------------------------------------------------
// Annotations
// ---------------------------------------------------------------------------

export interface Annotation {
  annotation_id: number;
  entity_id: string;
  created_at: string;
  note: string;
}

export async function addAnnotation(
  db: DbClient,
  entity_id: string,
  note: string,
): Promise<void> {
  await db.run(
    `INSERT INTO annotations (entity_id, note) VALUES (?, ?)`,
    [entity_id, note],
  );
}

export async function listAnnotations(
  db: DbClient,
  entity_id: string,
): Promise<Annotation[]> {
  return db.query<Annotation>(
    `SELECT annotation_id, entity_id, created_at, note FROM annotations WHERE entity_id = ? ORDER BY created_at ASC`,
    [entity_id],
  );
}

// ---------------------------------------------------------------------------
// Watchlist
// ---------------------------------------------------------------------------

export async function addToWatchlist(
  db: DbClient,
  entity_id: string,
  cycles: number[],
): Promise<void> {
  await db.run(
    `INSERT INTO watchlist (entity_id, cycles) VALUES (?, ?)
     ON CONFLICT(entity_id) DO UPDATE SET cycles = excluded.cycles`,
    [entity_id, JSON.stringify(cycles)],
  );
}

export async function removeFromWatchlist(
  db: DbClient,
  entity_id: string,
): Promise<void> {
  await db.run(`DELETE FROM watchlist WHERE entity_id = ?`, [entity_id]);
}

export async function listWatchlist(
  db: DbClient,
): Promise<Array<{ entity_id: string; cycles: number[]; added_at: string }>> {
  const rows = await db.query<{ entity_id: string; cycles: string; added_at: string }>(
    `SELECT entity_id, cycles, added_at FROM watchlist ORDER BY added_at ASC`,
  );
  return rows.map((r) => ({
    entity_id: r.entity_id,
    cycles: JSON.parse(r.cycles) as number[],
    added_at: r.added_at,
  }));
}
