/**
 * Pure policy helpers for gpt-context-guard.
 * No DSH imports here so these rules can be unit-tested with plain Node.js.
 */

/** Automatic-compaction threshold ratio applied only to GPT-family sessions. */
export const GPT_THRESHOLD_RATIO = 0.26

/**
 * Hard ceiling for the GPT trigger, in measured context tokens. The relay's
 * GPT routes double their input price above 272,000 tokens, so a 26% ratio
 * alone is not enough when the advertised window is larger than ~1,046,154
 * tokens (the configured relay models advertise 1,100,000). The effective
 * ratio is lowered per route so the trigger never lands above this ceiling.
 */
export const GPT_SURCHARGE_GUARD_TOKENS = 272_000

/**
 * GPT-family model id: contains `gpt` not followed by another ASCII letter.
 * Matches gpt-5.4, openai/GPT-5, chatgpt-4o-latest, gpt_oss, gpt4o; rejects gptq-*.
 */
export const GPT_MODEL_PATTERN = /gpt(?![a-z])/i

/** Retention ceiling used only when an explicit ratio would block compaction. */
const SAFE_RETAIN_RATIO = 0.16

/**
 * @param {unknown} model model id reported by the routed LLM target
 * @returns {boolean} whether the session is using a GPT-family model
 */
export function isGptModel(model) {
  return typeof model === 'string' && GPT_MODEL_PATTERN.test(model)
}

/**
 * @param {{ provider?: string, model?: string } | undefined | null} target routed target
 * @returns {boolean} whether the target's model is GPT-family
 */
export function isGptTarget(target) {
  return target !== undefined && target !== null && isGptModel(target.model)
}

/**
 * DSH provider id of the direct official OpenAI API route (api.openai.com).
 * Relays keep their own provider ids (for example my-relay) and stay on the
 * existing model-family rule below.
 */
export const OFFICIAL_OPENAI_PROVIDER = 'openai'

/**
 * Official OpenAI GPT routes whose published Standard-tier tariff has a
 * long-context multiplier in the running cost-meter price table (plus the
 * reference-configured gpt-6.3-astra official model, which uses the same tier).
 * Requests on these models are doubled once input+cache exceeds 272,000.
 * Keep in sync when OpenAI publishes new long-context priced models.
 */
export const OFFICIAL_OPENAI_LONG_CONTEXT_MODELS = Object.freeze([
  'gpt-5.4', 'gpt-5.4-pro', 'gpt-5.5', 'gpt-5.5-pro',
  'gpt-5.6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra',
  'gpt-6-astra', 'gpt-6-astra-healthcare', 'gpt-6-cyber',
  'gpt-6-luna', 'gpt-6-sol', 'gpt-6.1-sol', 'gpt-6.1-sol-healthcare',
  'gpt-6.2-astra', 'gpt-6.2-astra-healthcare', 'gpt-6.2-astra-law',
  'gpt-6.2-sol', 'gpt-6.2-sol-healthcare', 'gpt-6.3-astra',
  'gpt-daybreak-blue-latest',
])
const OFFICIAL_LONG_CONTEXT_SET = new Set(OFFICIAL_OPENAI_LONG_CONTEXT_MODELS)

/**
 * @param {unknown} provider routed provider id
 * @returns {boolean} whether this is the direct official OpenAI API provider
 */
export function isOfficialOpenAiProvider(provider) {
  return typeof provider === 'string' && provider.trim().toLowerCase() === OFFICIAL_OPENAI_PROVIDER
}

/**
 * Normalize one official model id for the tariff allowlist: case-insensitive,
 * tolerate an openai/ prefix and a trailing YYYY-MM-DD snapshot date.
 * @param {unknown} model model id
 * @returns {string}
 */
