/**
 * geo-flow \u2014 where a committee's (or candidate's) donations came from.
 *
 * Given a committee_id (or a candidate name we resolve to a principal
 * committee), aggregates Schedule A individual contributions by zip code
 * and state. Surfaces:
 *   - top zip codes (the actual money-dense neighborhoods)
 *   - state totals + shares, with in-state vs out-of-state for a
 *     home-state reference if provided
 *   - zip concentration score \u2014 what share comes from the top 10 zips
 *
 * In-district classification for House races requires a zip-to-district
 * mapping we don't bundle yet; that comes with the congressional relations
 * file in a later pass.
 */

import {
  getScheduleAByState,
  getScheduleAByZip,
  searchCandidates,
} from "../core/openfec-endpoints.ts";
import type { OpenFecClient } from "../core/openfec-client.ts";
import type { Brief, Citation, EntityId } from "../core/types.ts";
import { fmtPct, fmtUsd } from "../core/types.ts";

export const SKILL_NAME = "geo-flow";
export const SCHEMA_VERSION = 1;

export interface GeoFlowInput {
  /** Committee FEC id (preferred). */
  committeeId?: string;
  /** Candidate FEC id \u2014 we look up their principal committees. */
  candidateId?: string;
  /** Candidate name to resolve if no id given. */
  candidateQuery?: string;
  cycle: number;
  /** Home-state code for the in-state/out-of-state callout. */
  homeState?: string;
  /** Max zips to surface (default 20). */
  topZipCount?: number;
}

export interface GeoFlowData {
  scope: {
    committee_ids: string[];
    home_state: string | null;
    cycle: number;
  };
  totals: {
    receipts_by_zip: number;
    receipts_by_state: number;
    in_state_total: number;
    out_of_state_total: number;
    out_of_state_share: number | null;
    top_zip_share: number | null;
    top10_zip_share: number | null;
  };
  top_zips: Array<{
    zip: string;
    state: string | null;
    total: number;
    count: number | null;
    share: number | null;
  }>;
  by_state: Array<{
    state: string;
    total: number;
    count: number | null;
    share: number | null;
  }>;
}

async function resolveCommitteeIds(
  client: OpenFecClient,
  input: GeoFlowInput,
): Promise<{ ids: string[]; homeState: string | null }> {
  if (input.committeeId) {
    return { ids: [input.committeeId.toUpperCase()], homeState: input.homeState ?? null };
  }
  if (input.candidateId || input.candidateQuery) {
    const { results } = await searchCandidates(client, {
      q: input.candidateQuery,
      candidate_id: input.candidateId ? [input.candidateId] : undefined,
      cycle: [input.cycle],
      per_page: 1,
    });
    const first = results[0];
    if (!first) throw new Error("candidate not found for geo-flow");
    // Use the principal_committees list when provided, otherwise fall back.
    const pcs = (first.principal_committees ?? []) as Array<{ committee_id?: string }>;
    const ids = pcs
      .map((p) => p?.committee_id)
      .filter((x): x is string => typeof x === "string");
    if (ids.length === 0) {
      throw new Error(`no principal committees on record for ${first.candidate_id} (${first.name}) in cycle ${input.cycle}`);
    }
    return { ids, homeState: input.homeState ?? first.state ?? null };
  }
  throw new Error("geo-flow requires --committee-id, --candidate-id, or a name to resolve");
}

