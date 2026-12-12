import express from 'express'
import cors from 'cors'
import dotenv from 'dotenv'
import helmet from 'helmet'
import crypto from 'crypto'
import undici from 'undici'

import config, { validateConfig } from './lib/config.js'
import { closeDatabase, getDatabaseStatus, initializeDatabase } from './lib/database.js'
import {
  AppError,
  AuthenticationError,
  AuthorizationError,
  ConflictError,
  NotFoundError,
  RateLimitError,
  ValidationError,
  schemas,
  validate
} from './lib/errors.js'
import { getLogger, requestLogger, errorLogger } from './lib/logger.js'
import { loadStateSnapshot, saveStateSnapshot, SnapshotWriter, SNAPSHOT_VERSION } from './lib/stateStore.js'
import { createScheduledFlush } from './lib/scheduledFlush.js'
import { acquireStateLock } from './lib/stateLock.js'
import { AuditJournal } from './lib/auditJournal.js'
import { ChallengeStore } from './lib/challengeStore.js'
import { ArrayIdAllocator, NumericIdAllocator, StreamIdAllocator, selectNumericPage } from './lib/streamIds.js'
import { SelfLearningRanker, FEATURES } from './lib/learning.js'
import { ChainVerifier } from './lib/chainVerifier.js'
import { LEARNING_TRUST_POLICY, migrateLearningTrust } from './lib/learningTrust.js'
import { SessionStore } from './lib/sessions.js'
import { createSemanticSkillScorer } from './lib/semantic.js'
import { recoverWebhookDelivery } from './lib/webhookRecovery.js'
import { WebhookHookIndex } from './lib/webhookHookIndex.js'
import { isWebhookDestinationAllowed } from './lib/webhookPolicy.js'
import { createWebhookDispatcher, createWebhookNetworkPolicy, isAllowedWebhookLiteral } from './lib/webhookNetwork.js'
import { calculateStreamedAmount, hasUnknownCancellationTime, hasValidWithdrawn } from './lib/streamAccrual.js'
import { inspectStream } from './lib/reconciliation.js'
import { computeOperationalBacklogMetrics } from './lib/operationalMetrics.js'
import { newQueueMaxAttempts, hasValidQueueAttempts, validateQueueAttempts, validateQueueAttemptAvailable } from './lib/queueAttempts.js'
import { assessEtherOperations } from './lib/etherAssessment.js'
import { recordOutcomeAssertion, summarizeOutcomeAssertions } from './lib/outcomeAssertions.js'
import { JsonRpcProvider } from 'ethers'
import {
  generateServiceToken,
  generateTokenPair,
  decodeToken,
  verifyToken,
  verifyWalletSignature,
  checkRateLimit,
  getClientIP
} from './lib/security.js'

dotenv.config({ path: '.env.local' })

const logger = getLogger('Server')
const app = express()
const profiles = new Map()
const paymentStreams = new Map()
const calls = new Map()
const matchSessions = new Map()
const conversationThreads = new Map()
const engagementContracts = new Map()
const reputationEvents = []
const reputationEventIds = new ArrayIdAllocator(reputationEvents, 'reputation event', markStateDirty)
const messageIdAllocators = new WeakMap()
const RANKING_WEIGHTS = Object.freeze({
  skillMatch: 0.3,
  budgetScore: 0.15,
  timezoneScore: 0.1,
  languageScore: 0.1,
  chainScore: 0.1,
  completionRate: 0.15,
  outcomeHistoryBoost: 0.1
})

const rankingModel = {
  version: 1,
  trainedAt: null,
  expertiseScores: {},
  evidence: 'unverified_self_reported_outcomes',
  decisionEligible: false,
  weights: RANKING_WEIGHTS,
  evaluation: {
    sampleSize: 0,
    evidence: 'unverified_self_reported_outcomes',
    isHeldOut: false,
    decisionEligible: false,
    metrics: {
      completionPaidRate: 0,
      disputedRate: 0,
      repeatBookingRate: 0,
      avgPaidMinutes: 0,
      skillCoverage: 0
    }
  }
}
const learner = new SelfLearningRanker(RANKING_WEIGHTS)
const RISK_FEATURES = Object.freeze(['amountSpike', 'highVelocity', 'shortDuration', 'unsupportedChain', 'selfPayment'])
const riskLearner = new SelfLearningRanker(
  { amountSpike: 35, highVelocity: 30, shortDuration: 20, unsupportedChain: 40, selfPayment: 60 },
  { features: RISK_FEATURES, initialBias: -2.2, seedScale: 3 }
)
const sessionStore = new SessionStore()
// Prototype withdrawals use floating values with unknown units: no conversion or posting is inferred.
let auditJournal = new AuditJournal()
const selfReview = { lastRunAt: null, runs: 0, ranking: null, risk: null }
const chainRegistry = new Map([[String(config.payments.settlementChainId), { enabled: true, reason: 'default settlement chain' }]])
const paymentCreateIdempotency = new Map()
const paymentWithdrawIdempotency = new Map()
const streamIdAllocator = new StreamIdAllocator(paymentStreams, markStateDirty)
const queueJobs = new Map()
const extensionHooks = new Map()
const webhookHookIndex = new WebhookHookIndex()
const webhookDeliveries = new Map()
const queueJobIds = new NumericIdAllocator(queueJobs, 'queue job', markStateDirty)
const extensionHookIds = new NumericIdAllocator(extensionHooks, 'extension hook', markStateDirty)
const webhookDeliveryIds = new NumericIdAllocator(webhookDeliveries, 'webhook delivery', markStateDirty)
const activeWebhookDeliveries = new Set()
const authChallenges = new ChallengeStore()
const walletVerifyChallenges = new ChallengeStore()
const trustSignals = new Map()
const offchainLedger = new Map()
const identityLinks = new Map()
const sessionArtifacts = new Map()
const matchSessionIds = new NumericIdAllocator(matchSessions, 'match session', markStateDirty)
const contractIds = new NumericIdAllocator(engagementContracts, 'contract', markStateDirty)
const threadIds = new NumericIdAllocator(conversationThreads, 'thread', markStateDirty)
const callIds = new NumericIdAllocator(calls, 'call', markStateDirty)
const trustSignalIds = new NumericIdAllocator(trustSignals, 'trust signal', markStateDirty)
const identityLinkIds = new NumericIdAllocator(identityLinks, 'identity link', markStateDirty)
const artifactIds = new NumericIdAllocator(sessionArtifacts, 'session artifact', markStateDirty)
const idAllocators = {
  paymentStreams: streamIdAllocator, calls: callIds, matchSessions: matchSessionIds,
  conversationThreads: threadIds, engagementContracts: contractIds, trustSignals: trustSignalIds,
  identityLinks: identityLinkIds, sessionArtifacts: artifactIds, queueJobs: queueJobIds,
  extensionHooks: extensionHookIds, webhookDeliveries: webhookDeliveryIds, reputationEvents: reputationEventIds
}
const requestMetrics = {
  total: 0,
  errors: 0,
  latencies: [],
  auth: {
    challengesIssued: 0,
    challengeRateLimited: 0,
    loginSuccess: 0,
    loginFailed: 0,
    loginRateLimited: 0
  },
  walletVerification: {
    challengesIssued: 0,
    challengeRateLimited: 0,
    verifySuccess: 0,
    verifyFailed: 0,
    verifyRateLimited: 0
  }
}

let stateFlushTimer = null
let reviewTimer = null
let selfReviewInProgress = false
let chainVerifier = null

export function setChainVerifier(verifier) {
  chainVerifier = verifier
}
const snapshotWriter = new SnapshotWriter(serializeState, (snapshot) => saveStateSnapshot(config.state.filePath, snapshot, {
  requireV2: config.state.requireV2,
  validateRecordIds: config.state.validateRecordIds
}))

function nowIso() {
  return new Date().toISOString()
}

function hasScope(userScopes, requiredScope) {
  if (userScopes.includes('*')) {
    return true
  }

  if (userScopes.includes(requiredScope)) {
    return true
  }

  const [requiredPrefix] = requiredScope.split(':')
  return userScopes.includes(`${requiredPrefix}:*`)
}

function effectiveSessionScopes(scopes, walletAddress) {
  const allowed = safeArray(scopes)
  if (typeof walletAddress === 'string' && config.auth.adminWallets.includes(walletAddress.toLowerCase())) {
    return allowed
  }
  return allowed.filter((scope) => typeof scope === 'string' && scope !== '*' && !scope.startsWith('admin:'))
}

function getDefaultScopes(walletAddress) {
  const baseScopes = [
    'profile:*',
    'payments:*',
    'threads:*',
    'discovery:*',
    'reputation:*',
    'intelligence:*',
    'ops:*',
    'extensions:*'
  ]

  const isAdmin = config.auth.adminWallets.includes(walletAddress.toLowerCase())
  if (isAdmin) {
    return [...baseScopes, 'admin:*']
  }

  return baseScopes
}

function resolveLoginScopes(defaultScopes, requestedScopesRaw) {
  if (requestedScopesRaw == null) {
    return defaultScopes
  }

  if (!Array.isArray(requestedScopesRaw)) {
    throw new ValidationError('Requested scopes must be an array')
  }

  const requestedScopes = [...new Set(requestedScopesRaw.map((scope) => {
    if (typeof scope !== 'string') {
      throw new ValidationError('Requested scopes must contain only strings')
    }

    const normalized = scope.trim()
    if (!normalized) {
      throw new ValidationError('Requested scopes must not contain empty values')
    }

    return normalized
  }))]

  if (requestedScopes.length === 0) {
    throw new ValidationError('Requested scopes must include at least one scope')
  }

  for (const scope of requestedScopes) {
    if (!hasScope(defaultScopes, scope)) {
      throw new AuthorizationError(`Requested scope is not allowed: ${scope}`)
    }
  }

  return requestedScopes
}

function requireScopes(...requiredScopes) {
  return (req, res, next) => {
    const grantedScopes = safeArray(req.scopes)
    const missing = requiredScopes.filter((scope) => !hasScope(grantedScopes, scope))

    if (missing.length > 0) {
      return next(new AuthorizationError(`Missing required scopes: ${missing.join(', ')}`))
    }

    return next()
  }
}

function markStateDirty() {
  snapshotWriter.markDirty()
}

function serializeState() {
  return {
    version: SNAPSHOT_VERSION,
    auditJournal: auditJournal.toJSON(),
    idHighWater: Object.fromEntries(Object.entries(idAllocators).map(([name, allocator]) => [name, allocator.highWater()])),
    learningTrustPolicy: LEARNING_TRUST_POLICY,
    updatedAt: nowIso(),
    profiles: Array.from(profiles.entries()),
    paymentStreams: Array.from(paymentStreams.entries()),
    calls: Array.from(calls.entries()),
    matchSessions: Array.from(matchSessions.entries()),
    conversationThreads: Array.from(conversationThreads.entries()),
    engagementContracts: Array.from(engagementContracts.entries()),
    trustSignals: Array.from(trustSignals.entries()),
    offchainLedger: Array.from(offchainLedger.entries()),
    identityLinks: Array.from(identityLinks.entries()),
    sessionArtifacts: Array.from(sessionArtifacts.entries()),
    reputationEvents,
    rankingModel,
    learner: learner.toJSON(),
    riskLearner: riskLearner.toJSON(),
    selfReview,
    sessions: sessionStore.toJSON(),
    chainRegistry: Array.from(chainRegistry.entries()),
    paymentCreateIdempotency: Array.from(paymentCreateIdempotency.entries()),
    paymentWithdrawIdempotency: Array.from(paymentWithdrawIdempotency.entries()),
    queueJobs: Array.from(queueJobs.entries()),
    extensionHooks: Array.from(extensionHooks.entries()),
    webhookDeliveries: Array.from(webhookDeliveries.entries())
  }
}

function restoreState(snapshot) {
  auditJournal = snapshot && Object.hasOwn(snapshot, 'auditJournal')
    ? AuditJournal.restore(snapshot.auditJournal)
    : new AuditJournal()
  if (!snapshot || typeof snapshot !== 'object') {
    return
  }

  if (snapshot.learningTrustPolicy !== LEARNING_TRUST_POLICY) {
    snapshot = migrateLearningTrust(snapshot)
    markStateDirty()
  }

  for (const [name, value] of Object.entries(snapshot.idHighWater || {})) {
    idAllocators[name].restoreHighWater(value)
  }

  for (const [key, value] of safeArray(snapshot.profiles)) profiles.set(key, value)
  for (const [key, value] of safeArray(snapshot.paymentStreams)) paymentStreams.set(key, value)
  for (const [key, value] of safeArray(snapshot.calls)) calls.set(key, value)
  for (const [key, value] of safeArray(snapshot.matchSessions)) matchSessions.set(key, value)
  for (const [key, value] of safeArray(snapshot.conversationThreads)) conversationThreads.set(key, value)
  for (const [key, value] of safeArray(snapshot.engagementContracts)) engagementContracts.set(key, value)
  for (const [key, value] of safeArray(snapshot.trustSignals)) trustSignals.set(key, value)
  for (const [key, value] of safeArray(snapshot.offchainLedger)) offchainLedger.set(key, value)
  for (const [key, value] of safeArray(snapshot.identityLinks)) identityLinks.set(key, value)
  for (const [key, value] of safeArray(snapshot.sessionArtifacts)) sessionArtifacts.set(key, value)
  for (const value of safeArray(snapshot.reputationEvents)) reputationEvents.push(value)

  if (snapshot.rankingModel && typeof snapshot.rankingModel === 'object') {
    rankingModel.version = Number(snapshot.rankingModel.version || rankingModel.version)
    rankingModel.trainedAt = snapshot.rankingModel.trainedAt || null
    rankingModel.expertiseScores = snapshot.rankingModel.expertiseScores || {}
    rankingModel.weights = snapshot.rankingModel.weights || rankingModel.weights
    rankingModel.evaluation = evaluateRankingModel()
  }

  chainRegistry.clear()
  sessionStore.restore(snapshot.sessions)
  if (snapshot.riskLearner) riskLearner.restore(snapshot.riskLearner)
  if (snapshot.selfReview && typeof snapshot.selfReview === 'object') Object.assign(selfReview, snapshot.selfReview)
  if (snapshot.learner) {
    learner.restore(snapshot.learner)
  }
  rankingModel.weights = RANKING_WEIGHTS

  const restoredChains = safeArray(snapshot.chainRegistry)
  if (restoredChains.length) {
    for (const [key, value] of restoredChains) {
      if (String(key) !== String(config.payments.settlementChainId) && value?.enabled) {
        chainRegistry.set(key, {
          ...value,
          enabled: false,
          disabledReason: 'unverified_reliability_evidence'
        })
        markStateDirty()
      } else {
        chainRegistry.set(key, value)
      }
    }
  } else {
    chainRegistry.set(String(config.payments.settlementChainId), { enabled: true, reason: 'default settlement chain' })
  }

  for (const [key, value] of safeArray(snapshot.queueJobs)) queueJobs.set(key, value)
  for (const [key, value] of safeArray(snapshot.paymentCreateIdempotency)) paymentCreateIdempotency.set(key, value)
  for (const [key, value] of safeArray(snapshot.paymentWithdrawIdempotency)) paymentWithdrawIdempotency.set(key, value)
  for (const [key, value] of safeArray(snapshot.extensionHooks)) {
    extensionHooks.set(key, value)
    webhookHookIndex.add(value)
  }
  for (const [key, value] of safeArray(snapshot.webhookDeliveries)) {
    if (recoverWebhookDelivery(value, nowIso())) markStateDirty()
    webhookDeliveries.set(key, value)
  }
}

async function flushStateSnapshot(force = false) {
  return snapshotWriter.flush(force)
}

function prepareWebhookDeliveries(eventName) {
  const hooks = []
  for (const hook of webhookHookIndex.candidates(eventName)) {
    if (hook.deletedAt || hook.event !== eventName) continue
    if (hooks.length === config.webhooks.maxFanoutPerEvent) {
      throw new AppError(`Webhook fan-out limit exceeded for ${eventName}`, 503)
    }
    hooks.push(hook)
  }
  const ids = webhookDeliveryIds.reserve(hooks.length)

  return (payload) => {
    for (const [index, hook] of hooks.entries()) {
      const id = ids[index]
      activeWebhookDeliveries.add(id)
      webhookDeliveries.set(id, {
        id,
        hookId: hook.id,
        event: eventName,
        callbackUrl: hook.callbackUrl,
        payload,
        status: 'producer_pending',
        attempts: 0,
        maxAttempts: config.webhooks.maxAttempts,
        createdAt: nowIso(),
        updatedAt: nowIso(),
        lastError: null
      })
    }
    if (hooks.length > 0) markStateDirty()
    return ids
  }
}

