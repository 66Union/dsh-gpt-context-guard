/**
 * gpt-context-guard: per-session early auto-compaction for GPT-family routes.
 *
 * A function plugin that instruments the live DSH compaction engine
 * (`ctx.compaction`, normally a BasicCompactionEngine from dsh-compaction-basic).
 * The shipped automatic listeners call `this.compactPressure(...)` on every
 * pre-step: for a routed GPT-family header our wrapper re-prices that same
 * call against an isolated policy view whose thresholdRatio is
 * min(0.26, 272000 / (contextWindow * usageCalibrationFactor)). Non-GPT
 * headers and every other engine method stay byte-for-byte the official
 * implementation.
 *
 * The calibration factor is learned from completed provider usage samples
 * (prompt-side input + cache traffic) and applied to the local meter before
 * the next model request. This catches relays whose reported prompt jumps far
 * above their cached usage-based estimate from the previous step.
 *
 * The engine instance is never wrapped in another service and its `config`
 * is never mutated: the policy override is visible only to the base method's
 * own await chain through a per-call Proxy. Concurrent GPT and non-GPT
 * sessions therefore stay isolated. Disabling the plugin restores the
 * original method through the Cordis effect disposer.
 */
import {
  GPT_SURCHARGE_GUARD_TOKENS,
  GPT_THRESHOLD_RATIO,
  buildGptPolicyConfig,
  isGuardedGptTarget,
  resolveGptThresholdRatio,
} from './policy.js'
import {
  createUsageCalibrator,
  promptTokensFromUsage,
  usagePriorFactor,
} from './usage-calibrator.js'

export const name = 'gpt-context-guard'
// Access to the live engine's ctx is checked against THIS plugin's ctx. The base engine reads llm, tokenMeter, sessions and sessionProjections during compactPressure/compactRegion, so declare all of them here.
export const inject = ['compaction', 'llm', 'tokenMeter', 'sessions', 'sessionProjections']

const STATE = Symbol.for('dsh-gpt-context-guard.installed-state')

/**
 * Wrap one live compaction engine instance. Exported for tests.
 * @param {object} engine live ctx.compaction service instance
 * @returns {() => void} disposer restoring the previous method exactly
 */
