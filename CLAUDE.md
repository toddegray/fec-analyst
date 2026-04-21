# CLAUDE.md

fec-analyst is an AI political intelligence analyst. Clean-room build, MIT licensed to Todd Gray. Built on the OpenFEC public API.

## Immutable product rules

1. **Strict neutrality.** No editorial slant. The same brief regardless of party or ideology. Facts, figures, sourced claims only. No predictions, no recommendations, no "should."
2. **Public data only.** OpenFEC, FEC bulk data, bioguide.congress.gov, Congress.gov, Senate/House LDA. No scraping, no proprietary data, no paid APIs.
3. **Every claim cites a filing.** Narrative output must link to the underlying FEC filing (or other public source). Hallucinated numbers are unshippable.
4. **Reproducible.** The same entity on the same filing set must produce byte-identical structured output. LLM narrative may vary; numbers and citations must not.
5. **User-settable config.** Every knob the user might plausibly want to change is settable via `fec-analyst init`. Env vars are the escape hatch, not the front door.
6. **Entity-agnostic.** No candidate-, committee-, or race-specific code paths. If a code path branches on a specific entity name, it's a bug.

## Architecture

- **Language:** TypeScript on Bun.
- **Memory substrate:** bun:sqlite (native, synchronous under an async wrapper) with a statement cache in the DbClient (re-preparing in tight loops triggers "closed database" errors). Schema is standard SQL that also runs on libsql/Turso.
- **Data sources:** OpenFEC API (primary), FEC bulk data (nightly sync), bioguide, Congress.gov, LDA.
- **Agent runtime:** Claude Agent SDK. Orchestrator + specialist sub-agents per skill.
- **Model routing:** Opus 4.x for synthesis/narrative; Sonnet for SQL/transformation; Haiku for extraction/tagging.
- **Surfaces:** CLI, MCP server, web UI (phase 2), scheduled watchlist digests (phase 2).

## Directory layout

```
src/
  core/         Domain types, OpenFEC client, config
  db/           Engine (bun:sqlite), schema, repos
  ingest/       Data source adapters (openfec, bulk, bioguide, lda)
  agents/       Orchestrator + specialist sub-agents
  skills/       Skill implementations (one per brief type)
  cli/          CLI commands
  mcp/          MCP server
  cli.ts        CLI entry
  mcp/server.ts MCP entry
examples/       Committed hero briefs (bipartisan)
test/           Unit + integration tests
docs/           Architecture, skill specs, pitch material
```

## Skills (v0.1 → v1.0)

- `candidate-brief` — cash on hand, burn rate, top donors/industries, geographic spread, cycle trajectory, small-dollar vs max-out ratio
- `committee-brief` — receipts/disbursements, top contributors/recipients, IE, coordination signals
- `donor-profile` — giving history across cycles, partisan split, industry clustering, bundling signals
- `industry-influence` — who gives, to whom, timing vs legislation
- `race-comparison` — side-by-side finance posture across candidates
- `cycle-diff` — what changed for an entity since last cycle
- `dark-money-trace` — Schedule E IE, super PAC → candidate targeting flow
- `anomaly-scan` — spikes, suspicious clustering, employer patterns, straw donor signals
- `bundler-detection` — group donors by employer + date to surface likely bundling
- `geo-flow` — donations by zip/state, in-district vs out-of-district ratios

Each skill returns structured data + a rendered brief. The orchestrator composes multiple skills for complex questions.

## Memory (the compounding layer)

Entity, cycle, watchlist, user context, and annotation memory. A second query about the same entity must be better than the first.

## Don't

- Don't generate synthetic data. If a test needs data, use a real filing and cache it.
- Don't hard-code an entity. Every code path is entity-parameterized.
- Don't let the brief take a side. Neutrality is the product, not a constraint.
- Don't rewrite code from Bellwether or gbrain. Architectural inspiration only, no copy-paste.
