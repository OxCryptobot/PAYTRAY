import { hasValidQueueAttempts } from './queueAttempts.js'

export function computeOperationalBacklogMetrics(jobs, deliveries) {
  const queue = {
    total: 0, pending: 0, processing: 0, failed: 0, dead: 0, manualReview: 0, completed: 0, unknown: 0,
    invalidAttempts: 0, exhaustedAttempts: 0
  }
  const webhooks = {
    total: 0, producerPending: 0, pending: 0, processing: 0, failed: 0, dead: 0, delivered: 0, unknown: 0
  }

  for (const job of jobs) {
    queue.total += 1
    if (job?.status === 'pending' || job?.status === 'failed') {
      if (!hasValidQueueAttempts(job)) queue.invalidAttempts += 1
      else if (job.attempts >= job.maxAttempts) queue.exhaustedAttempts += 1
    }
    switch (job?.status) {
      case 'pending': queue.pending += 1; break
      case 'processing': queue.processing += 1; break
      case 'failed': queue.failed += 1; break
      case 'dead': queue.dead += 1; break
      case 'manual_review': queue.manualReview += 1; break
      case 'completed': queue.completed += 1; break
      default: queue.unknown += 1
    }
  }
  for (const delivery of deliveries) {
    webhooks.total += 1
    switch (delivery?.status) {
      case 'producer_pending': webhooks.producerPending += 1; break
      case 'pending': webhooks.pending += 1; break
      case 'processing': webhooks.processing += 1; break
      case 'failed': webhooks.failed += 1; break
      case 'dead': webhooks.dead += 1; break
      case 'delivered': webhooks.delivered += 1; break
      default: webhooks.unknown += 1
    }
  }
  return {
    queue,
    webhooks,
    retryableQueueJobs: queue.failed + queue.dead,
    retryableWebhookDeliveries: webhooks.failed + webhooks.dead
  }
}
