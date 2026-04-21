/**
 * anomaly-scan \u2014 threshold-based scorecard of concentration / clustering
 * indicators for a committee.
 *
 * This skill intentionally does *not* accuse anyone of anything. It produces
 * a set of measurable numeric indicators, compares each against an explicit
 * threshold that's visible in the output, and flags those above threshold.
 * The reader makes the judgment call.
 *
 * Indicators (v0.1):
 *   1. Out-of-state share \u2014 share of state-attributed receipts from outside
 *      the home state. Flag if \u2265 70% (national fundraising dependence).
 *   2. Max-out share \u2014 share of Schedule A receipts in the $2,000+ bucket.
 *      Flag if \u2265 50% (large-dollar dependence).
 *   3. Small-dollar share \u2014 share in the <$200 bucket. Flag as **notable**
 *      (not adverse) if \u2265 50% (grassroots-dominant).
 *   4. Employer HHI \u2014 Herfindahl-Hirschman Index over top 100 employers,
 *      noise labels excluded. Flag if \u2265 0.01 (concentrated-bundling signal).
 *   5. Top-employer share \u2014 largest non-noise employer's share. Flag if \u2265 5%.
 *   6. Occupation top-1 share \u2014 largest non-noise occupation's share.
 *      Flag if \u2265 10% (sectoral dominance).
 *   7. Out-of-home-state single-state max \u2014 if any single non-home state
 *      contributes \u2265 20% of receipts, flag (regional concentration outside
 *      the district).
 *
 * Budget: ~3 aggregation calls (by_size, by_state, by_employer, by_occupation).
 * Fits easily in the 60/min quota alongside other skills.
 */

import {
  getScheduleAByEmployer,
  getScheduleAByOccupation,
  getScheduleAByState,
  getScheduleABySize,
  searchCandidates,
  searchCommittees,
} from "../core/openfec-endpoints.ts";
import type { OpenFecClient } from "../core/openfec-client.ts";
import type { Brief, Citation, EntityId } from "../core/types.ts";
import { fmtPct, fmtUsd } from "../core/types.ts";

export const SKILL_NAME = "anomaly-scan";
export const SCHEMA_VERSION = 1;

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
  "HOMEMAKER",
]);

function isNoise(s: string | null | undefined): boolean {
  if (!s) return true;
  return NOISE_LABELS.has(s.trim().toUpperCase());
}

// ---------------------------------------------------------------------------
// Data envelope
// ---------------------------------------------------------------------------

export type IndicatorStatus = "ok" | "notable" | "elevated" | "insufficient_data";

export interface Indicator {
  key: string;
  label: string;
  description: string;
  value: number | null;
  threshold: number;
  higher_is_flagged: boolean;
  status: IndicatorStatus;
  format: "pct" | "index" | "usd";
  /** Free-text context \u2014 e.g. the top employer name when the indicator
   *  measures employer concentration. */
  context: string | null;
}

export interface AnomalyScanData {
  target: {
    committee_id: string;
    committee_name: string | null;
    candidate_id: string | null;
    candidate_name: string | null;
    home_state: string | null;
    cycle: number;
  };
  indicators: Indicator[];
  flagged_count: number;
}

// ---------------------------------------------------------------------------
// Target resolution
// ---------------------------------------------------------------------------

async function resolveTarget(
  client: OpenFecClient,
  input: AnomalyScanInput,
): Promise<{
  committeeId: string;
  committeeName: string | null;
  candidateId: string | null;
  candidateName: string | null;
  homeState: string | null;
}> {
  if (input.committeeId) {
    // Try a quick committee lookup for metadata.
    let name: string | null = null;
    try {
      const r = await searchCommittees(client, {
        committee_id: [input.committeeId.toUpperCase()],
        per_page: 1,
      });
      name = r[0]?.name ?? null;
    } catch {}
    return {
      committeeId: input.committeeId.toUpperCase(),
      committeeName: name,
      candidateId: null,
      candidateName: null,
      homeState: input.homeState ?? null,
    };
  }
  if (!input.candidateId && !input.candidateQuery) {
    throw new Error("anomaly-scan requires --committee-id, --candidate-id, or a candidate name");
  }
  const { results } = await searchCandidates(client, {
    q: input.candidateQuery,
    candidate_id: input.candidateId ? [input.candidateId] : undefined,
    election_year: [input.cycle],
    cycle: [input.cycle],
    per_page: 1,
  });
  const first = results[0];
  if (!first) throw new Error("anomaly-scan: candidate not found");
  const pcs = (first.principal_committees ?? []) as Array<{ committee_id?: string }>;
  const principalId = pcs
    .map((p) => p?.committee_id)
    .find((x): x is string => typeof x === "string");
  if (!principalId) {
    throw new Error(`anomaly-scan: no principal committee for ${first.candidate_id} in cycle ${input.cycle}`);
  }
  return {
    committeeId: principalId,
    committeeName: null,
    candidateId: first.candidate_id,
    candidateName: first.name,
    homeState: input.homeState ?? first.state ?? null,
  };
}