async function flushProducedWebhooks(ids = []) {
  try {
    await flushStateSnapshot()
    if (ids.length > 0) {
      for (const id of ids) {
        const delivery = webhookDeliveries.get(id)
        delivery.status = 'pending'
        delivery.updatedAt = nowIso()
      }
      markStateDirty()
      await flushStateSnapshot()
    }
  } catch (error) {
    for (const id of ids) {
      const delivery = webhookDeliveries.get(id)
      delivery.status = 'dead'
      delivery.lastError = 'producer_persistence_failed_outcome_unknown'
      delivery.updatedAt = nowIso()
    }
    if (ids.length > 0) markStateDirty()
    throw error
  } finally {
    for (const id of ids) activeWebhookDeliveries.delete(id)
  }
}

async function processWebhookDeliveries({ dryRun = false, canProcessDelivery = null, limit = 25, afterId = 0 } = {}) {
  const results = []
  const eligible = (delivery) => delivery.status === 'pending' &&
    !activeWebhookDeliveries.has(delivery.id) &&
    (typeof canProcessDelivery !== 'function' || canProcessDelivery(delivery))
  const page = selectNumericPage(webhookDeliveries, 'webhook deliveries', { afterId, limit, eligible })

  for (const delivery of page.records) {
    if (delivery.status !== 'pending' || activeWebhookDeliveries.has(delivery.id)) continue
    if (typeof canProcessDelivery === 'function' && !canProcessDelivery(delivery)) continue

    if (dryRun) {
      const envelope = createWebhookDispatchEnvelope(delivery)
      results.push({ id: delivery.id, status: delivery.status, signature: envelope.signatureHeader, signatureTimestamp: envelope.timestamp })
      continue
    }

    if (!isWebhookDestinationAllowed(delivery.callbackUrl, config.webhooks.allowedOrigins)) {
      results.push({ id: delivery.id, status: 'blocked', error: 'webhook_origin_not_allowed' })
      continue
    }
    if (!isAllowedWebhookLiteral(delivery.callbackUrl)) {
      results.push({ id: delivery.id, status: 'blocked', error: 'webhook_address_not_public_ipv4' })
      continue
    }
    const networkPolicy = createWebhookNetworkPolicy(config.webhooks.allowedIPv4Cidrs)
    if (!isAllowedWebhookLiteral(delivery.callbackUrl, networkPolicy)) {
      results.push({ id: delivery.id, status: 'blocked', error: 'webhook_address_not_allowed' })
      continue
    }

    activeWebhookDeliveries.add(delivery.id)
    try {
      const previous = { status: delivery.status, attempts: delivery.attempts, updatedAt: delivery.updatedAt }
      delivery.attempts += 1
      delivery.updatedAt = nowIso()
      delivery.status = 'processing'
      markStateDirty()
      try {
        await flushStateSnapshot()
      } catch (error) {
        Object.assign(delivery, previous)
        markStateDirty()
        throw error
      }

      try {
        const envelope = createWebhookDispatchEnvelope(delivery)
        delivery.lastSignature = envelope.signatureHeader
        delivery.lastSignatureTimestamp = envelope.timestamp

        const controller = new AbortController()
        const timeout = setTimeout(() => controller.abort(), config.webhooks.timeoutMs)
        const dispatcher = createWebhookDispatcher(networkPolicy)

        try {
          const headers = {
            'content-type': 'application/json',
            'x-paytray-timestamp': envelope.timestamp
          }

          if (envelope.signatureHeader) {
            headers['x-paytray-signature'] = envelope.signatureHeader
          }

          const response = await undici.fetch(delivery.callbackUrl, {
            method: 'POST',
            headers,
            body: envelope.body,
            signal: controller.signal,
            redirect: 'error',
            dispatcher
          })

          if (!response.ok) {
            throw new Error(`webhook_http_${response.status}`)
          }
        } finally {
          clearTimeout(timeout)
          await dispatcher.destroy()
        }

        delivery.status = 'delivered'
        delivery.lastError = null
        results.push({ id: delivery.id, status: delivery.status })
      } catch (error) {
        delivery.lastError = ['webhook_dns_non_public_or_empty', 'webhook_dns_address_not_allowed'].includes(error.cause?.message)
          ? error.cause.message
          : error.message
        delivery.status = 'dead'
        results.push({ id: delivery.id, status: delivery.status, error: delivery.lastError })
      }
      markStateDirty()
      try {
        await flushStateSnapshot()
      } catch (error) {
        delivery.status = 'dead'
        delivery.lastError = 'delivery_result_persistence_failed_outcome_unknown'
        delivery.updatedAt = nowIso()
        markStateDirty()
        throw error
      }
    } finally {
      activeWebhookDeliveries.delete(delivery.id)
    }
  }

  return { results, nextCursor: page.nextCursor }
}

function nowSeconds() {
  return Math.floor(Date.now() / 1000)
}

function median(values) {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle]
}

function percentile(values, percentileRank) {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const index = Math.ceil((percentileRank / 100) * sorted.length) - 1
  return sorted[Math.max(0, Math.min(index, sorted.length - 1))]
}

function validateOptionalUrl(value, fieldName) {
  if (value == null || value === '') {
    return null
  }

  if (typeof value !== 'string') {
    throw new ValidationError(`${fieldName} must be a valid URL`)
  }

  try {
    const parsed = new URL(value)
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      throw new ValidationError(`${fieldName} must use http or https`)
    }
    return parsed.toString()
  } catch {
    throw new ValidationError(`${fieldName} must be a valid URL`)
  }
}

function safeArray(value) {
  return Array.isArray(value) ? value : []
}

function getIdempotencyKey(req) {
  const raw = req.headers['x-idempotency-key']
  if (raw == null) {
    return null
  }

  if (typeof raw !== 'string') {
    throw new ValidationError('x-idempotency-key must be a string')
  }

  const key = raw.trim()
  if (!key) {
    return null
  }

  if (key.length > 128) {
    throw new ValidationError('x-idempotency-key must be 128 characters or fewer')
  }

  if (!/^[a-zA-Z0-9:_-]+$/.test(key)) {
    throw new ValidationError('x-idempotency-key contains unsupported characters')
  }

  return key
}

function fingerprintPaymentCreateRequest(senderWallet, chainId, validated) {
  return JSON.stringify({
    senderWallet: senderWallet.toLowerCase(),
    recipientWallet: validated.recipient.toLowerCase(),
    token: String(validated.token).toUpperCase(),
    amount: Number(validated.amount),
    duration: Number(validated.duration),
    chainId: Number(chainId)
  })
}

function buildAuthChallengeMessage(walletAddress, nonce, issuedAt, expiresAt) {
  return [
    'PayTray wants you to sign in with your Ethereum account:',
    walletAddress,
    '',
    'Sign in to PayTray.',
    '',
    `Nonce: ${nonce}`,
    `Issued At: ${issuedAt}`,
    `Expiration Time: ${expiresAt}`
  ].join('\n')
}

function createAuthChallenge(walletAddress) {
  const challengeId = crypto.randomUUID()
  const nonce = crypto.randomBytes(16).toString('hex')
  const issuedAt = nowIso()
  const expiresAtMs = Date.now() + (config.auth.challengeTTLSeconds * 1000)
  const expiresAt = new Date(expiresAtMs).toISOString()
  const message = buildAuthChallengeMessage(walletAddress, nonce, issuedAt, expiresAt)

  const challenge = {
    id: challengeId,
    wallet: walletAddress,
    nonce,
    issuedAt,
    expiresAt,
    expiresAtMs,
    message
  }

  authChallenges.add(challenge, config.auth.challengeMaxPending)
  return challenge
}

function consumeAuthChallenge(challengeId, walletAddress, message) {
  const challenge = authChallenges.get(challengeId)
  if (!challenge || Date.now() > challenge.expiresAtMs) {
    if (challenge) authChallenges.delete(challengeId)
    throw new AuthenticationError('Auth challenge is invalid or expired')
  }

  if (challenge.wallet !== walletAddress.toLowerCase()) {
    authChallenges.delete(challengeId)
    throw new AuthenticationError('Auth challenge wallet mismatch')
  }

  if (challenge.message !== message) {
    throw new AuthenticationError('Auth challenge message mismatch')
  }

  authChallenges.delete(challengeId)
  return challenge
}

function buildWalletVerifyChallengeMessage(walletAddress, chainId, nonce, issuedAt, expiresAt) {
  return [
    'PayTray wallet verification challenge:',
    walletAddress,
    `Chain ID: ${chainId}`,
    '',
    `Nonce: ${nonce}`,
    `Issued At: ${issuedAt}`,
    `Expiration Time: ${expiresAt}`
  ].join('\n')
}

function createWalletVerifyChallenge(walletAddress, chainId) {
  const challengeId = crypto.randomUUID()
  const nonce = crypto.randomBytes(16).toString('hex')
  const issuedAt = nowIso()
  const expiresAtMs = Date.now() + (config.auth.walletVerifyChallengeTTLSeconds * 1000)
  const expiresAt = new Date(expiresAtMs).toISOString()
  const message = buildWalletVerifyChallengeMessage(walletAddress, chainId, nonce, issuedAt, expiresAt)

  const challenge = {
    id: challengeId,
    wallet: walletAddress,
    chainId,
    nonce,
    issuedAt,
    expiresAt,
    expiresAtMs,
    message
  }

  walletVerifyChallenges.add(challenge, config.auth.challengeMaxPending)
  return challenge
}

function createWebhookDispatchEnvelope(delivery) {
  const timestamp = String(Date.now())
  const bodyPayload = {
    deliveryId: delivery.id,
    event: delivery.event,
    payload: delivery.payload
  }
  const body = JSON.stringify(bodyPayload)
  const signatureValue = config.webhooks.signingSecret
    ? crypto.createHmac('sha256', config.webhooks.signingSecret).update(`${timestamp}.${body}`).digest('hex')
    : null

  return {
    timestamp,
    body,
    signatureHeader: signatureValue ? `v1=${signatureValue}` : null
  }
}

function consumeWalletVerifyChallenge(challengeId, walletAddress, message, chainId) {
  const challenge = walletVerifyChallenges.get(challengeId)
  if (!challenge || Date.now() > challenge.expiresAtMs) {
    if (challenge) walletVerifyChallenges.delete(challengeId)
    throw new AuthenticationError('Wallet verification challenge is invalid or expired')
  }

  if (challenge.wallet !== walletAddress.toLowerCase()) {
    walletVerifyChallenges.delete(challengeId)
    throw new AuthenticationError('Wallet verification challenge wallet mismatch')
  }

  if (challenge.chainId !== chainId) {
    walletVerifyChallenges.delete(challengeId)
    throw new AuthenticationError('Wallet verification challenge chain mismatch')
  }

  if (challenge.message !== message) {
    throw new AuthenticationError('Wallet verification challenge message mismatch')
  }

  walletVerifyChallenges.delete(challengeId)
  return challenge
}

function getSupportedVerificationChainIds() {
  return new Set([1, 10, 42161, 11155111, config.payments.settlementChainId])
}

function getDeliveryOwnerWallet(delivery) {
  const hook = extensionHooks.get(delivery.hookId)
  return typeof hook?.ownerWallet === 'string' ? hook.ownerWallet.toLowerCase() : null
}

function canManageQueueJob(job, walletAddress, isAdmin) {
  if (isAdmin) {
    return true
  }

  return job.ownerWallet === walletAddress
}

function computeReliabilityMetrics() {
  const streamValues = Array.from(paymentStreams.values())
  const reflectedStreams = streamValues.filter((stream) => stream.confirmationState === 'reflected').length

  return {
    totalStreams: streamValues.length,
    reflectedStreams,
    reflectedStreamRatioPct: streamValues.length
      ? Number(((reflectedStreams / streamValues.length) * 100).toFixed(2))
      : null,
    reliabilityPct: null,
    evidence: 'unverified_stream_states'
  }
}

function buildReputationSummary(wallet) {
  const normalizedWallet = wallet.toLowerCase()
  const events = reputationEvents.filter((event) => event.wallet === normalizedWallet)
  const completed = events.filter((event) => event.outcome === 'completed').length
  const paid = events.filter((event) => event.paidMinutes > 0).length
  const disputed = events.filter((event) => event.disputed === true).length

  return {
    wallet: normalizedWallet,
    events: events.length,
    completed,
    paid,
    disputed,
    repeatBookings: events.filter((event) => event.repeatBooking === true).length
  }
}

function recomputeRankingEvaluation() {
  rankingModel.evaluation = evaluateRankingModel()
}

async function verifyStreamTransaction(stream, state, txHash) {
  if (txHash != null && (typeof txHash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(txHash))) {
    throw new ValidationError('txHash must be a 32-byte hexadecimal transaction hash')
  }
  if (state === 'reflected' && txHash != null &&
      (!stream.txHash || txHash.toLowerCase() !== String(stream.txHash).toLowerCase())) {
    throw new ConflictError('txHash does not match the transaction bound at inclusion')
  }
  if (!chainVerifier) {
    if (config.chain.requireVerification || txHash != null ||
        (state === 'reflected' && (stream.txHash || stream.chainVerification))) {
      throw new AppError('Chain verification is required for this confirmation but no RPC is configured', 503)
    }
    return null
  }

  const hash = state === 'reflected' ? stream.txHash : txHash
  if (!hash) {
    throw new ValidationError('txHash is required for on-chain verified confirmation')
  }

  const result = await chainVerifier.verify(String(hash), { expectedChainId: stream.chainId })
  const acceptable = state === 'reflected' ? ['confirmed'] : ['included', 'confirmed']
  if (!acceptable.includes(result.status)) {
    throw new ConflictError(`Transaction is not ${state === 'reflected' ? 'confirmed' : 'included'} on-chain (${result.status})`)
  }
  return { ...result, verifiedAt: nowIso() }
}

function assertTransactionAvailable(stream, hash) {
  const normalizedHash = String(hash).toLowerCase()
  for (const other of paymentStreams.values()) {
    if (other.id !== stream.id && other.txHash && String(other.txHash).toLowerCase() === normalizedHash) {
      throw new ConflictError('Transaction is already bound to another stream')
    }
  }
}

function learnFromStreamOutcome(stream, disputed) {
  // Receipt verification does not yet authenticate settlement details or dispute outcomes.
  void stream
  void disputed
  return null
}

function pruneSessions() {
  return sessionStore.prune()
}

function recordIssuedTokenExpirations(sid, tokens) {
  const access = decodeToken(tokens.accessToken)
  const refresh = decodeToken(tokens.refreshToken)
  sessionStore.recordTokenExpirations(sid, access?.exp, refresh?.exp)
}

async function runSelfReview() {
  if (selfReviewInProgress) throw new ConflictError('Self-review is already in progress')
  selfReviewInProgress = true
  try {
    if (pruneSessions() > 0) markStateDirty()
    const now = nowIso()
    const ranking = learner.review(now)
    const risk = riskLearner.review(now)
    selfReview.lastRunAt = now
    selfReview.runs += 1
    selfReview.ranking = ranking
    selfReview.risk = risk
    markStateDirty()
    await flushStateSnapshot()
    return selfReview
  } finally {
    selfReviewInProgress = false
  }
}

export async function runScheduledSelfReview() {
  if (selfReviewInProgress) return
  try {
    await runSelfReview()
  } catch (error) {
    logger.error('Scheduled self-review failed', error)
  }
}

function assessEventTrust(event, reporterWallet) {
  const stream = event.streamId ? paymentStreams.get(event.streamId) : null
  if (!stream) return { trusted: false, reason: 'no_stream' }
  if (stream.chainVerification?.status !== 'confirmed') return { trusted: false, reason: 'settlement_unverified' }
  if (stream.recipientWallet !== event.wallet) return { trusted: false, reason: 'subject_not_recipient' }
  if (stream.senderWallet !== reporterWallet) return { trusted: false, reason: 'reporter_not_counterparty' }
  return { trusted: false, reason: 'settlement_details_unverified' }
}

