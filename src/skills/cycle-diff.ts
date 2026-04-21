/**
 * cycle-diff \u2014 what changed between two cycles for the same entity.
 *
 * Loads a prior-cycle and current-cycle brief for the entity, structurally
 * diffs the numeric fields, and renders a change-log. Falls back to
 * re-running the underlying skill when a cycle isn't in memory yet \u2014
 * so the second time the user asks about a candidate, they get the diff,
 * not a fresh brief (the compounding-memory promise).
 *
 * v0.1: diffs candidate-brief and committee-brief. donor-profile is
 * skipped for now \u2014 its natural "diff" is better expressed as a cycle
 * filter on the profile itself.
 */

import {
  entityKey,
  loadLatestBrief,
  saveBrief,
  upsertEntity,
} from "../db/repos.ts";
import type { DbClient } from "../db/engine.ts";
import type { OpenFecClient } from "../core/openfec-client.ts";
import type { Brief, Citation, EntityId, EntityKind } from "../core/types.ts";
import { fmtPct, fmtUsd } from "../core/types.ts";
import { runCandidateBrief } from "./candidate-brief.ts";
import { runCommitteeBrief } from "./committee-brief.ts";

export const SKILL_NAME = "cycle-diff";
export const SCHEMA_VERSION = 1;

// ---------------------------------------------------------------------------
// Data envelope
// ---------------------------------------------------------------------------

export interface CycleDiffRow {
  label: string;
  from_value: number | null;
  to_value: number | null;
  abs_change: number | null;
  pct_change: number | null;
  /** Formatter hint: "usd" or "pct" or "count". */
  kind: "usd" | "pct" | "count";
}

