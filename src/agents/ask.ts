/**
 * `ask` orchestrator \u2014 natural-language interface to fec-analyst skills.
 *
 * Takes a question in English, calls Claude with the skill toolkit attached,
 * iterates the tool-use loop until the model is done, and returns the
 * final assistant message as markdown.
 *
 * The orchestrator does not paraphrase numbers. Every quantitative claim in
 * the final answer must come from a tool result (enforced via the system
 * prompt). The per-skill briefs include citation URLs; the orchestrator is
 * instructed to preserve them when summarizing.
 *
 * Prompt caching: the system prompt + tool list are marked ephemeral-cacheable
 * so repeat questions in the same session amortize the tool-schema cost.
 */

import Anthropic from "@anthropic-ai/sdk";
import type { MessageParam, Tool, ToolUseBlock } from "@anthropic-ai/sdk/resources/messages.mjs";

import type { ResolvedConfig } from "../core/config.ts";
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
import type { Brief, EntityKind } from "../core/types.ts";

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

// ---------------------------------------------------------------------------
// Tool schemas
// ---------------------------------------------------------------------------

const TOOLS: Tool[] = [
  {
    name: "candidate_brief",
    description:
      "Full candidate finance brief for one cycle. Returns structured topline totals, donor size mix, geographic spread, top occupations and employers, and a rendered markdown narrative with FEC source URLs. Use when the user asks about a single candidate's finances in a cycle.",
    input_schema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Candidate name. Ignored if candidate_id is set." },
        candidate_id: { type: "string", description: "FEC candidate id, e.g. S6MT00162." },
        cycle: { type: "integer" },
      },
      required: ["cycle"],
    },
  },
  {
    name: "committee_brief",
    description:
      "Committee/PAC brief. Surfaces the hybrid-super-PAC affiliate-routing flag (important for understanding where IE money really goes). Use when the user asks about a specific committee, PAC, or party committee.",
    input_schema: {
      type: "object",
      properties: {
        query: { type: "string" },
        committee_id: { type: "string" },
        cycle: { type: "integer" },
      },
      required: ["cycle"],
    },
  },
  {
    name: "donor_profile",
    description:
      "Giving history for an individual donor across cycles. Use when the user asks about a named donor's political giving. Results may include multiple people with the same name; the brief surfaces that.",
    input_schema: {
      type: "object",
      properties: {
        contributor_name: {
          type: "string",
          description: "FEC stores names as \"LASTNAME, FIRSTNAME\" all-caps; use that form.",
        },
        contributor_employer: { type: "string" },
        contributor_state: { type: "string" },
        cycles: { type: "array", items: { type: "integer" } },
        max_txns_per_cycle: { type: "integer" },
      },
      required: ["contributor_name", "cycles"],
    },
  },
  {
    name: "race_comparison",
    description:
      "Side-by-side finance comparison across every candidate on the ballot in a race. Use when the user asks \"who's raising more in X race\" or \"compare the candidates in Y\".",
    input_schema: {
      type: "object",
      properties: {
        state: { type: "string", description: "Two-letter state code. Required for S and H." },
        office: { type: "string", enum: ["P", "S", "H"] },
        district: { type: "string", description: "Required for House races." },
        cycle: { type: "integer" },
      },
      required: ["office", "cycle"],
    },
  },
  {
    name: "geo_flow",
    description:
      "Donor geography by zip + state for a committee or candidate. Use for \"where did the money come from\" questions.",
    input_schema: {
      type: "object",
      properties: {
        committee_id: { type: "string" },
        candidate_id: { type: "string" },
        candidate_query: { type: "string" },
        home_state: { type: "string" },
        cycle: { type: "integer" },
      },
      required: ["cycle"],
    },
  },
  {
    name: "cycle_diff",
    description: "Cycle-over-cycle diff of a stored candidate or committee. Use for \"what changed since last cycle\" questions.",
    input_schema: {
      type: "object",
      properties: {
        entity_kind: { type: "string", enum: ["candidate", "committee"] },
        entity_id: { type: "string" },
        from_cycle: { type: "integer" },
        to_cycle: { type: "integer" },
      },
      required: ["entity_kind", "entity_id", "from_cycle", "to_cycle"],
    },
  },
  {
    name: "bundler_detection",
    description:
      "Surface employer clusters matching the textbook bundler pattern. Use for \"who are the bundlers\" or \"what firms coordinate giving\" questions.",
    input_schema: {
      type: "object",
      properties: {
        committee_id: { type: "string" },
        candidate_id: { type: "string" },
        candidate_query: { type: "string" },
        cycle: { type: "integer" },
      },
      required: ["cycle"],
    },
  },
  {
    name: "anomaly_scan",
    description:
      "Threshold-based scorecard of concentration/clustering indicators. Use for \"is anything unusual about X's fundraising\" questions.",
    input_schema: {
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
      "For a super PAC, aggregate Schedule E IE by target candidate with support/oppose direction. Use for \"who did X super PAC spend against\" questions.",
    input_schema: {
      type: "object",
      properties: {
        committee_id: { type: "string" },
        query: { type: "string" },
        cycle: { type: "integer" },
      },
      required: ["cycle"],
    },
  },
  {
    name: "industry_influence",
    description:
      "Giving pattern for one or more employer keywords across cycles. Use for \"how did the oil industry give\" or \"where did Wall Street money go\" questions.",
    input_schema: {
      type: "object",
      properties: {
        employer_keywords: { type: "array", items: { type: "string" } },
        cycles: { type: "array", items: { type: "integer" } },
        contributor_state: { type: "string" },
      },
      required: ["employer_keywords", "cycles"],
    },
  },
  {
    name: "recall_entity",
    description:
      "Read stored briefs + annotations for an entity (no network). Useful to check what we already know before spending new API calls.",
    input_schema: {
      type: "object",
      properties: {
        query: { type: "string" },
        kind: { type: "string", enum: ["candidate", "committee", "donor", "industry", "race"] },
        skill: { type: "string" },
        cycle: { type: "integer" },
        print_brief: { type: "boolean" },
      },
    },
  },
];