function learnFromOutcome(event, priorEventCount) {
  if (!learningMutationEnabled() || !event.trusted) return null
  const session = event.sessionId ? matchSessions.get(event.sessionId) : null
  const record = profiles.get(event.wallet)
  const profile = record?.profile
  if (!profile) return null

  const filters = session?.filters || { domain: event.expertise[0] || null }
  const { features } = extractCandidateFeatures(profile, filters)
  const success = event.outcome === 'completed' && event.paidMinutes > 0 && event.disputed !== true
  const result = learner.observe(features, success ? 1 : 0, event.createdAt)
  return { ...result, priorEventCount }
}

function trainRankingModelFromOutcomes() {
  const totals = {}

  for (const event of reputationEvents) {
    for (const skill of safeArray(event.expertise)) {
      if (!totals[skill]) {
        totals[skill] = { completed: 0, total: 0 }
      }
      totals[skill].total += 1
      if (event.outcome === 'completed' && event.paidMinutes > 0 && event.disputed !== true) {
        totals[skill].completed += 1
      }
    }
  }

  const expertiseScores = {}
  for (const [skill, data] of Object.entries(totals)) {
    expertiseScores[skill] = Number((data.completed / data.total).toFixed(4))
  }

  rankingModel.version += 1
  rankingModel.trainedAt = nowIso()
  rankingModel.expertiseScores = expertiseScores
  rankingModel.weights = RANKING_WEIGHTS
  rankingModel.evaluation = evaluateRankingModel()
  markStateDirty()

  return {
    version: rankingModel.version,
    trainedAt: rankingModel.trainedAt,
    evidence: rankingModel.evidence,
    decisionEligible: false,
    sampleSize: reputationEvents.length,
    expertiseScores,
    evaluation: rankingModel.evaluation
  }
}

function evaluateRankingModel() {
  const totalEvents = reputationEvents.length

  if (totalEvents === 0) {
    return {
      sampleSize: 0,
      evidence: 'unverified_self_reported_outcomes',
      isHeldOut: false,
      decisionEligible: false,
      metrics: {
        completionPaidRate: 0,
        disputedRate: 0,
        repeatBookingRate: 0,
        avgPaidMinutes: 0,
        skillCoverage: 0
      }
    }
  }

  const completedPaid = reputationEvents.filter((event) => event.outcome === 'completed' && event.paidMinutes > 0 && event.disputed !== true).length
  const disputed = reputationEvents.filter((event) => event.disputed === true).length
  const repeatBookings = reputationEvents.filter((event) => event.repeatBooking === true).length
  const paidMinutes = reputationEvents.map((event) => Number(event.paidMinutes || 0))
  const avgPaidMinutes = paidMinutes.length > 0 ? Number((paidMinutes.reduce((sum, value) => sum + value, 0) / paidMinutes.length).toFixed(2)) : 0
  const expertiseSet = new Set()

  for (const event of reputationEvents) {
    for (const skill of safeArray(event.expertise)) {
      expertiseSet.add(String(skill).toLowerCase())
    }
  }

  return {
    sampleSize: totalEvents,
    evidence: 'unverified_self_reported_outcomes',
    isHeldOut: false,
    decisionEligible: false,
    metrics: {
      completionPaidRate: Number((completedPaid / totalEvents).toFixed(4)),
      disputedRate: Number((disputed / totalEvents).toFixed(4)),
      repeatBookingRate: Number((repeatBookings / totalEvents).toFixed(4)),
      avgPaidMinutes,
      skillCoverage: expertiseSet.size
    }
  }
}

function extractCandidateFeatures(profile, filters = {}) {
  const skills = safeArray(profile.expertise).map((skill) => String(skill).toLowerCase())
  const targetSkill = String(filters.domain || '').trim().toLowerCase()
  const skillMatch = targetSkill && skills.includes(targetSkill) ? 1 : 0

  const budget = Number(filters.maxBudget || 0)
  const budgetScore = budget > 0 && profile.hourlyRate ? (profile.hourlyRate <= budget ? 1 : 0) : 0.5

  const timezone = String(filters.timezone || '').toLowerCase()
  const timezoneScore = timezone && String(profile.timezone || '').toLowerCase() === timezone ? 1 : 0.5

  const language = String(filters.language || '').toLowerCase()
  const languageScore = language && safeArray(profile.languages).map((item) => String(item).toLowerCase()).includes(language) ? 1 : 0.5

  const chainPreference = String(filters.chainPreference || '').trim()
  const chainScore = chainPreference && Number(profile.chainPreference) === Number(chainPreference) ? 1 : 0.5

  const completionRate = 0.5
  const outcomeHistoryBoost = 0.5

  return {
    features: { skillMatch, budgetScore, timezoneScore, languageScore, chainScore, completionRate, outcomeHistoryBoost },
    context: { targetSkill, budget, timezone, language, chainPreference }
  }
}

function scoreDiscoveryCandidate(profile, filters = {}, { includeBreakdown = false } = {}) {
  const { features, context } = extractCandidateFeatures(profile, filters)
  const { skillMatch, budgetScore, timezoneScore, languageScore, chainScore, completionRate, outcomeHistoryBoost } = features
  const { targetSkill, budget, timezone, language, chainPreference } = context
  const weightedComponents = {
    skillMatch: skillMatch * rankingModel.weights.skillMatch,
    budgetScore: budgetScore * rankingModel.weights.budgetScore,
    timezoneScore: timezoneScore * rankingModel.weights.timezoneScore,
    languageScore: languageScore * rankingModel.weights.languageScore,
    chainScore: chainScore * rankingModel.weights.chainScore,
    completionRate: completionRate * rankingModel.weights.completionRate,
    outcomeHistoryBoost: outcomeHistoryBoost * rankingModel.weights.outcomeHistoryBoost
  }
  const weighted = Object.values(weightedComponents).reduce((sum, value) => sum + value, 0)
  const totalScore = Number((weighted * 100).toFixed(2))

  if (!includeBreakdown) {
    return totalScore
  }

  const breakdown = {
    skillMatch: Number((weightedComponents.skillMatch * 100).toFixed(2)),
    budgetFit: Number((weightedComponents.budgetScore * 100).toFixed(2)),
    timezoneFit: Number((weightedComponents.timezoneScore * 100).toFixed(2)),
    languageFit: Number((weightedComponents.languageScore * 100).toFixed(2)),
    chainFit: Number((weightedComponents.chainScore * 100).toFixed(2)),
    completionHistory: Number((weightedComponents.completionRate * 100).toFixed(2)),
    outcomeHistoryBoost: Number((weightedComponents.outcomeHistoryBoost * 100).toFixed(2))
  }

  const explanation = []
  if (targetSkill && skillMatch > 0) explanation.push('direct skill match')
  if (budget > 0 && budgetScore === 1) explanation.push('within requested budget')
  if (timezone && timezoneScore === 1) explanation.push('timezone aligned')
  if (language && languageScore === 1) explanation.push('language aligned')
  if (chainPreference && chainScore === 1) explanation.push('chain preference aligned')
  if (explanation.length === 0) explanation.push('baseline compatibility profile')

  return {
    totalScore,
    breakdown,
    explanation,
    modelVersion: rankingModel.version,
    explorationBonus: 0
  }
}

function buildConversationAssist(thread) {
  const messages = safeArray(thread?.messages)
  const text = messages.map((item) => item.text).join(' ').toLowerCase()

  const goals = []
  if (text.includes('deadline') || text.includes('deliver')) goals.push('align delivery timeline')
  if (text.includes('budget') || text.includes('rate') || text.includes('cost')) goals.push('confirm budget and pricing model')
  if (text.includes('scope') || text.includes('requirements')) goals.push('lock scope and success criteria')
  if (text.includes('risk') || text.includes('security')) goals.push('address risks and security concerns')
  if (!goals.length) goals.push('define session objective and concrete next step')

  const lastThree = messages.slice(-3).map((item) => item.text).join(' ')

  return {
    goals,
    suggestedQuestions: [
      'What is the single highest-priority outcome for this session?',
      'Which constraints can block delivery in the next 7 days?',
      'What evidence confirms this engagement is successful?'
    ],
    summary: lastThree || 'No conversation messages yet.'
  }
}

function scorePaymentRisk({ senderWallet, recipientWallet, amount, duration, chainId }) {
  const numericAmount = Number(amount)
  const numericDuration = Number(duration)
  const senderStreams = Array.from(paymentStreams.values()).filter((stream) => stream.senderWallet === senderWallet.toLowerCase())
  const medianAmount = median(senderStreams.map((stream) => Number(stream.amount)))
  const recentWindow = nowSeconds() - 3600
  const recentCount = senderStreams.filter((stream) => Number(stream.start_time) >= recentWindow).length

  const flags = []
  let riskScore = 0

  if (medianAmount > 0 && numericAmount > medianAmount * 3) {
    flags.push('amount_spike')
    riskScore += 35
  }

  if (recentCount >= 5) {
    flags.push('high_velocity')
    riskScore += 30
  }

  if (numericDuration < 300) {
    flags.push('short_duration')
    riskScore += 20
  }

  if (!chainRegistry.get(String(chainId))?.enabled) {
    flags.push('unsupported_chain')
    riskScore += 40
  }

  if (senderWallet.toLowerCase() === recipientWallet.toLowerCase()) {
    flags.push('self_payment')
    riskScore += 60
  }

  const ruleScore = Math.min(100, riskScore)
  const riskFeatures = {
    amountSpike: flags.includes('amount_spike') ? 1 : 0,
    highVelocity: flags.includes('high_velocity') ? 1 : 0,
    shortDuration: flags.includes('short_duration') ? 1 : 0,
    unsupportedChain: flags.includes('unsupported_chain') ? 1 : 0,
    selfPayment: flags.includes('self_payment') ? 1 : 0
  }
  const learnedScore = Number((riskLearner.predictLive(riskFeatures) * 100).toFixed(2))
  const learningTrust = 0
  riskScore = ruleScore

  return {
    riskScore,
    ruleScore,
    learnedScore,
    learningTrust,
    riskFeatures,
    severity: riskScore >= 70 ? 'high' : riskScore >= 40 ? 'medium' : 'low',
    flags,
    reasons: flags.length
      ? flags.map((flag) => ({
        code: flag,
        message: flag === 'amount_spike'
          ? 'Payment amount is significantly above recent median'
          : flag === 'high_velocity'
            ? 'High payment initiation velocity detected'
            : flag === 'short_duration'
              ? 'Very short stream duration may indicate misuse'
              : flag === 'unsupported_chain'
                ? 'Requested chain is not enabled for settlement'
                : 'Sender and recipient are the same wallet'
      }))
      : [{ code: 'normal_pattern', message: 'No abnormal payment risk pattern detected' }],
    recommendedAction: riskScore >= 70 ? 'block_and_manual_review' : riskScore >= 40 ? 'allow_with_confirmation' : 'allow'
  }
}

function getOrCreateUser(wallet) {
  const walletAddress = wallet.toLowerCase()
  const existing = profiles.get(walletAddress)?.user || null

  if (existing) {
    return existing
  }

  const user = {
    id: walletAddress,
    wallet_address: walletAddress,
    wallet_type: 'injected',
    ens_name: null,
    is_active: true,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString()
  }

  profiles.set(walletAddress, { user, profile: null })
  markStateDirty()
  return user
}

function calculateProfileCompleteness(profile) {
  const fields = ['name', 'bio', 'hourlyRate', 'expertise']
  const filled = fields.filter((field) => profile[field] != null && profile[field] !== '').length
  return Math.round((filled / fields.length) * 100)
}

function assertStreamAccess(stream, walletAddress, action = 'access') {
  const normalizedWallet = walletAddress.toLowerCase()

  if (stream.senderWallet !== normalizedWallet && stream.recipientWallet !== normalizedWallet) {
    throw new AuthorizationError(`Cannot ${action} this stream`)
  }
}

try {
  validateConfig()
} catch (error) {
  logger.error('Configuration validation failed', error)
  throw error
}

app.use(helmet())
app.use(cors(config.cors))
app.use(express.json({ limit: '1mb' }))
app.use(express.urlencoded({ extended: true }))
app.use(requestLogger)
app.use((req, res, next) => {
  const startedAt = Date.now()

  res.on('finish', () => {
    requestMetrics.total += 1
    if (res.statusCode >= 500) {
      requestMetrics.errors += 1
    }

    const latency = Date.now() - startedAt
    requestMetrics.latencies.push(latency)
    if (requestMetrics.latencies.length > 1000) {
      requestMetrics.latencies.shift()
    }
  })

  next()
})
app.set('trust proxy', config.server.trustProxyHops)

function authenticateToken(req, res, next) {
  const token = req.headers.authorization?.split(' ')[1]

  if (!token) {
    return next(new AuthenticationError('No token provided'))
  }

  try {
    req.user = verifyToken(token)
    if (req.user.type !== 'access') {
      throw new AuthenticationError('Access token required')
    }
    if (!sessionStore.isActive(req.user.sid)) {
      throw new AuthenticationError('Session is no longer active')
    }
    req.sessionId = req.user.sid
    req.userId = req.user.userId
    req.walletAddress = req.user.walletAddress
    req.scopes = effectiveSessionScopes(req.user.scopes, req.walletAddress)
    next()
  } catch (error) {
    next(new AuthenticationError(error.message))
  }
}

function authenticatePublicApi(req, res, next) {
  if (!config.publicApi.key) {
    return next(new AppError('Public API is not configured', 503))
  }

  const key = req.headers['x-api-key']
  if (!key || key !== config.publicApi.key) {
    return next(new AuthenticationError('Invalid API key'))
  }

  return next()
}

app.get('/health', (req, res) => {
  const reliability = computeReliabilityMetrics()
  const p95Latency = percentile(requestMetrics.latencies, 95)

  res.json({
    status: 'healthy',
    service: 'paytray-backend',
    version: '0.1.0',
    environment: config.env,
    timestamp: new Date().toISOString(),
    checks: {
      database: getDatabaseStatus(),
      livekit: config.livekit.apiKey ? 'configured' : 'missing',
      paymentsReliability: reliability.reliabilityPct,
      paymentsReliabilityEvidence: reliability.evidence,
      reflectedStreamRatioPct: reliability.reflectedStreamRatioPct,
      p95LatencyMs: p95Latency
    }
  })
})

app.get('/api/health', (req, res) => {
  const reliability = computeReliabilityMetrics()

  res.json({
    status: 'healthy',
    service: 'paytray-backend',
    version: '0.1.0',
    environment: config.env,
    timestamp: nowIso(),
    metrics: {
      reliability
    }
  })
})

app.post('/api/auth/challenge', (req, res, next) => {
  try {
    const wallet = schemas.wallet.address(req.body.wallet)
    const limitKey = `auth:challenge:${wallet}:${getClientIP(req)}`
    checkRateLimit(limitKey, config.rateLimit.tokenGenLimit, config.rateLimit.windowMs)

    const challenge = createAuthChallenge(wallet)
    requestMetrics.auth.challengesIssued += 1

    res.json({
      success: true,
      challenge: {
        id: challenge.id,
        wallet: challenge.wallet,
        nonce: challenge.nonce,
        issuedAt: challenge.issuedAt,
        expiresAt: challenge.expiresAt,
        message: challenge.message
      }
    })
  } catch (error) {
    if (error instanceof RateLimitError) {
      requestMetrics.auth.challengeRateLimited += 1
    }

    next(error)
  }
})

