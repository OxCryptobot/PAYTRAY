import { AppError } from './errors.js'

export class InvalidStreamAccrualError extends AppError {
  constructor() {
    super('Stream accrual is unavailable: invalid accrual inputs', 503)
  }
}

export function hasUnknownCancellationTime(stream) {
  return stream.status === 'cancelled' &&
    (!Number.isSafeInteger(stream.cancelledAtSeconds) || stream.cancelledAtSeconds < 0)
}

export function hasValidWithdrawn(stream) {
  return Number.isFinite(stream.withdrawn) && stream.withdrawn >= 0
}

export function calculateStreamedAmount(stream, currentTime = Math.floor(Date.now() / 1000)) {
  if (hasUnknownCancellationTime(stream)) {
    throw new AppError('Cancelled stream accrual is unavailable: cancellation time is unknown', 503)
  }
  const endTime = stream.status === 'cancelled' ? stream.cancelledAtSeconds : currentTime
  if (!['active', 'cancelled'].includes(stream.status) ||
      !Number.isFinite(stream.amount) || stream.amount <= 0 ||
      !Number.isSafeInteger(stream.start_time) || stream.start_time < 0 ||
      !Number.isSafeInteger(stream.stop_time) || stream.stop_time <= stream.start_time ||
      !Number.isSafeInteger(endTime) || endTime < 0) {
    throw new InvalidStreamAccrualError()
  }
  if (endTime <= stream.start_time) return 0
  if (endTime >= stream.stop_time) return stream.amount
  const progress = (endTime - stream.start_time) / (stream.stop_time - stream.start_time)
  return Number((stream.amount * progress).toFixed(8))
}
