/**
 * `fec-analyst ping` \u2014 sanity-check the configured OpenFEC key.
 *
 * Hits /v1/candidates/search?name=Smith&per_page=1 which is the cheapest
 * endpoint we know always returns results. On success, prints the key's
 * remaining rate budget (from api.data.gov's response headers, which
 * OpenFecClient swallows \u2014 so we issue a raw fetch here).
 */

import { resolveConfig } from "../core/config.ts";

export async function runPing(_args: string[]): Promise<number> {
  let cfg;
  try {
    cfg = await resolveConfig();
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 1;
  }

  const url = new URL("https://api.open.fec.gov/v1/candidates/search");
  url.searchParams.set("name", "Smith");
  url.searchParams.set("per_page", "1");
  url.searchParams.set("api_key", cfg.resolved_openfec_key);

  const started = Date.now();
  let res: Response;
  try {
    res = await fetch(url, {
      headers: {
        accept: "application/json",
        "user-agent": "fec-analyst (https://github.com/toddegray/fec-analyst)",
      },
    });
  } catch (e) {
    console.error(`network error reaching OpenFEC: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
  const elapsed = Date.now() - started;

  if (res.status === 403) {
    console.error("OpenFEC returned 403 \u2014 your API key is missing, invalid, or revoked.");
    console.error("Re-run `fec-analyst init --force` to set a new key.");
    return 1;
  }
  if (res.status === 429) {
    console.error("OpenFEC returned 429 \u2014 you've hit the rate limit (1000/hour per key).");
    console.error(
      `  remaining: ${res.headers.get("x-ratelimit-remaining") ?? "?"}, reset: ${res.headers.get("x-ratelimit-reset") ?? "?"}`,
    );
    return 1;
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    console.error(`OpenFEC returned ${res.status}: ${text.slice(0, 200)}`);
    return 1;
  }

  const body = (await res.json().catch(() => null)) as
    | { results?: unknown[]; pagination?: { count?: number } }
    | null;

  console.log("OpenFEC reachable.");
  console.log(`  latency:         ${elapsed}ms`);
  console.log(`  rate remaining:  ${res.headers.get("x-ratelimit-remaining") ?? "?"} / ${res.headers.get("x-ratelimit-limit") ?? "?"}`);
  console.log(`  sample match:    candidates/search name=Smith \u2192 ${body?.pagination?.count ?? 0} total results`);
  console.log("");
  console.log("You're set. Next: scaffold the candidate-brief skill (coming in v0.1).");
  return 0;
}
