/**
 * donor-profile \u2014 giving history for an individual donor across cycles.
 *
 * Donors don't have FEC identifiers. The best fec-analyst can do is query
 * `/schedules/schedule_a?contributor_name=...` with optional state/employer
 * filters to narrow in on one person, then aggregate the returned itemized
 * contributions client-side.
 *
 * Scope (v0.1):
 *   - paginate up to `maxTxnsPerCycle` (default 500) transactions per cycle
 *   - aggregate by recipient committee, by cycle, by committee party
 *   - warn when any cycle has more transactions than we fetched (the brief
 *     is therefore a bounded sample, not a census)
 *   - surface multiple distinct contributor variants by (city, employer)
 *     tuple so the user can tell if a name collision is hiding in the data
 *
 * The entity ID is a hash of the normalized name plus any narrowing filters
 * so re-runs with the same query map to the same stored brief.
 */

import { createHash } from "node:crypto";
import { searchScheduleA, type ScheduleATx } from "../core/openfec-endpoints.ts";
import type { OpenFecClient } from "../core/openfec-client.ts";
import type { Brief, Citation, EntityId } from "../core/types.ts";
import { fmtPct, fmtUsd } from "../core/types.ts";

export const SKILL_NAME = "donor-profile";
export const SCHEMA_VERSION = 1;

// ---------------------------------------------------------------------------
// Data envelope
// ---------------------------------------------------------------------------

export interface DonorProfileData {
  query: {
    contributor_name: string;
    contributor_employer: string | null;
    contributor_state: string | null;
    cycles: number[];
  };
  total_given: number;
  txn_count: number;
  /** True when any cycle had more transactions than we sampled. */
  sample_bounded: boolean;
  per_cycle: Array<{
    cycle: number;
    txn_count_fetched: number;
    txn_count_total: number;
    total: number;
    truncated: boolean;
  }>;
  by_party: Array<{
    party: string;
    total: number;
    share: number | null;
    txn_count: number;
  }>;
  top_recipients: Array<{
    committee_id: string | null;
    committee_name: string | null;
    committee_type: string | null;
    party: string | null;
    total: number;
    txn_count: number;
  }>;
  top_amounts: Array<{
    amount: number;
    date: string | null;
    committee_name: string | null;
    committee_id: string | null;
    party: string | null;
  }>;
  /** Distinct (city, employer) combinations seen in the sample.
   *  Multiple rows suggest a name collision between different people. */
  identity_variants: Array<{
    city: string | null;
    state: string | null;
    employer: string | null;
    occupation: string | null;
    txn_count: number;
    total: number;
  }>;
}

// ---------------------------------------------------------------------------
// Pagination \u2014 cursor-walk schedule_a per cycle until we hit maxTxns
// ---------------------------------------------------------------------------

async function fetchTxnsForCycle(
  client: OpenFecClient,
  opts: {
    contributor_name: string;
    contributor_employer?: string;
    contributor_state?: string;
    cycle: number;
    maxTxns: number;
  },
): Promise<{ txns: ScheduleATx[]; total: number }> {
  const pageSize = 100;
  let cursor: Record<string, string> | null = null;
  const collected: ScheduleATx[] = [];
  let total = 0;
  let safety = 0;
  while (collected.length < opts.maxTxns && safety < 20) {
    const page = await searchScheduleA(client, {
      contributor_name: opts.contributor_name,
      contributor_employer: opts.contributor_employer,
      contributor_state: opts.contributor_state ? [opts.contributor_state] : undefined,
      two_year_transaction_period: [opts.cycle],
      per_page: pageSize,
      cursor,
    });
    total = page.total;
    for (const t of page.results) collected.push(t);
    if (!page.nextCursor || page.results.length < pageSize) break;
    cursor = page.nextCursor;
    safety += 1;
  }
  return { txns: collected.slice(0, opts.maxTxns), total };
}

// ---------------------------------------------------------------------------
// Aggregations
// ---------------------------------------------------------------------------

