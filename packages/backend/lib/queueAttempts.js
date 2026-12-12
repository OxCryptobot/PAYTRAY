import { AppError, ValidationError } from './errors.js'

export function newQueueMaxAttempts(value) {
  if (value === undefined) return 3
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new ValidationError('maxAttempts must be a positive safe integer')
  }
  return value
}

export function validateQueueAttempts(job) {
  if (!hasValidQueueAttempts(job)) {
    throw new AppError('Queue job attempts require reconciliation', 503)
  }
}

export function hasValidQueueAttempts(job) {
  return Number.isSafeInteger(job?.attempts) && job.attempts >= 0 &&
    job.attempts < Number.MAX_SAFE_INTEGER &&
    Number.isSafeInteger(job.maxAttempts) && job.maxAttempts >= 1
}

export function validateQueueAttemptAvailable(job) {
  validateQueueAttempts(job)
  if (job.attempts >= job.maxAttempts) {
    throw new AppError('Queue job attempts require reconciliation', 503)
  }
}
