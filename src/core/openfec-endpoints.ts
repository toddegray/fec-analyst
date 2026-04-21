/**
 * Typed OpenFEC endpoint helpers.
 *
 * Each helper is a thin wrapper over `OpenFecClient.get` with a zod schema
 * that covers only the fields fec-analyst actually consumes. Unknown fields
 * pass through so upstream schema changes don't break existing code. When a
 * skill needs a new field, extend the schema here \u2014 never reach for the
 * raw body from outside this module.
 *
 * Reference: https://api.open.fec.gov/developers/
 */

import { z } from "zod";
import type { OpenFecClient } from "./openfec-client.ts";

// ---------------------------------------------------------------------------
// Shared fragments
// ---------------------------------------------------------------------------

const PaginationSchema = z
  .object({
    count: z.number().nullable().optional(),
    page: z.number().nullable().optional(),
    pages: z.number().nullable().optional(),
    per_page: z.number().nullable().optional(),
  })
  .passthrough();

// ---------------------------------------------------------------------------
// /candidates/search \u2014 resolve a name to candidates
// ---------------------------------------------------------------------------

const CandidateSearchResultSchema = z
  .object({
    candidate_id: z.string(),
    name: z.string(),
    party: z.string().nullable().optional(),
    party_full: z.string().nullable().optional(),
    office: z.string().nullable().optional(),       // "P" | "S" | "H"
    office_full: z.string().nullable().optional(),
    state: z.string().nullable().optional(),
    district: z.string().nullable().optional(),
    incumbent_challenge: z.string().nullable().optional(),
    incumbent_challenge_full: z.string().nullable().optional(),
    election_years: z.array(z.number()).nullable().optional(),
    cycles: z.array(z.number()).nullable().optional(),
    active_through: z.number().nullable().optional(),
    principal_committees: z.array(z.any()).nullable().optional(),
  })
  .passthrough();

export type CandidateSearchResult = z.infer<typeof CandidateSearchResultSchema>;

const CandidateSearchResponseSchema = z
  .object({
    api_version: z.string().optional(),
    pagination: PaginationSchema.optional(),
    results: z.array(CandidateSearchResultSchema),
  })
  .passthrough();

export async function searchCandidates(
  client: OpenFecClient,
  query: {
    name?: string;
    q?: string;
    candidate_id?: string[];
    cycle?: number[];
    /** Restrict to candidates actually on the ballot in these years (stricter than cycle). */
    election_year?: number[];
    office?: Array<"P" | "S" | "H">;
    state?: string[];
    per_page?: number;
    sort?: string;
  },
): Promise<{ results: CandidateSearchResult[]; pagination: z.infer<typeof PaginationSchema> | undefined }> {
  const body = await client.get(
    "/candidates/search",
    {
      name: query.name,
      q: query.q,
      candidate_id: query.candidate_id,
      cycle: query.cycle,
      election_year: query.election_year,
      office: query.office,
      state: query.state,
      per_page: query.per_page ?? 20,
      sort: query.sort,
    },
    CandidateSearchResponseSchema,
  );
  return { results: body.results, pagination: body.pagination };
}

// ---------------------------------------------------------------------------
// /candidate/{id}/totals \u2014 per-cycle topline financials
// ---------------------------------------------------------------------------

const CandidateTotalsSchema = z
  .object({
    candidate_id: z.string(),
    cycle: z.number(),
    candidate_election_year: z.number().nullable().optional(),
    receipts: z.number().nullable().optional(),
    disbursements: z.number().nullable().optional(),
    /** Candidate totals endpoint prefixes point-in-time fields with "last_". */
    last_cash_on_hand_end_period: z.number().nullable().optional(),
    last_debts_owed_by_committee: z.number().nullable().optional(),
    last_report_type_full: z.string().nullable().optional(),
    last_report_year: z.number().nullable().optional(),
    individual_contributions: z.number().nullable().optional(),
    individual_itemized_contributions: z.number().nullable().optional(),
    individual_unitemized_contributions: z.number().nullable().optional(),
    contributions: z.number().nullable().optional(),
    other_political_committee_contributions: z.number().nullable().optional(),
    political_party_committee_contributions: z.number().nullable().optional(),
    transfers_from_other_authorized_committee: z.number().nullable().optional(),
    candidate_contribution: z.number().nullable().optional(),
    operating_expenditures: z.number().nullable().optional(),
    coverage_start_date: z.string().nullable().optional(),
    coverage_end_date: z.string().nullable().optional(),
  })
  .passthrough();

