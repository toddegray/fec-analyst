/**
 * `fec-analyst race` \u2014 side-by-side comparison of every candidate in a race.
 *
 * Usage:
 *   fec-analyst race --state=MT --office=S --cycle=2024
 *   fec-analyst race --state=CA --office=H --district=22 --cycle=2024
 *   fec-analyst race --office=P --cycle=2024              # Presidential (state irrelevant)
 */

import { writeFile } from "node:fs/promises";
import { resolveConfig } from "../core/config.ts";
import { OpenFecClient } from "../core/openfec-client.ts";
import { openDb } from "../db/engine.ts";
import { saveBrief, upsertEntity } from "../db/repos.ts";
import { runRaceComparison, type Office } from "../skills/race-comparison.ts";

interface Flags {
  state: string | null;
  office: Office | null;
  district: string | null;
  cycle: number | null;
  max: number | null;
  format: "md" | "json";
  write: string | null;
  noPersist: boolean;
}

function parseFlags(args: string[]): Flags {
  const getVal = (key: string): string | undefined => {
    const hit = args.find((a) => a.startsWith(`--${key}=`));
    return hit ? hit.slice(`--${key}=`.length) : undefined;
  };
  const officeRaw = (getVal("office") ?? "").toUpperCase();
  if (officeRaw && !["P", "S", "H"].includes(officeRaw)) {
    throw new Error(`--office must be P, S, or H`);
  }
  const cycleRaw = getVal("cycle");
  const maxRaw = getVal("max");
  const formatRaw = (getVal("format") ?? "md").toLowerCase();
  if (formatRaw !== "md" && formatRaw !== "json") {
    throw new Error(`--format must be "md" or "json"`);
  }
  return {
    state: getVal("state")?.toUpperCase() ?? null,
    office: (officeRaw as Office | "") || null,
    district: getVal("district") ?? null,
    cycle: cycleRaw ? Number.parseInt(cycleRaw, 10) : null,
    max: maxRaw ? Number.parseInt(maxRaw, 10) : null,
    format: formatRaw,
    write: getVal("write") ?? null,
    noPersist: args.includes("--no-persist"),
  };
}

export async function runRaceCli(args: string[]): Promise<number> {
  let flags: Flags;
  try {
    flags = parseFlags(args);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 2;
  }
  if (!flags.office || !flags.cycle) {
    console.error(
      `usage: fec-analyst race --office=P|S|H --cycle=YYYY [--state=XX] [--district=NN]\n` +
        `                       [--max=N] [--format=md|json] [--write=path] [--no-persist]`,
    );
    return 2;
  }
  if (flags.office !== "P" && !flags.state) {
    console.error(`--state is required for Senate and House races.`);
    return 2;
  }
  if (flags.office === "H" && !flags.district) {
    console.error(`--district is required for House races.`);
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
    const brief = await runRaceComparison(db, client, {
      state: flags.state ?? "US",
      office: flags.office,
      district: flags.district ?? undefined,
      cycle: flags.cycle,
      maxCandidates: flags.max ?? undefined,
    });

    if (!flags.noPersist) {
      await upsertEntity(db, {
        kind: "race",
        id: brief.entity.id,
        display: brief.entity.display,
        fec_id: null,
        metadata: {
          state: brief.data.race.state,
          office: brief.data.race.office,
          district: brief.data.race.district,
        },
      });
      await saveBrief(db, brief);
    }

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