// ---------------------------------------------------------------------------
// Indicator assembly
// ---------------------------------------------------------------------------

function pushIndicator(
  indicators: Indicator[],
  spec: Omit<Indicator, "status">,
): void {
  let status: IndicatorStatus;
  if (spec.value == null) {
    status = "insufficient_data";
  } else if (spec.higher_is_flagged) {
    if (spec.value >= spec.threshold) status = "elevated";
    else if (spec.value >= spec.threshold * 0.75) status = "notable";
    else status = "ok";
  } else {
    if (spec.value <= spec.threshold) status = "elevated";
    else if (spec.value <= spec.threshold * 1.25) status = "notable";
    else status = "ok";
  }
  indicators.push({ ...spec, status });
}

// ---------------------------------------------------------------------------
// Markdown
// ---------------------------------------------------------------------------

function fmtIndicatorValue(
  value: number | null,
  format: Indicator["format"],
): string {
  if (value == null) return "\u2014";
  if (format === "pct") return fmtPct(value);
  if (format === "usd") return fmtUsd(value);
  return value.toFixed(4);
}

function fmtIndicatorThreshold(
  threshold: number,
  format: Indicator["format"],
  higher_is_flagged: boolean,
): string {
  const arrow = higher_is_flagged ? "\u2265" : "\u2264";
  if (format === "pct") return `${arrow} ${fmtPct(threshold)}`;
  if (format === "usd") return `${arrow} ${fmtUsd(threshold)}`;
  return `${arrow} ${threshold.toFixed(4)}`;
}