export type CandidateTotals = z.infer<typeof CandidateTotalsSchema>;

const CandidateTotalsResponseSchema = z
  .object({
    pagination: PaginationSchema.optional(),
    results: z.array(CandidateTotalsSchema),
  })
  .passthrough();

export async function getCandidateTotals(
  client: OpenFecClient,
  candidateId: string,
  opts: { cycle?: number[]; election_full?: boolean; per_page?: number } = {},
): Promise<CandidateTotals[]> {
  const body = await client.get(
    `/candidate/${encodeURIComponent(candidateId)}/totals`,
    {
      cycle: opts.cycle,
      election_full: opts.election_full,
      per_page: opts.per_page ?? 10,
    },
    CandidateTotalsResponseSchema,
  );
  return body.results;
}

// ---------------------------------------------------------------------------
// /candidate/{id}/committees \u2014 committees tied to the candidate
// ---------------------------------------------------------------------------

const CandidateCommitteeSchema = z
  .object({
    /** The /candidate/{id}/committees endpoint omits candidate_id on each row (it's in the path). */
    candidate_id: z.string().nullable().optional(),
    committee_id: z.string(),
    name: z.string().nullable().optional(),
    committee_name: z.string().nullable().optional(),
    committee_type: z.string().nullable().optional(),
    committee_type_full: z.string().nullable().optional(),
    designation: z.string().nullable().optional(),     // "P" = principal, "A" = authorized, "J" = joint
    designation_full: z.string().nullable().optional(),
    cycle: z.number().nullable().optional(),
    cycles: z.array(z.number()).nullable().optional(),
  })
  .passthrough();

export type CandidateCommittee = z.infer<typeof CandidateCommitteeSchema>;

const CandidateCommitteesResponseSchema = z
  .object({
    pagination: PaginationSchema.optional(),
    results: z.array(CandidateCommitteeSchema),
  })
  .passthrough();

export async function getCandidateCommittees(
  client: OpenFecClient,
  candidateId: string,
  opts: { cycle?: number[]; designation?: string[]; per_page?: number } = {},
): Promise<CandidateCommittee[]> {
  const body = await client.get(
    `/candidate/${encodeURIComponent(candidateId)}/committees`,
    {
      cycle: opts.cycle,
      designation: opts.designation,
      per_page: opts.per_page ?? 30,
    },
    CandidateCommitteesResponseSchema,
  );
  return body.results;
}

// ---------------------------------------------------------------------------
// /schedules/schedule_a aggregations \u2014 individual contributions summarized
// by various dimensions. These are the bread and butter of candidate-brief:
// one GET per dimension, pre-aggregated, cheap against the 1000/hr quota.
// ---------------------------------------------------------------------------

const ByStateSchema = z
  .object({
    committee_id: z.string().nullable().optional(),
    cycle: z.number().nullable().optional(),
    state: z.string().nullable().optional(),
    state_full: z.string().nullable().optional(),
    total: z.number().nullable().optional(),
    count: z.number().nullable().optional(),
  })
  .passthrough();
export type ByState = z.infer<typeof ByStateSchema>;

const BySizeSchema = z
  .object({
    committee_id: z.string().nullable().optional(),
    cycle: z.number().nullable().optional(),
    size: z.number().nullable().optional(),  // bucket lower bound: 0, 200, 500, 1000, 2000
    total: z.number().nullable().optional(),
    count: z.number().nullable().optional(),
  })
  .passthrough();
export type BySize = z.infer<typeof BySizeSchema>;

const ByOccupationSchema = z
  .object({
    committee_id: z.string().nullable().optional(),
    cycle: z.number().nullable().optional(),
    occupation: z.string().nullable().optional(),
    total: z.number().nullable().optional(),
    count: z.number().nullable().optional(),
  })
  .passthrough();
export type ByOccupation = z.infer<typeof ByOccupationSchema>;

const ByEmployerSchema = z
  .object({
    committee_id: z.string().nullable().optional(),
    cycle: z.number().nullable().optional(),
    employer: z.string().nullable().optional(),
    total: z.number().nullable().optional(),
    count: z.number().nullable().optional(),
  })
  .passthrough();
export type ByEmployer = z.infer<typeof ByEmployerSchema>;

