import { describe, expect, it } from 'vitest'
import { inspectStream } from '../lib/reconciliation.js'

describe('stream reconciliation', () => {
  const stream = {
    id: '1', status: 'active', start_time: 100, stop_time: 200, amount: 10,
    withdrawn: 0, confirmationState: 'submitted'
  }

  it('flags malformed accrual inputs for manual review without interrupting a batch', () => {
    const reports = [
      stream,
      { ...stream, id: '2', amount: null },
      { ...stream, id: '3', stop_time: 100 },
      { ...stream, id: '4', withdrawn: 11 },
      { ...stream, id: '5', status: 'cancelled' },
      { ...stream, id: '6', confirmationState: 'reflected', amount: NaN }
    ].map(inspectStream)
    expect(reports.map(({ reasons, manualReview }) => ({ reasons, manualReview }))).toEqual([
      { reasons: [], manualReview: false },
      { reasons: ['invalid_stream_accrual'], manualReview: true },
      { reasons: ['invalid_stream_accrual'], manualReview: true },
      { reasons: ['withdrawn_exceeds_streamed'], manualReview: false },
      { reasons: ['cancellation_time_unknown'], manualReview: true },
      { reasons: ['invalid_stream_accrual', 'reflected_without_inclusion'], manualReview: true }
    ])
  })

  it('flags invalid withdrawn values rather than treating them as consistent', () => {
    for (const withdrawn of [undefined, null, '0', NaN, Infinity, -Infinity, -1]) {
      expect(inspectStream({ ...stream, withdrawn })).toMatchObject({
        consistent: false, manualReview: true, reasons: ['invalid_withdrawn']
      })
    }
    expect(inspectStream({ ...stream, withdrawn: null, amount: null })).toMatchObject({
      consistent: false, manualReview: true, reasons: ['invalid_withdrawn', 'invalid_stream_accrual']
    })
  })

  it('preserves cancellation cutoff and reflected inclusion checks', () => {
    expect(inspectStream({ ...stream, status: 'cancelled', cancelledAtSeconds: 125, withdrawn: 3 }))
      .toMatchObject({ consistent: false, manualReview: false, reasons: ['withdrawn_exceeds_streamed'] })
    expect(inspectStream({ ...stream, confirmationState: 'reflected', includedAt: '2024-01-01' }))
      .toMatchObject({ consistent: true, manualReview: false, reasons: [] })
  })

  it('does not suppress unexpected calculation errors', () => {
    const broken = { ...stream, get amount() { throw new Error('unexpected error') } }
    expect(() => inspectStream(broken)).toThrow('unexpected error')
  })
})
