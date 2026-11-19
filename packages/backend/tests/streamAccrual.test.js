import { describe, expect, it } from 'vitest'
import { calculateStreamedAmount, hasUnknownCancellationTime } from '../lib/streamAccrual.js'

describe('stream accrual', () => {
  const stream = { status: 'active', start_time: 100, stop_time: 200, amount: 10 }

  it('calculates active accrual within its original interval', () => {
    expect(calculateStreamedAmount(stream, 99)).toBe(0)
    expect(calculateStreamedAmount(stream, 150)).toBe(5)
    expect(calculateStreamedAmount(stream, 201)).toBe(10)
  })

  it('freezes at the cancellation time without changing the original rate', () => {
    const cancelled = { ...stream, status: 'cancelled', cancelledAtSeconds: 125 }
    expect(calculateStreamedAmount(cancelled, 150)).toBe(2.5)
    expect(calculateStreamedAmount(cancelled, 300)).toBe(2.5)
    expect(calculateStreamedAmount({ ...cancelled, cancelledAtSeconds: 90 }, 300)).toBe(0)
    expect(calculateStreamedAmount({ ...cancelled, cancelledAtSeconds: 250 }, 300)).toBe(10)
  })

  it('rejects legacy cancellations with no trustworthy cutoff', () => {
    for (const cancelledAtSeconds of [undefined, null, -1, 1.5, '125']) {
      const legacy = { ...stream, status: 'cancelled', cancelledAtSeconds }
      expect(hasUnknownCancellationTime(legacy)).toBe(true)
      expect(() => calculateStreamedAmount(legacy, 300)).toThrow('cancellation time is unknown')
    }
  })
})
