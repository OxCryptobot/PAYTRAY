import { describe, expect, it } from 'vitest'
import { newQueueMaxAttempts, validateQueueAttempts } from '../lib/queueAttempts.js'

describe('queue attempt validation', () => {
  it('accepts only positive safe integer attempt limits and defaults only omitted values', () => {
    expect(newQueueMaxAttempts()).toBe(3)
    for (const value of [1, 3, Number.MAX_SAFE_INTEGER]) expect(newQueueMaxAttempts(value)).toBe(value)
    for (const value of [null, 0, -1, 1.5, '2', '', {}, [], true, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => newQueueMaxAttempts(value)).toThrow('maxAttempts must be a positive safe integer')
    }
  })

  it('rejects malformed or overflowing legacy counters instead of retrying them', () => {
    expect(() => validateQueueAttempts({ attempts: 0, maxAttempts: 1 })).not.toThrow()
    for (const job of [
      { attempts: null, maxAttempts: 3 }, { attempts: '1', maxAttempts: 3 },
      { attempts: -1, maxAttempts: 3 }, { attempts: Number.MAX_SAFE_INTEGER, maxAttempts: 3 },
      { attempts: 0, maxAttempts: null }, { attempts: 0, maxAttempts: 0 },
      { attempts: 0, maxAttempts: '3' }, { attempts: 0, maxAttempts: 1.5 }
    ]) expect(() => validateQueueAttempts(job)).toThrow('Queue job attempts require reconciliation')
  })
})
