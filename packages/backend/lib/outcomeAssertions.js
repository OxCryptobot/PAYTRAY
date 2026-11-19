import { AuthorizationError, ConflictError, ValidationError } from './errors.js'

const outcomes = new Set(['completed', 'cancelled', 'no_show'])

export function recordOutcomeAssertion(contract, wallet, outcome, timestamp) {
  if (wallet !== contract.clientWallet && wallet !== contract.expertWallet) {
    throw new AuthorizationError('Cannot assert outcome for this contract')
  }
  if (contract.status !== 'closed') {
    throw new ConflictError('Outcome assertions require a closed contract')
  }
  if (contract.clientWallet === contract.expertWallet) {
    throw new ConflictError('Outcome assertions require distinct participant wallets')
  }
  if (typeof outcome !== 'string' || !outcomes.has(outcome)) {
    throw new ValidationError('outcome must be completed, cancelled, or no_show')
  }
  const role = wallet === contract.clientWallet ? 'client' : 'expert'
  const assertions = contract.outcomeAssertions || {}
  const existing = assertions[role]
  if (existing) {
    if (existing.outcome !== outcome) {
      throw new ConflictError('Outcome assertion cannot be changed')
    }
    return false
  }
  contract.outcomeAssertions = {
    ...assertions,
    [role]: { wallet, outcome, assertedAt: timestamp }
  }
  return true
}

export function summarizeOutcomeAssertions(contract) {
  const assertions = contract.outcomeAssertions || {}
  const client = assertions.client || null
  const expert = assertions.expert || null
  const agreement = !client || !expert ? 'incomplete' : client.outcome === expert.outcome ? 'agreed' : 'disagreed'
  return { client, expert, agreement, trusted: false, trustReason: 'settlement_and_identity_unverified' }
}
