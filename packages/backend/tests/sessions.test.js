import { describe, it, expect } from 'vitest'
import { SessionStore } from '../lib/sessions.js'

describe('SessionStore', () => {
  it('rotates jti and revokes the family on reuse', () => {
    const store = new SessionStore()
    const { sid, jti } = store.create('u', '0xabc', ['a'])
    const first = store.rotate(sid, jti)
    expect(first.ok).toBe(true)
    expect(first.jti).not.toBe(jti)
    expect(store.rotate(sid, jti)).toEqual({ ok: false, reason: 'reuse_detected' })
    expect(store.isActive(sid)).toBe(false)
    expect(store.rotate(sid, first.jti).reason).toBe('revoked')
  })

  it('handles unknown sessions, revoke and revokeAll', () => {
    const store = new SessionStore()
    expect(store.rotate('nope', 'x').reason).toBe('unknown_session')
    const one = store.create('u', '0xabc', [])
    const two = store.create('u', '0xabc', [])
    store.create('u2', '0xdef', [])
    expect(store.revoke(one.sid)).toBe(true)
    expect(store.revokeAllForWallet('0xabc')).toBe(1)
    expect(store.isActive(two.sid)).toBe(false)
    expect(store.revoke('missing')).toBe(false)
  })

  it('prunes only after all issued tokens expire and round-trips through JSON', () => {
    const store = new SessionStore()
    const { sid } = store.create('u', '0xabc', [], 1000)
    store.recordTokenExpirations(sid, 10, 30)
    store.rotate(sid, store.get(sid).currentJti, 2000)
    store.recordTokenExpirations(sid, 50, 20)
    const clone = new SessionStore()
    clone.restore(JSON.parse(JSON.stringify(store.toJSON())))
    expect(clone.isActive(sid)).toBe(true)
    clone.restore('garbage')
    expect(clone.prune(49999)).toBe(0)
    expect(clone.prune(50000)).toBe(1)
    expect(clone.isActive(sid)).toBe(false)
  })

  it('retains legacy families even after rotation because prior token expiry is unknown', () => {
    const store = new SessionStore()
    store.restore([{ sid: 'legacy', currentJti: 'old', revoked: false, rotatedAt: 0 }])
    expect(store.rotate('legacy', 'old', 100).ok).toBe(true)
    store.recordTokenExpirations('legacy', 5, 10)
    expect(store.prune(1000000000)).toBe(0)
    expect(store.isActive('legacy')).toBe(true)
  })

  it('rejects invalid expiry metadata and retains incomplete records', () => {
    const store = new SessionStore()
    const { sid } = store.create('u', '0xabc', [])
    for (const expiration of [undefined, -1, 1.5, '100', Number.MAX_SAFE_INTEGER]) {
      expect(() => store.recordTokenExpirations(sid, expiration, 10)).toThrow()
    }
    expect(store.prune(Number.MAX_SAFE_INTEGER)).toBe(0)
    expect(() => store.recordTokenExpirations('missing', 1, 1)).toThrow()
  })
})
