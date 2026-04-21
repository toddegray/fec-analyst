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

const USAGE = `fec-analyst \u2014 AI political intelligence analyst

usage: fec-analyst <command> [args]

setup:
  init                                    Interactive first-run setup (writes ~/.fec-analyst/config.json)
  init --non-interactive --name=... --email=... --api-key=...
                                          Non-interactive init for CI/headless use
  config [--reveal]                       Show the current resolved configuration
  ping                                    Sanity-check the configured OpenFEC key

env (overrides the config file when set):
  FEC_ANALYST_API_KEY       OpenFEC / api.data.gov key
  FEC_ANALYST_CONFIG_PATH   override path to config.json
  FEC_ANALYST_CACHE_DIR     override OpenFEC response cache dir
  FEC_ANALYST_DATA_DIR      override SQLite data dir
  ANTHROPIC_API_KEY         Anthropic key for narrative synthesis

Skills (candidate, committee, donor, industry, race, etc.) land in v0.1.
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
    default:
      process.stderr.write(`unknown command: ${command}\n\n${USAGE}`);
      return 2;
  }
}

main(process.argv)
  .then((code) => process.exit(code))
  .catch((e) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  });
