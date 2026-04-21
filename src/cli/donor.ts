/**
 * `fec-analyst donor` \u2014 giving history for an individual donor.
 *
 * FEC stores donor names most reliably as "LASTNAME, FIRSTNAME" (all-caps,
 * comma-separated). Try that form first; --employer and --state narrow in
 * on a specific person when the name is common.
 */

import { writeFile } from "node:fs/promises";
import { resolveConfig } from "../core/config.ts";
import { OpenFecClient } from "../core/openfec-client.ts";
import { openDb } from "../db/engine.ts";
import { saveBrief, upsertEntity } from "../db/repos.ts";
import { runDonorProfile } from "../skills/donor-profile.ts";

interface Flags {
  name: string | null;
  employer: string | null;
  state: string | null;
  cycles: number[] | null;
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
  const positional = args.filter((a) => !a.startsWith("--"));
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
    throw new Error(`--format must be "md" or "json" (got "${formatRaw}")`);
  }
  return {
    name: getVal("name") ?? positional[0] ?? null,
    employer: getVal("employer") ?? null,
    state: getVal("state")?.toUpperCase() ?? null,
    cycles,
    maxTxns: maxTxnsRaw ? Number.parseInt(maxTxnsRaw, 10) : null,
    format: formatRaw,
    write: getVal("write") ?? null,
    noPersist: args.includes("--no-persist"),
  };
}

export async function runDonorCli(args: string[]): Promise<number> {
  let flags: Flags;
  try {
    flags = parseFlags(args);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 2;
  }
  if (!flags.name) {
    console.error(
      `usage: fec-analyst donor "<LASTNAME, FIRSTNAME>" [--employer=...] [--state=XX]\n` +
        `                         [--cycles=2024,2022] [--max-txns=500]\n` +
        `                         [--format=md|json] [--write=path] [--no-persist]`,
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
    brief = await runDonorProfile(client, {
      contributor_name: flags.name,
      contributor_employer: flags.employer ?? undefined,
      contributor_state: flags.state ?? undefined,
      cycles,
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
        kind: "donor",
        id: brief.entity.id,
        display: brief.entity.display,
        fec_id: null,
        metadata: {
          employer: flags.employer,
          state: flags.state,
          cycles,
        },
      });
      await saveBrief(db, brief);
      await db.close();
    } catch (e) {
      console.error(`warning: failed to persist brief to entity memory: ${e instanceof Error ? e.message : String(e)}`);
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
