/**
 * dark-money-trace \u2014 follow a super PAC's independent expenditures to the
 * candidates it supported or opposed.
 *
 * Given a committee id + cycle, paginates /schedules/schedule_e aggregating
 * by (candidate, support_oppose_indicator). Produces:
 *   - ranked list of candidates supported (dollars spent for them)
 *   - ranked list of candidates opposed (dollars spent against them)
 *   - top ad vendors (payees)
 *   - dollars by cycle month (spend curve)
 *
 * Paginates up to `maxTxns` transactions (default 3,000). This covers
 * virtually all super PACs per cycle; the cap is documented in the output
 * when we hit it.
 *
 * Neutrality: supports and opposes are rendered the same way, alphabetically
 * then by dollar, without editorial framing. The skill doesn't infer intent;
 * the support_oppose_indicator is what the committee filed.
 */

import {
  searchCommittees,
  searchScheduleE,
  type ScheduleEItem,
} from "../core/openfec-endpoints.ts";
import type { OpenFecClient } from "../core/openfec-client.ts";
import type { Brief, Citation, EntityId } from "../core/types.ts";
import { fmtPct, fmtUsd } from "../core/types.ts";

export const SKILL_NAME = "dark-money-trace";
export const SCHEMA_VERSION = 1;

// ---------------------------------------------------------------------------
// Data envelope
// ---------------------------------------------------------------------------

export interface IeTarget {
  candidate_id: string | null;
  candidate_name: string | null;
  candidate_party: string | null;
  candidate_office: string | null;
  candidate_state: string | null;
  candidate_district: string | null;
  /** "S" = supported, "O" = opposed. */
  direction: "S" | "O";
  total: number;
  txn_count: number;
  share_of_ie: number | null;
  first_date: string | null;
  last_date: string | null;
}

export interface VendorRow {
  payee: string;
  payee_state: string | null;
  total: number;
  txn_count: number;
  share_of_ie: number | null;
}

export interface DarkMoneyTraceData {
  spender: {
    committee_id: string;
    committee_name: string | null;
    committee_type_full: string | null;
    affiliated_committee_name: string | null;
    cycle: number;
  };
  totals: {
    ie_total: number;
    ie_support_total: number;
    ie_oppose_total: number;
    txn_count: number;
    txn_count_fetched: number;
    truncated: boolean;
    first_date: string | null;
    last_date: string | null;
  };
  supported: IeTarget[];
  opposed: IeTarget[];
  top_vendors: VendorRow[];
  /** Monthly spend curve (YYYY-MM \u2192 total) for the top 12 months. */
  by_month: Array<{ month: string; total: number; txn_count: number }>;
}

// ---------------------------------------------------------------------------
// Target resolution
// ---------------------------------------------------------------------------

async function resolveSpender(
  client: OpenFecClient,
  input: DarkMoneyTraceInput,
): Promise<{
  committeeId: string;
  committeeName: string | null;
  committeeTypeFull: string | null;
  affiliatedCommitteeName: string | null;
}> {
  if (input.committeeId) {
    const rows = await searchCommittees(client, {
      committee_id: [input.committeeId.toUpperCase()],
      per_page: 1,
    });
    const row = rows[0];
    return {
      committeeId: input.committeeId.toUpperCase(),
      committeeName: row?.name ?? null,
      committeeTypeFull: row?.committee_type_full ?? null,
      affiliatedCommitteeName: row?.affiliated_committee_name ?? null,
    };
  }
  if (!input.query) {
    throw new Error("dark-money-trace requires --committee-id or a committee name");
  }
  const rows = await searchCommittees(client, { q: input.query, cycle: [input.cycle], per_page: 1 });
  const row = rows[0];
  if (!row) throw new Error(`dark-money-trace: no committee matched "${input.query}"`);
  return {
    committeeId: row.committee_id,
    committeeName: row.name ?? null,
    committeeTypeFull: row.committee_type_full ?? null,
    affiliatedCommitteeName: row.affiliated_committee_name ?? null,
  };
}

// ---------------------------------------------------------------------------
// Aggregation
// ---------------------------------------------------------------------------

interface TargetAccumulator {
  candidate_id: string | null;
  candidate_name: string | null;
  candidate_party: string | null;
  candidate_office: string | null;
  candidate_state: string | null;
  candidate_district: string | null;
  direction: "S" | "O";
  total: number;
  txn_count: number;
  first_date: Date | null;
  last_date: Date | null;
}

