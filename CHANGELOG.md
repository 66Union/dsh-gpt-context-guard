# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project adheres to [Semantic Versioning](https://semver.org/).

## [0.3.0] - 2026-12-26

### Added

- Actual-usage calibration in `lib/usage-calibrator.js`: reads the latest normalized provider prompt size through `tokenMeter.contextPressure()` (fallback: `measure().baseline.usage`), compares it with the previous pre-request `measure().totalTokens` prediction, and learns a per-session/per-route inflation factor clamped to `[1, 4]`.
- Non-official GPT relays start with a `1.25x` safety prior before any sample (1.1M window: ~217,600 local-token trigger); official OpenAI direct routes start at `1.0x` and only tighten after a measured overshoot.
- Learned factors stay elevated while samples are at or above local predictions and reset to the route prior on a downward sample (for example after compaction), preventing immediate compaction loops.
- Structured `info` log when a new actual-usage sample raises the factor by more than 5%; calibration failures fall back to the base guard with a warning and never suppress DSH capacity errors.

### Fixed

- Real-session sequence where a relay reported 234,778 prompt tokens on a cache-hit call and 407,033 uncached 50 seconds later without the local heuristic reaching 272k: the relay prior now compacts before the dangerous step, and an observed overshoot tightens the next pre-step even if the meter still reports a low number.

### Tests

- Added 9 pure usage-calibrator tests and 8 guard integration tests (35 total with the original policy suite), covering normalized usage buckets, relay prior, same-revision deduplication, learned inflation, 4x cap, route/session isolation, downward reset, contextPressure fallback, meter failures, and restore.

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