function paginated<T extends z.ZodTypeAny>(item: T) {
  return z
    .object({
      pagination: PaginationSchema.optional(),
      results: z.array(item),
    })
    .passthrough();
}

export async function getScheduleAByState(
  client: OpenFecClient,
  opts: { committee_id: string[]; cycle?: number; per_page?: number },
): Promise<ByState[]> {
  const body = await client.get(
    "/schedules/schedule_a/by_state",
    {
      committee_id: opts.committee_id,
      cycle: opts.cycle,
      per_page: opts.per_page ?? 60,
    },
    paginated(ByStateSchema),
  );
  return body.results;
}

export async function getScheduleABySize(
  client: OpenFecClient,
  opts: { committee_id: string[]; cycle?: number },
): Promise<BySize[]> {
  const body = await client.get(
    "/schedules/schedule_a/by_size",
    {
      committee_id: opts.committee_id,
      cycle: opts.cycle,
      per_page: 20,
    },
    paginated(BySizeSchema),
  );
  return body.results;
}

export async function getScheduleAByOccupation(
  client: OpenFecClient,
  opts: { committee_id: string[]; cycle?: number; per_page?: number },
): Promise<ByOccupation[]> {
  const body = await client.get(
    "/schedules/schedule_a/by_occupation",
    {
      committee_id: opts.committee_id,
      cycle: opts.cycle,
      per_page: opts.per_page ?? 20,
      sort: "-total",
    },
    paginated(ByOccupationSchema),
  );
  return body.results;
}

const ByZipSchema = z
  .object({
    committee_id: z.string().nullable().optional(),
    cycle: z.number().nullable().optional(),
    zip: z.string().nullable().optional(),
    state: z.string().nullable().optional(),
    total: z.number().nullable().optional(),
    count: z.number().nullable().optional(),
  })
  .passthrough();
export type ByZip = z.infer<typeof ByZipSchema>;

export async function getScheduleAByZip(
  client: OpenFecClient,
  opts: { committee_id: string[]; cycle?: number; per_page?: number },
): Promise<ByZip[]> {
  const body = await client.get(
    "/schedules/schedule_a/by_zip",
    {
      committee_id: opts.committee_id,
      cycle: opts.cycle,
      per_page: opts.per_page ?? 100,
      sort: "-total",
    },
    paginated(ByZipSchema),
  );
  return body.results;
}

export async function getScheduleAByEmployer(
  client: OpenFecClient,
  opts: { committee_id: string[]; cycle?: number; per_page?: number },
): Promise<ByEmployer[]> {
  const body = await client.get(
    "/schedules/schedule_a/by_employer",
    {
      committee_id: opts.committee_id,
      cycle: opts.cycle,
      per_page: opts.per_page ?? 20,
      sort: "-total",
    },
    paginated(ByEmployerSchema),
  );
  return body.results;
}

// ---------------------------------------------------------------------------
// /committees/ \u2014 resolve a committee by name, id, or type
// ---------------------------------------------------------------------------

const CommitteeSearchResultSchema = z
  .object({
    committee_id: z.string(),
    name: z.string().nullable().optional(),
    committee_type: z.string().nullable().optional(),
    committee_type_full: z.string().nullable().optional(),
    designation: z.string().nullable().optional(),
    designation_full: z.string().nullable().optional(),
    party: z.string().nullable().optional(),
    party_full: z.string().nullable().optional(),
    state: z.string().nullable().optional(),
    treasurer_name: z.string().nullable().optional(),
    affiliated_committee_name: z.string().nullable().optional(),
    candidate_ids: z.array(z.string()).nullable().optional(),
    organization_type: z.string().nullable().optional(),
    organization_type_full: z.string().nullable().optional(),
    cycles: z.array(z.number()).nullable().optional(),
    first_file_date: z.string().nullable().optional(),
    last_file_date: z.string().nullable().optional(),
  })
  .passthrough();

export type CommitteeSearchResult = z.infer<typeof CommitteeSearchResultSchema>;

export async function searchCommittees(
  client: OpenFecClient,
  query: {
    q?: string;
    committee_id?: string[];
    committee_type?: string[];
    designation?: string[];
    cycle?: number[];
    per_page?: number;
  },
): Promise<CommitteeSearchResult[]> {
  const body = await client.get(
    "/committees",
    {
      q: query.q,
      committee_id: query.committee_id,
      committee_type: query.committee_type,
      designation: query.designation,
      cycle: query.cycle,
      per_page: query.per_page ?? 20,
    },
    paginated(CommitteeSearchResultSchema),
  );
  return body.results;
}

