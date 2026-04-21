# fec-analyst

> **AI political intelligence analyst.** Paste a candidate, PAC, donor, or industry — get the brief a senior opposition researcher would spend a week on.

Built on the [OpenFEC](https://api.open.fec.gov/developers/) public API. MIT licensed. No paywalls, no scraping, no proprietary data.

---

## Why this exists

- **OpenSecrets killed their public API** in April 2025.
- **OpenFEC** has beautiful raw data but requires code.
- **Quorum** charges $30K/seat.
- There was nothing in the middle — no AI-native agent that turns *"here's a candidate name"* into a real research brief.

fec-analyst fills that gap. Nine skills, each an endpoint a senior political finance analyst would build by hand. One CLI, an MCP server that drops straight into Claude Code / Desktop, an `ask` orchestrator for natural language, and a watchlist that writes daily change-detection digests.

## Thirty-second demo

```sh
$ fec-analyst candidate "Jon Tester" --cycle=2024
```

> **TESTER, R. JON — 2024 cycle brief**
> *Democrat candidate for U.S. Senate, MT. FEC candidate ID: S6MT00162.*
>
> - Raised **$93,570,123** and spent **$95,689,258** this cycle (burn rate 102.3%).
> - Ended the period with **$765,624** cash on hand and $0 in debts.
> - Small-dollar (<$200) donations account for **54.6%** of Schedule A receipts; $2,000+ large-dollar buckets account for **20.2%**.
> - **89.7%** of itemized individual contributions came from outside MT.
> - Largest non-noise occupation cluster: **ATTORNEY** ($2,991,769).

Full brief: **[examples/candidate-tester-2024.md](examples/candidate-tester-2024.md)**.

## The brief a consultant charges $5K for, in one command

```sh
$ fec-analyst darkmoney --committee-id=C00865444 --cycle=2024
```

For WINSENATE (the Senate Majority PAC's IE affiliate) in 2024:

| | |
|---|---:|
| Total IE | **$626,311,588** |
| Oppose-spending share | **92.3%** |
| Largest oppose target | Bernie Moreno (R-OH) — $144,531,469 |
| Largest support target | Colin Allred (D-TX) — $20,178,908 |
| Biggest ad vendor | Waterfront Strategies — **$458M (73% of spend)** |
| October 2024 alone | **$384M** |

Full brief: **[examples/darkmoney-winsenate-2024.md](examples/darkmoney-winsenate-2024.md)**.

## The "holy shit" moment

```sh
$ fec-analyst bundler "Jon Tester" --cycle=2024
```

Surfaces employer clusters that match the textbook bundling pattern (≥10 distinct donors, ≥50% at near-max, ≥50% of the money in a 14-day window):

> **BLACKROCK — textbook bundler signal**
> Total: **$49,100** across 16 distinct donors. **82.4%** at ≥ 90% of the $3,300 limit.
> 14 of 16 contributions on **2024-05-02** or **2024-05-06** — a two-day window consistent with a fundraiser event.

Full brief: **[examples/bundler-tester-2024.md](examples/bundler-tester-2024.md)**.

Every flag is a *pattern match*, not a legal finding. The scoring heuristic and thresholds are printed in the output — reproducible, reviewable, uniform across committees.

---

## Install

Requires [Bun](https://bun.sh) ≥ 1.1.

```sh
git clone https://github.com/toddegray/fec-analyst.git
cd fec-analyst
bun install
bun run src/cli.ts init
```

`init` walks you through getting a free OpenFEC API key from [api.data.gov](https://api.data.gov/signup/). Takes 30 seconds.

Anthropic key is optional — required only for the `ask` orchestrator (natural-language interface). Every other skill runs without one.

## Skills

```
setup:
  init          Interactive first-run setup
  config        Show the resolved configuration
  ping          Sanity-check the OpenFEC key

analysis:
  candidate     Full finance brief for one candidate
  committee     Committee / PAC brief with hybrid-super-PAC routing flag
  donor         Giving history for an individual donor
  race          Side-by-side comparison of every candidate in a race
  geo           Donor geography (zip + state concentration)
  diff          Cycle-over-cycle diff of a stored entity
  bundler       Employer clusters matching the textbook bundler pattern
  anomaly       Threshold-based concentration scorecard
  darkmoney     Super-PAC IE traced to its candidate targets
  industry      Giving pattern for one or more employer keywords

natural language:
  ask           "who raised more in the MT Senate race?" → correct skill call

interfaces:
  mcp           Start the MCP stdio server (Claude Code / Desktop / Cursor)

automation:
  watch         Scheduled refresh + change-detection digest
  render-site   Zero-dep static HTML site from stored briefs

memory:
  recall        Stored briefs + annotations for an entity (no network)
  annotate      Attach a free-text note that carries into future recalls
```

`fec-analyst --help` is the full reference.

---

## Architecture

```
┌──────────────────────────────────────────────────────────┐
│ Surfaces:  CLI  ·  MCP server  ·  ask (LLM)  ·  site     │
└───────────────┬──────────────────────────────────────────┘
                │
┌───────────────▼──────────────────────────────────────────┐
│ Skills (src/skills/):                                    │
│   candidate-brief, committee-brief, donor-profile,       │
│   race-comparison, geo-flow, cycle-diff,                 │
│   bundler-detection, anomaly-scan, dark-money-trace,     │
│   industry-influence                                     │
│                                                          │
│ Each skill is a pure function: (client, input) →         │
│   Brief<TData> = { structured data + markdown +          │
│                    citations to fec.gov URLs }           │
└───────────────┬──────────────────────────────────────────┘
                │
┌───────────────▼──────────────────────────────────────────┐
│ Core:                                                    │
│   OpenFecClient  — rate-limited, disk-cached,            │
│                    429-retry + adaptive cooldown         │
│   endpoint helpers — typed via zod schemas,              │
│                      live-verified against real data     │
│   config          — ~/.fec-analyst/config.json           │
│                      + env-var overrides                 │
└───────────────┬──────────────────────────────────────────┘
                │                             ┌────────────┐
┌───────────────▼───────────────┐          ┌──▶ entity memory│
│  OpenFEC API (api.data.gov)    │          │  SQLite        │
│  Schedule A / B / E, candidates│          │  briefs,       │
│  committees, totals            │          │  annotations,  │
└────────────────────────────────┘          │  watchlist     │
                                            └────────────────┘
```

**Runtime**: TypeScript on Bun. **Database**: bun:sqlite with a statement cache. **LLM**: Anthropic Claude (Opus 4.7 by default) for the `ask` orchestrator only.

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the deeper walk-through.

## Memory as a compounding layer

Every skill run persists a `Brief` envelope to SQLite, keyed on `(entity, skill, cycle)`. The second time you ask about a candidate, the tool can:

- replay the stored brief with zero API calls (`recall --brief`)
- diff the new brief against the old one (`diff`)
- surface user-authored notes in every subsequent output (`annotate` + `recall`)
- render the complete memory to a static HTML site (`render-site`)

A second query about the same entity is better than the first. The tenth is better than the second.

## Neutrality

**This is an analytical tool. It produces the same brief regardless of party or ideology.** The pattern-matching heuristics (bundler score, anomaly thresholds) are fixed, printed in the output, and applied uniformly to every committee.

- No predictions. No recommendations. No "should."
- Every figure cites a filing; hallucinated numbers are unshippable.
- Demo examples are bipartisan pairs (Tester/Sheehy, SMP/SLF, Yass/Hoffman).
- Support/oppose direction on IE comes from what the committee itself filed.

## Data sources

- OpenFEC API (primary, via api.data.gov) — candidates, committees, totals, Schedule A / B / E
- Nothing else, yet. Planned: FEC bulk data for heavier analytics, bioguide.congress.gov + congress.gov for legislation-timing correlation, Senate/House LDA for lobbying cross-reference.

## Examples

- [candidate-tester-2024.md](examples/candidate-tester-2024.md) / [candidate-sheehy-2024.md](examples/candidate-sheehy-2024.md) — Senate MT 2024 bipartisan pair
- [committee-smp-2024.md](examples/committee-smp-2024.md) / [committee-slf-2024.md](examples/committee-slf-2024.md) — the Dem / GOP Senate super PACs
- [donor-yass-2022-2024.md](examples/donor-yass-2022-2024.md) / [donor-hoffman-2022-2024.md](examples/donor-hoffman-2022-2024.md) — megadonor profiles from each side
- [race-mt-senate-2024.md](examples/race-mt-senate-2024.md) — all 11 candidates on the ballot
- [diff-tester-2018-2024.md](examples/diff-tester-2018-2024.md) — what changes in 6 years
- [geo-tester-2024.md](examples/geo-tester-2024.md) / [geo-sheehy-2024.md](examples/geo-sheehy-2024.md) — zip-level donor flow
- [bundler-tester-2024.md](examples/bundler-tester-2024.md) — the BlackRock textbook flag
- [anomaly-tester-2024.md](examples/anomaly-tester-2024.md) — threshold-based scorecard
- [darkmoney-winsenate-2024.md](examples/darkmoney-winsenate-2024.md) — $626M IE traced
- [ask/ask-tester-anomaly-2024.md](examples/ask/ask-tester-anomaly-2024.md) — the orchestrator in action

## License

MIT. See [LICENSE](LICENSE).
