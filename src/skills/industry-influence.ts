/**
 * industry-influence \u2014 giving pattern for a named industry/employer across
 * cycles.
 *
 * OpenFEC doesn't classify donors by industry. The practical substitute is
 * a substring match on `contributor_employer`: "GOOGLE", "EXXON",
 * "PHARMACEUTICAL", "LAW", etc. The skill takes one or more employer
 * keywords, paginates Schedule A filtered by each, and aggregates the
 * union across cycles.
 *
 * What we report:
 *   - total given across requested cycles
 *   - by-cycle trajectory
 *   - by-party-aligned committees (Democratic / Republican / Super PAC
 *     unaffiliated / Unclassified)
 *   - top recipient committees overall
 *   - top individual donors from the industry
 *   - monthly spend curve (aggregation across all cycles)
 *
 * What we don't report (yet):
 *   - legislation-timing correlation (bill/vote timestamps from Congress.gov)
 *     is planned for a later pass; requires a separate data source + match.
 */

import { searchScheduleA, type ScheduleATx } from "../core/openfec-endpoints.ts";
import type { OpenFecClient } from "../core/openfec-client.ts";
import type { Brief, Citation, EntityId } from "../core/types.ts";
import { fmtPct, fmtUsd } from "../core/types.ts";

export const SKILL_NAME = "industry-influence";
export const SCHEMA_VERSION = 1;

// ---------------------------------------------------------------------------
// Data envelope
// ---------------------------------------------------------------------------

export interface IndustryInfluenceData {
  query: {
    employer_keywords: string[];
    cycles: number[];
    contributor_state: string | null;
  };
  totals: {
    total_given: number;
    txn_count: number;
    donor_count: number;
    txn_fetched: number;
    sample_bounded: boolean;
  };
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
    donor_count: number;
  }>;
  top_donors: Array<{
    contributor_name: string;
    employer: string | null;
    occupation: string | null;
    total: number;
    txn_count: number;
  }>;
  by_month: Array<{ month: string; total: number; txn_count: number }>;
}

// ---------------------------------------------------------------------------
// Helpers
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
  if (committeeType === "O") return "Super PAC (unaffiliated)";
  if (committeeType === "N" || committeeType === "Q") return "PAC (unaffiliated)";
  if (committeeType === "I") return "Indep. expenditure-only (unclassified)";
  return "Unclassified";
}

