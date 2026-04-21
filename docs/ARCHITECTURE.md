# Architecture

## Layers, top to bottom

### Surfaces

- **CLI** (`src/cli.ts`, `src/cli/*.ts`) — the paste-and-go entry for every skill, plus setup (`init`, `config`, `ping`), memory (`recall`, `annotate`), automation (`watch`, `render-site`), and the `ask` + `mcp` interfaces.
- **MCP server** (`src/mcp/server.ts`) — stdio JSON-RPC server wrapping every skill as a tool. Drops into Claude Code, Claude Desktop, Cursor, or any MCP-speaking client. Lazy client + DB singletons keep `tools/list` startup fast.
- **`ask` orchestrator** (`src/agents/ask.ts`) — Anthropic SDK tool-use loop with prompt caching. User types a question in English; Claude picks a skill, calls it, synthesizes a 5-bullet answer with source URLs.
- **Static site** (`render-site` CLI, `src/cli/render-site.ts`) — zero-dep HTML generator. Reads stored briefs from SQLite, emits `index.html` + per-entity + per-skill pages with a small hand-rolled markdown→HTML converter.

### Skills

`src/skills/` — one TypeScript module per skill. Each exports:

```ts
interface Brief<TData> {
  skill: string;
  schema_version: number;
  entity: EntityId;
  cycle: number;
  generated_at: string;  // ISO timestamp
  data: TData;           // typed, skill-specific
  citations: Citation[]; // every claim in `markdown` links here
  markdown: string;      // rendered view of `data`
}
```

Skills are **pure functions** over the `OpenFecClient` (and occasionally the DB, for cycle-diff and race-comparison which compose from stored briefs). They don't know about the CLI, MCP, or ask. This keeps each surface thin and makes skills individually testable.

**Rule:** no number appears in narrative output without a corresponding `Citation` that links to a fec.gov page a reader can verify in two clicks.

### Core

- **`OpenFecClient`** (`src/core/openfec-client.ts`) — rate-limited, disk-cached HTTP client. Every call:
  - waits for the shared cooldown gate (set when we see `X-RateLimit-Remaining ≤ 2`)
  - acquires a rate-limiter slot (default 0.8 rps; api.data.gov enforces 60/min per key)
  - checks the disk cache at `~/.fec-analyst/cache/<hash>.json` (24h TTL by default)
  - on 429, arms a 65s cooldown and retries up to 3 times
  - parses the response body through a zod schema supplied by the caller
- **Endpoint helpers** (`src/core/openfec-endpoints.ts`) — typed wrappers over the OpenFEC paths fec-analyst uses. Every schema was live-verified against real 2024 responses, not guessed from docs. Key discovery: `/candidate/{id}/totals` and `/committee/{id}/totals` use `last_`-prefixed fields for point-in-time values (`last_cash_on_hand_end_period`, etc.); the non-prefixed variants don't exist.
- **Config** (`src/core/config.ts`) — zod-validated `~/.fec-analyst/config.json` with env-var overrides. Every knob the user might plausibly want to change is settable via `fec-analyst init`; env vars are the escape hatch (CI, headless deploys), not the front door.

### Memory

SQLite (bun:sqlite) at `~/.fec-analyst/data/fec-analyst.db`.

```
entities       (entity_id PK, kind, fec_id, display, metadata, first_seen, last_seen)
briefs         (brief_id PK, entity_id FK, skill, cycle, schema_version,
                envelope_json, markdown, UNIQUE(entity_id, skill, cycle))
annotations    (annotation_id PK, entity_id FK, created_at, note)
watchlist      (entity_id PK, cycles JSON, added_at)
```

- Briefs overwrite on `(entity, skill, cycle)` conflict. The JSON envelope is the stable record; the markdown is derivative.
- The `DbClient` caches prepared statements for the lifetime of the process. Without this, bun:sqlite's Statement GC interacts badly with preparing the same SQL in tight loops, manifesting as "closed database" errors.
- Schema is standard SQL that would also run on libsql/Turso. Moving to a networked engine later is a transport swap, not a rewrite.

## Data flow: a typical skill call

