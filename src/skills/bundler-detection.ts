/**
 * bundler-detection \u2014 surface likely bundling patterns in a committee's
 * individual contributions.
 *
 * A "bundler" is a single fundraiser who collects many individual donations
 * from their network and delivers them to the campaign. The FEC doesn't
 * flag bundlers directly, but bundling leaves fingerprints:
 *   - multiple donors sharing the same employer
 *   - contributions clustered around a short date window (fundraiser event)
 *   - contribution amounts clustered at or near the individual max
 *
 * Strategy (keeps the 60/min quota in budget):
 *   1. One call to /schedules/schedule_a/by_employer to rank employers by
 *      total giving \u2014 this is the primary "who's bundling?" signal.
 *   2. For each of the top N non-noise employers, one paginated call to
 *      /schedules/schedule_a?contributor_employer=... to fetch the actual
 *      contributions with dates. Compute:
 *        - number of distinct donors
 *        - tightest 14-day window and how much was raised in it
 *        - share of contributions at/near max ($3,300 for 2024)
 *        - average and median contribution size
 *   3. Score each cluster and surface top clusters in the brief.
 *
 * Default: top 10 non-noise employers, 200 contributions each max.
 * Budget: ~11 API calls for a typical campaign. Fits comfortably in the
 * 60/min window even accounting for other skills running.
 */

import {
  getScheduleAByEmployer,
  searchCandidates,
  searchScheduleA,
  type ScheduleATx,
} from "../core/openfec-endpoints.ts";
import type { OpenFecClient } from "../core/openfec-client.ts";
import type { Brief, Citation, EntityId } from "../core/types.ts";
import { fmtPct, fmtUsd } from "../core/types.ts";

export const SKILL_NAME = "bundler-detection";
export const SCHEMA_VERSION = 1;