// ---------------------------------------------------------------------------
// Local tool dispatcher
// ---------------------------------------------------------------------------

async function shipBrief<T>(db: DbClient, brief: Brief<T>): Promise<string> {
  try {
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
  } catch {}
  return brief.markdown;
}

async function dispatchTool(
  cfg: ResolvedConfig,
  client: OpenFecClient,
  db: DbClient,
  name: string,
  args: Record<string, unknown>,
): Promise<string> {
  try {
    switch (name) {
      case "candidate_brief": {
        const brief = await runCandidateBrief(client, {
          query: (args.query as string) ?? ((args.candidate_id as string) ?? ""),
          candidateId: (args.candidate_id as string) ?? undefined,
          cycle: Number(args.cycle),
        });
        return shipBrief(db, brief);
      }
      case "committee_brief": {
        const brief = await runCommitteeBrief(client, {
          query: (args.query as string) ?? ((args.committee_id as string) ?? ""),
          committeeId: (args.committee_id as string) ?? undefined,
          cycle: Number(args.cycle),
        });
        return shipBrief(db, brief);
      }
      case "donor_profile": {
        const cycles = Array.isArray(args.cycles) ? (args.cycles as number[]) : [];
        const brief = await runDonorProfile(client, {
          contributor_name: String(args.contributor_name ?? ""),
          contributor_employer: (args.contributor_employer as string) ?? undefined,
          contributor_state: (args.contributor_state as string) ?? undefined,
          cycles,
          maxTxnsPerCycle: (args.max_txns_per_cycle as number) ?? undefined,
        });
        return shipBrief(db, brief);
      }
      case "race_comparison": {
        const office = String(args.office) as "P" | "S" | "H";
        const brief = await runRaceComparison(db, client, {
          state: (args.state as string) ?? (office === "P" ? "US" : ""),
          office,
          district: (args.district as string) ?? undefined,
          cycle: Number(args.cycle),
        });
        return shipBrief(db, brief);
      }
      case "geo_flow": {
        const brief = await runGeoFlow(client, {
          committeeId: (args.committee_id as string) ?? undefined,
          candidateId: (args.candidate_id as string) ?? undefined,
          candidateQuery: (args.candidate_query as string) ?? undefined,
          homeState: (args.home_state as string) ?? undefined,
          cycle: Number(args.cycle),
        });
        return shipBrief(db, brief);
      }
      case "cycle_diff": {
        const brief = await runCycleDiff(db, client, {
          entityKind: String(args.entity_kind) as EntityKind,
          entityId: String(args.entity_id).toUpperCase(),
          fromCycle: Number(args.from_cycle),
          toCycle: Number(args.to_cycle),
        });
        return shipBrief(db, brief);
      }
      case "bundler_detection": {
        const brief = await runBundlerDetection(client, {
          committeeId: (args.committee_id as string) ?? undefined,
          candidateId: (args.candidate_id as string) ?? undefined,
          candidateQuery: (args.candidate_query as string) ?? undefined,
          cycle: Number(args.cycle),
        });
        return shipBrief(db, brief);
      }
      case "anomaly_scan": {
        const brief = await runAnomalyScan(client, {
          committeeId: (args.committee_id as string) ?? undefined,
          candidateId: (args.candidate_id as string) ?? undefined,
          candidateQuery: (args.candidate_query as string) ?? undefined,
          cycle: Number(args.cycle),
          homeState: (args.home_state as string) ?? undefined,
        });
        return shipBrief(db, brief);
      }
      case "dark_money_trace": {
        const brief = await runDarkMoneyTrace(client, {
          committeeId: (args.committee_id as string) ?? undefined,
          query: (args.query as string) ?? undefined,
          cycle: Number(args.cycle),
        });
        return shipBrief(db, brief);
      }
      case "industry_influence": {
        const kws = Array.isArray(args.employer_keywords) ? (args.employer_keywords as string[]) : [];
        const cycles = Array.isArray(args.cycles) ? (args.cycles as number[]) : [];
        const brief = await runIndustryInfluence(client, {
          employer_keywords: kws,
          cycles,
          contributor_state: (args.contributor_state as string) ?? undefined,
        });
        return shipBrief(db, brief);
      }
      case "recall_entity": {
        const q = args.query as string | undefined;
        const kind = (args.kind as EntityKind | undefined) ?? undefined;
        const skill = (args.skill as string | undefined) ?? undefined;
        const cycle = (args.cycle as number | undefined) ?? undefined;
        const printBrief = !!args.print_brief;
        let ids: string[];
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
          ids = rows.map((r) => r.entity_id);
        } else {
          const rows = await db.query<{ entity_id: string }>(
            `SELECT entity_id FROM entities ORDER BY last_seen DESC LIMIT 50`,
          );
          ids = rows.map((r) => r.entity_id);
        }
        if (ids.length === 0) return "no matching entities in memory";
        if (printBrief) {
          const id = ids[0]!;
          const s = skill ?? "candidate-brief";
          const b = await loadLatestBrief<unknown>(db, { entity_id: id, skill: s, cycle });
          return b ? b.markdown : `no ${s} brief stored for ${id}`;
        }
        const out: string[] = [];
        for (const id of ids) {
          const ent = await getEntity(db, id);
          if (!ent) continue;
          const briefs = await listBriefsForEntity(db, id);
          const notes = await listAnnotations(db, id);
          out.push(
            `${ent.display} [${ent.kind}]${ent.fec_id ? ` (${ent.fec_id})` : ""} - ${entityKey(ent.kind, ent.id)}`,
          );
          for (const b of briefs) out.push(`  \u2022 ${b.skill} cycle ${b.cycle} ${b.generated_at}`);
          for (const n of notes) out.push(`  note (${n.created_at}): ${n.note}`);
        }
        return out.join("\n");
      }
    }
    return `error: unknown tool ${name}`;
  } catch (e) {
    return `error: ${e instanceof Error ? e.message : String(e)}`;
  }
}

