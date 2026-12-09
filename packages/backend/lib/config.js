import { parseWebhookOrigin } from './webhookPolicy.js'
import { createWebhookNetworkPolicy } from './webhookNetwork.js'
import { MAX_ID_RESERVATION } from './streamIds.js'

function positiveIntegerEnv(name, fallback) {
  const raw = process.env[name] ?? String(fallback)
  return /^\d+$/.test(raw) ? Number(raw) : NaN
}

export const config = {
  env: process.env.NODE_ENV || 'development',
  isDev: process.env.NODE_ENV !== 'production',
  isProd: process.env.NODE_ENV === 'production',
  server: {
    host: process.env.HOST || '0.0.0.0',
    port: Number.parseInt(process.env.PORT || '3001', 10),
    trustProxyHops: Number(process.env.TRUST_PROXY_HOPS || '0')
  },
  database: {
    url: process.env.DATABASE_URL || null,
    pool: {
      min: Number.parseInt(process.env.DB_POOL_MIN || '1', 10),
      max: Number.parseInt(process.env.DB_POOL_MAX || '5', 10),
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 2000
    }
  },
  livekit: {
    apiKey: process.env.LIVEKIT_API_KEY || null,
    apiSecret: process.env.LIVEKIT_API_SECRET || null,
    url: process.env.LIVEKIT_URL || 'http://localhost:7880',
    tokenTTL: Number.parseInt(process.env.LIVEKIT_TOKEN_TTL || '86400', 10)
  },
  jwt: {
    secret: process.env.JWT_SECRET || null,
    accessTokenTTL: process.env.JWT_ACCESS_TTL || '15m',
    refreshTokenTTL: process.env.JWT_REFRESH_TTL || '7d'
  },
  auth: {
    challengeMaxPending: Number(process.env.AUTH_CHALLENGE_MAX_PENDING ?? '10000'),
    adminWallets: (process.env.ADMIN_WALLETS || '')
      .split(',')
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean),
    challengeTTLSeconds: positiveIntegerEnv('AUTH_CHALLENGE_TTL_SECONDS', 300),
    loginAttemptLimit: positiveIntegerEnv('AUTH_LOGIN_ATTEMPT_LIMIT', 20),
    walletVerifyChallengeTTLSeconds: positiveIntegerEnv('WALLET_VERIFY_CHALLENGE_TTL_SECONDS', 300),
    walletVerifyAttemptLimit: positiveIntegerEnv('WALLET_VERIFY_ATTEMPT_LIMIT', 20)
  },
  cors: {
    origin: (process.env.CORS_ORIGINS || 'http://localhost:3000,http://localhost:5173').split(','),
    credentials: true
  },
  rateLimit: {
    windowMs: positiveIntegerEnv('RATE_LIMIT_WINDOW', 60000),
    max: positiveIntegerEnv('RATE_LIMIT_MAX', 100),
    tokenGenLimit: positiveIntegerEnv('TOKEN_GEN_LIMIT', 10)
  },
  payments: {
    settlementChainId: Number.parseInt(process.env.SETTLEMENT_CHAIN_ID || '8453', 10),
    reliabilityTargetPct: Number.parseInt(process.env.RELIABILITY_TARGET_PCT || '99', 10),
    reliabilityMinSamples: Number.parseInt(process.env.RELIABILITY_MIN_SAMPLES || '3', 10)
  },
  chain: {
    rpcUrl: process.env.CHAIN_RPC_URL || null,
    minConfirmations: Number(process.env.CHAIN_MIN_CONFIRMATIONS || '3'),
    requireVerification: process.env.CHAIN_REQUIRE_VERIFICATION === 'true'
  },
  learning: {
    reviewIntervalMs: positiveIntegerEnv('LEARNING_REVIEW_INTERVAL_MS', 3600000)
  },
  publicApi: {
    key: process.env.PUBLIC_API_KEY || null
  },
  state: {
    filePath: process.env.STATE_FILE_PATH || '.data/runtime-state.json',
    flushIntervalMs: positiveIntegerEnv('STATE_FLUSH_INTERVAL_MS', 5000),
    requireExisting: process.env.STATE_REQUIRE_EXISTING === 'true',
    exclusiveLock: process.env.STATE_EXCLUSIVE_LOCK === 'true',
    requireV2: process.env.STATE_REQUIRE_SNAPSHOT_V2 === 'true',
    validateRecordIds: process.env.STATE_VALIDATE_RECORD_IDS === 'true'
  },
  webhooks: {
    timeoutMs: positiveIntegerEnv('WEBHOOK_TIMEOUT_MS', 2500),
    maxAttempts: Number.parseInt(process.env.WEBHOOK_MAX_ATTEMPTS || '3', 10),
    maxFanoutPerEvent: /^\d+$/.test(process.env.WEBHOOK_MAX_FANOUT_PER_EVENT ?? '100')
      ? Number(process.env.WEBHOOK_MAX_FANOUT_PER_EVENT ?? '100')
      : NaN,
    maxHooksPerOwnerPerEvent: /^\d+$/.test(process.env.WEBHOOK_MAX_HOOKS_PER_OWNER_PER_EVENT ?? '10')
      ? Number(process.env.WEBHOOK_MAX_HOOKS_PER_OWNER_PER_EVENT ?? '10')
      : NaN,
    signingSecret: process.env.WEBHOOK_SIGNING_SECRET || null,
    allowedOrigins: (process.env.WEBHOOK_ALLOWED_ORIGINS || '').split(',').map((item) => item.trim()).filter(Boolean),
    allowedIPv4Cidrs: process.env.WEBHOOK_ALLOWED_IPV4_CIDRS ?? null
  },
  observability: {
    availabilityTargetPct: Number.parseInt(process.env.SLO_AVAILABILITY_TARGET || '99', 10),
    p95LatencyTargetMs: Number.parseInt(process.env.SLO_P95_LATENCY_TARGET_MS || '800', 10)
  },
  logging: {
    level: process.env.LOG_LEVEL || 'info',
    format: process.env.LOG_FORMAT || 'json'
  }
}

