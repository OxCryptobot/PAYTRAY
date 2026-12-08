import { describe, expect, it } from 'vitest'
import { computeOperationalBacklogMetrics } from '../lib/operationalMetrics.js'

describe('operational backlog metrics', () => {
  it('counts all known states and flags unknown or malformed records without counting them as retryable', () => {
    const jobs = ['pending', 'processing', 'failed', 'dead', 'manual_review', 'completed', 'missing', null]
      .map((status) => ({ status }))
    const deliveries = ['producer_pending', 'pending', 'processing', 'failed', 'dead', 'delivered', 'missing']
      .map((status) => ({ status }))
    deliveries.push(null)
    const result = computeOperationalBacklogMetrics(jobs.values(), deliveries.values())
    expect(result.queue).toEqual({
      total: 8, pending: 1, processing: 1, failed: 1, dead: 1, manualReview: 1, completed: 1, unknown: 2
    })
    expect(result.webhooks).toEqual({
      total: 8, producerPending: 1, pending: 1, processing: 1, failed: 1, dead: 1, delivered: 1, unknown: 2
    })
    expect(result.retryableQueueJobs).toBe(2)
    expect(result.retryableWebhookDeliveries).toBe(2)
  })

  it('consumes iterators in one pass, including empty and large collections', () => {
    function * jobs() {
      for (let i = 0; i < 50000; i++) yield { status: i % 2 ? 'failed' : 'completed' }
    }
    const result = computeOperationalBacklogMetrics(jobs(), [][Symbol.iterator]())
    expect(result.queue).toMatchObject({ total: 50000, failed: 25000, completed: 25000, unknown: 0 })
    expect(result.webhooks).toMatchObject({ total: 0, producerPending: 0, unknown: 0 })
  })
})
