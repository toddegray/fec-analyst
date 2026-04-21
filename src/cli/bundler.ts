/**
 * `fec-analyst bundler` \u2014 employer clusters that look like bundling.
 */

import { writeFile } from "node:fs/promises";
import { resolveConfig } from "../core/config.ts";
import { OpenFecClient } from "../core/openfec-client.ts";
import { openDb } from "../db/engine.ts";
import { saveBrief, upsertEntity } from "../db/repos.ts";
import { runBundlerDetection } from "../skills/bundler-detection.ts";

interface Flags {
  query: string | null;
  committeeId: string | null;
  candidateId: string | null;
  cycle: number | null;
  top: number | null;
  perCap: number | null;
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
  const topRaw = getVal("top");
  const perCapRaw = getVal("per-employer-cap");
  const formatRaw = (getVal("format") ?? "md").toLowerCase();
  if (formatRaw !== "md" && formatRaw !== "json") {
    throw new Error(`--format must be "md" or "json"`);
  }
  return {
    query: positional[0] ?? null,
    committeeId: getVal("committee-id")?.toUpperCase() ?? null,
    candidateId: getVal("candidate-id")?.toUpperCase() ?? null,
    cycle: cycleRaw ? Number.parseInt(cycleRaw, 10) : null,
    top: topRaw ? Number.parseInt(topRaw, 10) : null,
    perCap: perCapRaw ? Number.parseInt(perCapRaw, 10) : null,
    format: formatRaw,
    write: getVal("write") ?? null,
    noPersist: args.includes("--no-persist"),
  };
}

export async function runBundlerCli(args: string[]): Promise<number> {
  let flags: Flags;
  try {
    flags = parseFlags(args);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 2;
  }
  if (!flags.cycle) {
    console.error(`--cycle is required.`);
    return 2;
  }
  if (!flags.committeeId && !flags.candidateId && !flags.query) {
    console.error(
      `usage: fec-analyst bundler [<candidate name>] [--candidate-id=S...] [--committee-id=C00...]\n` +
        `                          --cycle=YYYY [--top=N] [--per-employer-cap=N]\n` +
        `                          [--format=md|json] [--write=path] [--no-persist]`,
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

  let brief;
  try {
    brief = await runBundlerDetection(client, {
      committeeId: flags.committeeId ?? undefined,
      candidateId: flags.candidateId ?? undefined,
      candidateQuery: !flags.committeeId && !flags.candidateId ? flags.query ?? undefined : undefined,
      cycle: flags.cycle,
      topEmployerCount: flags.top ?? undefined,
      perEmployerCap: flags.perCap ?? undefined,
    });
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 1;
  }

  if (!flags.noPersist) {
    try {
      const db = await openDb({ dataDir: cfg.data_dir });
      await upsertEntity(db, {
        kind: brief.entity.kind,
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
