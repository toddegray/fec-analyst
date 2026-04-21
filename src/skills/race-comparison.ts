/**
 * race-comparison \u2014 side-by-side finance posture across all candidates
 * in a race (state + office [+ district] + cycle).
 *
 * Strategy:
 *   1. /candidates/search with state + office + district + cycle filters to
 *      enumerate every candidate in the race
 *   2. run candidate-brief against each (reusing cached OpenFEC responses and
 *      any persisted brief, so this is cheap after the first pass)
 *   3. compose a comparison table that highlights receipts, COH, burn,
 *      small-dollar share, out-of-state share per candidate
 *
 * Neutrality: candidates are listed alphabetically by last name, not ranked
 * or editorialized. The "leader" call-out is a mechanical "highest-receipts"
 * fact with no implied judgment.
 */

import {
  runCandidateBrief,
  type CandidateBriefData,
} from "./candidate-brief.ts";
import { searchCandidates } from "../core/openfec-endpoints.ts";
import type { OpenFecClient } from "../core/openfec-client.ts";
import type { Brief, Citation, EntityId } from "../core/types.ts";
import { fmtPct, fmtUsd } from "../core/types.ts";
import type { DbClient } from "../db/engine.ts";
import {
  entityKey,
  loadLatestBrief,
  saveBrief,
  upsertEntity,
} from "../db/repos.ts";

export const SKILL_NAME = "race-comparison";
export const SCHEMA_VERSION = 1;

export type Office = "P" | "S" | "H";

export interface RaceComparisonInput {
  state: string;        // two-letter state code; "US" for presidential
  office: Office;
  district?: string;    // required for House; ignored otherwise
  cycle: number;
  /** Max candidates to fetch briefs for (protects API quota on crowded primaries). */
  maxCandidates?: number;
}

export interface RaceCandidateRow {
  candidate_id: string;
  name: string;
  party: string | null;
  incumbent_challenge: string | null;
  receipts: number | null;
  disbursements: number | null;
  cash_on_hand: number | null;
  burn_rate: number | null;
  small_dollar_share: number | null;
  max_out_share: number | null;
  out_of_state_share: number | null;
  in_state_total: number | null;
  top_state: string | null;
}

export interface RaceComparisonData {
  race: {
    state: string;
    office: Office;
    office_full: string;
    district: string | null;
    cycle: number;
    label: string;
  };
  candidate_count_found: number;
  candidates: RaceCandidateRow[];
  headline: string;
}

const OFFICE_FULL: Record<Office, string> = {
  P: "President",
  S: "U.S. Senate",
  H: "U.S. House",
};

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function partyShort(p: string | null): string {
  if (!p) return "?";
  const m: Record<string, string> = {
    DEM: "D",
    REP: "R",
    IND: "I",
    LIB: "L",
    GRE: "G",
    CON: "C",
    NPA: "NPA",
  };
  return m[p] ?? p;
}