const NOISE_EMPLOYERS = new Set([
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

function isNoiseEmployer(s: string | null | undefined): boolean {
  if (!s) return true;
  return NOISE_EMPLOYERS.has(s.trim().toUpperCase());
}

// ---------------------------------------------------------------------------
// Data envelope
// ---------------------------------------------------------------------------

export interface BundlerCluster {
  employer: string;
  total: number;
  donor_count: number;
  txn_count: number;
  avg_contribution: number;
  median_contribution: number;
  max_amount: number;
  /** Share of contributions at >= 90% of the individual max limit for the cycle. */
  near_max_share: number;
  /** Date of the first and last observed contribution. */
  first_date: string | null;
  last_date: string | null;
  /** Tightest 14-day rolling window: total raised and how many days it spanned. */
  tightest_14d_total: number;
  tightest_14d_start: string | null;
  tightest_14d_end: string | null;
  /**
   * Heuristic score: high total + many distinct donors + high near-max share +
   * tight date window \u2192 strong bundling signal. Normalized 0\u2013100.
   */
  bundling_score: number;
  top_donors: Array<{ name: string; amount: number; date: string | null }>;
  /** Flag set when the profile fits the textbook bundler pattern. */
  textbook_flag: boolean;
}

export interface BundlerDetectionData {
  target: {
    committee_id: string;
    committee_name: string | null;
    candidate_id: string | null;
    candidate_name: string | null;
    cycle: number;
    individual_max: number;
  };
  employers_considered: number;
  employers_noise_excluded: number;
  top_clusters: BundlerCluster[];
}

// ---------------------------------------------------------------------------
// Per-cycle individual contribution maximum.
//
// Indexed for inflation; the FEC publishes the updated limits every odd
// year. Unknown cycles fall back to a conservative $3,300 so the
// "near max" share is still computable.
// ---------------------------------------------------------------------------

const INDIVIDUAL_MAX_BY_CYCLE: Record<number, number> = {
  2012: 2500,
  2014: 2600,
  2016: 2700,
  2018: 2700,
  2020: 2800,
  2022: 2900,
  2024: 3300,
  2026: 3500,
};

function individualMax(cycle: number): number {
  return INDIVIDUAL_MAX_BY_CYCLE[cycle] ?? 3300;
}

// ---------------------------------------------------------------------------
// Target resolution: accept a candidate name/id or a committee id.
// ---------------------------------------------------------------------------

async function resolveTarget(
  client: OpenFecClient,
  input: BundlerDetectionInput,
): Promise<{
  committeeId: string;
  committeeName: string | null;
  candidateId: string | null;
  candidateName: string | null;
}> {
  if (input.committeeId) {
    return {
      committeeId: input.committeeId.toUpperCase(),
      committeeName: null,
      candidateId: null,
      candidateName: null,
    };
  }
  if (!input.candidateId && !input.candidateQuery) {
    throw new Error("bundler-detection requires --committee-id, --candidate-id, or a candidate name");
  }
  const { results } = await searchCandidates(client, {
    q: input.candidateQuery,
    candidate_id: input.candidateId ? [input.candidateId] : undefined,
    election_year: [input.cycle],
    cycle: [input.cycle],
    per_page: 1,
  });
  const first = results[0];
  if (!first) throw new Error("bundler-detection: candidate not found");
  const pcs = (first.principal_committees ?? []) as Array<{ committee_id?: string }>;
  const principalId = pcs.map((p) => p?.committee_id).find((x): x is string => typeof x === "string");
  if (!principalId) {
    throw new Error(
      `bundler-detection: no principal committee for ${first.candidate_id} in cycle ${input.cycle}`,
    );
  }
  return {
    committeeId: principalId,
    committeeName: null,
    candidateId: first.candidate_id,
    candidateName: first.name,
  };
}

// ---------------------------------------------------------------------------
// Cluster analysis
// ---------------------------------------------------------------------------

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!;
}

function tightest14dWindow(
  txns: Array<{ date: Date; amount: number }>,
): { total: number; start: Date | null; end: Date | null } {
  if (txns.length === 0) return { total: 0, start: null, end: null };
  const sorted = [...txns].sort((a, b) => a.date.getTime() - b.date.getTime());
  const windowMs = 14 * 24 * 3600 * 1000;
  let bestTotal = 0;
  let bestStart: Date | null = null;
  let bestEnd: Date | null = null;
  let i = 0;
  let running = 0;
  for (let j = 0; j < sorted.length; j++) {
    running += sorted[j]!.amount;
    while (sorted[j]!.date.getTime() - sorted[i]!.date.getTime() > windowMs) {
      running -= sorted[i]!.amount;
      i++;
    }
    if (running > bestTotal) {
      bestTotal = running;
      bestStart = sorted[i]!.date;
      bestEnd = sorted[j]!.date;
    }
  }
  return { total: bestTotal, start: bestStart, end: bestEnd };
}

function buildCluster(
  employer: string,
  txns: ScheduleATx[],
  cycle: number,
): BundlerCluster {
  const max = individualMax(cycle);
  const parsed = txns
    .filter((t) => (t.contribution_receipt_amount ?? 0) > 0)
    .map((t) => ({
      amount: t.contribution_receipt_amount!,
      date: t.contribution_receipt_date ? new Date(t.contribution_receipt_date) : null,
      name: t.contributor_name ?? "",
    }));
  const amounts = parsed.map((p) => p.amount);
  const total = amounts.reduce((a, b) => a + b, 0);
  const donors = new Set(parsed.map((p) => p.name.trim().toUpperCase()));
  const nearMaxCount = amounts.filter((a) => a >= max * 0.9).length;
  const withDates = parsed.filter((p): p is { amount: number; date: Date; name: string } => p.date != null);
  withDates.sort((a, b) => a.date.getTime() - b.date.getTime());
  const window = tightest14dWindow(withDates);

  const topDonors = [...parsed]
    .sort((a, b) => b.amount - a.amount)
    .slice(0, 10)
    .map((p) => ({
      name: p.name,
      amount: p.amount,
      date: p.date ? p.date.toISOString().slice(0, 10) : null,
    }));

  // Heuristic bundling score (0\u2013100):
  //   - 40 points for high total given ($1M+)
  //   - 20 points for donor count \u2265 10
  //   - 20 points for near-max share \u2265 50%
  //   - 20 points for tightest_14d_total \u2265 50% of total (date-clustered)
  const donorBonus = donors.size >= 10 ? 20 : Math.min(donors.size * 2, 20);
  const moneyBonus = Math.min(40, (total / 1_000_000) * 40);
  const nearMaxBonus = txns.length > 0 ? 20 * Math.min(1, (nearMaxCount / txns.length) / 0.5) : 0;
  const tightnessBonus =
    total > 0 ? 20 * Math.min(1, window.total / total / 0.5) : 0;
  const bundling_score = Math.round(moneyBonus + donorBonus + nearMaxBonus + tightnessBonus);

  const textbook_flag =
    donors.size >= 10 &&
    nearMaxCount / Math.max(txns.length, 1) >= 0.5 &&
    total > 0 &&
    window.total / total >= 0.5;

  return {
    employer,
    total,
    donor_count: donors.size,
    txn_count: txns.length,
    avg_contribution: txns.length > 0 ? total / txns.length : 0,
    median_contribution: median(amounts),
    max_amount: amounts.length > 0 ? Math.max(...amounts) : 0,
    near_max_share: txns.length > 0 ? nearMaxCount / txns.length : 0,
    first_date: withDates[0]?.date.toISOString().slice(0, 10) ?? null,
    last_date: withDates[withDates.length - 1]?.date.toISOString().slice(0, 10) ?? null,
    tightest_14d_total: window.total,
    tightest_14d_start: window.start ? window.start.toISOString().slice(0, 10) : null,
    tightest_14d_end: window.end ? window.end.toISOString().slice(0, 10) : null,
    bundling_score,
    top_donors: topDonors,
    textbook_flag,
  };
}

// ---------------------------------------------------------------------------
// Markdown
// ---------------------------------------------------------------------------

function renderMarkdown(data: BundlerDetectionData, citations: Citation[]): string {
  const t = data.target;
  const lines: string[] = [];
  lines.push(
    `# ${t.candidate_name ?? t.committee_name ?? t.committee_id} \u2014 bundler detection (${t.cycle})`,
  );
  lines.push("");
  lines.push(
    `*Committee \`${t.committee_id}\`${t.candidate_id ? ` for candidate ${t.candidate_id}` : ""}. ` +
      `Individual contribution max for the cycle: ${fmtUsd(t.individual_max)}. ` +
      `This skill flags employer clusters that match the textbook bundler pattern \u2014 it is not an accusation.*`,
  );
  lines.push("");
  lines.push("## Summary");
  lines.push("");
  lines.push(
    `- Considered ${data.employers_considered} employers ranked by total given; excluded ${data.employers_noise_excluded} noise labels (SELF, RETIRED, etc.).`,
  );
  const textbook = data.top_clusters.filter((c) => c.textbook_flag);
  if (textbook.length > 0) {
    lines.push(`- **${textbook.length}** cluster(s) match the textbook bundler pattern (\u2265 10 donors, \u2265 50% at near-max, \u2265 50% of money in a 14-day window).`);
  } else {
    lines.push(`- No clusters met every textbook threshold. The ranked list below still surfaces money-dense employer blocs worth investigating.`);
  }
  lines.push("");

  lines.push("## Ranked employer clusters");
  lines.push("");
  lines.push("| # | Employer | Score | Total | Donors | Txns | Near-max | Tightest 14d | Flag |");
  lines.push("| :-: | --- | ---: | ---: | ---: | ---: | ---: | --- | :-: |");
  data.top_clusters.forEach((c, i) => {
    const window =
      c.tightest_14d_start && c.tightest_14d_end
        ? `${fmtUsd(c.tightest_14d_total)} (${c.tightest_14d_start}\u2192${c.tightest_14d_end})`
        : "\u2014";
    lines.push(
      `| ${i + 1} | ${c.employer} | ${c.bundling_score} | ${fmtUsd(c.total)} | ${c.donor_count} | ${c.txn_count} | ${fmtPct(c.near_max_share)} | ${window} | ${c.textbook_flag ? "\u2605" : ""} |`,
    );
  });
  lines.push("");

  for (const c of data.top_clusters.slice(0, 5)) {
    lines.push(`### ${c.employer}${c.textbook_flag ? " \u2014 textbook bundler signal" : ""}`);
    lines.push("");
    lines.push(
      `Total: **${fmtUsd(c.total)}** across ${c.donor_count} distinct donors (${c.txn_count} txns). ` +
        `Avg: ${fmtUsd(c.avg_contribution)}. Median: ${fmtUsd(c.median_contribution)}. ` +
        `${fmtPct(c.near_max_share)} at \u2265 90% of the ${fmtUsd(data.target.individual_max)} limit. ` +
        (c.first_date ? `Active ${c.first_date} \u2192 ${c.last_date}.` : ""),
    );
    lines.push("");
    if (c.top_donors.length > 0) {
      lines.push("| Donor | Amount | Date |");
      lines.push("| --- | ---: | --- |");
      for (const d of c.top_donors.slice(0, 5)) {
        lines.push(`| ${d.name} | ${fmtUsd(d.amount)} | ${d.date ?? "\u2014"} |`);
      }
      lines.push("");
    }
  }

  lines.push("## Methodology");
  lines.push("");
  lines.push(
    `- Starts from \`/schedules/schedule_a/by_employer\` ranked by total given to \`${t.committee_id}\` in cycle ${t.cycle}. Noise labels (SELF, RETIRED, NONE, NULL, HOMEMAKER, etc.) are excluded.`,
  );
  lines.push(
    `- For each top employer, fetches itemized contributions from \`/schedules/schedule_a\` filtered by \`contributor_employer\` to compute donor count, date clustering, and near-max share.`,
  );
  lines.push(
    `- **Score (0\u2013100):** 40 pts for \u2265 $1M total, 20 pts for \u2265 10 distinct donors, 20 pts for \u2265 50% near-max contributions, 20 pts for \u2265 50% of money within a 14-day window.`,
  );
  lines.push(
    `- **Textbook flag (\u2605):** requires all three structural conditions simultaneously (donor count, near-max share, date clustering). Presence of the flag is a pattern match, not a legal finding.`,
  );
  lines.push("");

  lines.push("## Sources");
  lines.push("");
  for (const c of citations) lines.push(`- **[${c.key}]** ${c.description} \u2014 ${c.url}`);
  lines.push("");
  lines.push("---");
  lines.push("");
  lines.push(
    `*Generated by fec-analyst on ${new Date().toISOString().slice(0, 10)}. Data from OpenFEC. Neutrality-by-construction: the same score and flag criteria apply to every committee regardless of party.*`,
  );
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Entrypoint
// ---------------------------------------------------------------------------

export interface BundlerDetectionInput {
  committeeId?: string;
  candidateId?: string;
  candidateQuery?: string;
  cycle: number;
  /** Number of top employers to deep-dive. Default 10. */
  topEmployerCount?: number;
  /** Per-employer contribution fetch cap. Default 300. */
  perEmployerCap?: number;
}

export async function runBundlerDetection(
  client: OpenFecClient,
  input: BundlerDetectionInput,
): Promise<Brief<BundlerDetectionData>> {
  const top = input.topEmployerCount ?? 10;
  const perCap = input.perEmployerCap ?? 300;

  const target = await resolveTarget(client, input);

  // Step 1: top employers.
  const byEmployer = await getScheduleAByEmployer(client, {
    committee_id: [target.committeeId],
    cycle: input.cycle,
    per_page: 100,
  });
  const total_considered = byEmployer.length;
  const filtered = byEmployer.filter((r) => !isNoiseEmployer(r.employer));
  const noise_excluded = total_considered - filtered.length;
  const topEmployers = filtered.slice(0, top);

  // Step 2: drill into each top employer's itemized contributions (with
  // date + amount) so we can cluster. Sequential to respect the 60/min
  // window \u2014 the client's rate limiter handles pacing.
  const clusters: BundlerCluster[] = [];
  for (const e of topEmployers) {
    const employer = e.employer ?? "";
    if (!employer) continue;
    const collected: ScheduleATx[] = [];
    let cursor: Record<string, string> | null = null;
    let guard = 0;
    while (collected.length < perCap && guard < 5) {
      const page = await searchScheduleA(client, {
        committee_id: [target.committeeId],
        contributor_employer: employer,
        two_year_transaction_period: [input.cycle],
        per_page: 100,
        cursor,
      });
      for (const t of page.results) collected.push(t);
      if (!page.nextCursor || page.results.length < 100) break;
      cursor = page.nextCursor;
      guard += 1;
    }
    clusters.push(buildCluster(employer, collected.slice(0, perCap), input.cycle));
  }

  clusters.sort((a, b) => b.bundling_score - a.bundling_score);

  const data: BundlerDetectionData = {
    target: {
      committee_id: target.committeeId,
      committee_name: target.committeeName,
      candidate_id: target.candidateId,
      candidate_name: target.candidateName,
      cycle: input.cycle,
      individual_max: individualMax(input.cycle),
    },
    employers_considered: total_considered,
    employers_noise_excluded: noise_excluded,
    top_clusters: clusters,
  };

  const citations: Citation[] = [
    {
      key: "by_employer",
      description: `Schedule A by employer for ${target.committeeId}, cycle ${input.cycle}`,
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