// ---------------------------------------------------------------------------
// /committee/{id}/totals \u2014 committee-level financial totals
//
// These are *committee* totals (receipts, disbursements, IE, COH, etc.) and
// are shaped differently from candidate totals \u2014 the fields aren't
// "last_"-prefixed and include committee-specific items like
// independent_expenditures and fed_candidate_committee_contributions.
// ---------------------------------------------------------------------------

const CommitteeTotalsSchema = z
  .object({
    committee_id: z.string(),
    cycle: z.number(),
    committee_name: z.string().nullable().optional(),
    committee_type: z.string().nullable().optional(),
    committee_type_full: z.string().nullable().optional(),
    committee_designation: z.string().nullable().optional(),
    committee_designation_full: z.string().nullable().optional(),
    coverage_start_date: z.string().nullable().optional(),
    coverage_end_date: z.string().nullable().optional(),
    receipts: z.number().nullable().optional(),
    disbursements: z.number().nullable().optional(),
    contributions: z.number().nullable().optional(),
    individual_contributions: z.number().nullable().optional(),
    individual_itemized_contributions: z.number().nullable().optional(),
    individual_unitemized_contributions: z.number().nullable().optional(),
    individual_contributions_percent: z.number().nullable().optional(),
    other_political_committee_contributions: z.number().nullable().optional(),
    political_party_committee_contributions: z.number().nullable().optional(),
    transfers_from_affiliated_committee: z.number().nullable().optional(),
    transfers_from_affiliated_party: z.number().nullable().optional(),
    transfers_from_nonfed_account: z.number().nullable().optional(),
    transfers_to_affiliated_committee: z.number().nullable().optional(),
    operating_expenditures: z.number().nullable().optional(),
    fed_operating_expenditures: z.number().nullable().optional(),
    fed_candidate_committee_contributions: z.number().nullable().optional(),
    fed_disbursements: z.number().nullable().optional(),
    fed_receipts: z.number().nullable().optional(),
    independent_expenditures: z.number().nullable().optional(),
    coordinated_expenditures_by_party_committee: z.number().nullable().optional(),
    contribution_refunds: z.number().nullable().optional(),
    cash_on_hand_beginning_period: z.number().nullable().optional(),
    /** Point-in-time fields are "last_"-prefixed on committee totals, same as candidates. */
    last_cash_on_hand_end_period: z.number().nullable().optional(),
    last_debts_owed_by_committee: z.number().nullable().optional(),
    last_debts_owed_to_committee: z.number().nullable().optional(),
    loans_received: z.number().nullable().optional(),
    all_loans_received: z.number().nullable().optional(),
  })
  .passthrough();

export type CommitteeTotals = z.infer<typeof CommitteeTotalsSchema>;

export async function getCommitteeTotals(
  client: OpenFecClient,
  committeeId: string,
  opts: { cycle?: number[]; per_page?: number } = {},
): Promise<CommitteeTotals[]> {
  const body = await client.get(
    `/committee/${encodeURIComponent(committeeId)}/totals`,
    {
      cycle: opts.cycle,
      per_page: opts.per_page ?? 10,
    },
    paginated(CommitteeTotalsSchema),
  );
  return body.results;
}

// ---------------------------------------------------------------------------
// /schedules/schedule_b \u2014 disbursement aggregations
// ---------------------------------------------------------------------------

const ByPurposeSchema = z
  .object({
    committee_id: z.string().nullable().optional(),
    cycle: z.number().nullable().optional(),
    purpose: z.string().nullable().optional(),
    total: z.number().nullable().optional(),
    count: z.number().nullable().optional(),
  })
  .passthrough();
export type ByPurpose = z.infer<typeof ByPurposeSchema>;

const ByRecipientSchema = z
  .object({
    committee_id: z.string().nullable().optional(),
    cycle: z.number().nullable().optional(),
    recipient_name: z.string().nullable().optional(),
    committee_total_disbursements: z.number().nullable().optional(),
    recipient_disbursement_percent: z.number().nullable().optional(),
    total: z.number().nullable().optional(),
    count: z.number().nullable().optional(),
  })
  .passthrough();
export type ByRecipient = z.infer<typeof ByRecipientSchema>;