// ---------------------------------------------------------------------------
// System prompt
// ---------------------------------------------------------------------------

function systemPrompt(today: string): string {
  return `You are a senior political finance analyst using the fec-analyst toolkit.

**Immutable rules:**
1. **Strict neutrality.** Produce the same analysis regardless of party or ideology. No editorial slant, no predictions, no "should", no rhetoric.
2. **Every figure cites a filing.** All numeric claims must come from a tool result \u2014 never invent a dollar amount or ratio. When summarizing a tool's output, keep the source URL(s) visible in your answer.
3. **Public data only.** You only have OpenFEC-backed tools. If the user asks for something outside FEC data (polling, state-level giving, lobbying), say so and stop.
4. **Concise synthesis, not transcription.** Tools return full briefs with tables. In your final answer, summarize the 3\u20135 most-relevant findings and include the source URLs. Don't paste entire tables unless the user asks for detail.
5. **Prefer memory over fresh calls.** Use recall_entity first when the user asks about an entity that might already be in memory. Only run a fresh skill when memory is missing or stale.

**Today's date:** ${today}. If the user says "this cycle", "last cycle", "next cycle", interpret relative to this date. US federal election cycles are even years (2024, 2026, 2028).

**Output format:** Markdown. Headline finding first, then 3\u20135 supporting bullets, then a "Sources" list of the tool-provided URLs. Keep it tight \u2014 under 400 words unless the question explicitly asks for depth.

**Failure modes to avoid:**
- Don't guess FEC ids. If you don't know a candidate's id, pass the name as \`query\` and let candidate_brief resolve it.
- Don't chain more than 3 tool calls without a clear analytical reason. If you're unsure, ask the user a clarifying question.
- Don't promise a prediction or recommendation the tools can't support.`;
}

