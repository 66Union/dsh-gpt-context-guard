# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project adheres to [Semantic Versioning](https://semver.org/).

## [0.2.0] - 2026-12-26

### Added

- Provider-aware scope for the official OpenAI API (`provider === "openai"`).
- Official long-context allowlist covering OpenAI-published long-context priced models plus `gpt-6.2-sol` / `gpt-6.2-astra` / `gpt-6.3-astra` configured on the official route.
- Official non-surcharge models (`gpt-4.1`, `gpt-5.2`, `gpt-5.4-mini`, `o3`, ...) keep native DSH thresholds to avoid unnecessary summarization and cache churn.
- Unit tests for provider identification, allowlist routing and model-id normalization.

### Fixed

- Declared all compaction dependencies (`llm`, `tokenMeter`, `sessions`, `sessionProjections`) so the guard works in the live Cordis composition.
- Scaled the verbatim retention tail to `effectiveRatio × 0.16`, leaving enough room for the compactor to actually reduce an early-triggered context.

## [0.1.0] - 2026-12-24

### Added

- Initial DeepSeek Harness host plugin using `ctx.effect` and a per-call Proxy policy view on the live `ctx.compaction` engine.
- GPT-family guard threshold `min(0.26, 272000 / contextWindow)` with absolute 272k ceiling.
- Relay/other-provider blanket GPT coverage; non-GPT models stay on DSH native policy.
- Original SVG icon, English/Chinese locales and pure policy tests.
