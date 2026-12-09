import { describe, it, expect, vi } from 'vitest'
import { ChainVerifier } from '../lib/chainVerifier.js'
import { embed, cosine, canonicalize, createSemanticSkillScorer, semanticSkillScore } from '../lib/semantic.js'

const HASH = `0x${'a'.repeat(64)}`
const BLOCK_HASH = `0x${'b'.repeat(64)}`
const OTHER_HASH = `0x${'c'.repeat(64)}`

function provider({ receipt, head = 100, block = { number: 99, hash: BLOCK_HASH } }) {
  return { getTransactionReceipt: async () => receipt, getBlockNumber: async () => head, getBlock: async () => block }
}

describe('ChainVerifier', () => {
  it('rejects malformed hashes', async () => {
    const v = new ChainVerifier(provider({ receipt: null }))
    expect((await v.verify('nope')).status).toBe('invalid')
    expect((await v.verify({ toString: () => HASH })).status).toBe('invalid')
  })

  it('reports not_found, reverted, included and confirmed', async () => {
    expect((await new ChainVerifier(provider({ receipt: null })).verify(HASH)).status).toBe('not_found')
    expect((await new ChainVerifier(provider({ receipt: { status: 0, blockNumber: 99 } })).verify(HASH)).status).toBe('reverted')
    const receipt = { status: 1, blockNumber: 99, blockHash: BLOCK_HASH, hash: HASH }
    expect((await new ChainVerifier(provider({ receipt, head: 100 }), { minConfirmations: 3 }).verify(HASH)).status).toBe('included')
    const confirmed = await new ChainVerifier(provider({ receipt, head: 101 }), { minConfirmations: 3 }).verify(HASH)
    expect(confirmed.status).toBe('confirmed')
    expect(confirmed.confirmations).toBe(3)
  })

  it('flags unexpected recipients', async () => {
    const receipt = { status: 1, blockNumber: 99, blockHash: BLOCK_HASH, hash: HASH, to: '0xAbc' }
    const result = await new ChainVerifier(provider({ receipt })).verify(HASH, { expectedTo: '0xdef' })
    expect(result.status).toBe('mismatch')
  })

  it('checks the RPC network and rejects invalid confirmations and receipts', async () => {
    const receipt = { status: 1, blockNumber: 99, blockHash: BLOCK_HASH, hash: HASH }
    const rpc = { ...provider({ receipt }), getNetwork: async () => ({ chainId: 8453n }) }
    expect((await new ChainVerifier(rpc).verify(HASH, { expectedChainId: 1 })).reason).toBe('unexpected_chain')
    expect((await new ChainVerifier(rpc).verify(HASH, { expectedChainId: 8453 })).status).toBe('included')
    expect(() => new ChainVerifier(rpc, { minConfirmations: 0 })).toThrow('positive integer')
    expect(() => new ChainVerifier(rpc, { minConfirmations: NaN })).toThrow('positive integer')
    expect((await new ChainVerifier(provider({ receipt: { ...receipt, status: null } })).verify(HASH)).reason).toBe('invalid_receipt')
    expect((await new ChainVerifier(provider({ receipt: { ...receipt, blockHash: null } })).verify(HASH)).reason).toBe('invalid_receipt')
    expect((await new ChainVerifier(provider({ receipt, head: 98 })).verify(HASH)).reason).toBe('invalid_chain_head')
  })

  it('rejects mismatched transactions and non-canonical or unavailable blocks', async () => {
    const receipt = { status: 1, blockNumber: 99, blockHash: BLOCK_HASH, hash: HASH }
    expect((await new ChainVerifier(provider({ receipt: { ...receipt, hash: OTHER_HASH } })).verify(HASH)).reason).toBe('unexpected_transaction')
    expect((await new ChainVerifier(provider({ receipt: { ...receipt, hash: null } })).verify(HASH)).reason).toBe('invalid_receipt')
    for (const block of [null, { number: 98, hash: BLOCK_HASH }, { number: 99, hash: 'malformed' }]) {
      expect((await new ChainVerifier(provider({ receipt, block })).verify(HASH)).reason).toBe('canonical_block_unavailable')
    }
    expect((await new ChainVerifier(provider({ receipt, block: { number: 99, hash: OTHER_HASH } })).verify(HASH)).reason).toBe('non_canonical_receipt')
    expect((await new ChainVerifier(provider({ receipt, block: { number: 99, hash: BLOCK_HASH.toUpperCase().replace('0X', '0x') } })).verify(HASH)).status).toBe('included')
    const rpc = provider({ receipt })
    rpc.getBlock = async () => { throw new Error('RPC unavailable') }
    await expect(new ChainVerifier(rpc).verify(HASH)).rejects.toThrow('RPC unavailable')
  })

  it('reports indeterminate evidence and detects non-canonical or changed blocks', async () => {
    const receipt = { hash: HASH, blockHash: BLOCK_HASH, blockNumber: 99 }
    expect((await new ChainVerifier(provider({ receipt: null })).detectReorg(HASH, BLOCK_HASH)).reorged).toBe(true)
    expect((await new ChainVerifier(provider({ receipt })).detectReorg(HASH, OTHER_HASH)).reason).toBe('block_hash_changed')
    expect((await new ChainVerifier(provider({ receipt })).detectReorg(HASH, BLOCK_HASH)).reorged).toBe(false)
    expect((await new ChainVerifier(provider({ receipt, block: { number: 99, hash: OTHER_HASH } })).detectReorg(HASH, BLOCK_HASH)).reason).toBe('non_canonical_receipt')
    expect((await new ChainVerifier(provider({ receipt, block: null })).detectReorg(HASH, BLOCK_HASH)).reorged).toBeNull()
    expect((await new ChainVerifier(provider({ receipt: { ...receipt, blockHash: null } })).detectReorg(HASH, BLOCK_HASH)).reorged).toBeNull()
    expect((await new ChainVerifier(provider({ receipt })).detectReorg(HASH, null)).reorged).toBeNull()
  })
})

