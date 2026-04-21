#!/usr/bin/env bun
/**
 * fec-analyst CLI entry.
 *
 * Each skill gets its own top-level command. The orchestrator (`ask`) that
 * dispatches across skills from natural language comes in v0.5.
 */

import { runInit } from "./cli/init.ts";
import { runShowConfig } from "./cli/show-config.ts";
import { runPing } from "./cli/ping.ts";
import { runCandidateCli } from "./cli/candidate.ts";
import { runCommitteeCli } from "./cli/committee.ts";
import { runDonorCli } from "./cli/donor.ts";
import { runRecall } from "./cli/recall.ts";
import { runDiffCli } from "./cli/diff.ts";
import { runRaceCli } from "./cli/race.ts";
import { runGeoCli } from "./cli/geo.ts";
import { runAnnotate } from "./cli/annotate.ts";
import { runBundlerCli } from "./cli/bundler.ts";
import { runAnomalyCli } from "./cli/anomaly.ts";
import { runDarkmoneyCli } from "./cli/darkmoney.ts";
import { runIndustryCli } from "./cli/industry.ts";
import { runAskCli } from "./cli/ask.ts";
import { runWatchCli } from "./cli/watch.ts";
import { runRenderSite } from "./cli/render-site.ts";

const USAGE = `fec-analyst \u2014 AI political intelligence analyst

usage: fec-analyst <command> [args]

setup:
  init                                    Interactive first-run setup (writes ~/.fec-analyst/config.json)
  init --non-interactive --name=... --email=... --api-key=...
                                          Non-interactive init for CI/headless use
  config [--reveal]                       Show the current resolved configuration
  ping                                    Sanity-check the configured OpenFEC key

skills:
  candidate "<name>" [--cycle=YYYY] [--candidate-id=X] [--format=md|json] [--write=path]
                                          Full candidate finance brief: topline totals,
                                          donor size mix, geographic spread, top occupations
                                          / employers. Persists to entity memory.
  committee "<name or C-id>" [--cycle=YYYY] [--committee-id=C00...] [--format=md|json] [--write=path]
                                          Committee/PAC brief: topline totals, IE, donor mix,
                                          disbursement purposes + recipients, affiliate-routing
                                          flag for hybrid super PACs.
  donor "<LASTNAME, FIRSTNAME>" [--employer=X] [--state=XX] [--cycles=YYYY,YYYY]
                                          Donor giving history across cycles: partisan split,
                                          top recipients, largest single contributions.
  race --office=P|S|H --cycle=YYYY [--state=XX] [--district=NN] [--max=N]
                                          Side-by-side finance comparison of every candidate
                                          in a race. Neutrality-by-construction: alphabetical
                                          ordering, mechanical headline, no ranking.
  geo [<candidate name>] --cycle=YYYY [--committee-id=C00...] [--candidate-id=S...] [--home-state=XX]
                                          Donor geography by zip + state for a committee or
                                          candidate. Surfaces zip concentration and in/out-of-state.
  diff <FEC-id-or-name> --kind=candidate|committee --from-cycle=YYYY --to-cycle=YYYY
                                          Cycle-over-cycle diff of a stored entity. Auto-fetches
                                          either side if missing, so the second run is free.
  bundler [<candidate name>] [--candidate-id=S...] [--committee-id=C00...] --cycle=YYYY
                                          Surface employer clusters matching the textbook bundler
                                          pattern: \u226510 distinct donors, \u226550% at near-max, \u226550% of
                                          money in a 14-day window. Ranks by heuristic score.
  anomaly [<candidate name>] [--candidate-id=S...] [--committee-id=C00...] --cycle=YYYY [--home-state=XX]
                                          Threshold-based concentration scorecard:
                                          out-of-state share, max-out share, employer HHI,
                                          top-employer share, top-occupation share, etc.
  darkmoney <committee name or id> --cycle=YYYY [--max-txns=N]
                                          For a super PAC, aggregates Schedule E IE by target
                                          candidate with support/oppose direction, top ad vendors,
                                          and monthly spend curve.
  industry --employer="<keyword>" [--employer=...] [--state=XX] [--cycles=YYYY,YYYY]
                                          Giving pattern for one or more employer keywords across
                                          cycles: partisan split, top recipients, top donors,
                                          monthly curve. Substring match on contributor_employer.

natural language:
  ask "<question>" [--verbose] [--max-iterations=N] [--stats]
                                          Natural-language dispatch: Claude picks the right skill(s)
                                          and composes a synthesis. Requires ANTHROPIC_API_KEY.

mcp:
  mcp                                     Start the fec-analyst MCP stdio server (wires every
                                          skill into Claude Code / Desktop / Cursor).

automation:
  watch [--once] [--interval-minutes=N] [--tickers=A,B,C] [--cycle=YYYY] [--quiet]
                                          Refresh every watchlist entity's brief, diff against the
                                          previously stored version, and append changes to
                                          ~/.fec-analyst/digests/YYYY-MM-DD.md.
  render-site [--out=path]                Generate a zero-dep static HTML site from stored briefs.
                                          Defaults to ~/.fec-analyst/site.

memory:
  recall [<entity>] [--kind=candidate|committee|donor|race] [--skill=...] [--cycle=YYYY] [--brief] [--format=md|json]
                                          Show stored briefs + annotations for an entity.
                                          With no args, lists the 50 most recently-seen entities.
                                          --brief prints the latest brief markdown.
  annotate <entity> "<note>" [--kind=...]
                                          Attach a free-text note to an entity. Carried into
                                          future recall output.

env (overrides the config file when set):
  FEC_ANALYST_API_KEY       OpenFEC / api.data.gov key
  FEC_ANALYST_CONFIG_PATH   override path to config.json
  FEC_ANALYST_CACHE_DIR     override OpenFEC response cache dir
  FEC_ANALYST_DATA_DIR      override SQLite data dir
  ANTHROPIC_API_KEY         Anthropic key for narrative synthesis

`;

