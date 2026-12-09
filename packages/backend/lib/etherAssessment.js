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
    group: 'webhooks', key: 'unknown', type: 'number',
    unknown: ['WEBHOOK_UNKNOWN_UNAVAILABLE', 'The webhook unknown-status count is unavailable.', 'Check webhook metric reporting.'],
    zero: ['WEBHOOK_UNKNOWN_ZERO', 'The webhook unknown-status count is zero.', 'Continue monitoring webhook statuses.'],
    positive: ['WEBHOOK_UNKNOWN_PRESENT', 'Webhooks contain records with unknown status.', 'Inspect webhook status reporting and affected records.', 'warning']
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
 *          queue: { unknown }, webhooks: { unknown, producerPending } }.
 * Flags are booleans, counts are nonnegative safe integers, and null means
 * unavailable/unknown. Every field is required and extra fields are rejected.
 */
export function assessEtherOperations(input) {
  const root = readObject(input, ['snapshot', 'queue', 'webhooks'])
  const groups = {
    snapshot: readObject(root.snapshot, ['dirty', 'writing', 'lastWriteSucceeded', 'failures']),
    queue: readObject(root.queue, ['unknown']),
    webhooks: readObject(root.webhooks, ['unknown', 'producerPending'])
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
