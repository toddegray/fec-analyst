/**
 * `fec-analyst init` \u2014 first-run setup.
 *
 * Two modes:
 *  - interactive (default, when stdin is a TTY): prompts for each field,
 *    including walking the user through the OpenFEC key signup.
 *  - non-interactive (--non-interactive or not-a-TTY): values come from flags.
 *
 * Writes ~/.fec-analyst/config.json (or $FEC_ANALYST_CONFIG_PATH).
 *
 * The OpenFEC API key comes from api.data.gov (the shared federal API gateway).
 * Signup is free, instant, email-only, and the key is usable for OpenFEC and
 * ~100 other federal APIs.
 */

import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import {
  buildConfig,
  configPath,
  readConfigFile,
  writeConfigFile,
} from "../core/config.ts";

const OPENFEC_SIGNUP_URL = "https://api.open.fec.gov/developers/";
const API_DATA_GOV_SIGNUP_URL = "https://api.data.gov/signup/";

interface Flags {
  force: boolean;
  nonInteractive: boolean;
  name: string | undefined;
  email: string | undefined;
  apiKey: string | undefined;
  anthropicKey: string | undefined;
  watchlist: string | undefined;
  cycles: string | undefined;
}

function parseFlags(args: string[]): Flags {
  const getVal = (key: string): string | undefined => {
    const hit = args.find((a) => a.startsWith(`--${key}=`));
    return hit ? hit.slice(`--${key}=`.length) : undefined;
  };
  return {
    force: args.includes("--force"),
    nonInteractive: args.includes("--non-interactive") || !stdin.isTTY,
    name: getVal("name"),
    email: getVal("email"),
    apiKey: getVal("api-key"),
    anthropicKey: getVal("anthropic-key"),
    watchlist: getVal("watchlist"),
    cycles: getVal("cycles"),
  };
}

function parseCycles(input: string): number[] {
  return input
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const n = Number.parseInt(s, 10);
      if (!Number.isFinite(n) || n < 1980 || n > 2100) {
        throw new Error(`invalid cycle year: ${s}`);
      }
      return n;
    });
}

function maskKey(key: string): string {
  if (key.length <= 8) return "***";
  return `${key.slice(0, 4)}\u2026${key.slice(-4)}`;
}

export async function runInit(args: string[]): Promise<number> {
  const flags = parseFlags(args);
  const path = configPath();

  const existing = await readConfigFile(path).catch(() => null);
  if (existing && !flags.force) {
    console.log(`fec-analyst is already configured at ${path}.`);
    console.log(`  operator: ${existing.operator.name} <${existing.operator.email}>`);
    console.log(`  openfec_api_key: ${maskKey(existing.openfec_api_key)}`);
    console.log(`  default_cycles: ${existing.default_cycles.join(", ")}`);
    if (existing.watchlist.length) {
      console.log(`  watchlist: ${existing.watchlist.join(", ")}`);
    }
    console.log("");
    console.log("Re-run with --force to overwrite.");
    return 0;
  }

  let operator_name = flags.name || existing?.operator.name;
  let operator_email = flags.email || existing?.operator.email;
  let openfec_api_key = flags.apiKey || existing?.openfec_api_key;
  let anthropic_api_key = flags.anthropicKey ?? existing?.anthropic_api_key ?? null;
  let watchlist_in = flags.watchlist ?? (existing?.watchlist ?? []).join(",");
  let cycles_in =
    flags.cycles ?? (existing?.default_cycles ?? [2024, 2022]).join(",");

  if (flags.nonInteractive) {
    if (!operator_name || !operator_email || !openfec_api_key) {
      console.error(
        "init (non-interactive) requires --name, --email, and --api-key.",
      );
      console.error(
        'example: fec-analyst init --non-interactive --name="Todd Gray" \\',
      );
      console.error(
        '  --email="you@example.com" --api-key="$FEC_ANALYST_API_KEY"',
      );
      return 2;
    }
  } else {
    const rl = createInterface({ input: stdin, output: stdout });
    const ask = async (prompt: string, fallback?: string): Promise<string> => {
      const suffix = fallback ? ` [${fallback}]` : "";
      const answer = (await rl.question(`${prompt}${suffix}: `)).trim();
      return answer || fallback || "";
    };

    console.log("fec-analyst setup \u2014 this takes about a minute.");
    console.log("");
    console.log("You'll need an OpenFEC API key. It's free, instant, and grants");
    console.log("access to all FEC filings via api.data.gov.");
    console.log("");
    console.log(`  1. Open ${OPENFEC_SIGNUP_URL}`);
    console.log(`     (or direct: ${API_DATA_GOV_SIGNUP_URL})`);
    console.log("  2. Fill in name + email. The key appears on the next page");
    console.log("     and is also emailed to you.");
    console.log("  3. Paste it here.");
    console.log("");

    operator_name = await ask("Your name", operator_name);
    operator_email = await ask("Your contact email", operator_email);
    openfec_api_key = await ask(
      "OpenFEC API key",
      openfec_api_key ? maskKey(openfec_api_key) : undefined,
    );
    // If the user accepted the masked fallback, keep the real existing value.
    if (
      existing?.openfec_api_key &&
      openfec_api_key === maskKey(existing.openfec_api_key)
    ) {
      openfec_api_key = existing.openfec_api_key;
    }

    const anthropic_in = await ask(
      "Anthropic API key (optional, enables narrative briefs)",
      anthropic_api_key ? maskKey(anthropic_api_key) : "",
    );
    if (
      anthropic_api_key &&
      anthropic_in === maskKey(anthropic_api_key)
    ) {
      // keep existing
    } else {
      anthropic_api_key = anthropic_in || null;
    }

    cycles_in = await ask(
      "Default election cycles to analyze (comma-separated years)",
      cycles_in,
    );
    watchlist_in = await ask(
      "Watchlist (optional, comma-separated candidate/committee IDs or names)",
      watchlist_in,
    );
    rl.close();
  }

  if (!operator_name || !operator_email || !openfec_api_key) {
    console.error("error: name, email, and OpenFEC API key are all required.");
    return 2;
  }

  let default_cycles: number[];
  try {
    default_cycles = cycles_in ? parseCycles(cycles_in) : [2024, 2022];
  } catch (e) {
    console.error(`error: ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  }

  const config = buildConfig({
    operator_name,
    operator_email,
    openfec_api_key,
    anthropic_api_key,
    default_cycles,
    watchlist: watchlist_in
      ? watchlist_in.split(",").map((s) => s.trim()).filter(Boolean)
      : [],
  });

  await writeConfigFile(config, path);
  console.log("");
  console.log(`wrote ${path}`);
  console.log(`  operator: ${config.operator.name} <${config.operator.email}>`);
  console.log(`  openfec_api_key: ${maskKey(config.openfec_api_key)}`);
  console.log(`  default_cycles: ${config.default_cycles.join(", ")}`);
  if (config.watchlist.length) {
    console.log(`  watchlist: ${config.watchlist.join(", ")}`);
  }
  console.log("");
  console.log("Next: try `fec-analyst ping` to sanity-check your key.");
  return 0;
}
