import test from 'node:test'
import assert from 'node:assert/strict'
import {
  GPT_MODEL_PATTERN,
  GPT_SURCHARGE_GUARD_TOKENS,
  GPT_THRESHOLD_RATIO,
  OFFICIAL_OPENAI_LONG_CONTEXT_MODELS,
  OFFICIAL_OPENAI_PROVIDER,
  buildGptPolicyConfig,
  isGptModel,
  isGptTarget,
  isGuardedGptTarget,
  isOfficialLongContextModel,
  isOfficialOpenAiProvider,
  normalizeOfficialModelId,
  ratioBudgetTokens,
  resolveGptThresholdRatio,
} from '../lib/policy.js'

test('GPT ratio is 26% and absolute surcharge guard is 272k tokens', () => {
  assert.equal(GPT_THRESHOLD_RATIO, 0.26)
  assert.equal(GPT_SURCHARGE_GUARD_TOKENS, 272_000)
})

test('recognizes GPT-family model ids regardless of case/provider prefix', () => {
  const yes = [
    'gpt-5.4', 'gpt-5.2', 'gpt-5.1-codex', 'gpt-4o', 'gpt-4o-mini', 'gpt-4.1',
    'openai/gpt-5.4', 'GPT-5.4', 'ChatGPT-4o-latest', 'gpt_oss', 'gpt4o', 'gpt',
    'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.3-astra',
  ]
  for (const model of yes) assert.equal(isGptModel(model), true, model)
})

test('leaves non-GPT models on DSH defaults', () => {
  const no = [
    'deepseek-chat', 'deepseek-reasoner', 'deepseek-v4.1-flash-1214', 'glm-5.3-flash',
    'claude-opus-4-1', 'gemini-2.5-pro', 'qwen3-max', 'glm-4.6', 'kimi-k2', 'o3',
    'gptq-llama-70b', 'mygptmodel', 'gpts', '', null, undefined, 42,
  ]
  for (const model of no) assert.equal(isGptModel(model), false, String(model))
})

test('isGptTarget reads the routed model, not the provider name', () => {
  assert.equal(isGptTarget({ provider: 'my-relay', model: 'gpt-6.2-sol' }), true)
  assert.equal(isGptTarget({ provider: 'openai', model: 'deepseek-v4.1-flash-1214' }), false)
  assert.equal(isGptTarget(undefined), false)
  assert.equal(isGptTarget(null), false)
})

test('26% of a 1,048,576-token window is ~272.6k before the guard', () => {
  assert.equal(ratioBudgetTokens(1_048_576), 272_629)
  assert.equal(ratioBudgetTokens(1_048_576, 0.8), 838_860)
})

test('configured relay GPT window (1,100,000) is capped at 272,000 tokens, not 286,000', () => {
  const ratio = resolveGptThresholdRatio(1_100_000)
  assert.ok(ratio < 0.26)
  assert.equal(Math.floor(1_100_000 * ratio), 272_000)
  assert.equal(ratioBudgetTokens(1_100_000, ratio), 272_000)
})

test('absolute guard also prevents 26% exceeding 272k on other large windows', () => {
  for (const window of [1_048_576, 1_100_000, 1_500_000, 2_000_000, 10_000_000]) {
    const ratio = resolveGptThresholdRatio(window)
    const budget = Math.floor(window * ratio)
    assert.ok(ratio <= 0.26, String(window))
    assert.ok(budget <= 272_000, `${window} -> ${budget}`)
    assert.ok(budget >= 271_999, `not needlessly early: ${window} -> ${budget}`)
  }
})

test('smaller windows keep the plain 26% ratio', () => {
  for (const [window, budget] of [[1_000_000, 260_000], [400_000, 104_000], [200_000, 52_000], [128_000, 33_280]]) {
    const ratio = resolveGptThresholdRatio(window)
    assert.equal(ratio, 0.26)
    assert.equal(Math.floor(window * ratio), budget)
  }
})

test('unknown/invalid window falls back to 26% so the base engine reports its own capacity error', () => {
  for (const bad of [undefined, null, 0, -1, NaN, Infinity, '1100000']) {
    assert.equal(resolveGptThresholdRatio(bad), 0.26)
  }
})

const base = Object.freeze({
  thresholdRatio: 0.8,
  headroomTokens: 65536,
  maxTokens: 65536,
  retainRatio: 0.16,
  summarizationProvider: '',
  summarizationModel: '',
  compactionRetries: 1,
  maxOverflowRetries: 1,
  auto: true,
  modelPolicies: Object.freeze([
    Object.freeze({ provider: 'relay', model: 'gpt-5.4', thresholdRatio: 0.8 }),
    Object.freeze({ provider: 'relay', model: 'deepseek-chat', thresholdRatio: 0.9 }),
  ]),
})