export function normalizeOfficialModelId(model) {
  if (typeof model !== 'string') return ''
  return model.trim().toLowerCase().replace(/^openai\//, '').replace(/-\d{4}-\d{2}-\d{2}$/, '')
}

/**
 * @param {unknown} model model id on the official OpenAI provider
 * @returns {boolean} whether official pricing actually doubles it at >272k
 */
export function isOfficialLongContextModel(model) {
  return OFFICIAL_LONG_CONTEXT_SET.has(normalizeOfficialModelId(model))
}

/**
 * Final scope decision for one routed target.
 * - Relays and every non-official provider: unchanged, every GPT-family model
 *   is guarded (my-relay/gpt-6.3-astra et al).
 * - Direct official OpenAI API: only GPT routes with a real long-context
 *   multiplier are guarded. Official models without such a tariff (gpt-4.1,
 *   gpt-5.2, gpt-5.4-mini, o-series, ...) keep DSH's native threshold so we
 *   do not shrink their usable context and pay extra summaries for no saving.
 * @param {{ provider?: string, model?: string } | undefined | null} target routed target
 * @returns {boolean} whether the early 26% / 272k guard should apply
 */
export function isGuardedGptTarget(target) {
  if (!isGptTarget(target)) return false
  if (!isOfficialOpenAiProvider(target.provider)) return true
  return isOfficialLongContextModel(target.model)
}

/**
 * Effective threshold ratio for one GPT route: never higher than 26%, and
 * never so high that window * ratio crosses the 272k surcharge guard.
 * @param {unknown} contextWindow adapter-declared context window, in tokens
 * @param {number} [ratio] GPT ratio ceiling (default 0.26)
 * @param {number} [guardTokens] absolute trigger ceiling (default 272,000)
 * @returns {number} ratio to price this route with
 */
export function resolveGptThresholdRatio(
  contextWindow,
  ratio = GPT_THRESHOLD_RATIO,
  guardTokens = GPT_SURCHARGE_GUARD_TOKENS,
) {
  if (typeof contextWindow !== 'number' || !Number.isFinite(contextWindow) || contextWindow <= 0) {
    return ratio
  }
  return Math.min(ratio, guardTokens / contextWindow)
}

function withGptThreshold(policy, ratio) {
  const next = { ...policy, thresholdRatio: ratio }
  // Keep the verbatim tail proportional to the EARLY GPT threshold, not to the
  // whole model window. The base default (16% of W-O = 160k here) would spend
  // most of the 260k early budget on retention and can leave no balanced range
  // to compact; DSH then returns null and auto-compaction silently does nothing.
  // Scaling to 16% of the guarded threshold keeps ~41.6k verbatim instead.
  if (next.retainTokens === undefined && typeof next.retainRatio === 'number') {
    next.retainRatio = Math.min(next.retainRatio, Math.min(SAFE_RETAIN_RATIO, ratio * SAFE_RETAIN_RATIO))
  }
  return next
}

/**
 * Derive the policy view used only while a GPT-family target is being priced.
 * The engine's resolved config is never mutated; non-GPT targets keep using it.
 * @param {object} baseConfig ResolvedConfig owned by BasicCompactionEngine
 * @param {number} [ratio] effective threshold ratio for GPT-family targets
 * @returns {object} immutable config with GPT threshold overrides applied
 */
export function buildGptPolicyConfig(baseConfig, ratio = GPT_THRESHOLD_RATIO) {
  const defaults = withGptThreshold(baseConfig, ratio)
  const sourcePolicies = Array.isArray(baseConfig.modelPolicies) ? baseConfig.modelPolicies : []
  const modelPolicies = Object.freeze(sourcePolicies.map((policy) => (
    isGptModel(policy.model) ? Object.freeze(withGptThreshold(policy, ratio)) : policy
  )))
  return Object.freeze({ ...defaults, modelPolicies })
}

/**
 * Ratio-based token budget before the engine's own output/headroom cap.
 * @param {number} contextWindow routed model context window in tokens
 * @param {number} [ratio] threshold ratio
 * @returns {number} floor(contextWindow * ratio)
 */
export function ratioBudgetTokens(contextWindow, ratio = GPT_THRESHOLD_RATIO) {
  return Math.floor(contextWindow * ratio)
}