function renderMarkdown(
  entity: EntityId,
  data: GeoFlowData,
  citations: Citation[],
): string {
  const lines: string[] = [];
  lines.push(`# ${entity.display} \u2014 geo-flow (${data.scope.cycle})`);
  lines.push("");
  lines.push(
    `*Donor geography for committee(s) ${data.scope.committee_ids.join(", ")}${data.scope.home_state ? ` \u2014 home state: ${data.scope.home_state}` : ""}. Zip rows are aggregated from FEC Schedule A itemized contributions.*`,
  );
  lines.push("");
  lines.push("## Summary");
  lines.push("");
  const bullets: string[] = [];
  if (data.scope.home_state) {
    bullets.push(
      `In-state (${data.scope.home_state}): **${fmtUsd(data.totals.in_state_total)}** \u00b7 Out-of-state: **${fmtUsd(data.totals.out_of_state_total)}** (${data.totals.out_of_state_share != null ? fmtPct(data.totals.out_of_state_share) : "\u2014"}).`,
    );
  }
  if (data.totals.top_zip_share != null) {
    bullets.push(
      `Top single zip accounts for **${fmtPct(data.totals.top_zip_share)}** of zip-attributed receipts; top 10 account for **${fmtPct(data.totals.top10_zip_share ?? 0)}**.`,
    );
  }
  if (data.top_zips[0]) {
    const z = data.top_zips[0];
    bullets.push(
      `Largest single zip cluster: **${z.zip}${z.state ? ` (${z.state})` : ""}** \u2014 ${fmtUsd(z.total)} across ${z.count ?? "?"} contributions.`,
    );
  }
  for (const b of bullets) lines.push(`- ${b}`);
  lines.push("");

  lines.push("## Top zip codes");
  lines.push("");
  lines.push("| Zip | State | Amount | Donors | Share |");
  lines.push("| --- | :-: | ---: | ---: | ---: |");
  for (const z of data.top_zips) {
    lines.push(
      `| ${z.zip} | ${z.state ?? "\u2014"} | ${fmtUsd(z.total)} | ${z.count ?? "\u2014"} | ${z.share != null ? fmtPct(z.share) : "\u2014"} |`,
    );
  }
  lines.push("");

  lines.push("## By state");
  lines.push("");
  lines.push("| State | Amount | Donors | Share |");
  lines.push("| --- | ---: | ---: | ---: |");
  for (const s of data.by_state.slice(0, 20)) {
    lines.push(
      `| ${s.state} | ${fmtUsd(s.total)} | ${s.count ?? "\u2014"} | ${s.share != null ? fmtPct(s.share) : "\u2014"} |`,
    );
  }
  lines.push("");

  lines.push("## Sources");
  lines.push("");
  for (const c of citations) lines.push(`- **[${c.key}]** ${c.description} \u2014 ${c.url}`);
  lines.push("");
  lines.push("---");
  lines.push("");
  lines.push(
    `*Generated by fec-analyst on ${new Date().toISOString().slice(0, 10)}. In-district (vs. in-state) classification comes with a future release.*`,
  );
  return lines.join("\n");
}

export async function runGeoFlow(
  client: OpenFecClient,
  input: GeoFlowInput,
): Promise<Brief<GeoFlowData>> {
  const { ids, homeState } = await resolveCommitteeIds(client, input);
  const topZipCount = input.topZipCount ?? 20;

  const [byZip, byState] = await Promise.all([
    getScheduleAByZip(client, {
      committee_id: ids,
      cycle: input.cycle,
      per_page: Math.max(topZipCount, 100),
    }),
    getScheduleAByState(client, {
      committee_id: ids,
      cycle: input.cycle,
      per_page: 60,
    }),
  ]);

  const zipRows = byZip
    .filter((r) => r.zip && r.total != null && r.total > 0)
    .map((r) => ({
      zip: (r.zip ?? "").slice(0, 5),
      state: r.state ?? null,
      total: r.total ?? 0,
      count: r.count ?? null,
    }));
  zipRows.sort((a, b) => b.total - a.total);
  const zipGrand = zipRows.reduce((a, b) => a + b.total, 0);

  const stateRows = byState
    .filter((r) => r.state && r.total != null && r.total > 0)
    .map((r) => ({
      state: r.state!,
      total: r.total!,
      count: r.count ?? null,
    }));
  stateRows.sort((a, b) => b.total - a.total);
  const stateGrand = stateRows.reduce((a, b) => a + b.total, 0);

  const inStateTotal = homeState
    ? stateRows.filter((r) => r.state === homeState).reduce((a, b) => a + b.total, 0)
    : 0;
  const outOfStateTotal = stateGrand - inStateTotal;

  const top10 = zipRows.slice(0, 10);
  const data: GeoFlowData = {
    scope: {
      committee_ids: ids,
      home_state: homeState,
      cycle: input.cycle,
    },
    totals: {
      receipts_by_zip: zipGrand,
      receipts_by_state: stateGrand,
      in_state_total: inStateTotal,
      out_of_state_total: outOfStateTotal,
      out_of_state_share: stateGrand > 0 ? outOfStateTotal / stateGrand : null,
      top_zip_share: zipGrand > 0 && zipRows[0] ? zipRows[0].total / zipGrand : null,
      top10_zip_share:
        zipGrand > 0 ? top10.reduce((a, z) => a + z.total, 0) / zipGrand : null,
    },
    top_zips: zipRows.slice(0, topZipCount).map((z) => ({
      zip: z.zip,
      state: z.state,
      total: z.total,
      count: z.count,
      share: zipGrand > 0 ? z.total / zipGrand : null,
    })),
    by_state: stateRows.slice(0, 20).map((s) => ({
      state: s.state,
      total: s.total,
      count: s.count,
      share: stateGrand > 0 ? s.total / stateGrand : null,
    })),
  };

  const entity: EntityId = {
    kind: "committee",
    id: ids[0] ?? "unknown",
    display: ids.join(", "),
  };

  const citations: Citation[] = ids.map((id) => ({
    key: `cmte_${id}`,
    description: `Schedule A by zip for ${id}, cycle ${input.cycle}`,
    url: `https://www.fec.gov/data/receipts/individual-contributions/?committee_id=${id}&cycle=${input.cycle}`,
  }));

  const markdown = renderMarkdown(entity, data, citations);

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