export function installGuard(engine) {
  if (engine === null || typeof engine !== 'object') {
    throw new Error('gpt-context-guard: compaction service instance is unavailable')
  }
  const previous = engine[STATE]
  if (previous !== undefined) previous.restore()

  const original = engine.compactPressure
  if (typeof original !== 'function') {
    throw new Error(
      'gpt-context-guard: the mounted compaction service does not expose compactPressure(); '
      + 'this plugin targets the basic DSH compactor in DSH 0.3.0-rc.3. Disable gpt-context-guard to restore normal behavior.',
    )
  }
  if (engine.config === null || typeof engine.config !== 'object') {
    throw new Error('gpt-context-guard: the mounted compaction service has no resolved policy config')
  }

  const hadOwn = Object.prototype.hasOwnProperty.call(engine, 'compactPressure')
  const ownDescriptor = hadOwn ? Object.getOwnPropertyDescriptor(engine, 'compactPressure') : undefined
  const gptPolicies = new Map()
  const announcedTargets = new Set()
  const calibrator = createUsageCalibrator()

  function announce(target, effectiveRatio, contextWindow, calibration) {
    const key = `${target.provider}/${target.model}`
    if (announcedTargets.has(key)) return
    announcedTargets.add(key)
    engine.ctx?.logger?.info?.(
      `gpt-context-guard: ${key} is GPT-family; contextWindow=${contextWindow}; `
      + `thresholdRatio=${effectiveRatio} (GPT ceiling ${GPT_THRESHOLD_RATIO}, guard ${GPT_SURCHARGE_GUARD_TOKENS} tokens, `
      + `usageCalibration=${calibration.factor}x prior=${calibration.priorFactor}x)`,
    )
  }

  /** Read the newest provider prompt count without trusting the heuristic alone. */
  function readActualPromptTokens(meter, session, measurement) {
    try {
      const pressure = meter?.contextPressure?.(session)
      if (typeof pressure?.pressureTokens === 'number' && Number.isFinite(pressure.pressureTokens) && pressure.pressureTokens > 0) {
        return Math.ceil(pressure.pressureTokens)
      }
    } catch {
      // Fall through to the measurement's own usage anchor (older DSH builds).
    }
    const usage = measurement?.baseline?.kind === 'usage' ? measurement.baseline.usage : undefined
    return promptTokensFromUsage(usage)
  }

  async function guardedCompactPressure(agent, header, signal, requireBelowThreshold) {
    const target = header?.config
    if (!isGuardedGptTarget(target)) {
      return original.call(engine, agent, header, signal, requireBelowThreshold)
    }
    // Read the same adapter-owned context window the base engine will price
    // against, so the 272k ceiling can be expressed as an equivalent ratio.
    const info = await engine.ctx.llm.resolveModelInfo(target.provider, target.model, signal)
    const contextWindow = info?.context?.contextWindow
    const baseRatio = resolveGptThresholdRatio(
      contextWindow, GPT_THRESHOLD_RATIO, GPT_SURCHARGE_GUARD_TOKENS,
    )
    // Actual-usage calibration. DSH reruns the estimator on every step; using
    // the newest committed provider prompt and the previous pre-call prediction
    // lets us discover route-specific under-reporting (for example a cache-hit
    // sample of 234,778 followed by a 407,033-token uncached request).
    let calibration = { factor: 1, projectedTokens: 0, rawTokens: 0, priorFactor: usagePriorFactor(target), observation: null }
    const meter = engine.ctx?.tokenMeter
    if (meter !== undefined && meter !== null && typeof meter.measure === 'function') {
      try {
        const measurement = meter.measure(agent.session, header)
        const rawTokens = typeof measurement?.totalTokens === 'number' && Number.isFinite(measurement.totalTokens)
          ? measurement.totalTokens : 0
        const actualTokens = readActualPromptTokens(meter, agent.session, measurement)
        const routeKey = `${target.provider}\u0000${target.model}\u0000${target.reasoningEffort ?? ''}`
        calibration = calibrator.calibrate(agent.session, {
          routeKey,
          rawTokens,
          actualTokens,
          revision: measurement?.logRevision,
          priorFactor: usagePriorFactor(target),
        })
        if (calibration.observation !== null && calibration.observation.ratio > 1.05) {
          engine.ctx?.logger?.info?.(
            `gpt-context-guard: actual usage calibrated ${target.provider}/${target.model}: `
            + `actual=${calibration.observation.actualTokens}, predicted=${calibration.observation.predictedTokens}, `
            + `ratio=${calibration.observation.ratio.toFixed(4)}, factor=${calibration.factor}`,
          )
        }
      } catch (error) {
        // Calibration is an optimization, never a reason to disable the base
        // guard or prevent DSH from reporting its own capacity errors.
        engine.ctx?.logger?.warn?.('gpt-context-guard: usage calibration unavailable; using base guard at factor 1', error)
      }
    }
    // Shrink the effective token budget by the learned inflation factor. The
    // original engine still performs its own O(surface) measurement and sees
    // the tighter ratio through the isolated policy Proxy.
    const effectiveRatio = baseRatio / Math.max(1, calibration.factor)
    let effectiveConfig = gptPolicies.get(effectiveRatio)
    if (effectiveConfig === undefined) {
      effectiveConfig = buildGptPolicyConfig(engine.config, effectiveRatio)
      gptPolicies.set(effectiveRatio, effectiveConfig)
      if (gptPolicies.size > 64) gptPolicies.clear()
      gptPolicies.set(effectiveRatio, effectiveConfig)
    }
    announce(target, effectiveRatio, contextWindow, calibration)
    // The base engine reads `this.config` throughout compactPressure (pricing
    // and the summarizer target). A per-call Proxy supplies the GPT policy view
    // only inside this await chain; the live instance and other sessions keep
    // their original config.
    const pricedView = new Proxy(engine, {
      get(instance, property, receiver) {
        if (property === 'config') return effectiveConfig
        return Reflect.get(instance, property, receiver)
      },
    })
    return original.call(pricedView, agent, header, signal, requireBelowThreshold)
  }

  let restored = false
  const state = {
    original,
    restore() {
      if (restored) return
      restored = true
      if (engine[STATE] === state) delete engine[STATE]
      if (hadOwn) Object.defineProperty(engine, 'compactPressure', ownDescriptor)
      else delete engine.compactPressure
    },
  }

  Object.defineProperty(engine, 'compactPressure', {
    value: guardedCompactPressure,
    writable: true,
    enumerable: false,
    configurable: true,
  })
  Object.defineProperty(engine, STATE, { value: state, writable: true, enumerable: false, configurable: true })
  return state.restore
}

/**
 * Cordis entry point. `inject: ['compaction']` makes the official compactor
 * available before this runs, whatever its row id is in the profile.
 * @param {object} ctx plugin context
 */
export function apply(ctx) {
  const engine = ctx.compaction ?? ctx.get?.('compaction')
  const install = () => installGuard(engine)
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => {
      const restore = install()
      return () => { restore() }
    })
  } else {
    install()
  }
}

export default { name, inject, apply }
