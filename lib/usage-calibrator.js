/**
 * Actual-usage calibration for the GPT context guard (pure, dependency-free).
 *
 * DSH's tokenMeter already anchors the durable prompt with the latest provider
 * usage sample when it can prove the sample belongs to the same request header.
 * That is still a *last observation* estimate: a relay can under-report on a
 * cache-hit call and then report a much larger prompt on the next call. This
 * module learns that under-reporting factor from completed calls and projects
 * the next meter reading upward before the next model request.
 *
 * The design borrows two small ideas from mature coding agents:
 * - Cline's context calibration: clamp actual/estimated into [1, 4] and shrink
 *   the input budget by that factor.
 * - OpenCode's provider-usage anchoring: compare only observations from the
 *   same route, and reject implausible ratios instead of poisoning the state.
 *
 * A fresh non-official GPT relay starts with a conservative 1.25 safety prior
 * because its usage reporting is outside our control. Official OpenAI routes
 * start at 1.0 (DSH's own usage anchor is the source of truth) and only move
 * after an empirically observed overshoot. A downward sample (for example
 * after compaction) resets the factor to the route's prior.
 */

/** Minimal upward allowance for GPT routes served through third-party relays. */
export const RELAY_USAGE_PRIOR_FACTOR = 1.25

/** Maximum correction applied to a meter reading (same cap as Cline). */
export const MAX_USAGE_INFLATION_FACTOR = 4

/**
 * Prompt-side tokens represented by one provider usage sample.
 * `inputTokens` is uncached input in DSH; cache traffic is reported separately.
 * Output/reasoning completion tokens are deliberately excluded.
 *
 * @param {object | undefined | null} usage DSH usage sample
 * @returns {number | null} full prompt token count, or null when unavailable
 */
export function promptTokensFromUsage(usage) {
  if (usage === null || typeof usage !== 'object') return null
  const input = usage.inputTokens
  if (typeof input !== 'number' || !Number.isFinite(input) || input < 0) return null
  const cacheRead = usage.cacheReadTokens ?? 0
  const cacheWrite = usage.cacheWriteTokens ?? 0
  if (!Number.isFinite(cacheRead) || cacheRead < 0 || !Number.isFinite(cacheWrite) || cacheWrite < 0) {
    return null
  }
  return Math.ceil(input + cacheRead + cacheWrite)
}

/**
 * Prior inflation guard for a route before this process has observed a sample.
 *
 * @param {{ provider?: string } | undefined | null} target routed target
 * @returns {number} prior factor, always at least 1
 */
export function usagePriorFactor(target) {
  return typeof target?.provider === 'string' && target.provider.trim().toLowerCase() === 'openai'
    ? 1
    : RELAY_USAGE_PRIOR_FACTOR
}

/**
 * @param {number} value factor to round
 * @returns {number} four-decimal rounded factor
 */
function roundFactor(value) {
  return Math.round(value * 10_000) / 10_000
}

/**
 * Create one calibrator shared by a plugin instance for the lifetime of that
 * instance. State is weakly keyed by session so closed sessions can be
 * collected and concurrent sessions never contaminate each other's factor.
 *
 * @param {{ maxFactor?: number }} [options]
 * @returns {{ calibrate: (session: object, input: object) => object, peek: (session: object) => object | undefined }} calibrator
 */
export function createUsageCalibrator(options = {}) {
  const maxFactor = typeof options.maxFactor === 'number' && options.maxFactor >= 1
    ? options.maxFactor
    : MAX_USAGE_INFLATION_FACTOR
  /** @type {WeakMap<object, { routeKey: string, priorFactor: number, factor: number, pending: null | { rawTokens: number, revision: unknown, actualAtStart: number | null }, lastObservation: object | null }>} */
  const states = new WeakMap()

  function newState(routeKey, priorFactor) {
    return {
      routeKey,
      priorFactor,
      factor: roundFactor(Math.max(1, Math.min(maxFactor, priorFactor))),
      pending: null,
      lastObservation: null,
    }
  }

  /**
   * Reconcile a prior prediction with the newly observed provider usage.
   * A request may have advanced the durable log revision and returned usage.
   * Only the latest sample is used: this is deliberately a fast safety
   * recalibration, not a slowly decaying average that misses a single spike.
   * Clamps mirror Cline; invalid or zero-denominator samples are ignored.
   */
  function reconcile(state, actualTokens, rawTokens, revision) {
    const pending = state.pending
    if (pending === null || actualTokens === null) return null
    const revisionChanged = pending.revision === undefined || revision === undefined
      ? actualTokens !== pending.actualAtStart
      : revision !== pending.revision
    if (!revisionChanged && actualTokens === pending.actualAtStart) return null
    if (!(pending.rawTokens > 0) || !(actualTokens > 0)) return null
    const rawRatio = actualTokens / pending.rawTokens
    if (!Number.isFinite(rawRatio) || rawRatio <= 0) return null
    // A huge overshoot is exactly the dangerous case: cap the correction at
    // maxFactor instead of discarding it. Keep an elevated factor while later
    // samples are still at or above the local prediction. A downward (<1)
    // sample means the context was compacted/repaired, so only then reset to
    // the route prior.
    const next = rawRatio < 1
      ? state.priorFactor
      : Math.max(state.factor, state.priorFactor, Math.min(maxFactor, rawRatio))
    state.factor = roundFactor(Math.max(1, Math.min(maxFactor, next)))
    state.lastObservation = {
      predictedTokens: pending.rawTokens,
      actualTokens,
      ratio: rawRatio,
      factor: state.factor,
    }
    return state.lastObservation
  }

  return {
    calibrate(session, input) {
      if (session === null || typeof session !== 'object') {
        throw new TypeError('usage-calibrator: session object is required')
      }
      const routeKey = String(input?.routeKey ?? 'unknown')
      const priorFactor = Math.max(1, Math.min(maxFactor, Number(input?.priorFactor) >= 1 ? input.priorFactor : 1))
      const rawTokens = Number.isFinite(input?.rawTokens) && input.rawTokens > 0
        ? Math.ceil(input.rawTokens)
        : 0
      const actualTokens = Number.isFinite(input?.actualTokens) && input.actualTokens > 0
        ? Math.ceil(input.actualTokens)
        : null
      const revision = input?.revision

      let state = states.get(session)
      if (state === undefined || state.routeKey !== routeKey) {
        state = newState(routeKey, priorFactor)
        states.set(session, state)
      } else if (state.priorFactor !== priorFactor) {
        // Same route, changed policy prior (rare): never drop below the floor.
        state.priorFactor = priorFactor
        state.factor = roundFactor(Math.max(priorFactor, state.factor))
      }

      const observation = reconcile(state, actualTokens, rawTokens, revision)
      const projectedTokens = state.factor === 1
        ? rawTokens
        : Math.ceil(rawTokens * state.factor)
      state.pending = { rawTokens, revision, actualAtStart: actualTokens }
      return {
        rawTokens,
        projectedTokens,
        factor: state.factor,
        priorFactor: state.priorFactor,
        observation,
      }
    },

    peek(session) {
      if (session === null || typeof session !== 'object') return undefined
      const state = states.get(session)
      return state === undefined ? undefined : { ...state, pending: state.pending === null ? null : { ...state.pending } }
    },
  }
}
