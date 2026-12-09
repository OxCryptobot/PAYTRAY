import { describe, expect, it } from 'vitest'
import { WebhookHookIndex } from '../lib/webhookHookIndex.js'

function reference(hooks, event) {
  return [...hooks].filter((hook) => !hook.deletedAt && hook.event === event)
}

describe('webhook hook event index', () => {
  it('matches ordered full scans across restores, inserts, tombstones and unrelated events', () => {
    const hooks = []
    const index = new WebhookHookIndex()
    let seed = 391
    const random = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0
      return seed
    }
    const events = ['alpha', 'beta', 'gamma']
    for (let i = 0; i < 3000; i++) {
      if (hooks.length && random() % 3 === 0) {
        const hook = hooks[random() % hooks.length]
        if (!hook.deletedAt) {
          index.remove(hook)
          hook.deletedAt = 'deleted'
        }
      } else {
        const hook = { id: String(i), event: events[random() % events.length], deletedAt: random() % 5 === 0 ? 'deleted' : null }
        hooks.push(hook)
        index.add(hook)
      }
      if (i % 41 === 0) {
        for (const event of [...events, 'missing']) {
          const candidates = [...index.candidates(event)]
          expect(reference(candidates, event)).toEqual(reference(hooks, event))
        }
      }
    }
    const rebuilt = new WebhookHookIndex()
    for (const hook of hooks) rebuilt.add(hook)
    for (const event of events) {
      expect([...rebuilt.candidates(event)]).toEqual(reference(hooks, event))
    }
  })

  it('excludes inactive and unrelated hooks from normal candidate scans', () => {
    const index = new WebhookHookIndex()
    const hooks = Array.from({ length: 20000 }, (_, i) => ({
      id: String(i), event: i === 123 ? 'wanted' : 'unrelated', deletedAt: i === 124 ? 'deleted' : null
    }))
    for (const hook of hooks) index.add(hook)
    expect([...index.candidates('wanted')]).toEqual([hooks[123]])
    expect([...index.candidates('missing')]).toEqual([])
  })
})