function accumulateTargets(items: ScheduleEItem[]): Map<string, TargetAccumulator> {
  const acc = new Map<string, TargetAccumulator>();
  for (const it of items) {
    if (it.memoed_subtotal) continue;                  // skip memo aggregation rows
    const dir = (it.support_oppose_indicator ?? "") as "S" | "O";
    if (dir !== "S" && dir !== "O") continue;          // only supports/opposes \u2014 ignore blanks
    const candId = it.candidate_id ?? "unknown";
    const key = `${candId}|${dir}`;
    const existing = acc.get(key);
    const amount = it.expenditure_amount ?? 0;
    const when = it.expenditure_date ? new Date(it.expenditure_date) : null;
    if (existing) {
      existing.total += amount;
      existing.txn_count += 1;
      if (when && (!existing.first_date || when < existing.first_date)) existing.first_date = when;
      if (when && (!existing.last_date || when > existing.last_date)) existing.last_date = when;
    } else {
      acc.set(key, {
        candidate_id: it.candidate_id ?? null,
        candidate_name: it.candidate_name ?? null,
        candidate_party: it.candidate_party ?? null,
        candidate_office: it.candidate_office ?? null,
        candidate_state: it.candidate_office_state ?? null,
        candidate_district: it.candidate_office_district ?? null,
        direction: dir,
        total: amount,
        txn_count: 1,
        first_date: when,
        last_date: when,
      });
    }
  }
  return acc;
}

function accumulateVendors(items: ScheduleEItem[]): Map<string, { payee: string; state: string | null; total: number; count: number }> {
  const map = new Map<string, { payee: string; state: string | null; total: number; count: number }>();
  for (const it of items) {
    if (it.memoed_subtotal) continue;
    const name = it.payee_name ?? "";
    if (!name) continue;
    const key = name.toUpperCase();
    const prev = map.get(key);
    const amt = it.expenditure_amount ?? 0;
    if (prev) {
      prev.total += amt;
      prev.count += 1;
    } else {
      map.set(key, { payee: name, state: it.payee_state ?? null, total: amt, count: 1 });
    }
  }
  return map;
}

function accumulateMonths(items: ScheduleEItem[]): Map<string, { total: number; count: number }> {
  const map = new Map<string, { total: number; count: number }>();
  for (const it of items) {
    if (it.memoed_subtotal) continue;
    const when = it.expenditure_date;
    if (!when) continue;
    const ym = when.slice(0, 7);
    const prev = map.get(ym);
    const amt = it.expenditure_amount ?? 0;
    if (prev) {
      prev.total += amt;
      prev.count += 1;
    } else {
      map.set(ym, { total: amt, count: 1 });
    }
  }
  return map;
}

// ---------------------------------------------------------------------------
// Markdown
// ---------------------------------------------------------------------------

function partyShort(p: string | null): string {
  if (!p) return "?";
  const m: Record<string, string> = { DEM: "D", REP: "R", IND: "I", LIB: "L", GRE: "G" };
  return m[p] ?? p;
}

function seatLabel(t: { candidate_office: string | null; candidate_state: string | null; candidate_district: string | null }): string {
  if (t.candidate_office === "H") return `${t.candidate_state ?? "?"}-${t.candidate_district ?? "??"}`;
  if (t.candidate_office === "S") return `${t.candidate_state ?? "?"}-SEN`;
  if (t.candidate_office === "P") return "PRES";
  return t.candidate_state ?? "?";
}