async function main(argv: string[]): Promise<number> {
  const [, , command, ...rest] = argv;
  switch (command) {
    case undefined:
    case "-h":
    case "--help":
    case "help":
      process.stdout.write(USAGE);
      return 0;
    case "init":
      return runInit(rest);
    case "config":
      return runShowConfig(rest);
    case "ping":
      return runPing(rest);
    case "candidate":
      return runCandidateCli(rest);
    case "committee":
      return runCommitteeCli(rest);
    case "donor":
      return runDonorCli(rest);
    case "recall":
      return runRecall(rest);
    case "diff":
      return runDiffCli(rest);
    case "race":
      return runRaceCli(rest);
    case "geo":
      return runGeoCli(rest);
    case "annotate":
      return runAnnotate(rest);
    case "bundler":
      return runBundlerCli(rest);
    case "anomaly":
      return runAnomalyCli(rest);
    case "darkmoney":
      return runDarkmoneyCli(rest);
    case "industry":
      return runIndustryCli(rest);
    case "ask":
      return runAskCli(rest);
    case "mcp":
      return runMcp();
    case "watch":
      return runWatchCli(rest);
    case "render-site":
      return runRenderSite(rest);
    default:
      process.stderr.write(`unknown command: ${command}\n\n${USAGE}`);
      return 2;
  }
}

/**
 * `fec-analyst mcp` \u2014 hand off to the MCP server entry point. Run as a
 * child bun process so the server owns stdio directly and we don't mix
 * module types.
 */
async function runMcp(): Promise<number> {
  const { spawn } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const { dirname: pathDirname, join: pathJoin } = await import("node:path");
  const here = pathDirname(fileURLToPath(import.meta.url));
  const entry = pathJoin(here, "mcp", "server.ts");
  return await new Promise<number>((resolve) => {
    const child = spawn("bun", ["run", entry], { stdio: "inherit" });
    child.on("exit", (code) => resolve(code ?? 0));
  });
}

main(process.argv)
  .then((code) => process.exit(code))
  .catch((e) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  });
