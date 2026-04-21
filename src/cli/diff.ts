/**
 * `fec-analyst diff` \u2014 cycle-over-cycle change for a stored entity.
 *
 * Usage:
 *   fec-analyst diff <entity-query> --kind=candidate|committee
 *                    --from-cycle=YYYY --to-cycle=YYYY
 *                    [--skill=candidate-brief|committee-brief]
 *                    [--format=md|json] [--write=path]
 */

import { writeFile } from "node:fs/promises";
import { resolveConfig } from "../core/config.ts";
import { OpenFecClient } from "../core/openfec-client.ts";
import { openDb } from "../db/engine.ts";
import { saveBrief } from "../db/repos.ts";
import { runCycleDiff } from "../skills/cycle-diff.ts";
import type { EntityKind } from "../core/types.ts";

interface Flags {
  query: string | null;
  kind: EntityKind | null;
  fromCycle: number | null;
  toCycle: number | null;
  skill: string | null;
  format: "md" | "json";
  write: string | null;
}

function parseFlags(args: string[]): Flags {
  const getVal = (key: string): string | undefined => {
    const hit = args.find((a) => a.startsWith(`--${key}=`));
    return hit ? hit.slice(`--${key}=`.length) : undefined;
  };
  const positional = args.filter((a) => !a.startsWith("--"));
  const kindRaw = getVal("kind");
  if (kindRaw && !["candidate", "committee"].includes(kindRaw)) {
    throw new Error(`--kind must be one of candidate|committee for diff`);
  }
  const fromRaw = getVal("from-cycle");
  const toRaw = getVal("to-cycle");
  const formatRaw = (getVal("format") ?? "md").toLowerCase();
  if (formatRaw !== "md" && formatRaw !== "json") {
    throw new Error(`--format must be "md" or "json"`);
  }
  return {
    query: positional[0] ?? null,
    kind: (kindRaw as EntityKind | undefined) ?? null,
    fromCycle: fromRaw ? Number.parseInt(fromRaw, 10) : null,
    toCycle: toRaw ? Number.parseInt(toRaw, 10) : null,
    skill: getVal("skill") ?? null,
    format: formatRaw,
    write: getVal("write") ?? null,
  };
}

export async function runDiffCli(args: string[]): Promise<number> {
  let flags: Flags;
  try {
    flags = parseFlags(args);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 2;
  }
  if (!flags.query || !flags.kind || !flags.fromCycle || !flags.toCycle) {
    console.error(
      `usage: fec-analyst diff <FEC-id-or-name> --kind=candidate|committee \\\n` +
        `                       --from-cycle=YYYY --to-cycle=YYYY\n` +
        `                       [--skill=candidate-brief|committee-brief]\n` +
        `                       [--format=md|json] [--write=path]`,
    );
    return 2;
  }

  let cfg;
  try {
    cfg = await resolveConfig();
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 1;
  }

  const client = new OpenFecClient({
    apiKey: cfg.resolved_openfec_key,
    cacheDir: cfg.cache_dir,
    rateLimitRps: cfg.openfec_rate_limit_rps,
  });

  const db = await openDb({ dataDir: cfg.data_dir });
  try {
    // Resolve query to an FEC id. For candidate/committee, the FEC id pattern
    // is recognizable; otherwise try a DB lookup by display name first so the
    // user can pass "Tester" if they've already run a brief.
    //   Candidate IDs: [PHS]\d[A-Z]{2}\d{5}   e.g. S6MT00162, H2CA01234
    //   Committee IDs: C\d{8}                 e.g. C00412304
    let entityId = flags.query;
    const fecIdLike =
      /^[PHS]\d[A-Z]{2}\d{5}$/i.test(flags.query) ||
      /^C\d{8}$/i.test(flags.query);
    if (!fecIdLike) {
      const rows = await db.query<{ entity_id: string; fec_id: string | null }>(
        `SELECT entity_id, fec_id FROM entities WHERE kind = ? AND (lower(display) LIKE ? OR entity_id = ?)
         ORDER BY last_seen DESC LIMIT 1`,
        [flags.kind, `%${flags.query.toLowerCase()}%`, flags.query],
      );
      if (rows[0]?.fec_id) {
        entityId = rows[0].fec_id;
      } else {
        console.error(
          `Could not resolve "${flags.query}" to a ${flags.kind} FEC id. ` +
            `Run \`fec-analyst ${flags.kind} ...\` at least once first, or pass the FEC id directly.`,
        );
        return 1;
      }
    }

    const brief = await runCycleDiff(db, client, {
      entityKind: flags.kind,
      entityId: entityId.toUpperCase(),
      fromCycle: flags.fromCycle,
      toCycle: flags.toCycle,
      sourceSkill: flags.skill ?? undefined,
    });

    await saveBrief(db, brief);

    const output =
      flags.format === "json" ? JSON.stringify(brief, null, 2) + "\n" : brief.markdown + "\n";
    if (flags.write) {
      await writeFile(flags.write, output);
      console.error(`wrote ${flags.write}`);
    } else {
      process.stdout.write(output);
    }
    return 0;
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 1;
  } finally {
    await db.close();
  }
}