test('derived config lowers only GPT targets and never mutates the base', () => {
  const ratio = resolveGptThresholdRatio(1_100_000)
  const effective = buildGptPolicyConfig(base, ratio)
  assert.equal(effective.thresholdRatio, ratio)
  assert.equal(effective.modelPolicies[0].thresholdRatio, ratio)
  assert.equal(effective.modelPolicies[1].thresholdRatio, 0.9)
  assert.equal(effective.retainRatio, ratio * 0.16, 'verbatim tail scales with the early GPT threshold')
  assert.equal(base.thresholdRatio, 0.8)
  assert.equal(base.modelPolicies[0].thresholdRatio, 0.8)
  assert.ok(Object.isFrozen(effective))
  assert.ok(Object.isFrozen(effective.modelPolicies))
  assert.ok(Object.isFrozen(effective.modelPolicies[0]))
})

test('incompatible explicit retainRatio is clamped only in GPT policy view', () => {
  const oddBase = { ...base, retainRatio: 0.3, modelPolicies: [] }
  const effective = buildGptPolicyConfig(oddBase, 0.26)
  assert.equal(effective.thresholdRatio, 0.26)
  assert.equal(effective.retainRatio, 0.26 * 0.16)
  assert.equal(oddBase.retainRatio, 0.3, 'original config object untouched')
})

test('guard keeps retention room for very large windows', () => {
  const ratio = resolveGptThresholdRatio(10_000_000)
  const effective = buildGptPolicyConfig({ ...base, modelPolicies: [] }, ratio)
  assert.equal(effective.retainRatio, ratio * 0.16)
  assert.ok(effective.retainRatio < effective.thresholdRatio)
})

test('official OpenAI provider is identified exactly, not by loose prefix', () => {
  assert.equal(OFFICIAL_OPENAI_PROVIDER, 'openai')
  for (const provider of ['openai', 'OpenAI', ' openai ']) assert.equal(isOfficialOpenAiProvider(provider), true)
  for (const provider of ['my-relay', 'openai-relay', 'openai-codex', 'azure', 'openrouter', '', null, undefined]) {
    assert.equal(isOfficialOpenAiProvider(provider), false, String(provider))
  }
})

test('official long-context allowlist includes configured OpenAI gpt-6.2/6.3 and published tiered models', () => {
  for (const model of ['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.3-astra', 'gpt-5.4-pro', 'gpt-5.5-pro', 'gpt-6-astra-healthcare', 'gpt-daybreak-blue-latest']) {
    assert.ok(OFFICIAL_OPENAI_LONG_CONTEXT_MODELS.includes(model), model)
    assert.equal(isOfficialLongContextModel(model), true, model)
  }
  assert.equal(isOfficialLongContextModel('GPT-6.3-Astra'), true, 'case-insensitive')
  assert.equal(isOfficialLongContextModel('openai/gpt-6.2-astra'), true, 'provider-prefixed tolerance')
  assert.equal(isOfficialLongContextModel('gpt-6.2-astra-2026-11-25'), true, 'dated snapshot tolerance')
})

test('official OpenAI GPT routes with long-context pricing are guarded', () => {
  const guarded = [
    'gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6-astra',
    'gpt-5.4', 'gpt-5.4-pro', 'gpt-5.5', 'gpt-5.5-pro', 'gpt-5.6-sol',
    'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-6-astra-healthcare', 'gpt-6-cyber',
  ]
  for (const model of guarded) assert.equal(isGuardedGptTarget({ provider: 'openai', model }), true, model)
  assert.equal(isGuardedGptTarget({ provider: 'OpenAI', model: 'gpt-6.3-astra' }), true)
})

test('official OpenAI models without a long-context multiplier keep native DSH thresholds', () => {
  const native = [
    'gpt-4.1', 'gpt-4.1-mini', 'gpt-4o', 'gpt-5', 'gpt-5.2', 'gpt-5.3-codex',
    'gpt-5.4-mini', 'gpt-5.4-nano', 'gpt-5.6-cyber', 'gpt-daybreak-red-latest',
    'o1', 'o3', 'o3-pro', 'o4-mini',
  ]
  for (const model of native) assert.equal(isGuardedGptTarget({ provider: 'openai', model }), false, model)
})

test('relay and other provider GPT routes keep the existing blanket GPT-family guard', () => {
  for (const provider of ['my-relay', 'openai-relay', 'openrouter', 'relay', undefined]) {
    for (const model of ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-5.4', 'gpt-4o']) {
      assert.equal(isGuardedGptTarget({ provider, model }), true, `${provider}/${model}`)
    }
  }
  assert.equal(isGuardedGptTarget({ provider: 'my-relay', model: 'deepseek-v4.1-flash-1214' }), false)
  assert.equal(isGuardedGptTarget(null), false)
})

test('official gpt-6.3-astra on its 1,100,000 window triggers at 272,000 tokens', () => {
  const target = { provider: 'openai', model: 'gpt-6.3-astra' }
  assert.equal(isGuardedGptTarget(target), true)
  const ratio = resolveGptThresholdRatio(1_100_000)
  assert.equal(Math.floor(1_100_000 * ratio), 272_000)
  assert.ok(ratio < GPT_THRESHOLD_RATIO)
})