describe('semantic matcher', () => {
  it('canonicalizes synonyms', () => {
    expect(canonicalize('Machine learning machine learning')).toBe('ml ml')
    expect(canonicalize('front-end node.js PostgreSQL')).toBe('frontend nodejs postgres')
  })

  it('scores synonyms and typos above unrelated terms', () => {
    const synonym = cosine(embed('machine learning'), embed('ml'))
    const typo = cosine(embed('solidty'), embed('solidity'))
    const unrelated = cosine(embed('figma'), embed('kubernetes'))
    expect(synonym).toBeGreaterThan(0.9)
    expect(typo).toBeGreaterThan(unrelated)
    expect(cosine(embed(''), embed('rust'))).toBe(0)
  })

  it('finds the best matching expertise term for a profile', () => {
    const profile = { expertise: ['machine learning', 'defi'], bio: 'audits' }
    expect(semanticSkillScore('ml', profile)).toBeGreaterThan(semanticSkillScore('figma', profile))
    expect(createSemanticSkillScorer('ml')(profile)).toBe(semanticSkillScore('ml', profile))
  })

  it('does not equate related but distinct skills', () => {
    for (const [left, right] of [
      ['react', 'frontend'], ['solidity', 'smart contract'], ['data science', 'machine learning'],
      ['figma', 'design'], ['sre', 'devops'], ['audit', 'security']
    ]) {
      expect(canonicalize(left)).not.toBe(canonicalize(right))
      expect(cosine(embed(left), embed(right))).toBeLessThan(0.9)
    }
  })
})

