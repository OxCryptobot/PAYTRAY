import { calculateStreamedAmount, hasUnknownCancellationTime } from './streamAccrual.js'

export function inspectStream(stream) {
  const reasons = []
  if (hasUnknownCancellationTime(stream)) {
    reasons.push('cancellation_time_unknown')
  } else if (stream.withdrawn > calculateStreamedAmount(stream)) {
    reasons.push('withdrawn_exceeds_streamed')
  }
  if (stream.confirmationState === 'reflected' && !stream.includedAt) {
    reasons.push('reflected_without_inclusion')
  }
  return {
    streamId: stream.id,
    confirmationState: stream.confirmationState,
    consistent: reasons.length === 0,
    reasons,
    manualReview: reasons.some((reason) => reason === 'cancellation_time_unknown' || reason === 'reflected_without_inclusion')
  }
}
