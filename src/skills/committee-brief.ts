/**
 * committee-brief \u2014 financial brief for a committee / PAC / party committee.
 *
 * Scope (v0.1):
 *   - resolve committee (by id or name)
 *   - topline: receipts, disbursements, cash on hand, debts, IE total
 *   - donor mix: Schedule A size buckets (reuses candidate-brief's helper)
 *   - geographic spread of donors
 *   - disbursement mix: top purposes, top recipients (from Schedule B)
 *   - affiliate callout: when a super PAC reports $0 IE but transfers most
 *     of its disbursements to an affiliated committee, surface that \u2014
 *     it's the single most common way the hybrid-super-PAC structure hides
 *     the real spender from a naive reader.
 *
 * IE-by-target candidate breakdown is deferred to the dark-money-trace
 * skill; doing it well means paginating Schedule E, which has its own
 * quota budget.
 */

import {
  getCommitteeTotals,
  getScheduleABySize,
  getScheduleAByState,
  getScheduleBByPurpose,
  getScheduleBByRecipient,
  searchCommittees,
  type CommitteeSearchResult,
  type CommitteeTotals,
} from "../core/openfec-endpoints.ts";
import type { OpenFecClient } from "../core/openfec-client.ts";
import type { Brief, Citation, EntityId } from "../core/types.ts";
import { fmtPct, fmtUsd } from "../core/types.ts";

export const SKILL_NAME = "committee-brief";
export const SCHEMA_VERSION = 1;

// ---------------------------------------------------------------------------
// Data envelope
// ---------------------------------------------------------------------------

export interface CommitteeBriefData {
  committee: {
    committee_id: string;
    name: string | null;
    committee_type: string | null;
    committee_type_full: string | null;
    designation: string | null;
    designation_full: string | null;
    party: string | null;
    treasurer_name: string | null;
    affiliated_committee_name: string | null;
    state: string | null;
    cycles: number[];
  };
  cycle: number;
  topline: {
    receipts: number | null;
    disbursements: number | null;
    contributions: number | null;
    individual_contributions: number | null;
    individual_itemized: number | null;
    individual_unitemized: number | null;
    other_pac_contributions: number | null;
    party_contributions: number | null;
    transfers_from_affiliated: number | null;
    transfers_to_affiliated: number | null;
    independent_expenditures: number | null;
    cash_on_hand: number | null;
    debts: number | null;
    burn_rate: number | null;
    coverage_end: string | null;
  };
  size_buckets: Array<{
    bucket: string;
    lower_bound: number;
    total: number;
    share: number | null;
  }>;
  small_dollar_share: number | null;
  max_out_share: number | null;
  top_states: Array<{ state: string; total: number; share: number | null }>;
  top_purposes: Array<{ purpose: string; total: number; count: number | null; share: number | null }>;
  top_recipients: Array<{
    recipient: string;
    total: number;
    count: number | null;
    share_of_disbursements: number | null;
  }>;
  /** True when the committee reports $0 IE but routes >= 50% of disbursements
   *  to an affiliated committee name. Hybrid super-PAC flag. */
  affiliate_routing_flag: boolean;
}

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

export class CommitteeAmbiguousError extends Error {
  constructor(
    public readonly query: string,
    public readonly matches: CommitteeSearchResult[],
  ) {
    super(
      `"${query}" matched ${matches.length} committees. Disambiguate with --committee-id:\n` +
        matches
          .slice(0, 10)
          .map(
            (m) =>
              `  ${m.committee_id}  ${m.name ?? "?"}  ${m.committee_type_full ?? m.committee_type ?? "?"}`,
          )
          .join("\n"),
    );
  }
}

export class CommitteeNotFoundError extends Error {
  constructor(query: string) {
    super(`No committees matched "${query}".`);
  }
}

