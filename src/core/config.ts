/**
 * fec-analyst configuration.
 *
 * Resolution order (first match wins):
 *   1. Env var (FEC_ANALYST_API_KEY, FEC_ANALYST_CACHE_DIR, ...)
 *   2. ~/.fec-analyst/config.json (or $FEC_ANALYST_CONFIG_PATH)
 *   3. Built-in defaults
 *
 * The config file is the front door. Env vars are the escape hatch (CI,
 * headless deploys, per-run overrides). Nothing a user might plausibly want
 * to change is env-var-only.
 */

import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { mkdir } from "node:fs/promises";
import { z } from "zod";

export const DEFAULT_CONFIG_PATH = join(homedir(), ".fec-analyst", "config.json");

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

const OperatorSchema = z.object({
  name: z.string().min(1),
  email: z.string().email(),
});

const ConfigSchema = z.object({
  version: z.literal(1),
  operator: OperatorSchema,
  /** OpenFEC API key from api.data.gov. Required for any FEC API call. */
  openfec_api_key: z.string().min(10),
  /** Directory where fetched OpenFEC payloads are cached. */
  cache_dir: z.string().min(1).optional(),
  /** Directory where the SQLite file lives. */
  data_dir: z.string().min(1).optional(),
  /**
   * Max OpenFEC requests per second. api.data.gov returns
   * `x-ratelimit-limit: 60` per minute, i.e. 1 rps exactly \u2014 no headroom.
   * Default 0.8 rps (48/min) keeps a buffer for upstream latency variance
   * without materially slowing pagination-heavy skills.
   */
  openfec_rate_limit_rps: z.number().min(0.1).max(10).default(0.8),
  /**
   * Default election cycles to analyze when a skill doesn't specify. FEC
   * cycles are even years; entries are the cycle's ending year (e.g. 2024
   * covers 2023-01-01 \u2192 2024-12-31).
   */
  default_cycles: z.array(z.number().int().min(1980).max(2100)).default([2024, 2022]),
  /** Default watchlist entities (candidate IDs, committee IDs, or free-text names). */
  watchlist: z.array(z.string()).default([]),
  /**
   * Anthropic API key for LLM synthesis (narrative briefs). Optional on disk
   * \u2014 env var ANTHROPIC_API_KEY overrides, and structured-only runs work
   * without it.
   */
  anthropic_api_key: z.string().nullable().default(null),
  /** Default Anthropic model for synthesis. */
  anthropic_model: z.string().default("claude-opus-4-7"),
});

export type FecAnalystConfig = z.infer<typeof ConfigSchema>;

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

export interface ResolvedConfig extends Omit<FecAnalystConfig, "cache_dir" | "data_dir"> {
  /** Guaranteed non-null after resolution. */
  cache_dir: string;
  /** Guaranteed non-null after resolution. */
  data_dir: string;
  /** The path the config was loaded from, if any. */
  source_path: string | null;
  /** Resolved Anthropic key (env > config). May be null for structured-only commands. */
  resolved_anthropic_key: string | null;
  /** Resolved OpenFEC key (env > config). */
  resolved_openfec_key: string;
}

export function configPath(): string {
  return process.env.FEC_ANALYST_CONFIG_PATH || DEFAULT_CONFIG_PATH;
}

function defaultCacheDir(): string {
  return process.env.FEC_ANALYST_CACHE_DIR || join(homedir(), ".fec-analyst", "cache");
}

function defaultDataDir(): string {
  return process.env.FEC_ANALYST_DATA_DIR || join(homedir(), ".fec-analyst", "data");
}

export async function readConfigFile(path = configPath()): Promise<FecAnalystConfig | null> {
  const file = Bun.file(path);
  if (!(await file.exists())) return null;
  const raw = await file.json().catch(() => null);
  if (!raw) return null;
  const parsed = ConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(
      `Config file at ${path} is invalid:\n${parsed.error.issues
        .map((i) => `  - ${i.path.join(".")}: ${i.message}`)
        .join("\n")}`,
    );
  }
  return parsed.data;
}

export async function writeConfigFile(
  config: FecAnalystConfig,
  path = configPath(),
): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await Bun.write(path, JSON.stringify(config, null, 2) + "\n");
}

/**
 * Resolve the effective config, applying env-var overrides on top of the
 * persisted file. Throws with an actionable message if no OpenFEC key is
 * available \u2014 the API requires one on every call.
 */
export async function resolveConfig(): Promise<ResolvedConfig> {
  const path = configPath();
  const fileConfig = await readConfigFile(path);

  const openfecKey = process.env.FEC_ANALYST_API_KEY || fileConfig?.openfec_api_key || null;
  if (!openfecKey) {
    throw new Error(
      [
        "fec-analyst is not configured.",
        "",
        "The OpenFEC API requires a key on every request. Get one (free, instant)",
        "at https://api.open.fec.gov/developers/ \u2014 then run:",
        "",
        "  fec-analyst init",
        "",
        "Or set FEC_ANALYST_API_KEY for one-off use.",
      ].join("\n"),
    );
  }

  const merged: FecAnalystConfig = {
    version: 1,
    operator: {
      name: fileConfig?.operator.name ?? "fec-analyst",
      email: fileConfig?.operator.email ?? "unset@example.invalid",
    },
    openfec_api_key: openfecKey,
    cache_dir: process.env.FEC_ANALYST_CACHE_DIR || fileConfig?.cache_dir || defaultCacheDir(),
    data_dir: process.env.FEC_ANALYST_DATA_DIR || fileConfig?.data_dir || defaultDataDir(),
    openfec_rate_limit_rps: fileConfig?.openfec_rate_limit_rps ?? 0.8,
    default_cycles: fileConfig?.default_cycles ?? [2024, 2022],
    watchlist: fileConfig?.watchlist ?? [],
    anthropic_api_key: fileConfig?.anthropic_api_key ?? null,
    anthropic_model: fileConfig?.anthropic_model ?? "claude-opus-4-7",
  };

  const resolved_anthropic_key =
    process.env.ANTHROPIC_API_KEY || merged.anthropic_api_key || null;

  return {
    ...merged,
    cache_dir: merged.cache_dir!,
    data_dir: merged.data_dir!,
    source_path: fileConfig ? path : null,
    resolved_anthropic_key,
    resolved_openfec_key: openfecKey,
  };
}

// ---------------------------------------------------------------------------
// Pure helper: build a config object from init answers (separate from I/O
// so init can be tested without prompting real stdin).
// ---------------------------------------------------------------------------

export function buildConfig(input: {
  operator_name: string;
  operator_email: string;
  openfec_api_key: string;
  cache_dir?: string;
  data_dir?: string;
  openfec_rate_limit_rps?: number;
  default_cycles?: number[];
  watchlist?: string[];
  anthropic_api_key?: string | null;
  anthropic_model?: string;
}): FecAnalystConfig {
  return ConfigSchema.parse({
    version: 1,
    operator: {
      name: input.operator_name,
      email: input.operator_email,
    },
    openfec_api_key: input.openfec_api_key,
    cache_dir: input.cache_dir ?? defaultCacheDir(),
    data_dir: input.data_dir ?? defaultDataDir(),
    openfec_rate_limit_rps: input.openfec_rate_limit_rps ?? 1,
    default_cycles: input.default_cycles ?? [2024, 2022],
    watchlist: input.watchlist ?? [],
    anthropic_api_key: input.anthropic_api_key ?? null,
    anthropic_model: input.anthropic_model ?? "claude-opus-4-7",
  });
}