app.post('/api/auth/login', async (req, res, next) => {
  try {
    const { wallet, signature, challengeId, message, scopes: requestedScopes } = req.body
    const validated = validate(
      {
        wallet: schemas.wallet.address,
        signature: schemas.wallet.signature
      },
      { wallet, signature }
    )

    const loginLimitKey = `auth:login:${validated.wallet}:${getClientIP(req)}`
    checkRateLimit(loginLimitKey, config.auth.loginAttemptLimit, config.rateLimit.windowMs)

    if (typeof challengeId !== 'string' || !challengeId.trim()) {
      throw new AuthenticationError('Auth challenge is required')
    }

    if (typeof message !== 'string' || !message.trim()) {
      throw new AuthenticationError('Auth challenge message is required')
    }

    consumeAuthChallenge(challengeId, validated.wallet, message)
    const verification = verifyWalletSignature(message, validated.signature, validated.wallet)

    if (!verification.verified) {
      throw new AuthenticationError('Invalid signature')
    }

    const user = getOrCreateUser(validated.wallet)
    const defaultScopes = getDefaultScopes(user.wallet_address)
    const scopes = resolveLoginScopes(defaultScopes, requestedScopes)
    const session = sessionStore.create(user.id, user.wallet_address, scopes)
    markStateDirty()
    let tokens
    try {
      tokens = generateTokenPair(user.id, user.wallet_address, scopes, session)
      recordIssuedTokenExpirations(session.sid, tokens)
      await flushStateSnapshot()
    } catch (error) {
      sessionStore.revoke(session.sid, 'persistence_failed')
      markStateDirty()
      throw error
    }
    if (!sessionStore.isActive(session.sid)) {
      throw new AuthenticationError('Session is no longer active')
    }
    requestMetrics.auth.loginSuccess += 1

    res.json({
      success: true,
      user: {
        id: user.id,
        wallet: user.wallet_address,
        ensName: user.ens_name,
        scopes
      },
      tokens
    })
  } catch (error) {
    if (error instanceof RateLimitError) {
      requestMetrics.auth.loginRateLimited += 1
    }

    requestMetrics.auth.loginFailed += 1
    next(error)
  }
})

app.post('/api/auth/refresh', async (req, res, next) => {
  try {
    const refreshToken = req.body?.refreshToken
    if (typeof refreshToken !== 'string' || !refreshToken) {
      throw new AuthenticationError('refreshToken is required')
    }

    checkRateLimit(`auth:refresh:${getClientIP(req)}`, config.auth.loginAttemptLimit, config.rateLimit.windowMs)

    const claims = verifyToken(refreshToken)
    if (claims.type !== 'refresh' || !claims.sid || !claims.jti) {
      throw new AuthenticationError('Refresh token required')
    }

    const rotation = sessionStore.rotate(claims.sid, claims.jti)
    if (!rotation.ok && rotation.reason === 'reuse_detected') {
      markStateDirty()
      await flushStateSnapshot()
    }
    if (!rotation.ok) {
      throw new AuthenticationError(rotation.reason === 'reuse_detected'
        ? 'Refresh token reuse detected; session revoked'
        : 'Session is no longer active')
    }

    const { family } = rotation
    family.scopes = effectiveSessionScopes(family.scopes, family.wallet)
    markStateDirty()
    let tokens
    try {
      tokens = generateTokenPair(family.userId, family.wallet, family.scopes, { sid: family.sid, jti: rotation.jti })
      recordIssuedTokenExpirations(family.sid, tokens)
    } catch (error) {
      sessionStore.revoke(family.sid, 'token_issue_failed')
      markStateDirty()
      throw error
    }
    await flushStateSnapshot()
    if (!sessionStore.isActive(family.sid) || family.currentJti !== rotation.jti) {
      throw new AuthenticationError('Session is no longer active')
    }
    res.json({ success: true, tokens })
  } catch (error) {
    next(error)
  }
})

app.post('/api/auth/logout', authenticateToken, async (req, res, next) => {
  try {
    sessionStore.revoke(req.sessionId, 'logout')
    markStateDirty()
    await flushStateSnapshot()
    res.json({ success: true })
  } catch (error) {
    next(error)
  }
})

app.post('/api/auth/logout-all', authenticateToken, async (req, res, next) => {
  try {
    const revoked = sessionStore.revokeAllForWallet(req.walletAddress, 'logout_all')
    markStateDirty()
    await flushStateSnapshot()
    res.json({ success: true, revoked })
  } catch (error) {
    next(error)
  }
})

app.get('/api/auth/sessions', authenticateToken, (req, res) => {
  res.json({ success: true, currentSessionId: req.sessionId, sessions: sessionStore.listForWallet(req.walletAddress) })
})

app.get('/api/users/me', authenticateToken, (req, res, next) => {
  try {
    const user = profiles.get(req.walletAddress)?.user

    if (!user) {
      throw new NotFoundError('User')
    }

    res.json({ user, profile: profiles.get(req.walletAddress)?.profile || null })
  } catch (error) {
    next(error)
  }
})

app.post('/api/profiles', authenticateToken, (req, res, next) => {
  try {
    const validated = validate(
      {
        name: schemas.user.name,
        bio: schemas.user.bio,
        hourlyRate: schemas.user.hourlyRate,
        expertise: schemas.user.expertise
      },
      req.body
    )

    const profile = {
      wallet: req.walletAddress,
      ...validated,
      socialLinks: req.body.socialLinks || null,
      availability: req.body.availability || null,
      timezone: req.body.timezone || null,
      languages: safeArray(req.body.languages),
      chainPreference: req.body.chainPreference ? Number(req.body.chainPreference) : config.payments.settlementChainId,
      isExpert: true,
      updatedAt: new Date().toISOString(),
      completeness: calculateProfileCompleteness(validated)
    }

    const userRecord = getOrCreateUser(req.walletAddress)
    profiles.set(req.walletAddress, { user: userRecord, profile })
    markStateDirty()

    res.json({ success: true, profile, exists: true })
  } catch (error) {
    next(error)
  }
})

app.get('/api/profiles/search', (req, res, next) => {
  try {
    const query = String(req.query.q || '').trim().toLowerCase()

    if (!query) {
      throw new ValidationError('Search query is required')
    }

    const results = []

    for (const [wallet, record] of profiles.entries()) {
      if (!record.profile) continue
      const matchesName = record.profile.name?.toLowerCase().includes(query)
      const matchesExpertise = Array.isArray(record.profile.expertise) && record.profile.expertise.some((item) => item.toLowerCase().includes(query))

      if (matchesName || matchesExpertise || wallet.includes(query)) {
        results.push(record.profile)
      }
    }

    res.json({ success: true, query, count: results.length, results })
  } catch (error) {
    next(error)
  }
})

app.get('/api/profiles/experts/:expertise', (req, res) => {
  const expertise = req.params.expertise.toLowerCase()
  const experts = []

  for (const record of profiles.values()) {
    if (!record.profile?.isExpert) continue
    if (record.profile.expertise?.some((item) => item.toLowerCase() === expertise)) {
      experts.push(record.profile)
    }
  }

  res.json({ success: true, expertise, count: experts.length, experts })
})

app.get('/api/profiles/trending', (req, res, next) => {
  try {
    const limit = Number.parseInt(req.query.limit || '10', 10)

    if (!Number.isFinite(limit) || limit <= 0) {
      throw new ValidationError('Limit must be a positive integer')
    }

    const trending = Array.from(profiles.values())
      .filter((record) => Boolean(record.profile))
      .map((record) => record.profile)
      .sort((a, b) => (b.completeness || 0) - (a.completeness || 0))
      .slice(0, limit)

    res.json({ success: true, count: trending.length, profiles: trending })
  } catch (error) {
    next(error)
  }
})

app.get('/api/profiles/:wallet', (req, res, next) => {
  try {
    const wallet = schemas.wallet.address(req.params.wallet)
    const record = profiles.get(wallet)

    res.json({
      success: true,
      wallet,
      profile: record?.profile || null,
      exists: Boolean(record?.profile)
    })
  } catch (error) {
    next(error)
  }
})

app.post('/api/profiles/:wallet', authenticateToken, (req, res, next) => {
  try {
    const wallet = schemas.wallet.address(req.params.wallet)

    if (wallet !== req.walletAddress.toLowerCase()) {
      throw new AuthorizationError('Can only update your own profile')
    }

    const validated = validate(
      {
        name: schemas.user.name,
        bio: schemas.user.bio,
        hourlyRate: schemas.user.hourlyRate,
        expertise: schemas.user.expertise
      },
      req.body
    )

    const profile = {
      wallet,
      ...validated,
      socialLinks: req.body.socialLinks || null,
      availability: req.body.availability || null,
      timezone: req.body.timezone || null,
      languages: safeArray(req.body.languages),
      chainPreference: req.body.chainPreference ? Number(req.body.chainPreference) : config.payments.settlementChainId,
      isExpert: true,
      updatedAt: new Date().toISOString(),
      completeness: calculateProfileCompleteness(validated)
    }

    profiles.set(wallet, { user: getOrCreateUser(wallet), profile })
    markStateDirty()
    res.json({ success: true, profile, exists: true })
  } catch (error) {
    next(error)
  }
})

app.delete('/api/profiles/:wallet', authenticateToken, (req, res, next) => {
  try {
    const wallet = schemas.wallet.address(req.params.wallet)

    if (wallet !== req.walletAddress.toLowerCase()) {
      throw new AuthorizationError('Can only delete your own profile')
    }

    const record = profiles.get(wallet) || { user: getOrCreateUser(wallet), profile: null }
    profiles.set(wallet, { ...record, profile: null })
    markStateDirty()
    res.json({ success: true, wallet, exists: false })
  } catch (error) {
    next(error)
  }
})

app.post('/api/discovery/search', authenticateToken, (req, res, next) => {
  try {
    if (req.body.domain != null && (typeof req.body.domain !== 'string' || req.body.domain.length > 256)) {
      throw new ValidationError('Domain must be a string of at most 256 characters')
    }
    const filters = {
      domain: req.body.domain || null,
      maxBudget: req.body.maxBudget || null,
      timezone: req.body.timezone || null,
      language: req.body.language || null,
      chainPreference: req.body.chainPreference || config.payments.settlementChainId,
      availableDay: req.body.availableDay ? String(req.body.availableDay).toLowerCase() : null
    }
    const semanticScorer = filters.domain ? createSemanticSkillScorer(filters.domain) : null

    const candidates = Array.from(profiles.values())
      .map((record) => record.profile)
      .filter((profile) => Boolean(profile) && profile.wallet !== req.walletAddress)
      .filter((profile) => {
        if (!filters.availableDay) return true
        if (!profile.availability?.days?.length) return true
        return profile.availability.days.includes(filters.availableDay)
      })
      .map((profile) => {
        const ranked = scoreDiscoveryCandidate(profile, filters, { includeBreakdown: true })
        return {
          profile,
          score: ranked.totalScore,
          scoreBreakdown: ranked.breakdown,
          scoreExplanation: ranked.explanation,
          semanticMatch: semanticScorer ? semanticScorer(profile) : null,
          modelVersion: ranked.modelVersion,
          explorationBonus: ranked.explorationBonus,
          rankScore: Number((ranked.totalScore + ranked.explorationBonus).toFixed(2))
        }
      })
      .sort((a, b) => b.rankScore - a.rankScore)

    const sessionId = matchSessionIds.next()
    const session = {
      id: sessionId,
      requesterWallet: req.walletAddress,
      filters,
      candidateWallets: candidates.map((item) => item.profile.wallet),
      impressions: candidates.slice(0, 50).map((item, index) => ({ wallet: item.profile.wallet, rank: index + 1, score: item.rankScore, modelVersion: item.modelVersion })),
      createdAt: nowIso(),
      selectedWallet: null
    }

    matchSessions.set(sessionId, session)
    markStateDirty()

    res.json({
      success: true,
      matchSession: session,
      count: candidates.length,
      candidates,
      rankingModel: {
        version: rankingModel.version,
        trainedAt: rankingModel.trainedAt,
        weights: rankingModel.weights
      }
    })
  } catch (error) {
    next(error)
  }
})

app.post('/api/matches/:sessionId/select', authenticateToken, (req, res, next) => {
  try {
    const session = matchSessions.get(req.params.sessionId)
    if (!session) {
      throw new NotFoundError('Match session')
    }

    if (session.requesterWallet !== req.walletAddress) {
      throw new AuthorizationError('Cannot modify this match session')
    }

    const expertWallet = schemas.wallet.address(req.body.expertWallet)
    if (!session.candidateWallets.includes(expertWallet)) {
      throw new ValidationError('Selected expert was not in candidate set')
    }

    const contractId = contractIds.next()
    session.selectedWallet = expertWallet
    session.selectedAt = nowIso()
    matchSessions.set(session.id, session)

    const engagementContract = {
      id: contractId,
      sessionId: session.id,
      requesterWallet: req.walletAddress,
      expertWallet,
      pricingMode: req.body.pricingMode || 'hourly',
      expectedDurationMinutes: Number(req.body.expectedDurationMinutes || 60),
      cancellationPolicy: req.body.cancellationPolicy || '24h',
      status: 'draft',
      createdAt: nowIso()
    }

    engagementContracts.set(contractId, engagementContract)
    markStateDirty()

    res.json({ success: true, matchSession: session, engagementContract })
  } catch (error) {
    next(error)
  }
})

app.post('/api/matches/:sessionId/handoff', authenticateToken, async (req, res, next) => {
  try {
    const session = matchSessions.get(req.params.sessionId)

    if (!session) {
      throw new NotFoundError('Match session')
    }

    if (session.requesterWallet !== req.walletAddress) {
      throw new AuthorizationError('Cannot handoff this match session')
    }

    if (!session.selectedWallet) {
      throw new ValidationError('Select an expert before handoff')
    }

    const context = {
      objective: req.body.objective || 'intro consultation',
      budget: Number(req.body.budget || 0),
      suggestedAgenda: safeArray(req.body.suggestedAgenda),
      chainPreference: Number(req.body.chainPreference || session.filters.chainPreference || config.payments.settlementChainId)
    }

    const enqueueWebhooks = prepareWebhookDeliveries('match.handoff.created')
    const threadId = threadIds.next()
    const thread = {
      id: threadId,
      sessionId: session.id,
      participants: [session.requesterWallet, session.selectedWallet],
      context,
      messages: [],
      status: 'active',
      createdAt: nowIso()
    }

    conversationThreads.set(threadId, thread)
    markStateDirty()

    const deliveryIds = enqueueWebhooks({
      threadId: thread.id,
      sessionId: session.id,
      participants: thread.participants,
      context: thread.context,
      createdAt: thread.createdAt
    })

    await flushProducedWebhooks(deliveryIds)
    res.json({ success: true, thread, handoff: { context, sessionId: session.id } })
  } catch (error) {
    next(error)
  }
})

app.post('/api/threads/:threadId/messages', authenticateToken, (req, res, next) => {
  try {
    const thread = conversationThreads.get(req.params.threadId)

    if (!thread) {
      throw new NotFoundError('Conversation thread')
    }

    if (!thread.participants.includes(req.walletAddress)) {
      throw new AuthorizationError('Cannot post to this thread')
    }

    const text = String(req.body.text || '').trim()
    if (!text) {
      throw new ValidationError('Message text is required')
    }

    if (!Array.isArray(thread.messages)) {
      throw new AppError('Cannot allocate message ID: existing records require reconciliation', 503)
    }
    let allocator = messageIdAllocators.get(thread.messages)
    if (!allocator) {
      allocator = new ArrayIdAllocator(thread.messages, 'message')
      messageIdAllocators.set(thread.messages, allocator)
    }
    const message = {
      id: allocator.next(),
      authorWallet: req.walletAddress,
      text,
      createdAt: nowIso()
    }

    thread.messages.push(message)
    conversationThreads.set(thread.id, thread)
    markStateDirty()

    res.json({ success: true, threadId: thread.id, message })
  } catch (error) {
    next(error)
  }
})

app.get('/api/threads/:threadId', authenticateToken, (req, res, next) => {
  try {
    const thread = conversationThreads.get(req.params.threadId)

    if (!thread) {
      throw new NotFoundError('Conversation thread')
    }

    if (!thread.participants.includes(req.walletAddress)) {
      throw new AuthorizationError('Cannot view this thread')
    }

    res.json({ success: true, thread })
  } catch (error) {
    next(error)
  }
})

