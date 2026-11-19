import { describe, expect, it } from 'vitest'
import { ChallengeStore } from '../lib/challengeStore.js'

describe('ChallengeStore', () => {
  it('does not evict live challenges at capacity and reclaims only expired entries', () => {
    const store = new ChallengeStore()
    store.add({ id: 'a', expiresAtMs: 200 }, 2, 100)
    store.add({ id: 'b', expiresAtMs: 300 }, 2, 100)
    expect(() => store.add({ id: 'c', expiresAtMs: 400 }, 2, 200)).toThrow('Challenge capacity exceeded')
    expect(store.get('a')).toBeDefined()
    expect(store.get('b')).toBeDefined()
    store.add({ id: 'c', expiresAtMs: 400 }, 2, 201)
    expect(store.get('a')).toBeUndefined()
    expect(store.get('b')).toBeDefined()
    expect(store.get('c')).toBeDefined()
    expect(() => store.add({ id: 'd', expiresAtMs: 500 }, 2, 201)).toThrow('Challenge capacity exceeded')
    store.delete('b')
    store.add({ id: 'd', expiresAtMs: 500 }, 2, 201)
    expect(store.get('c')).toBeDefined()
    expect(store.get('d')).toBeDefined()
  })

  it('recomputes expiry when the oldest entry was consumed', () => {
    const store = new ChallengeStore()
    store.add({ id: 'a', expiresAtMs: 200 }, 2, 100)
    store.add({ id: 'b', expiresAtMs: 500 }, 2, 100)
    store.delete('a')
    store.add({ id: 'c', expiresAtMs: 400 }, 2, 100)
    expect(() => store.add({ id: 'd', expiresAtMs: 600 }, 2, 201)).toThrow('Challenge capacity exceeded')
    store.add({ id: 'd', expiresAtMs: 600 }, 2, 401)
    expect(store.get('b')).toBeDefined()
    expect(store.get('c')).toBeUndefined()
  })
})
