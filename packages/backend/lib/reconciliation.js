import { calculateStreamedAmount, hasUnknownCancellationTime, hasValidWithdrawn, InvalidStreamAccrualError } from './streamAccrual.js'

export function inspectStream(stream) {
  const reasons = []
  const validWithdrawn = hasValidWithdrawn(stream)
  if (!validWithdrawn) {
    reasons.push('invalid_withdrawn')
  }
  if (hasUnknownCancellationTime(stream)) {
    reasons.push('cancellation_time_unknown')
  } else {
    try {
      const streamed = calculateStreamedAmount(stream)
      if (validWithdrawn && stream.withdrawn > streamed) {
        reasons.push('withdrawn_exceeds_streamed')
      }
    } catch (error) {
      if (!(error instanceof InvalidStreamAccrualError)) throw error
      reasons.push('invalid_stream_accrual')
    }
  }
  if (stream.confirmationState === 'reflected' && !stream.includedAt) {
    reasons.push('reflected_without_inclusion')
  }
  return {
    streamId: stream.id,
    confirmationState: stream.confirmationState,
    consistent: reasons.length === 0,
    reasons,
    manualReview: reasons.some((reason) => reason === 'cancellation_time_unknown' ||
      reason === 'invalid_stream_accrual' || reason === 'invalid_withdrawn' || reason === 'reflected_without_inclusion')
  }
}