```
fec-analyst candidate "Jon Tester" --cycle=2024
  │
  ▼
runCandidateCli (src/cli/candidate.ts)
  │   resolveConfig()  ←  reads config + env
  │   new OpenFecClient(...)
  │   openDb(...)
  │
  ▼
runCandidateBrief (src/skills/candidate-brief.ts)
  │
  ├─→ searchCandidates        →  /candidates/search?q=Jon+Tester&cycle=2024
  ├─→ getCandidateTotals      →  /candidate/S6MT00162/totals?cycle=2024
  ├─→ getCandidateCommittees  →  /candidate/S6MT00162/committees?designation=P
  └─→ (parallel)
        getScheduleABySize
        getScheduleAByState
        getScheduleAByOccupation
        getScheduleAByEmployer

  ↓ derive
  CandidateBriefData {
    topline, contribution_mix, size_buckets,
    geography, top_occupations, top_employers,
    small_dollar_share, max_out_share
  }
  ↓ render
  Brief<CandidateBriefData> { data, citations, markdown, ... }
  │
  ▼
CLI persists:  upsertEntity() + saveBrief()
CLI emits:     markdown to stdout or --write path
```

Every OpenFEC call is cached on disk; a second run of the same brief within 24 hours issues zero API calls.

## Composition patterns

Two skills *compose* other skills rather than calling the API directly:

- **cycle-diff** loads the stored brief for the source skill (candidate-brief or committee-brief) at both cycles. Auto-fetches either side when memory is missing.
- **race-comparison** resolves every candidate on the ballot via `/candidates/search?election_year=YYYY` (stricter than the `cycle` filter, which includes any filing-window overlap), then calls `candidate-brief` for each. Uses stored briefs when available.

This means running a race-comparison also populates the per-candidate stores, so a subsequent `diff` or `recall` against any candidate in that race is free.

## Neutrality by construction

The neutrality guarantee isn't a suggestion in the docs; it's enforced by how the code is shaped:

- **Fixed thresholds.** `bundler-detection` and `anomaly-scan` use numeric thresholds declared in source. Every output prints the threshold it was evaluated against. The same `> 50%` line applies to every committee.
- **No party variables.** No skill branches on `party`. All per-party labels on output come from the committee's own FEC filing (`party_full`).
- **Support/oppose comes from the filer.** `dark-money-trace` reports what each committee filed in the `support_oppose_indicator` column. The tool does not infer intent.
- **Citations, not assertions.** Every table row, every figure, has a source URL to fec.gov. A reader can spot-check any number in two clicks.
- **Committed bipartisan examples.** `/examples` ships with matched pairs (Tester/Sheehy, SMP/SLF, Yass/Hoffman). The brief template is identical for each; the differences come from the filings.

## Rate-limit design

api.data.gov (the gateway in front of OpenFEC) returns `X-RateLimit-Limit: 60` per minute per key. This is *tighter* than the documented 1,000/hour.

The client has four mechanisms that coordinate:

1. **Steady-state rps**: default 0.8 (48/min), leaves headroom for a partially-depleted window.
2. **Disk cache**: every response lives at `~/.fec-analyst/cache/<hash>.json` for 24h. Repeat runs are free.
3. **Proactive cooldown**: when `X-RateLimit-Remaining ≤ 2`, subsequent calls wait for the next window instead of piling on.
4. **429 retry**: on rate-limit rejection, arm a 65s cooldown and retry up to 3 times. Honors `X-RateLimit-Reset` / `Retry-After` when present.

The heaviest skill in the kit — `dark-money-trace` paginating Schedule E — typically takes 10–30 API calls and completes in 15–40 seconds including rate-limit pacing.

## What's not here yet

These gaps are documented inline and deferred on purpose:

- **Congress.gov legislation-timing correlation** — the `industry-influence` skill notes it; cross-referencing bill introduction and vote dates would materially improve the narrative but requires a separate data source.
- **Zip-to-congressional-district mapping** — would enable real "in-district vs out-of-district" analysis in `geo-flow` for House races. Needs the Census relationship file.
- **FEC bulk data loader** — OpenFEC covers processed Schedule A/B/E, but some heavier analytics (full itemized scans for every cycle, vintage of filing lifecycle) would benefit from the nightly bulk drops.
- **State-level filings** — via OpenStates or Follow The Money; phase 2.

None of these block v1.0.
