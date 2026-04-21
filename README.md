# fec-analyst

> AI political intelligence analyst. Paste a candidate, PAC, donor, or industry — get the brief a consultant would charge $5K for.

Built on the [OpenFEC](https://api.open.fec.gov/developers/) public API. No paywalls, no scraping, no proprietary data.

## Status

Pre-release. v0.1 in active development.

## Install

Requires [Bun](https://bun.sh) ≥ 1.1.

```
git clone https://github.com/toddegray/fec-analyst.git
cd fec-analyst
bun install
bun run src/cli.ts init
```

## Neutrality

This is an analytical tool. It produces the same brief regardless of party or ideology. Every claim links to the underlying FEC filing. No predictions, no recommendations, no "should."

## License

MIT