function normalizeParty(
  partyFull: string | null | undefined,
  committeeType: string | null | undefined,
): string {
  if (partyFull) {
    const pf = partyFull.toUpperCase();
    if (pf.includes("DEMOCRATIC")) return "Democratic";
    if (pf.includes("REPUBLICAN")) return "Republican";
    if (pf.includes("LIBERTARIAN")) return "Libertarian";
    if (pf.includes("GREEN")) return "Green";
    if (pf.includes("INDEPEND")) return "Independent";
  }
  // Committee type hints (H=House, S=Senate, P=Presidential, N/Q=PAC, O=super PAC, etc.)
  if (committeeType === "O") return "Super PAC (unaffiliated)";
  if (committeeType === "N" || committeeType === "Q") return "PAC (unaffiliated)";
  if (committeeType === "I") return "Indep. expenditure-only (unclassified)";
  return "Unclassified";
}

function summarizeIdentity(txns: ScheduleATx[]): DonorProfileData["identity_variants"] {
  const key = (t: ScheduleATx): string =>
    `${(t.contributor_city ?? "").toUpperCase()}|${(t.contributor_state ?? "").toUpperCase()}|${(t.contributor_employer ?? "").toUpperCase()}|${(t.contributor_occupation ?? "").toUpperCase()}`;
  const groups = new Map<
    string,
    {
      city: string | null;
      state: string | null;
      employer: string | null;
      occupation: string | null;
      txn_count: number;
      total: number;
    }
  >();
  for (const t of txns) {
    const k = key(t);
    const prev = groups.get(k);
    const amt = t.contribution_receipt_amount ?? 0;
    if (prev) {
      prev.txn_count += 1;
      prev.total += amt;
    } else {
      groups.set(k, {
        city: t.contributor_city ?? null,
        state: t.contributor_state ?? null,
        employer: t.contributor_employer ?? null,
        occupation: t.contributor_occupation ?? null,
        txn_count: 1,
        total: amt,
      });
    }
  }
  return Array.from(groups.values()).sort((a, b) => b.total - a.total);
}

function entityId(
  name: string,
  filters: { employer?: string | null; state?: string | null },
): string {
  const norm = [name, filters.employer ?? "", filters.state ?? ""].map((s) => s.trim().toUpperCase()).join("|");
  const hash = createHash("sha256").update(norm).digest("hex").slice(0, 12);
  return `donor-${hash}`;
}

// ---------------------------------------------------------------------------
// Markdown rendering
// ---------------------------------------------------------------------------

