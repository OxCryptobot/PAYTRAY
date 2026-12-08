import { describe, expect, it } from 'vitest'
import { calculateStreamedAmount, hasUnknownCancellationTime, InvalidStreamAccrualError } from '../lib/streamAccrual.js'

describe('stream accrual', () => {
  const stream = { status: 'active', start_time: 100, stop_time: 200, amount: 10 }

  it('calculates active accrual within its original interval', () => {
    expect(calculateStreamedAmount(stream, 99)).toBe(0)
    expect(calculateStreamedAmount(stream, 100)).toBe(0)
    expect(calculateStreamedAmount(stream, 150)).toBe(5)
    expect(calculateStreamedAmount(stream, 200)).toBe(10)
    expect(calculateStreamedAmount(stream, 201)).toBe(10)
    expect(calculateStreamedAmount({ ...stream, amount: 0.1, start_time: 0, stop_time: 2 }, 1)).toBe(0.05)
  })

  it('freezes at the cancellation time without changing the original rate', () => {
    const cancelled = { ...stream, status: 'cancelled', cancelledAtSeconds: 125 }
    expect(calculateStreamedAmount(cancelled, 150)).toBe(2.5)
    expect(calculateStreamedAmount(cancelled, 300)).toBe(2.5)
    expect(calculateStreamedAmount({ ...cancelled, cancelledAtSeconds: 90 }, 300)).toBe(0)
    expect(calculateStreamedAmount({ ...cancelled, cancelledAtSeconds: 250 }, 300)).toBe(10)
  })

  it('rejects legacy cancellations with no trustworthy cutoff', () => {
    for (const cancelledAtSeconds of [undefined, null, -1, 1.5, '125', NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      const legacy = { ...stream, status: 'cancelled', cancelledAtSeconds }
      expect(hasUnknownCancellationTime(legacy)).toBe(true)
      expect(() => calculateStreamedAmount(legacy, 300)).toThrow('cancellation time is unknown')
    }
  })

  it('rejects malformed amounts even at interval boundaries', () => {
    for (const amount of [undefined, null, '10', NaN, Infinity, -Infinity, -1, 0]) {
      for (const time of [99, 150, 201]) {
        expect(() => calculateStreamedAmount({ ...stream, amount }, time)).toThrow(InvalidStreamAccrualError)
      }
    }
  })

  it('rejects invalid timestamps and ranges before calculating any balance', () => {
    for (const status of [undefined, null, '', 'closed', 'ACTIVE']) {
      expect(() => calculateStreamedAmount({ ...stream, status }, 150)).toThrow(InvalidStreamAccrualError)
    }
    for (const field of ['start_time', 'stop_time']) {
      for (const value of [undefined, null, '100', NaN, Infinity, -Infinity, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
        for (const time of [0, 150, 300]) {
          expect(() => calculateStreamedAmount({ ...stream, [field]: value }, time)).toThrow(InvalidStreamAccrualError)
        }
      }
    }
    for (const stop_time of [100, 99]) {
      expect(() => calculateStreamedAmount({ ...stream, stop_time }, 150)).toThrow(InvalidStreamAccrualError)
    }
    for (const time of [null, '150', NaN, Infinity, -Infinity, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => calculateStreamedAmount(stream, time)).toThrow(InvalidStreamAccrualError)
    }
  })

  it('validates cancelled stream inputs while ignoring the unused current time', () => {
    const cancelled = { ...stream, status: 'cancelled', cancelledAtSeconds: 125 }
    expect(calculateStreamedAmount(cancelled, NaN)).toBe(2.5)
    expect(() => calculateStreamedAmount({ ...cancelled, amount: NaN }, 300)).toThrow(InvalidStreamAccrualError)
    expect(() => calculateStreamedAmount({ ...cancelled, stop_time: 100 }, 300)).toThrow(InvalidStreamAccrualError)
    expect(() => calculateStreamedAmount({ ...cancelled, amount: NaN, cancelledAtSeconds: null }, 300))
      .toThrow('cancellation time is unknown')
  })

  it('uses a service-unavailable error for invalid accrual state', () => {
    try {
      calculateStreamedAmount({ ...stream, amount: NaN }, 150)
      expect.fail('Expected invalid accrual to throw')
    } catch (error) {
      expect(error).toBeInstanceOf(InvalidStreamAccrualError)
      expect(error.statusCode).toBe(503)
    }
  })
})
