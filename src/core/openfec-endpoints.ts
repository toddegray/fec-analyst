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