app.post('/api/reputation/events', authenticateToken, async (req, res, next) => {
  try {
    const wallet = schemas.wallet.address(req.body.wallet || req.walletAddress)
    const outcome = String(req.body.outcome || '').toLowerCase()

    if (!['completed', 'cancelled', 'no_show'].includes(outcome)) {
      throw new ValidationError('Outcome must be completed, cancelled, or no_show')
    }

    const enqueueWebhooks = prepareWebhookDeliveries('reputation.event.created')
    const event = {
      id: reputationEventIds.next(),
      wallet,
      sessionId: req.body.sessionId ? String(req.body.sessionId) : null,
      streamId: req.body.streamId ? String(req.body.streamId) : null,
      outcome,
      paidMinutes: Number(req.body.paidMinutes || 0),
      repeatBooking: Boolean(req.body.repeatBooking),
      disputed: Boolean(req.body.disputed),
      expertise: safeArray(req.body.expertise).map((item) => String(item).toLowerCase()),
      createdAt: nowIso()
    }

    const trust = assessEventTrust(event, req.walletAddress)
    event.trusted = trust.trusted
    event.trustReason = trust.reason
    const learning = learnFromOutcome(event, reputationEvents.length)
    reputationEvents.push(event)
    recomputeRankingEvaluation()
    markStateDirty()

    const deliveryIds = enqueueWebhooks({
      eventId: event.id,
      wallet: event.wallet,
      outcome: event.outcome,
      paidMinutes: event.paidMinutes,
      disputed: event.disputed,
      createdAt: event.createdAt
    })

    await flushProducedWebhooks(deliveryIds)
    res.json({ success: true, event, summary: buildReputationSummary(wallet), learning })
  } catch (error) {
    next(error)
  }
})

app.get('/api/reputation/:wallet', (req, res, next) => {
  try {
    const wallet = schemas.wallet.address(req.params.wallet)
    res.json({ success: true, summary: buildReputationSummary(wallet) })
  } catch (error) {
    next(error)
  }
})

app.post('/api/livekit/token', authenticateToken, (req, res, next) => {
  try {
    if (!config.livekit.apiKey || !config.livekit.apiSecret) {
      throw new AppError('LiveKit token service is not configured', 503)
    }

    const validated = validate(
      {
        roomName: schemas.livekit.roomName,
        username: schemas.livekit.username
      },
      req.body
    )

    checkRateLimit(req.walletAddress || getClientIP(req), config.rateLimit.tokenGenLimit)

    const token = generateServiceToken(
      {
        type: 'livekit_session',
        userId: req.userId,
        walletAddress: req.walletAddress,
        roomName: validated.roomName,
        username: validated.username,
        scopes: req.scopes
      },
      config.livekit.apiSecret,
      `${config.livekit.tokenTTL}s`,
      'paytray-livekit'
    )

    res.json({
      token,
      url: config.livekit.url,
      room: validated.roomName,
      identity: req.walletAddress,
      expiresIn: config.livekit.tokenTTL
    })
  } catch (error) {
    next(error)
  }
})

app.post('/api/wallet/verify', (req, res, next) => {
  try {
    const validated = validate(
      {
        wallet: schemas.wallet.address,
        signature: schemas.wallet.signature
      },
      {
        wallet: req.body.wallet,
        signature: req.body.signature
      }
    )

    const chainId = Number.parseInt(req.body.chainId || '1', 10)
    const message = String(req.body.message || '').trim()
    const challengeId = String(req.body.challengeId || '').trim()

    if (!message) {
      throw new ValidationError('Message is required')
    }

    if (message.length > 2000) {
      throw new ValidationError('Message must be 2000 characters or fewer')
    }

    if (!Number.isFinite(chainId)) {
      throw new ValidationError('Chain id must be an integer')
    }

    const supportedChainIds = getSupportedVerificationChainIds()
    if (!supportedChainIds.has(chainId)) {
      throw new ValidationError('Chain not supported')
    }

    if (!challengeId) {
      throw new AuthenticationError('Wallet verification challenge is required')
    }

    checkRateLimit(`wallet:verify:${validated.wallet}:${getClientIP(req)}`, config.auth.walletVerifyAttemptLimit, config.rateLimit.windowMs)
    consumeWalletVerifyChallenge(challengeId, validated.wallet, message, chainId)

    const verification = verifyWalletSignature(message, validated.signature, validated.wallet)
    if (!verification.verified) {
      throw new AuthenticationError('Invalid signature')
    }

    requestMetrics.walletVerification.verifySuccess += 1

    res.json({
      valid: true,
      wallet: validated.wallet,
      chainId,
      verified: true,
      signer: verification.address,
      message: verification.message
    })
  } catch (error) {
    if (error instanceof RateLimitError) {
      requestMetrics.walletVerification.verifyRateLimited += 1
    }

    requestMetrics.walletVerification.verifyFailed += 1
    next(error)
  }
})

app.post('/api/wallet/verify/challenge', (req, res, next) => {
  try {
    const wallet = schemas.wallet.address(req.body.wallet)
    const chainId = Number.parseInt(req.body.chainId || String(config.payments.settlementChainId), 10)

    if (!Number.isFinite(chainId)) {
      throw new ValidationError('Chain id must be an integer')
    }

    const supportedChainIds = getSupportedVerificationChainIds()
    if (!supportedChainIds.has(chainId)) {
      throw new ValidationError('Chain not supported')
    }

    checkRateLimit(`wallet:verify:challenge:${wallet}:${getClientIP(req)}`, config.rateLimit.tokenGenLimit, config.rateLimit.windowMs)
    const challenge = createWalletVerifyChallenge(wallet, chainId)
    requestMetrics.walletVerification.challengesIssued += 1

    res.json({
      success: true,
      challenge: {
        id: challenge.id,
        wallet: challenge.wallet,
        chainId: challenge.chainId,
        nonce: challenge.nonce,
        issuedAt: challenge.issuedAt,
        expiresAt: challenge.expiresAt,
        message: challenge.message
      }
    })
  } catch (error) {
    if (error instanceof RateLimitError) {
      requestMetrics.walletVerification.challengeRateLimited += 1
    }

    next(error)
  }
})

app.post('/api/payments/streams', authenticateToken, async (req, res, next) => {
  try {
    const chainId = Number.parseInt(req.body.chainId || String(config.payments.settlementChainId), 10)
    if (!Number.isFinite(chainId)) {
      throw new ValidationError('Chain id must be an integer')
    }

    if (!chainRegistry.get(String(chainId))?.enabled) {
      throw new ValidationError('Requested chain is not enabled')
    }

    const validated = validate(
      {
        recipient: schemas.wallet.address,
        token: schemas.payment.token,
        amount: schemas.payment.amount,
        duration: schemas.payment.duration
      },
      {
        recipient: req.body.recipientWallet,
        token: req.body.token,
        amount: req.body.amount,
        duration: req.body.duration
      }
    )

    const idempotencyKey = getIdempotencyKey(req)
    const createFingerprint = fingerprintPaymentCreateRequest(req.walletAddress, chainId, validated)

    if (idempotencyKey) {
      const existing = paymentCreateIdempotency.get(idempotencyKey)
      if (existing) {
        if (existing.ownerWallet !== req.walletAddress || existing.fingerprint !== createFingerprint) {
          throw new ConflictError('Idempotency key reuse with different payment request')
        }

        const existingStream = paymentStreams.get(existing.streamId)
        if (!existingStream) {
          throw new AppError('Idempotent stream reference is missing', 500)
        }

        await flushStateSnapshot()
        return res.json({
          success: true,
          stream: existingStream,
          uxState: existingStream.confirmationState,
          risk: existing.risk,
          idempotentReplay: true,
          idempotencyKey
        })
      }
    }

    const riskCheck = scorePaymentRisk({
      senderWallet: req.walletAddress,
      recipientWallet: validated.recipient,
      amount: validated.amount,
      duration: validated.duration,
      chainId
    })

    if (riskCheck.severity === 'high') {
      throw new AuthorizationError(`Payment blocked by risk engine: ${riskCheck.flags.join(', ')}`)
    }

    const streamId = streamIdAllocator.next()
    const stream = {
      id: streamId,
      senderWallet: req.walletAddress,
      recipientWallet: validated.recipient,
      token: validated.token,
      amount: validated.amount,
      duration: validated.duration,
      chainId,
      start_time: nowSeconds(),
      stop_time: nowSeconds() + validated.duration,
      status: 'active',
      confirmationState: 'submitted',
      submittedAt: nowIso(),
      includedAt: null,
      reflectedAt: null,
      withdrawn: 0,
      riskFeatures: riskCheck.riskFeatures,
      riskLearned: false,
      createdAt: nowIso()
    }

    paymentStreams.set(streamId, stream)

    if (idempotencyKey) {
      paymentCreateIdempotency.set(idempotencyKey, {
        ownerWallet: req.walletAddress,
        fingerprint: createFingerprint,
        streamId,
        risk: riskCheck,
        createdAt: nowIso()
      })
    }

    markStateDirty()
    await flushStateSnapshot()
    res.json({
      success: true,
      stream,
      uxState: stream.confirmationState,
      risk: riskCheck,
      idempotentReplay: false,
      idempotencyKey
    })
  } catch (error) {
    next(error)
  }
})

app.get('/api/payments/streams', authenticateToken, (req, res) => {
  const streams = Array.from(paymentStreams.values()).filter((stream) => stream.senderWallet === req.walletAddress || stream.recipientWallet === req.walletAddress)
  res.json({ success: true, count: streams.length, streams })
})

app.get('/api/payments/streams/:streamId', authenticateToken, (req, res, next) => {
  try {
    const stream = paymentStreams.get(req.params.streamId)

    if (!stream) {
      throw new NotFoundError('Stream')
    }

    assertStreamAccess(stream, req.walletAddress, 'view')

    res.json({ success: true, stream })
  } catch (error) {
    next(error)
  }
})

app.get('/api/payments/streams/:streamId/stats', authenticateToken, (req, res, next) => {
  try {
    const stream = paymentStreams.get(req.params.streamId)

    if (!stream) {
      throw new NotFoundError('Stream')
    }

    assertStreamAccess(stream, req.walletAddress, 'view')

    const streamed = calculateStreamedAmount(stream)
    if (!hasValidWithdrawn(stream)) {
      throw new AppError('Stream withdrawal state requires reconciliation', 503)
    }

    res.json({
      success: true,
      stats: {
        streamId: stream.id,
        chainId: stream.chainId,
        total: stream.amount,
        streamed,
        available: Math.max(0, streamed - stream.withdrawn),
        withdrawn: stream.withdrawn,
        progress: stream.amount > 0 ? (streamed / stream.amount) * 100 : 0,
        uxState: stream.confirmationState,
        timestamps: {
          submittedAt: stream.submittedAt,
          includedAt: stream.includedAt,
          reflectedAt: stream.reflectedAt
        }
      }
    })
  } catch (error) {
    next(error)
  }
})

app.post('/api/payments/streams/:streamId/confirm', authenticateToken, async (req, res, next) => {
  try {
    const stream = paymentStreams.get(req.params.streamId)

    if (!stream) {
      throw new NotFoundError('Stream')
    }

    assertStreamAccess(stream, req.walletAddress, 'confirm')

    const state = String(req.body.state || '').toLowerCase()
    if (!['included', 'reflected'].includes(state)) {
      throw new ValidationError('State must be included or reflected')
    }

    if (stream.confirmationState === 'reflected') {
      throw new ConflictError('Stream is already reflected')
    }

    const verification = await verifyStreamTransaction(stream, state, req.body.txHash)

    if (state === 'included') {
      if (stream.confirmationState !== 'submitted') {
        throw new ConflictError(`Cannot transition from ${stream.confirmationState} to included`)
      }

      if (verification) assertTransactionAvailable(stream, req.body.txHash)
      stream.confirmationState = 'included'
      stream.includedAt = nowIso()
      if (verification) {
        stream.txHash = String(req.body.txHash)
        stream.chainVerification = verification
      }
    }

    let deliveryIds = []
    if (state === 'reflected') {
      if (stream.confirmationState !== 'included') {
        throw new ConflictError(`Cannot transition from ${stream.confirmationState} to reflected`)
      }

      if (!stream.includedAt) {
        throw new ValidationError('Stream must be included before reflection')
      }
      if (verification) {
        const includedBlock = stream.chainVerification?.blockHash
        if (!includedBlock || !verification.blockHash ||
            includedBlock.toLowerCase() !== verification.blockHash.toLowerCase()) {
          throw new ConflictError('Transaction inclusion block missing or changed; settlement requires reconciliation')
        }
      }
      const enqueueWebhooks = prepareWebhookDeliveries('payment.stream.reflected')
      stream.confirmationState = 'reflected'
      stream.reflectedAt = nowIso()
      stream.chainVerification = verification
      if (!stream.disputeState) learnFromStreamOutcome(stream, false)

      deliveryIds = enqueueWebhooks({
        streamId: stream.id,
        senderWallet: stream.senderWallet,
        recipientWallet: stream.recipientWallet,
        amount: stream.amount,
        token: stream.token,
        chainId: stream.chainId,
        reflectedAt: stream.reflectedAt
      })
    }

    paymentStreams.set(stream.id, stream)
    markStateDirty()
    await flushProducedWebhooks(deliveryIds)
    res.json({ success: true, streamId: stream.id, uxState: stream.confirmationState })
  } catch (error) {
    next(error)
  }
})

app.post('/api/payments/streams/:streamId/withdraw', authenticateToken, async (req, res, next) => {
  try {
    const stream = paymentStreams.get(req.params.streamId)

    if (!stream) {
      throw new NotFoundError('Stream')
    }

    assertStreamAccess(stream, req.walletAddress, 'withdraw from')

    const amount = schemas.payment.amount(req.body.amount)
    const idempotencyKey = getIdempotencyKey(req)
    if (idempotencyKey) {
      const existing = paymentWithdrawIdempotency.get(idempotencyKey)
      if (existing) {
        if (existing.ownerWallet !== req.walletAddress || existing.streamId !== stream.id || existing.amount !== amount) {
          throw new ConflictError('Idempotency key reuse with different withdrawal request')
        }
        await flushStateSnapshot()
        return res.json({ success: true, streamId: stream.id, amount, idempotentReplay: true, idempotencyKey })
      }
    }
    const streamed = calculateStreamedAmount(stream)
    if (!Number.isFinite(streamed) || !hasValidWithdrawn(stream) ||
        !Number.isFinite(stream.withdrawn + amount)) {
      throw new AppError('Stream withdrawal state requires reconciliation', 503)
    }
    const available = Math.max(0, streamed - stream.withdrawn)

    if (amount > available) {
      throw new RateLimitError(`Insufficient available balance: ${available}`)
    }

    stream.withdrawn += amount
    paymentStreams.set(stream.id, stream)
    if (idempotencyKey) {
      paymentWithdrawIdempotency.set(idempotencyKey, { ownerWallet: req.walletAddress, streamId: stream.id, amount })
    }
    markStateDirty()

    await flushStateSnapshot()
    res.json({ success: true, streamId: stream.id, amount, idempotentReplay: false, idempotencyKey })
  } catch (error) {
    next(error)
  }
})

app.post('/api/payments/streams/:streamId/cancel', authenticateToken, async (req, res, next) => {
  try {
    const stream = paymentStreams.get(req.params.streamId)

    if (!stream) {
      throw new NotFoundError('Stream')
    }

    assertStreamAccess(stream, req.walletAddress, 'cancel')

    if (stream.status === 'cancelled') {
      if (hasUnknownCancellationTime(stream)) {
        throw new ConflictError('Cancellation time is unknown; stream requires reconciliation')
      }
      await flushStateSnapshot()
      return res.json({ success: true, streamId: stream.id })
    }

    stream.cancelledAtSeconds = nowSeconds()
    stream.status = 'cancelled'
    paymentStreams.set(stream.id, stream)
    markStateDirty()

    await flushStateSnapshot()
    res.json({ success: true, streamId: stream.id })
  } catch (error) {
    next(error)
  }
})

app.post('/api/calls', authenticateToken, (req, res, next) => {
  try {
    const wallet = schemas.wallet.address(req.body.recipientWallet)
    const roomName = req.body.roomName || `call-${Date.now()}`

    const call = {
      id: callIds.next(),
      callerWallet: req.walletAddress,
      recipientWallet: wallet,
      roomName,
      status: 'pending',
      createdAt: nowIso()
    }

    calls.set(call.id, call)
    markStateDirty()
    res.json({ success: true, call })
  } catch (error) {
    next(error)
  }
})

