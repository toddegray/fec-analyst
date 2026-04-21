/**
 * `fec-analyst annotate` \u2014 attach a free-text note to an entity's memory.
 *
 * Notes carry into future briefs and are surfaced by `recall`. No network
 * calls; this is pure DB write.
 *
 * Usage:
 *   fec-analyst annotate <FEC-id-or-name> "your note here"
 *   fec-analyst annotate --kind=candidate "Tester" "Lost to Sheehy by ~7 pts"
 */

import { resolveConfig } from "../core/config.ts";
import { openDb } from "../db/engine.ts";
import { addAnnotation } from "../db/repos.ts";
import type { EntityKind } from "../core/types.ts";

interface Flags {
  query: string | null;
  note: string | null;
  kind: EntityKind | null;
}

function parseFlags(args: string[]): Flags {
  const getVal = (key: string): string | undefined => {
    const hit = args.find((a) => a.startsWith(`--${key}=`));
    return hit ? hit.slice(`--${key}=`.length) : undefined;
  };
  const positional = args.filter((a) => !a.startsWith("--"));
  const kindRaw = getVal("kind");
  if (kindRaw && !["candidate", "committee", "donor", "industry", "race"].includes(kindRaw)) {
    throw new Error(`--kind must be one of candidate|committee|donor|industry|race`);
  }
  return {
    query: positional[0] ?? null,
    note: positional.slice(1).join(" ") || null,
    kind: (kindRaw as EntityKind | undefined) ?? null,
  };
}

export async function runAnnotate(args: string[]): Promise<number> {
  let flags: Flags;
  try {
    flags = parseFlags(args);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 2;
  }
  if (!flags.query || !flags.note) {
    console.error(
      `usage: fec-analyst annotate <entity> "<note>"\n` +
        `       fec-analyst annotate --kind=candidate "Tester" "your note here"`,
    );
    return 2;
  }

  const cfg = await resolveConfig().catch((e) => {
    console.error(e instanceof Error ? e.message : String(e));
    return null;
  });
  if (!cfg) return 1;

  const db = await openDb({ dataDir: cfg.data_dir });
  try {
    // Find the entity row by display match, FEC id, or full entity_id.
    const q = flags.query;
    const like = `%${q.toLowerCase()}%`;
    const rows = flags.kind
      ? await db.query<{ entity_id: string; display: string }>(
          `SELECT entity_id, display FROM entities
           WHERE kind = ? AND (lower(display) LIKE ? OR fec_id = ? OR entity_id = ?)
           ORDER BY last_seen DESC LIMIT 5`,
          [flags.kind, like, q.toUpperCase(), q],
        )
      : await db.query<{ entity_id: string; display: string }>(
          `SELECT entity_id, display FROM entities
           WHERE lower(display) LIKE ? OR fec_id = ? OR entity_id = ?
           ORDER BY last_seen DESC LIMIT 5`,
          [like, q.toUpperCase(), q],
        );
    if (rows.length === 0) {
      console.error(
        `No entities match "${q}". Run a brief first so fec-analyst has memory of it.`,
      );
      return 1;
    }
    if (rows.length > 1) {
      console.error(`Multiple entities match "${q}" \u2014 narrow with --kind or a FEC id:`);
      for (const r of rows) console.error(`  ${r.entity_id}  ${r.display}`);
      return 2;
    }
    const row = rows[0]!;
    await addAnnotation(db, row.entity_id, flags.note);
    console.error(`annotated ${row.display} (${row.entity_id})`);
    return 0;
  } finally {
    await db.close();
  }
}