export async function getScheduleBByPurpose(
  client: OpenFecClient,
  opts: { committee_id: string[]; cycle?: number; per_page?: number },
): Promise<ByPurpose[]> {
  const body = await client.get(
    "/schedules/schedule_b/by_purpose",
    {
      committee_id: opts.committee_id,
      cycle: opts.cycle,
      per_page: opts.per_page ?? 20,
      sort: "-total",
    },
    paginated(ByPurposeSchema),
  );
  return body.results;
}

export async function getScheduleBByRecipient(
  client: OpenFecClient,
  opts: { committee_id: string[]; cycle?: number; per_page?: number },
): Promise<ByRecipient[]> {
  const body = await client.get(
    "/schedules/schedule_b/by_recipient",
    {
      committee_id: opts.committee_id,
      cycle: opts.cycle,
      per_page: opts.per_page ?? 20,
      sort: "-total",
    },
    paginated(ByRecipientSchema),
  );
  return body.results;
}

// ---------------------------------------------------------------------------
// /schedules/schedule_a \u2014 raw itemized individual contributions
//
// The aggregation endpoints cover most briefs; this raw form is used by
// donor-profile to scan contributions across cycles for a given contributor
// name. It's paginated 20-100 per page so callers should cap their reach.
// ---------------------------------------------------------------------------

const ScheduleATxSchema = z
  .object({
    transaction_id: z.string().nullable().optional(),
    committee_id: z.string().nullable().optional(),
    committee: z
      .object({
        committee_id: z.string().nullable().optional(),
        name: z.string().nullable().optional(),
        committee_type: z.string().nullable().optional(),
        committee_type_full: z.string().nullable().optional(),
        party_full: z.string().nullable().optional(),
      })
      .partial()
      .passthrough()
      .nullable()
      .optional(),
    contributor_name: z.string().nullable().optional(),
    contributor_first_name: z.string().nullable().optional(),
    contributor_last_name: z.string().nullable().optional(),
    contributor_employer: z.string().nullable().optional(),
    contributor_occupation: z.string().nullable().optional(),
    contributor_city: z.string().nullable().optional(),
    contributor_state: z.string().nullable().optional(),
    contributor_zip: z.string().nullable().optional(),
    contribution_receipt_amount: z.number().nullable().optional(),
    contribution_receipt_date: z.string().nullable().optional(),
    two_year_transaction_period: z.number().nullable().optional(),
    receipt_type_full: z.string().nullable().optional(),
    memo_code: z.string().nullable().optional(),
    memo_text: z.string().nullable().optional(),
  })
  .passthrough();

export type ScheduleATx = z.infer<typeof ScheduleATxSchema>;

export interface ScheduleAPage {
  results: ScheduleATx[];
  /** Total count of records matching the filter. */
  total: number;
  /** Opaque cursor \u2014 pass back as `cursor` to fetch the next page. */
  nextCursor: Record<string, string> | null;
}

const ScheduleAResponseSchema = z
  .object({
    pagination: z
      .object({
        count: z.number().nullable().optional(),
        pages: z.number().nullable().optional(),
        per_page: z.number().nullable().optional(),
        last_indexes: z
          .record(z.string(), z.union([z.string(), z.number(), z.null()]))
          .nullable()
          .optional(),
      })
      .passthrough()
      .optional(),
    results: z.array(ScheduleATxSchema),
  })
  .passthrough();

// ---------------------------------------------------------------------------
// /schedules/schedule_e \u2014 independent expenditures (IE) filed by the
// spending committee. Used by dark-money-trace to attribute IE dollars to
// individual candidate targets, with support/oppose direction.
// ---------------------------------------------------------------------------

const ScheduleEItemSchema = z
  .object({
    candidate_id: z.string().nullable().optional(),
    candidate_name: z.string().nullable().optional(),
    candidate_party: z.string().nullable().optional(),
    candidate_office: z.string().nullable().optional(),
    candidate_office_state: z.string().nullable().optional(),
    candidate_office_district: z.string().nullable().optional(),
    committee_id: z.string().nullable().optional(),
    expenditure_amount: z.number().nullable().optional(),
    expenditure_date: z.string().nullable().optional(),
    dissemination_date: z.string().nullable().optional(),
    support_oppose_indicator: z.string().nullable().optional(),  // "S" | "O"
    payee_name: z.string().nullable().optional(),
    payee_state: z.string().nullable().optional(),
    memoed_subtotal: z.boolean().nullable().optional(),
  })
  .passthrough();