async function resolveCommittee(
  client: OpenFecClient,
  opts: { query: string; cycle: number; committeeId?: string },
): Promise<CommitteeSearchResult> {
  if (opts.committeeId || /^C\d{8}$/i.test(opts.query)) {
    const id = (opts.committeeId || opts.query).toUpperCase();
    const results = await searchCommittees(client, {
      committee_id: [id],
      per_page: 1,
    });
    const first = results[0];
    if (!first) throw new CommitteeNotFoundError(id);
    return first;
  }
  const results = await searchCommittees(client, {
    q: opts.query,
    cycle: [opts.cycle],
    per_page: 20,
  });
  if (results.length === 0) throw new CommitteeNotFoundError(opts.query);
  if (results.length === 1) return results[0]!;
  // Prefer committees active in the requested cycle.
  const active = results.filter((r) => r.cycles?.includes(opts.cycle));
  if (active.length === 1) return active[0]!;
  throw new CommitteeAmbiguousError(opts.query, active.length > 0 ? active : results);
}

// ---------------------------------------------------------------------------
// Shared helpers (duplicated from candidate-brief intentionally \u2014 they
// diverge as the skills mature; premature abstraction would couple them).
// ---------------------------------------------------------------------------

const SIZE_BUCKETS: Array<{ bound: number; label: string }> = [
  { bound: 0, label: "<$200" },
  { bound: 200, label: "$200\u2013499" },
  { bound: 500, label: "$500\u2013999" },
  { bound: 1000, label: "$1,000\u20131,999" },
  { bound: 2000, label: "$2,000+" },
];

function safeDivide(numer: number | null | undefined, denom: number | null | undefined): number | null {
  if (numer == null || denom == null) return null;
  if (denom === 0) return null;
  return numer / denom;
}

function buildSizeBuckets(raw: Array<{ size?: number | null; total?: number | null }>) {
  const byBound = new Map<number, number>();
  for (const r of raw) {
    if (r.size == null || r.total == null) continue;
    byBound.set(r.size, (byBound.get(r.size) ?? 0) + r.total);
  }
  const bucketTotal = Array.from(byBound.values()).reduce((a, b) => a + b, 0);
  const buckets = SIZE_BUCKETS.map(({ bound, label }) => {
    const total = byBound.get(bound) ?? 0;
    return { bucket: label, lower_bound: bound, total, share: safeDivide(total, bucketTotal) };
  });
  return { buckets, bucketTotal };
}

// ---------------------------------------------------------------------------
// Markdown rendering
// ---------------------------------------------------------------------------

