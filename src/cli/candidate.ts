/**
 * `fec-analyst candidate` \u2014 paste-and-go candidate brief.
 *
 * Usage:
 *   fec-analyst candidate "<name or FEC id>" [--cycle=YYYY] [--candidate-id=...]
 *                                            [--format=md|json] [--write=path]
 *                                            [--bypass-cache]
 *
 * On success, prints the brief to stdout and persists it to entity memory
 * (so a second run surfaces the diff, once cycle-diff lands).
 */

import { writeFile } from "node:fs/promises";
import { resolveConfig } from "../core/config.ts";
import { OpenFecClient } from "../core/openfec-client.ts";
import { openDb } from "../db/engine.ts";
import { saveBrief, upsertEntity } from "../db/repos.ts";
import {
  CandidateAmbiguousError,
  CandidateNotFoundError,
  runCandidateBrief,
} from "../skills/candidate-brief.ts";

interface Flags {
  query: string | null;
  cycle: number | null;
  candidateId: string | null;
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
  const formatRaw = (getVal("format") ?? "md").toLowerCase();
  if (formatRaw !== "md" && formatRaw !== "json") {
    throw new Error(`--format must be "md" or "json" (got "${formatRaw}")`);
  }
  return {
    query: positional[0] ?? null,
    cycle: cycleRaw ? Number.parseInt(cycleRaw, 10) : null,
    candidateId: getVal("candidate-id") ?? null,
    format: formatRaw,
    write: getVal("write") ?? null,
    noPersist: args.includes("--no-persist"),
  };
}

export async function runCandidateCli(args: string[]): Promise<number> {
  let flags: Flags;
  try {
    flags = parseFlags(args);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 2;
  }
  if (!flags.query && !flags.candidateId) {
    console.error(
      `usage: fec-analyst candidate "<name or FEC id>" [--cycle=YYYY] [--candidate-id=X]\n` +
        `                                 [--format=md|json] [--write=path] [--no-persist]`,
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

  const cycle = flags.cycle ?? cfg.default_cycles[0] ?? 2024;

  const client = new OpenFecClient({
    apiKey: cfg.resolved_openfec_key,
    cacheDir: cfg.cache_dir,
    rateLimitRps: cfg.openfec_rate_limit_rps,
  });

  let brief;
  try {
    brief = await runCandidateBrief(client, {
      query: flags.query ?? flags.candidateId!,
      candidateId: flags.candidateId ?? undefined,
      cycle,
    });
  } catch (e) {
    if (e instanceof CandidateAmbiguousError) {
      console.error(e.message);
      return 2;
    }
    if (e instanceof CandidateNotFoundError) {
      console.error(e.message);
      return 1;
    }
    console.error(e instanceof Error ? e.message : String(e));
    return 1;
  }

  if (!flags.noPersist) {
    try {
      const db = await openDb({ dataDir: cfg.data_dir });
      await upsertEntity(db, {
        kind: "candidate",
        id: brief.entity.id,
        display: brief.entity.display,
        fec_id: brief.entity.id,
        metadata: {
          party: brief.data.candidate.party,
          office: brief.data.candidate.office,
          state: brief.data.candidate.state,
          district: brief.data.candidate.district,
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
