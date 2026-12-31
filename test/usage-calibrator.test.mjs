import test from 'node:test'
import assert from 'node:assert/strict'

import {
  MAX_USAGE_INFLATION_FACTOR,
  RELAY_USAGE_PRIOR_FACTOR,
  createUsageCalibrator,
  promptTokensFromUsage,
  usagePriorFactor,
} from '../lib/usage-calibrator.js'

test('prompt usage sums the three disjoint input buckets and excludes output', () => {
  assert.equal(promptTokensFromUsage({
    inputTokens: 35_226,
    cacheReadTokens: 199_552,
    outputTokens: 1_400,
    totalTokens: 236_178,
  }), 234_778)
  assert.equal(promptTokensFromUsage({
    inputTokens: 407_033,
    cacheReadTokens: 0,
    cacheWriteTokens: 512,
    outputTokens: 590,
  }), 407_545)
  assert.equal(promptTokensFromUsage({ inputTokens: 0 }), 0)
  for (const invalid of [null, undefined, {}, { inputTokens: -1 }, { inputTokens: NaN }, { inputTokens: 1, cacheReadTokens: -2 }]) {
    assert.equal(promptTokensFromUsage(invalid), null)
  }
})

test('relays start with a conservative prior while official OpenAI starts at 1.0', () => {
  assert.equal(usagePriorFactor({ provider: 'my-relay' }), RELAY_USAGE_PRIOR_FACTOR)
  assert.equal(usagePriorFactor(undefined), RELAY_USAGE_PRIOR_FACTOR)
  assert.equal(usagePriorFactor({ provider: 'openai' }), 1)
  assert.equal(usagePriorFactor({ provider: 'OpenAI ' }), 1)
})

test('first relay observation projects 200k to 250k using only the 1.25 safety prior', () => {
  const calibrator = createUsageCalibrator()
  const session = {}
  const first = calibrator.calibrate(session, {
    routeKey: 'my-relay/gpt-6.3-astra/high', rawTokens: 200_000, actualTokens: 180_000,
    revision: 10, priorFactor: RELAY_USAGE_PRIOR_FACTOR,
  })
  assert.equal(first.factor, 1.25)
  assert.equal(first.projectedTokens, 250_000)
  assert.equal(first.observation, null)
})

test('same log revision never updates the factor twice', () => {
  const calibrator = createUsageCalibrator()
  const session = {}
  const input = { routeKey: 'my-relay/gpt', rawTokens: 200_000, actualTokens: 180_000, revision: 10, priorFactor: 1.25 }
  calibrator.calibrate(session, input)
  const again = calibrator.calibrate(session, input)
  assert.equal(again.factor, 1.25)
  assert.equal(again.observation, null)
})

test('learns a measured relay overshoot from actual usage and projects the next call upward', () => {
  const calibrator = createUsageCalibrator()
  const session = {}
  calibrator.calibrate(session, {
    routeKey: 'my-relay/gpt-6.3-astra/high', rawTokens: 236_000, actualTokens: 234_778,
    revision: 20, priorFactor: 1.25,
  })
  const observed = calibrator.calibrate(session, {
    routeKey: 'my-relay/gpt-6.3-astra/high', rawTokens: 260_000, actualTokens: 407_033,
    revision: 21, priorFactor: 1.25,
  })
  assert.equal(observed.observation.actualTokens, 407_033)
  assert.equal(observed.observation.predictedTokens, 236_000)
  assert.equal(observed.observation.ratio, 407_033 / 236_000)
  assert.equal(observed.factor, 1.7247)
  assert.equal(observed.projectedTokens, Math.ceil(260_000 * 1.7247))
  assert.ok(observed.projectedTokens >= 272_000)
})

test('a downward actual-usage sample resets learned inflation to the route prior', () => {
  const calibrator = createUsageCalibrator()
  const session = {}
  calibrator.calibrate(session, { routeKey: 'openai/gpt-6.3', rawTokens: 236_000, actualTokens: 234_778, revision: 1, priorFactor: 1 })
  const spiked = calibrator.calibrate(session, { routeKey: 'openai/gpt-6.3', rawTokens: 300_000, actualTokens: 407_033, revision: 2, priorFactor: 1 })
  assert.equal(spiked.factor, 1.7247)
  assert.ok(spiked.projectedTokens >= 272_000)
  const compacted = calibrator.calibrate(session, { routeKey: 'openai/gpt-6.3', rawTokens: 183_000, actualTokens: 183_000, revision: 3, priorFactor: 1 })
  assert.equal(compacted.observation.ratio, 183_000 / 300_000)
  assert.equal(compacted.factor, 1)
  assert.equal(compacted.projectedTokens, 183_000)
})

test('extreme overshoots are capped at the safety maximum instead of being discarded', () => {
  const calibrator = createUsageCalibrator()
  const session = {}
  calibrator.calibrate(session, { routeKey: 'openai/gpt', rawTokens: 100_000, actualTokens: 90_000, revision: 1, priorFactor: 1 })
  const huge = calibrator.calibrate(session, { routeKey: 'openai/gpt', rawTokens: 100_000, actualTokens: 1_000_000, revision: 2, priorFactor: 1 })
  assert.equal(huge.factor, MAX_USAGE_INFLATION_FACTOR)
  assert.equal(huge.projectedTokens, 400_000)
})

test('route switches and concurrent sessions do not share calibration state', () => {
  const calibrator = createUsageCalibrator()
  const a = {}
  const b = {}
  calibrator.calibrate(a, { routeKey: 'openai/gpt-a', rawTokens: 100_000, actualTokens: 90_000, revision: 1, priorFactor: 1 })
  calibrator.calibrate(a, { routeKey: 'openai/gpt-a', rawTokens: 111_000, actualTokens: 250_000, revision: 2, priorFactor: 1 })
  assert.equal(calibrator.peek(a).factor, 2.5)
  assert.equal(calibrator.peek(b), undefined)

  const switched = calibrator.calibrate(a, { routeKey: 'my-relay/other-gpt', rawTokens: 150_000, actualTokens: 250_000, revision: 3, priorFactor: 1.25 })
  assert.equal(switched.factor, 1.25)
  assert.equal(switched.observation, null)
  assert.equal(calibrator.peek(b), undefined)

  const otherSession = calibrator.calibrate(b, { routeKey: 'openai/gpt-a', rawTokens: 120_000, actualTokens: 250_000, revision: 99, priorFactor: 1 })
  assert.equal(otherSession.factor, 1)
})

test('keeps an elevated factor while samples remain at or above the local prediction', () => {
  const calibrator = createUsageCalibrator()
  const session = {}
  calibrator.calibrate(session, { routeKey: 'my-relay/gpt', rawTokens: 100_000, actualTokens: 95_000, revision: 1, priorFactor: 1.25 })
  const big = calibrator.calibrate(session, { routeKey: 'my-relay/gpt', rawTokens: 120_000, actualTokens: 150_000, revision: 2, priorFactor: 1.25 })
  assert.equal(big.factor, 1.5)
  const steady = calibrator.calibrate(session, { routeKey: 'my-relay/gpt', rawTokens: 130_000, actualTokens: 130_000, revision: 3, priorFactor: 1.25 })
  assert.equal(steady.observation.ratio, 130_000 / 120_000)
  assert.equal(steady.factor, 1.5)
  assert.equal(steady.projectedTokens, 195_000)
})
