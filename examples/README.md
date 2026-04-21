# Examples

Committed hero briefs produced by fec-analyst against real 2024 FEC data. Every example is regeneratable by running the command at the top — the tool is deterministic on the same filing set.

Paired samples are bipartisan on purpose: the brief template is identical for each side of every pair. The differences come from the filings, not from the tool.

## Candidates

- **[candidate-tester-2024.md](candidate-tester-2024.md)** — `candidate "Jon Tester" --cycle=2024`
  *$93.6M raised, 102.3% burn rate, 54.6% small-dollar, 89.7% out-of-state, ATTORNEY-heavy.*
- **[candidate-sheehy-2024.md](candidate-sheehy-2024.md)** — `candidate "Tim Sheehy" --cycle=2024`
  *$30M raised, 95.4% burn, 37.1% small-dollar, 77.9% out-of-state, CEO-heavy.*

## Committees / super PACs

- **[committee-smp-2024.md](committee-smp-2024.md)** — `committee --committee-id=C00484642 --cycle=2024`
  *Hybrid-super-PAC signal: $0 direct IE, routes 80% of disbursements to affiliate WINSENATE.*
- **[committee-slf-2024.md](committee-slf-2024.md)** — `committee --committee-id=C00571703 --cycle=2024`
  *$299M raised, $211M direct IE, 100% of donors in the $2,000+ bucket, no affiliate routing.*

## Donors

- **[donor-yass-2022-2024.md](donor-yass-2022-2024.md)** — `donor "YASS, JEFFREY" --state=PA --cycles=2024,2022`
  *Narrowed to the Susquehanna Int'l Group founder; $3.4M across 14 contributions.*
- **[donor-hoffman-2022-2024.md](donor-hoffman-2022-2024.md)** — `donor "HOFFMAN, REID" --cycles=2024,2022`
  *Name-collision warning on: 59 distinct identity variants. Demonstrates the tool surfacing uncertainty rather than silently merging.*

## Race / timeline

- **[race-mt-senate-2024.md](race-mt-senate-2024.md)** — `race --state=MT --office=S --cycle=2024`
  *All 11 candidates on the 2024 MT Senate ballot. Strict `election_year` filter, alphabetical order, mechanical "largest receipts" headline.*
- **[diff-tester-2018-2024.md](diff-tester-2018-2024.md)** — `diff S6MT00162 --kind=candidate --from-cycle=2018 --to-cycle=2024`
  *Receipts +400%, small-dollar share 27.5% → 54.6%, max-out share 38.9% → 20.2%. The post-Trump fundraising restructure in one table.*

## Geography

- **[geo-tester-2024.md](geo-tester-2024.md)** — `geo --candidate-id=S6MT00162 --cycle=2024 --home-state=MT`
  *Top zip 59715 (Bozeman) at 4.2%; top 10 zips 24.8% of zip-attributed receipts.*
- **[geo-sheehy-2024.md](geo-sheehy-2024.md)** — `geo --candidate-id=S4MT00183 --cycle=2024 --home-state=MT`
  *Top zip 59715 (same); #5 = 33480 (Palm Beach, FL) at 2.9%.*

## Forensic

- **[bundler-tester-2024.md](bundler-tester-2024.md)** — `bundler --candidate-id=S6MT00162 --cycle=2024`
  *BLACKROCK ★ textbook bundler flag: 16 distinct donors, 82% at near-max, 14 of 16 contributions on 2024-05-02 or 05-06.*
- **[anomaly-tester-2024.md](anomaly-tester-2024.md)** — `anomaly --candidate-id=S6MT00162 --cycle=2024 --home-state=MT`
  *7-indicator scorecard. Uniform thresholds applied regardless of party.*
- **[darkmoney-winsenate-2024.md](darkmoney-winsenate-2024.md)** — `darkmoney --committee-id=C00865444 --cycle=2024`
  *$626M total IE, 92.3% oppose-spending. Moreno opposed $145M, Sheehy opposed $47M, Allred supported $20M. Waterfront Strategies got 73% of the ad buy. October 2024 alone = $384M.*

## Natural language

- **[ask/ask-tester-anomaly-2024.md](ask/ask-tester-anomaly-2024.md)** — `ask "Is anything unusual about Jon Tester's 2024 fundraising?"`
  *Claude picks `anomaly_scan`, calls it, composes a 5-bullet synthesis with source URLs. One tool call, 2501/868 tokens + cache hits.*

---

*All data from OpenFEC via the api.data.gov gateway. Every figure in every brief links to the underlying FEC filing.*
