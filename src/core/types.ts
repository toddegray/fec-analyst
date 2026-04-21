/**
 * Shared domain types for fec-analyst.
 *
 * Every skill produces a Brief: a structured envelope containing the typed
 * data it computed plus the citations that back every number. The markdown
 * the skill renders is a view over the envelope \u2014 the envelope is the
 * contract, the markdown is derivative.
 *
 * Rule: no number appears in narrative output without a Citation. Hallucinated
 * figures are unshippable; see CLAUDE.md rule #3.
 */

// ---------------------------------------------------------------------------
// Entity identity
// ---------------------------------------------------------------------------

export type EntityKind = "candidate" | "committee" | "donor" | "industry" | "race";

export interface EntityId {
  kind: EntityKind;
  /**
   * FEC identifier when one exists (e.g. "S2MT00012" for a Senate candidate,
   * "C00401224" for a committee). For donors and industries, a synthesized
   * stable hash of the normalized name + occupation/employer.
   */
  id: string;
  /** Human-readable display name. */
  display: string;
}

// ---------------------------------------------------------------------------
// Citations
// ---------------------------------------------------------------------------

export interface Citation {
  /**
   * A short stable key the narrative can reference, e.g. "totals.2024" or
   * "top_donors[0]". Rendered as a bracketed marker in the markdown.
   */
  key: string;
  /** Human description of what this citation points at. */
  description: string;
  /**
   * URL to the underlying FEC record (filing, report, or aggregation page
   * on docquery.fec.gov / beta.fec.gov). Every claim needs one.
   */
  url: string;
  /** Optional exact quoted text from the filing. */
  quote?: string;
}

// ---------------------------------------------------------------------------
// Brief envelope
// ---------------------------------------------------------------------------

export interface Brief<TData> {
  /** The skill that produced this brief. */
  skill: string;
  /** Schema version for the data payload. Bumped on breaking changes. */
  schema_version: number;
  /** The entity the brief is about. */
  entity: EntityId;
  /** Election cycle analyzed (the cycle's ending year, e.g. 2024). */
  cycle: number;
  /** UTC ISO timestamp when the brief was generated. */
  generated_at: string;
  /** Structured typed data \u2014 skill-specific. */
  data: TData;
  /** Every claim cited here, keyed by the marker used in the narrative. */
  citations: Citation[];
  /** Rendered markdown view of `data`. */
  markdown: string;
}

// ---------------------------------------------------------------------------
// Money helpers \u2014 FEC amounts are USD dollars, not cents. Always format
// through fmtUsd so output is consistent.
// ---------------------------------------------------------------------------

export function fmtUsd(amount: number, opts: { decimals?: 0 | 2 } = {}): string {
  const decimals = opts.decimals ?? 0;
  const sign = amount < 0 ? "-" : "";
  const abs = Math.abs(amount);
  return `${sign}$${abs.toLocaleString("en-US", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  })}`;
}

export function fmtPct(ratio: number, decimals = 1): string {
  return `${(ratio * 100).toFixed(decimals)}%`;
}
