/**
 * candidate-brief \u2014 the first skill.
 *
 * Given a candidate (by name or FEC id) and an election cycle, produces a
 * Brief with:
 *   - topline financial posture (receipts, disbursements, cash on hand, debts)
 *   - burn rate
 *   - small-dollar vs max-out ratios (from by_size aggregation)
 *   - geographic spread (top states by receipts, in-state vs out-of-state ratio)
 *   - top occupations / employers (industry proxy until we add classification)
 *
 * Every figure cited in the narrative links to a user-facing fec.gov page
 * so a reader can verify the number in two clicks.
 *
 * This skill is a pure function over the OpenFEC client. Persisting to the
 * entity-memory DB is the CLI's job, not the skill's.
 */

import {
  getCandidateCommittees,
  getCandidateTotals,
  getScheduleAByEmployer,
  getScheduleAByOccupation,
  getScheduleAByState,
  getScheduleABySize,
  searchCandidates,
  type CandidateSearchResult,
  type CandidateTotals,
} from "../core/openfec-endpoints.ts";
import type { OpenFecClient } from "../core/openfec-client.ts";
import type { Brief, Citation, EntityId } from "../core/types.ts";
import { fmtPct, fmtUsd } from "../core/types.ts";

export const SKILL_NAME = "candidate-brief";
export const SCHEMA_VERSION = 1;

// ---------------------------------------------------------------------------
// Data envelope \u2014 the typed payload this skill emits.
// ---------------------------------------------------------------------------

export interface CandidateBriefData {
  candidate: {
    candidate_id: string;
    name: string;
    party: string | null;
    office: string | null;
    state: string | null;
    district: string | null;
    incumbent_challenge: string | null;
    active_through: number | null;
  };
  cycle: number;
  principal_committee_ids: string[];
  topline: {
    receipts: number | null;
    disbursements: number | null;
    cash_on_hand: number | null;
    debts: number | null;
    burn_rate: number | null;              // disbursements / receipts
    coverage_end: string | null;
  };
  contribution_mix: {
    individual_contributions: number | null;
    individual_itemized: number | null;
    individual_unitemized: number | null;
    other_pac_contributions: number | null;
    party_contributions: number | null;
    candidate_self_funding: number | null;
    transfers_in: number | null;
  };
  size_buckets: Array<{
    bucket: string;                        // "<$200", "$200\u2013499", "$500\u2013999", "$1,000\u20131,999", "$2,000+"
    lower_bound: number;                   // 0, 200, 500, 1000, 2000
    total: number;
    share: number | null;                  // share of total individual contributions
  }>;
  small_dollar_share: number | null;       // size_0 / total_individual
  max_out_share: number | null;            // size_2000 / total_individual
  geography: {
    in_state_total: number;
    out_of_state_total: number;
    out_of_state_share: number | null;
    top_states: Array<{ state: string; total: number; share: number | null }>;
  };
  top_occupations: Array<{
    occupation: string;
    total: number;
    count: number | null;
    is_noise: boolean;                     // true for RETIRED / NOT EMPLOYED / blank
  }>;
  top_employers: Array<{
    employer: string;
    total: number;
    count: number | null;
    is_noise: boolean;
  }>;
}

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

export class CandidateAmbiguousError extends Error {
  constructor(
    public readonly query: string,
    public readonly matches: CandidateSearchResult[],
  ) {
    super(
      `"${query}" matched ${matches.length} candidates. Disambiguate with --candidate-id:\n` +
        matches
          .slice(0, 10)
          .map(
            (m) =>
              `  ${m.candidate_id}  ${m.name}  ${m.party ?? "?"}  ${m.office_full ?? m.office ?? "?"}  ${m.state ?? ""}${m.district ? "-" + m.district : ""}`,
          )
          .join("\n"),
    );
  }
}

export class CandidateNotFoundError extends Error {
  constructor(query: string) {
    super(`No candidates matched "${query}".`);
  }
}