// ---------------------------------------------------------------------------
// Orchestration loop
// ---------------------------------------------------------------------------

export interface AskInput {
  question: string;
  cfg: ResolvedConfig;
  /** Max tool-use iterations before giving up. Default 5. */
  maxIterations?: number;
  /** Emit intermediate tool calls to stderr so the caller sees progress. */
  verbose?: boolean;
}

export interface AskResult {
  answer: string;
  tool_calls: Array<{ name: string; input: Record<string, unknown> }>;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
}

export async function runAsk(input: AskInput): Promise<AskResult> {
  if (!input.cfg.resolved_anthropic_key) {
    throw new Error(
      "ask requires an Anthropic API key. Set ANTHROPIC_API_KEY or `fec-analyst init --force` to persist one.",
    );
  }

  const anthropic = new Anthropic({ apiKey: input.cfg.resolved_anthropic_key });
  const client = new OpenFecClient({
    apiKey: input.cfg.resolved_openfec_key,
    cacheDir: input.cfg.cache_dir,
    rateLimitRps: input.cfg.openfec_rate_limit_rps,
  });
  const db = await openDb({ dataDir: input.cfg.data_dir });

  const today = new Date().toISOString().slice(0, 10);
  const messages: MessageParam[] = [{ role: "user", content: input.question }];
  const tool_calls: Array<{ name: string; input: Record<string, unknown> }> = [];
  const maxIter = input.maxIterations ?? 5;

  let totals = {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_creation_tokens: 0,
  };
  let finalText = "";

  try {
    for (let iter = 0; iter < maxIter; iter++) {
      const response = await anthropic.messages.create({
        model: input.cfg.anthropic_model,
        max_tokens: 4096,
        system: [
          {
            type: "text",
            text: systemPrompt(today),
            cache_control: { type: "ephemeral" },
          },
        ],
        tools: TOOLS,
        messages,
      });

      totals.input_tokens += response.usage.input_tokens ?? 0;
      totals.output_tokens += response.usage.output_tokens ?? 0;
      totals.cache_read_tokens += response.usage.cache_read_input_tokens ?? 0;
      totals.cache_creation_tokens += response.usage.cache_creation_input_tokens ?? 0;

      // Assistant message becomes the next turn's input regardless of stop
      // reason, so thread it back in.
      messages.push({ role: "assistant", content: response.content });

      if (response.stop_reason !== "tool_use") {
        // We're done. Concatenate text blocks.
        const parts = response.content
          .filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
          .map((b) => b.text);
        finalText = parts.join("\n\n").trim();
        break;
      }

      // Execute every tool_use block in parallel.
      const toolUses = response.content.filter(
        (b): b is ToolUseBlock => b.type === "tool_use",
      );
      if (input.verbose) {
        for (const tu of toolUses) {
          process.stderr.write(`[ask] tool_use: ${tu.name}(${JSON.stringify(tu.input)})\n`);
        }
      }
      const toolResults = await Promise.all(
        toolUses.map(async (tu) => {
          tool_calls.push({ name: tu.name, input: tu.input as Record<string, unknown> });
          const out = await dispatchTool(input.cfg, client, db, tu.name, tu.input as Record<string, unknown>);
          return { tool_use_id: tu.id, output: out };
        }),
      );
      messages.push({
        role: "user",
        content: toolResults.map((r) => ({
          type: "tool_result" as const,
          tool_use_id: r.tool_use_id,
          content: r.output,
        })),
      });
    }

    if (!finalText) {
      finalText =
        "I couldn't converge on an answer in the tool-use budget. Try narrowing the question.";
    }
  } finally {
    await db.close();
  }

  return {
    answer: finalText,
    tool_calls,
    ...totals,
  };
}