function renderMarkdown(data: AnomalyScanData, citations: Citation[]): string {
  const t = data.target;
  const lines: string[] = [];
  lines.push(`# ${t.candidate_name ?? t.committee_name ?? t.committee_id} \u2014 anomaly scan (${t.cycle})`);
  lines.push("");
  lines.push(
    `*Committee \`${t.committee_id}\`${t.candidate_id ? ` for candidate ${t.candidate_id}` : ""}. ` +
      `This skill evaluates threshold-based indicators of concentration and clustering. ` +
      `It produces pattern matches, not accusations. The reader makes every judgment.*`,
  );
  lines.push("");

  const flagged = data.indicators.filter((i) => i.status === "elevated");
  lines.push("## Summary");
  lines.push("");
  if (flagged.length === 0) {
    lines.push(
      "- No indicators above their elevated thresholds. The committee's receipts look structurally typical for its cycle and office.",
    );
  } else {
    lines.push(`- **${flagged.length}** indicator(s) above threshold:`);
    for (const f of flagged) {
      lines.push(`  - **${f.label}**: ${fmtIndicatorValue(f.value, f.format)} (threshold ${fmtIndicatorThreshold(f.threshold, f.format, f.higher_is_flagged)})${f.context ? ` \u2014 ${f.context}` : ""}`);
    }
  }
  lines.push("");

  lines.push("## Indicators");
  lines.push("");
  lines.push("| # | Indicator | Value | Threshold | Status | Context |");
  lines.push("| :-: | --- | ---: | ---: | :-: | --- |");
  data.indicators.forEach((ind, i) => {
    const statusSymbol =
      ind.status === "elevated"
        ? "\u26a0\ufe0f elevated"
        : ind.status === "notable"
          ? "notable"
          : ind.status === "insufficient_data"
            ? "n/a"
            : "ok";
    lines.push(
      `| ${i + 1} | ${ind.label} | ${fmtIndicatorValue(ind.value, ind.format)} | ${fmtIndicatorThreshold(ind.threshold, ind.format, ind.higher_is_flagged)} | ${statusSymbol} | ${ind.context ?? "\u2014"} |`,
    );
  });
  lines.push("");

  lines.push("## Definitions");
  lines.push("");
  for (const ind of data.indicators) {
    lines.push(`- **${ind.label}** \u2014 ${ind.description}`);
  }
  lines.push("");

  lines.push("## Sources");
  lines.push("");
  for (const c of citations) lines.push(`- **[${c.key}]** ${c.description} \u2014 ${c.url}`);
  lines.push("");
  lines.push("---");
  lines.push("");
  lines.push(
    `*Generated by fec-analyst on ${new Date().toISOString().slice(0, 10)}. Data from OpenFEC. Thresholds are fixed and applied uniformly to every committee.*`,
  );
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Entrypoint
// ---------------------------------------------------------------------------

export interface AnomalyScanInput {
  committeeId?: string;
  candidateId?: string;
  candidateQuery?: string;
  cycle: number;
  homeState?: string;
}

export async function runAnomalyScan(
  client: OpenFecClient,
  input: AnomalyScanInput,
): Promise<Brief<AnomalyScanData>> {
  const target = await resolveTarget(client, input);

  const [bySize, byState, byEmployer, byOccupation] = await Promise.all([
    getScheduleABySize(client, { committee_id: [target.committeeId], cycle: input.cycle }),
    getScheduleAByState(client, { committee_id: [target.committeeId], cycle: input.cycle, per_page: 60 }),
    getScheduleAByEmployer(client, { committee_id: [target.committeeId], cycle: input.cycle, per_page: 100 }),
    getScheduleAByOccupation(client, {
      committee_id: [target.committeeId],
      cycle: input.cycle,
      per_page: 100,
    }),
  ]);

  // Size-based indicators
  const sizeTotal = bySize.reduce((a, r) => a + (r.total ?? 0), 0);
  const smallDollar = bySize.find((r) => r.size === 0)?.total ?? 0;
  const maxOut = bySize.find((r) => r.size === 2000)?.total ?? 0;
  const smallShare = sizeTotal > 0 ? smallDollar / sizeTotal : null;
  const maxShare = sizeTotal > 0 ? maxOut / sizeTotal : null;

  // State-based indicators (home-state + largest non-home state)
  const stateRows = byState
    .filter((r) => r.state && (r.total ?? 0) > 0)
    .map((r) => ({ state: r.state!, total: r.total! }));
  const stateTotal = stateRows.reduce((a, r) => a + r.total, 0);
  const inState = target.homeState
    ? stateRows.filter((r) => r.state === target.homeState).reduce((a, r) => a + r.total, 0)
    : 0;
  const outOfStateShare =
    stateTotal > 0 ? (stateTotal - inState) / stateTotal : null;
  const nonHomeRows = stateRows.filter((r) => !target.homeState || r.state !== target.homeState);
  nonHomeRows.sort((a, b) => b.total - a.total);
  const topNonHome = nonHomeRows[0] ?? null;
  const topNonHomeShare = topNonHome && stateTotal > 0 ? topNonHome.total / stateTotal : null;

  // Employer HHI + top 1 share (noise-filtered)
  const employerRows = byEmployer
    .filter((r) => !isNoise(r.employer) && (r.total ?? 0) > 0)
    .map((r) => ({ employer: r.employer!, total: r.total! }));
  const employerTotal = employerRows.reduce((a, r) => a + r.total, 0);
  const employerHHI =
    employerTotal > 0
      ? employerRows.reduce((a, r) => a + Math.pow(r.total / employerTotal, 2), 0)
      : null;
  employerRows.sort((a, b) => b.total - a.total);
  const topEmployer = employerRows[0] ?? null;
  const topEmployerShare =
    topEmployer && employerTotal > 0 ? topEmployer.total / employerTotal : null;

  // Occupation top 1 share (noise-filtered)
  const occupationRows = byOccupation
    .filter((r) => !isNoise(r.occupation) && (r.total ?? 0) > 0)
    .map((r) => ({ occupation: r.occupation!, total: r.total! }));
  const occTotal = occupationRows.reduce((a, r) => a + r.total, 0);
  occupationRows.sort((a, b) => b.total - a.total);
  const topOcc = occupationRows[0] ?? null;
  const topOccShare = topOcc && occTotal > 0 ? topOcc.total / occTotal : null;

  const indicators: Indicator[] = [];
  pushIndicator(indicators, {
    key: "out_of_state_share",
    label: "Out-of-state share",
    description:
      "Share of state-attributed Schedule A receipts from outside the home state. High values indicate national/coastal fundraising dependence vs. local donor base.",
    value: outOfStateShare,
    threshold: 0.7,
    higher_is_flagged: true,
    format: "pct",
    context: target.homeState ? `home state: ${target.homeState}` : "no home state provided",
  });
  pushIndicator(indicators, {
    key: "max_out_share",
    label: "Max-out share ($2,000+)",
    description:
      "Share of Schedule A receipts in the $2,000+ bucket. High values indicate large-dollar dependence.",
    value: maxShare,
    threshold: 0.5,
    higher_is_flagged: true,
    format: "pct",
    context: null,
  });
  pushIndicator(indicators, {
    key: "small_dollar_share",
    label: "Small-dollar share (<$200)",
    description:
      "Share of Schedule A receipts under $200. High values indicate grassroots-dominant fundraising. This is reported as *notable*, not adverse.",
    value: smallShare,
    threshold: 0.5,
    higher_is_flagged: true,
    format: "pct",
    context: null,
  });
  pushIndicator(indicators, {
    key: "top_non_home_state_share",
    label: "Top non-home state share",
    description:
      "Largest single non-home state's share of state-attributed receipts. High values indicate regional concentration outside the district/state.",
    value: topNonHomeShare,
    threshold: 0.2,
    higher_is_flagged: true,
    format: "pct",
    context: topNonHome ? `${topNonHome.state} \u2014 ${fmtUsd(topNonHome.total)}` : null,
  });
  pushIndicator(indicators, {
    key: "employer_hhi",
    label: "Employer HHI (top 100)",
    description:
      "Herfindahl-Hirschman Index over the top 100 non-noise employers. Values near 0 = highly distributed; near 1 = single-employer concentrated. A rough bundler-concentration proxy.",
    value: employerHHI,
    threshold: 0.01,
    higher_is_flagged: true,
    format: "index",
    context: null,
  });
  pushIndicator(indicators, {
    key: "top_employer_share",
    label: "Top employer share",
    description:
      "Largest non-noise employer's share of itemized employer-attributed receipts. High values suggest bundling or a single firm's workforce acting coordinately.",
    value: topEmployerShare,
    threshold: 0.05,
    higher_is_flagged: true,
    format: "pct",
    context: topEmployer ? `${topEmployer.employer} \u2014 ${fmtUsd(topEmployer.total)}` : null,
  });
  pushIndicator(indicators, {
    key: "top_occupation_share",
    label: "Top occupation share",
    description:
      "Largest non-noise occupation's share of occupation-attributed receipts. High values indicate sectoral dominance (e.g. ATTORNEY, CEO).",
    value: topOccShare,
    threshold: 0.1,
    higher_is_flagged: true,
    format: "pct",
    context: topOcc ? `${topOcc.occupation} \u2014 ${fmtUsd(topOcc.total)}` : null,
  });

  const flagged_count = indicators.filter((i) => i.status === "elevated").length;

  const data: AnomalyScanData = {
    target: {
      committee_id: target.committeeId,
      committee_name: target.committeeName,
      candidate_id: target.candidateId,
      candidate_name: target.candidateName,
      home_state: target.homeState,
      cycle: input.cycle,
    },
    indicators,
    flagged_count,
  };

  const citations: Citation[] = [
    {
      key: "by_size",
      description: `Schedule A by size for ${target.committeeId}, cycle ${input.cycle}`,
      url: `https://www.fec.gov/data/receipts/?committee_id=${target.committeeId}&cycle=${input.cycle}`,
    },
    {
      key: "by_state",
      description: `Schedule A by state for ${target.committeeId}, cycle ${input.cycle}`,
      url: `https://www.fec.gov/data/receipts/individual-contributions/?committee_id=${target.committeeId}&cycle=${input.cycle}`,
    },
    {
      key: "by_employer",
      description: `Schedule A by employer for ${target.committeeId}, cycle ${input.cycle}`,
      url: `https://www.fec.gov/data/receipts/individual-contributions/?committee_id=${target.committeeId}&cycle=${input.cycle}`,
    },
    {
      key: "by_occupation",
      description: `Schedule A by occupation for ${target.committeeId}, cycle ${input.cycle}`,
      url: `https://www.fec.gov/data/receipts/individual-contributions/?committee_id=${target.committeeId}&cycle=${input.cycle}`,
    },
  ];

  const entity: EntityId = target.candidateId
    ? {
        kind: "candidate",
        id: target.candidateId,
        display: target.candidateName ?? target.candidateId,
      }
    : {
        kind: "committee",
        id: target.committeeId,
        display: target.committeeName ?? target.committeeId,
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