export type ScheduleEItem = z.infer<typeof ScheduleEItemSchema>;

export interface ScheduleEPage {
  results: ScheduleEItem[];
  total: number;
  nextCursor: Record<string, string> | null;
}

const ScheduleEResponseSchema = z
  .object({
    pagination: z
      .object({
        count: z.number().nullable().optional(),
        pages: z.number().nullable().optional(),
        per_page: z.number().nullable().optional(),
        last_indexes: z
          .record(z.string(), z.union([z.string(), z.number(), z.null()]))
          .nullable()
          .optional(),
      })
      .passthrough()
      .optional(),
    results: z.array(ScheduleEItemSchema),
  })
  .passthrough();

export async function searchScheduleE(
  client: OpenFecClient,
  opts: {
    committee_id?: string[];
    candidate_id?: string[];
    cycle?: number;
    support_oppose_indicator?: Array<"S" | "O">;
    min_amount?: number;
    per_page?: number;
    cursor?: Record<string, string> | null;
  },
): Promise<ScheduleEPage> {
  const cursorParams: Record<string, string | undefined> = {};
  if (opts.cursor) {
    for (const [k, v] of Object.entries(opts.cursor)) {
      if (v != null) cursorParams[k] = String(v);
    }
  }
  const body = await client.get(
    "/schedules/schedule_e",
    {
      committee_id: opts.committee_id,
      candidate_id: opts.candidate_id,
      cycle: opts.cycle,
      support_oppose_indicator: opts.support_oppose_indicator,
      min_amount: opts.min_amount,
      per_page: opts.per_page ?? 100,
      sort: "-expenditure_amount",
      ...cursorParams,
    },
    ScheduleEResponseSchema,
  );
  const nextCursorRaw = body.pagination?.last_indexes ?? null;
  let nextCursor: Record<string, string> | null = null;
  if (nextCursorRaw && Object.values(nextCursorRaw).some((v) => v != null)) {
    nextCursor = {};
    for (const [k, v] of Object.entries(nextCursorRaw)) {
      if (v != null) nextCursor[k] = String(v);
    }
  }
  return {
    results: body.results,
    total: body.pagination?.count ?? body.results.length,
    nextCursor,
  };
}

export async function searchScheduleA(
  client: OpenFecClient,
  opts: {
    committee_id?: string[];
    contributor_name?: string;
    contributor_employer?: string;
    contributor_occupation?: string;
    contributor_city?: string;
    contributor_state?: string[];
    contributor_zip?: string[];
    two_year_transaction_period?: number[];
    min_amount?: number;
    max_amount?: number;
    per_page?: number;
    sort?: string;
    /** Cursor returned by a previous call via `nextCursor`. Pass as-is. */
    cursor?: Record<string, string> | null;
  },
): Promise<ScheduleAPage> {
  const cursorParams: Record<string, string | undefined> = {};
  if (opts.cursor) {
    // OpenFEC returns e.g. { last_contribution_receipt_amount: "800000", last_index: "4050..." }
    // and expects those same keys back on the follow-up request.
    for (const [k, v] of Object.entries(opts.cursor)) {
      if (v != null) cursorParams[k] = String(v);
    }
  }
  const body = await client.get(
    "/schedules/schedule_a",
    {
      committee_id: opts.committee_id,
      contributor_name: opts.contributor_name,
      contributor_employer: opts.contributor_employer,
      contributor_occupation: opts.contributor_occupation,
      contributor_city: opts.contributor_city,
      contributor_state: opts.contributor_state,
      contributor_zip: opts.contributor_zip,
      two_year_transaction_period: opts.two_year_transaction_period,
      min_amount: opts.min_amount,
      max_amount: opts.max_amount,
      per_page: opts.per_page ?? 100,
      sort: opts.sort ?? "-contribution_receipt_amount",
      ...cursorParams,
    },
    ScheduleAResponseSchema,
  );
  const nextCursorRaw = body.pagination?.last_indexes ?? null;
  let nextCursor: Record<string, string> | null = null;
  if (nextCursorRaw && Object.values(nextCursorRaw).some((v) => v != null)) {
    nextCursor = {};
    for (const [k, v] of Object.entries(nextCursorRaw)) {
      if (v != null) nextCursor[k] = String(v);
    }
  }
  return {
    results: body.results,
    total: body.pagination?.count ?? body.results.length,
    nextCursor,
  };
}
