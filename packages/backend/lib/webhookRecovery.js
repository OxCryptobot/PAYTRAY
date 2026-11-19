export function recoverWebhookDelivery(delivery, now) {
  let reason
  if (delivery.status === 'processing') reason = 'interrupted_delivery_outcome_unknown'
  else if (delivery.status === 'producer_pending') reason = 'interrupted_producer_outcome_unknown'
  else return false
  delivery.status = 'dead'
  delivery.lastError = reason
  delivery.updatedAt = now
  return true
}