export interface CycleDiffData {
  entity: EntityId;
  skill: string;
  from_cycle: number;
  to_cycle: number;
  rows: CycleDiffRow[];
  headline: string;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function diffRow(
  label: string,
  from: number | null | undefined,
  to: number | null | undefined,
  kind: "usd" | "pct" | "count" = "usd",
): CycleDiffRow {
  const f = from ?? null;
  const t = to ?? null;
  const abs = f != null && t != null ? t - f : null;
  const pct =
    f != null && t != null && f !== 0 ? (t - f) / Math.abs(f) : null;
  return { label, from_value: f, to_value: t, abs_change: abs, pct_change: pct, kind };
}

function fmtValue(v: number | null, kind: CycleDiffRow["kind"]): string {
  if (v == null) return "\u2014";
  if (kind === "usd") return fmtUsd(v);
  if (kind === "pct") return fmtPct(v);
  return v.toLocaleString("en-US");
}

function fmtDelta(v: number | null, kind: CycleDiffRow["kind"]): string {
  if (v == null) return "\u2014";
  const sign = v > 0 ? "+" : v < 0 ? "\u2212" : "";
  const abs = Math.abs(v);
  if (kind === "usd") return `${sign}${fmtUsd(abs)}`;
  if (kind === "pct") return `${sign}${fmtPct(abs)}`;
  return `${sign}${abs.toLocaleString("en-US")}`;
}

// ---------------------------------------------------------------------------
// Per-skill row extractors
// ---------------------------------------------------------------------------

function rowsForCandidateBrief(
  from: Record<string, unknown>,
  to: Record<string, unknown>,
): CycleDiffRow[] {
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions
  const f = from as {
    topline: { receipts: number | null; disbursements: number | null; cash_on_hand: number | null; debts: number | null; burn_rate: number | null };
    geography: { in_state_total: number; out_of_state_total: number; out_of_state_share: number | null };
    small_dollar_share: number | null;
    max_out_share: number | null;
  };
  const t = to as typeof f;
  return [
    diffRow("Receipts", f.topline.receipts, t.topline.receipts, "usd"),
    diffRow("Disbursements", f.topline.disbursements, t.topline.disbursements, "usd"),
    diffRow("Cash on hand (EOP)", f.topline.cash_on_hand, t.topline.cash_on_hand, "usd"),
    diffRow("Debts", f.topline.debts, t.topline.debts, "usd"),
    diffRow("Burn rate", f.topline.burn_rate, t.topline.burn_rate, "pct"),
    diffRow("Small-dollar share (<$200)", f.small_dollar_share, t.small_dollar_share, "pct"),
    diffRow("Max-out share ($2,000+)", f.max_out_share, t.max_out_share, "pct"),
    diffRow("In-state receipts", f.geography.in_state_total, t.geography.in_state_total, "usd"),
    diffRow("Out-of-state share", f.geography.out_of_state_share, t.geography.out_of_state_share, "pct"),
  ];
}

function rowsForCommitteeBrief(
  from: Record<string, unknown>,
  to: Record<string, unknown>,
): CycleDiffRow[] {
  const f = from as {
    topline: {
      receipts: number | null;
      disbursements: number | null;
      cash_on_hand: number | null;
      debts: number | null;
      burn_rate: number | null;
      independent_expenditures: number | null;
      transfers_to_affiliated: number | null;
    };
    small_dollar_share: number | null;
    max_out_share: number | null;
  };
  const t = to as typeof f;
  return [
    diffRow("Receipts", f.topline.receipts, t.topline.receipts, "usd"),
    diffRow("Disbursements", f.topline.disbursements, t.topline.disbursements, "usd"),
    diffRow("Independent expenditures", f.topline.independent_expenditures, t.topline.independent_expenditures, "usd"),
    diffRow("Transfers to affiliated", f.topline.transfers_to_affiliated, t.topline.transfers_to_affiliated, "usd"),
    diffRow("Cash on hand (EOP)", f.topline.cash_on_hand, t.topline.cash_on_hand, "usd"),
    diffRow("Debts", f.topline.debts, t.topline.debts, "usd"),
    diffRow("Burn rate", f.topline.burn_rate, t.topline.burn_rate, "pct"),
    diffRow("Small-dollar share (<$200)", f.small_dollar_share, t.small_dollar_share, "pct"),
    diffRow("Max-out share ($2,000+)", f.max_out_share, t.max_out_share, "pct"),
  ];
}

// ---------------------------------------------------------------------------
// Markdown
// ---------------------------------------------------------------------------

function renderMarkdown(data: CycleDiffData, citations: Citation[]): string {
  const lines: string[] = [];
  lines.push(`# ${data.entity.display} \u2014 cycle diff (${data.from_cycle} \u2192 ${data.to_cycle})`);
  lines.push("");
  lines.push(
    `*Structural diff of ${data.skill} for \`${entityKey(data.entity.kind, data.entity.id)}\`. Numbers reflect the persisted brief envelopes, not live API values \u2014 rerun the source skill to refresh either side.*`,
  );
  lines.push("");
  lines.push(`## Headline\n\n${data.headline}`);
  lines.push("");
  lines.push("## Changes");
  lines.push("");
  lines.push(`| Metric | ${data.from_cycle} | ${data.to_cycle} | \u0394 abs | \u0394 % |`);
  lines.push("| --- | ---: | ---: | ---: | ---: |");
  for (const r of data.rows) {
    lines.push(
      `| ${r.label} | ${fmtValue(r.from_value, r.kind)} | ${fmtValue(r.to_value, r.kind)} | ${fmtDelta(r.abs_change, r.kind)} | ${r.pct_change != null ? fmtDelta(r.pct_change, "pct") : "\u2014"} |`,
    );
  }
  lines.push("");
  if (citations.length > 0) {
    lines.push("## Sources");
    lines.push("");
    for (const c of citations) lines.push(`- **[${c.key}]** ${c.description} \u2014 ${c.url}`);
    lines.push("");
  }
  lines.push("---");
  lines.push("");
  lines.push(
    `*Generated by fec-analyst on ${new Date().toISOString().slice(0, 10)}. Data from OpenFEC.*`,
  );
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Auto-fetch helper: load a brief from memory, or run the source skill now.
// ---------------------------------------------------------------------------

async function loadOrFetchBrief(
  db: DbClient,
  client: OpenFecClient,
  opts: {
    entityKind: EntityKind;
    entityId: string;
    cycle: number;
    sourceSkill: string;
  },
): Promise<Brief<unknown>> {
  const key = entityKey(opts.entityKind, opts.entityId);
  const existing = await loadLatestBrief<unknown>(db, {
    entity_id: key,
    skill: opts.sourceSkill,
    cycle: opts.cycle,
  });
  if (existing) return existing;

  // Fetch fresh and persist so the next diff is free.
  let brief: Brief<unknown>;
  if (opts.sourceSkill === "candidate-brief" && opts.entityKind === "candidate") {
    brief = (await runCandidateBrief(client, {
      query: opts.entityId,
      candidateId: opts.entityId,
      cycle: opts.cycle,
    })) as Brief<unknown>;
  } else if (opts.sourceSkill === "committee-brief" && opts.entityKind === "committee") {
    brief = (await runCommitteeBrief(client, {
      query: opts.entityId,
      committeeId: opts.entityId,
      cycle: opts.cycle,
    })) as Brief<unknown>;
  } else {
    throw new Error(
      `cycle-diff can't auto-fetch ${opts.sourceSkill} for ${opts.entityKind} yet. Run \`fec-analyst ${opts.entityKind} ...\` first.`,
    );
  }
  await upsertEntity(db, {
    kind: opts.entityKind,
    id: opts.entityId,
    display: brief.entity.display,
    fec_id: opts.entityId,
  });
  await saveBrief(db, brief);
  return brief;
}

// ---------------------------------------------------------------------------
// Entrypoint
// ---------------------------------------------------------------------------

export interface CycleDiffInput {
  entityKind: EntityKind;
  entityId: string;
  fromCycle: number;
  toCycle: number;
  /** Which source skill's brief to diff. Default inferred from entityKind. */
  sourceSkill?: string;
}

export async function runCycleDiff(
  db: DbClient,
  client: OpenFecClient,
  input: CycleDiffInput,
): Promise<Brief<CycleDiffData>> {
  const sourceSkill =
    input.sourceSkill ??
    (input.entityKind === "candidate"
      ? "candidate-brief"
      : input.entityKind === "committee"
        ? "committee-brief"
        : (() => {
            throw new Error(`cycle-diff not supported for ${input.entityKind}`);
          })());

  const [fromBrief, toBrief] = await Promise.all([
    loadOrFetchBrief(db, client, {
      entityKind: input.entityKind,
      entityId: input.entityId,
      cycle: input.fromCycle,
      sourceSkill,
    }),
    loadOrFetchBrief(db, client, {
      entityKind: input.entityKind,
      entityId: input.entityId,
      cycle: input.toCycle,
      sourceSkill,
    }),
  ]);

  const rows =
    sourceSkill === "candidate-brief"
      ? rowsForCandidateBrief(
          fromBrief.data as Record<string, unknown>,
          toBrief.data as Record<string, unknown>,
        )
      : rowsForCommitteeBrief(
          fromBrief.data as Record<string, unknown>,
          toBrief.data as Record<string, unknown>,
        );

  // Headline: largest abs-change row (money-weighted).
  const usdRows = rows.filter((r) => r.kind === "usd" && r.abs_change != null);
  const biggest = usdRows.sort((a, b) => Math.abs(b.abs_change!) - Math.abs(a.abs_change!))[0];
  const headline = biggest
    ? `Biggest change: **${biggest.label}** ${fmtValue(biggest.from_value, biggest.kind)} \u2192 ${fmtValue(biggest.to_value, biggest.kind)} (${fmtDelta(biggest.abs_change, biggest.kind)}${biggest.pct_change != null ? `, ${fmtDelta(biggest.pct_change, "pct")}` : ""}).`
    : "No numeric changes surfaced between cycles.";

  const entity = fromBrief.entity;
  const data: CycleDiffData = {
    entity,
    skill: sourceSkill,
    from_cycle: input.fromCycle,
    to_cycle: input.toCycle,
    rows,
    headline,
  };

  const citations: Citation[] = [
    ...(fromBrief.citations?.[0]
      ? [
          {
            key: `from_${input.fromCycle}`,
            description: `${sourceSkill} ${input.fromCycle} source`,
            url: fromBrief.citations[0].url,
          },
        ]
      : []),
    ...(toBrief.citations?.[0]
      ? [
          {
            key: `to_${input.toCycle}`,
            description: `${sourceSkill} ${input.toCycle} source`,
            url: toBrief.citations[0].url,
          },
        ]
      : []),
  ];

  const markdown = renderMarkdown(data, citations);

  return {
    skill: SKILL_NAME,
    schema_version: SCHEMA_VERSION,
    entity,
    cycle: input.toCycle,
    generated_at: new Date().toISOString(),
    data,
    citations,
    markdown,
  };
}
