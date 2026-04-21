/**
 * `fec-analyst industry` \u2014 giving pattern for an industry/employer keyword.
 *
 * Usage:
 *   fec-analyst industry --employer="GOOGLE" --cycles=2024,2022
 *   fec-analyst industry --employer="EXXON" --employer="CHEVRON" --cycles=2024
 *   fec-analyst industry --employer="PHARMACEUTICAL" --state=NJ --cycles=2022,2024
 */

import { writeFile } from "node:fs/promises";
import { resolveConfig } from "../core/config.ts";
import { OpenFecClient } from "../core/openfec-client.ts";
import { openDb } from "../db/engine.ts";
import { saveBrief, upsertEntity } from "../db/repos.ts";
import { runIndustryInfluence } from "../skills/industry-influence.ts";

interface Flags {
  employers: string[];
  cycles: number[] | null;
  state: string | null;
  maxTxns: number | null;
  format: "md" | "json";
  write: string | null;
  noPersist: boolean;
}

function parseFlags(args: string[]): Flags {
  const getVal = (key: string): string | undefined => {
    const hit = args.find((a) => a.startsWith(`--${key}=`));
    return hit ? hit.slice(`--${key}=`.length) : undefined;
  };
  const employers = args
    .filter((a) => a.startsWith("--employer="))
    .map((a) => a.slice("--employer=".length))
    .filter(Boolean);
  const cyclesRaw = getVal("cycles");
  const cycles = cyclesRaw
    ? cyclesRaw
        .split(",")
        .map((s) => Number.parseInt(s.trim(), 10))
        .filter((n) => Number.isFinite(n))
    : null;
  const maxTxnsRaw = getVal("max-txns");
  const formatRaw = (getVal("format") ?? "md").toLowerCase();
  if (formatRaw !== "md" && formatRaw !== "json") {
    throw new Error(`--format must be "md" or "json"`);
  }
  return {
    employers,
    cycles,
    state: getVal("state")?.toUpperCase() ?? null,
    maxTxns: maxTxnsRaw ? Number.parseInt(maxTxnsRaw, 10) : null,
    format: formatRaw,
    write: getVal("write") ?? null,
    noPersist: args.includes("--no-persist"),
  };
}

export async function runIndustryCli(args: string[]): Promise<number> {
  let flags: Flags;
  try {
    flags = parseFlags(args);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 2;
  }
  if (flags.employers.length === 0) {
    console.error(
      `usage: fec-analyst industry --employer="<keyword>" [--employer=...] [--state=XX]\n` +
        `                            [--cycles=YYYY,YYYY] [--max-txns=N]\n` +
        `                            [--format=md|json] [--write=path] [--no-persist]`,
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
  const cycles = flags.cycles ?? cfg.default_cycles;

  const client = new OpenFecClient({
    apiKey: cfg.resolved_openfec_key,
    cacheDir: cfg.cache_dir,
    rateLimitRps: cfg.openfec_rate_limit_rps,
  });

  let brief;
  try {
    brief = await runIndustryInfluence(client, {
      employer_keywords: flags.employers,
      cycles,
      contributor_state: flags.state ?? undefined,
      maxTxnsPerCycle: flags.maxTxns ?? undefined,
    });
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 1;
  }

  if (!flags.noPersist) {
    try {
      const db = await openDb({ dataDir: cfg.data_dir });
      await upsertEntity(db, {
        kind: "industry",
        id: brief.entity.id,
        display: brief.entity.display,
        fec_id: null,
        metadata: { employer_keywords: flags.employers, cycles },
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