async function resolveCandidate(
  client: OpenFecClient,
  opts: { query: string; cycle: number; candidateId?: string },
): Promise<CandidateSearchResult> {
  if (opts.candidateId) {
    const { results } = await searchCandidates(client, {
      candidate_id: [opts.candidateId],
      cycle: [opts.cycle],
      per_page: 1,
    });
    const first = results[0];
    if (!first) throw new CandidateNotFoundError(opts.candidateId);
    return first;
  }
  const { results } = await searchCandidates(client, {
    q: opts.query,
    cycle: [opts.cycle],
    per_page: 20,
  });
  if (results.length === 0) throw new CandidateNotFoundError(opts.query);
  if (results.length === 1) return results[0]!;
  // Prefer exact active candidates: filter to those with the cycle in their election years.
  const active = results.filter(
    (r) => r.election_years?.includes(opts.cycle) || r.cycles?.includes(opts.cycle),
  );
  if (active.length === 1) return active[0]!;
  throw new CandidateAmbiguousError(opts.query, active.length > 0 ? active : results);
}

// ---------------------------------------------------------------------------
// Derivations
// ---------------------------------------------------------------------------

const SIZE_BUCKETS: Array<{ bound: number; label: string }> = [
  { bound: 0, label: "<$200" },
  { bound: 200, label: "$200\u2013499" },
  { bound: 500, label: "$500\u2013999" },
  { bound: 1000, label: "$1,000\u20131,999" },
  { bound: 2000, label: "$2,000+" },
];

const NOISE_LABELS = new Set([
  "",
  "NOT EMPLOYED",
  "NONE",
  "NULL",
  "RETIRED",
  "SELF",
  "SELF EMPLOYED",
  "SELF-EMPLOYED",
  "N/A",
  "NA",
  "REQUESTED",
  "INFORMATION REQUESTED",
  "INFORMATION REQUESTED PER BEST EFFORTS",
]);

function isNoiseLabel(s: string | null | undefined): boolean {
  if (!s) return true;
  return NOISE_LABELS.has(s.trim().toUpperCase());
}

function safeDivide(numer: number | null | undefined, denom: number | null | undefined): number | null {
  if (numer == null || denom == null) return null;
  if (denom === 0) return null;
  return numer / denom;
}

function buildSizeBuckets(
  raw: Array<{ size?: number | null; total?: number | null }>,
): { buckets: CandidateBriefData["size_buckets"]; bucketTotal: number } {
  const byBound = new Map<number, number>();
  for (const r of raw) {
    if (r.size == null || r.total == null) continue;
    byBound.set(r.size, (byBound.get(r.size) ?? 0) + r.total);
  }
  // Denominator is the sum of all buckets, not individual_contributions.
  // The schedule_a/by_size endpoint covers all Schedule A receipts (individual
  // + PAC + party + transfers), so dividing by individual_contributions alone
  // inflates the shares above 100%. Sum-of-buckets is what the FEC's own
  // "donors by size" graphs use.
  const bucketTotal = Array.from(byBound.values()).reduce((a, b) => a + b, 0);
  const buckets = SIZE_BUCKETS.map(({ bound, label }) => {
    const total = byBound.get(bound) ?? 0;
    return {
      bucket: label,
      lower_bound: bound,
      total,
      share: safeDivide(total, bucketTotal),
    };
  });
  return { buckets, bucketTotal };
}

function buildGeography(
  raw: Array<{ state?: string | null; total?: number | null }>,
  homeState: string | null,
): CandidateBriefData["geography"] {
  const normalized = raw
    .filter((r) => r.state && r.total != null && r.total > 0)
    .map((r) => ({ state: r.state!, total: r.total! }));
  const grand = normalized.reduce((a, b) => a + b.total, 0);
  const inState = homeState
    ? normalized.filter((r) => r.state === homeState).reduce((a, b) => a + b.total, 0)
    : 0;
  const outOfState = grand - inState;
  normalized.sort((a, b) => b.total - a.total);
  const topStates = normalized.slice(0, 10).map((r) => ({
    state: r.state,
    total: r.total,
    share: safeDivide(r.total, grand),
  }));
  return {
    in_state_total: inState,
    out_of_state_total: outOfState,
    out_of_state_share: safeDivide(outOfState, grand),
    top_states: topStates,
  };
}

// ---------------------------------------------------------------------------
// Markdown rendering
// ---------------------------------------------------------------------------

function partyLabel(party: string | null): string {
  const map: Record<string, string> = {
    DEM: "Democrat",
    REP: "Republican",
    IND: "Independent",
    LIB: "Libertarian",
    GRE: "Green",
    CON: "Constitution",
  };
  return party ? (map[party] ?? party) : "Unaffiliated";
}