function renderMarkdown(data: DarkMoneyTraceData, citations: Citation[]): string {
  const s = data.spender;
  const lines: string[] = [];
  lines.push(`# ${s.committee_name ?? s.committee_id} \u2014 dark-money trace (${s.cycle})`);
  lines.push("");
  lines.push(
    `*${s.committee_type_full ?? "Committee"} \`${s.committee_id}\`${s.affiliated_committee_name ? ` \u00b7 affiliated: ${s.affiliated_committee_name}` : ""}. ` +
      `Schedule E independent expenditures, aggregated by target candidate and direction (support / oppose).*`,
  );
  lines.push("");

  lines.push("## Summary");
  lines.push("");
  lines.push(
    `- Total IE: **${fmtUsd(data.totals.ie_total)}** across ${data.totals.txn_count} reported transactions (${data.totals.txn_count_fetched} fetched${data.totals.truncated ? ", sample truncated at cap" : ""}).`,
  );
  lines.push(
    `- Supporting: **${fmtUsd(data.totals.ie_support_total)}** \u00b7 Opposing: **${fmtUsd(data.totals.ie_oppose_total)}** (${data.totals.ie_total > 0 ? fmtPct(data.totals.ie_oppose_total / data.totals.ie_total) : "\u2014"} of total IE is oppose-spending).`,
  );
  if (data.totals.first_date) {
    lines.push(`- Activity span: ${data.totals.first_date} \u2192 ${data.totals.last_date}.`);
  }
  const topSupport = data.supported[0];
  const topOppose = data.opposed[0];
  if (topSupport) {
    lines.push(
      `- Largest support target: **${topSupport.candidate_name ?? topSupport.candidate_id}** (${partyShort(topSupport.candidate_party)}, ${seatLabel(topSupport)}) \u2014 ${fmtUsd(topSupport.total)}.`,
    );
  }
  if (topOppose) {
    lines.push(
      `- Largest oppose target: **${topOppose.candidate_name ?? topOppose.candidate_id}** (${partyShort(topOppose.candidate_party)}, ${seatLabel(topOppose)}) \u2014 ${fmtUsd(topOppose.total)}.`,
    );
  }
  lines.push("");

  if (data.supported.length > 0) {
    lines.push("## Top candidates supported");
    lines.push("");
    lines.push("| # | Candidate | Party | Seat | Amount | Share | Txns | First \u2192 Last |");
    lines.push("| :-: | --- | :-: | :-: | ---: | ---: | ---: | --- |");
    data.supported.slice(0, 15).forEach((t, i) => {
      lines.push(
        `| ${i + 1} | ${t.candidate_name ?? t.candidate_id ?? "?"} | ${partyShort(t.candidate_party)} | ${seatLabel(t)} | ${fmtUsd(t.total)} | ${t.share_of_ie != null ? fmtPct(t.share_of_ie) : "\u2014"} | ${t.txn_count} | ${t.first_date ?? "\u2014"} \u2192 ${t.last_date ?? "\u2014"} |`,
      );
    });
    lines.push("");
  }

  if (data.opposed.length > 0) {
    lines.push("## Top candidates opposed");
    lines.push("");
    lines.push("| # | Candidate | Party | Seat | Amount | Share | Txns | First \u2192 Last |");
    lines.push("| :-: | --- | :-: | :-: | ---: | ---: | ---: | --- |");
    data.opposed.slice(0, 15).forEach((t, i) => {
      lines.push(
        `| ${i + 1} | ${t.candidate_name ?? t.candidate_id ?? "?"} | ${partyShort(t.candidate_party)} | ${seatLabel(t)} | ${fmtUsd(t.total)} | ${t.share_of_ie != null ? fmtPct(t.share_of_ie) : "\u2014"} | ${t.txn_count} | ${t.first_date ?? "\u2014"} \u2192 ${t.last_date ?? "\u2014"} |`,
      );
    });
    lines.push("");
  }

  if (data.top_vendors.length > 0) {
    lines.push("## Top ad vendors (payees)");
    lines.push("");
    lines.push("| # | Vendor | State | Amount | Share | Txns |");
    lines.push("| :-: | --- | :-: | ---: | ---: | ---: |");
    data.top_vendors.slice(0, 10).forEach((v, i) => {
      lines.push(
        `| ${i + 1} | ${v.payee} | ${v.payee_state ?? "\u2014"} | ${fmtUsd(v.total)} | ${v.share_of_ie != null ? fmtPct(v.share_of_ie) : "\u2014"} | ${v.txn_count} |`,
      );
    });
    lines.push("");
  }

  if (data.by_month.length > 0) {
    lines.push("## Monthly IE spend");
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
    `*Generated by fec-analyst on ${new Date().toISOString().slice(0, 10)}. Data from OpenFEC Schedule E. Support/oppose direction is what the committee itself filed \u2014 this skill does not infer intent.*`,
  );
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Entrypoint
// ---------------------------------------------------------------------------

export interface DarkMoneyTraceInput {
  committeeId?: string;
  query?: string;
  cycle: number;
  /** Max transactions to fetch. Default 3,000 (~30 API calls at page=100). */
  maxTxns?: number;
}

export async function runDarkMoneyTrace(
  client: OpenFecClient,
  input: DarkMoneyTraceInput,
): Promise<Brief<DarkMoneyTraceData>> {
  const maxTxns = input.maxTxns ?? 3000;
  const pageSize = 100;

  const spender = await resolveSpender(client, input);

  const collected: ScheduleEItem[] = [];
  let cursor: Record<string, string> | null = null;
  let total = 0;
  let guard = 0;
  while (collected.length < maxTxns && guard < 60) {
    const page = await searchScheduleE(client, {
      committee_id: [spender.committeeId],
      cycle: input.cycle,
      per_page: pageSize,
      cursor,
    });
    total = page.total;
    for (const t of page.results) collected.push(t);
    if (!page.nextCursor || page.results.length < pageSize) break;
    cursor = page.nextCursor;
    guard += 1;
  }
  const sampled = collected.slice(0, maxTxns);

  // Overall totals
  const ie_total = sampled.reduce((a, x) => a + (x.memoed_subtotal ? 0 : x.expenditure_amount ?? 0), 0);
  const ie_support_total = sampled
    .filter((x) => !x.memoed_subtotal && x.support_oppose_indicator === "S")
    .reduce((a, x) => a + (x.expenditure_amount ?? 0), 0);
  const ie_oppose_total = sampled
    .filter((x) => !x.memoed_subtotal && x.support_oppose_indicator === "O")
    .reduce((a, x) => a + (x.expenditure_amount ?? 0), 0);

  // Span
  const dated = sampled
    .map((x) => (x.expenditure_date ? new Date(x.expenditure_date) : null))
    .filter((d): d is Date => d != null);
  dated.sort((a, b) => a.getTime() - b.getTime());
  const first_date = dated[0]?.toISOString().slice(0, 10) ?? null;
  const last_date = dated[dated.length - 1]?.toISOString().slice(0, 10) ?? null;

  // Targets
  const targetMap = accumulateTargets(sampled);
  const supportedArr: IeTarget[] = [];
  const opposedArr: IeTarget[] = [];
  for (const a of targetMap.values()) {
    const target: IeTarget = {
      candidate_id: a.candidate_id,
      candidate_name: a.candidate_name,
      candidate_party: a.candidate_party,
      candidate_office: a.candidate_office,
      candidate_state: a.candidate_state,
      candidate_district: a.candidate_district,
      direction: a.direction,
      total: a.total,
      txn_count: a.txn_count,
      share_of_ie: ie_total > 0 ? a.total / ie_total : null,
      first_date: a.first_date?.toISOString().slice(0, 10) ?? null,
      last_date: a.last_date?.toISOString().slice(0, 10) ?? null,
    };
    if (a.direction === "S") supportedArr.push(target);
    else opposedArr.push(target);
  }
  supportedArr.sort((a, b) => b.total - a.total);
  opposedArr.sort((a, b) => b.total - a.total);

  // Vendors
  const vendorMap = accumulateVendors(sampled);
  const vendors: VendorRow[] = Array.from(vendorMap.values())
    .map((v) => ({
      payee: v.payee,
      payee_state: v.state,
      total: v.total,
      txn_count: v.count,
      share_of_ie: ie_total > 0 ? v.total / ie_total : null,
    }))
    .sort((a, b) => b.total - a.total);

  // Monthly spend
  const monthMap = accumulateMonths(sampled);
  const byMonth = Array.from(monthMap.entries())
    .map(([month, v]) => ({ month, total: v.total, txn_count: v.count }))
    .sort((a, b) => a.month.localeCompare(b.month));

  const data: DarkMoneyTraceData = {
    spender: {
      committee_id: spender.committeeId,
      committee_name: spender.committeeName,
      committee_type_full: spender.committeeTypeFull,
      affiliated_committee_name: spender.affiliatedCommitteeName,
      cycle: input.cycle,
    },
    totals: {
      ie_total,
      ie_support_total,
      ie_oppose_total,
      txn_count: total,
      txn_count_fetched: sampled.length,
      truncated: total > sampled.length,
      first_date,
      last_date,
    },
    supported: supportedArr,
    opposed: opposedArr,
    top_vendors: vendors,
    by_month: byMonth,
  };

  const citations: Citation[] = [
    {
      key: "sched_e",
      description: `Schedule E independent expenditures by ${spender.committeeId}, cycle ${input.cycle}`,
      url: `https://www.fec.gov/data/independent-expenditures/?data_type=processed&committee_id=${spender.committeeId}&cycle=${input.cycle}`,
    },
    {
      key: "committee",
      description: `Committee page for ${spender.committeeId}`,
      url: `https://www.fec.gov/data/committee/${spender.committeeId}/?cycle=${input.cycle}`,
    },
  ];

  const entity: EntityId = {
    kind: "committee",
    id: spender.committeeId,
    display: spender.committeeName ?? spender.committeeId,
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
