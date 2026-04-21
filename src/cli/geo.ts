/**
 * `fec-analyst geo` \u2014 geographic breakdown of a committee's donors.
 *
 * Usage:
 *   fec-analyst geo --committee-id=C00412304 --cycle=2024 [--home-state=MT]
 *   fec-analyst geo --candidate-id=S6MT00162 --cycle=2024
 *   fec-analyst geo "Tim Sheehy" --cycle=2024
 */

import { writeFile } from "node:fs/promises";
import { resolveConfig } from "../core/config.ts";
import { OpenFecClient } from "../core/openfec-client.ts";
import { openDb } from "../db/engine.ts";
import { saveBrief, upsertEntity } from "../db/repos.ts";
import { runGeoFlow } from "../skills/geo-flow.ts";

interface Flags {
  query: string | null;
  committeeId: string | null;
  candidateId: string | null;
  cycle: number | null;
  homeState: string | null;
  topZips: number | null;
  format: "md" | "json";
  write: string | null;
  noPersist: boolean;
}

function parseFlags(args: string[]): Flags {
  const getVal = (key: string): string | undefined => {
    const hit = args.find((a) => a.startsWith(`--${key}=`));
    return hit ? hit.slice(`--${key}=`.length) : undefined;
  };
  const positional = args.filter((a) => !a.startsWith("--"));
  const cycleRaw = getVal("cycle");
  const topRaw = getVal("top-zips");
  const formatRaw = (getVal("format") ?? "md").toLowerCase();
  if (formatRaw !== "md" && formatRaw !== "json") {
    throw new Error(`--format must be "md" or "json"`);
  }
  return {
    query: positional[0] ?? null,
    committeeId: getVal("committee-id")?.toUpperCase() ?? null,
    candidateId: getVal("candidate-id")?.toUpperCase() ?? null,
    cycle: cycleRaw ? Number.parseInt(cycleRaw, 10) : null,
    homeState: getVal("home-state")?.toUpperCase() ?? null,
    topZips: topRaw ? Number.parseInt(topRaw, 10) : null,
    format: formatRaw,
    write: getVal("write") ?? null,
    noPersist: args.includes("--no-persist"),
  };
}

export async function runGeoCli(args: string[]): Promise<number> {
  let flags: Flags;
  try {
    flags = parseFlags(args);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 2;
  }
  if (!flags.committeeId && !flags.candidateId && !flags.query) {
    console.error(
      `usage: fec-analyst geo [<candidate name>] [--committee-id=C00...] [--candidate-id=S...]\n` +
        `                      --cycle=YYYY [--home-state=XX] [--top-zips=N]\n` +
        `                      [--format=md|json] [--write=path] [--no-persist]`,
    );
    return 2;
  }
  const cycle = flags.cycle;
  if (!cycle) {
    console.error(`--cycle is required.`);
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

  let brief;
  try {
    brief = await runGeoFlow(client, {
      committeeId: flags.committeeId ?? undefined,
      candidateId: flags.candidateId ?? undefined,
      candidateQuery: !flags.committeeId && !flags.candidateId ? flags.query ?? undefined : undefined,
      cycle,
      homeState: flags.homeState ?? undefined,
      topZipCount: flags.topZips ?? undefined,
    });
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 1;
  }

  if (!flags.noPersist) {
    try {
      const db = await openDb({ dataDir: cfg.data_dir });
      await upsertEntity(db, {
        kind: "committee",
        id: brief.entity.id,
        display: brief.entity.display,
        fec_id: brief.entity.id,
      });
      await saveBrief(db, brief);
      await db.close();
    } catch (e) {
      console.error(`warning: failed to persist brief: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  const output = flags.format === "json" ? JSON.stringify(brief, null, 2) + "\n" : brief.markdown + "\n";
  if (flags.write) {
    await writeFile(flags.write, output);
    console.error(`wrote ${flags.write}`);
  } else {
    process.stdout.write(output);
  }
  return 0;
}