describe('rate limiter memory bounds', () => {
  it('sweeps expired windows without evicting active keys', async () => {
    const { rateLimitMap, sweepRateLimits } = await import('../lib/security.js')
    rateLimitMap.clear()
    rateLimitMap.set('expired', { count: 1, resetAt: 1000 })
    for (let i = 0; i < 5; i += 1) rateLimitMap.set(`live${i}`, { count: 1, resetAt: 10000 + i })
    sweepRateLimits(5000)
    expect(rateLimitMap.has('expired')).toBe(false)
    expect(rateLimitMap.size).toBe(5)
    expect(rateLimitMap.has('live4')).toBe(true)
    rateLimitMap.clear()
  })

  it('rejects new keys at capacity without resetting existing windows', async () => {
    const { checkRateLimit, rateLimitMap, RATE_LIMIT_MAX_KEYS } = await import('../lib/security.js')
    rateLimitMap.clear()
    const resetAt = Date.now() + 60000
    for (let i = 0; i < RATE_LIMIT_MAX_KEYS; i += 1) rateLimitMap.set(`live${i}`, { count: 1, resetAt })
    expect(() => checkRateLimit('new-key', 1, 60000)).toThrow('capacity exceeded')
    expect(rateLimitMap.size).toBe(RATE_LIMIT_MAX_KEYS)
    expect(() => checkRateLimit('live0', 1, 60000)).toThrow('Rate limit exceeded')
    rateLimitMap.clear()
  })

  it('reclaims staggered expirations at capacity without scanning the map', async () => {
    const { checkRateLimit, rateLimitMap, RATE_LIMIT_MAX_KEYS } = await import('../lib/security.js')
    rateLimitMap.clear()
    vi.useFakeTimers()
    vi.setSystemTime(1000)
    const iterator = vi.spyOn(rateLimitMap, Symbol.iterator)
    try {
      for (let i = 0; i < RATE_LIMIT_MAX_KEYS; i += 1) {
        rateLimitMap.set(`live${i}`, { count: 1, resetAt: 2000 + (RATE_LIMIT_MAX_KEYS - 1 - i) })
      }
      for (let i = 0; i < 10; i += 1) {
        expect(() => checkRateLimit(`new${i}`, 1, 1000)).toThrow('capacity exceeded')
      }
      expect(iterator).not.toHaveBeenCalled()
      vi.setSystemTime(2000)
      for (let i = 0; i < 10; i += 1) {
        vi.setSystemTime(2000 + i)
        expect(checkRateLimit(`reclaimed${i}`, 1, 100000).remaining).toBe(0)
        expect(rateLimitMap.has(`live${RATE_LIMIT_MAX_KEYS - 1 - i}`)).toBe(false)
        expect(rateLimitMap.has('live0')).toBe(true)
        expect(() => checkRateLimit(`blocked${i}`, 1, 1000)).toThrow('capacity exceeded')
        expect(rateLimitMap.size).toBe(RATE_LIMIT_MAX_KEYS)
      }
      expect(iterator).not.toHaveBeenCalled()
      expect(rateLimitMap.indexedSize).toBe(rateLimitMap.size)
    } finally {
      iterator.mockRestore()
      vi.useRealTimers()
      rateLimitMap.clear()
    }
  })

  it('reclaims only one slot per new key when many windows expire simultaneously', async () => {
    const { checkRateLimit, rateLimitMap, RATE_LIMIT_MAX_KEYS } = await import('../lib/security.js')
    rateLimitMap.clear()
    vi.useFakeTimers()
    try {
      vi.setSystemTime(1000)
      for (let i = 0; i < RATE_LIMIT_MAX_KEYS; i += 1) {
        rateLimitMap.set(`expired${i}`, { count: 1, resetAt: 2000 })
      }
      const deleteSpy = vi.spyOn(rateLimitMap, 'delete')
      vi.setSystemTime(2000)
      expect(checkRateLimit('first', 1, 1000).remaining).toBe(0)
      expect(deleteSpy).toHaveBeenCalledTimes(1)
      expect(rateLimitMap.size).toBe(RATE_LIMIT_MAX_KEYS)
      expect(checkRateLimit('second', 1, 1000).remaining).toBe(0)
      expect(deleteSpy).toHaveBeenCalledTimes(2)
      deleteSpy.mockRestore()
    } finally {
      vi.useRealTimers()
      rateLimitMap.clear()
    }
  })

  it('does not evict a renewed window when its previous expiry triggers a sweep', async () => {
    const { checkRateLimit, rateLimitMap, RATE_LIMIT_MAX_KEYS } = await import('../lib/security.js')
    rateLimitMap.clear()
    vi.useFakeTimers()
    vi.setSystemTime(1000)
    try {
      for (let i = 0; i < RATE_LIMIT_MAX_KEYS; i += 1) {
        rateLimitMap.set(`live${i}`, { count: 1, resetAt: i === 0 ? 2000 : 3000 })
      }
      vi.setSystemTime(2000)
      checkRateLimit('live0', 2, 2000)
      expect(() => checkRateLimit('new', 1, 1000)).toThrow('capacity exceeded')
      expect(rateLimitMap.get('live0')).toEqual({ count: 1, resetAt: 4000 })
      vi.setSystemTime(3000)
      expect(checkRateLimit('new', 1, 1000).remaining).toBe(0)
      expect(rateLimitMap.get('live0')).toEqual({ count: 1, resetAt: 4000 })
    } finally {
      vi.useRealTimers()
      rateLimitMap.clear()
    }
  })

  it('keeps one index entry per key across repeated renewals, deletion and clear', async () => {
    const { checkRateLimit, rateLimitMap, sweepRateLimits } = await import('../lib/security.js')
    rateLimitMap.clear()
    vi.useFakeTimers()
    try {
      vi.setSystemTime(1000)
      checkRateLimit('renewed', 1, 1)
      for (let i = 1; i <= 10000; i += 1) {
        vi.setSystemTime(1000 + i)
        checkRateLimit('renewed', 1, 1)
        expect(rateLimitMap.indexedSize).toBe(1)
      }
      rateLimitMap.set('early', { count: 1, resetAt: 20 })
      rateLimitMap.set('late', { count: 1, resetAt: 100000 })
      rateLimitMap.set('late', { count: 1, resetAt: 10 })
      expect(rateLimitMap.earliestResetAt).toBe(10)
      expect(rateLimitMap.delete('late')).toBe(true)
      expect(rateLimitMap.delete('late')).toBe(false)
      expect(rateLimitMap.earliestResetAt).toBe(20)
      sweepRateLimits(20)
      expect(rateLimitMap.has('early')).toBe(false)
      expect(rateLimitMap.has('renewed')).toBe(true)
      expect(rateLimitMap.indexedSize).toBe(rateLimitMap.size)
      rateLimitMap.clear()
      expect(rateLimitMap.indexedSize).toBe(0)
      expect(rateLimitMap.earliestResetAt).toBe(Infinity)
      rateLimitMap.set('fresh', { count: 1, resetAt: 30 })
      sweepRateLimits(30)
      expect(rateLimitMap.size).toBe(0)
    } finally {
      vi.useRealTimers()
      rateLimitMap.clear()
    }
  })

  it('preserves active windows on clock rollback and expires exactly at resetAt', async () => {
    const { checkRateLimit, rateLimitMap } = await import('../lib/security.js')
    rateLimitMap.clear()
    vi.useFakeTimers()
    try {
      vi.setSystemTime(1000)
      expect(checkRateLimit('key', 1, 100).resetAt).toBe(1100)
      vi.setSystemTime(900)
      expect(() => checkRateLimit('key', 1, 100)).toThrow('Rate limit exceeded')
      vi.setSystemTime(1099)
      expect(() => checkRateLimit('key', 1, 100)).toThrow('Rate limit exceeded')
      vi.setSystemTime(1100)
      expect(checkRateLimit('key', 1, 100)).toEqual({ remaining: 0, resetAt: 1200 })
    } finally {
      vi.useRealTimers()
      rateLimitMap.clear()
    }
  })

  it('reconciles in-place expiry mutations on explicit sweeps', async () => {
    const { rateLimitMap, sweepRateLimits } = await import('../lib/security.js')
    rateLimitMap.clear()
    const movedLater = { count: 1, resetAt: 10 }
    const movedEarlier = { count: 1, resetAt: 100 }
    expect(rateLimitMap.set('later', movedLater)).toBe(rateLimitMap)
    rateLimitMap.set('earlier', movedEarlier)
    movedLater.resetAt = 100
    rateLimitMap.get('earlier').resetAt = 10
    sweepRateLimits(10)
    expect(rateLimitMap.has('earlier')).toBe(false)
    expect(rateLimitMap.get('later')).toBe(movedLater)
    expect(rateLimitMap.earliestResetAt).toBe(100)
    rateLimitMap.clear()
  })

  it('orders mixed insertions, updates and deletions like a reference map', async () => {
    const { rateLimitMap, sweepRateLimits } = await import('../lib/security.js')
    rateLimitMap.clear()
    const reference = new Map()
    let seed = 123456
    const random = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0
      return seed
    }
    try {
      for (let i = 0; i < 3000; i += 1) {
        const key = `key${random() % 101}`
        if (random() % 4 === 0) {
          expect(rateLimitMap.delete(key)).toBe(reference.delete(key))
        } else {
          const resetAt = random() % 500
          rateLimitMap.set(key, { count: 1, resetAt })
          reference.set(key, resetAt)
        }
        if (i % 79 === 0) {
          const now = random() % 500
          sweepRateLimits(now)
          for (const [candidate, resetAt] of reference) {
            if (resetAt <= now) reference.delete(candidate)
          }
        }
        expect(rateLimitMap.indexedSize).toBe(reference.size)
        expect(rateLimitMap.earliestResetAt).toBe(Math.min(Infinity, ...reference.values()))
        expect([...rateLimitMap.keys()]).toEqual([...reference.keys()])
      }
    } finally {
      rateLimitMap.clear()
    }
  })

  it('rechecks a directly extended expiry before reclaiming at capacity', async () => {
    const { checkRateLimit, rateLimitMap, sweepRateLimits, RATE_LIMIT_MAX_KEYS } = await import('../lib/security.js')
    rateLimitMap.clear()
    vi.useFakeTimers()
    try {
      vi.setSystemTime(1000)
      for (let i = 0; i < RATE_LIMIT_MAX_KEYS; i += 1) {
        rateLimitMap.set(`key${i}`, { count: 1, resetAt: i === 0 ? 1100 : 1200 })
      }
      rateLimitMap.get('key0').resetAt = 1300
      vi.setSystemTime(1100)
      try {
        checkRateLimit('new', 1, 1000)
        throw new Error('expected capacity rejection')
      } catch (error) {
        expect(error.statusCode).toBe(429)
        expect(error.message).toContain('capacity exceeded')
      }
      expect(rateLimitMap.has('key0')).toBe(true)
      expect(rateLimitMap.earliestResetAt).toBe(1200)
      expect(rateLimitMap.indexedSize).toBe(rateLimitMap.size)
      rateLimitMap.get('key1').resetAt = 1050
      expect(() => checkRateLimit('new', 1, 1000)).toThrow('capacity exceeded')
      sweepRateLimits(1100)
      expect(rateLimitMap.has('key1')).toBe(false)
      expect(checkRateLimit('new', 1, 1000).remaining).toBe(0)
    } finally {
      vi.useRealTimers()
      rateLimitMap.clear()
    }
  })
})

import { migrateLearningTrust } from '../lib/learningTrust.js'

describe('learning trust migration', () => {
  it('resets learners and demotes legacy trusted labels', () => {
    const out = migrateLearningTrust({ learner: { x: 1 }, riskLearner: { y: 1 }, reputationEvents: [{ trusted: true }], paymentStreams: [['1', { riskLearned: true }]] })
    expect(out.learner).toBeNull()
    expect(out.reputationEvents[0].trusted).toBe(false)
    expect(out.paymentStreams[0][1].riskLearned).toBe(false)
    expect(migrateLearningTrust(out)).toBe(out)
  })
})
