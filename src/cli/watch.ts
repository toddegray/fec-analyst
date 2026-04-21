/**
 * `fec-analyst watch` \u2014 scheduled watchlist with change detection.
 *
 * For each entity on the watchlist (config.watchlist), re-runs the relevant
 * brief for the current cycle, structurally diffs it against the previously
 * stored version, and appends any material changes to a daily digest file
 * at ~/.fec-analyst/digests/YYYY-MM-DD.md.
 *
 * Watchlist entries can be FEC ids (S6MT00162, C00412304), full entity_ids
 * (candidate:S6MT00162), or free-text names already resolvable in memory.
 *
 * Modes:
 *   --once         Run one pass and exit (default when no --interval given)
 *   --interval-minutes=N  Loop every N minutes until Ctrl-C
 *   --cycle=YYYY   Override the cycle to refresh (default: first entry in
 *                  config.default_cycles)
 *   --quiet        Skip writing the digest if nothing changed
 *
 * Change threshold: any numeric field with abs delta \u2265 $100 OR
 * pct delta \u2265 0.5%. Tight enough that filing-to-filing reporting noise
 * doesn't flood the digest, loose enough that real fundraising motion
 * always surfaces.
 */

import { appendFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { resolveConfig, type ResolvedConfig } from "../core/config.ts";
import { OpenFecClient } from "../core/openfec-client.ts";
import { openDb, type DbClient } from "../db/engine.ts";
import {
  entityKey,
  loadLatestBrief,
  saveBrief,
  upsertEntity,
} from "../db/repos.ts";
import {
  runCandidateBrief,
  type CandidateBriefData,
} from "../skills/candidate-brief.ts";
import {
  runCommitteeBrief,
  type CommitteeBriefData,
} from "../skills/committee-brief.ts";
import type { Brief, EntityKind } from "../core/types.ts";
import { fmtPct, fmtUsd } from "../core/types.ts";

interface Flags {
  once: boolean;
  intervalMinutes: number | null;
  cycle: number | null;
  tickers: string[] | null;
  quiet: boolean;
  writePath: string | null;
}

function parseFlags(args: string[]): Flags {
  const getVal = (key: string): string | undefined => {
    const hit = args.find((a) => a.startsWith(`--${key}=`));
    return hit ? hit.slice(`--${key}=`.length) : undefined;
  };
  const interval = getVal("interval-minutes");
  const cycleRaw = getVal("cycle");
  const tickersRaw = getVal("tickers");
  return {
    once: args.includes("--once") || !interval,
    intervalMinutes: interval ? Number.parseInt(interval, 10) : null,
    cycle: cycleRaw ? Number.parseInt(cycleRaw, 10) : null,
    tickers: tickersRaw
      ? tickersRaw.split(",").map((s) => s.trim()).filter(Boolean)
      : null,
    quiet: args.includes("--quiet"),
    writePath: getVal("write") ?? null,
  };
}

// ---------------------------------------------------------------------------
// Entity kind inference
// ---------------------------------------------------------------------------

const CANDIDATE_ID_RE = /^[PHS]\d[A-Z]{2}\d{5}$/i;
const COMMITTEE_ID_RE = /^C\d{8}$/i;

async function inferEntity(
  db: DbClient,
  raw: string,
): Promise<{ kind: EntityKind; id: string; display: string | null } | null> {
  // Exact FEC id?
  if (CANDIDATE_ID_RE.test(raw)) return { kind: "candidate", id: raw.toUpperCase(), display: null };
  if (COMMITTEE_ID_RE.test(raw)) return { kind: "committee", id: raw.toUpperCase(), display: null };
  // Full entity_id?
  if (/^[a-z]+:[A-Z0-9\-]+$/i.test(raw)) {
    const [kind, id] = raw.split(":");
    if (kind && id) {
      return { kind: kind as EntityKind, id, display: null };
    }
  }
  // Name lookup in entities table \u2014 match most-recently-seen.
  const like = `%${raw.toLowerCase()}%`;
  const rows = await db.query<{ entity_id: string; kind: string; fec_id: string | null; display: string }>(
    `SELECT entity_id, kind, fec_id, display FROM entities
     WHERE lower(display) LIKE ? OR fec_id = ? OR entity_id = ?
     ORDER BY last_seen DESC LIMIT 1`,
    [like, raw.toUpperCase(), raw],
  );
  const row = rows[0];
  if (row && row.fec_id && (row.kind === "candidate" || row.kind === "committee")) {
    return { kind: row.kind as EntityKind, id: row.fec_id, display: row.display };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Diff computation
// ---------------------------------------------------------------------------

interface Change {
  label: string;
  old_value: number | null;
  new_value: number | null;
  abs_delta: number;
  pct_delta: number | null;
  kind: "usd" | "pct";
}

const CHANGE_ABS_THRESHOLD = 100;   // $100
const CHANGE_PCT_THRESHOLD = 0.005; // 0.5%

function compareNumeric(
  label: string,
  oldVal: number | null | undefined,
  newVal: number | null | undefined,
  kind: "usd" | "pct",
): Change | null {
  const o = oldVal ?? null;
  const n = newVal ?? null;
  if (o == null && n == null) return null;
  if (o == null || n == null) {
    return {
      label,
      old_value: o,
      new_value: n,
      abs_delta: n != null ? n : 0,
      pct_delta: null,
      kind,
    };
  }
  const abs = n - o;
  const pct = o !== 0 ? (n - o) / Math.abs(o) : null;
  const crossesAbs = kind === "usd" ? Math.abs(abs) >= CHANGE_ABS_THRESHOLD : Math.abs(abs) >= 0.001;
  const crossesPct = pct != null && Math.abs(pct) >= CHANGE_PCT_THRESHOLD;
  if (!crossesAbs && !crossesPct) return null;
  return { label, old_value: o, new_value: n, abs_delta: abs, pct_delta: pct, kind };
}

function candidateChanges(
  oldData: CandidateBriefData,
  newData: CandidateBriefData,
): Change[] {
  const out: Change[] = [];
  const pairs: Array<[string, number | null | undefined, number | null | undefined, "usd" | "pct"]> = [
    ["Receipts", oldData.topline.receipts, newData.topline.receipts, "usd"],
    ["Disbursements", oldData.topline.disbursements, newData.topline.disbursements, "usd"],
    ["Cash on hand", oldData.topline.cash_on_hand, newData.topline.cash_on_hand, "usd"],
    ["Debts", oldData.topline.debts, newData.topline.debts, "usd"],
    ["Burn rate", oldData.topline.burn_rate, newData.topline.burn_rate, "pct"],
    ["Small-dollar share", oldData.small_dollar_share, newData.small_dollar_share, "pct"],
    ["Max-out share", oldData.max_out_share, newData.max_out_share, "pct"],
    ["In-state receipts", oldData.geography.in_state_total, newData.geography.in_state_total, "usd"],
    ["Out-of-state share", oldData.geography.out_of_state_share, newData.geography.out_of_state_share, "pct"],
  ];
  for (const [label, a, b, kind] of pairs) {
    const c = compareNumeric(label, a, b, kind);
    if (c) out.push(c);
  }
  return out;
}

function committeeChanges(
  oldData: CommitteeBriefData,
  newData: CommitteeBriefData,
): Change[] {
  const out: Change[] = [];
  const pairs: Array<[string, number | null | undefined, number | null | undefined, "usd" | "pct"]> = [
    ["Receipts", oldData.topline.receipts, newData.topline.receipts, "usd"],
    ["Disbursements", oldData.topline.disbursements, newData.topline.disbursements, "usd"],
    ["Independent expenditures", oldData.topline.independent_expenditures, newData.topline.independent_expenditures, "usd"],
    ["Cash on hand", oldData.topline.cash_on_hand, newData.topline.cash_on_hand, "usd"],
    ["Debts", oldData.topline.debts, newData.topline.debts, "usd"],
    ["Burn rate", oldData.topline.burn_rate, newData.topline.burn_rate, "pct"],
    ["Transfers to affiliated", oldData.topline.transfers_to_affiliated, newData.topline.transfers_to_affiliated, "usd"],
  ];
  for (const [label, a, b, kind] of pairs) {
    const c = compareNumeric(label, a, b, kind);
    if (c) out.push(c);
  }
  return out;
}

function fmtValue(v: number | null, kind: Change["kind"]): string {
  if (v == null) return "\u2014";
  return kind === "usd" ? fmtUsd(v) : fmtPct(v);
}

function fmtDelta(v: number, kind: Change["kind"]): string {
  const sign = v > 0 ? "+" : v < 0 ? "\u2212" : "";
  const abs = Math.abs(v);
  return kind === "usd" ? `${sign}${fmtUsd(abs)}` : `${sign}${fmtPct(abs)}`;
}

// ---------------------------------------------------------------------------
// One pass over the watchlist
// ---------------------------------------------------------------------------

interface WatchEntityResult {
  raw: string;
  display: string;
  kind: EntityKind;
  id: string;
  status: "unchanged" | "updated" | "created" | "skipped" | "error";
  message: string;
  changes: Change[];
}

async function refreshCandidate(
  client: OpenFecClient,
  db: DbClient,
  candidateId: string,
  cycle: number,
): Promise<{ oldBrief: Brief<CandidateBriefData> | null; newBrief: Brief<CandidateBriefData> }> {
  const oldBrief = await loadLatestBrief<CandidateBriefData>(db, {
    entity_id: entityKey("candidate", candidateId),
    skill: "candidate-brief",
    cycle,
  });
  const newBrief = await runCandidateBrief(client, {
    query: candidateId,
    candidateId,
    cycle,
  });
  return { oldBrief, newBrief };
}

async function refreshCommittee(
  client: OpenFecClient,
  db: DbClient,
  committeeId: string,
  cycle: number,
): Promise<{ oldBrief: Brief<CommitteeBriefData> | null; newBrief: Brief<CommitteeBriefData> }> {
  const oldBrief = await loadLatestBrief<CommitteeBriefData>(db, {
    entity_id: entityKey("committee", committeeId),
    skill: "committee-brief",
    cycle,
  });
  const newBrief = await runCommitteeBrief(client, {
    query: committeeId,
    committeeId,
    cycle,
  });
  return { oldBrief, newBrief };
}

async function processEntity(
  client: OpenFecClient,
  db: DbClient,
  cycle: number,
  raw: string,
): Promise<WatchEntityResult> {
  const resolved = await inferEntity(db, raw);
  if (!resolved) {
    return {
      raw,
      display: raw,
      kind: "candidate",
      id: raw,
      status: "skipped",
      message: `could not resolve "${raw}" to a candidate/committee FEC id`,
      changes: [],
    };
  }
  try {
    if (resolved.kind === "candidate") {
      const { oldBrief, newBrief } = await refreshCandidate(client, db, resolved.id, cycle);
      await upsertEntity(db, {
        kind: "candidate",
        id: resolved.id,
        display: newBrief.entity.display,
        fec_id: resolved.id,
      });
      await saveBrief(db, newBrief);
      const changes = oldBrief ? candidateChanges(oldBrief.data, newBrief.data) : [];
      return {
        raw,
        display: newBrief.entity.display,
        kind: "candidate",
        id: resolved.id,
        status: !oldBrief ? "created" : changes.length === 0 ? "unchanged" : "updated",
        message: !oldBrief
          ? "first scan \u2014 brief created"
          : changes.length === 0
            ? "no material changes"
            : `${changes.length} change(s) above threshold`,
        changes,
      };
    }
    if (resolved.kind === "committee") {
      const { oldBrief, newBrief } = await refreshCommittee(client, db, resolved.id, cycle);
      await upsertEntity(db, {
        kind: "committee",
        id: resolved.id,
        display: newBrief.entity.display,
        fec_id: resolved.id,
      });
      await saveBrief(db, newBrief);
      const changes = oldBrief ? committeeChanges(oldBrief.data, newBrief.data) : [];
      return {
        raw,
        display: newBrief.entity.display,
        kind: "committee",
        id: resolved.id,
        status: !oldBrief ? "created" : changes.length === 0 ? "unchanged" : "updated",
        message: !oldBrief
          ? "first scan \u2014 brief created"
          : changes.length === 0
            ? "no material changes"
            : `${changes.length} change(s) above threshold`,
        changes,
      };
    }
    return {
      raw,
      display: raw,
      kind: resolved.kind,
      id: resolved.id,
      status: "skipped",
      message: `watch doesn't refresh ${resolved.kind} entities yet`,
      changes: [],
    };
  } catch (e) {
    return {
      raw,
      display: raw,
      kind: resolved.kind,
      id: resolved.id,
      status: "error",
      message: e instanceof Error ? e.message : String(e),
      changes: [],
    };
  }
}

// ---------------------------------------------------------------------------
// Digest rendering
// ---------------------------------------------------------------------------

function renderDigestSection(results: WatchEntityResult[], cycle: number): string {
  const timestamp = new Date().toISOString();
  const lines: string[] = [];
  lines.push(`## Watchlist pass at ${timestamp}  (cycle ${cycle})`);
  lines.push("");
  const updated = results.filter((r) => r.status === "updated");
  const created = results.filter((r) => r.status === "created");
  const unchanged = results.filter((r) => r.status === "unchanged");
  const skipped = results.filter((r) => r.status === "skipped" || r.status === "error");
  lines.push(
    `*${results.length} watched \u00b7 ${updated.length} updated \u00b7 ${created.length} newly scanned \u00b7 ${unchanged.length} unchanged \u00b7 ${skipped.length} skipped/error.*`,
  );
  lines.push("");

  if (updated.length === 0 && created.length === 0) {
    lines.push("_No material changes this pass._");
    lines.push("");
    return lines.join("\n");
  }

  for (const r of [...created, ...updated]) {
    lines.push(`### ${r.display} \u2014 [${r.kind} ${r.id}](https://www.fec.gov/data/${r.kind}/${r.id}/?cycle=${cycle})  \u2014 ${r.status}`);
    lines.push("");
    if (r.changes.length === 0) {
      lines.push(`_${r.message}._`);
    } else {
      lines.push("| Metric | Was | Now | \u0394 abs | \u0394 % |");
      lines.push("| --- | ---: | ---: | ---: | ---: |");
      for (const c of r.changes) {
        lines.push(
          `| ${c.label} | ${fmtValue(c.old_value, c.kind)} | ${fmtValue(c.new_value, c.kind)} | ${fmtDelta(c.abs_delta, c.kind)} | ${c.pct_delta != null ? fmtDelta(c.pct_delta, "pct") : "\u2014"} |`,
        );
      }
    }
    lines.push("");
  }

  if (skipped.length > 0) {
    lines.push("### Skipped / errored");
    lines.push("");
    for (const r of skipped) {
      lines.push(`- **${r.raw}**: ${r.message}`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

async function writeDigest(cfg: ResolvedConfig, section: string, overridePath: string | null): Promise<string> {
  const today = new Date().toISOString().slice(0, 10);
  const defaultDir = cfg.data_dir.endsWith("/data")
    ? cfg.data_dir.replace(/\/data$/, "/digests")
    : join(homedir(), ".fec-analyst", "digests");
  const digestPath = overridePath ?? join(defaultDir, `${today}.md`);
  await mkdir(dirname(digestPath), { recursive: true });
  await appendFile(digestPath, section + "\n");
  return digestPath;
}

// ---------------------------------------------------------------------------
// Main loop
// ---------------------------------------------------------------------------

async function runPass(
  cfg: ResolvedConfig,
  client: OpenFecClient,
  db: DbClient,
  cycle: number,
  tickers: string[],
  opts: { quiet: boolean; writePath: string | null },
): Promise<void> {
  if (tickers.length === 0) {
    console.error("watch: no entries on the watchlist. Add some with `fec-analyst init --force` or edit ~/.fec-analyst/config.json.");
    return;
  }
  process.stderr.write(`watch: refreshing ${tickers.length} entity(ies) for cycle ${cycle}\u2026\n`);
  const results: WatchEntityResult[] = [];
  for (const t of tickers) {
    const r = await processEntity(client, db, cycle, t);
    results.push(r);
    process.stderr.write(`  ${t}  \u2192  ${r.status}  (${r.message})\n`);
  }
  const hasChanges = results.some((r) => r.status === "updated" || r.status === "created");
  if (!hasChanges && opts.quiet) return;
  const section = renderDigestSection(results, cycle);
  const digestPath = await writeDigest(cfg, section, opts.writePath);
  process.stderr.write(`wrote ${digestPath}\n`);
}

export async function runWatchCli(args: string[]): Promise<number> {
  const flags = parseFlags(args);

  let cfg;
  try {
    cfg = await resolveConfig();
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 1;
  }

  const cycle = flags.cycle ?? cfg.default_cycles[0] ?? 2026;
  const tickers = flags.tickers ?? cfg.watchlist;

  const client = new OpenFecClient({
    apiKey: cfg.resolved_openfec_key,
    cacheDir: cfg.cache_dir,
    rateLimitRps: cfg.openfec_rate_limit_rps,
  });
  const db = await openDb({ dataDir: cfg.data_dir });

  try {
    await runPass(cfg, client, db, cycle, tickers, {
      quiet: flags.quiet,
      writePath: flags.writePath,
    });

    if (flags.once || !flags.intervalMinutes) return 0;

    const intervalMs = Math.max(1, flags.intervalMinutes) * 60_000;
    process.stderr.write(`watch: looping every ${flags.intervalMinutes} min. Ctrl-C to stop.\n`);
    // eslint-disable-next-line no-constant-condition
    while (true) {
      await new Promise((r) => setTimeout(r, intervalMs));
      await runPass(cfg, client, db, cycle, tickers, {
        quiet: flags.quiet,
        writePath: flags.writePath,
      });
    }
  } finally {
    await db.close();
  }
}
