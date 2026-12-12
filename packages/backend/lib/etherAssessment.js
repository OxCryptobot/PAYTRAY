const INVALID_INPUT = 'Invalid Ether assessment input'

// Each field has a fixed position and a fixed set of possible findings.
const FIELDS = [
  {
    group: 'snapshot', key: 'dirty', type: 'boolean',
    unknown: ['SNAPSHOT_DIRTY_UNKNOWN', 'Snapshot dirty state is unavailable.', 'Check snapshot state reporting.'],
    zero: ['SNAPSHOT_CLEAN', 'Snapshot is not marked dirty.', 'Continue monitoring snapshot persistence.'],
    positive: ['SNAPSHOT_DIRTY', 'Snapshot is marked dirty.', 'Inspect persistence progress; this alone does not establish a failure.']
  },
  {
    group: 'snapshot', key: 'writing', type: 'boolean',
    unknown: ['SNAPSHOT_WRITING_UNKNOWN', 'Snapshot writing state is unavailable.', 'Check snapshot state reporting.'],
    zero: ['SNAPSHOT_NOT_WRITING', 'A snapshot write is not in progress.', 'Consider this alongside the dirty state.'],
    positive: ['SNAPSHOT_WRITING', 'A snapshot write is in progress.', 'Monitor persistence progress.']
  },
  {
    group: 'snapshot', key: 'lastWriteSucceeded', type: 'boolean',
    unknown: ['SNAPSHOT_LAST_WRITE_UNKNOWN', 'The outcome of the last snapshot write is unknown.', 'Check whether a write has occurred and inspect persistence reporting.'],
    zero: ['SNAPSHOT_LAST_WRITE_FAILED', 'The last snapshot write failed.', 'Inspect persistence diagnostics and reconcile the uncertain state and disk outcome before retrying.', 'warning'],
    positive: ['SNAPSHOT_LAST_WRITE_SUCCEEDED', 'The last snapshot write succeeded.', 'Continue monitoring persistence.']
  },
  {
    group: 'snapshot', key: 'failures', type: 'number',
    unknown: ['SNAPSHOT_FAILURES_UNKNOWN', 'The snapshot write failure counter is unavailable.', 'Check snapshot counter reporting.'],
    zero: ['SNAPSHOT_FAILURES_ZERO', 'The snapshot write failure counter is zero.', 'Monitor the counter over time.'],
    positive: ['SNAPSHOT_FAILURES_OBSERVED', 'The cumulative snapshot write failure counter is nonzero.', 'Compare counter samples over time; this does not establish a current failure.']
  },
  {
    group: 'queue', key: 'unknown', type: 'number',
    unknown: ['QUEUE_UNKNOWN_UNAVAILABLE', 'The queue unknown-status count is unavailable.', 'Check queue metric reporting.'],
    zero: ['QUEUE_UNKNOWN_ZERO', 'The queue unknown-status count is zero.', 'Continue monitoring queue statuses.'],
    positive: ['QUEUE_UNKNOWN_PRESENT', 'The queue contains records with unknown status.', 'Inspect queue status reporting and affected records.', 'warning']
  },
  {
    group: 'queue', key: 'pending', type: 'number',
    unknown: ['QUEUE_PENDING_UNKNOWN', 'The queue pending count is unavailable.', 'Check queue metric reporting.'],
    zero: ['QUEUE_PENDING_ZERO', 'The queue pending count is zero.', 'Continue monitoring queue statuses.'],
    positive: ['QUEUE_PENDING_PRESENT', 'Queue jobs are pending.', 'Monitor their age and processing progress.']
  },
  {
    group: 'queue', key: 'processing', type: 'number',
    unknown: ['QUEUE_PROCESSING_UNKNOWN', 'The queue processing count is unavailable.', 'Check queue metric reporting.'],
    zero: ['QUEUE_PROCESSING_ZERO', 'The queue processing count is zero.', 'Continue monitoring queue statuses.'],
    positive: ['QUEUE_PROCESSING_PRESENT', 'Queue jobs are processing.', 'Monitor processing duration and completion.']
  },
  {
    group: 'queue', key: 'failed', type: 'number',
    unknown: ['QUEUE_FAILED_UNKNOWN', 'The queue failed count is unavailable.', 'Check queue metric reporting.'],
    zero: ['QUEUE_FAILED_ZERO', 'The queue failed count is zero.', 'Continue monitoring queue statuses.'],
    positive: ['QUEUE_FAILED_PRESENT', 'Queue jobs have failed.', 'Inspect failed jobs and their retry or review state.', 'warning']
  },
  {
    group: 'queue', key: 'dead', type: 'number',
    unknown: ['QUEUE_DEAD_UNKNOWN', 'The queue dead count is unavailable.', 'Check queue metric reporting.'],
    zero: ['QUEUE_DEAD_ZERO', 'The queue dead count is zero.', 'Continue monitoring queue statuses.'],
    positive: ['QUEUE_DEAD_PRESENT', 'Queue jobs are dead.', 'Inspect dead jobs before taking any recovery action.', 'warning']
  },
  {
    group: 'queue', key: 'manualReview', type: 'number',
    unknown: ['QUEUE_MANUAL_REVIEW_UNKNOWN', 'The queue manual-review count is unavailable.', 'Check queue metric reporting.'],
    zero: ['QUEUE_MANUAL_REVIEW_ZERO', 'The queue manual-review count is zero.', 'Continue monitoring queue statuses.'],
    positive: ['QUEUE_MANUAL_REVIEW_PRESENT', 'Queue jobs require manual review.', 'Inspect the affected jobs and their recorded evidence.', 'warning']
  },
  {
    group: 'queue', key: 'invalidAttempts', type: 'number',
    unknown: ['QUEUE_INVALID_ATTEMPTS_UNKNOWN', 'Queue attempt validity is unavailable.', 'Check queue metric reporting.'],
    zero: ['QUEUE_INVALID_ATTEMPTS_ZERO', 'No pending or failed jobs have malformed attempt counters.', 'Continue monitoring queue integrity.'],
    positive: ['QUEUE_INVALID_ATTEMPTS_PRESENT', 'Pending or failed jobs have malformed attempt counters.', 'Inspect affected jobs and reconcile their counters before processing.', 'warning']
  },
  {
    group: 'queue', key: 'exhaustedAttempts', type: 'number',
    unknown: ['QUEUE_EXHAUSTED_ATTEMPTS_UNKNOWN', 'Queue attempt exhaustion is unavailable.', 'Check queue metric reporting.'],
    zero: ['QUEUE_EXHAUSTED_ATTEMPTS_ZERO', 'No pending or failed jobs are already at their attempt limit.', 'Continue monitoring queue integrity.'],
    positive: ['QUEUE_EXHAUSTED_ATTEMPTS_PRESENT', 'Pending or failed jobs have reached their attempt limit.', 'Inspect affected jobs; review outcomes before any operator retry.', 'warning']
  },
  {
    group: 'webhooks', key: 'unknown', type: 'number',
    unknown: ['WEBHOOK_UNKNOWN_UNAVAILABLE', 'The webhook unknown-status count is unavailable.', 'Check webhook metric reporting.'],
    zero: ['WEBHOOK_UNKNOWN_ZERO', 'The webhook unknown-status count is zero.', 'Continue monitoring webhook statuses.'],
    positive: ['WEBHOOK_UNKNOWN_PRESENT', 'Webhooks contain records with unknown status.', 'Inspect webhook status reporting and affected records.', 'warning']
  },
  {
    group: 'webhooks', key: 'pending', type: 'number',
    unknown: ['WEBHOOK_PENDING_UNKNOWN', 'The webhook pending count is unavailable.', 'Check webhook metric reporting.'],
    zero: ['WEBHOOK_PENDING_ZERO', 'The webhook pending count is zero.', 'Continue monitoring webhook statuses.'],
    positive: ['WEBHOOK_PENDING_PRESENT', 'Webhook deliveries are pending.', 'Monitor their age and delivery progress.']
  },
  {
    group: 'webhooks', key: 'processing', type: 'number',
    unknown: ['WEBHOOK_PROCESSING_UNKNOWN', 'The webhook processing count is unavailable.', 'Check webhook metric reporting.'],
    zero: ['WEBHOOK_PROCESSING_ZERO', 'No webhook deliveries are processing.', 'Continue monitoring webhook statuses.'],
    positive: ['WEBHOOK_PROCESSING_PRESENT', 'Webhook deliveries are processing.', 'Monitor delivery duration and completion.']
  },
  {
    group: 'webhooks', key: 'failed', type: 'number',
    unknown: ['WEBHOOK_FAILED_UNKNOWN', 'The webhook failed count is unavailable.', 'Check webhook metric reporting.'],
    zero: ['WEBHOOK_FAILED_ZERO', 'The webhook failed count is zero.', 'Continue monitoring webhook statuses.'],
    positive: ['WEBHOOK_FAILED_PRESENT', 'Webhook deliveries have failed.', 'Inspect failed deliveries and their retry state.', 'warning']
  },
  {
    group: 'webhooks', key: 'dead', type: 'number',
    unknown: ['WEBHOOK_DEAD_UNKNOWN', 'The webhook dead count is unavailable.', 'Check webhook metric reporting.'],
    zero: ['WEBHOOK_DEAD_ZERO', 'The webhook dead count is zero.', 'Continue monitoring webhook statuses.'],
    positive: ['WEBHOOK_DEAD_PRESENT', 'Webhook deliveries are dead.', 'Inspect dead deliveries before taking any recovery action.', 'warning']
  },
  {
    group: 'webhooks', key: 'producerPending', type: 'number',
    unknown: ['WEBHOOK_PRODUCER_PENDING_UNKNOWN', 'The webhook producer-pending count is unavailable.', 'Check webhook metric reporting.'],
    zero: ['WEBHOOK_PRODUCER_PENDING_ZERO', 'The webhook producer-pending count is zero.', 'Continue monitoring webhook production.'],
    positive: ['WEBHOOK_PRODUCER_PENDING_PRESENT', 'Webhook producer-pending records are present.', 'Monitor their age and production progress; a count alone does not establish a stall.', 'warning']
  }
]

