import { describe, expect, it } from 'vitest'
import { assessEtherOperations } from '../lib/etherAssessment.js'

function baseline() {
  return {
    snapshot: { dirty: false, writing: false, lastWriteSucceeded: true, failures: 0 },
    queue: { unknown: 0, pending: 0, processing: 0, failed: 0, dead: 0, manualReview: 0, invalidAttempts: 0, exhaustedAttempts: 0 },
    webhooks: { unknown: 0, pending: 0, processing: 0, failed: 0, dead: 0, producerPending: 0 }
  }
}

describe('assessEtherOperations', () => {
  it('reports explicit zero and false observations without claiming health', () => {
    const result = assessEtherOperations(baseline())
    expect(result).toMatchObject({
      severity: 'info',
      evidenceComplete: true,
      disclaimer: expect.stringContaining('not proof of health')
    })
    expect(result.observations.map(({ code }) => code)).toEqual([
      'SNAPSHOT_CLEAN', 'SNAPSHOT_NOT_WRITING', 'SNAPSHOT_LAST_WRITE_SUCCEEDED',
      'SNAPSHOT_FAILURES_ZERO', 'QUEUE_UNKNOWN_ZERO', 'QUEUE_PENDING_ZERO',
      'QUEUE_PROCESSING_ZERO', 'QUEUE_FAILED_ZERO', 'QUEUE_DEAD_ZERO',
      'QUEUE_MANUAL_REVIEW_ZERO', 'QUEUE_INVALID_ATTEMPTS_ZERO', 'QUEUE_EXHAUSTED_ATTEMPTS_ZERO', 'WEBHOOK_UNKNOWN_ZERO', 'WEBHOOK_PENDING_ZERO',
      'WEBHOOK_PROCESSING_ZERO', 'WEBHOOK_FAILED_ZERO', 'WEBHOOK_DEAD_ZERO',
      'WEBHOOK_PRODUCER_PENDING_ZERO'
    ])
    expect(result.observations.map(({ value }) => value)).toEqual([
      false, false, true, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0
    ])
  })

  it('reports current signals separately from cumulative failure history', () => {
    const input = baseline()
    Object.assign(input.snapshot, { dirty: true, writing: true, failures: 1 })
    Object.assign(input.queue, { unknown: 1, pending: 2, processing: 3, failed: 4, dead: 5, manualReview: 6, invalidAttempts: 7, exhaustedAttempts: 8 })
    Object.assign(input.webhooks, {
      unknown: 1, pending: 2, processing: 3, failed: 4, dead: 5, producerPending: 1
    })
    const result = assessEtherOperations(input)
    expect(result.severity).toBe('warning')
    expect(result.observations.map(({ code }) => code)).toEqual([
      'SNAPSHOT_DIRTY', 'SNAPSHOT_WRITING', 'SNAPSHOT_LAST_WRITE_SUCCEEDED',
      'SNAPSHOT_FAILURES_OBSERVED', 'QUEUE_UNKNOWN_PRESENT', 'QUEUE_PENDING_PRESENT',
      'QUEUE_PROCESSING_PRESENT', 'QUEUE_FAILED_PRESENT', 'QUEUE_DEAD_PRESENT',
      'QUEUE_MANUAL_REVIEW_PRESENT', 'QUEUE_INVALID_ATTEMPTS_PRESENT', 'QUEUE_EXHAUSTED_ATTEMPTS_PRESENT', 'WEBHOOK_UNKNOWN_PRESENT', 'WEBHOOK_PENDING_PRESENT',
      'WEBHOOK_PROCESSING_PRESENT', 'WEBHOOK_FAILED_PRESENT', 'WEBHOOK_DEAD_PRESENT',
      'WEBHOOK_PRODUCER_PENDING_PRESENT'
    ])
    expect(result.observations[3]).toMatchObject({
      severity: 'info', value: 1, observation: expect.stringContaining('cumulative'),
      guidance: expect.stringContaining('does not establish a current failure')
    })
    expect(result.observations[6]).toMatchObject({ severity: 'info', value: 3 })
    expect(result.observations[7]).toMatchObject({ severity: 'warning', value: 4 })
    expect(result.observations[8]).toMatchObject({ severity: 'warning', value: 5 })
    expect(result.observations[9]).toMatchObject({ severity: 'warning', value: 6 })
    expect(result.observations[10]).toMatchObject({ severity: 'warning', value: 7 })
    expect(result.observations[11]).toMatchObject({ severity: 'warning', value: 8 })
    expect(result.observations[13]).toMatchObject({ severity: 'info', value: 2 })
    expect(result.observations[14]).toMatchObject({ severity: 'info', value: 3 })
    expect(result.observations[15]).toMatchObject({ severity: 'warning', value: 4 })
    expect(result.observations[16]).toMatchObject({ severity: 'warning', value: 5 })
    expect(result.observations[17].guidance).toContain('does not establish a stall')
  })

  it('warns on a failed last write even when the cumulative counter is zero', () => {
    const input = baseline()
    input.snapshot.lastWriteSucceeded = false
    const result = assessEtherOperations(input)
    expect(result.severity).toBe('warning')
    expect(result.observations[2]).toMatchObject({ code: 'SNAPSHOT_LAST_WRITE_FAILED', severity: 'warning', value: false })
    expect(result.observations[3].code).toBe('SNAPSHOT_FAILURES_ZERO')
  })

  it('represents unavailable evidence explicitly, including an unknown last write', () => {
    const result = assessEtherOperations({
      snapshot: { dirty: null, writing: null, lastWriteSucceeded: null, failures: null },
      queue: { unknown: null, pending: null, processing: null, failed: null, dead: null, manualReview: null, invalidAttempts: null, exhaustedAttempts: null },
      webhooks: {
        unknown: null, pending: null, processing: null, failed: null, dead: null, producerPending: null
      }
    })
    expect(result.severity).toBe('info')
    expect(result.evidenceComplete).toBe(false)
    expect(result.observations.map(({ code }) => code)).toEqual([
      'SNAPSHOT_DIRTY_UNKNOWN', 'SNAPSHOT_WRITING_UNKNOWN', 'SNAPSHOT_LAST_WRITE_UNKNOWN',
      'SNAPSHOT_FAILURES_UNKNOWN', 'QUEUE_UNKNOWN_UNAVAILABLE', 'QUEUE_PENDING_UNKNOWN',
      'QUEUE_PROCESSING_UNKNOWN', 'QUEUE_FAILED_UNKNOWN', 'QUEUE_DEAD_UNKNOWN',
      'QUEUE_MANUAL_REVIEW_UNKNOWN', 'QUEUE_INVALID_ATTEMPTS_UNKNOWN', 'QUEUE_EXHAUSTED_ATTEMPTS_UNKNOWN', 'WEBHOOK_UNKNOWN_UNAVAILABLE', 'WEBHOOK_PENDING_UNKNOWN',
      'WEBHOOK_PROCESSING_UNKNOWN', 'WEBHOOK_FAILED_UNKNOWN', 'WEBHOOK_DEAD_UNKNOWN',
      'WEBHOOK_PRODUCER_PENDING_UNKNOWN'
    ])
    expect(result.observations.every(({ value }) => value === null)).toBe(true)
    const mixed = baseline()
    mixed.snapshot.lastWriteSucceeded = null
    mixed.queue.unknown = 1
    expect(assessEtherOperations(mixed)).toMatchObject({ severity: 'warning', evidenceComplete: false })
  })

  it('requires every field and rejects extras without exposing their content', () => {
    const missing = baseline()
    delete missing.snapshot.dirty
    const extra = baseline()
    extra.snapshot.error = 'private raw error'
    for (const input of [undefined, null, {}, missing, extra, { ...baseline(), extra: 'private raw error' }]) {
      expect(() => assessEtherOperations(input)).toThrowError(new TypeError('Invalid Ether assessment input'))
    }
  })

  it('strictly validates every flag and counter without coercion', () => {
    for (const [group, key] of [
      ['snapshot', 'dirty'], ['snapshot', 'writing'], ['snapshot', 'lastWriteSucceeded']
    ]) {
      for (const invalid of [0, 1, 'true', undefined, {}, []]) {
        const input = baseline()
        input[group][key] = invalid
        expect(() => assessEtherOperations(input)).toThrow(TypeError)
      }
    }
    for (const [group, key] of [
      ['snapshot', 'failures'],
      ...['unknown', 'pending', 'processing', 'failed', 'dead', 'manualReview', 'invalidAttempts', 'exhaustedAttempts'].map((key) => ['queue', key]),
      ...['unknown', 'pending', 'processing', 'failed', 'dead', 'producerPending'].map((key) => ['webhooks', key])
    ]) {
      for (const invalid of [-1, 0.1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '1', true, undefined]) {
        const input = baseline()
        input[group][key] = invalid
        expect(() => assessEtherOperations(input)).toThrow(TypeError)
      }
      const input = baseline()
      input[group][key] = Number.MAX_SAFE_INTEGER
      expect(() => assessEtherOperations(input)).not.toThrow()
    }
  })

  it('rejects accessors and non-plain objects rather than evaluating them', () => {
    const input = baseline()
    Object.defineProperty(input.snapshot, 'dirty', {
      get() { throw new Error('private raw error') }
    })
    expect(() => assessEtherOperations(input)).toThrowError(new TypeError('Invalid Ether assessment input'))
    expect(() => assessEtherOperations({ ...baseline(), queue: [] })).toThrow(TypeError)
    expect(() => assessEtherOperations({ ...baseline(), queue: new Date() })).toThrow(TypeError)
    const proxy = new Proxy({}, { ownKeys() { throw new Error('private raw error') } })
    expect(() => assessEtherOperations({ ...baseline(), queue: proxy }))
      .toThrowError(new TypeError('Invalid Ether assessment input'))
  })

  it('is deterministic, leaves input unchanged, and returns a bounded typed shape', () => {
    const input = baseline()
    input.queue.failed = Number.MAX_SAFE_INTEGER
    const before = structuredClone(input)
    const first = assessEtherOperations(input)
    expect(assessEtherOperations(input)).toEqual(first)
    expect(input).toEqual(before)
    expect(Object.keys(first)).toEqual(['severity', 'evidenceComplete', 'disclaimer', 'observations'])
    expect(first.observations).toHaveLength(18)
    for (const observation of first.observations) {
      expect(Object.keys(observation)).toEqual(['code', 'severity', 'value', 'observation', 'guidance'])
      expect(observation.code).toMatch(/^[A-Z_]+$/)
      expect(['info', 'warning']).toContain(observation.severity)
      expect(['number', 'boolean']).toContain(typeof observation.value)
      expect(observation.observation.length).toBeLessThan(150)
      expect(observation.guidance.length).toBeLessThan(150)
    }
  })
})
