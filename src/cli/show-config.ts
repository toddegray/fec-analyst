/**
 * `fec-analyst config` \u2014 print the resolved configuration.
 *
 * Keys are masked unless --reveal is passed. Source path and env overrides
 * are surfaced so the user can tell where each value came from.
 */

import { configPath, resolveConfig } from "../core/config.ts";

function mask(value: string): string {
  if (value.length <= 8) return "***";
  return `${value.slice(0, 4)}\u2026${value.slice(-4)}`;
}

export async function runShowConfig(args: string[]): Promise<number> {
  const reveal = args.includes("--reveal");

  let resolved;
  try {
    resolved = await resolveConfig();
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 1;
  }

  const path = configPath();
  console.log(`config source: ${resolved.source_path ?? `(none \u2014 would write to ${path})`}`);
  console.log("");
  console.log(`operator:         ${resolved.operator.name} <${resolved.operator.email}>`);
  console.log(
    `openfec_api_key:  ${reveal ? resolved.resolved_openfec_key : mask(resolved.resolved_openfec_key)}` +
      (process.env.FEC_ANALYST_API_KEY ? "   (from env FEC_ANALYST_API_KEY)" : ""),
  );
  console.log(`cache_dir:        ${resolved.cache_dir}`);
  console.log(`data_dir:         ${resolved.data_dir}`);
  console.log(`rate_limit_rps:   ${resolved.openfec_rate_limit_rps}`);
  console.log(`default_cycles:   ${resolved.default_cycles.join(", ")}`);
  if (resolved.watchlist.length) {
    console.log(`watchlist:        ${resolved.watchlist.join(", ")}`);
  }
  const anthropicKey = resolved.resolved_anthropic_key;
  console.log(
    `anthropic_key:    ${
      anthropicKey ? (reveal ? anthropicKey : mask(anthropicKey)) : "(unset \u2014 narrative briefs disabled)"
    }` +
      (process.env.ANTHROPIC_API_KEY ? "   (from env ANTHROPIC_API_KEY)" : ""),
  );
  console.log(`anthropic_model:  ${resolved.anthropic_model}`);
  if (!reveal) {
    console.log("");
    console.log("(pass --reveal to show full key values)");
  }
  return 0;
}