async function fetchEmployerCycle(
  client: OpenFecClient,
  opts: {
    contributor_employer: string;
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
// Markdown
// ---------------------------------------------------------------------------

function renderMarkdown(data: IndustryInfluenceData, citations: Citation[]): string {
  const q = data.query;
  const lines: string[] = [];
  const label = q.employer_keywords.join(" / ");
  lines.push(`# Industry influence \u2014 ${label}`);
  lines.push("");
  lines.push(
    `*Schedule A itemized contributions where the contributor's employer contains \`${q.employer_keywords.join("\` or \`")}\`${q.contributor_state ? `, in state ${q.contributor_state}` : ""}, for cycles ${q.cycles.join(", ")}.*`,
  );
  lines.push("");

  lines.push("## Summary");
  lines.push("");
  lines.push(
    `- Employees of **${label}** gave **${fmtUsd(data.totals.total_given)}** across **${data.totals.txn_count}** itemized contributions (${data.totals.donor_count} distinct donors). [sched_a]`,
  );
  const topRecip = data.top_recipients[0];
  if (topRecip) {
    lines.push(
      `- Top recipient: **${topRecip.committee_name ?? topRecip.committee_id}** (${topRecip.party}) \u2014 ${fmtUsd(topRecip.total)} across ${topRecip.donor_count} donors. [sched_a]`,
    );
  }
  if (data.by_party.length > 0) {
    const parts = data.by_party
      .filter((p) => p.share != null && p.share > 0)
      .slice(0, 4)
      .map((p) => `${p.party} ${fmtPct(p.share!)}`)
      .join(" \u00b7 ");
    if (parts) lines.push(`- Partisan split of industry giving: ${parts}. [sched_a]`);
  }
  if (data.totals.sample_bounded) {
    lines.push(
      `- *Sample note:* at least one cycle had more matching transactions than fec-analyst fetched; values are a sample sorted by receipt amount, not a census.`,
    );
  }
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
  lines.push("| Committee | Type | Party | Amount | Donors | Txns |");
  lines.push("| --- | --- | --- | ---: | ---: | ---: |");
  for (const r of data.top_recipients.slice(0, 15)) {
    lines.push(
      `| ${r.committee_name ?? "(unlabeled)"} | ${r.committee_type ?? "\u2014"} | ${r.party ?? "\u2014"} | ${fmtUsd(r.total)} | ${r.donor_count} | ${r.txn_count} |`,
    );
  }
  lines.push("");

  lines.push("## Top industry donors");
  lines.push("");
  lines.push("| Donor | Employer | Occupation | Amount | Txns |");
  lines.push("| --- | --- | --- | ---: | ---: |");
  for (const d of data.top_donors.slice(0, 15)) {
    lines.push(
      `| ${d.contributor_name} | ${d.employer ?? "\u2014"} | ${d.occupation ?? "\u2014"} | ${fmtUsd(d.total)} | ${d.txn_count} |`,
    );
  }
  lines.push("");

  if (data.by_month.length > 0) {
    lines.push("## Monthly giving curve");
    lines.push("");
    lines.push("| Month | Amount | Txns |");
    lines.push("| --- | ---: | ---: |");
    for (const m of data.by_month) {
      lines.push(`| ${m.month} | ${fmtUsd(m.total)} | ${m.txn_count} |`);
    }
    lines.push("");
  }

  lines.push("## Sources");
  lines.push("");
  for (const c of citations) lines.push(`- **[${c.key}]** ${c.description} \u2014 ${c.url}`);
  lines.push("");
  lines.push("---");
  lines.push("");
  lines.push(
    `*Generated by fec-analyst on ${new Date().toISOString().slice(0, 10)}. Data from OpenFEC. Industry classification here is a literal substring match on contributor_employer \u2014 no proprietary taxonomy (OpenSecrets-style) is used.*`,
  );
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Entrypoint
// ---------------------------------------------------------------------------

export interface IndustryInfluenceInput {
  /** One or more employer keywords. Each is matched via OpenFEC's employer substring filter. */
  employer_keywords: string[];
  cycles: number[];
  contributor_state?: string;
  /** Per-cycle transaction cap per keyword. Default 500. */
  maxTxnsPerCycle?: number;
}

export async function runIndustryInfluence(
  client: OpenFecClient,
  input: IndustryInfluenceInput,
): Promise<Brief<IndustryInfluenceData>> {
  const maxTxns = input.maxTxnsPerCycle ?? 500;
  if (input.employer_keywords.length === 0) {
    throw new Error("industry-influence requires at least one --employer keyword");
  }

  // Cross-product: each keyword \u00d7 each cycle. Union the transactions.
  const results: Array<{ cycle: number; txns: ScheduleATx[]; total: number }> = [];
  for (const cycle of input.cycles) {
    // Aggregate across keywords for this cycle so per-cycle totals are
    // honest (no double-counting if keywords happen to overlap).
    const seen = new Set<string>();
    const combined: ScheduleATx[] = [];
    let totalForCycle = 0;
    for (const kw of input.employer_keywords) {
      const r = await fetchEmployerCycle(client, {
        contributor_employer: kw,
        contributor_state: input.contributor_state,
        cycle,
        maxTxns,
      });
      totalForCycle += r.total; // upper-bound; dedup below trims the sample
      for (const t of r.txns) {
        const key = `${t.transaction_id ?? ""}|${t.committee?.committee_id ?? ""}|${t.contribution_receipt_amount ?? ""}|${t.contribution_receipt_date ?? ""}|${t.contributor_name ?? ""}`;
        if (seen.has(key)) continue;
        seen.add(key);
        combined.push(t);
      }
    }
    results.push({ cycle, txns: combined, total: totalForCycle });
  }

  const per_cycle = results.map((r) => ({
    cycle: r.cycle,
    txn_count_fetched: r.txns.length,
    txn_count_total: r.total,
    total: r.txns.reduce((a, t) => a + (t.contribution_receipt_amount ?? 0), 0),
    truncated: r.total > r.txns.length,
  }));
  const sample_bounded = per_cycle.some((c) => c.truncated);
  const allTxns = results.flatMap((r) => r.txns);
  const total_given = allTxns.reduce((a, t) => a + (t.contribution_receipt_amount ?? 0), 0);

  // By party
  const partyMap = new Map<string, { total: number; txn_count: number }>();
  // By recipient
  const recipMap = new Map<
    string,
    {
      committee_id: string | null;
      committee_name: string | null;
      committee_type: string | null;
      party: string;
      total: number;
      txn_count: number;
      donors: Set<string>;
    }
  >();
  // By donor
  const donorMap = new Map<
    string,
    {
      contributor_name: string;
      employer: string | null;
      occupation: string | null;
      total: number;
      txn_count: number;
    }
  >();
  // Monthly
  const monthMap = new Map<string, { total: number; count: number }>();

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

    const cid = t.committee?.committee_id ?? "";
    const rKey = cid || `name:${t.committee?.name ?? ""}`;
    const rec = recipMap.get(rKey);
    const donorName = (t.contributor_name ?? "").trim().toUpperCase();
    if (rec) {
      rec.total += amt;
      rec.txn_count += 1;
      if (donorName) rec.donors.add(donorName);
    } else {
      const donors = new Set<string>();
      if (donorName) donors.add(donorName);
      recipMap.set(rKey, {
        committee_id: t.committee?.committee_id ?? null,
        committee_name: t.committee?.name ?? null,
        committee_type: t.committee?.committee_type_full ?? t.committee?.committee_type ?? null,
        party,
        total: amt,
        txn_count: 1,
        donors,
      });
    }

    const dKey = donorName;
    if (dKey) {
      const d = donorMap.get(dKey);
      if (d) {
        d.total += amt;
        d.txn_count += 1;
      } else {
        donorMap.set(dKey, {
          contributor_name: t.contributor_name ?? dKey,
          employer: t.contributor_employer ?? null,
          occupation: t.contributor_occupation ?? null,
          total: amt,
          txn_count: 1,
        });
      }
    }

    const when = t.contribution_receipt_date;
    if (when) {
      const ym = when.slice(0, 7);
      const m = monthMap.get(ym);
      if (m) {
        m.total += amt;
        m.count += 1;
      } else {
        monthMap.set(ym, { total: amt, count: 1 });
      }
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
    .map((r) => ({
      committee_id: r.committee_id,
      committee_name: r.committee_name,
      committee_type: r.committee_type,
      party: r.party,
      total: r.total,
      txn_count: r.txn_count,
      donor_count: r.donors.size,
    }))
    .sort((a, b) => b.total - a.total)
    .slice(0, 25);

  const top_donors = Array.from(donorMap.values())
    .sort((a, b) => b.total - a.total)
    .slice(0, 25);

  const by_month = Array.from(monthMap.entries())
    .map(([month, v]) => ({ month, total: v.total, txn_count: v.count }))
    .sort((a, b) => a.month.localeCompare(b.month));

  const data: IndustryInfluenceData = {
    query: {
      employer_keywords: input.employer_keywords,
      cycles: input.cycles,
      contributor_state: input.contributor_state ?? null,
    },
    totals: {
      total_given,
      txn_count: allTxns.length,
      donor_count: donorMap.size,
      txn_fetched: allTxns.length,
      sample_bounded,
    },
    per_cycle,
    by_party,
    top_recipients,
    top_donors,
    by_month,
  };

  const searchUrl = new URL("https://www.fec.gov/data/receipts/individual-contributions/");
  searchUrl.searchParams.set("contributor_employer", input.employer_keywords[0]!);
  for (const c of input.cycles) searchUrl.searchParams.append("two_year_transaction_period", String(c));
  if (input.contributor_state) searchUrl.searchParams.set("contributor_state", input.contributor_state);

  const citations: Citation[] = [
    {
      key: "sched_a",
      description: `Schedule A itemized individual contributions matching employer(s) ${input.employer_keywords.join(", ")} for cycles ${input.cycles.join(", ")}`,
      url: searchUrl.toString(),
    },
  ];

  const entity: EntityId = {
    kind: "industry",
    id: input.employer_keywords.map((k) => k.toUpperCase()).join("+"),
    display: input.employer_keywords.join(" / "),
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
