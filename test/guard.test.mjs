import test from 'node:test'
import assert from 'node:assert/strict'

import { installGuard } from '../lib/index.js'

const WINDOW = 1_100_000
const RELAY = { provider: 'my-relay', model: 'gpt-6.3-astra', reasoningEffort: 'high' }
const OFFICIAL = { provider: 'openai', model: 'gpt-6.3-astra', reasoningEffort: 'high' }

function close(actual, expected) {
  assert.ok(Math.abs(actual - expected) < 1e-15, `${actual} != ${expected}`)
}

function fixture(initial = {}) {
  const state = {
    raw: 260_000, actual: 250_000, revision: 1, contextCalls: 0, measureCalls: 0,
    seen: [], contextPressureAvailable: true, measureThrows: false,
    ...initial,
  }
  const logs = []
  const session = {}
  const ctx = {
    logger: {
      info: (...args) => logs.push(args.join(' ')),
      warn: (...args) => logs.push('WARN ' + args.map(String).join(' ')),
    },
    tokenMeter: {
      measure() {
        state.measureCalls += 1
        if (state.measureThrows) throw new Error('meter exploded')
        return {
          totalTokens: state.raw,
          logRevision: state.revision,
          baseline: { kind: 'usage', tokens: state.actual, usage: { inputTokens: state.actual, outputTokens: 1 } },
        }
      },
      ...(state.contextPressureAvailable ? {
        contextPressure() {
          state.contextCalls += 1
          return { pressureTokens: state.actual, contextWindow: WINDOW }
        },
      } : {}),
    },
    llm: { resolveModelInfo: async () => ({ context: { contextWindow: WINDOW }, defaultMaxTokens: 8192 }) },
  }
  const config = {
    auto: true, thresholdRatio: 0.8, retainRatio: 0.16, headroomTokens: 65_536,
    compactionRetries: 1, summaryProvider: 'deepseek', summaryModel: 'flash', modelPolicies: [],
  }
  const engine = {
    ctx,
    config,
    async compactPressure(agent, header, signal, requireBelowThreshold) {
      state.seen.push(this.config)
      const threshold = Math.floor(WINDOW * this.config.thresholdRatio)
      return state.raw >= threshold ? { summarized: true, threshold, raw: state.raw } : null
    },
  }
  return { engine, state, logs, session, config }
}

function call(engine, target, state, session) {
  return engine.compactPressure({ session }, { config: target }, undefined, false)
}

test('relay safety prior catches the exact 236k reading that preceded the 407k miss', async () => {
  const f = fixture({ raw: 236_000, actual: 234_778 })
  const restore = installGuard(f.engine)
  try {
    const result = await call(f.engine, RELAY, f.state, f.session)
    assert.equal(result.summarized, true)
    // 272k / 1.25 => 217.6k effective local trigger.
    assert.equal(result.threshold, 217_600)
    close(f.state.seen[0].thresholdRatio, 217_600 / WINDOW)
    close(f.state.seen[0].retainRatio, (217_600 / WINDOW) * 0.16)
    assert.equal(f.engine.config.thresholdRatio, 0.8, 'base threshold stays untouched')
    assert.equal(f.engine.config.retainRatio, 0.16, 'base retention stays untouched')
    assert.match(f.logs.join('\n'), /usageCalibration=1\.25x prior=1\.25x/)
  } finally {
    restore()
  }
})

test('official direct OpenAI starts at 1.0, then a measured overshoot tightens the next call', async () => {
  const f = fixture({ raw: 260_000, actual: 250_000 })
  const restore = installGuard(f.engine)
  try {
    assert.equal(await call(f.engine, OFFICIAL, f.state, f.session), null)
    assert.equal(f.state.seen[0].thresholdRatio, 272_000 / WINDOW)

    // The provider reports 407,033 after we predicted only 260,000. Even if
    // the meter still reports a low 240,000 on the next step, calibration must
    // shrink the trigger below 240k and compact before that next GPT request.
    f.state.revision = 2
    f.state.actual = 407_033
    f.state.raw = 240_000
    const result = await call(f.engine, OFFICIAL, f.state, f.session)
    assert.equal(result.summarized, true)
    const factor = Math.round((407_033 / 260_000) * 10_000) / 10_000
    assert.equal(result.threshold, Math.floor(WINDOW * (272_000 / WINDOW) / factor))
    assert.ok(result.threshold < 180_000)
    assert.match(f.logs.join('\n'), /actual usage calibrated openai\/gpt-6\.3-astra/)
  } finally {
    restore()
  }
})

