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

  it('keeps challenges live at the exact expiry boundary', () => {
    const store = new ChallengeStore()
    store.add({ id: 'a', expiresAtMs: 200 }, 1, 100)

    expect(() => store.add({ id: 'b', expiresAtMs: 400 }, 1, 200))
      .toThrow('Challenge capacity exceeded')
    expect(store.get('a')).toBeDefined()
    store.add({ id: 'b', expiresAtMs: 400 }, 1, 201)
    expect(store.get('a')).toBeUndefined()
    expect(store.get('b')).toBeDefined()
  })

  it('updates the expiry index when a challenge ID is renewed', () => {
    const store = new ChallengeStore()
    const first = { id: 'same', expiresAtMs: 200, version: 1 }
    store.add(first, 3, 100)
    store.add({ id: 'other', expiresAtMs: 300 }, 3, 100)
    const renewed = { id: 'same', expiresAtMs: 500, version: 2 }

    store.add(renewed, 3, 100)
    store.add({ id: 'third', expiresAtMs: 600 }, 3, 100)
    expect(store.entries.size).toBe(3)
    expect(store.get('same')).toBe(renewed)
    expect(() => store.add({ id: 'fourth', expiresAtMs: 700 }, 3, 201))
      .toThrow('Challenge capacity exceeded')
    expect(store.get('same')).toBe(renewed)
    store.add({ id: 'fourth', expiresAtMs: 700 }, 3, 301)
    expect(store.get('other')).toBeUndefined()
    expect(store.get('same')).toBe(renewed)
  })

  it('maintains expiry ordering after consuming the earliest entry', () => {
    const store = new ChallengeStore()
    store.add({ id: 'latest', expiresAtMs: 500 }, 3, 100)
    store.add({ id: 'earliest', expiresAtMs: 200 }, 3, 100)
    store.add({ id: 'middle', expiresAtMs: 300 }, 3, 100)
    store.delete('earliest')
    store.add({ id: 'replacement', expiresAtMs: 600 }, 3, 100)

    store.add({ id: 'next', expiresAtMs: 700 }, 3, 301)
    expect(store.get('latest')).toBeDefined()
    expect(store.get('middle')).toBeUndefined()
    expect(store.get('replacement')).toBeDefined()
    expect(store.get('next')).toBeDefined()
  })

  it('uses the supplied current time without evicting live challenges when time moves backward', () => {
    const store = new ChallengeStore()
    store.add({ id: 'a', expiresAtMs: 200 }, 2, 100)
    store.add({ id: 'b', expiresAtMs: 300 }, 2, 100)
    store.add({ id: 'c', expiresAtMs: 400 }, 2, 201)

    expect(() => store.add({ id: 'd', expiresAtMs: 500 }, 2, 100))
      .toThrow('Challenge capacity exceeded')
    expect(store.get('b')).toBeDefined()
    expect(store.get('c')).toBeDefined()
    store.add({ id: 'd', expiresAtMs: 500 }, 2, 401)
    expect(store.get('b')).toBeUndefined()
    expect(store.get('c')).toBeUndefined()
    expect(store.get('d')).toBeDefined()
  })

  it('matches a scan-based reference across deterministic add, delete and clock sequences', () => {
    const store = new ChallengeStore()
    const reference = new Map()
    let seed = 8143
    const random = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0
      return seed
    }
    for (let i = 0; i < 5000; i++) {
      const id = String(random() % 35)
      const now = random() % 1000
      if (random() % 4 === 0) {
        expect(store.delete(id)).toBe(reference.delete(id))
      } else {
        const challenge = { id, expiresAtMs: random() % 1100 }
        if (reference.size >= 20) {
          for (const [key, entry] of reference) {
            if (now > entry.expiresAtMs) reference.delete(key)
          }
        }
        if (reference.size >= 20) {
          expect(() => store.add(challenge, 20, now)).toThrow('Challenge capacity exceeded')
        } else {
          store.add(challenge, 20, now)
          reference.set(id, challenge)
        }
      }
      expect([...store.entries]).toEqual([...reference])
    }
  })
})