function officeLabel(office: string | null): string {
  const map: Record<string, string> = { P: "President", S: "U.S. Senate", H: "U.S. House" };
  return office ? (map[office] ?? office) : "?";
}

function renderMarkdown(data: CandidateBriefData, citations: Citation[]): string {
  const c = data.candidate;
  const t = data.topline;
  const cm = data.contribution_mix;
  const lines: string[] = [];
  const seat =
    c.office === "H"
      ? `${c.state ?? "?"}-${c.district ?? "?"}`
      : c.office === "S"
        ? `${c.state ?? "?"} (Senate)`
        : officeLabel(c.office);
  lines.push(`# ${c.name} \u2014 ${data.cycle} cycle brief`);
  lines.push("");
  lines.push(
    `*${partyLabel(c.party)} candidate for ${officeLabel(c.office)}, ${seat}. FEC candidate ID: \`${c.candidate_id}\`.*`,
  );
  lines.push("");

  lines.push("## Executive summary");
  const bullets: string[] = [];
  if (t.receipts != null) {
    bullets.push(
      `Raised **${fmtUsd(t.receipts)}** and spent **${fmtUsd(t.disbursements ?? 0)}** this cycle (burn rate ${t.burn_rate != null ? fmtPct(t.burn_rate) : "n/a"}). [topline]`,
    );
  }
  if (t.cash_on_hand != null) {
    bullets.push(
      `Ended the reporting period with **${fmtUsd(t.cash_on_hand)}** cash on hand and ${t.debts != null ? fmtUsd(t.debts) : "n/a"} in debts. [topline]`,
    );
  }
  if (data.small_dollar_share != null) {
    bullets.push(
      `Small-dollar (<$200) donations account for **${fmtPct(data.small_dollar_share)}** of Schedule A receipts; $2,000+ large-dollar buckets account for **${fmtPct(data.max_out_share ?? 0)}**. [size_mix]`,
    );
  }
  if (data.geography.out_of_state_share != null) {
    bullets.push(
      `**${fmtPct(data.geography.out_of_state_share)}** of itemized individual contributions came from outside ${c.state ?? "the home state"}. [geo]`,
    );
  }
  const topOcc = data.top_occupations.filter((o) => !o.is_noise)[0];
  if (topOcc) {
    bullets.push(
      `Largest non-noise occupation cluster: **${topOcc.occupation}** (${fmtUsd(topOcc.total)}). [top_occupation]`,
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
  lines.push(`| Cash on hand (end of period) | ${t.cash_on_hand != null ? fmtUsd(t.cash_on_hand) : "\u2014"} |`);
  lines.push(`| Debts owed by committee | ${t.debts != null ? fmtUsd(t.debts) : "\u2014"} |`);
  lines.push(`| Burn rate (disb / rec) | ${t.burn_rate != null ? fmtPct(t.burn_rate) : "\u2014"} |`);
  lines.push(`| Coverage end | ${t.coverage_end ?? "\u2014"} |`);
  lines.push("");

  lines.push("## Contribution mix");
  lines.push("");
  lines.push("| Source | Amount |");
  lines.push("| --- | ---: |");
  lines.push(`| Individual itemized | ${cm.individual_itemized != null ? fmtUsd(cm.individual_itemized) : "\u2014"} |`);
  lines.push(`| Individual unitemized (<$200) | ${cm.individual_unitemized != null ? fmtUsd(cm.individual_unitemized) : "\u2014"} |`);
  lines.push(`| Other PACs | ${cm.other_pac_contributions != null ? fmtUsd(cm.other_pac_contributions) : "\u2014"} |`);
  lines.push(`| Party committees | ${cm.party_contributions != null ? fmtUsd(cm.party_contributions) : "\u2014"} |`);
  lines.push(`| Candidate self-funding | ${cm.candidate_self_funding != null ? fmtUsd(cm.candidate_self_funding) : "\u2014"} |`);
  lines.push(`| Transfers from other authorized committees | ${cm.transfers_in != null ? fmtUsd(cm.transfers_in) : "\u2014"} |`);
  lines.push("");

  lines.push("## Donor size distribution [size_mix]");
  lines.push("");
  lines.push("| Bucket | Amount | Share |");
  lines.push("| --- | ---: | ---: |");
  for (const b of data.size_buckets) {
    lines.push(`| ${b.bucket} | ${fmtUsd(b.total)} | ${b.share != null ? fmtPct(b.share) : "\u2014"} |`);
  }
  lines.push("");

  lines.push("## Geographic spread [geo]");
  lines.push("");
  if (c.state) {
    lines.push(
      `In-state (${c.state}): **${fmtUsd(data.geography.in_state_total)}** \u00b7 ` +
        `Out-of-state: **${fmtUsd(data.geography.out_of_state_total)}** ` +
        `(${data.geography.out_of_state_share != null ? fmtPct(data.geography.out_of_state_share) : "\u2014"})`,
    );
    lines.push("");
  }
  lines.push("| State | Amount | Share |");
  lines.push("| --- | ---: | ---: |");
  for (const s of data.geography.top_states) {
    lines.push(`| ${s.state} | ${fmtUsd(s.total)} | ${s.share != null ? fmtPct(s.share) : "\u2014"} |`);
  }
  lines.push("");

  lines.push("## Top occupations [top_occupation]");
  lines.push("");
  lines.push("*Noise labels (RETIRED, NOT EMPLOYED, SELF, blank) are flagged but retained \u2014 they're often dominant in FEC data.*");
  lines.push("");
  lines.push("| Occupation | Amount | Donors | |");
  lines.push("| --- | ---: | ---: | --- |");
  for (const o of data.top_occupations) {
    lines.push(
      `| ${o.occupation} | ${fmtUsd(o.total)} | ${o.count ?? "\u2014"} | ${o.is_noise ? "_noise_" : ""} |`,
    );
  }
  lines.push("");

  lines.push("## Top employers");
  lines.push("");
  lines.push("| Employer | Amount | Donors | |");
  lines.push("| --- | ---: | ---: | --- |");
  for (const e of data.top_employers) {
    lines.push(
      `| ${e.employer} | ${fmtUsd(e.total)} | ${e.count ?? "\u2014"} | ${e.is_noise ? "_noise_" : ""} |`,
    );
  }
  lines.push("");

  lines.push("## Sources");
  lines.push("");
  for (const cit of citations) {
    lines.push(`- **[${cit.key}]** ${cit.description} \u2014 ${cit.url}`);
  }
  lines.push("");
  lines.push("---");
  lines.push("");
  lines.push(
    `*Generated by fec-analyst on ${new Date().toISOString().slice(0, 10)}. Data from OpenFEC. This is an analytical tool: the same brief is produced regardless of party or ideology.*`,
  );
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Entrypoint
// ---------------------------------------------------------------------------

export interface CandidateBriefInput {
  /** Free-text name, or the FEC candidate ID directly. */
  query: string;
  /** Explicit FEC candidate ID (bypasses search, avoids disambiguation). */
  candidateId?: string;
  /** Election cycle (even year, e.g. 2024). */
  cycle: number;
}

export async function runCandidateBrief(
  client: OpenFecClient,
  input: CandidateBriefInput,
): Promise<Brief<CandidateBriefData>> {
  const candidate = await resolveCandidate(client, {
    query: input.query,
    cycle: input.cycle,
    candidateId: input.candidateId,
  });

  const [totals, committees] = await Promise.all([
    getCandidateTotals(client, candidate.candidate_id, { cycle: [input.cycle] }),
    getCandidateCommittees(client, candidate.candidate_id, {
      cycle: [input.cycle],
      designation: ["P"],
    }),
  ]);
  const total: CandidateTotals | undefined = totals[0];
  const principalIds = committees.map((c) => c.committee_id);

  // If the candidate has no principal committee for this cycle, we can still
  // emit the topline; aggregations just won't have a source.
  const aggregations = principalIds.length
    ? await Promise.all([
        getScheduleABySize(client, { committee_id: principalIds, cycle: input.cycle }),
        getScheduleAByState(client, {
          committee_id: principalIds,
          cycle: input.cycle,
          per_page: 60,
        }),
        getScheduleAByOccupation(client, {
          committee_id: principalIds,
          cycle: input.cycle,
          per_page: 25,
        }),
        getScheduleAByEmployer(client, {
          committee_id: principalIds,
          cycle: input.cycle,
          per_page: 25,
        }),
      ])
    : [[], [], [], []];
  const [bySize, byState, byOcc, byEmp] = aggregations as [
    Awaited<ReturnType<typeof getScheduleABySize>>,
    Awaited<ReturnType<typeof getScheduleAByState>>,
    Awaited<ReturnType<typeof getScheduleAByOccupation>>,
    Awaited<ReturnType<typeof getScheduleAByEmployer>>,
  ];

  const { buckets: sizeBuckets, bucketTotal } = buildSizeBuckets(bySize);

  const data: CandidateBriefData = {
    candidate: {
      candidate_id: candidate.candidate_id,
      name: candidate.name,
      party: candidate.party ?? null,
      office: candidate.office ?? null,
      state: candidate.state ?? null,
      district: candidate.district ?? null,
      incumbent_challenge: candidate.incumbent_challenge ?? null,
      active_through: candidate.active_through ?? null,
    },
    cycle: input.cycle,
    principal_committee_ids: principalIds,
    topline: {
      receipts: total?.receipts ?? null,
      disbursements: total?.disbursements ?? null,
      cash_on_hand: total?.last_cash_on_hand_end_period ?? null,
      debts: total?.last_debts_owed_by_committee ?? null,
      burn_rate: safeDivide(total?.disbursements, total?.receipts),
      coverage_end: total?.coverage_end_date ? total.coverage_end_date.slice(0, 10) : null,
    },
    contribution_mix: {
      individual_contributions: total?.individual_contributions ?? null,
      individual_itemized: total?.individual_itemized_contributions ?? null,
      individual_unitemized: total?.individual_unitemized_contributions ?? null,
      other_pac_contributions: total?.other_political_committee_contributions ?? null,
      party_contributions: total?.political_party_committee_contributions ?? null,
      candidate_self_funding: total?.candidate_contribution ?? null,
      transfers_in: total?.transfers_from_other_authorized_committee ?? null,
    },
    size_buckets: sizeBuckets,
    small_dollar_share: null,
    max_out_share: null,
    geography: buildGeography(byState, candidate.state ?? null),
    top_occupations: byOcc
      .filter((o) => o.total != null && o.total > 0)
      .slice(0, 20)
      .map((o) => ({
        occupation: o.occupation ?? "(unlabeled)",
        total: o.total!,
        count: o.count ?? null,
        is_noise: isNoiseLabel(o.occupation),
      })),
    top_employers: byEmp
      .filter((e) => e.total != null && e.total > 0)
      .slice(0, 20)
      .map((e) => ({
        employer: e.employer ?? "(unlabeled)",
        total: e.total!,
        count: e.count ?? null,
        is_noise: isNoiseLabel(e.employer),
      })),
  };
  data.small_dollar_share = safeDivide(
    data.size_buckets.find((b) => b.lower_bound === 0)?.total,
    bucketTotal || null,
  );
  data.max_out_share = safeDivide(
    data.size_buckets.find((b) => b.lower_bound === 2000)?.total,
    bucketTotal || null,
  );

  const primaryCommittee = principalIds[0];
  const cycleQs = `?cycle=${input.cycle}`;
  const citations: Citation[] = [
    {
      key: "topline",
      description: `Candidate totals for ${candidate.name} (${candidate.candidate_id}), cycle ${input.cycle}`,
      url: `https://www.fec.gov/data/candidate/${candidate.candidate_id}/${cycleQs}`,
    },
    ...(primaryCommittee
      ? [
          {
            key: "size_mix",
            description: `Schedule A by size for principal committee ${primaryCommittee}, cycle ${input.cycle}`,
            url: `https://www.fec.gov/data/receipts/?committee_id=${primaryCommittee}&cycle=${input.cycle}`,
          },
          {
            key: "geo",
            description: `Schedule A by state for principal committee ${primaryCommittee}, cycle ${input.cycle}`,
            url: `https://www.fec.gov/data/receipts/individual-contributions/?committee_id=${primaryCommittee}&cycle=${input.cycle}`,
          },
          {
            key: "top_occupation",
            description: `Schedule A by occupation for principal committee ${primaryCommittee}, cycle ${input.cycle}`,
            url: `https://www.fec.gov/data/receipts/individual-contributions/?committee_id=${primaryCommittee}&cycle=${input.cycle}`,
          },
        ]
      : []),
  ];

  const entity: EntityId = {
    kind: "candidate",
    id: candidate.candidate_id,
    display: candidate.name,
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