app.post('/api/contracts', authenticateToken, (req, res, next) => {
  try {
    const expertWallet = schemas.wallet.address(req.body.expertWallet)
    const pricingMode = String(req.body.pricingMode || '').toLowerCase()
    if (!['hourly', 'fixed'].includes(pricingMode)) {
      throw new ValidationError('pricingMode must be hourly or fixed')
    }

    const rate = Number(req.body.rate)
    if (!Number.isFinite(rate) || rate <= 0) {
      throw new ValidationError('rate must be a positive number')
    }

    const currency = String(req.body.currency || 'USDC').toUpperCase()
    const scope = String(req.body.scope || '').trim()
    if (!scope) {
      throw new ValidationError('scope is required')
    }

    const expectedDuration = Number(req.body.expectedDuration || 0)
    const cancellationPolicy = String(req.body.cancellationPolicy || 'none').toLowerCase()

    const contract = {
      id: contractIds.next(),
      clientWallet: req.walletAddress,
      expertWallet,
      scope,
      pricingMode,
      rate,
      currency,
      expectedDuration,
      cancellationPolicy,
      status: 'active',
      createdAt: nowIso(),
      closedAt: null,
      outcome: null,
      disputeReason: null
    }

    engagementContracts.set(contract.id, contract)
    markStateDirty()
    res.json({ success: true, contract })
  } catch (error) {
    next(error)
  }
})

app.get('/api/contracts/:id', authenticateToken, (req, res, next) => {
  try {
    const contract = engagementContracts.get(req.params.id)
    if (!contract) {
      throw new NotFoundError('Contract')
    }

    if (contract.clientWallet !== req.walletAddress && contract.expertWallet !== req.walletAddress) {
      throw new AuthorizationError('Cannot view this contract')
    }

    res.json({ success: true, contract })
  } catch (error) {
    next(error)
  }
})

app.get('/api/contracts/:id/outcome-assertions', authenticateToken, (req, res, next) => {
  try {
    const contract = engagementContracts.get(req.params.id)
    if (!contract) throw new NotFoundError('Contract')
    if (contract.clientWallet !== req.walletAddress && contract.expertWallet !== req.walletAddress) {
      throw new AuthorizationError('Cannot view outcome assertions')
    }
    res.json({ success: true, assertions: summarizeOutcomeAssertions(contract) })
  } catch (error) {
    next(error)
  }
})

app.post('/api/contracts/:id/outcome-assertions', authenticateToken, async (req, res, next) => {
  try {
    const contract = engagementContracts.get(req.params.id)
    if (!contract) throw new NotFoundError('Contract')
    if (contract.clientWallet !== req.walletAddress && contract.expertWallet !== req.walletAddress) {
      throw new AuthorizationError('Cannot assert outcome for this contract')
    }
    const created = recordOutcomeAssertion(contract, req.walletAddress, req.body.outcome, nowIso())
    if (created) markStateDirty()
    await flushStateSnapshot()
    res.json({ success: true, created, assertions: summarizeOutcomeAssertions(contract) })
  } catch (error) {
    next(error)
  }
})

app.post('/api/contracts/:id/close', authenticateToken, async (req, res, next) => {
  try {
    const contract = engagementContracts.get(req.params.id)
    if (!contract) {
      throw new NotFoundError('Contract')
    }

    if (contract.clientWallet !== req.walletAddress && contract.expertWallet !== req.walletAddress) {
      throw new AuthorizationError('Cannot close this contract')
    }

    if (contract.status !== 'active') {
      throw new ConflictError(`Cannot close a contract in status: ${contract.status}`)
    }

    const outcome = String(req.body.outcome || '').toLowerCase()
    if (!['completed', 'cancelled', 'no_show'].includes(outcome)) {
      throw new ValidationError('outcome must be completed, cancelled, or no_show')
    }

    const paidMinutes = Number(req.body.paidMinutes || 0)

    const enqueueWebhooks = prepareWebhookDeliveries('contract.closed')
    const reputationEventId = reputationEventIds.next()
    contract.status = 'closed'
    contract.outcome = outcome
    contract.closedAt = nowIso()

    const reputationEvent = {
      id: reputationEventId,
      wallet: contract.expertWallet,
      sessionId: null,
      streamId: req.body.streamId ? String(req.body.streamId) : null,
      outcome,
      paidMinutes,
      repeatBooking: Boolean(req.body.repeatBooking),
      disputed: outcome === 'no_show',
      expertise: safeArray(req.body.expertise).map((item) => String(item).toLowerCase()),
      contractId: contract.id,
      createdAt: nowIso()
    }

    reputationEvents.push(reputationEvent)
    recomputeRankingEvaluation()

    markStateDirty()

    const deliveryIds = enqueueWebhooks({
      contractId: contract.id,
      outcome,
      expertWallet: contract.expertWallet,
      clientWallet: contract.clientWallet,
      closedAt: contract.closedAt
    })

    await flushProducedWebhooks(deliveryIds)
    res.json({ success: true, contract, reputationEvent })
  } catch (error) {
    next(error)
  }
})

app.post('/api/contracts/:id/dispute', authenticateToken, async (req, res, next) => {
  try {
    const contract = engagementContracts.get(req.params.id)
    if (!contract) {
      throw new NotFoundError('Contract')
    }

    if (contract.clientWallet !== req.walletAddress && contract.expertWallet !== req.walletAddress) {
      throw new AuthorizationError('Cannot dispute this contract')
    }

    if (contract.status !== 'active') {
      throw new ConflictError(`Cannot dispute a contract in status: ${contract.status}`)
    }

    const reason = String(req.body.reason || '').trim()
    if (!reason) {
      throw new ValidationError('reason is required')
    }

    const enqueueWebhooks = prepareWebhookDeliveries('contract.disputed')
    contract.status = 'disputed'
    contract.disputeReason = reason
    markStateDirty()

    const deliveryIds = enqueueWebhooks({
      contractId: contract.id,
      reason,
      expertWallet: contract.expertWallet,
      clientWallet: contract.clientWallet,
      disputedAt: nowIso()
    })

    await flushProducedWebhooks(deliveryIds)
    res.json({ success: true, contract })
  } catch (error) {
    next(error)
  }
})

app.post('/api/trust/signals', authenticateToken, requireScopes('admin:*'), (req, res, next) => {
  try {
    const wallet = schemas.wallet.address(req.body.wallet)
    const type = String(req.body.type || '').toLowerCase()
    if (!['fraud_flag', 'dispute_record', 'verification_failure', 'manual_review'].includes(type)) {
      throw new ValidationError('type must be fraud_flag, dispute_record, verification_failure, or manual_review')
    }

    const severity = String(req.body.severity || 'medium').toLowerCase()
    if (!['low', 'medium', 'high'].includes(severity)) {
      throw new ValidationError('severity must be low, medium, or high')
    }

    const reason = String(req.body.reason || '').trim()
    if (!reason) {
      throw new ValidationError('reason is required')
    }

    const signal = {
      id: trustSignalIds.next(),
      wallet,
      type,
      severity,
      reason,
      status: 'open',
      createdBy: req.walletAddress,
      createdAt: nowIso(),
      resolvedAt: null,
      resolution: null
    }

    trustSignals.set(signal.id, signal)
    markStateDirty()
    res.json({ success: true, signal })
  } catch (error) {
    next(error)
  }
})

app.get('/api/trust/signals/:wallet', authenticateToken, (req, res, next) => {
  try {
    const wallet = schemas.wallet.address(req.params.wallet)
    const isAdmin = safeArray(req.scopes).some((scope) => hasScope([scope], 'admin:*'))

    if (!isAdmin && wallet !== req.walletAddress) {
      throw new AuthorizationError('Cannot view trust signals for another wallet')
    }

    const signals = Array.from(trustSignals.values()).filter((signal) => signal.wallet === wallet)
    res.json({ success: true, wallet, signals, count: signals.length })
  } catch (error) {
    next(error)
  }
})

app.post('/api/trust/signals/:id/resolve', authenticateToken, requireScopes('admin:*'), (req, res, next) => {
  try {
    const signal = trustSignals.get(req.params.id)
    if (!signal) {
      throw new NotFoundError('Trust signal')
    }

    if (signal.status !== 'open') {
      throw new ConflictError(`Signal is already ${signal.status}`)
    }

    const resolution = String(req.body.resolution || '').trim()
    if (!resolution) {
      throw new ValidationError('resolution is required')
    }

    signal.status = 'resolved'
    signal.resolution = resolution
    signal.resolvedAt = nowIso()
    markStateDirty()
    res.json({ success: true, signal })
  } catch (error) {
    next(error)
  }
})

// Learned models are built from unverified client-reported outcomes, so model mutation is off in production unless explicitly enabled.
function learningMutationEnabled() {
  const flag = process.env.LEARNING_MUTATION_ENABLED
  return flag === undefined ? process.env.NODE_ENV !== 'production' : flag === 'true'
}

function requireLearningMutation(req, res, next) {
  if (!learningMutationEnabled()) return next(new AuthorizationError('Learning model mutation is disabled'))
  next()
}

app.get('/api/intelligence/learning/status', authenticateToken, requireScopes('intelligence:*'), (req, res) => {
  res.json({ success: true, mode: 'experimental_only', features: FEATURES, learning: learner.status(), activeWeights: rankingModel.weights, risk: { features: RISK_FEATURES, learning: riskLearner.status() }, selfReview })
})

app.post('/api/intelligence/learning/review', authenticateToken, requireScopes('intelligence:*'), async (req, res, next) => {
  try {
    res.json({ success: true, selfReview: await runSelfReview() })
  } catch (error) {
    next(error)
  }
})

app.post('/api/intelligence/learning/rollback', authenticateToken, requireScopes('intelligence:*'), requireLearningMutation, (req, res, next) => {
  try {
    if (!learner.rollback()) {
      throw new ConflictError('No previous model version available to roll back to')
    }
    markStateDirty()
    res.json({ success: true, learning: learner.status() })
  } catch (error) {
    next(error)
  }
})

app.post('/api/intelligence/ranking/train', authenticateToken, requireScopes('intelligence:*'), requireLearningMutation, (req, res, next) => {
  try {
    const model = trainRankingModelFromOutcomes()
    res.json({ success: true, model })
  } catch (error) {
    next(error)
  }
})

app.get('/api/intelligence/ranking/model', authenticateToken, requireScopes('intelligence:*'), (req, res) => {
  res.json({ success: true, model: rankingModel, evaluation: evaluateRankingModel() })
})

app.post('/api/intelligence/ranking/evaluate', authenticateToken, requireScopes('intelligence:*'), (req, res, next) => {
  try {
    const evaluation = evaluateRankingModel()
    res.json({ success: true, evaluation })
  } catch (error) {
    next(error)
  }
})

app.post('/api/intelligence/conversations/:threadId/assist', authenticateToken, requireScopes('intelligence:*'), (req, res, next) => {
  try {
    const thread = conversationThreads.get(req.params.threadId)
    if (!thread) {
      throw new NotFoundError('Conversation thread')
    }

    if (!thread.participants.includes(req.walletAddress)) {
      throw new AuthorizationError('Cannot assist this thread')
    }

    const assistance = buildConversationAssist(thread)
    res.json({ success: true, threadId: thread.id, assistance })
  } catch (error) {
    next(error)
  }
})

app.post('/api/intelligence/conversations/:threadId/synthesize', authenticateToken, requireScopes('intelligence:*'), (req, res, next) => {
  try {
    const thread = conversationThreads.get(req.params.threadId)
    if (!thread) {
      throw new NotFoundError('Conversation thread')
    }

    if (!thread.participants.includes(req.walletAddress)) {
      throw new AuthorizationError('Cannot synthesize this thread')
    }

    const messages = safeArray(thread.messages)
    const text = messages.map((item) => String(item.text || '')).join(' ').toLowerCase()
    const wordCounts = {}
    for (const word of text.split(/\W+/).filter((word) => word.length > 4)) {
      wordCounts[word] = (wordCounts[word] || 0) + 1
    }

    const topWords = Object.entries(wordCounts)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([word]) => word)

    const keyTopics = topWords.length > 0 ? topWords : ['general']
    const actionItems = messages
      .filter((item) => /\b(todo|action|follow.?up|need|must|should|will|next step|review|send|share|complete)\b/i.test(item.text || ''))
      .map((item) => String(item.text).slice(0, 120))
      .slice(0, 5)

    const synthesis = {
      threadId: thread.id,
      participants: thread.participants,
      messageCount: messages.length,
      keyTopics,
      actionItems,
      suggestedFollowUp: messages.length > 0
        ? `Schedule follow-up with ${thread.participants.filter((w) => w !== req.walletAddress)[0] || 'participant'}`
        : 'No messages to synthesize',
      synthesizedAt: nowIso()
    }

    res.json({ success: true, synthesis })
  } catch (error) {
    next(error)
  }
})

app.post('/api/intelligence/risk/payments/score', authenticateToken, requireScopes('intelligence:*'), (req, res, next) => {
  try {
    let payload = null

    if (req.body.streamId) {
      const stream = paymentStreams.get(String(req.body.streamId))
      if (!stream) {
        throw new NotFoundError('Stream')
      }

      assertStreamAccess(stream, req.walletAddress, 'score risk for')
      payload = {
        senderWallet: stream.senderWallet,
        recipientWallet: stream.recipientWallet,
        amount: stream.amount,
        duration: stream.duration,
        chainId: stream.chainId
      }
    } else {
      const recipientWallet = schemas.wallet.address(req.body.recipientWallet)
      payload = {
        senderWallet: req.walletAddress,
        recipientWallet,
        amount: schemas.payment.amount(req.body.amount),
        duration: schemas.payment.duration(req.body.duration),
        chainId: Number.parseInt(req.body.chainId || String(config.payments.settlementChainId), 10)
      }
    }

    const score = scorePaymentRisk(payload)
    res.json({ success: true, score })
  } catch (error) {
    next(error)
  }
})

app.get('/api/ops/audit/journal/verify', authenticateToken, requireScopes('ops:*'), (req, res) => {
  res.json({ verification: auditJournal.verifyChain() })
})

app.get('/api/ops/ether/assessment', authenticateToken, requireScopes('ops:*'), (req, res) => {
  const snapshot = snapshotWriter.status()
  const operations = computeOperationalBacklogMetrics(queueJobs.values(), webhookDeliveries.values())
  const assessment = assessEtherOperations({
    snapshot: {
      dirty: snapshot.dirty,
      writing: snapshot.writing,
      lastWriteSucceeded: snapshot.lastWriteSucceeded,
      failures: snapshot.failures
    },
    queue: {
      unknown: operations.queue.unknown,
      pending: operations.queue.pending,
      processing: operations.queue.processing,
      failed: operations.queue.failed,
      dead: operations.queue.dead,
      manualReview: operations.queue.manualReview,
      invalidAttempts: operations.queue.invalidAttempts,
      exhaustedAttempts: operations.queue.exhaustedAttempts
    },
    webhooks: {
      unknown: operations.webhooks.unknown,
      pending: operations.webhooks.pending,
      processing: operations.webhooks.processing,
      failed: operations.webhooks.failed,
      dead: operations.webhooks.dead,
      producerPending: operations.webhooks.producerPending
    }
  })
  res.set('Cache-Control', 'no-store').json({
    success: true, mode: 'read_only_rules', scope: 'process_local',
    observedAt: nowIso(),
    evidence: { snapshot: { queued: snapshot.queued, lastWriteAttemptAt: snapshot.lastWriteAt } },
    assessment
  })
})

app.get('/api/ops/slo', authenticateToken, requireScopes('ops:*'), (req, res) => {
  const latencyP95 = percentile(requestMetrics.latencies, 95)
  const availability = requestMetrics.total === 0 ? 100 : Number((((requestMetrics.total - requestMetrics.errors) / requestMetrics.total) * 100).toFixed(2))
  const operations = computeOperationalBacklogMetrics(queueJobs.values(), webhookDeliveries.values())
  operations.snapshot = snapshotWriter.status()

  res.json({
    success: true,
    slo: {
      availabilityPct: availability,
      p95LatencyMs: latencyP95,
      targets: {
        availabilityPct: config.observability.availabilityTargetPct,
        p95LatencyMs: config.observability.p95LatencyTargetMs
      },
      meetsTarget: availability >= config.observability.availabilityTargetPct && latencyP95 <= config.observability.p95LatencyTargetMs,
      auth: {
        challengesIssued: requestMetrics.auth.challengesIssued,
        challengeRateLimited: requestMetrics.auth.challengeRateLimited,
        loginSuccess: requestMetrics.auth.loginSuccess,
        loginFailed: requestMetrics.auth.loginFailed,
        loginRateLimited: requestMetrics.auth.loginRateLimited
      },
      walletVerification: {
        challengesIssued: requestMetrics.walletVerification.challengesIssued,
        challengeRateLimited: requestMetrics.walletVerification.challengeRateLimited,
        verifySuccess: requestMetrics.walletVerification.verifySuccess,
        verifyFailed: requestMetrics.walletVerification.verifyFailed,
        verifyRateLimited: requestMetrics.walletVerification.verifyRateLimited
      },
      operations,
      learning: {
        rankingSamples: learner.status().samples,
        riskSamples: riskLearner.status().samples,
        rankingStale: Boolean(selfReview.ranking?.stale),
        lastSelfReviewAt: selfReview.lastRunAt
      }
    }
  })
})