test('a lower post-compaction usage sample resets the factor and prevents a compaction loop', async () => {
  const f = fixture({ raw: 100_000, actual: 95_000 })
  const restore = installGuard(f.engine)
  try {
    await call(f.engine, OFFICIAL, f.state, f.session)
    f.state.revision = 2
    f.state.actual = 180_000
    f.state.raw = 300_000
    await call(f.engine, OFFICIAL, f.state, f.session) // learns 1.8x

    // The provider now reports the compacted 160k prompt, well below the 300k
    // prediction stored for the previous request. The factor must reset.
    f.state.revision = 3
    f.state.actual = 160_000
    f.state.raw = 183_000
    const result = await call(f.engine, OFFICIAL, f.state, f.session)
    assert.equal(result, null)
    const seen = f.state.seen.at(-1)
    close(seen.thresholdRatio, 272_000 / WINDOW)
    close(seen.retainRatio, (272_000 / WINDOW) * 0.16)
  } finally {
    restore()
  }
})

test('relay prior can push a borderline 220k reading over the guarded budget', async () => {
  const f = fixture({ raw: 200_000, actual: 195_000 })
  const restore = installGuard(f.engine)
  try {
    assert.equal(await call(f.engine, RELAY, f.state, f.session), null)
    f.state.raw = 220_000
    const result = await call(f.engine, RELAY, f.state, f.session)
    assert.equal(result.summarized, true)
    assert.equal(result.threshold, 217_600)
  } finally {
    restore()
  }
})

test('non-GPT models bypass calibration and receive the original engine/config', async () => {
  const f = fixture({ raw: 500_000, actual: 490_000 })
  const restore = installGuard(f.engine)
  try {
    const result = await call(f.engine, { provider: 'my-relay', model: 'deepseek-chat' }, f.state, f.session)
    assert.equal(result, null)
    assert.equal(f.state.seen.length, 1)
    assert.strictEqual(f.state.seen[0], f.engine.config)
    assert.equal(f.state.measureCalls, 0)
    assert.equal(f.state.contextCalls, 0)
  } finally {
    restore()
  }
})

test('falls back to the measurement usage anchor when contextPressure is unavailable', async () => {
  const f = fixture({ raw: 240_000, actual: 250_000, contextPressureAvailable: false })
  const restore = installGuard(f.engine)
  try {
    // First call seeds pending with the baseline usage sample (250k).
    const first = await call(f.engine, OFFICIAL, f.state, f.session)
    assert.equal(first, null)
    // Next call's baseline usage is 407k while meter total is artificially low.
    f.state.revision = 2
    f.state.actual = 407_033
    const second = await call(f.engine, OFFICIAL, f.state, f.session)
    assert.equal(second.summarized, true)
    assert.ok(second.threshold < 200_000)
  } finally {
    restore()
  }
})

test('meter failures never suppress the base guard', async () => {
  const f = fixture({ measureThrows: true })
  const restore = installGuard(f.engine)
  try {
    const result = await call(f.engine, RELAY, f.state, f.session)
    assert.equal(result, null, 'base threshold 0.8 is below the fake 260k raw reading')
    assert.equal(f.state.seen[0].thresholdRatio, 272_000 / WINDOW)
    assert.match(f.logs.join('\n'), /WARN .*usage calibration unavailable/)
  } finally {
    restore()
  }
})

test('restore returns the exact original method', async () => {
  const f = fixture()
  const original = f.engine.compactPressure
  const restore = installGuard(f.engine)
  assert.notStrictEqual(f.engine.compactPressure, original)
  restore()
  assert.strictEqual(f.engine.compactPressure, original)
})
