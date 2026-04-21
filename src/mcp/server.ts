#!/usr/bin/env bun
/**
 * fec-analyst MCP server.
 *
 * Wraps every skill + memory operation as an MCP tool so Claude Code,
 * Claude Desktop, Cursor, or any MCP-speaking client can drive fec-analyst
 * from natural language.
 *
 * Transport: stdio. Each tool returns the skill's rendered markdown as a
 * text content block; structured payloads come back as a second content
 * block with JSON. Clients that only render the first block still get a
 * readable brief.
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type Tool,
  type CallToolResult,
} from "@modelcontextprotocol/sdk/types.js";

import { resolveConfig, type ResolvedConfig } from "../core/config.ts";
import { OpenFecClient } from "../core/openfec-client.ts";
import { openDb, type DbClient } from "../db/engine.ts";
import {
  addAnnotation,
  entityKey,
  getEntity,
  listAnnotations,
  listBriefsForEntity,
  loadLatestBrief,
  saveBrief,
  upsertEntity,
} from "../db/repos.ts";

import { runCandidateBrief } from "../skills/candidate-brief.ts";
import { runCommitteeBrief } from "../skills/committee-brief.ts";
import { runDonorProfile } from "../skills/donor-profile.ts";
import { runRaceComparison } from "../skills/race-comparison.ts";
import { runGeoFlow } from "../skills/geo-flow.ts";
import { runCycleDiff } from "../skills/cycle-diff.ts";
import { runBundlerDetection } from "../skills/bundler-detection.ts";
import { runAnomalyScan } from "../skills/anomaly-scan.ts";
import { runDarkMoneyTrace } from "../skills/dark-money-trace.ts";
import { runIndustryInfluence } from "../skills/industry-influence.ts";
import type { Brief, EntityKind } from "../core/types.ts";

// ---------------------------------------------------------------------------
// Lazy singletons. The client + db open on first tool call so `mcp` startup
// stays fast when a consumer just wants the tool list.
// ---------------------------------------------------------------------------

let cachedCfg: ResolvedConfig | null = null;
let cachedClient: OpenFecClient | null = null;
let cachedDb: DbClient | null = null;

async function ensureCfg(): Promise<ResolvedConfig> {
  if (!cachedCfg) cachedCfg = await resolveConfig();
  return cachedCfg;
}
async function ensureClient(): Promise<OpenFecClient> {
  if (!cachedClient) {
    const cfg = await ensureCfg();
    cachedClient = new OpenFecClient({
      apiKey: cfg.resolved_openfec_key,
      cacheDir: cfg.cache_dir,
      rateLimitRps: cfg.openfec_rate_limit_rps,
    });
  }
  return cachedClient;
}
async function ensureDb(): Promise<DbClient> {
  if (!cachedDb) {
    const cfg = await ensureCfg();
    cachedDb = await openDb({ dataDir: cfg.data_dir });
  }
  return cachedDb;
}

// ---------------------------------------------------------------------------
// Persist-and-envelope helper. Every skill returns a Brief; we save it to the
// entity-memory DB (so subsequent diff / recall calls work) and return the
// markdown + structured data to the MCP client.
// ---------------------------------------------------------------------------

async function shipBrief<T>(brief: Brief<T>): Promise<CallToolResult> {
  try {
    const db = await ensureDb();
    await upsertEntity(db, {
      kind: brief.entity.kind,
      id: brief.entity.id,
      display: brief.entity.display,
      fec_id:
        brief.entity.kind === "donor" || brief.entity.kind === "industry" || brief.entity.kind === "race"
          ? null
          : brief.entity.id,
    });
    await saveBrief(db, brief);
  } catch {
    // Persistence is best-effort on the MCP surface; we never fail a tool
    // call because the local DB had a hiccup.
  }
  return {
    content: [
      { type: "text", text: brief.markdown },
      {
        type: "text",
        text:
          "```json\n" +
          JSON.stringify(
            {
              skill: brief.skill,
              schema_version: brief.schema_version,
              entity: brief.entity,
              cycle: brief.cycle,
              generated_at: brief.generated_at,
              data: brief.data,
              citations: brief.citations,
            },
            null,
            2,
          ) +
          "\n```",
      },
    ],
  };
}

function errorResult(message: string): CallToolResult {
  return { content: [{ type: "text", text: `error: ${message}` }], isError: true };
}

// ---------------------------------------------------------------------------
// Tool definitions. Input schemas mirror the CLI \u2014 everything a user
// might want to override via `fec-analyst <skill>` is settable here.
// ---------------------------------------------------------------------------

const TOOLS: Tool[] = [
  {
    name: "candidate_brief",
    description:
      "Full candidate finance brief for a single cycle: topline totals, donor size mix, geographic spread, top occupations/employers. Persists to local entity memory.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Candidate name (e.g. \"Jon Tester\"). Ignored if candidate_id is set." },
        candidate_id: { type: "string", description: "FEC candidate id, e.g. S6MT00162." },
        cycle: { type: "integer", description: "Election cycle year, e.g. 2024. Required." },
      },
      required: ["cycle"],
    },
  },
  {
    name: "committee_brief",
    description:
      "Committee / PAC brief: topline totals, IE, donor mix, disbursement purposes + recipients. Surfaces the hybrid-super-PAC affiliate-routing flag when applicable.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Committee name or FEC id. Ignored if committee_id is set." },
        committee_id: { type: "string", description: "FEC committee id (C########)." },
        cycle: { type: "integer" },
      },
      required: ["cycle"],
    },
  },
  {
    name: "donor_profile",
    description:
      "Giving history for an individual donor across cycles. Pagination capped per cycle. Surfaces identity-variant warning when multiple (city, employer, occupation) tuples match.",
    inputSchema: {
      type: "object",
      properties: {
        contributor_name: {
          type: "string",
          description: "FEC stores most donor names as \"LASTNAME, FIRSTNAME\" all-caps; that form matches best.",
        },
        contributor_employer: { type: "string", description: "Optional employer substring filter." },
        contributor_state: { type: "string", description: "Optional 2-letter state filter." },
        cycles: { type: "array", items: { type: "integer" }, description: "Election cycles, e.g. [2024, 2022]." },
        max_txns_per_cycle: { type: "integer", description: "Per-cycle transaction cap (default 500)." },
      },
      required: ["contributor_name", "cycles"],
    },
  },
  {
    name: "race_comparison",
    description:
      "Side-by-side finance comparison of every candidate on the ballot in a race. Neutrality-by-construction: alphabetical order, mechanical headline.",
    inputSchema: {
      type: "object",
      properties: {
        state: { type: "string", description: "Two-letter state code. Required for S and H; \"US\" for P." },
        office: { type: "string", enum: ["P", "S", "H"] },
        district: { type: "string", description: "District number for House races." },
        cycle: { type: "integer" },
        max_candidates: { type: "integer", description: "Max candidates to fetch briefs for (default 30)." },
      },
      required: ["office", "cycle"],
    },
  },
  {
    name: "geo_flow",
    description: "Donor geography by zip + state for a committee or candidate. Top-zip concentration and in/out-of-state ratio.",
    inputSchema: {
      type: "object",
      properties: {
        committee_id: { type: "string" },
        candidate_id: { type: "string" },
        candidate_query: { type: "string", description: "Resolve a candidate by name; ignored if ids are given." },
        home_state: { type: "string" },
        cycle: { type: "integer" },
        top_zip_count: { type: "integer" },
      },
      required: ["cycle"],
    },
  },
  {
    name: "cycle_diff",
    description: "Cycle-over-cycle diff of a stored candidate or committee. Auto-fetches either side if missing from memory.",
    inputSchema: {
      type: "object",
      properties: {
        entity_kind: { type: "string", enum: ["candidate", "committee"] },
        entity_id: { type: "string", description: "FEC id (candidate or committee)." },
        from_cycle: { type: "integer" },
        to_cycle: { type: "integer" },
        source_skill: { type: "string", description: "Override the source brief type (candidate-brief | committee-brief)." },
      },
      required: ["entity_kind", "entity_id", "from_cycle", "to_cycle"],
    },
  },
  {
    name: "bundler_detection",
    description:
      "Surface employer clusters matching the textbook bundler pattern (\u226510 donors, \u226550% near-max, \u226550% of money in a 14-day window) for a candidate or committee.",
    inputSchema: {
      type: "object",
      properties: {
        committee_id: { type: "string" },
        candidate_id: { type: "string" },
        candidate_query: { type: "string" },
        cycle: { type: "integer" },
        top_employer_count: { type: "integer", description: "Employers to deep-dive (default 10)." },
        per_employer_cap: { type: "integer", description: "Per-employer contribution fetch cap (default 300)." },
      },
      required: ["cycle"],
    },
  },
  {
    name: "anomaly_scan",
    description:
      "Threshold-based concentration/clustering scorecard for a committee: out-of-state share, max-out share, employer HHI, top-employer/occupation share.",
    inputSchema: {
      type: "object",
      properties: {
        committee_id: { type: "string" },
        candidate_id: { type: "string" },
        candidate_query: { type: "string" },
        cycle: { type: "integer" },
        home_state: { type: "string" },
      },
      required: ["cycle"],
    },
  },
  {
    name: "dark_money_trace",
    description:
      "For a super PAC, aggregate Schedule E IE by target candidate with support/oppose direction, top ad vendors, and monthly spend curve.",
    inputSchema: {
      type: "object",
      properties: {
        committee_id: { type: "string" },
        query: { type: "string", description: "Committee name; ignored if committee_id is set." },
        cycle: { type: "integer" },
        max_txns: { type: "integer", description: "Max IE transactions to fetch (default 3000)." },
      },
      required: ["cycle"],
    },
  },
  {
    name: "industry_influence",
    description:
      "Giving pattern for one or more employer keywords across cycles: partisan split, top recipients, top donors, monthly curve.",
    inputSchema: {
      type: "object",
      properties: {
        employer_keywords: { type: "array", items: { type: "string" }, description: "Substring matches on contributor_employer." },
        cycles: { type: "array", items: { type: "integer" } },
        contributor_state: { type: "string" },
        max_txns_per_cycle: { type: "integer" },
      },
      required: ["employer_keywords", "cycles"],
    },
  },
  {
    name: "recall_entity",
    description:
      "Read-only: list stored briefs and annotations for an entity. Supports name / FEC id / entity_id queries. No network calls.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Entity name or FEC id or full entity_id." },
        kind: { type: "string", enum: ["candidate", "committee", "donor", "industry", "race"] },
        skill: { type: "string", description: "Optional skill filter to match only briefs from a given skill." },
        cycle: { type: "integer" },
        print_brief: { type: "boolean", description: "If true, return the latest brief markdown instead of a summary." },
      },
    },
  },
  {
    name: "annotate_entity",
    description: "Write a free-text note to an entity's memory. Notes surface on every subsequent recall_entity call.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Entity name or FEC id." },
        kind: { type: "string", enum: ["candidate", "committee", "donor", "industry", "race"] },
        note: { type: "string" },
      },
      required: ["query", "note"],
    },
  },
  {
    name: "resolve_config",
    description: "Return the resolved fec-analyst configuration (keys masked).",
    inputSchema: { type: "object", properties: {} },
  },
];

// ---------------------------------------------------------------------------
// Tool dispatcher. Each tool's handler receives the validated args and
// returns a CallToolResult. We keep the surface narrow: every skill already
// throws with a user-readable message on bad input or upstream errors, and
// we wrap those into an isError result rather than letting the protocol
// layer see the exception.
// ---------------------------------------------------------------------------

async function dispatch(name: string, args: Record<string, unknown>): Promise<CallToolResult> {
  try {
    switch (name) {
      case "candidate_brief": {
        const client = await ensureClient();
        const brief = await runCandidateBrief(client, {
          query: (args.query as string) ?? ((args.candidate_id as string) ?? ""),
          candidateId: (args.candidate_id as string) ?? undefined,
          cycle: Number(args.cycle),
        });
        return shipBrief(brief);
      }
      case "committee_brief": {
        const client = await ensureClient();
        const brief = await runCommitteeBrief(client, {
          query: (args.query as string) ?? ((args.committee_id as string) ?? ""),
          committeeId: (args.committee_id as string) ?? undefined,
          cycle: Number(args.cycle),
        });
        return shipBrief(brief);
      }
      case "donor_profile": {
        const client = await ensureClient();
        const cycles = Array.isArray(args.cycles) ? (args.cycles as number[]) : [];
        const brief = await runDonorProfile(client, {
          contributor_name: String(args.contributor_name ?? ""),
          contributor_employer: (args.contributor_employer as string) ?? undefined,
          contributor_state: (args.contributor_state as string) ?? undefined,
          cycles,
          maxTxnsPerCycle: (args.max_txns_per_cycle as number) ?? undefined,
        });
        return shipBrief(brief);
      }
      case "race_comparison": {
        const client = await ensureClient();
        const db = await ensureDb();
        const office = String(args.office) as "P" | "S" | "H";
        const brief = await runRaceComparison(db, client, {
          state: (args.state as string) ?? (office === "P" ? "US" : ""),
          office,
          district: (args.district as string) ?? undefined,
          cycle: Number(args.cycle),
          maxCandidates: (args.max_candidates as number) ?? undefined,
        });
        return shipBrief(brief);
      }
      case "geo_flow": {
        const client = await ensureClient();
        const brief = await runGeoFlow(client, {
          committeeId: (args.committee_id as string) ?? undefined,
          candidateId: (args.candidate_id as string) ?? undefined,
          candidateQuery: (args.candidate_query as string) ?? undefined,
          homeState: (args.home_state as string) ?? undefined,
          cycle: Number(args.cycle),
          topZipCount: (args.top_zip_count as number) ?? undefined,
        });
        return shipBrief(brief);
      }
      case "cycle_diff": {
        const client = await ensureClient();
        const db = await ensureDb();
        const brief = await runCycleDiff(db, client, {
          entityKind: String(args.entity_kind) as EntityKind,
          entityId: String(args.entity_id).toUpperCase(),
          fromCycle: Number(args.from_cycle),
          toCycle: Number(args.to_cycle),
          sourceSkill: (args.source_skill as string) ?? undefined,
        });
        return shipBrief(brief);
      }
      case "bundler_detection": {
        const client = await ensureClient();
        const brief = await runBundlerDetection(client, {
          committeeId: (args.committee_id as string) ?? undefined,
          candidateId: (args.candidate_id as string) ?? undefined,
          candidateQuery: (args.candidate_query as string) ?? undefined,
          cycle: Number(args.cycle),
          topEmployerCount: (args.top_employer_count as number) ?? undefined,
          perEmployerCap: (args.per_employer_cap as number) ?? undefined,
        });
        return shipBrief(brief);
      }
      case "anomaly_scan": {
        const client = await ensureClient();
        const brief = await runAnomalyScan(client, {
          committeeId: (args.committee_id as string) ?? undefined,
          candidateId: (args.candidate_id as string) ?? undefined,
          candidateQuery: (args.candidate_query as string) ?? undefined,
          cycle: Number(args.cycle),
          homeState: (args.home_state as string) ?? undefined,
        });
        return shipBrief(brief);
      }
      case "dark_money_trace": {
        const client = await ensureClient();
        const brief = await runDarkMoneyTrace(client, {
          committeeId: (args.committee_id as string) ?? undefined,
          query: (args.query as string) ?? undefined,
          cycle: Number(args.cycle),
          maxTxns: (args.max_txns as number) ?? undefined,
        });
        return shipBrief(brief);
      }
      case "industry_influence": {
        const client = await ensureClient();
        const kws = Array.isArray(args.employer_keywords) ? (args.employer_keywords as string[]) : [];
        const cycles = Array.isArray(args.cycles) ? (args.cycles as number[]) : [];
        const brief = await runIndustryInfluence(client, {
          employer_keywords: kws,
          cycles,
          contributor_state: (args.contributor_state as string) ?? undefined,
          maxTxnsPerCycle: (args.max_txns_per_cycle as number) ?? undefined,
        });
        return shipBrief(brief);
      }
      case "recall_entity": {
        const db = await ensureDb();
        const q = args.query as string | undefined;
        const kind = (args.kind as EntityKind | undefined) ?? undefined;
        const skill = (args.skill as string | undefined) ?? undefined;
        const cycle = (args.cycle as number | undefined) ?? undefined;
        const printBrief = !!args.print_brief;

        // Resolve candidate entity_ids.
        let entityIds: string[] = [];
        if (q) {
          const like = `%${q.toLowerCase()}%`;
          const rows = kind
            ? await db.query<{ entity_id: string }>(
                `SELECT entity_id FROM entities WHERE kind = ? AND (lower(display) LIKE ? OR fec_id = ? OR entity_id = ?) ORDER BY last_seen DESC`,
                [kind, like, q.toUpperCase(), q],
              )
            : await db.query<{ entity_id: string }>(
                `SELECT entity_id FROM entities WHERE lower(display) LIKE ? OR fec_id = ? OR entity_id = ? ORDER BY last_seen DESC`,
                [like, q.toUpperCase(), q],
              );
          entityIds = rows.map((r) => r.entity_id);
        } else {
          const rows = await db.query<{ entity_id: string }>(
            `SELECT entity_id FROM entities ORDER BY last_seen DESC LIMIT 50`,
          );
          entityIds = rows.map((r) => r.entity_id);
        }
        if (entityIds.length === 0) {
          return { content: [{ type: "text", text: "no matching entities in memory" }] };
        }
        if (printBrief) {
          const id = entityIds[0]!;
          const s = skill ?? "candidate-brief";
          const b = await loadLatestBrief<unknown>(db, { entity_id: id, skill: s, cycle });
          if (!b) return errorResult(`no ${s} brief stored for ${id}`);
          return { content: [{ type: "text", text: b.markdown }] };
        }
        const chunks: string[] = [];
        for (const id of entityIds) {
          const ent = await getEntity(db, id);
          if (!ent) continue;
          const briefs = await listBriefsForEntity(db, id);
          const notes = await listAnnotations(db, id);
          const header = `${ent.display}  [${ent.kind}]${ent.fec_id ? `  (${ent.fec_id})` : ""}  \u2014 ${entityKey(ent.kind, ent.id)}`;
          const body: string[] = [header];
          if (briefs.length === 0) body.push("  (no stored briefs)");
          for (const b of briefs) body.push(`  \u2022 ${b.skill} cycle ${b.cycle}  ${b.generated_at}`);
          for (const n of notes) body.push(`  note (${n.created_at}): ${n.note}`);
          chunks.push(body.join("\n"));
        }
        return { content: [{ type: "text", text: chunks.join("\n\n") }] };
      }
      case "annotate_entity": {
        const db = await ensureDb();
        const q = String(args.query ?? "");
        const note = String(args.note ?? "");
        const kind = args.kind as EntityKind | undefined;
        if (!q || !note) return errorResult("query and note are both required");
        const like = `%${q.toLowerCase()}%`;
        const rows = kind
          ? await db.query<{ entity_id: string; display: string }>(
              `SELECT entity_id, display FROM entities WHERE kind = ? AND (lower(display) LIKE ? OR fec_id = ? OR entity_id = ?) ORDER BY last_seen DESC LIMIT 5`,
              [kind, like, q.toUpperCase(), q],
            )
          : await db.query<{ entity_id: string; display: string }>(
              `SELECT entity_id, display FROM entities WHERE lower(display) LIKE ? OR fec_id = ? OR entity_id = ? ORDER BY last_seen DESC LIMIT 5`,
              [like, q.toUpperCase(), q],
            );
        if (rows.length === 0) return errorResult(`no entities match "${q}"`);
        if (rows.length > 1) {
          return errorResult(
            `multiple entities match "${q}": ` + rows.map((r) => `${r.entity_id} (${r.display})`).join(", "),
          );
        }
        await addAnnotation(db, rows[0]!.entity_id, note);
        return { content: [{ type: "text", text: `annotated ${rows[0]!.display} (${rows[0]!.entity_id})` }] };
      }
      case "resolve_config": {
        const cfg = await ensureCfg();
        const mask = (s: string) => (s.length <= 8 ? "***" : `${s.slice(0, 4)}\u2026${s.slice(-4)}`);
        return {
          content: [
            {
              type: "text",
              text:
                "```json\n" +
                JSON.stringify(
                  {
                    operator: cfg.operator,
                    openfec_key_masked: mask(cfg.resolved_openfec_key),
                    cache_dir: cfg.cache_dir,
                    data_dir: cfg.data_dir,
                    openfec_rate_limit_rps: cfg.openfec_rate_limit_rps,
                    default_cycles: cfg.default_cycles,
                    watchlist: cfg.watchlist,
                    anthropic_key_present: !!cfg.resolved_anthropic_key,
                    anthropic_model: cfg.anthropic_model,
                  },
                  null,
                  2,
                ) +
                "\n```",
            },
          ],
        };
      }
    }
    return errorResult(`unknown tool: ${name}`);
  } catch (e) {
    return errorResult(e instanceof Error ? e.message : String(e));
  }
}

// ---------------------------------------------------------------------------
// Server bootstrap
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const server = new Server(
    { name: "fec-analyst", version: "0.0.1" },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const result = await dispatch(req.params.name, (req.params.arguments ?? {}) as Record<string, unknown>);
    return result;
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((e) => {
  // eslint-disable-next-line no-console
  console.error(e instanceof Error ? e.stack : String(e));
  process.exit(1);
});