app.get('/metrics', authenticateToken, requireScopes('ops:*'), (req, res) => {
  const ranking = learner.status()
  const risk = riskLearner.status()
  const operations = computeOperationalBacklogMetrics(queueJobs.values(), webhookDeliveries.values())
  const snapshot = snapshotWriter.status()
  const lines = [
    ['paytray_http_requests_total', requestMetrics.total],
    ['paytray_http_errors_total', requestMetrics.errors],
    ['paytray_http_latency_p95_ms', percentile(requestMetrics.latencies, 95)],
    ['paytray_retryable_queue_jobs', operations.retryableQueueJobs],
    ['paytray_retryable_webhook_deliveries', operations.retryableWebhookDeliveries],
    ['paytray_webhook_producer_pending', operations.webhooks.producerPending],
    ['paytray_webhook_unknown_status', operations.webhooks.unknown],
    ['paytray_queue_unknown_status', operations.queue.unknown],
    ['paytray_queue_invalid_attempts', operations.queue.invalidAttempts],
    ['paytray_queue_exhausted_attempts', operations.queue.exhaustedAttempts],
    ['paytray_snapshot_write_failures_total', snapshot.failures],
    ['paytray_snapshot_last_write_success', snapshot.lastWriteSucceeded === null ? -1 : Number(snapshot.lastWriteSucceeded)],
    ['paytray_snapshot_dirty', Number(snapshot.dirty)],
    ['paytray_snapshot_writing', Number(snapshot.writing)],
    ['paytray_ranking_model_version', ranking.version],
    ['paytray_ranking_samples', ranking.samples],
    ['paytray_ranking_live_loss', ranking.liveLoss ?? 0],
    ['paytray_ranking_shadow_loss', ranking.shadowLoss ?? 0],
    ['paytray_risk_model_version', risk.version],
    ['paytray_risk_samples', risk.samples],
    ['paytray_self_review_runs_total', selfReview.runs]
  ].map(([name, value]) => `${name} ${Number(value) || 0}`)
  res.type('text/plain; version=0.0.4').send(`${lines.join('\n')}\n`)
})

app.post('/api/ops/chains/enable', authenticateToken, requireScopes('admin:*'), (req, res, next) => {
  try {
    throw new AppError('Chain expansion is disabled pending verified settlement and reliability evidence', 503)
  } catch (error) {
    next(error)
  }
})

app.get('/api/ops/chains', authenticateToken, requireScopes('ops:*'), (req, res) => {
  res.json({ success: true, chains: Object.fromEntries(chainRegistry.entries()) })
})

app.post('/api/ops/queue/jobs', authenticateToken, requireScopes('ops:*'), async (req, res, next) => {
  try {
    const type = String(req.body.type || '').trim()
    if (!type) {
      throw new ValidationError('Job type is required')
    }

    const maxAttempts = newQueueMaxAttempts(req.body.maxAttempts)
    const id = queueJobIds.next()
    const job = {
      id,
      ownerWallet: req.walletAddress,
      type,
      payload: req.body.payload || {},
      status: 'pending',
      attempts: 0,
      maxAttempts,
      createdAt: nowIso(),
      updatedAt: nowIso()
    }
    queueJobs.set(id, job)
    markStateDirty()

    await flushStateSnapshot()
    res.json({ success: true, job })
  } catch (error) {
    next(error)
  }
})

app.post('/api/ops/queue/process', authenticateToken, requireScopes('ops:*'), async (req, res, next) => {
  try {
    const { limit, afterId } = parseBatchRequest(req.body, 'job')
    const results = []
    const isAdmin = hasScope(safeArray(req.scopes), 'admin:*')
    const page = selectNumericPage(queueJobs, 'queue jobs', {
      limit, afterId,
      eligible: (job) => ['pending', 'failed'].includes(job.status) && canManageQueueJob(job, req.walletAddress, isAdmin)
    })

    for (const job of page.records) validateQueueAttemptAvailable(job)
    for (const job of page.records) {

      job.attempts += 1
      job.updatedAt = nowIso()
      job.status = 'processing'

      try {
        if (job.type === 'reconcile_stream') {
          const stream = paymentStreams.get(String(job.payload.streamId))
          if (!stream || (!isAdmin && stream.senderWallet !== req.walletAddress && stream.recipientWallet !== req.walletAddress)) {
            throw new Error('stream_missing_or_forbidden')
          }
          const inspection = inspectStream(stream)
          if (inspection.manualReview) {
            job.status = 'manual_review'
            job.lastError = inspection.reasons.join(',')
            results.push({ id: job.id, status: job.status, error: job.lastError })
            continue
          }
          if (!inspection.consistent) {
            throw new Error(inspection.reasons.join(','))
          }
        } else {
          throw new Error('unsupported_job_type')
        }

        job.status = 'completed'
        job.lastError = null
        results.push({ id: job.id, status: job.status })
      } catch (error) {
        job.status = job.attempts >= job.maxAttempts ? 'dead' : 'failed'
        job.lastError = error.message
        results.push({ id: job.id, status: job.status, error: job.lastError })
      }
    }

    if (results.length > 0) {
      markStateDirty()
    }

    await flushStateSnapshot()
    res.json({ success: true, processed: results.length, nextCursor: page.nextCursor, results })
  } catch (error) {
    next(error)
  }
})

app.get('/api/ops/queue/jobs', authenticateToken, requireScopes('ops:*'), (req, res, next) => {
  try {
    const isAdmin = hasScope(safeArray(req.scopes), 'admin:*')
    const eligible = (job) => canManageQueueJob(job, req.walletAddress, isAdmin)
    const options = parseListPage(req.query, 'job')
    if (options) {
      const page = selectNumericPage(queueJobs, 'queue jobs', { ...options, eligible })
      return res.json({ success: true, count: page.records.length, jobs: page.records, nextCursor: page.nextCursor })
    }
    const jobs = Array.from(queueJobs.values()).filter(eligible)
    return res.json({ success: true, count: jobs.length, jobs })
  } catch (error) {
    return next(error)
  }
})

app.post('/api/ops/queue/jobs/:jobId/retry', authenticateToken, requireScopes('ops:*'), async (req, res, next) => {
  try {
    const job = queueJobs.get(String(req.params.jobId))
    if (!job) {
      throw new NotFoundError('Queue job')
    }

    const isAdmin = hasScope(safeArray(req.scopes), 'admin:*')
    if (!canManageQueueJob(job, req.walletAddress, isAdmin)) {
      throw new AuthorizationError('Cannot retry this queue job')
    }

    if (job.status === 'manual_review') {
      const stream = job.type === 'reconcile_stream' ? paymentStreams.get(String(job.payload?.streamId)) : null
      if (!stream || (!isAdmin && stream.senderWallet !== req.walletAddress && stream.recipientWallet !== req.walletAddress) ||
          inspectStream(stream).manualReview) {
        throw new ConflictError('Job still requires manual review')
      }
    } else if (!['failed', 'dead'].includes(job.status)) {
      throw new ConflictError(`Queue job in ${job.status} state cannot be retried`)
    }

    validateQueueAttempts(job)
    job.status = 'pending'
    job.attempts = 0
    job.lastError = null
    job.updatedAt = nowIso()
    queueJobs.set(job.id, job)
    markStateDirty()

    await flushStateSnapshot()
    res.json({ success: true, job })
  } catch (error) {
    next(error)
  }
})

function parseBatchRequest(body, kind) {
  const limit = body.limit == null ? 25 : body.limit
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new ValidationError('limit must be an integer between 1 and 100')
  }
  const cursor = body.cursor
  if (cursor != null && (typeof cursor !== 'string' || !/^[1-9]\d*$/.test(cursor) || !Number.isSafeInteger(Number(cursor)))) {
    throw new ValidationError(`cursor must be a positive ${kind} ID string`)
  }
  return { limit, afterId: cursor == null ? 0 : Number(cursor) }
}

function parseListPage(query, kind) {
  if (query.limit === undefined && query.cursor === undefined) return null
  let limit
  if (query.limit !== undefined) {
    if (typeof query.limit !== 'string' || !/^[1-9]\d*$/.test(query.limit)) {
      throw new ValidationError('limit must be an integer between 1 and 100')
    }
    limit = Number(query.limit)
  }
  return parseBatchRequest({ limit, cursor: query.cursor }, kind)
}

app.post('/api/ops/reconciliation/run', authenticateToken, requireScopes('ops:*'), async (req, res, next) => {
  try {
    const { limit, afterId } = parseBatchRequest(req.body, 'stream')
    const isAdmin = hasScope(safeArray(req.scopes), 'admin:*')
    const report = []
    const changes = []
    const page = selectNumericPage(paymentStreams, 'streams', {
      limit, afterId,
      eligible: (stream) => isAdmin || stream.senderWallet === req.walletAddress || stream.recipientWallet === req.walletAddress
    })
    const pageIds = new Set(page.records.map((stream) => stream.id))
    const openJobs = new Map()
    for (const job of queueJobs.values()) {
      if (job.ownerWallet == null && job.type === 'reconcile_stream' && job.status !== 'completed' && job.payload?.streamId != null) {
        const streamId = String(job.payload.streamId)
        if (pageIds.has(streamId) && !openJobs.has(streamId)) openJobs.set(streamId, job)
      }
    }
    for (const stream of page.records) {
      const status = inspectStream(stream)
      report.push(status)
      const existing = openJobs.get(String(stream.id))
      changes.push({ stream, status, existing })
    }

    const ids = queueJobIds.reserve(changes.filter(({ status, existing }) => !status.consistent && !existing).length)
    let idIndex = 0
    for (const { stream, status, existing } of changes) {
      if (!status.consistent) {
        if (!existing) {
          const jobId = ids[idIndex++]
          queueJobs.set(jobId, {
            id: jobId, ownerWallet: null, type: 'reconcile_stream',
            payload: { streamId: stream.id }, status: status.manualReview ? 'manual_review' : 'pending',
            attempts: 0, maxAttempts: 3, lastError: status.reasons.join(','),
            createdAt: nowIso(), updatedAt: nowIso()
          })
          markStateDirty()
        } else {
          let nextStatus = existing.status
          let lastError = status.reasons.join(',')
          if (status.manualReview) {
            nextStatus = 'manual_review'
          } else if (existing.status === 'manual_review') {
            if (!hasValidQueueAttempts(existing)) {
              lastError = 'invalid_queue_attempts'
            } else {
              nextStatus = existing.attempts < existing.maxAttempts ? 'pending' : 'dead'
            }
          }
          if (existing.status !== nextStatus || existing.lastError !== lastError) {
            existing.status = nextStatus
            existing.lastError = lastError
            existing.updatedAt = nowIso()
            markStateDirty()
          }
        }
      } else if (existing) {
        existing.status = 'completed'
        existing.lastError = null
        existing.updatedAt = nowIso()
        markStateDirty()
      }
    }

    const inconsistent = report.filter((item) => item.consistent === false).length
    await flushStateSnapshot()
    res.json({ success: true, total: report.length, inconsistent, nextCursor: page.nextCursor, report })
  } catch (error) {
    next(error)
  }
})

app.post('/api/extensions/hooks', authenticateToken, requireScopes('extensions:*'), async (req, res, next) => {
  try {
    const event = String(req.body.event || '').trim()
    if (!event) {
      throw new ValidationError('Event is required')
    }

    const callbackUrl = validateOptionalUrl(req.body.callbackUrl, 'callbackUrl')
    if (!callbackUrl) {
      throw new ValidationError('callbackUrl is required')
    }

    // Keep the quota check and insertion synchronous, before any snapshot flush can yield.
    let matching = 0
    let ownerMatching = 0
    for (const hook of webhookHookIndex.candidates(event)) {
      if (hook.deletedAt || hook.event !== event) continue
      if (++matching >= config.webhooks.maxFanoutPerEvent) {
        throw new AppError(`Webhook fan-out limit reached for ${event}`, 503)
      }
      if (typeof hook.ownerWallet === 'string' && hook.ownerWallet.toLowerCase() === req.walletAddress.toLowerCase() &&
          ++ownerMatching >= config.webhooks.maxHooksPerOwnerPerEvent) {
        throw new AppError(`Webhook owner limit reached for ${event}`, 503)
      }
    }

    const id = extensionHookIds.next()
    const hook = {
      id,
      ownerWallet: req.walletAddress,
      event,
      callbackUrl,
      createdAt: nowIso()
    }
    extensionHooks.set(id, hook)
    webhookHookIndex.add(hook)
    markStateDirty()

    await flushStateSnapshot()
    res.json({ success: true, hook })
  } catch (error) {
    next(error)
  }
})

app.post('/api/ops/webhooks/process', authenticateToken, requireScopes('ops:*'), async (req, res, next) => {
  try {
    const dryRun = req.body.dryRun !== false
    const limit = req.body.limit == null ? 25 : req.body.limit
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new ValidationError('limit must be an integer between 1 and 100')
    }
    const cursor = req.body.cursor
    if (cursor != null && (typeof cursor !== 'string' || !/^[1-9]\d*$/.test(cursor) || !Number.isSafeInteger(Number(cursor)))) {
      throw new ValidationError('cursor must be a positive delivery ID string')
    }
    const isAdmin = hasScope(safeArray(req.scopes), 'admin:*')
    const { results, nextCursor } = await processWebhookDeliveries({
      dryRun, limit, afterId: cursor == null ? 0 : Number(cursor),
      canProcessDelivery: (delivery) => isAdmin || getDeliveryOwnerWallet(delivery) === req.walletAddress
    })
    res.json({ success: true, dryRun, processed: results.filter((result) => result.status !== 'blocked').length, blocked: results.filter((result) => result.status === 'blocked').length, nextCursor, results })
  } catch (error) {
    next(error)
  }
})

app.post('/api/ops/webhooks/deliveries/:deliveryId/retry', authenticateToken, requireScopes('ops:*'), async (req, res, next) => {
  try {
    const delivery = webhookDeliveries.get(String(req.params.deliveryId))
    if (!delivery) {
      throw new NotFoundError('Webhook delivery')
    }

    const isAdmin = hasScope(safeArray(req.scopes), 'admin:*')
    if (!isAdmin && getDeliveryOwnerWallet(delivery) !== req.walletAddress) {
      throw new AuthorizationError('Cannot retry this webhook delivery')
    }

    if (activeWebhookDeliveries.has(delivery.id)) {
      throw new ConflictError('Webhook delivery is still being processed')
    }

    if (!['failed', 'dead'].includes(delivery.status)) {
      throw new ConflictError(`Webhook delivery in ${delivery.status} state cannot be retried`)
    }

    activeWebhookDeliveries.add(delivery.id)
    const previous = {
      status: delivery.status, attempts: delivery.attempts,
      lastError: delivery.lastError, updatedAt: delivery.updatedAt
    }
    try {
      delivery.status = 'pending'
      delivery.attempts = 0
      delivery.lastError = null
      delivery.updatedAt = nowIso()
      markStateDirty()
      try {
        await flushStateSnapshot()
      } catch (error) {
        Object.assign(delivery, previous)
        markStateDirty()
        throw error
      }
      res.json({ success: true, delivery })
    } finally {
      activeWebhookDeliveries.delete(delivery.id)
    }
  } catch (error) {
    next(error)
  }
})

app.get('/api/ops/webhooks/deliveries', authenticateToken, requireScopes('ops:*'), (req, res, next) => {
  try {
    const isAdmin = hasScope(safeArray(req.scopes), 'admin:*')
    const eligible = (delivery) => isAdmin || getDeliveryOwnerWallet(delivery) === req.walletAddress
    const options = parseListPage(req.query, 'delivery')
    if (options) {
      const page = selectNumericPage(webhookDeliveries, 'webhook deliveries', { ...options, eligible })
      return res.json({ success: true, count: page.records.length, deliveries: page.records, nextCursor: page.nextCursor })
    }
    const deliveries = Array.from(webhookDeliveries.values()).filter(eligible)
    return res.json({ success: true, count: deliveries.length, deliveries })
  } catch (error) {
    return next(error)
  }
})