function renderMarkdown(data: DonorProfileData, citations: Citation[]): string {
  const q = data.query;
  const lines: string[] = [];
  lines.push(`# ${q.contributor_name} \u2014 donor profile`);
  lines.push("");
  const filters: string[] = [];
  if (q.contributor_employer) filters.push(`employer: ${q.contributor_employer}`);
  if (q.contributor_state) filters.push(`state: ${q.contributor_state}`);
  const filterLine = filters.length ? ` (${filters.join(", ")})` : "";
  lines.push(`*Schedule A itemized contributions for cycles ${q.cycles.join(", ")}${filterLine}.*`);
  lines.push("");

  lines.push("## Executive summary");
  const bullets: string[] = [];
  bullets.push(
    `Gave **${fmtUsd(data.total_given)}** across **${data.txn_count}** itemized contributions in the requested cycles. [sched_a]`,
  );
  const top = data.top_recipients[0];
  if (top) {
    bullets.push(
      `Top recipient: **${top.committee_name ?? top.committee_id}** \u2014 ${fmtUsd(top.total)} across ${top.txn_count} contributions. [sched_a]`,
    );
  }
  if (data.by_party.length > 0) {
    const parts = data.by_party
      .filter((p) => p.share != null && p.share > 0)
      .slice(0, 4)
      .map((p) => `${p.party} ${fmtPct(p.share!)}`)
      .join(" \u00b7 ");
    if (parts) bullets.push(`Partisan split: ${parts}. [sched_a]`);
  }
  if (data.identity_variants.length > 1) {
    bullets.push(
      `**Name-collision warning:** the sample contains ${data.identity_variants.length} distinct (city, employer, occupation) combinations. Results may include multiple people with the same name. Narrow with --employer or --state.`,
    );
  }
  if (data.sample_bounded) {
    bullets.push(
      `*Note:* one or more cycles had more contributions than fec-analyst fetched \u2014 this profile is a bounded sample (sorted by receipt amount), not a census.`,
    );
  }
  for (const b of bullets) lines.push(`- ${b}`);
  lines.push("");

  lines.push("## Giving by cycle");
  lines.push("");
  lines.push("| Cycle | Total | Txns in sample | Txns total |");
  lines.push("| --- | ---: | ---: | ---: |");
  for (const c of data.per_cycle) {
    lines.push(
      `| ${c.cycle} | ${fmtUsd(c.total)} | ${c.txn_count_fetched} | ${c.txn_count_total}${c.truncated ? " (truncated)" : ""} |`,
    );
  }
  lines.push("");

  if (data.by_party.length > 0) {
    lines.push("## Partisan / committee-type split");
    lines.push("");
    lines.push("*Super PACs and non-party PACs don't report a party in OpenFEC \u2014 they fall into \"Unclassified\" or \"Super PAC (unaffiliated)\".*");
    lines.push("");
    lines.push("| Party / type | Amount | Share | Txns |");
    lines.push("| --- | ---: | ---: | ---: |");
    for (const p of data.by_party) {
      lines.push(
        `| ${p.party} | ${fmtUsd(p.total)} | ${p.share != null ? fmtPct(p.share) : "\u2014"} | ${p.txn_count} |`,
      );
    }
    lines.push("");
  }

  lines.push("## Top recipient committees");
  lines.push("");
  lines.push("| Committee | Type | Party | Amount | Txns |");
  lines.push("| --- | --- | --- | ---: | ---: |");
  for (const r of data.top_recipients) {
    lines.push(
      `| ${r.committee_name ?? "(unlabeled)"} | ${r.committee_type ?? "\u2014"} | ${r.party ?? "\u2014"} | ${fmtUsd(r.total)} | ${r.txn_count} |`,
    );
  }
  lines.push("");

  lines.push("## Largest single contributions");
  lines.push("");
  lines.push("| Date | Amount | Committee | Party |");
  lines.push("| --- | ---: | --- | --- |");
  for (const a of data.top_amounts) {
    lines.push(
      `| ${a.date ?? "\u2014"} | ${fmtUsd(a.amount)} | ${a.committee_name ?? a.committee_id ?? "?"} | ${a.party ?? "\u2014"} |`,
    );
  }
  lines.push("");

  if (data.identity_variants.length > 1) {
    lines.push("## Identity variants in sample");
    lines.push("");
    lines.push("*Distinct (city, state, employer, occupation) tuples matching the contributor name. Multiple rows suggest a name collision \u2014 or the same person updated their employer mid-cycle.*");
    lines.push("");
    lines.push("| City | State | Employer | Occupation | Txns | Amount |");
    lines.push("| --- | --- | --- | --- | ---: | ---: |");
    for (const v of data.identity_variants.slice(0, 15)) {
      lines.push(
        `| ${v.city ?? "\u2014"} | ${v.state ?? "\u2014"} | ${v.employer ?? "\u2014"} | ${v.occupation ?? "\u2014"} | ${v.txn_count} | ${fmtUsd(v.total)} |`,
      );
    }
    lines.push("");
  }

  lines.push("## Sources");
  lines.push("");
  for (const cit of citations) {
    lines.push(`- **[${cit.key}]** ${cit.description} \u2014 ${cit.url}`);
  }
  lines.push("");
  lines.push("---");
  lines.push("");
  lines.push(
    `*Generated by fec-analyst on ${new Date().toISOString().slice(0, 10)}. Data from OpenFEC.*`,
  );
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Entrypoint
// ---------------------------------------------------------------------------

export interface DonorProfileInput {
  /** Contributor name. FEC stores most as "LASTNAME, FIRSTNAME"; that form matches best. */
  contributor_name: string;
  /** Optional employer filter (substring match). */
  contributor_employer?: string;
  /** Optional 2-letter state filter. */
  contributor_state?: string;
  /** Cycles to include (even years). */
  cycles: number[];
  /** Per-cycle transaction cap (default 500). */
  maxTxnsPerCycle?: number;
}

export async function runDonorProfile(
  client: OpenFecClient,
  input: DonorProfileInput,
): Promise<Brief<DonorProfileData>> {
  const maxTxns = input.maxTxnsPerCycle ?? 500;

  const cycleResults = await Promise.all(
    input.cycles.map((cycle) =>
      fetchTxnsForCycle(client, {
        contributor_name: input.contributor_name,
        contributor_employer: input.contributor_employer,
        contributor_state: input.contributor_state,
        cycle,
        maxTxns,
      }).then((r) => ({ cycle, ...r })),
    ),
  );

  const per_cycle = cycleResults.map((cr) => ({
    cycle: cr.cycle,
    txn_count_fetched: cr.txns.length,
    txn_count_total: cr.total,
    total: cr.txns.reduce((a, t) => a + (t.contribution_receipt_amount ?? 0), 0),
    truncated: cr.total > cr.txns.length,
  }));
  const sample_bounded = per_cycle.some((c) => c.truncated);
  const allTxns = cycleResults.flatMap((cr) => cr.txns);
  const total_given = allTxns.reduce((a, t) => a + (t.contribution_receipt_amount ?? 0), 0);

  // Aggregate by party
  const partyMap = new Map<string, { total: number; txn_count: number }>();
  // Aggregate by recipient
  const recipMap = new Map<
    string,
    {
      committee_id: string | null;
      committee_name: string | null;
      committee_type: string | null;
      party: string | null;
      total: number;
      txn_count: number;
    }
  >();
  for (const t of allTxns) {
    const amt = t.contribution_receipt_amount ?? 0;
    const party = normalizeParty(
      t.committee?.party_full ?? null,
      t.committee?.committee_type ?? null,
    );
    const p = partyMap.get(party) ?? { total: 0, txn_count: 0 };
    p.total += amt;
    p.txn_count += 1;
    partyMap.set(party, p);

    const cid = t.committee?.committee_id ?? t.committee_id ?? null;
    const recipKey = cid ?? `unknown:${t.committee?.name ?? ""}`;
    const existing = recipMap.get(recipKey);
    if (existing) {
      existing.total += amt;
      existing.txn_count += 1;
    } else {
      recipMap.set(recipKey, {
        committee_id: cid,
        committee_name: t.committee?.name ?? null,
        committee_type: t.committee?.committee_type_full ?? t.committee?.committee_type ?? null,
        party,
        total: amt,
        txn_count: 1,
      });
    }
  }

  const by_party = Array.from(partyMap.entries())
    .map(([party, v]) => ({
      party,
      total: v.total,
      share: total_given > 0 ? v.total / total_given : null,
      txn_count: v.txn_count,
    }))
    .sort((a, b) => b.total - a.total);

  const top_recipients = Array.from(recipMap.values())
    .sort((a, b) => b.total - a.total)
    .slice(0, 15);

  const top_amounts = [...allTxns]
    .sort((a, b) => (b.contribution_receipt_amount ?? 0) - (a.contribution_receipt_amount ?? 0))
    .slice(0, 15)
    .map((t) => ({
      amount: t.contribution_receipt_amount ?? 0,
      date: t.contribution_receipt_date ? t.contribution_receipt_date.slice(0, 10) : null,
      committee_name: t.committee?.name ?? null,
      committee_id: t.committee?.committee_id ?? t.committee_id ?? null,
      party: normalizeParty(
        t.committee?.party_full ?? null,
        t.committee?.committee_type ?? null,
      ),
    }));

  const identity_variants = summarizeIdentity(allTxns);

  const data: DonorProfileData = {
    query: {
      contributor_name: input.contributor_name,
      contributor_employer: input.contributor_employer ?? null,
      contributor_state: input.contributor_state ?? null,
      cycles: input.cycles,
    },
    total_given,
    txn_count: allTxns.length,
    sample_bounded,
    per_cycle,
    by_party,
    top_recipients,
    top_amounts,
    identity_variants,
  };

  const searchUrl = new URL("https://www.fec.gov/data/receipts/individual-contributions/");
  searchUrl.searchParams.set("contributor_name", input.contributor_name);
  for (const c of input.cycles) searchUrl.searchParams.append("two_year_transaction_period", String(c));
  if (input.contributor_state) searchUrl.searchParams.set("contributor_state", input.contributor_state);
  if (input.contributor_employer) searchUrl.searchParams.set("contributor_employer", input.contributor_employer);

  const citations: Citation[] = [
    {
      key: "sched_a",
      description: `Schedule A itemized individual contributions matching "${input.contributor_name}" for cycles ${input.cycles.join(", ")}`,
      url: searchUrl.toString(),
    },
  ];

  const entity: EntityId = {
    kind: "donor",
    id: entityId(input.contributor_name, {
      employer: input.contributor_employer ?? null,
      state: input.contributor_state ?? null,
    }),
    display: input.contributor_name,
  };

  const markdown = renderMarkdown(data, citations);

  return {
    skill: SKILL_NAME,
    schema_version: SCHEMA_VERSION,
    entity,
    cycle: input.cycles[0] ?? 2024,
    generated_at: new Date().toISOString(),
    data,
    citations,
    markdown,
  };
}