function readObject(value, expectedKeys) {
  try {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new TypeError(INVALID_INPUT)
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) throw new TypeError(INVALID_INPUT)
    const keys = Reflect.ownKeys(value)
    if (keys.length !== expectedKeys.length || keys.some((key) => !expectedKeys.includes(key))) {
      throw new TypeError(INVALID_INPUT)
    }
    const result = Object.create(null)
    for (const key of expectedKeys) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      if (!descriptor || !Object.hasOwn(descriptor, 'value')) throw new TypeError(INVALID_INPUT)
      result[key] = descriptor.value
    }
    return result
  } catch {
    throw new TypeError(INVALID_INPUT)
  }
}

/**
 * Assess explicit normalized evidence without performing I/O or changing it.
 * Input: { snapshot: { dirty, writing, lastWriteSucceeded, failures },
 *          queue: { unknown, pending, processing, failed, dead, manualReview, invalidAttempts, exhaustedAttempts },
 *          webhooks: { unknown, pending, processing, failed, dead, producerPending } }.
 * Flags are booleans, counts are nonnegative safe integers, and null means
 * unavailable/unknown. Every field is required and extra fields are rejected.
 */
export function assessEtherOperations(input) {
  const root = readObject(input, ['snapshot', 'queue', 'webhooks'])
  const groups = {
    snapshot: readObject(root.snapshot, ['dirty', 'writing', 'lastWriteSucceeded', 'failures']),
    queue: readObject(root.queue, ['unknown', 'pending', 'processing', 'failed', 'dead', 'manualReview', 'invalidAttempts', 'exhaustedAttempts']),
    webhooks: readObject(root.webhooks, ['unknown', 'pending', 'processing', 'failed', 'dead', 'producerPending'])
  }
  const observations = FIELDS.map(({ group, key, type, unknown, zero, positive }) => {
    const value = groups[group][key]
    if (value !== null && (type === 'boolean'
      ? typeof value !== 'boolean'
      : !Number.isSafeInteger(value) || value < 0)) throw new TypeError(INVALID_INPUT)
    const [code, observation, guidance, severity = 'info'] = value === null
      ? unknown
      : value === false || value === 0 ? zero : positive
    return { code, severity, value, observation, guidance }
  })
  return {
    severity: observations.some((item) => item.severity === 'warning') ? 'warning' : 'info',
    evidenceComplete: observations.every((item) => item.value !== null),
    disclaimer: 'This assessment covers only supplied evidence and is not proof of health.',
    observations
  }
}