app.post('/api/ops/state/persist', authenticateToken, requireScopes('ops:*'), async (req, res, next) => {
  try {
    const persisted = await flushStateSnapshot(true)
    res.json({ success: true, persisted, path: config.state.filePath })
  } catch (error) {
    next(error)
  }
})

app.get('/api/extensions/hooks', authenticateToken, requireScopes('extensions:*'), (req, res, next) => {
  try {
    const eligible = (hook) => !hook.deletedAt && typeof hook.ownerWallet === 'string' &&
      hook.ownerWallet.toLowerCase() === req.walletAddress.toLowerCase()
    const options = parseListPage(req.query, 'hook')
    if (options) {
      const page = selectNumericPage(extensionHooks, 'extension hooks', { ...options, eligible })
      return res.json({ success: true, count: page.records.length, hooks: page.records, nextCursor: page.nextCursor })
    }
    const hooks = Array.from(extensionHooks.values()).filter(eligible)
    return res.json({ success: true, count: hooks.length, hooks })
  } catch (error) {
    return next(error)
  }
})

app.delete('/api/extensions/hooks/:hookId', authenticateToken, requireScopes('extensions:*'), async (req, res, next) => {
  try {
    const hook = extensionHooks.get(req.params.hookId)
    if (!hook || typeof hook.ownerWallet !== 'string' ||
        hook.ownerWallet.toLowerCase() !== req.walletAddress.toLowerCase()) throw new NotFoundError('Webhook hook')
    if (!hook.deletedAt) {
      webhookHookIndex.remove(hook)
      hook.deletedAt = nowIso()
      markStateDirty()
    }
    await flushStateSnapshot()
    res.json({ success: true })
  } catch (error) {
    next(error)
  }
})

// ── Ledger ──────────────────────────────────────────────────────────────────

app.get('/api/ledger/:wallet', authenticateToken, (req, res, next) => {
  try {
    const wallet = schemas.wallet.address(req.params.wallet)
    const isAdmin = hasScope(safeArray(req.scopes), 'admin:*')
    if (!isAdmin && wallet !== req.walletAddress) {
      throw new AuthorizationError('Cannot view ledger for another wallet')
    }
    const entries = Array.from(offchainLedger.values()).filter((e) => e.wallet === wallet.toLowerCase())
    res.json({ success: true, wallet, entries, count: entries.length })
  } catch (error) {
    next(error)
  }
})

app.post('/api/ops/ledger/reconcile', authenticateToken, requireScopes('admin:*'), (req, res, next) => {
  next(new AppError('Ledger reconciliation is disabled pending accounting and settlement verification', 503))
})

// ── Payment Disputes ─────────────────────────────────────────────────────────

app.post('/api/payments/streams/:streamId/dispute', authenticateToken, async (req, res, next) => {
  try {
    const stream = paymentStreams.get(req.params.streamId)
    if (!stream) {
      throw new NotFoundError('Stream')
    }

    assertStreamAccess(stream, req.walletAddress, 'dispute')

    if (stream.disputeState) {
      throw new ConflictError('Stream already has an open dispute')
    }

    const reason = String(req.body.reason || '').trim()
    if (!reason) {
      throw new ValidationError('reason is required')
    }

    const signalId = trustSignalIds.next()
    stream.disputeState = {
      status: 'open',
      reason,
      raisedBy: req.walletAddress,
      raisedAt: nowIso(),
      resolvedAt: null,
      resolution: null
    }

    learnFromStreamOutcome(stream, true)

    const counterparty = req.walletAddress === stream.senderWallet ? stream.recipientWallet : stream.senderWallet
    trustSignals.set(signalId, {
      id: signalId,
      wallet: counterparty,
      type: 'dispute_record',
      severity: 'medium',
      reason: `Payment stream ${stream.id} disputed: ${reason}`,
      status: 'open',
      createdBy: req.walletAddress,
      createdAt: nowIso(),
      resolvedAt: null,
      resolution: null
    })

    markStateDirty()
    await flushStateSnapshot()
    res.json({ success: true, stream, disputeState: stream.disputeState })
  } catch (error) {
    next(error)
  }
})

app.post('/api/payments/streams/:streamId/dispute/resolve', authenticateToken, requireScopes('admin:*'), async (req, res, next) => {
  try {
    const stream = paymentStreams.get(req.params.streamId)
    if (!stream) {
      throw new NotFoundError('Stream')
    }

    if (!stream.disputeState || stream.disputeState.status !== 'open') {
      throw new ConflictError('No open dispute on this stream')
    }

    const resolution = String(req.body.resolution || '').trim()
    if (!resolution) {
      throw new ValidationError('resolution is required')
    }

    const outcome = String(req.body.outcome || 'resolved').toLowerCase()
    if (!['resolved', 'upheld', 'dismissed'].includes(outcome)) {
      throw new ValidationError('outcome must be resolved, upheld, or dismissed')
    }

    stream.disputeState.status = outcome
    stream.disputeState.resolution = resolution
    stream.disputeState.resolvedAt = nowIso()
    markStateDirty()
    await flushStateSnapshot()
    res.json({ success: true, stream, disputeState: stream.disputeState })
  } catch (error) {
    next(error)
  }
})

// ── Expert Availability ───────────────────────────────────────────────────────

app.put('/api/profiles/:wallet/availability', authenticateToken, (req, res, next) => {
  try {
    const wallet = schemas.wallet.address(req.params.wallet)
    if (wallet !== req.walletAddress) {
      throw new AuthorizationError('Can only update your own availability')
    }

    const record = profiles.get(wallet)
    if (!record) {
      throw new NotFoundError('Profile')
    }

    const VALID_DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']
    const days = safeArray(req.body.days).map((d) => String(d).toLowerCase())
    for (const day of days) {
      if (!VALID_DAYS.includes(day)) {
        throw new ValidationError(`Invalid day: ${day}. Must be one of: ${VALID_DAYS.join(', ')}`)
      }
    }

    const hoursStart = Math.trunc(Number(req.body.hoursStart ?? 9))
    const hoursEnd = Math.trunc(Number(req.body.hoursEnd ?? 17))
    if (hoursStart < 0 || hoursStart > 23) {
      throw new ValidationError('hoursStart must be 0-23')
    }
    if (hoursEnd < 1 || hoursEnd > 24) {
      throw new ValidationError('hoursEnd must be 1-24')
    }
    if (hoursEnd <= hoursStart) {
      throw new ValidationError('hoursEnd must be after hoursStart')
    }

    record.profile.availability = {
      days,
      hoursStart,
      hoursEnd,
      timezone: record.profile.timezone || 'UTC',
      updatedAt: nowIso()
    }

    profiles.set(wallet, record)
    markStateDirty()
    res.json({ success: true, availability: record.profile.availability })
  } catch (error) {
    next(error)
  }
})

// ── Identity Linking ──────────────────────────────────────────────────────────

const VALID_IDENTITY_PLATFORMS = ['ens', 'github', 'twitter', 'linkedin', 'farcaster']

app.post('/api/identity/link', authenticateToken, async (req, res, next) => {
  try {
    const platform = String(req.body.platform || '').toLowerCase()
    if (!VALID_IDENTITY_PLATFORMS.includes(platform)) {
      throw new ValidationError(`platform must be one of: ${VALID_IDENTITY_PLATFORMS.join(', ')}`)
    }

    const handle = String(req.body.handle || '').trim()
    if (!handle) {
      throw new ValidationError('handle is required')
    }
    if (handle.length > 100) {
      throw new ValidationError('handle must be 100 characters or fewer')
    }

    const duplicate = Array.from(identityLinks.values()).find(
      (l) => l.wallet === req.walletAddress && l.platform === platform
    )
    if (duplicate) {
      throw new ConflictError(`${platform} identity already linked`)
    }

    const link = {
      id: identityLinkIds.next(),
      wallet: req.walletAddress,
      platform,
      handle,
      createdAt: nowIso()
    }

    identityLinks.set(link.id, link)
    markStateDirty()
    await flushStateSnapshot()
    res.json({ success: true, link })
  } catch (error) {
    next(error)
  }
})

app.get('/api/identity/:wallet', (req, res, next) => {
  try {
    const wallet = schemas.wallet.address(req.params.wallet)
    const links = Array.from(identityLinks.values()).filter((l) => l.wallet === wallet)
    res.json({ success: true, wallet, links, count: links.length })
  } catch (error) {
    next(error)
  }
})

app.delete('/api/identity/:id', authenticateToken, async (req, res, next) => {
  try {
    const link = identityLinks.get(req.params.id)
    if (!link) {
      throw new NotFoundError('Identity link')
    }
    if (link.wallet !== req.walletAddress) {
      throw new AuthorizationError('Cannot remove another wallet\'s identity link')
    }
    identityLinkIds.initialize()
    identityLinks.delete(req.params.id)
    markStateDirty()
    await flushStateSnapshot()
    res.json({ success: true, removed: req.params.id })
  } catch (error) {
    next(error)
  }
})

// ── Session Artifacts ─────────────────────────────────────────────────────────

const VALID_ARTIFACT_TYPES = ['note', 'summary', 'action_item', 'file_link', 'code_snippet']

app.post('/api/sessions/artifacts', authenticateToken, (req, res, next) => {
  try {
    const threadId = String(req.body.threadId || '').trim()
    if (!threadId) {
      throw new ValidationError('threadId is required')
    }

    const thread = conversationThreads.get(threadId)
    if (!thread) {
      throw new NotFoundError('Conversation thread')
    }
    if (!thread.participants.includes(req.walletAddress)) {
      throw new AuthorizationError('Cannot create artifact for this thread')
    }

    const type = String(req.body.type || '').toLowerCase()
    if (!VALID_ARTIFACT_TYPES.includes(type)) {
      throw new ValidationError(`type must be one of: ${VALID_ARTIFACT_TYPES.join(', ')}`)
    }

    const content = String(req.body.content || '').trim()
    if (!content) {
      throw new ValidationError('content is required')
    }
    if (content.length > 4000) {
      throw new ValidationError('content must be 4000 characters or fewer')
    }

    const artifact = {
      id: artifactIds.next(),
      threadId,
      authorWallet: req.walletAddress,
      type,
      content,
      createdAt: nowIso()
    }

    sessionArtifacts.set(artifact.id, artifact)
    markStateDirty()
    res.json({ success: true, artifact })
  } catch (error) {
    next(error)
  }
})

app.get('/api/sessions/:threadId/artifacts', authenticateToken, (req, res, next) => {
  try {
    const thread = conversationThreads.get(req.params.threadId)
    if (!thread) {
      throw new NotFoundError('Conversation thread')
    }
    if (!thread.participants.includes(req.walletAddress)) {
      throw new AuthorizationError('Cannot view artifacts for this thread')
    }

    const artifacts = Array.from(sessionArtifacts.values())
      .filter((a) => a.threadId === req.params.threadId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))

    res.json({ success: true, threadId: req.params.threadId, artifacts, count: artifacts.length })
  } catch (error) {
    next(error)
  }
})

app.get('/api/public/experts', authenticatePublicApi, (req, res) => {
  const expertiseFilter = String(req.query.expertise || '').toLowerCase()
  const experts = Array.from(profiles.values())
    .map((record) => record.profile)
    .filter((profile) => {
      if (!profile) return false
      if (!expertiseFilter) return true
      return safeArray(profile.expertise).map((item) => String(item).toLowerCase()).includes(expertiseFilter)
    })
    .map((profile) => ({
      wallet: profile.wallet,
      name: profile.name,
      hourlyRate: profile.hourlyRate,
      expertise: profile.expertise,
      completeness: profile.completeness
    }))

  res.json({ success: true, count: experts.length, experts })
})

app.get('/api/public/payments/streams/:streamId', authenticatePublicApi, (req, res, next) => {
  try {
    const stream = paymentStreams.get(req.params.streamId)
    if (!stream) {
      throw new NotFoundError('Stream')
    }

    res.json({
      success: true,
      stream: {
        id: stream.id,
        chainId: stream.chainId,
        amount: stream.amount,
        token: stream.token,
        status: stream.status,
        confirmationState: stream.confirmationState,
        submittedAt: stream.submittedAt,
        includedAt: stream.includedAt,
        reflectedAt: stream.reflectedAt
      }
    })
  } catch (error) {
    next(error)
  }
})

app.use((req, res) => {
  res.status(404).json({ error: 'Endpoint not found', path: req.path, method: req.method })
})

app.use(errorLogger)
app.use((error, req, res, next) => {
  if (res.headersSent) {
    return next(error)
  }

  if (error instanceof AppError) {
    return res.status(error.statusCode).json(error.toJSON())
  }

  logger.error(`${req.method} ${req.url}`, error)
  res.status(500).json({
    error: config.isDev ? error.message : 'Internal server error'
  })
})

let server = null
let stateLock = null

export async function startServer() {
  if (config.state.exclusiveLock) stateLock = await acquireStateLock(config.state.filePath)
  try {
    const snapshot = await loadStateSnapshot(config.state.filePath, {
      requireExisting: config.state.requireExisting,
      requireV2: config.state.requireV2,
      validateRecordIds: config.state.validateRecordIds
    })
    restoreState(snapshot)

    if (!chainVerifier && config.chain.rpcUrl) {
      chainVerifier = new ChainVerifier(new JsonRpcProvider(config.chain.rpcUrl), { minConfirmations: config.chain.minConfirmations })
    }

    await initializeDatabase().catch((error) => {
      logger.error('Database initialization failed', error)
      throw error
    })

    const reviewInterval = config.learning.reviewIntervalMs
    if (!reviewTimer && reviewInterval > 0) {
      reviewTimer = setInterval(runScheduledSelfReview, reviewInterval)
      reviewTimer.unref()
    }

    if (!stateFlushTimer) {
      const scheduledFlush = createScheduledFlush(
        () => flushStateSnapshot(false),
        (error) => logger.error('State snapshot flush failed', error)
      )
      stateFlushTimer = setInterval(scheduledFlush, config.state.flushIntervalMs)
    }

    await new Promise((resolve, reject) => {
      server = app.listen(config.server.port, config.server.host, () => {
        server.removeListener('error', reject)
        logger.info('PayTray backend skeleton started', {
          host: config.server.host,
          port: server.address().port,
          environment: config.env
        })
        resolve()
      })
      server.once('error', reject)
    })
  } catch (error) {
    if (stateFlushTimer) clearInterval(stateFlushTimer)
    if (reviewTimer) clearInterval(reviewTimer)
    stateFlushTimer = null
    reviewTimer = null
    try {
      await closeDatabase()
    } catch (closeError) {
      throw new AggregateError([error, closeError], 'Startup failed and database cleanup failed; state lock retained')
    }
    if (stateLock) {
      try {
        await stateLock.release()
        stateLock = null
      } catch (releaseError) {
        throw new AggregateError([error, releaseError], 'Startup failed and state lock release failed')
      }
    }
    throw error
  }
}

let shutdownPromise = null
function shutdown() {
  if (!server) return
  if (shutdownPromise) return shutdownPromise
  if (stateFlushTimer) clearInterval(stateFlushTimer)
  if (reviewTimer) clearInterval(reviewTimer)
  stateFlushTimer = null
  reviewTimer = null
  shutdownPromise = (async () => {
    let failed = false
    try {
      await new Promise((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve())
        server.closeIdleConnections()
      })
    } catch (error) {
      failed = true
      logger.error('HTTP server shutdown failed', error)
    }
    try {
      await flushStateSnapshot(true)
    } catch (error) {
      failed = true
      logger.error('Final state snapshot flush failed', error)
    }
    try {
      await closeDatabase()
    } catch (error) {
      failed = true
      logger.error('Database shutdown failed', error)
    }
    if (stateLock && !failed) {
      try {
        await stateLock.release()
        stateLock = null
      } catch (error) {
        failed = true
        logger.error('State lock release failed', error)
      }
    }
    process.exitCode = failed ? 1 : 0
  })()
  return shutdownPromise
}

process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)

if (import.meta.url === `file://${process.argv[1]}`) {
  startServer().catch((error) => {
    logger.error('Startup failed', error)
    process.exit(1)
  })
}

export default app