function renderMarkdown(data: CommitteeBriefData, citations: Citation[]): string {
  const c = data.committee;
  const t = data.topline;
  const lines: string[] = [];
  lines.push(`# ${c.name ?? c.committee_id} \u2014 ${data.cycle} cycle brief`);
  lines.push("");
  const header = [
    c.committee_type_full ?? c.committee_type ?? "Committee",
    c.designation_full ?? c.designation,
    c.party ? `party: ${c.party}` : null,
    c.state ? `state: ${c.state}` : null,
  ]
    .filter(Boolean)
    .join(" \u00b7 ");
  lines.push(`*${header}. FEC committee ID: \`${c.committee_id}\`.*`);
  lines.push("");

  if (c.affiliated_committee_name) {
    lines.push(`**Affiliated committee:** ${c.affiliated_committee_name}`);
    lines.push("");
  }

  lines.push("## Executive summary");
  const bullets: string[] = [];
  if (t.receipts != null) {
    bullets.push(
      `Raised **${fmtUsd(t.receipts)}** and spent **${fmtUsd(t.disbursements ?? 0)}** this cycle (burn rate ${t.burn_rate != null ? fmtPct(t.burn_rate) : "n/a"}). [topline]`,
    );
  }
  if (t.cash_on_hand != null) {
    bullets.push(
      `Ended the period with **${fmtUsd(t.cash_on_hand)}** cash on hand and ${t.debts != null ? fmtUsd(t.debts) : "n/a"} in debts. [topline]`,
    );
  }
  if (t.independent_expenditures != null) {
    bullets.push(
      `Reported **${fmtUsd(t.independent_expenditures)}** in independent expenditures. [topline]`,
    );
  }
  if (data.small_dollar_share != null) {
    bullets.push(
      `Small-dollar (<$200) donations account for **${fmtPct(data.small_dollar_share)}** of Schedule A receipts; $2,000+ buckets account for **${fmtPct(data.max_out_share ?? 0)}**. [size_mix]`,
    );
  }
  if (data.affiliate_routing_flag) {
    const pct = data.top_recipients[0]?.share_of_disbursements;
    bullets.push(
      `**Hybrid-super-PAC signal:** reports ${fmtUsd(t.independent_expenditures ?? 0)} in direct IE, but routes ${pct != null ? fmtPct(pct) : "a majority"} of disbursements to "${data.top_recipients[0]?.recipient ?? "an affiliated committee"}" \u2014 look there for the actual IE activity. [disbursements]`,
    );
  }
  const topPurpose = data.top_purposes[0];
  if (topPurpose) {
    bullets.push(
      `Largest disbursement purpose: **${topPurpose.purpose}** (${fmtUsd(topPurpose.total)}${topPurpose.share != null ? `, ${fmtPct(topPurpose.share)}` : ""}). [disbursements]`,
    );
  }
  for (const b of bullets) lines.push(`- ${b}`);
  lines.push("");

  lines.push("## Financial posture");
  lines.push("");
  lines.push("| Metric | Value |");
  lines.push("| --- | ---: |");
  lines.push(`| Receipts | ${t.receipts != null ? fmtUsd(t.receipts) : "\u2014"} |`);
  lines.push(`| Disbursements | ${t.disbursements != null ? fmtUsd(t.disbursements) : "\u2014"} |`);
  lines.push(`| Contributions | ${t.contributions != null ? fmtUsd(t.contributions) : "\u2014"} |`);
  lines.push(`| Independent expenditures | ${t.independent_expenditures != null ? fmtUsd(t.independent_expenditures) : "\u2014"} |`);
  lines.push(`| Cash on hand (end of period) | ${t.cash_on_hand != null ? fmtUsd(t.cash_on_hand) : "\u2014"} |`);
  lines.push(`| Debts owed by committee | ${t.debts != null ? fmtUsd(t.debts) : "\u2014"} |`);
  lines.push(`| Burn rate (disb / rec) | ${t.burn_rate != null ? fmtPct(t.burn_rate) : "\u2014"} |`);
  lines.push(`| Transfers from affiliated committees | ${t.transfers_from_affiliated != null ? fmtUsd(t.transfers_from_affiliated) : "\u2014"} |`);
  lines.push(`| Transfers to affiliated committees | ${t.transfers_to_affiliated != null ? fmtUsd(t.transfers_to_affiliated) : "\u2014"} |`);
  lines.push(`| Coverage end | ${t.coverage_end ?? "\u2014"} |`);
  lines.push("");

  lines.push("## Contribution mix");
  lines.push("");
  lines.push("| Source | Amount |");
  lines.push("| --- | ---: |");
  lines.push(`| Individual itemized | ${t.individual_itemized != null ? fmtUsd(t.individual_itemized) : "\u2014"} |`);
  lines.push(`| Individual unitemized (<$200) | ${t.individual_unitemized != null ? fmtUsd(t.individual_unitemized) : "\u2014"} |`);
  lines.push(`| Other PACs | ${t.other_pac_contributions != null ? fmtUsd(t.other_pac_contributions) : "\u2014"} |`);
  lines.push(`| Party committees | ${t.party_contributions != null ? fmtUsd(t.party_contributions) : "\u2014"} |`);
  lines.push("");

  lines.push("## Donor size distribution [size_mix]");
  lines.push("");
  lines.push("| Bucket | Amount | Share |");
  lines.push("| --- | ---: | ---: |");
  for (const b of data.size_buckets) {
    lines.push(`| ${b.bucket} | ${fmtUsd(b.total)} | ${b.share != null ? fmtPct(b.share) : "\u2014"} |`);
  }
  lines.push("");

  if (data.top_states.length > 0) {
    lines.push("## Geographic spread");
    lines.push("");
    lines.push("| State | Amount | Share |");
    lines.push("| --- | ---: | ---: |");
    for (const s of data.top_states) {
      lines.push(`| ${s.state} | ${fmtUsd(s.total)} | ${s.share != null ? fmtPct(s.share) : "\u2014"} |`);
    }
    lines.push("");
  }

  if (data.top_purposes.length > 0) {
    lines.push("## Disbursements by purpose [disbursements]");
    lines.push("");
    lines.push("| Purpose | Amount | Share | Txns |");
    lines.push("| --- | ---: | ---: | ---: |");
    for (const p of data.top_purposes) {
      lines.push(
        `| ${p.purpose} | ${fmtUsd(p.total)} | ${p.share != null ? fmtPct(p.share) : "\u2014"} | ${p.count ?? "\u2014"} |`,
      );
    }
    lines.push("");
  }

  if (data.top_recipients.length > 0) {
    lines.push("## Top disbursement recipients [disbursements]");
    lines.push("");
    lines.push("| Recipient | Amount | Share | Txns |");
    lines.push("| --- | ---: | ---: | ---: |");
    for (const r of data.top_recipients) {
      lines.push(
        `| ${r.recipient} | ${fmtUsd(r.total)} | ${r.share_of_disbursements != null ? fmtPct(r.share_of_disbursements) : "\u2014"} | ${r.count ?? "\u2014"} |`,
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

export interface CommitteeBriefInput {
  query: string;
  committeeId?: string;
  cycle: number;
}

export async function runCommitteeBrief(
  client: OpenFecClient,
  input: CommitteeBriefInput,
): Promise<Brief<CommitteeBriefData>> {
  const committee = await resolveCommittee(client, {
    query: input.query,
    cycle: input.cycle,
    committeeId: input.committeeId,
  });
  const committeeId = committee.committee_id;

  const [totalsRows, bySize, byState, byPurpose, byRecipient] = await Promise.all([
    getCommitteeTotals(client, committeeId, { cycle: [input.cycle] }),
    getScheduleABySize(client, { committee_id: [committeeId], cycle: input.cycle }),
    getScheduleAByState(client, {
      committee_id: [committeeId],
      cycle: input.cycle,
      per_page: 60,
    }),
    getScheduleBByPurpose(client, {
      committee_id: [committeeId],
      cycle: input.cycle,
      per_page: 15,
    }),
    getScheduleBByRecipient(client, {
      committee_id: [committeeId],
      cycle: input.cycle,
      per_page: 15,
    }),
  ]);
  const total: CommitteeTotals | undefined = totalsRows[0];

  const { buckets: sizeBuckets, bucketTotal } = buildSizeBuckets(bySize);

  const stateRaw = byState
    .filter((s) => s.state && s.total != null && s.total > 0)
    .map((s) => ({ state: s.state!, total: s.total! }));
  const stateGrand = stateRaw.reduce((a, b) => a + b.total, 0);
  stateRaw.sort((a, b) => b.total - a.total);

  const totalDisbursements = total?.disbursements ?? null;
  const top_purposes = byPurpose
    .filter((p) => p.total != null && p.total > 0)
    .slice(0, 10)
    .map((p) => ({
      purpose: p.purpose ?? "(unlabeled)",
      total: p.total!,
      count: p.count ?? null,
      share: safeDivide(p.total, totalDisbursements),
    }));
  const top_recipients = byRecipient
    .filter((r) => r.total != null && r.total > 0)
    .slice(0, 10)
    .map((r) => ({
      recipient: r.recipient_name ?? "(unlabeled)",
      total: r.total!,
      count: r.count ?? null,
      share_of_disbursements:
        r.recipient_disbursement_percent != null
          ? r.recipient_disbursement_percent / 100
          : safeDivide(r.total, totalDisbursements),
    }));

  // Hybrid super PAC heuristic: $0 direct IE on books, but >= 50% of
  // disbursements flow to a single recipient that matches the committee's
  // affiliated_committee_name. That's the clearest signal of money routed
  // to a sister IE entity.
  const affiliateName = committee.affiliated_committee_name?.toUpperCase() ?? null;
  const topRecipShare = top_recipients[0]?.share_of_disbursements ?? 0;
  const topRecipMatches =
    affiliateName &&
    top_recipients[0]?.recipient?.toUpperCase().includes(affiliateName);
  const affiliate_routing_flag =
    (total?.independent_expenditures ?? 0) === 0 &&
    topRecipShare >= 0.5 &&
    !!topRecipMatches;

  const data: CommitteeBriefData = {
    committee: {
      committee_id: committeeId,
      name: committee.name ?? null,
      committee_type: committee.committee_type ?? null,
      committee_type_full: committee.committee_type_full ?? null,
      designation: committee.designation ?? null,
      designation_full: committee.designation_full ?? null,
      party: committee.party_full ?? committee.party ?? null,
      treasurer_name: committee.treasurer_name ?? null,
      affiliated_committee_name: committee.affiliated_committee_name ?? null,
      state: committee.state ?? null,
      cycles: committee.cycles ?? [],
    },
    cycle: input.cycle,
    topline: {
      receipts: total?.receipts ?? null,
      disbursements: total?.disbursements ?? null,
      contributions: total?.contributions ?? null,
      individual_contributions: total?.individual_contributions ?? null,
      individual_itemized: total?.individual_itemized_contributions ?? null,
      individual_unitemized: total?.individual_unitemized_contributions ?? null,
      other_pac_contributions: total?.other_political_committee_contributions ?? null,
      party_contributions: total?.political_party_committee_contributions ?? null,
      transfers_from_affiliated: total?.transfers_from_affiliated_committee ?? null,
      transfers_to_affiliated: total?.transfers_to_affiliated_committee ?? null,
      independent_expenditures: total?.independent_expenditures ?? null,
      cash_on_hand: total?.last_cash_on_hand_end_period ?? null,
      debts: total?.last_debts_owed_by_committee ?? null,
      burn_rate: safeDivide(total?.disbursements, total?.receipts),
      coverage_end: total?.coverage_end_date ? total.coverage_end_date.slice(0, 10) : null,
    },
    size_buckets: sizeBuckets,
    small_dollar_share: safeDivide(
      sizeBuckets.find((b) => b.lower_bound === 0)?.total,
      bucketTotal || null,
    ),
    max_out_share: safeDivide(
      sizeBuckets.find((b) => b.lower_bound === 2000)?.total,
      bucketTotal || null,
    ),
    top_states: stateRaw.slice(0, 10).map((r) => ({
      state: r.state,
      total: r.total,
      share: safeDivide(r.total, stateGrand),
    })),
    top_purposes,
    top_recipients,
    affiliate_routing_flag,
  };

  const citations: Citation[] = [
    {
      key: "topline",
      description: `Committee totals for ${committee.name ?? committeeId} (${committeeId}), cycle ${input.cycle}`,
      url: `https://www.fec.gov/data/committee/${committeeId}/?cycle=${input.cycle}`,
    },
    {
      key: "size_mix",
      description: `Schedule A by size for ${committeeId}, cycle ${input.cycle}`,
      url: `https://www.fec.gov/data/receipts/?committee_id=${committeeId}&cycle=${input.cycle}`,
    },
    {
      key: "disbursements",
      description: `Schedule B disbursements for ${committeeId}, cycle ${input.cycle}`,
      url: `https://www.fec.gov/data/disbursements/?committee_id=${committeeId}&cycle=${input.cycle}`,
    },
  ];

  const entity: EntityId = {
    kind: "committee",
    id: committeeId,
    display: committee.name ?? committeeId,
  };

  const markdown = renderMarkdown(data, citations);

  return {
    skill: SKILL_NAME,
    schema_version: SCHEMA_VERSION,
    entity,
    cycle: input.cycle,
    generated_at: new Date().toISOString(),
    data,
    citations,
    markdown,
  };
}