function renderMarkdown(data: RaceComparisonData, citations: Citation[]): string {
  const lines: string[] = [];
  lines.push(`# Race comparison \u2014 ${data.race.label} (${data.race.cycle})`);
  lines.push("");
  lines.push(
    `*${data.candidate_count_found} active candidate(s) matching state ${data.race.state}, office ${data.race.office_full}${data.race.district ? `, district ${data.race.district}` : ""} for the ${data.race.cycle} cycle. Listed alphabetically; neutrality-by-construction.*`,
  );
  lines.push("");
  lines.push("## Headline");
  lines.push("");
  lines.push(data.headline);
  lines.push("");
  lines.push("## Financial posture \u2014 side by side");
  lines.push("");
  lines.push("| Candidate | Party | Receipts | Disb. | COH | Burn | Small-$ | $2k+ | Out-of-state |");
  lines.push("| --- | :-: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
  for (const c of data.candidates) {
    lines.push(
      `| ${c.name} | ${partyShort(c.party)} | ${c.receipts != null ? fmtUsd(c.receipts) : "\u2014"} | ${c.disbursements != null ? fmtUsd(c.disbursements) : "\u2014"} | ${c.cash_on_hand != null ? fmtUsd(c.cash_on_hand) : "\u2014"} | ${c.burn_rate != null ? fmtPct(c.burn_rate) : "\u2014"} | ${c.small_dollar_share != null ? fmtPct(c.small_dollar_share) : "\u2014"} | ${c.max_out_share != null ? fmtPct(c.max_out_share) : "\u2014"} | ${c.out_of_state_share != null ? fmtPct(c.out_of_state_share) : "\u2014"} |`,
    );
  }
  lines.push("");
  lines.push("## Notes");
  lines.push("");
  lines.push(
    `- **Small-$** = donation dollars in the <$200 bucket divided by total Schedule A receipts.`,
  );
  lines.push(
    `- **$2k+** = donation dollars at $2,000 or above divided by total Schedule A receipts.`,
  );
  lines.push(
    `- **Out-of-state** = itemized individual contributions from outside the candidate's home state, as a share of all state-attributed receipts to the principal committee.`,
  );
  lines.push(
    `- Candidates are listed alphabetically; rankings are not editorialized. The "headline" is a mechanical fact ("largest receipts"), not a prediction.`,
  );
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
// Entrypoint
// ---------------------------------------------------------------------------

async function loadOrBuildCandidateBrief(
  db: DbClient,
  client: OpenFecClient,
  candidateId: string,
  cycle: number,
): Promise<Brief<CandidateBriefData>> {
  const cached = await loadLatestBrief<CandidateBriefData>(db, {
    entity_id: entityKey("candidate", candidateId),
    skill: "candidate-brief",
    cycle,
  });
  if (cached) return cached;
  const fresh = await runCandidateBrief(client, {
    query: candidateId,
    candidateId,
    cycle,
  });
  await upsertEntity(db, {
    kind: "candidate",
    id: candidateId,
    display: fresh.entity.display,
    fec_id: candidateId,
    metadata: {
      party: fresh.data.candidate.party,
      office: fresh.data.candidate.office,
      state: fresh.data.candidate.state,
      district: fresh.data.candidate.district,
    },
  });
  await saveBrief(db, fresh);
  return fresh;
}

export async function runRaceComparison(
  db: DbClient,
  client: OpenFecClient,
  input: RaceComparisonInput,
): Promise<Brief<RaceComparisonData>> {
  const max = input.maxCandidates ?? 30;

  const { results } = await searchCandidates(client, {
    state: input.office === "P" ? undefined : [input.state],
    office: [input.office],
    // Filter by election year, not by two-year reporting cycle. Using `cycle`
    // alone returns anyone whose filing window overlaps the cycle \u2014 including
    // retired incumbents and next-cycle candidates who happen to have touched
    // the window. `election_year` restricts to people actually on the ballot.
    election_year: [input.cycle],
    cycle: [input.cycle],
    per_page: Math.min(max * 2, 100),
  });
  // For House, filter to the given district.
  const filtered = results.filter((r) => {
    if (input.office === "H" && input.district) {
      return (r.district ?? "").padStart(2, "0") === input.district.padStart(2, "0");
    }
    return true;
  });
  // Strictly filter to candidates running in this cycle: election_years must
  // include the requested year. Fallback to the cycles array is removed \u2014
  // cycles is too permissive (captures any filing-window overlap).
  const active = filtered.filter((r) => r.election_years?.includes(input.cycle));
  // Dedupe by candidate_id.
  const byId = new Map<string, (typeof active)[number]>();
  for (const r of active) if (!byId.has(r.candidate_id)) byId.set(r.candidate_id, r);
  const deduped = Array.from(byId.values()).slice(0, max);
  deduped.sort((a, b) => {
    const aLast = (a.name.split(",")[0] ?? a.name).toUpperCase();
    const bLast = (b.name.split(",")[0] ?? b.name).toUpperCase();
    return aLast.localeCompare(bLast);
  });

  const briefs = await Promise.all(
    deduped.map((c) => loadOrBuildCandidateBrief(db, client, c.candidate_id, input.cycle)),
  );

  const rows: RaceCandidateRow[] = briefs.map((b) => {
    const d = b.data;
    const topState = d.geography.top_states[0] ?? null;
    return {
      candidate_id: d.candidate.candidate_id,
      name: d.candidate.name,
      party: d.candidate.party,
      incumbent_challenge: d.candidate.incumbent_challenge,
      receipts: d.topline.receipts,
      disbursements: d.topline.disbursements,
      cash_on_hand: d.topline.cash_on_hand,
      burn_rate: d.topline.burn_rate,
      small_dollar_share: d.small_dollar_share,
      max_out_share: d.max_out_share,
      out_of_state_share: d.geography.out_of_state_share,
      in_state_total: d.geography.in_state_total,
      top_state: topState ? topState.state : null,
    };
  });

  const leader = [...rows]
    .filter((r) => r.receipts != null)
    .sort((a, b) => (b.receipts ?? 0) - (a.receipts ?? 0))[0];
  const totalRaised = rows.reduce((a, r) => a + (r.receipts ?? 0), 0);
  const headline = leader
    ? `Largest receipts: **${leader.name}** (${partyShort(leader.party)}) at ${fmtUsd(leader.receipts ?? 0)}, ` +
      `out of ${fmtUsd(totalRaised)} raised across all ${rows.length} candidates.`
    : `No receipts data available for the ${rows.length} candidate(s) found.`;

  const raceLabel =
    input.office === "P"
      ? `Presidential ${input.cycle}`
      : input.office === "S"
        ? `${input.state} U.S. Senate ${input.cycle}`
        : `${input.state}-${(input.district ?? "??").padStart(2, "0")} U.S. House ${input.cycle}`;

  const data: RaceComparisonData = {
    race: {
      state: input.state,
      office: input.office,
      office_full: OFFICE_FULL[input.office],
      district: input.district ?? null,
      cycle: input.cycle,
      label: raceLabel,
    },
    candidate_count_found: rows.length,
    candidates: rows,
    headline,
  };

  const entity: EntityId = {
    kind: "race",
    id: `${input.state}-${input.office}${input.district ? `-${input.district}` : ""}-${input.cycle}`,
    display: raceLabel,
  };

  const citations: Citation[] = [
    {
      key: "candidates",
      description: `Candidates matching state=${input.state}, office=${input.office}${input.district ? `, district=${input.district}` : ""}, cycle=${input.cycle}`,
      url: `https://www.fec.gov/data/candidates/${input.office === "P" ? "president" : input.office === "S" ? "senate" : "house"}/?cycle=${input.cycle}&state=${input.state}${input.district ? `&district=${input.district}` : ""}`,
    },
    ...rows.map((r) => ({
      key: `cand_${r.candidate_id}`,
      description: `${r.name} (${r.candidate_id}) candidate totals`,
      url: `https://www.fec.gov/data/candidate/${r.candidate_id}/?cycle=${input.cycle}`,
    })),
  ];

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