export function validateConfig() {
  const errors = []

  for (const [name, value, max] of [
    ['RATE_LIMIT_WINDOW', config.rateLimit.windowMs, 2147483647],
    ['RATE_LIMIT_MAX', config.rateLimit.max, Number.MAX_SAFE_INTEGER],
    ['TOKEN_GEN_LIMIT', config.rateLimit.tokenGenLimit, Number.MAX_SAFE_INTEGER],
    ['AUTH_LOGIN_ATTEMPT_LIMIT', config.auth.loginAttemptLimit, Number.MAX_SAFE_INTEGER],
    ['WALLET_VERIFY_ATTEMPT_LIMIT', config.auth.walletVerifyAttemptLimit, Number.MAX_SAFE_INTEGER],
    ['AUTH_CHALLENGE_TTL_SECONDS', config.auth.challengeTTLSeconds, 2147483],
    ['WALLET_VERIFY_CHALLENGE_TTL_SECONDS', config.auth.walletVerifyChallengeTTLSeconds, 2147483],
    ['STATE_FLUSH_INTERVAL_MS', config.state.flushIntervalMs, 2147483647],
    ['WEBHOOK_TIMEOUT_MS', config.webhooks.timeoutMs, 2147483647]
  ]) {
    if (!Number.isSafeInteger(value) || value < 1 || value > max) {
      errors.push(`${name} must be an integer between 1 and ${max}`)
    }
  }

  if (!Number.isSafeInteger(config.learning.reviewIntervalMs) ||
      config.learning.reviewIntervalMs < 0 || config.learning.reviewIntervalMs > 2147483647) {
    errors.push('LEARNING_REVIEW_INTERVAL_MS must be an integer between 0 and 2147483647')
  }

  if (!Number.isSafeInteger(config.auth.challengeMaxPending) || config.auth.challengeMaxPending < 1 ||
      config.auth.challengeMaxPending > 10000) {
    errors.push('AUTH_CHALLENGE_MAX_PENDING must be an integer between 1 and 10000')
  }

  if (!Number.isSafeInteger(config.webhooks.maxFanoutPerEvent) || config.webhooks.maxFanoutPerEvent < 1 ||
      config.webhooks.maxFanoutPerEvent > MAX_ID_RESERVATION) {
    errors.push(`WEBHOOK_MAX_FANOUT_PER_EVENT must be an integer between 1 and ${MAX_ID_RESERVATION}`)
  }

  if (!Number.isSafeInteger(config.webhooks.maxHooksPerOwnerPerEvent) || config.webhooks.maxHooksPerOwnerPerEvent < 1 ||
      config.webhooks.maxHooksPerOwnerPerEvent > MAX_ID_RESERVATION) {
    errors.push(`WEBHOOK_MAX_HOOKS_PER_OWNER_PER_EVENT must be an integer between 1 and ${MAX_ID_RESERVATION}`)
  }

  if (process.env.STATE_REQUIRE_EXISTING !== undefined &&
      !['true', 'false'].includes(process.env.STATE_REQUIRE_EXISTING)) {
    errors.push('STATE_REQUIRE_EXISTING must be true or false')
  }

  if (process.env.STATE_EXCLUSIVE_LOCK !== undefined &&
      !['true', 'false'].includes(process.env.STATE_EXCLUSIVE_LOCK)) {
    errors.push('STATE_EXCLUSIVE_LOCK must be true or false')
  }

  if (process.env.CHAIN_REQUIRE_VERIFICATION !== undefined &&
      !['true', 'false'].includes(process.env.CHAIN_REQUIRE_VERIFICATION)) {
    errors.push('CHAIN_REQUIRE_VERIFICATION must be true or false')
  }

  for (const name of ['STATE_REQUIRE_SNAPSHOT_V2', 'STATE_VALIDATE_RECORD_IDS']) {
    if (process.env[name] !== undefined && !['true', 'false'].includes(process.env[name])) {
      errors.push(`${name} must be true or false`)
    }
  }

  if (!Number.isSafeInteger(config.server.trustProxyHops) || config.server.trustProxyHops < 0) {
    errors.push('TRUST_PROXY_HOPS must be a non-negative integer')
  }

  try {
    config.webhooks.allowedOrigins = config.webhooks.allowedOrigins.map(parseWebhookOrigin)
  } catch (error) {
    errors.push(`WEBHOOK_ALLOWED_ORIGINS: ${error.message}`)
  }

  try {
    createWebhookNetworkPolicy(config.webhooks.allowedIPv4Cidrs)
  } catch (error) {
    errors.push(`WEBHOOK_ALLOWED_IPV4_CIDRS: ${error.message}`)
  }

  if (!config.jwt.secret) {
    if (config.isProd) {
      errors.push('JWT_SECRET is required in production')
    } else {
      config.jwt.secret = 'dev-secret-key-minimum-32-characters-long'
    }
  }

  if (config.isProd && !config.database.url) {
    errors.push('DATABASE_URL is required in production')
  }

  if (errors.length > 0) {
    throw new Error(errors.join('; '))
  }

  return true
}

export default config
