# ask demo: "Is anything unusual about Jon Tester's 2024 fundraising?"

**Command:** `fec-analyst ask "Is anything unusual about Jon Tester's 2024 fundraising?" --verbose --stats`

**Tool Claude picked:** `anomaly_scan({"candidate_query":"Jon Tester","cycle":2024})`

**Token usage:** 2501 input / 868 output / 2955 cache read

---

## Jon Tester 2024 — Four concentration indicators above threshold

Tester's re-election committee (C00412304) trips 4 of 7 threshold indicators on the anomaly scan — the dominant signal is a heavily **out-of-state, attorney-weighted donor base**, paired with a parallel small-dollar surge.

- **Out-of-state dependence: 89.7%** of state-attributed receipts came from outside Montana (threshold 70%). California alone supplied **$11.4M (20.0%)** — at the "notable" line for single non-home-state concentration.
- **Attorneys dominate the occupation mix: 18.2%** of occupation-attributed receipts (**$2.99M**) came from donors listing ATTORNEY — nearly 2× the 10% threshold.
- **Small-dollar share: 54.6%** of receipts were under $200 (threshold 50%). Reported as notable, not adverse — consistent with a national grassroots/ActBlue-style program running in parallel with the large-dollar base.
- **Employer HHI 0.0161** (threshold 0.0100) — elevated clustering across the top 100 employers, though the top single employer (GOOGLE, $102K) is only 4.9%, just under the 5% line. So the concentration is diffuse across many firms, not one bundler.
- **Max-out share 20.2%** — well below the 50% threshold, so no large-dollar over-reliance.

Net read: a nationalized donor base (coastal, attorney-heavy, grassroots-supplemented) rather than a Montana-rooted one — expected pattern for a high-profile contested Senate incumbent, but every indicator except max-out share and top-employer share is above or at threshold.

### Sources
- Receipts by size/state/employer/occupation, C00412304, 2024: https://www.fec.gov/data/receipts/?committee_id=C00412304&cycle=2024
- Individual contributions detail: https://www.fec.gov/data/receipts/individual-contributions/?committee_id=C00412304&cycle=2024
