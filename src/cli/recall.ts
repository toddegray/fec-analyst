/**
 * `fec-analyst recall` \u2014 show what fec-analyst remembers about an entity.
 *
 * Reads the local entity-memory DB and lists every stored brief plus any
 * user annotations. No network calls; this is the compounding-memory view.
 *
 * Usage:
 *   fec-analyst recall <fec-id or display name>
 *   fec-analyst recall --kind=candidate <query>
 *   fec-analyst recall --skill=candidate-brief          # list everything for a skill
 *   fec-analyst recall <entity> --brief                 # print the latest brief markdown
 */

import { resolveConfig } from "../core/config.ts";
import { openDb } from "../db/engine.ts";
import type { DbClient } from "../db/engine.ts";
import {
  entityKey,
  getEntity,
  listAnnotations,
  listBriefsForEntity,
  loadLatestBrief,
} from "../db/repos.ts";
import type { EntityKind } from "../core/types.ts";

interface Flags {
  query: string | null;
  kind: EntityKind | null;
  skill: string | null;
  cycle: number | null;
  printBrief: boolean;
  format: "md" | "json";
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
  const formatRaw = (getVal("format") ?? "md").toLowerCase();
  if (formatRaw !== "md" && formatRaw !== "json") {
    throw new Error(`--format must be "md" or "json"`);
  }
  const cycleRaw = getVal("cycle");
  return {
    query: positional[0] ?? null,
    kind: (kindRaw as EntityKind | undefined) ?? null,
    skill: getVal("skill") ?? null,
    cycle: cycleRaw ? Number.parseInt(cycleRaw, 10) : null,
    printBrief: args.includes("--brief"),
    format: formatRaw,
  };
}

interface EntityRow {
  entity_id: string;
  kind: string;
  display: string;
  fec_id: string | null;
}

async function findEntityIds(db: DbClient, flags: Flags): Promise<string[]> {
  if (!flags.query && !flags.skill) {
    const rows = await db.query<EntityRow>(
      `SELECT entity_id, kind, display, fec_id FROM entities ORDER BY last_seen DESC LIMIT 50`,
    );
    return rows.map((r) => r.entity_id);
  }
  if (flags.query) {
    const q = flags.query;
    const like = `%${q.toLowerCase()}%`;
    const rows = flags.kind
      ? await db.query<EntityRow>(
          `SELECT entity_id, kind, display, fec_id FROM entities
           WHERE kind = ?
             AND (lower(display) LIKE ? OR fec_id = ? OR entity_id = ?)
           ORDER BY last_seen DESC`,
          [flags.kind, like, q.toUpperCase(), q],
        )
      : await db.query<EntityRow>(
          `SELECT entity_id, kind, display, fec_id FROM entities
           WHERE lower(display) LIKE ? OR fec_id = ? OR entity_id = ?
           ORDER BY last_seen DESC`,
          [like, q.toUpperCase(), q],
        );
    return rows.map((r) => r.entity_id);
  }
  // skill-only listing
  const rows = await db.query<{ entity_id: string }>(
    `SELECT DISTINCT entity_id FROM briefs WHERE skill = ? ORDER BY generated_at DESC`,
    [flags.skill!],
  );
  return rows.map((r) => r.entity_id);
}

export async function runRecall(args: string[]): Promise<number> {
  let flags: Flags;
  try {
    flags = parseFlags(args);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 2;
  }

  let cfg;
  try {
    cfg = await resolveConfig();
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 1;
  }

  const db = await openDb({ dataDir: cfg.data_dir });
  try {
    const ids = await findEntityIds(db, flags);
    if (ids.length === 0) {
      console.error(
        flags.query
          ? `No entities in memory match "${flags.query}".`
          : "Nothing in memory yet. Generate a brief with `fec-analyst candidate|committee|donor ...`.",
      );
      return 1;
    }

    if (flags.printBrief) {
      // Print the latest matching brief markdown (respecting --skill and --cycle).
      const id = ids[0]!;
      const skill = flags.skill ?? "candidate-brief";
      const brief = await loadLatestBrief<unknown>(db, {
        entity_id: id,
        skill,
        cycle: flags.cycle ?? undefined,
      });
      if (!brief) {
        console.error(
          `no ${skill} brief stored for ${id}${flags.cycle ? ` (cycle ${flags.cycle})` : ""}.`,
        );
        return 1;
      }
      if (flags.format === "json") {
        process.stdout.write(JSON.stringify(brief, null, 2) + "\n");
      } else {
        process.stdout.write(brief.markdown + "\n");
      }
      return 0;
    }

    if (flags.format === "json") {
      const payload: Array<Record<string, unknown>> = [];
      for (const id of ids) {
        const ent = await getEntity(db, id);
        const briefs = await listBriefsForEntity(db, id);
        const notes = await listAnnotations(db, id);
        payload.push({ entity: ent, briefs, annotations: notes });
      }
      process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
      return 0;
    }

    for (const id of ids) {
      const ent = await getEntity(db, id);
      if (!ent) continue;
      const briefs = await listBriefsForEntity(db, id);
      const notes = await listAnnotations(db, id);
      console.log(
        `${ent.display}  [${ent.kind}]${ent.fec_id ? `  (${ent.fec_id})` : ""}  \u2014 ${entityKey(ent.kind, ent.id)}`,
      );
      if (briefs.length === 0) {
        console.log("  (no stored briefs)");
      } else {
        for (const b of briefs) {
          console.log(`  \u2022 ${b.skill} cycle ${b.cycle}  schema_v${b.schema_version}  ${b.generated_at}`);
        }
      }
      if (notes.length > 0) {
        console.log("  notes:");
        for (const n of notes) {
          console.log(`    - (${n.created_at}) ${n.note}`);
        }
      }
      console.log("");
    }
    return 0;
  } finally {
    await db.close();
  }
}
