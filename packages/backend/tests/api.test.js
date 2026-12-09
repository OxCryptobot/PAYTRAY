import { describe, it, expect, vi } from 'vitest'
import request from 'supertest'
import { Wallet } from 'ethers'
import fs from 'fs/promises'
import path from 'path'
import { randomUUID } from 'crypto'
import http from 'http'
import dns from 'node:dns'
import undici from 'undici'
import config from '../lib/config.js'
import { rateLimitMap } from '../lib/security.js'
import { generateTokenPair } from '../lib/security.js'
import { ChainVerifier } from '../lib/chainVerifier.js'
import app, { setChainVerifier } from '../server.js'

async function createChallenge(walletAddress) {
  const response = await request(app).post('/api/auth/challenge').send({
    wallet: walletAddress
  })

  expect(response.status).toBe(200)
  expect(response.body.success).toBe(true)
  expect(response.body.challenge.id).toBeDefined()

  return response.body.challenge
}

async function loginWallet(wallet, options = {}) {
  const challenge = await createChallenge(wallet.address)
  const signature = await wallet.signMessage(challenge.message)
  const payload = {
    wallet: wallet.address,
    signature,
    challengeId: challenge.id,
    message: challenge.message
  }

  if (options.scopes) {
    payload.scopes = options.scopes
  }

  const response = await request(app).post('/api/auth/login').send(payload)

  expect(response.status).toBe(200)
  return response.body.tokens.accessToken
}

async function loginTokens(wallet) {
  const challenge = await createChallenge(wallet.address)
  const signature = await wallet.signMessage(challenge.message)
  const response = await request(app).post('/api/auth/login').send({
    wallet: wallet.address,
    signature,
    challengeId: challenge.id,
    message: challenge.message
  })
  expect(response.status).toBe(200)
  return response.body.tokens
}

async function createWalletVerifyChallenge(walletAddress, chainId = 8453) {
  const response = await request(app).post('/api/wallet/verify/challenge').send({
    wallet: walletAddress,
    chainId
  })

  expect(response.status).toBe(200)
  expect(response.body.success).toBe(true)
  expect(response.body.challenge.id).toBeDefined()

  return response.body.challenge
}

describe('PayTray backend skeleton', () => {
  it('disables model mutations by default in production while preserving model reads and evaluation', async () => {
    const previousNodeEnv = process.env.NODE_ENV
    const previousMutationFlag = process.env.LEARNING_MUTATION_ENABLED
    const token = await loginWallet(Wallet.createRandom())
    process.env.NODE_ENV = 'production'
    delete process.env.LEARNING_MUTATION_ENABLED

    try {
      for (const path of ['/api/intelligence/ranking/train', '/api/intelligence/learning/rollback']) {
        const response = await request(app)
          .post(path)
          .set('Authorization', `Bearer ${token}`)
          .send({})
        expect(response.status).toBe(403)
      }

      expect((await request(app)
        .get('/api/intelligence/learning/status')
        .set('Authorization', `Bearer ${token}`)).status).toBe(200)
      expect((await request(app)
        .get('/api/intelligence/ranking/model')
        .set('Authorization', `Bearer ${token}`)).status).toBe(200)
      expect((await request(app)
        .post('/api/intelligence/ranking/evaluate')
        .set('Authorization', `Bearer ${token}`)
        .send({})).status).toBe(200)
    } finally {
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = previousNodeEnv
      if (previousMutationFlag === undefined) delete process.env.LEARNING_MUTATION_ENABLED
      else process.env.LEARNING_MUTATION_ENABLED = previousMutationFlag
    }
  })

  it('returns health status', async () => {
    const response = await request(app).get('/health')

    expect(response.status).toBe(200)
    expect(response.body.status).toBe('healthy')
    expect(response.body.service).toBe('paytray-backend')
    expect(response.body.checks.database).toBe('unconfigured')
  })

  it('does not trust client-supplied IP headers without a configured proxy', async () => {
    const originalTrust = app.get('trust proxy')
    const originalLimit = config.rateLimit.tokenGenLimit
    app.set('trust proxy', 0)
    config.rateLimit.tokenGenLimit = 2
    rateLimitMap.clear()
    try {
      const wallet = Wallet.createRandom()
      for (let i = 1; i <= 3; i += 1) {
        const response = await request(app)
          .post('/api/auth/challenge')
          .set('X-Forwarded-For', `192.0.2.${i}`)
          .set('X-Client-IP', `198.51.100.${i}`)
          .send({ wallet: wallet.address })
        expect(response.status).toBe(i < 3 ? 200 : 429)
      }
    } finally {
      app.set('trust proxy', originalTrust)
      config.rateLimit.tokenGenLimit = originalLimit
      rateLimitMap.clear()
    }
  })

  it('uses the trusted proxy hop rather than a spoofed leftmost address', async () => {
    const originalTrust = app.get('trust proxy')
    const originalLimit = config.rateLimit.tokenGenLimit
    app.set('trust proxy', 1)
    config.rateLimit.tokenGenLimit = 2
    rateLimitMap.clear()
    try {
      const wallet = Wallet.createRandom()
      for (let i = 1; i <= 3; i += 1) {
        const response = await request(app)
          .post('/api/auth/challenge')
          .set('X-Forwarded-For', `192.0.2.${i}, 198.51.100.10`)
          .send({ wallet: wallet.address })
        expect(response.status).toBe(i < 3 ? 200 : 429)
      }
    } finally {
      app.set('trust proxy', originalTrust)
      config.rateLimit.tokenGenLimit = originalLimit
      rateLimitMap.clear()
    }
  })

  it('rejects invalid wallet signatures at login', async () => {
    const challengeResponse = await request(app).post('/api/auth/challenge').send({
      wallet: '0x742d35Cc6634C0532925a3b844Bc9e7595f42bE0'
    })
    expect(challengeResponse.status).toBe(200)

    const response = await request(app)
      .post('/api/auth/login')
      .send({
        wallet: '0x742d35Cc6634C0532925a3b844Bc9e7595f42bE0',
        signature: '0x1234',
        challengeId: challengeResponse.body.challenge.id,
        message: challengeResponse.body.challenge.message
      })

    expect(response.status).toBe(401)
  })

  it('rejects replayed auth challenges', async () => {
    const wallet = new Wallet('0xe30fcaee69dd76f6ca7b2852f31f24a3912666bcf9b178ddfd4896f4187fbe4c')
    const challenge = await createChallenge(wallet.address)
    const signature = await wallet.signMessage(challenge.message)

    const firstLogin = await request(app).post('/api/auth/login').send({
      wallet: wallet.address,
      signature,
      challengeId: challenge.id,
      message: challenge.message
    })

    expect(firstLogin.status).toBe(200)

    const replayLogin = await request(app).post('/api/auth/login').send({
      wallet: wallet.address,
      signature,
      challengeId: challenge.id,
      message: challenge.message
    })

    expect(replayLogin.status).toBe(401)
  })

  it('issues least-privilege access token when requested scopes are provided', async () => {
    const wallet = new Wallet('0xa6db1f969c30188939ee7f95da89a5fd1a5fd004b0a2bdba9f7bcf0ab6141f6f')
    const challenge = await createChallenge(wallet.address)
    const signature = await wallet.signMessage(challenge.message)

    const loginResponse = await request(app).post('/api/auth/login').send({
      wallet: wallet.address,
      signature,
      challengeId: challenge.id,
      message: challenge.message,
      scopes: ['profile:*']
    })

    expect(loginResponse.status).toBe(200)
    expect(loginResponse.body.user.scopes).toEqual(['profile:*'])

    const opsResponse = await request(app)
      .get('/api/ops/slo')
      .set('Authorization', `Bearer ${loginResponse.body.tokens.accessToken}`)

    expect(opsResponse.status).toBe(403)
    expect(opsResponse.body.error).toContain('Missing required scopes')
  })

  it('allows intelligence-scoped tokens for intelligence routes and blocks ops routes', async () => {
    const wallet = new Wallet('0x8bb2cd804c6eea453f0f79fd4e276ca5a69481cf6be1dd3ee0835d3088c9f612')
    const challenge = await createChallenge(wallet.address)
    const signature = await wallet.signMessage(challenge.message)

    const loginResponse = await request(app).post('/api/auth/login').send({
      wallet: wallet.address,
      signature,
      challengeId: challenge.id,
      message: challenge.message,
      scopes: ['intelligence:*']
    })

    expect(loginResponse.status).toBe(200)
    expect(loginResponse.body.user.scopes).toEqual(['intelligence:*'])

    const trainResponse = await request(app)
      .post('/api/intelligence/ranking/train')
      .set('Authorization', `Bearer ${loginResponse.body.tokens.accessToken}`)
      .send({})

    expect(trainResponse.status).toBe(200)
    expect(trainResponse.body.success).toBe(true)

    const opsResponse = await request(app)
      .get('/api/ops/slo')
      .set('Authorization', `Bearer ${loginResponse.body.tokens.accessToken}`)

    expect(opsResponse.status).toBe(403)
    expect(opsResponse.body.error).toContain('Missing required scopes')
  })

  it('blocks profile-only scoped tokens from intelligence routes', async () => {
    const wallet = new Wallet('0xfe2d7f5e8c9c3cc95ad4e8fd1696a4450476e98ea3146f987be01bfd563ef6cf')
    const challenge = await createChallenge(wallet.address)
    const signature = await wallet.signMessage(challenge.message)

    const loginResponse = await request(app).post('/api/auth/login').send({
      wallet: wallet.address,
      signature,
      challengeId: challenge.id,
      message: challenge.message,
      scopes: ['profile:*']
    })

    expect(loginResponse.status).toBe(200)

    const trainResponse = await request(app)
      .post('/api/intelligence/ranking/train')
      .set('Authorization', `Bearer ${loginResponse.body.tokens.accessToken}`)
      .send({})

    expect(trainResponse.status).toBe(403)
    expect(trainResponse.body.error).toContain('Missing required scopes')
  })

  it('rejects login scope escalation beyond wallet default scopes', async () => {
    const wallet = new Wallet('0x53d17d09c406910ae8d44b215268feca45de0f6e102e66595c22d14ee4ec504d')
    const challenge = await createChallenge(wallet.address)
    const signature = await wallet.signMessage(challenge.message)

    const loginResponse = await request(app).post('/api/auth/login').send({
      wallet: wallet.address,
      signature,
      challengeId: challenge.id,
      message: challenge.message,
      scopes: ['admin:*']
    })

    expect(loginResponse.status).toBe(403)
    expect(loginResponse.body.error).toContain('Requested scope is not allowed')
  })

  it('rejects malformed requested scopes payloads during login', async () => {
    const wallet = new Wallet('0xa5d8dd9cff638e6ea4faa333f9f7ed26b82d266bf35ec5c38d2924b97fd11783')
    const invalidScopePayloads = [
      'profile:*',
      [],
      ['profile:*', ''],
      ['profile:*', 42]
    ]

    for (const scopes of invalidScopePayloads) {
      const challenge = await createChallenge(wallet.address)
      const signature = await wallet.signMessage(challenge.message)
      const loginResponse = await request(app).post('/api/auth/login').send({
        wallet: wallet.address,
        signature,
        challengeId: challenge.id,
        message: challenge.message,
        scopes
      })

      expect(loginResponse.status).toBe(400)
    }
  })

  it('rejects expired auth challenges', async () => {
    const wallet = new Wallet('0x82ef4188ca4d2dc6a9af4a8f97bb7c6d402ec9e0a5b98018fb33985a8de6bf98')
    const originalTTL = config.auth.challengeTTLSeconds

    try {
      config.auth.challengeTTLSeconds = -1
      const challenge = await createChallenge(wallet.address)
      const signature = await wallet.signMessage(challenge.message)

      const loginResponse = await request(app).post('/api/auth/login').send({
        wallet: wallet.address,
        signature,
        challengeId: challenge.id,
        message: challenge.message
      })

      expect(loginResponse.status).toBe(401)
    } finally {
      config.auth.challengeTTLSeconds = originalTTL
    }
  })

  it('rate limits repeated auth challenge requests', async () => {
    const wallet = new Wallet('0x2dc9535f9e16fd6ea2ce9e53e5d1ee097dbb6f709580fce39387c190f74b9131')
    const originalLimit = config.rateLimit.tokenGenLimit

    try {
      config.rateLimit.tokenGenLimit = 1
      rateLimitMap.clear()

      const firstResponse = await request(app).post('/api/auth/challenge').send({
        wallet: wallet.address
      })

      expect(firstResponse.status).toBe(200)

      const secondResponse = await request(app).post('/api/auth/challenge').send({
        wallet: wallet.address
      })

      expect(secondResponse.status).toBe(429)
    } finally {
      config.rateLimit.tokenGenLimit = originalLimit
      rateLimitMap.clear()
    }
  })

  it('rate limits repeated auth login attempts', async () => {
    const wallet = new Wallet('0x9b4db8b8341f8e7f730a31f9656e5f6cf0a8a0c75c2b9113ed0fbb47b4a8fca9')
    const originalLimit = config.auth.loginAttemptLimit

    try {
      config.auth.loginAttemptLimit = 1
      rateLimitMap.clear()

      const firstChallenge = await createChallenge(wallet.address)
      const firstSignature = await wallet.signMessage(firstChallenge.message)

      const firstLogin = await request(app).post('/api/auth/login').send({
        wallet: wallet.address,
        signature: firstSignature,
        challengeId: firstChallenge.id,
        message: firstChallenge.message
      })

      expect(firstLogin.status).toBe(200)

      const secondChallenge = await createChallenge(wallet.address)
      const secondSignature = await wallet.signMessage(secondChallenge.message)

      const secondLogin = await request(app).post('/api/auth/login').send({
        wallet: wallet.address,
        signature: secondSignature,
        challengeId: secondChallenge.id,
        message: secondChallenge.message
      })

      expect(secondLogin.status).toBe(429)
    } finally {
      config.auth.loginAttemptLimit = originalLimit
      rateLimitMap.clear()
    }
  })

  it('returns explicit degraded state when livekit token service is unconfigured', async () => {
    const wallet = new Wallet('0x4da4d0325dfef9ce2a53a8e5f4ed970f7c7e20c4d9afdbec8d244f2d5c491027')
    const token = await loginWallet(wallet)
    const originalApiKey = config.livekit.apiKey
    const originalApiSecret = config.livekit.apiSecret

    try {
      config.livekit.apiKey = null
      config.livekit.apiSecret = null

      const response = await request(app)
        .post('/api/livekit/token')
        .set('Authorization', `Bearer ${token}`)
        .send({ roomName: 'phaseb-room', username: 'planner' })

      expect(response.status).toBe(503)
      expect(response.body.error).toBe('LiveKit token service is not configured')
    } finally {
      config.livekit.apiKey = originalApiKey
      config.livekit.apiSecret = originalApiSecret
    }
  })

  it('issues livekit session token when service is configured', async () => {
    const wallet = new Wallet('0x49fba95fbeb2f9044f7bf3e823206fcaefda4e1747f60d182f57af7fce2fd0af')
    const authToken = await loginWallet(wallet)
    const originalApiKey = config.livekit.apiKey
    const originalApiSecret = config.livekit.apiSecret

    try {
      config.livekit.apiKey = 'dev-livekit-key'
      config.livekit.apiSecret = 'dev-livekit-secret'

      const response = await request(app)
        .post('/api/livekit/token')
        .set('Authorization', `Bearer ${authToken}`)
        .send({ roomName: 'phaseb-room', username: 'planner' })

      expect(response.status).toBe(200)
      expect(typeof response.body.token).toBe('string')
      expect(response.body.token).not.toBe(authToken)
      expect(response.body.room).toBe('phaseb-room')
      expect(response.body.identity).toBe(wallet.address.toLowerCase())
    } finally {
      config.livekit.apiKey = originalApiKey
      config.livekit.apiSecret = originalApiSecret
    }
  })

  it('verifies wallet ownership with signed message on supported chain', async () => {
    const wallet = new Wallet('0x8ef6fdcff63f330083f31fc3a6fc76437c5fbf58cb8f2ecf332db7378158f42f')
    const challenge = await createWalletVerifyChallenge(wallet.address, 8453)
    const signature = await wallet.signMessage(challenge.message)

    const response = await request(app).post('/api/wallet/verify').send({
      wallet: wallet.address,
      signature,
      challengeId: challenge.id,
      message: challenge.message,
      chainId: 8453
    })

    expect(response.status).toBe(200)
    expect(response.body.verified).toBe(true)
    expect(response.body.wallet).toBe(wallet.address.toLowerCase())
    expect(response.body.chainId).toBe(8453)
  })

  it('rejects wallet verification without challenge', async () => {
    const wallet = new Wallet('0xdd070a88d977f39f0572c0f4a77185159cb2f43ef4a64c0f906f32e56d335f7a')
    const message = 'PayTray wallet verification payload'
    const signature = await wallet.signMessage(message)

    const response = await request(app).post('/api/wallet/verify').send({
      wallet: wallet.address,
      signature,
      message,
      chainId: 8453
    })

    expect(response.status).toBe(401)
    expect(response.body.error).toBe('Wallet verification challenge is required')
  })

  it('rejects replayed wallet verification challenges', async () => {
    const wallet = new Wallet('0xd4de6f8f429ef8f8aeff31d3f56bece57d7eec1b6f38f80cddd5d5ce18f5d472')
    const challenge = await createWalletVerifyChallenge(wallet.address, 8453)
    const signature = await wallet.signMessage(challenge.message)

    const firstResponse = await request(app).post('/api/wallet/verify').send({
      wallet: wallet.address,
      signature,
      challengeId: challenge.id,
      message: challenge.message,
      chainId: 8453
    })

    expect(firstResponse.status).toBe(200)

    const replayResponse = await request(app).post('/api/wallet/verify').send({
      wallet: wallet.address,
      signature,
      challengeId: challenge.id,
      message: challenge.message,
      chainId: 8453
    })

    expect(replayResponse.status).toBe(401)
    expect(replayResponse.body.error).toBe('Wallet verification challenge is invalid or expired')
  })

  it('rejects wallet verification challenge on unsupported chain', async () => {
    const wallet = new Wallet('0x1be31a94361a391bbafb2a4ccd704f57dc04d4bb4d273ca1894300e6e8eb0311')
    const response = await request(app).post('/api/wallet/verify/challenge').send({
      wallet: wallet.address,
      chainId: 137
    })

    expect(response.status).toBe(400)
    expect(response.body.error).toBe('Chain not supported')
  })

  it('restricts payment stream access to participating wallets', async () => {
    const sender = new Wallet('0x59c6995e998f97a5a0044966f094538e4c7c9c5a1c1e8f2a4d4e0f3f1f3a7c5d')
    const recipient = new Wallet('0x8b3a350cf5c34c9194ca3a545d79f8d8b8d3d1e8e8d0b6d2e6a0d3d4c2d1e9f3')
    const outsider = new Wallet('0x5de4111afa1a4bca0b1d5f0b5b2f1b0d4c3a2e1f0f9e8d7c6b5a4a3a2b1c0d0e')
    const senderToken = await loginWallet(sender)
    const outsiderToken = await loginWallet(outsider)

    const createResponse = await request(app)
      .post('/api/payments/streams')
      .set('Authorization', `Bearer ${senderToken}`)
      .send({
        recipientWallet: recipient.address,
        token: 'USDC',
        amount: 12.5,
        duration: 3600
      })

    expect(createResponse.status).toBe(200)
    expect(createResponse.body.success).toBe(true)

    const streamId = createResponse.body.stream.id

    const forbiddenResponse = await request(app)
      .get(`/api/payments/streams/${streamId}/stats`)
      .set('Authorization', `Bearer ${outsiderToken}`)

    expect(forbiddenResponse.status).toBe(403)
  })

  it('freezes cancelled stream accrual and does not extend it on repeat cancellation', async () => {
    const sender = Wallet.createRandom()
    const recipient = Wallet.createRandom()
    const senderToken = await loginWallet(sender)
    const recipientToken = await loginWallet(recipient)
    const outsiderToken = await loginWallet(Wallet.createRandom())
    const created = await request(app).post('/api/payments/streams').set('Authorization', `Bearer ${senderToken}`)
      .send({ recipientWallet: recipient.address, token: 'USDC', amount: 10, duration: 100 })
    expect(created.status).toBe(200)
    const streamId = created.body.stream.id
    const start = created.body.stream.start_time
    let time = (start + 25) * 1000
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => time)
    const call = (token, endpoint) => request(app).post(`/api/payments/streams/${streamId}/${endpoint}`)
      .set('Authorization', `Bearer ${token}`)
    try {
      expect((await call(outsiderToken, 'cancel').send({})).status).toBe(403)
      expect((await call(senderToken, 'cancel').send({})).status).toBe(200)
      time = (start + 75) * 1000
      expect((await call(recipientToken, 'cancel').send({})).status).toBe(200)
      const stats = await request(app).get(`/api/payments/streams/${streamId}/stats`).set('Authorization', `Bearer ${recipientToken}`)
      expect(stats.body.stats.streamed).toBe(2.5)
      expect(stats.body.stats.available).toBe(2.5)
      expect((await call(recipientToken, 'withdraw').send({ amount: 2 })).status).toBe(200)
      expect((await call(recipientToken, 'withdraw').send({ amount: 1 })).status).toBe(429)
      const stream = await request(app).get(`/api/payments/streams/${streamId}`).set('Authorization', `Bearer ${senderToken}`)
      expect(stream.body.stream.cancelledAtSeconds).toBe(start + 25)
    } finally {
      clock.mockRestore()
    }
  })

  it('does not acknowledge cancellation until its cutoff is saved, including on retry', async () => {
    const sender = Wallet.createRandom()
    const token = await loginWallet(sender)
    const created = await request(app).post('/api/payments/streams').set('Authorization', `Bearer ${token}`)
      .send({ recipientWallet: Wallet.createRandom().address, token: 'USDC', amount: 10, duration: 3600 })
    expect(created.status).toBe(200)
    const dir = await fs.mkdtemp('/tmp/paytray-cancel-')
    const originalPath = config.state.filePath
    config.state.filePath = `${dir}/state.json`
    const renameSpy = vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('cancellation save failed'))
    try {
      const cancel = () => request(app).post(`/api/payments/streams/${created.body.stream.id}/cancel`)
        .set('Authorization', `Bearer ${token}`).send({})
      expect((await cancel()).status).toBe(500)
      const afterFailure = await request(app).get(`/api/payments/streams/${created.body.stream.id}`)
        .set('Authorization', `Bearer ${token}`)
      expect(afterFailure.body.stream.status).toBe('cancelled')
      expect((await cancel()).status).toBe(200)
      const snapshot = JSON.parse(await fs.readFile(config.state.filePath, 'utf8'))
      const saved = snapshot.paymentStreams.find(([id]) => id === created.body.stream.id)[1]
      expect(saved).toMatchObject({ status: 'cancelled', cancelledAtSeconds: afterFailure.body.stream.cancelledAtSeconds })
    } finally {
      renameSpy.mockRestore()
      config.state.filePath = originalPath
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('retries a keyed prototype withdrawal after a snapshot write failure without applying it twice', async () => {
    const sender = Wallet.createRandom()
    const token = await loginWallet(sender)
    const created = await request(app).post('/api/payments/streams').set('Authorization', `Bearer ${token}`)
      .send({ recipientWallet: Wallet.createRandom().address, token: 'USDC', amount: 10, duration: 100 })
    expect(created.status).toBe(200)
    const streamId = created.body.stream.id
    const clock = vi.spyOn(Date, 'now').mockReturnValue((created.body.stream.stop_time + 1) * 1000)
    const dir = await fs.mkdtemp('/tmp/paytray-withdraw-failure-')
    const originalPath = config.state.filePath
    config.state.filePath = `${dir}/state.json`
    const renameSpy = vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('withdrawal save failed'))
    const withdraw = (amount) => request(app).post(`/api/payments/streams/${streamId}/withdraw`)
      .set('Authorization', `Bearer ${token}`).set('x-idempotency-key', 'failed-withdrawal').send({ amount })
    try {
      expect((await withdraw(2)).status).toBe(500)
      const replay = await withdraw(2)
      expect(replay.status).toBe(200)
      expect(replay.body.idempotentReplay).toBe(true)
      expect((await withdraw(3)).status).toBe(409)
      const snapshot = JSON.parse(await fs.readFile(config.state.filePath, 'utf8'))
      expect(snapshot.paymentStreams.find(([id]) => id === streamId)[1].withdrawn).toBe(2)
      expect(snapshot.paymentWithdrawIdempotency.find(([key]) => key === 'failed-withdrawal')[1].amount).toBe(2)
    } finally {
      renameSpy.mockRestore()
      clock.mockRestore()
      config.state.filePath = originalPath
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('returns explicit validation error when profile search query is missing', async () => {
    const response = await request(app).get('/api/profiles/search')

    expect(response.status).toBe(400)
    expect(response.body.error).toBe('Search query is required')
  })

  it('supports profile search route without being shadowed by wallet route', async () => {
    const expert = new Wallet('0x2f4b6ce95f2f1c9de2814e65f540fdf7c0f59a2f7649fd763987791dc3f4b8bc')
    const expertToken = await loginWallet(expert)

    const profileResponse = await request(app)
      .post('/api/profiles')
      .set('Authorization', `Bearer ${expertToken}`)
      .send({
        name: 'Solidity Expert',
        bio: 'Audits and protocol design',
        hourlyRate: 200,
        expertise: ['solidity', 'defi']
      })

    expect(profileResponse.status).toBe(200)
    expect(profileResponse.body.success).toBe(true)
    expect(profileResponse.body.exists).toBe(true)

    const searchResponse = await request(app).get('/api/profiles/search?q=solidity')

    expect(searchResponse.status).toBe(200)
    expect(searchResponse.body.success).toBe(true)
    expect(searchResponse.body.count).toBeGreaterThanOrEqual(1)
  })

  it('returns 403 when updating another user profile', async () => {
    const owner = new Wallet('0x93b6f590f0a873a3f385431d0e81ad0fcf45a8fc1d74f3905ac9f7dd4ee3cd18')
    const attacker = new Wallet('0xaa9f6eeceb6d78d8f4fb7d88f7656db304fb0f6340f6df05f8dd09c7ed0eb6d2')
    const ownerToken = await loginWallet(owner)
    const attackerToken = await loginWallet(attacker)

    await request(app)
      .post('/api/profiles')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        name: 'Owner Profile',
        bio: 'Primary profile',
        hourlyRate: 120,
        expertise: ['backend']
      })

    const response = await request(app)
      .post(`/api/profiles/${owner.address}`)
      .set('Authorization', `Bearer ${attackerToken}`)
      .send({
        name: 'Hijacked',
        bio: 'Should fail',
        hourlyRate: 1,
        expertise: ['none']
      })

    expect(response.status).toBe(403)
  })

  it('uses normalized payment stream list and stats contracts', async () => {
    const sender = new Wallet('0x4ea1bf0dc20e5b47a5e6df4027c9864f4586d2f8f3778a0b85afe7ea28982031')
    const recipient = new Wallet('0x60ac09be8d132f01f95d2e2d88ac4f410ea84d89d16df4f9ac58d5ecce967e91')
    const token = await loginWallet(sender)

    const createResponse = await request(app)
      .post('/api/payments/streams')
      .set('Authorization', `Bearer ${token}`)
      .send({
        recipientWallet: recipient.address,
        token: 'USDC',
        amount: 5,
        duration: 1800
      })

    expect(createResponse.status).toBe(200)

    const listResponse = await request(app)
      .get('/api/payments/streams')
      .set('Authorization', `Bearer ${token}`)

    expect(listResponse.status).toBe(200)
    expect(listResponse.body.success).toBe(true)
    expect(listResponse.body.count).toBeGreaterThanOrEqual(1)

    const statsResponse = await request(app)
      .get(`/api/payments/streams/${createResponse.body.stream.id}/stats`)
      .set('Authorization', `Bearer ${token}`)

    expect(statsResponse.status).toBe(200)
    expect(statsResponse.body.success).toBe(true)
    expect(statsResponse.body.stats.streamId).toBe(createResponse.body.stream.id)
  })

  it('supports idempotent payment stream creation retries', async () => {
    const sender = new Wallet('0x7307fc132099f4fd31f7b2d2bc415dc2c4f8624ce00e4d4584342063774dc47a')
    const recipient = new Wallet('0x15aa21574f20ac8de79ba2f0db1e8c5a76852212dc47fbafca20c5dc7f28a4e9')
    const token = await loginWallet(sender)
    const idempotencyKey = 'stream-create-001'

    const firstResponse = await request(app)
      .post('/api/payments/streams')
      .set('Authorization', `Bearer ${token}`)
      .set('x-idempotency-key', idempotencyKey)
      .send({
        recipientWallet: recipient.address,
        token: 'USDC',
        amount: 7,
        duration: 2400,
        chainId: 8453
      })

    expect(firstResponse.status).toBe(200)
    expect(firstResponse.body.idempotentReplay).toBe(false)

    const replayResponse = await request(app)
      .post('/api/payments/streams')
      .set('Authorization', `Bearer ${token}`)
      .set('x-idempotency-key', idempotencyKey)
      .send({
        recipientWallet: recipient.address,
        token: 'USDC',
        amount: 7,
        duration: 2400,
        chainId: 8453
      })

    expect(replayResponse.status).toBe(200)
    expect(replayResponse.body.idempotentReplay).toBe(true)
    expect(replayResponse.body.stream.id).toBe(firstResponse.body.stream.id)
  })

  it('does not acknowledge a failed stream save and persists an idempotent retry', async () => {
    const sender = Wallet.createRandom()
    const recipient = Wallet.createRandom()
    const token = await loginWallet(sender)
    const dir = await fs.mkdtemp('/tmp/paytray-create-failure-')
    const previousPath = config.state.filePath
    config.state.filePath = `${dir}/state.json`
    const rename = vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('stream save failed'))
    const create = () => request(app).post('/api/payments/streams')
      .set('Authorization', `Bearer ${token}`)
      .set('x-idempotency-key', `failure-${sender.address}`)
      .send({ recipientWallet: recipient.address, token: 'USDC', amount: 5, duration: 3600 })
    try {
      expect((await create()).status).toBe(500)
      const replay = await create()
      expect(replay.status).toBe(200)
      expect(replay.body.idempotentReplay).toBe(true)
      const saved = JSON.parse(await fs.readFile(config.state.filePath, 'utf8'))
      expect(saved.paymentStreams.find(([id]) => id === replay.body.stream.id)).toBeDefined()
      expect(saved.paymentCreateIdempotency.find(([key]) => key === `failure-${sender.address}`)[1].streamId)
        .toBe(replay.body.stream.id)
    } finally {
      rename.mockRestore()
      config.state.filePath = previousPath
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('rejects idempotency key reuse with different stream payload', async () => {
    const sender = new Wallet('0xc0124e7d88472681a59c7d25f0d1e45d42bd5a6f1db11d308392f3eb7f97f0f6')
    const recipient = new Wallet('0x5f674d7257baa23cb2893620ef0cc14763f4eec7f3e8e3fd4d3f2d8b7f94c73e')
    const token = await loginWallet(sender)
    const idempotencyKey = 'stream-create-002'

    const firstResponse = await request(app)
      .post('/api/payments/streams')
      .set('Authorization', `Bearer ${token}`)
      .set('x-idempotency-key', idempotencyKey)
      .send({
        recipientWallet: recipient.address,
        token: 'USDC',
        amount: 9,
        duration: 1800,
        chainId: 8453
      })

    expect(firstResponse.status).toBe(200)

    const conflictingResponse = await request(app)
      .post('/api/payments/streams')
      .set('Authorization', `Bearer ${token}`)
      .set('x-idempotency-key', idempotencyKey)
      .send({
        recipientWallet: recipient.address,
        token: 'USDC',
        amount: 10,
        duration: 1800,
        chainId: 8453
      })

    expect(conflictingResponse.status).toBe(409)
    expect(conflictingResponse.body.error).toBe('Idempotency key reuse with different payment request')
  })

  it('completes phase B coherence loop from discovery to reputation event', async () => {
    const expert = new Wallet('0x275d7ff5f5ddf7eb2bcda6acd67d65317e4bc6fa42a7f629e6c0f4f8c0f6f6b1')
    const requester = new Wallet('0x3482fdd64f835f5eab5f32ae72f574f9edac6d9bc7a04d728c3cac6519f6a9f2')
    const expertToken = await loginWallet(expert)
    const requesterToken = await loginWallet(requester)

    const profileResponse = await request(app)
      .post('/api/profiles')
      .set('Authorization', `Bearer ${expertToken}`)
      .send({
        name: 'DeFi Planner',
        bio: 'Liquidity strategy and risk planning',
        hourlyRate: 150,
        expertise: ['defi', 'strategy'],
        timezone: 'UTC',
        languages: ['en'],
        chainPreference: 8453
      })

    expect(profileResponse.status).toBe(200)

    const discoveryResponse = await request(app)
      .post('/api/discovery/search')
      .set('Authorization', `Bearer ${requesterToken}`)
      .send({
        domain: 'defi',
        maxBudget: 200,
        timezone: 'UTC',
        language: 'en',
        chainPreference: 8453
      })

    expect(discoveryResponse.status).toBe(200)
    expect(discoveryResponse.body.success).toBe(true)
    expect(discoveryResponse.body.count).toBeGreaterThan(0)
    expect(discoveryResponse.body.candidates[0].scoreBreakdown).toBeDefined()
    expect(Array.isArray(discoveryResponse.body.candidates[0].scoreExplanation)).toBe(true)
    expect(discoveryResponse.body.rankingModel.version).toBeDefined()

    const selectResponse = await request(app)
      .post(`/api/matches/${discoveryResponse.body.matchSession.id}/select`)
      .set('Authorization', `Bearer ${requesterToken}`)
      .send({
        expertWallet: expert.address,
        pricingMode: 'hourly',
        expectedDurationMinutes: 45
      })

    expect(selectResponse.status).toBe(200)
    expect(selectResponse.body.success).toBe(true)

    const handoffResponse = await request(app)
      .post(`/api/matches/${discoveryResponse.body.matchSession.id}/handoff`)
      .set('Authorization', `Bearer ${requesterToken}`)
      .send({
        objective: 'ship integration architecture',
        budget: 300,
        suggestedAgenda: ['scope', 'milestones']
      })

    expect(handoffResponse.status).toBe(200)
    expect(handoffResponse.body.thread.id).toBeDefined()

    const messageResponse = await request(app)
      .post(`/api/threads/${handoffResponse.body.thread.id}/messages`)
      .set('Authorization', `Bearer ${requesterToken}`)
      .send({ text: 'Need scope and budget alignment by deadline' })

    expect(messageResponse.status).toBe(200)

    const reputationResponse = await request(app)
      .post('/api/reputation/events')
      .set('Authorization', `Bearer ${requesterToken}`)
      .send({
        wallet: expert.address,
        sessionId: discoveryResponse.body.matchSession.id,
        outcome: 'completed',
        paidMinutes: 42,
        repeatBooking: true,
        expertise: ['defi']
      })

    expect(reputationResponse.status).toBe(200)
    expect(reputationResponse.body.summary.completed).toBeGreaterThan(0)
  })

  it('supports phase B single-chain payment state transitions', async () => {
    const sender = new Wallet('0x77610febafb4be98df30395b2bf2de932f3ef327ae5dddadf79f4d896092d712')
    const recipient = new Wallet('0xe22f9e80b8deec4f4cecc0f617f6c9723f35db3bc89f37f78b2dc53f21239087')
    const token = await loginWallet(sender)

    const createResponse = await request(app)
      .post('/api/payments/streams')
      .set('Authorization', `Bearer ${token}`)
      .send({
        recipientWallet: recipient.address,
        token: 'USDC',
        amount: 8,
        duration: 1200,
        chainId: 8453
      })

    expect(createResponse.status).toBe(200)
    expect(createResponse.body.uxState).toBe('submitted')

    const includeResponse = await request(app)
      .post(`/api/payments/streams/${createResponse.body.stream.id}/confirm`)
      .set('Authorization', `Bearer ${token}`)
      .send({ state: 'included' })

    expect(includeResponse.status).toBe(200)
    expect(includeResponse.body.uxState).toBe('included')

    const reflectResponse = await request(app)
      .post(`/api/payments/streams/${createResponse.body.stream.id}/confirm`)
      .set('Authorization', `Bearer ${token}`)
      .send({ state: 'reflected' })

    expect(reflectResponse.status).toBe(200)
    expect(reflectResponse.body.uxState).toBe('reflected')
  })

  it('enforces strict payment confirmation state progression', async () => {
    const sender = new Wallet('0x7552d476f163f5a2b10a12f1e9f3ee2cd4d76eecf872b82ac0f9d6d6c04d87c1')
    const recipient = new Wallet('0xb686d59f8f8d4d812ad8e751adfa6acfd4b580b3ceec737beef98ec6df6b8fdf')
    const token = await loginWallet(sender)

    const createResponse = await request(app)
      .post('/api/payments/streams')
      .set('Authorization', `Bearer ${token}`)
      .send({
        recipientWallet: recipient.address,
        token: 'USDC',
        amount: 10,
        duration: 1800,
        chainId: 8453
      })

    expect(createResponse.status).toBe(200)

    const directReflectResponse = await request(app)
      .post(`/api/payments/streams/${createResponse.body.stream.id}/confirm`)
      .set('Authorization', `Bearer ${token}`)
      .send({ state: 'reflected' })

    expect(directReflectResponse.status).toBe(409)
    expect(directReflectResponse.body.error).toContain('Cannot transition')

    const includeResponse = await request(app)
      .post(`/api/payments/streams/${createResponse.body.stream.id}/confirm`)
      .set('Authorization', `Bearer ${token}`)
      .send({ state: 'included' })

    expect(includeResponse.status).toBe(200)

    const repeatedIncludeResponse = await request(app)
      .post(`/api/payments/streams/${createResponse.body.stream.id}/confirm`)
      .set('Authorization', `Bearer ${token}`)
      .send({ state: 'included' })

    expect(repeatedIncludeResponse.status).toBe(409)

    const reflectResponse = await request(app)
      .post(`/api/payments/streams/${createResponse.body.stream.id}/confirm`)
      .set('Authorization', `Bearer ${token}`)
      .send({ state: 'reflected' })

    expect(reflectResponse.status).toBe(200)

    const repeatedReflectResponse = await request(app)
      .post(`/api/payments/streams/${createResponse.body.stream.id}/confirm`)
      .set('Authorization', `Bearer ${token}`)
      .send({ state: 'reflected' })

    expect(repeatedReflectResponse.status).toBe(409)
    expect(repeatedReflectResponse.body.error).toBe('Stream is already reflected')
  })

  it('completes phase C intelligence endpoints', async () => {
    const user = new Wallet('0xc54584c06c5aa642ce0ed3afb4f5f1885edfad5393012615ad66cb7cc477a643')
    const expert = new Wallet('0x0e5f5f87687f84bd8226bb9a2a0cf5dd8cb97ee8ff06f08d3fee93f6f1290f7b')
    const token = await loginWallet(user)
    const expertToken = await loginWallet(expert)

    await request(app)
      .post('/api/profiles')
      .set('Authorization', `Bearer ${expertToken}`)
      .send({
        name: 'Security Expert',
        bio: 'Audits and threat modeling',
        hourlyRate: 180,
        expertise: ['security'],
        timezone: 'UTC',
        languages: ['en']
      })

    const discoveryResponse = await request(app)
      .post('/api/discovery/search')
      .set('Authorization', `Bearer ${token}`)
      .send({ domain: 'security' })

    await request(app)
      .post(`/api/matches/${discoveryResponse.body.matchSession.id}/select`)
      .set('Authorization', `Bearer ${token}`)
      .send({ expertWallet: expert.address })

    const handoffResponse = await request(app)
      .post(`/api/matches/${discoveryResponse.body.matchSession.id}/handoff`)
      .set('Authorization', `Bearer ${token}`)
      .send({ objective: 'scope security review' })

    await request(app)
      .post(`/api/threads/${handoffResponse.body.thread.id}/messages`)
      .set('Authorization', `Bearer ${token}`)
      .send({ text: 'Need scope and deadline alignment with clear risk notes' })

    const assistResponse = await request(app)
      .post(`/api/intelligence/conversations/${handoffResponse.body.thread.id}/assist`)
      .set('Authorization', `Bearer ${token}`)
      .send({})

    expect(assistResponse.status).toBe(200)
    expect(assistResponse.body.assistance.goals.length).toBeGreaterThan(0)

    process.env.LEARNING_MUTATION_ENABLED = 'false'
    try {
      for (const path of ['/api/intelligence/ranking/train', '/api/intelligence/learning/rollback']) {
        const gated = await request(app)
          .post(path)
      .set('Authorization', `Bearer ${token}`)
          .send({})
        expect(gated.status).toBe(403)
      }
    } finally {
      delete process.env.LEARNING_MUTATION_ENABLED
    }

    const trainResponse = await request(app)
      .post('/api/intelligence/ranking/train')
      .set('Authorization', `Bearer ${token}`)
      .send({})

    expect(trainResponse.status).toBe(200)
    expect(trainResponse.body.model.version).toBeGreaterThan(0)
    expect(trainResponse.body.model.trainedAt).toBeDefined()
    expect(trainResponse.body.model.evaluation.sampleSize).toBeGreaterThan(0)
    expect(trainResponse.body.model).toMatchObject({ evidence: 'unverified_self_reported_outcomes', decisionEligible: false })
    expect(trainResponse.body.model.evaluation).toMatchObject({
      evidence: 'unverified_self_reported_outcomes', isHeldOut: false, decisionEligible: false
    })

    const evaluateResponse = await request(app)
      .post('/api/intelligence/ranking/evaluate')
      .set('Authorization', `Bearer ${token}`)
      .send({})

    expect(evaluateResponse.status).toBe(200)
    expect(evaluateResponse.body.evaluation).toMatchObject({
      evidence: 'unverified_self_reported_outcomes', isHeldOut: false, decisionEligible: false
    })
    expect(evaluateResponse.body.evaluation.metrics.completionPaidRate).toBeGreaterThanOrEqual(0)

    const modelResponse = await request(app)
      .get('/api/intelligence/ranking/model')
      .set('Authorization', `Bearer ${token}`)

    expect(modelResponse.status).toBe(200)
    expect(modelResponse.body.evaluation).toBeDefined()
    expect(modelResponse.body.model.weights).toBeDefined()
    expect(modelResponse.body.model).toMatchObject({
      evidence: 'unverified_self_reported_outcomes', decisionEligible: false,
      evaluation: { evidence: 'unverified_self_reported_outcomes', isHeldOut: false, decisionEligible: false }
    })

    const riskResponse = await request(app)
      .post('/api/intelligence/risk/payments/score')
      .set('Authorization', `Bearer ${token}`)
      .send({
        recipientWallet: expert.address,
        amount: 500,
        duration: 240,
        chainId: 8453
      })

    expect(riskResponse.status).toBe(200)
    expect(riskResponse.body.score.riskScore).toBeGreaterThanOrEqual(0)
    expect(Array.isArray(riskResponse.body.score.reasons)).toBe(true)
    expect(typeof riskResponse.body.score.recommendedAction).toBe('string')
  })

  it('completes phase D resilience and extension endpoints', async () => {
    const user = new Wallet('0x0478fe9f56db75c9797729ddf915f6ec4fca7ce866d4bc6228db653bd0dbfcec')
    const receiver = new Wallet('0x8c11f7f09a9529cff1327ebfef5fc8fa6d7f9e81f2055f2f5b64f6ddf53e72b0')
    const token = await loginWallet(user)

    const streamResponse = await request(app)
      .post('/api/payments/streams')
      .set('Authorization', `Bearer ${token}`)
      .send({
        recipientWallet: receiver.address,
        token: 'USDC',
        amount: 6,
        duration: 900,
        chainId: 8453
      })

    expect(streamResponse.status).toBe(200)

    const reconciliationResponse = await request(app)
      .post('/api/ops/reconciliation/run')
      .set('Authorization', `Bearer ${token}`)
      .send({})

    expect(reconciliationResponse.status).toBe(200)
    expect(reconciliationResponse.body.success).toBe(true)

    const queueCreateResponse = await request(app)
      .post('/api/ops/queue/jobs')
      .set('Authorization', `Bearer ${token}`)
      .send({ type: 'reconcile_stream', payload: { streamId: streamResponse.body.stream.id } })

    expect(queueCreateResponse.status).toBe(200)

    const queueProcessResponse = await request(app)
      .post('/api/ops/queue/process')
      .set('Authorization', `Bearer ${token}`)
      .send({})

    expect(queueProcessResponse.status).toBe(200)
    expect(queueProcessResponse.body.success).toBe(true)

    const chainEnableResponse = await request(app)
      .post('/api/ops/chains/enable')
      .set('Authorization', `Bearer ${token}`)
      .send({ chainId: 42161, reason: 'scale testing' })

    expect(chainEnableResponse.status).toBe(403)

    const sloResponse = await request(app)
      .get('/api/ops/slo')
      .set('Authorization', `Bearer ${token}`)

    expect(sloResponse.status).toBe(200)
    expect(sloResponse.body.slo).toBeDefined()

    const hookResponse = await request(app)
      .post('/api/extensions/hooks')
      .set('Authorization', `Bearer ${token}`)
      .send({ event: 'payment.reflected', callbackUrl: 'https://example.com/hook' })

    expect(hookResponse.status).toBe(200)

    const originalPublicApiKey = config.publicApi.key

    try {
      config.publicApi.key = null

      const publicExpertsResponse = await request(app).get('/api/public/experts')
      expect(publicExpertsResponse.status).toBe(503)
      expect(publicExpertsResponse.body.error).toBe('Public API is not configured')

      const publicStreamResponse = await request(app).get('/api/public/payments/streams/123')
      expect(publicStreamResponse.status).toBe(503)
      expect(publicStreamResponse.body.error).toBe('Public API is not configured')
    } finally {
      config.publicApi.key = originalPublicApiKey
    }
  })

  it('rejects chain expansion despite unverified reflected streams and permissive thresholds', async () => {
    const operator = new Wallet('0xc5c45e7048ea387ee2eb7a9cef381fd27a7da3f3ebf4f11fbc87ba66dcf6b31f')
    const previousAdmins = config.auth.adminWallets
    const originalMinSamples = config.payments.reliabilityMinSamples
    const originalTarget = config.payments.reliabilityTargetPct

    try {
      config.auth.adminWallets = [operator.address.toLowerCase()]
      const token = await loginWallet(operator)
      const stream = await request(app).post('/api/payments/streams').set('Authorization', `Bearer ${token}`)
        .send({ recipientWallet: Wallet.createRandom().address, token: 'USDC', amount: 10, duration: 3600 })
      expect(stream.status).toBe(200)
      for (const state of ['included', 'reflected']) {
        expect((await request(app).post(`/api/payments/streams/${stream.body.stream.id}/confirm`)
          .set('Authorization', `Bearer ${token}`).send({ state })).status).toBe(200)
      }
      config.payments.reliabilityMinSamples = 0
      config.payments.reliabilityTargetPct = 0
      const response = await request(app).post('/api/ops/chains/enable')
        .set('Authorization', `Bearer ${token}`).send({ chainId: 42161 })
      expect(response.status).toBe(503)
      expect(response.body.error).toContain('disabled pending verified settlement')
      const chains = await request(app).get('/api/ops/chains').set('Authorization', `Bearer ${token}`)
      expect(chains.body.chains['42161']?.enabled).not.toBe(true)
      const health = await request(app).get('/api/health')
      expect(health.body.metrics.reliability).toMatchObject({ reliabilityPct: null, evidence: 'unverified_stream_states' })
      expect(health.body.metrics.reliability.reflectedStreams).toBeGreaterThan(0)
    } finally {
      config.auth.adminWallets = previousAdmins
      config.payments.reliabilityMinSamples = originalMinSamples
      config.payments.reliabilityTargetPct = originalTarget
    }
  })

  it('serves public experts when the public api key is configured', async () => {
    const owner = new Wallet('0x7a1e8a2d5d4c1b7cf3d2cb1c8a31ddc0a6b8f6c9a5f3b0f1d7d6c3b4a2e1f000')
    const ownerToken = await loginWallet(owner)
    const originalPublicApiKey = config.publicApi.key

    try {
      await request(app)
        .post('/api/profiles')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({
          name: 'Public Expert',
          bio: 'Open access expert profile',
          hourlyRate: 100,
          expertise: ['open', 'public'],
          timezone: 'UTC',
          languages: ['en'],
          chainPreference: 8453
        })

      config.publicApi.key = 'test-public-api-key'

      const publicExpertsResponse = await request(app)
        .get('/api/public/experts?expertise=public')
        .set('x-api-key', 'test-public-api-key')

      expect(publicExpertsResponse.status).toBe(200)
      expect(publicExpertsResponse.body.success).toBe(true)
      expect(publicExpertsResponse.body.count).toBeGreaterThan(0)
      expect(publicExpertsResponse.body.experts[0].expertise).toContain('public')
    } finally {
      config.publicApi.key = originalPublicApiKey
    }
  })

  it('serves public payment streams when the public api key is configured', async () => {
    const sender = new Wallet('0x8c1a2d4b6f9e3d0c1b2a3f4e5d6c7b8a9d0e1f2a3b4c5d6e7f8091a2b3c4d5e6')
    const recipient = new Wallet('0x6e5d4c3b2a1908f7e6d5c4b3a291807f6e5d4c3b2a1908f7e6d5c4b3a291807f')
    const token = await loginWallet(sender)
    const originalPublicApiKey = config.publicApi.key

    try {
      const streamResponse = await request(app)
        .post('/api/payments/streams')
        .set('Authorization', `Bearer ${token}`)
        .send({
          recipientWallet: recipient.address,
          token: 'USDC',
          amount: 12,
          duration: 1200,
          chainId: 8453
        })

      expect(streamResponse.status).toBe(200)

      config.publicApi.key = 'test-public-api-key'

      const publicStreamResponse = await request(app)
        .get(`/api/public/payments/streams/${streamResponse.body.stream.id}`)
        .set('x-api-key', 'test-public-api-key')

      expect(publicStreamResponse.status).toBe(200)
      expect(publicStreamResponse.body.success).toBe(true)
      expect(publicStreamResponse.body.stream.id).toBe(streamResponse.body.stream.id)
      expect(publicStreamResponse.body.stream.token).toBe('USDC')
      expect(publicStreamResponse.body.stream.status).toBe(streamResponse.body.stream.status)
    } finally {
      config.publicApi.key = originalPublicApiKey
    }
  })

  it('rejects public api requests with an invalid api key', async () => {
    const originalPublicApiKey = config.publicApi.key

    try {
      config.publicApi.key = 'test-public-api-key'

      const publicExpertsResponse = await request(app)
        .get('/api/public/experts')
        .set('x-api-key', 'incorrect-public-api-key')

      expect(publicExpertsResponse.status).toBe(401)
      expect(publicExpertsResponse.body.error).toBe('Invalid API key')
    } finally {
      config.publicApi.key = originalPublicApiKey
    }
  })

  it('includes scopes in login response and token-driven operations remain authorized', async () => {
    const wallet = new Wallet('0x92f4eb27a4324de90fa6a5cb6cbfa95f5f4d67e8f413f6077a2d5ef1b5d8a813')
    const challenge = await createChallenge(wallet.address)
    const signature = await wallet.signMessage(challenge.message)

    const loginResponse = await request(app).post('/api/auth/login').send({
      wallet: wallet.address,
      signature,
      challengeId: challenge.id,
      message: challenge.message
    })

    expect(loginResponse.status).toBe(200)
    expect(Array.isArray(loginResponse.body.user.scopes)).toBe(true)
    expect(loginResponse.body.user.scopes).toContain('ops:*')

    const sloResponse = await request(app)
      .get('/api/ops/slo')
      .set('Authorization', `Bearer ${loginResponse.body.tokens.accessToken}`)

    expect(sloResponse.status).toBe(200)
    expect(sloResponse.body.success).toBe(true)
    expect(sloResponse.body.slo.auth).toBeDefined()
    expect(typeof sloResponse.body.slo.auth.challengesIssued).toBe('number')
    expect(typeof sloResponse.body.slo.auth.loginRateLimited).toBe('number')
    expect(sloResponse.body.slo.operations).toBeDefined()
    expect(typeof sloResponse.body.slo.operations.queue.total).toBe('number')
    expect(typeof sloResponse.body.slo.operations.webhooks.total).toBe('number')
    expect(typeof sloResponse.body.slo.operations.retryableQueueJobs).toBe('number')
    expect(typeof sloResponse.body.slo.operations.retryableWebhookDeliveries).toBe('number')
  })

  it('retries an ambiguously saved hook deletion', async () => {
    const owner = Wallet.createRandom()
    const token = await loginWallet(owner)
    const previousPath = config.state.filePath
    config.state.filePath = `./.webhook-delete-save-${owner.address}.json`
    try {
      for (const replaceFirst of [false, true]) {
        const event = `delete-save-${replaceFirst}-${owner.address}`
        const hookResponse = await request(app).post('/api/extensions/hooks').set('Authorization', `Bearer ${token}`)
          .send({ event, callbackUrl: 'https://example.com/hook' })
        expect(hookResponse.status).toBe(200)
        const id = hookResponse.body.hook.id
        const rename = fs.rename.bind(fs)
        const spy = vi.spyOn(fs, 'rename').mockImplementationOnce(async (...args) => {
          if (replaceFirst) await rename(...args)
          throw new Error('simulated delete save failure')
        })
        try {
          expect((await request(app).delete(`/api/extensions/hooks/${id}`).set('Authorization', `Bearer ${token}`)).status).toBe(500)
        } finally {
          spy.mockRestore()
        }
        const afterFailure = JSON.parse(await fs.readFile(config.state.filePath, 'utf8'))
        expect(Boolean(afterFailure.extensionHooks.find(([key]) => key === id)[1].deletedAt)).toBe(replaceFirst)
        expect((await request(app).get('/api/extensions/hooks').set('Authorization', `Bearer ${token}`)).body.hooks.some((hook) => hook.id === id)).toBe(false)
        expect((await request(app).delete(`/api/extensions/hooks/${id}`).set('Authorization', `Bearer ${token}`)).status).toBe(200)
        const saved = JSON.parse(await fs.readFile(config.state.filePath, 'utf8'))
        expect(saved.extensionHooks.find(([key]) => key === id)[1].deletedAt).toBeTruthy()
      }
    } finally {
      await fs.rm(config.state.filePath, { force: true })
      config.state.filePath = previousPath
    }
  })

  it('retains owner access to a delivery already in flight when its hook is deleted', async () => {
    const owner = Wallet.createRandom()
    const token = await loginWallet(owner)
    const previousPath = config.state.filePath
    const previousOrigins = config.webhooks.allowedOrigins
    config.state.filePath = `./.webhook-delete-flight-${owner.address}.json`
    config.webhooks.allowedOrigins = ['https://example.com']
    let release
    let started
    const gate = new Promise((resolve) => { release = resolve })
    const began = new Promise((resolve) => { started = resolve })
    let processing
    const fetchMock = vi.spyOn(undici, 'fetch').mockImplementation(async () => {
      started()
      await gate
      return { ok: true }
    })
    try {
      const hook = await request(app).post('/api/extensions/hooks').set('Authorization', `Bearer ${token}`)
        .send({ event: 'reputation.event.created', callbackUrl: 'https://example.com/hook' })
      expect(hook.status).toBe(200)
      const create = () => request(app).post('/api/reputation/events').set('Authorization', `Bearer ${token}`)
        .send({ wallet: owner.address, outcome: 'completed' })
      expect((await create()).status).toBe(200)
      processing = request(app).post('/api/ops/webhooks/process').set('Authorization', `Bearer ${token}`)
        .send({ dryRun: false }).then((response) => response)
      await began
      expect((await request(app).delete(`/api/extensions/hooks/${hook.body.hook.id}`).set('Authorization', `Bearer ${token}`)).status).toBe(200)
      let list = await request(app).get('/api/ops/webhooks/deliveries').set('Authorization', `Bearer ${token}`)
      const original = list.body.deliveries.find((delivery) => delivery.hookId === hook.body.hook.id)
      expect(original.status).toBe('processing')
      release()
      expect((await processing).status).toBe(200)
      expect((await create()).status).toBe(200)
      list = await request(app).get('/api/ops/webhooks/deliveries').set('Authorization', `Bearer ${token}`)
      expect(list.body.deliveries.filter((delivery) => delivery.hookId === hook.body.hook.id)).toHaveLength(1)
      expect(list.body.deliveries.find((delivery) => delivery.id === original.id).status).toBe('delivered')
    } finally {
      release()
      if (processing) await processing
      fetchMock.mockRestore()
      await fs.rm(config.state.filePath, { force: true })
      config.state.filePath = previousPath
      config.webhooks.allowedOrigins = previousOrigins
    }
  })

  it('queues and processes webhook deliveries in dry-run mode', async () => {
    const owner = new Wallet('0x4f6918b69000f92df9f2b7a5d9163b91d8c1d74a0cd20dd6bf22ef90c6b2cc5f')
    const actor = new Wallet('0x909ffb91c379f5f9a22b366ec66785c00f4f56cc64df2f09cb5d9321cdb30daa')
    const ownerToken = await loginWallet(owner)
    const actorToken = await loginWallet(actor)
    const originalSigningSecret = config.webhooks.signingSecret

    try {
      config.webhooks.signingSecret = 'test-webhook-signing-secret'

      const hookResponse = await request(app)
        .post('/api/extensions/hooks')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ event: 'reputation.event.created', callbackUrl: 'https://example.com/hook' })

      expect(hookResponse.status).toBe(200)

      const eventResponse = await request(app)
        .post('/api/reputation/events')
        .set('Authorization', `Bearer ${actorToken}`)
        .send({
          wallet: owner.address,
          outcome: 'completed',
          paidMinutes: 30,
          expertise: ['backend']
        })

      expect(eventResponse.status).toBe(200)

      const deliveriesResponse = await request(app)
        .get('/api/ops/webhooks/deliveries')
        .set('Authorization', `Bearer ${ownerToken}`)

      expect(deliveriesResponse.status).toBe(200)
      expect(deliveriesResponse.body.count).toBeGreaterThan(0)

      const processResponse = await request(app)
        .post('/api/ops/webhooks/process')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ dryRun: true })

      expect(processResponse.status).toBe(200)
      expect(processResponse.body.processed).toBeGreaterThan(0)

      const signedDeliveryResponse = await request(app)
        .get('/api/ops/webhooks/deliveries')
        .set('Authorization', `Bearer ${ownerToken}`)

      expect(signedDeliveryResponse.status).toBe(200)
      const signedDelivery = signedDeliveryResponse.body.deliveries.find((delivery) => delivery.hookId === hookResponse.body.hook.id)
      const originalDelivery = deliveriesResponse.body.deliveries.find((delivery) => delivery.id === signedDelivery.id)
      expect(signedDelivery).toEqual(originalDelivery)
      const preview = processResponse.body.results.find((result) => result.id === signedDelivery.id)
      expect(preview.signature.startsWith('v1=')).toBe(true)
      expect(typeof preview.signatureTimestamp).toBe('string')
    } finally {
      config.webhooks.signingSecret = originalSigningSecret
    }
  })

  it('processes webhook deliveries without a signature when signing is disabled', async () => {
    const owner = new Wallet('0x6adf0d8b7e7d6a5c4b3a291807f6e5d4c3b2a1908f7e6d5c4b3a291807f6e5d4')
    const actor = new Wallet('0x1f6e5d4c3b2a1908f7e6d5c4b3a291807f6e5d4c3b2a1908f7e6d5c4b3a29180')
    const ownerToken = await loginWallet(owner)
    const actorToken = await loginWallet(actor)
    const originalSigningSecret = config.webhooks.signingSecret

    try {
      config.webhooks.signingSecret = null

      const hookResponse = await request(app)
        .post('/api/extensions/hooks')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ event: 'reputation.event.created', callbackUrl: 'https://example.com/no-signature-hook' })

      expect(hookResponse.status).toBe(200)

      const eventResponse = await request(app)
        .post('/api/reputation/events')
        .set('Authorization', `Bearer ${actorToken}`)
        .send({
          wallet: owner.address,
          outcome: 'completed',
          paidMinutes: 18,
          expertise: ['backend']
        })

      expect(eventResponse.status).toBe(200)

      const processResponse = await request(app)
        .post('/api/ops/webhooks/process')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ dryRun: true })

      expect(processResponse.status).toBe(200)

      const deliveriesResponse = await request(app)
        .get('/api/ops/webhooks/deliveries')
        .set('Authorization', `Bearer ${ownerToken}`)

      expect(deliveriesResponse.status).toBe(200)
      const delivery = deliveriesResponse.body.deliveries.find((item) => item.hookId === hookResponse.body.hook.id)
      expect(delivery).toBeDefined()
      expect(delivery.status).toBe('pending')
      expect(delivery.attempts).toBe(0)
      const preview = processResponse.body.results.find((result) => result.id === delivery.id)
      expect(preview.signature).toBeNull()
      expect(typeof preview.signatureTimestamp).toBe('string')
    } finally {
      config.webhooks.signingSecret = originalSigningSecret
    }
  })

  it('persists in-flight deliveries before dispatch and prevents concurrent dispatch', async () => {
    const owner = Wallet.createRandom()
    const token = await loginWallet(owner)
    const hook = await request(app).post('/api/extensions/hooks').set('Authorization', `Bearer ${token}`)
      .send({ event: 'reputation.event.created', callbackUrl: 'https://example.com/hook' })
    expect(hook.status).toBe(200)
    await request(app).post('/api/reputation/events').set('Authorization', `Bearer ${token}`)
      .send({ wallet: owner.address, outcome: 'completed', paidMinutes: 1 })
    const previousPath = config.state.filePath
    const previousOrigins = config.webhooks.allowedOrigins
    config.webhooks.allowedOrigins = ['https://example.com']
    const dir = await fs.mkdtemp('/tmp/paytray-webhook-')
    config.state.filePath = `${dir}/state.json`
    let release
    let started
    const gate = new Promise((resolve) => { release = resolve })
    const began = new Promise((resolve) => { started = resolve })
    const fetchMock = vi.spyOn(undici, 'fetch').mockImplementation(async () => {
      started()
      await gate
      return { ok: true }
    })
    try {
      const process = () => request(app).post('/api/ops/webhooks/process').set('Authorization', `Bearer ${token}`).send({ dryRun: false })
      const first = process().then((response) => response)
      await began
      const snapshot = JSON.parse(await fs.readFile(config.state.filePath, 'utf8'))
      const persisted = snapshot.webhookDeliveries.find(([, value]) => value.hookId === hook.body.hook.id)[1]
      expect(persisted.status).toBe('processing')
      expect(persisted.attempts).toBe(1)
      const second = await process()
      expect(second.body.processed).toBe(0)
      release()
      expect((await first).status).toBe(200)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(JSON.parse(fetchMock.mock.calls[0][1].body).deliveryId).toBe(persisted.id)
      expect(fetchMock.mock.calls[0][1].redirect).toBe('error')
      const deliveries = await request(app).get('/api/ops/webhooks/deliveries').set('Authorization', `Bearer ${token}`)
      expect(deliveries.body.deliveries.find((item) => item.hookId === hook.body.hook.id).status).toBe('delivered')
    } finally {
      release()
      fetchMock.mockRestore()
      config.state.filePath = previousPath
      config.webhooks.allowedOrigins = previousOrigins
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('does not send if the in-flight snapshot cannot be persisted', async () => {
    const owner = Wallet.createRandom()
    const token = await loginWallet(owner)
    const hook = await request(app).post('/api/extensions/hooks').set('Authorization', `Bearer ${token}`)
      .send({ event: 'reputation.event.created', callbackUrl: 'https://example.com/hook' })
    expect(hook.status).toBe(200)
    await request(app).post('/api/reputation/events').set('Authorization', `Bearer ${token}`)
      .send({ wallet: owner.address, outcome: 'completed', paidMinutes: 1 })
    const previousPath = config.state.filePath
    const previousOrigins = config.webhooks.allowedOrigins
    config.webhooks.allowedOrigins = ['https://example.com']
    const dir = await fs.mkdtemp('/tmp/paytray-webhook-')
    config.state.filePath = dir
    const fetchMock = vi.spyOn(undici, 'fetch')
    try {
      const result = await request(app).post('/api/ops/webhooks/process').set('Authorization', `Bearer ${token}`).send({ dryRun: false })
      expect(result.status).toBe(500)
      expect(fetchMock).not.toHaveBeenCalled()
      const deliveries = await request(app).get('/api/ops/webhooks/deliveries').set('Authorization', `Bearer ${token}`)
      const delivery = deliveries.body.deliveries.find((item) => item.hookId === hook.body.hook.id)
      expect(delivery.status).toBe('pending')
      expect(delivery.attempts).toBe(0)
    } finally {
      fetchMock.mockRestore()
      config.state.filePath = previousPath
      config.webhooks.allowedOrigins = previousOrigins
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('blocks unapproved destinations without dispatching or consuming jobs', async () => {
    const owner = Wallet.createRandom()
    const token = await loginWallet(owner)
    const hook = await request(app).post('/api/extensions/hooks').set('Authorization', `Bearer ${token}`)
      .send({ event: 'reputation.event.created', callbackUrl: 'http://127.0.0.1:9/hook' })
    expect(hook.status).toBe(200)
    await request(app).post('/api/reputation/events').set('Authorization', `Bearer ${token}`)
      .send({ wallet: owner.address, outcome: 'completed', paidMinutes: 1 })
    const originalOrigins = config.webhooks.allowedOrigins
    config.webhooks.allowedOrigins = []
    const fetchMock = vi.spyOn(undici, 'fetch')
    try {
      const before = await request(app).get('/api/ops/webhooks/deliveries').set('Authorization', `Bearer ${token}`)
      const original = before.body.deliveries.find((item) => item.hookId === hook.body.hook.id)
      const result = await request(app).post('/api/ops/webhooks/process').set('Authorization', `Bearer ${token}`).send({ dryRun: false })
      expect(result.status).toBe(200)
      expect(result.body.processed).toBe(0)
      expect(result.body.blocked).toBe(1)
      expect(result.body.results.find((item) => item.id === original.id)).toMatchObject({ status: 'blocked', error: 'webhook_origin_not_allowed' })
      expect(fetchMock).not.toHaveBeenCalled()
      const after = await request(app).get('/api/ops/webhooks/deliveries').set('Authorization', `Bearer ${token}`)
      expect(after.body.deliveries.find((item) => item.id === original.id)).toEqual(original)
    } finally {
      config.webhooks.allowedOrigins = originalOrigins
      fetchMock.mockRestore()
    }
  })

  it('blocks an approved loopback destination before it can redirect', async () => {
    let redirectedRequests = 0
    const target = http.createServer((req, res) => { redirectedRequests += 1; res.end('ok') })
    const redirector = http.createServer((req, res) => {
      res.writeHead(307, { location: `http://127.0.0.1:${target.address().port}/private` })
      res.end()
    })
    await new Promise((resolve) => target.listen(0, '127.0.0.1', resolve))
    await new Promise((resolve) => redirector.listen(0, '127.0.0.1', resolve))
    const previousOrigins = config.webhooks.allowedOrigins
    const previousPath = config.state.filePath
    const dir = await fs.mkdtemp('/tmp/paytray-webhook-')
    config.webhooks.allowedOrigins = [`http://127.0.0.1:${redirector.address().port}`]
    config.state.filePath = `${dir}/state.json`
    try {
      const owner = Wallet.createRandom()
      const token = await loginWallet(owner)
      const hook = await request(app).post('/api/extensions/hooks').set('Authorization', `Bearer ${token}`)
        .send({ event: 'reputation.event.created', callbackUrl: `${config.webhooks.allowedOrigins[0]}/hook` })
      expect(hook.status).toBe(200)
      await request(app).post('/api/reputation/events').set('Authorization', `Bearer ${token}`)
        .send({ wallet: owner.address, outcome: 'completed', paidMinutes: 1 })
      const response = await request(app).post('/api/ops/webhooks/process').set('Authorization', `Bearer ${token}`).send({ dryRun: false })
      expect(response.status).toBe(200)
      expect(response.body.results.some((item) => item.error === 'webhook_address_not_public_ipv4')).toBe(true)
      expect(redirectedRequests).toBe(0)
    } finally {
      config.webhooks.allowedOrigins = previousOrigins
      config.state.filePath = previousPath
      await Promise.all([new Promise((resolve) => redirector.close(resolve)), new Promise((resolve) => target.close(resolve))])
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('enforces configured address ranges for literals and DNS before sending', async () => {
    const owner = Wallet.createRandom()
    const token = await loginWallet(owner)
    const previousOrigins = config.webhooks.allowedOrigins
    const previousCidrs = config.webhooks.allowedIPv4Cidrs
    config.webhooks.allowedOrigins = ['http://1.1.1.1', 'http://rebind.example']
    config.webhooks.allowedIPv4Cidrs = '8.8.8.0/24'
    const spy = vi.spyOn(dns, 'lookup').mockImplementation((host, options, callback) => {
      callback(null, [{ address: '1.1.1.1', family: 4 }])
    })
    try {
      for (const callbackUrl of ['http://1.1.1.1/hook', 'http://rebind.example/hook']) {
        expect((await request(app).post('/api/extensions/hooks').set('Authorization', `Bearer ${token}`)
          .send({ event: 'reputation.event.created', callbackUrl })).status).toBe(200)
      }
      expect((await request(app).post('/api/reputation/events').set('Authorization', `Bearer ${token}`)
        .send({ wallet: owner.address, outcome: 'completed' })).status).toBe(200)
      const response = await request(app).post('/api/ops/webhooks/process').set('Authorization', `Bearer ${token}`)
        .send({ dryRun: false })
      expect(response.status).toBe(200)
      expect(response.body.results).toHaveLength(2)
      expect(response.body.results[0]).toMatchObject({ status: 'blocked', error: 'webhook_address_not_allowed' })
      expect(response.body.results[1]).toMatchObject({ status: 'dead', error: 'webhook_dns_address_not_allowed' })
      expect(spy).toHaveBeenCalledTimes(1)
      const deliveries = await request(app).get('/api/ops/webhooks/deliveries').set('Authorization', `Bearer ${token}`)
      expect(deliveries.body.deliveries.map(({ status, attempts }) => ({ status, attempts }))).toEqual([
        { status: 'pending', attempts: 0 }, { status: 'dead', attempts: 1 }
      ])
    } finally {
      spy.mockRestore()
      config.webhooks.allowedOrigins = previousOrigins
      config.webhooks.allowedIPv4Cidrs = previousCidrs
    }
  })

  it('records a DNS rebinding rejection instead of sending to an internal address', async () => {
    const owner = Wallet.createRandom()
    const token = await loginWallet(owner)
    const hook = await request(app).post('/api/extensions/hooks').set('Authorization', `Bearer ${token}`)
      .send({ event: 'reputation.event.created', callbackUrl: 'http://rebind.example/hook' })
    expect(hook.status).toBe(200)
    await request(app).post('/api/reputation/events').set('Authorization', `Bearer ${token}`)
      .send({ wallet: owner.address, outcome: 'completed', paidMinutes: 1 })
    const previousOrigins = config.webhooks.allowedOrigins
    config.webhooks.allowedOrigins = ['http://rebind.example']
    const spy = vi.spyOn(dns, 'lookup').mockImplementation((host, options, callback) => {
      callback(null, [{ address: '169.254.169.254', family: 4 }])
    })
    try {
      const response = await request(app).post('/api/ops/webhooks/process').set('Authorization', `Bearer ${token}`)
        .send({ dryRun: false })
      expect(response.status).toBe(200)
      expect(response.body.results).toHaveLength(1)
      expect(response.body.results[0]).toMatchObject({ status: 'dead', error: 'webhook_dns_non_public_or_empty' })
      expect(spy).toHaveBeenCalledTimes(1)
      const deliveries = await request(app).get('/api/ops/webhooks/deliveries').set('Authorization', `Bearer ${token}`)
      expect(deliveries.body.deliveries.find((item) => item.hookId === hook.body.hook.id)).toMatchObject({
        status: 'dead', attempts: 1, lastError: 'webhook_dns_non_public_or_empty'
      })
    } finally {
      spy.mockRestore()
      config.webhooks.allowedOrigins = previousOrigins
    }
  })

  it('paginates bounded webhook previews without losing blocked deliveries', async () => {
    const owner = Wallet.createRandom()
    const token = await loginWallet(owner)
    const hook = await request(app).post('/api/extensions/hooks').set('Authorization', `Bearer ${token}`)
      .send({ event: 'reputation.event.created', callbackUrl: 'https://example.com/hook' })
    expect(hook.status).toBe(200)
    for (let i = 0; i < 3; i += 1) {
      expect((await request(app).post('/api/reputation/events').set('Authorization', `Bearer ${token}`)
        .send({ wallet: owner.address, outcome: 'completed', paidMinutes: 1 })).status).toBe(200)
    }
    const process = (body) => request(app).post('/api/ops/webhooks/process').set('Authorization', `Bearer ${token}`).send(body)
    const first = await process({ limit: 2 })
    expect(first.status).toBe(200)
    expect(first.body.results).toHaveLength(2)
    expect(first.body.nextCursor).toBe(first.body.results[1].id)
    const second = await process({ limit: 2, cursor: first.body.nextCursor })
    expect(second.body.results).toHaveLength(1)
    expect(second.body.nextCursor).toBeNull()
    expect(new Set([...first.body.results, ...second.body.results].map((item) => item.id)).size).toBe(3)
    const originalOrigins = config.webhooks.allowedOrigins
    config.webhooks.allowedOrigins = []
    try {
      const blocked = await process({ dryRun: false, limit: 2 })
      expect(blocked.body.blocked).toBe(2)
      const next = await process({ dryRun: false, limit: 2, cursor: blocked.body.nextCursor })
      expect(next.body.blocked).toBe(1)
      expect(next.body.nextCursor).toBeNull()
      const list = await request(app).get('/api/ops/webhooks/deliveries').set('Authorization', `Bearer ${token}`)
      expect(list.body.deliveries.filter((item) => item.hookId === hook.body.hook.id).every((item) => item.status === 'pending')).toBe(true)
    } finally {
      config.webhooks.allowedOrigins = originalOrigins
    }
    for (const body of [{ limit: 0 }, { limit: 101 }, { limit: 1.5 }, { limit: '2' }, { cursor: '-1' }, { cursor: 1 }, { cursor: '9007199254740992' }]) {
      expect((await process(body)).status).toBe(400)
    }
  })

  it('blocks new deliveries while their producer snapshot is in flight, then permits dispatch', async () => {
    const owner = Wallet.createRandom()
    const token = await loginWallet(owner)
    for (let i = 0; i < 2; i++) {
      const hook = await request(app).post('/api/extensions/hooks').set('Authorization', `Bearer ${token}`)
        .send({ event: 'reputation.event.created', callbackUrl: 'https://example.com/hook' })
      expect(hook.status).toBe(200)
    }
    const previousPath = config.state.filePath
    const previousOrigins = config.webhooks.allowedOrigins
    const dir = await fs.mkdtemp('/tmp/paytray-producer-race-')
    config.state.filePath = `${dir}/state.json`
    config.webhooks.allowedOrigins = ['https://example.com']
    let release
    let started
    const gate = new Promise((resolve) => { release = resolve })
    const began = new Promise((resolve) => { started = resolve })
    const rename = fs.rename.bind(fs)
    const renameSpy = vi.spyOn(fs, 'rename').mockImplementationOnce(async (...args) => {
      started()
      await gate
      return rename(...args)
    })
    const fetchMock = vi.spyOn(undici, 'fetch').mockResolvedValue({ ok: true })
    const process = () => request(app).post('/api/ops/webhooks/process').set('Authorization', `Bearer ${token}`)
      .send({ dryRun: false })
    let producer
    try {
      producer = request(app).post('/api/reputation/events').set('Authorization', `Bearer ${token}`)
        .send({ wallet: owner.address, outcome: 'completed' }).then((response) => response)
      await began
      const during = await process()
      expect(during.status).toBe(200)
      expect(during.body.processed).toBe(0)
      expect(fetchMock).not.toHaveBeenCalled()
      const slo = await request(app).get('/api/ops/slo').set('Authorization', `Bearer ${token}`)
      expect(slo.status).toBe(200)
      expect(slo.body.slo.operations.webhooks.producerPending).toBeGreaterThanOrEqual(2)
      const metrics = await request(app).get('/metrics').set('Authorization', `Bearer ${token}`)
      expect(metrics.status).toBe(200)
      expect(metrics.text).toContain(`paytray_webhook_producer_pending ${slo.body.slo.operations.webhooks.producerPending}\n`)
      const preview = await request(app).post('/api/ops/webhooks/process').set('Authorization', `Bearer ${token}`).send({})
      expect(preview.body.processed).toBe(0)
      const list = await request(app).get('/api/ops/webhooks/deliveries').set('Authorization', `Bearer ${token}`)
      expect(list.body.deliveries).toHaveLength(2)
      const retry = await request(app).post(`/api/ops/webhooks/deliveries/${list.body.deliveries[0].id}/retry`)
        .set('Authorization', `Bearer ${token}`).send({})
      expect(retry.status).toBe(409)
      release()
      expect((await producer).status).toBe(200)
      const after = await process()
      expect(after.status).toBe(200)
      expect(after.body.processed).toBe(2)
      expect(fetchMock).toHaveBeenCalledTimes(2)
    } finally {
      release()
      if (producer) await producer
      renameSpy.mockRestore()
      fetchMock.mockRestore()
      config.state.filePath = previousPath
      config.webhooks.allowedOrigins = previousOrigins
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('quarantines the entire delivery batch after a producer snapshot fails', async () => {
    const owner = Wallet.createRandom()
    const token = await loginWallet(owner)
    for (let i = 0; i < 2; i++) {
      expect((await request(app).post('/api/extensions/hooks').set('Authorization', `Bearer ${token}`)
        .send({ event: 'reputation.event.created', callbackUrl: 'https://example.com/hook' })).status).toBe(200)
    }
    const previousPath = config.state.filePath
    const previousOrigins = config.webhooks.allowedOrigins
    const dir = await fs.mkdtemp('/tmp/paytray-producer-failure-')
    config.state.filePath = `${dir}/state.json`
    config.webhooks.allowedOrigins = ['https://example.com']
    const renameSpy = vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('producer save failed'))
    const fetchMock = vi.spyOn(undici, 'fetch').mockResolvedValue({ ok: true })
    try {
      const response = await request(app).post('/api/reputation/events').set('Authorization', `Bearer ${token}`)
        .send({ wallet: owner.address, outcome: 'completed' })
      expect(response.status).toBe(500)
      const list = await request(app).get('/api/ops/webhooks/deliveries').set('Authorization', `Bearer ${token}`)
      expect(list.body.deliveries).toHaveLength(2)
      for (const delivery of list.body.deliveries) {
        expect(delivery).toMatchObject({ status: 'dead', attempts: 0, lastError: 'producer_persistence_failed_outcome_unknown' })
      }
      const process = () => request(app).post('/api/ops/webhooks/process').set('Authorization', `Bearer ${token}`)
        .send({ dryRun: false })
      expect((await process()).body.processed).toBe(0)
      expect(fetchMock).not.toHaveBeenCalled()
      expect((await request(app).post('/api/ops/state/persist').set('Authorization', `Bearer ${token}`).send({})).status).toBe(200)
      const snapshot = JSON.parse(await fs.readFile(config.state.filePath, 'utf8'))
      for (const delivery of list.body.deliveries) {
        expect(snapshot.webhookDeliveries.find(([id]) => id === delivery.id)[1].status).toBe('dead')
      }
      const retry = await request(app).post(`/api/ops/webhooks/deliveries/${list.body.deliveries[0].id}/retry`)
        .set('Authorization', `Bearer ${token}`).send({})
      expect(retry.status).toBe(200)
      expect((await process()).body.processed).toBe(1)
      expect(fetchMock).toHaveBeenCalledTimes(1)
    } finally {
      renameSpy.mockRestore()
      fetchMock.mockRestore()
      config.state.filePath = previousPath
      config.webhooks.allowedOrigins = previousOrigins
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('keeps staged deliveries blocked until their ready snapshot is saved', async () => {
    const owner = Wallet.createRandom()
    const token = await loginWallet(owner)
    const hook = await request(app).post('/api/extensions/hooks').set('Authorization', `Bearer ${token}`)
      .send({ event: 'reputation.event.created', callbackUrl: 'https://example.com/hook' })
    expect(hook.status).toBe(200)
    const previousPath = config.state.filePath
    const previousOrigins = config.webhooks.allowedOrigins
    const dir = await fs.mkdtemp('/tmp/paytray-producer-stage-')
    config.state.filePath = `${dir}/state.json`
    config.webhooks.allowedOrigins = ['https://example.com']
    let release
    let started
    const gate = new Promise((resolve) => { release = resolve })
    const began = new Promise((resolve) => { started = resolve })
    const rename = fs.rename.bind(fs)
    const renameSpy = vi.spyOn(fs, 'rename').mockImplementationOnce(rename).mockImplementationOnce(async (...args) => {
      started()
      await gate
      return rename(...args)
    })
    const fetchMock = vi.spyOn(undici, 'fetch').mockResolvedValue({ ok: true })
    let producer
    try {
      producer = request(app).post('/api/reputation/events').set('Authorization', `Bearer ${token}`)
        .send({ wallet: owner.address, outcome: 'completed' }).then((response) => response)
      await began
      const staged = JSON.parse(await fs.readFile(config.state.filePath, 'utf8'))
      expect(staged.webhookDeliveries.find(([, delivery]) => delivery.hookId === hook.body.hook.id)[1].status)
        .toBe('producer_pending')
      const during = await request(app).post('/api/ops/webhooks/process').set('Authorization', `Bearer ${token}`)
        .send({ dryRun: false })
      expect(during.body.processed).toBe(0)
      expect(fetchMock).not.toHaveBeenCalled()
      release()
      expect((await producer).status).toBe(200)
      const ready = JSON.parse(await fs.readFile(config.state.filePath, 'utf8'))
      expect(ready.webhookDeliveries.find(([, delivery]) => delivery.hookId === hook.body.hook.id)[1].status)
        .toBe('pending')
      const after = await request(app).post('/api/ops/webhooks/process').set('Authorization', `Bearer ${token}`)
        .send({ dryRun: false })
      expect(after.body.processed).toBe(1)
      expect(fetchMock).toHaveBeenCalledTimes(1)
    } finally {
      release()
      if (producer) await producer
      renameSpy.mockRestore()
      fetchMock.mockRestore()
      config.state.filePath = previousPath
      config.webhooks.allowedOrigins = previousOrigins
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('quarantines failed readiness writes while preserving their ambiguous disk outcomes', async () => {
    const owner = Wallet.createRandom()
    const token = await loginWallet(owner)
    const hook = await request(app).post('/api/extensions/hooks').set('Authorization', `Bearer ${token}`)
      .send({ event: 'reputation.event.created', callbackUrl: 'https://example.com/hook' })
    expect(hook.status).toBe(200)
    const previousPath = config.state.filePath
    const dir = await fs.mkdtemp('/tmp/paytray-producer-ready-failure-')
    config.state.filePath = `${dir}/state.json`
    const rename = fs.rename.bind(fs)
    try {
      for (const replaceFirst of [false, true]) {
        const renameSpy = vi.spyOn(fs, 'rename').mockImplementationOnce(rename).mockImplementationOnce(async (...args) => {
          if (replaceFirst) await rename(...args)
          throw new Error('simulated readiness write failure')
        })
        try {
          const response = await request(app).post('/api/reputation/events').set('Authorization', `Bearer ${token}`)
            .send({ wallet: owner.address, outcome: 'completed' })
          expect(response.status).toBe(500)
          const list = await request(app).get('/api/ops/webhooks/deliveries').set('Authorization', `Bearer ${token}`)
          const delivery = list.body.deliveries.filter((item) => item.hookId === hook.body.hook.id).at(-1)
          expect(delivery).toMatchObject({ status: 'dead', lastError: 'producer_persistence_failed_outcome_unknown' })
          const snapshot = JSON.parse(await fs.readFile(config.state.filePath, 'utf8'))
          expect(snapshot.webhookDeliveries.find(([id]) => id === delivery.id)[1].status)
            .toBe(replaceFirst ? 'pending' : 'producer_pending')
        } finally {
          renameSpy.mockRestore()
        }
      }
    } finally {
      config.state.filePath = previousPath
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('keeps producer failures quarantined in memory even if replacement already reached disk', async () => {
    const owner = Wallet.createRandom()
    const token = await loginWallet(owner)
    const hook = await request(app).post('/api/extensions/hooks').set('Authorization', `Bearer ${token}`)
      .send({ event: 'reputation.event.created', callbackUrl: 'https://example.com/hook' })
    expect(hook.status).toBe(200)
    const previousPath = config.state.filePath
    const dir = await fs.mkdtemp('/tmp/paytray-producer-ambiguous-')
    config.state.filePath = `${dir}/state.json`
    const rename = fs.rename.bind(fs)
    const renameSpy = vi.spyOn(fs, 'rename').mockImplementationOnce(async (...args) => {
      await rename(...args)
      throw new Error('simulated failure after replacement')
    })
    try {
      const response = await request(app).post('/api/reputation/events').set('Authorization', `Bearer ${token}`)
        .send({ wallet: owner.address, outcome: 'completed' })
      expect(response.status).toBe(500)
      const list = await request(app).get('/api/ops/webhooks/deliveries').set('Authorization', `Bearer ${token}`)
      const delivery = list.body.deliveries.find((item) => item.hookId === hook.body.hook.id)
      expect(delivery).toMatchObject({ status: 'dead', lastError: 'producer_persistence_failed_outcome_unknown' })
      const snapshot = JSON.parse(await fs.readFile(config.state.filePath, 'utf8'))
      expect(snapshot.webhookDeliveries.find(([id]) => id === delivery.id)[1].status).toBe('producer_pending')
      expect((await request(app).post('/api/ops/state/persist').set('Authorization', `Bearer ${token}`).send({})).status).toBe(200)
      const reconciled = JSON.parse(await fs.readFile(config.state.filePath, 'utf8'))
      expect(reconciled.webhookDeliveries.find(([id]) => id === delivery.id)[1].status).toBe('dead')
    } finally {
      renameSpy.mockRestore()
      config.state.filePath = previousPath
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('persists an unknown in-flight outcome when saving the completed result fails', async () => {
    const owner = Wallet.createRandom()
    const token = await loginWallet(owner)
    const hook = await request(app).post('/api/extensions/hooks').set('Authorization', `Bearer ${token}`)
      .send({ event: 'reputation.event.created', callbackUrl: 'https://example.com/hook' })
    expect(hook.status).toBe(200)
    await request(app).post('/api/reputation/events').set('Authorization', `Bearer ${token}`)
      .send({ wallet: owner.address, outcome: 'completed', paidMinutes: 1 })
    const originalPath = config.state.filePath
    const originalOrigins = config.webhooks.allowedOrigins
    const dir = await fs.mkdtemp('/tmp/paytray-webhook-result-')
    config.state.filePath = `${dir}/state.json`
    config.webhooks.allowedOrigins = ['https://example.com']
    const fetchMock = vi.spyOn(undici, 'fetch').mockResolvedValue({ ok: true })
    const rename = fs.rename.bind(fs)
    const renameSpy = vi.spyOn(fs, 'rename').mockImplementationOnce(rename).mockRejectedValueOnce(new Error('result save failed'))
    try {
      const response = await request(app).post('/api/ops/webhooks/process').set('Authorization', `Bearer ${token}`).send({ dryRun: false })
      expect(response.status).toBe(500)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      const snapshot = JSON.parse(await fs.readFile(config.state.filePath, 'utf8'))
      expect(snapshot.webhookDeliveries.find(([, item]) => item.hookId === hook.body.hook.id)[1].status).toBe('processing')
      const deliveries = await request(app).get('/api/ops/webhooks/deliveries').set('Authorization', `Bearer ${token}`)
      expect(deliveries.body.deliveries.find((item) => item.hookId === hook.body.hook.id)).toMatchObject({
        status: 'dead', lastError: 'delivery_result_persistence_failed_outcome_unknown'
      })
      const again = await request(app).post('/api/ops/webhooks/process').set('Authorization', `Bearer ${token}`).send({ dryRun: false })
      expect(again.body.processed).toBe(0)
      expect(fetchMock).toHaveBeenCalledTimes(1)
    } finally {
      renameSpy.mockRestore()
      fetchMock.mockRestore()
      config.state.filePath = originalPath
      config.webhooks.allowedOrigins = originalOrigins
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('quarantines uncertain sends and prevents retry until the outcome is persisted', async () => {
    const owner = Wallet.createRandom()
    const token = await loginWallet(owner)
    const hook = await request(app).post('/api/extensions/hooks').set('Authorization', `Bearer ${token}`)
      .send({ event: 'reputation.event.created', callbackUrl: 'https://example.com/hook' })
    expect(hook.status).toBe(200)
    await request(app).post('/api/reputation/events').set('Authorization', `Bearer ${token}`)
      .send({ wallet: owner.address, outcome: 'completed', paidMinutes: 1 })
    const list = await request(app).get('/api/ops/webhooks/deliveries').set('Authorization', `Bearer ${token}`)
    const delivery = list.body.deliveries.find((item) => item.hookId === hook.body.hook.id)
    const previousPath = config.state.filePath
    const previousOrigins = config.webhooks.allowedOrigins
    const dir = await fs.mkdtemp('/tmp/paytray-webhook-race-')
    config.state.filePath = `${dir}/state.json`
    config.webhooks.allowedOrigins = ['https://example.com']
    let release
    let started
    const gate = new Promise((resolve) => { release = resolve })
    const began = new Promise((resolve) => { started = resolve })
    const rename = fs.rename.bind(fs)
    const renameSpy = vi.spyOn(fs, 'rename').mockImplementationOnce(rename).mockImplementationOnce(async (...args) => {
      started()
      await gate
      return rename(...args)
    })
    const fetchMock = vi.spyOn(undici, 'fetch').mockResolvedValueOnce({ ok: false, status: 503 }).mockResolvedValue({ ok: true })
    const process = () => request(app).post('/api/ops/webhooks/process').set('Authorization', `Bearer ${token}`).send({ dryRun: false })
    const retry = () => request(app).post(`/api/ops/webhooks/deliveries/${delivery.id}/retry`).set('Authorization', `Bearer ${token}`).send({})
    let first
    try {
      first = process().then((response) => response)
      await began
      expect((await process()).body.processed).toBe(0)
      expect((await retry()).status).toBe(409)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      release()
      expect((await first).body.results).toContainEqual({ id: delivery.id, status: 'dead', error: 'webhook_http_503' })
      expect((await process()).body.processed).toBe(0)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect((await retry()).body.delivery.status).toBe('pending')
      expect((await process()).body.results).toContainEqual({ id: delivery.id, status: 'delivered' })
      expect(fetchMock).toHaveBeenCalledTimes(2)
    } finally {
      release()
      if (first) await first
      renameSpy.mockRestore()
      fetchMock.mockRestore()
      config.state.filePath = previousPath
      config.webhooks.allowedOrigins = previousOrigins
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('guards and persists retries, restoring quarantine on a save failure', async () => {
    const owner = Wallet.createRandom()
    const token = await loginWallet(owner)
    const hook = await request(app).post('/api/extensions/hooks').set('Authorization', `Bearer ${token}`)
      .send({ event: 'reputation.event.created', callbackUrl: 'https://example.com/hook' })
    await request(app).post('/api/reputation/events').set('Authorization', `Bearer ${token}`)
      .send({ wallet: owner.address, outcome: 'completed', paidMinutes: 1 })
    const previousPath = config.state.filePath
    const previousOrigins = config.webhooks.allowedOrigins
    const dir = await fs.mkdtemp('/tmp/paytray-webhook-retry-')
    config.state.filePath = `${dir}/state.json`
    config.webhooks.allowedOrigins = ['https://example.com']
    const fetchMock = vi.spyOn(undici, 'fetch').mockResolvedValue({ ok: false, status: 503 })
    const process = () => request(app).post('/api/ops/webhooks/process').set('Authorization', `Bearer ${token}`).send({ dryRun: false })
    let release
    let pendingRetry
    let renameSpy
    let openSpy
    try {
      expect((await process()).status).toBe(200)
      const list = await request(app).get('/api/ops/webhooks/deliveries').set('Authorization', `Bearer ${token}`)
      const dead = list.body.deliveries.find((item) => item.hookId === hook.body.hook.id)
      expect(dead.status).toBe('dead')
      const retry = () => request(app).post(`/api/ops/webhooks/deliveries/${dead.id}/retry`).set('Authorization', `Bearer ${token}`).send({})
      renameSpy = vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('retry save failed'))
      expect((await retry()).status).toBe(500)
      const afterFailure = await request(app).get('/api/ops/webhooks/deliveries').set('Authorization', `Bearer ${token}`)
      expect(afterFailure.body.deliveries.find((item) => item.id === dead.id)).toMatchObject({
        status: 'dead', attempts: dead.attempts, lastError: dead.lastError
      })
      expect((await process()).body.processed).toBe(0)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      renameSpy.mockRestore()

      const open = fs.open.bind(fs)
      openSpy = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
        const handle = await open(...args)
        if (args[0] !== dir || args[1] !== 'r') return handle
        return { sync: async () => { throw new Error('directory sync failed') }, close: () => handle.close() }
      })
      expect((await retry()).status).toBe(500)
      const afterSyncFailure = await request(app).get('/api/ops/webhooks/deliveries').set('Authorization', `Bearer ${token}`)
      expect(afterSyncFailure.body.deliveries.find((item) => item.id === dead.id).status).toBe('dead')
      const ambiguousSnapshot = JSON.parse(await fs.readFile(config.state.filePath, 'utf8'))
      expect(ambiguousSnapshot.webhookDeliveries.find(([id]) => id === dead.id)[1].status).toBe('pending')
      expect((await process()).body.processed).toBe(0)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      openSpy.mockRestore()

      let started
      const gate = new Promise((resolve) => { release = resolve })
      const began = new Promise((resolve) => { started = resolve })
      const rename = fs.rename.bind(fs)
      renameSpy = vi.spyOn(fs, 'rename').mockImplementationOnce(async (...args) => {
        started()
        await gate
        return rename(...args)
      })
      pendingRetry = retry().then((response) => response)
      await began
      expect((await process()).body.processed).toBe(0)
      expect((await retry()).status).toBe(409)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      release()
      expect((await pendingRetry).status).toBe(200)
      const snapshot = JSON.parse(await fs.readFile(config.state.filePath, 'utf8'))
      expect(snapshot.webhookDeliveries.find(([id]) => id === dead.id)[1]).toMatchObject({
        status: 'pending', attempts: 0, lastError: null
      })
    } finally {
      if (release) release()
      if (pendingRetry) await pendingRetry
      if (renameSpy) renameSpy.mockRestore()
      if (openSpy) openSpy.mockRestore()
      fetchMock.mockRestore()
      config.state.filePath = previousPath
      config.webhooks.allowedOrigins = previousOrigins
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('continues past blocked jobs to dispatch allowed jobs without exposing another owner', async () => {
    const owner = Wallet.createRandom()
    const token = await loginWallet(owner)
    const otherToken = await loginWallet(Wallet.createRandom())
    for (const callbackUrl of ['https://blocked.example/hook', 'https://allowed.example/hook']) {
      expect((await request(app).post('/api/extensions/hooks').set('Authorization', `Bearer ${token}`)
        .send({ event: 'reputation.event.created', callbackUrl })).status).toBe(200)
    }
    await request(app).post('/api/reputation/events').set('Authorization', `Bearer ${token}`)
      .send({ wallet: owner.address, outcome: 'completed', paidMinutes: 1 })
    const originalOrigins = config.webhooks.allowedOrigins
    config.webhooks.allowedOrigins = ['https://allowed.example']
    const fetchMock = vi.spyOn(undici, 'fetch').mockResolvedValue({ ok: true })
    try {
      const process = (auth, body) => request(app).post('/api/ops/webhooks/process').set('Authorization', `Bearer ${auth}`).send(body)
      const first = await process(token, { dryRun: false, limit: 1 })
      expect(first.body.blocked).toBe(1)
      expect(first.body.nextCursor).toBe(first.body.results[0].id)
      const foreign = await process(otherToken, { cursor: first.body.nextCursor })
      expect(foreign.body.results).toEqual([])
      const second = await process(token, { dryRun: false, limit: 1, cursor: first.body.nextCursor })
      expect(second.body.results[0].status).toBe('delivered')
      expect(second.body.nextCursor).toBeNull()
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(fetchMock.mock.calls[0][0]).toBe('https://allowed.example/hook')
    } finally {
      fetchMock.mockRestore()
      config.webhooks.allowedOrigins = originalOrigins
    }
  })

  it('scopes webhook delivery visibility to hook owner', async () => {
    const owner = new Wallet('0xb7b9b97af72dcb1ff9d37a2b9712db4e8d42ce5ab9f8fb48f0d72f3c8dd7f5ad')
    const actor = new Wallet('0x58d30407ef8786fa130f820ec7d5a0f1a16c4fa83f7792fbeb6a8f9f9cc23544')
    const outsider = new Wallet('0xa74773cd26c07e98d53caecc5c659f3d70c25db513a7bcc8673de76979cb0a2c')
    const ownerToken = await loginWallet(owner)
    const actorToken = await loginWallet(actor)
    const outsiderToken = await loginWallet(outsider)

    const hookResponse = await request(app)
      .post('/api/extensions/hooks')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ event: 'reputation.event.created', callbackUrl: 'https://example.com/visibility-hook' })

    expect(hookResponse.status).toBe(200)

    const eventResponse = await request(app)
      .post('/api/reputation/events')
      .set('Authorization', `Bearer ${actorToken}`)
      .send({
        wallet: owner.address,
        outcome: 'completed',
        paidMinutes: 15,
        expertise: ['backend']
      })

    expect(eventResponse.status).toBe(200)

    const outsiderDeliveries = await request(app)
      .get('/api/ops/webhooks/deliveries')
      .set('Authorization', `Bearer ${outsiderToken}`)

    expect(outsiderDeliveries.status).toBe(200)
    const leakedDelivery = outsiderDeliveries.body.deliveries.find((delivery) => delivery.hookId === hookResponse.body.hook.id)
    expect(leakedDelivery).toBeUndefined()
  })

  it('scopes queue job visibility to owner wallet', async () => {
    const owner = new Wallet('0x9514e4f267db2d453cff018bc73bec3f4c7c764ab965f0b970f2b646e4534a46')
    const outsider = new Wallet('0xb4ca1c0f55ca94f22f4b6ce66ccded9a3e2b64c651f722f0c0a53568f5e8a6e9')
    const ownerToken = await loginWallet(owner)
    const outsiderToken = await loginWallet(outsider)

    const queueCreateResponse = await request(app)
      .post('/api/ops/queue/jobs')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ type: 'reconcile_stream', payload: { streamId: '1' } })

    expect(queueCreateResponse.status).toBe(200)

    const outsiderQueueResponse = await request(app)
      .get('/api/ops/queue/jobs')
      .set('Authorization', `Bearer ${outsiderToken}`)

    expect(outsiderQueueResponse.status).toBe(200)
    const leakedJob = outsiderQueueResponse.body.jobs.find((job) => job.id === queueCreateResponse.body.job.id)
    expect(leakedJob).toBeUndefined()
  })

  it('retries failed queue jobs through ops retry endpoint', async () => {
    const owner = new Wallet('0xf4cc0214d75a76a67c90fbf89f8f275561370f8033fb4a5e65e8f4be59cb0f84')
    const token = await loginWallet(owner)

    const queueCreateResponse = await request(app)
      .post('/api/ops/queue/jobs')
      .set('Authorization', `Bearer ${token}`)
      .send({ type: 'reconcile_stream', payload: { streamId: 'missing-stream' }, maxAttempts: 1 })

    expect(queueCreateResponse.status).toBe(200)

    const processResponse = await request(app)
      .post('/api/ops/queue/process')
      .set('Authorization', `Bearer ${token}`)
      .send({})

    expect(processResponse.status).toBe(200)

    const retryResponse = await request(app)
      .post(`/api/ops/queue/jobs/${queueCreateResponse.body.job.id}/retry`)
      .set('Authorization', `Bearer ${token}`)
      .send({})

    expect(retryResponse.status).toBe(200)
    expect(retryResponse.body.job.status).toBe('pending')
    expect(retryResponse.body.job.attempts).toBe(0)
  })

  it('bounds queue processing and continues without exposing another owner', async () => {
    const token = await loginWallet(Wallet.createRandom())
    const outsiderToken = await loginWallet(Wallet.createRandom())
    const create = (type) => request(app).post('/api/ops/queue/jobs')
      .set('Authorization', `Bearer ${token}`).send({ type, payload: { streamId: 'missing' }, maxAttempts: 1 })
    const ids = []
    for (const type of ['unknown_type', 'reconcile_stream', 'reconcile_stream']) {
      const response = await create(type)
      expect(response.status).toBe(200)
      ids.push(response.body.job.id)
    }
    const process = (auth, body) => request(app).post('/api/ops/queue/process').set('Authorization', `Bearer ${auth}`).send(body)
    const first = await process(token, { limit: 2 })
    expect(first.body.results.map((item) => item.id)).toEqual(ids.slice(0, 2))
    expect(first.body.results[0]).toMatchObject({ status: 'dead', error: 'unsupported_job_type' })
    expect(first.body.nextCursor).toBe(ids[1])
    expect((await process(outsiderToken, { cursor: first.body.nextCursor })).body.results).toEqual([])
    const second = await process(token, { limit: 2, cursor: first.body.nextCursor })
    expect(second.body.results.map((item) => item.id)).toEqual(ids.slice(2))
    expect(second.body.nextCursor).toBeNull()
    for (const body of [{ limit: 0 }, { limit: 101 }, { limit: '2' }, { cursor: '0' }, { cursor: 1 }]) {
      expect((await process(token, body)).status).toBe(400)
    }
  })

  it('retries failed webhook deliveries through ops retry endpoint', async () => {
    const owner = new Wallet('0x8ca89dc1aa20496e6bb84d355efd4f53a85fa6d75c3c77f882f9d3c2e7f4f9a1')
    const actor = new Wallet('0x851884dd6d5faf074a976f98b6cc3992e1367b9341ab9ceaa4beca2cc8d7704f')
    const ownerToken = await loginWallet(owner)
    const actorToken = await loginWallet(actor)
    const originalMaxAttempts = config.webhooks.maxAttempts
    const originalOrigins = config.webhooks.allowedOrigins

    try {
      config.webhooks.maxAttempts = 1
      config.webhooks.allowedOrigins = ['https://example.com']
      vi.spyOn(undici, 'fetch').mockResolvedValue({ ok: false, status: 503 })

      const hookResponse = await request(app)
        .post('/api/extensions/hooks')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ event: 'reputation.event.created', callbackUrl: 'https://example.com/hook' })

      expect(hookResponse.status).toBe(200)

      const eventResponse = await request(app)
        .post('/api/reputation/events')
        .set('Authorization', `Bearer ${actorToken}`)
        .send({
          wallet: owner.address,
          outcome: 'completed',
          paidMinutes: 21,
          expertise: ['backend']
        })

      expect(eventResponse.status).toBe(200)

      const processResponse = await request(app)
        .post('/api/ops/webhooks/process')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ dryRun: false })

      expect(processResponse.status).toBe(200)
      expect(processResponse.body.processed).toBeGreaterThan(0)

      const deliveriesResponse = await request(app)
        .get('/api/ops/webhooks/deliveries')
        .set('Authorization', `Bearer ${ownerToken}`)

      expect(deliveriesResponse.status).toBe(200)
      const failedDelivery = deliveriesResponse.body.deliveries.find((delivery) => delivery.hookId === hookResponse.body.hook.id)
      expect(failedDelivery).toBeDefined()
      expect(['failed', 'dead']).toContain(failedDelivery.status)

      const retryResponse = await request(app)
        .post(`/api/ops/webhooks/deliveries/${failedDelivery.id}/retry`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({})

      expect(retryResponse.status).toBe(200)
      expect(retryResponse.body.delivery.status).toBe('pending')
      expect(retryResponse.body.delivery.attempts).toBe(0)
    } finally {
      vi.restoreAllMocks()
      config.webhooks.maxAttempts = originalMaxAttempts
      config.webhooks.allowedOrigins = originalOrigins
    }
  })

  it('persists runtime state through ops endpoint', async () => {
    const user = new Wallet('0x2f517e876e2633ac2dcdf5f6a11a95a38d2dd59af09ee4b5f7fa4dbca6055ea8')
    const token = await loginWallet(user)
    const originalStateFilePath = config.state.filePath
    const stateFilePath = '/tmp/paytray-state-persist-test.json'

    try {
      config.state.filePath = stateFilePath

      await request(app)
        .post('/api/profiles')
        .set('Authorization', `Bearer ${token}`)
        .send({
          name: 'Persisted Expert',
          bio: 'Ensures durable state persistence works',
          hourlyRate: 175,
          expertise: ['state', 'persistence'],
          timezone: 'UTC',
          languages: ['en'],
          chainPreference: 8453
        })

      const persistResponse = await request(app)
        .post('/api/ops/state/persist')
        .set('Authorization', `Bearer ${token}`)
        .send({})

      expect(persistResponse.status).toBe(200)
      expect(persistResponse.body.success).toBe(true)
      expect(persistResponse.body.path).toBe(stateFilePath)

      const persistedState = JSON.parse(await fs.readFile(stateFilePath, 'utf8'))
      expect(persistedState.version).toBe(2)
      expect(Array.isArray(persistedState.profiles)).toBe(true)
      expect(persistedState.profiles.some(([wallet]) => wallet === user.address.toLowerCase())).toBe(true)
    } finally {
      config.state.filePath = originalStateFilePath
    }
  })

  it('creates and retrieves an engagement contract', async () => {
    const client = new Wallet('0x0101010101010101010101010101010101010101010101010101010101010101')
    const expert = new Wallet('0x0202020202020202020202020202020202020202020202020202020202020202')
    const clientToken = await loginWallet(client)

    const createResponse = await request(app)
      .post('/api/contracts')
      .set('Authorization', `Bearer ${clientToken}`)
      .send({
        expertWallet: expert.address,
        scope: 'DeFi protocol audit and strategy advisory',
        pricingMode: 'hourly',
        rate: 200,
        currency: 'USDC',
        expectedDuration: 3600,
        cancellationPolicy: '24h_notice'
      })

    expect(createResponse.status).toBe(200)
    expect(createResponse.body.success).toBe(true)
    expect(createResponse.body.contract.status).toBe('active')
    expect(createResponse.body.contract.clientWallet).toBe(client.address.toLowerCase())
    expect(createResponse.body.contract.pricingMode).toBe('hourly')

    const contractId = createResponse.body.contract.id

    const expertToken = await loginWallet(expert)
    const getResponse = await request(app)
      .get(`/api/contracts/${contractId}`)
      .set('Authorization', `Bearer ${expertToken}`)

    expect(getResponse.status).toBe(200)
    expect(getResponse.body.contract.id).toBe(contractId)
  })

  it('closes an engagement contract with outcome and auto-creates reputation event', async () => {
    const client = new Wallet('0x0303030303030303030303030303030303030303030303030303030303030303')
    const expert = new Wallet('0x0404040404040404040404040404040404040404040404040404040404040404')
    const clientToken = await loginWallet(client)

    const createResponse = await request(app)
      .post('/api/contracts')
      .set('Authorization', `Bearer ${clientToken}`)
      .send({
        expertWallet: expert.address,
        scope: 'Smart contract security review',
        pricingMode: 'fixed',
        rate: 5000,
        currency: 'USDC',
        expectedDuration: 7200
      })

    expect(createResponse.status).toBe(200)
    const contractId = createResponse.body.contract.id

    const closeResponse = await request(app)
      .post(`/api/contracts/${contractId}/close`)
      .set('Authorization', `Bearer ${clientToken}`)
      .send({
        outcome: 'completed',
        paidMinutes: 120,
        expertise: ['security', 'solidity']
      })

    expect(closeResponse.status).toBe(200)
    expect(closeResponse.body.contract.status).toBe('closed')
    expect(closeResponse.body.contract.outcome).toBe('completed')
    expect(closeResponse.body.reputationEvent).toBeDefined()
    expect(closeResponse.body.reputationEvent.outcome).toBe('completed')
    expect(closeResponse.body.reputationEvent.contractId).toBe(contractId)
  })

  it('records separate immutable participant assertions without training the learner', async () => {
    const client = Wallet.createRandom()
    const expert = Wallet.createRandom()
    const clientToken = await loginWallet(client)
    const expertToken = await loginWallet(expert)
    const outsiderToken = await loginWallet(Wallet.createRandom())
    const create = await request(app).post('/api/contracts').set('Authorization', `Bearer ${clientToken}`)
      .send({ expertWallet: expert.address, scope: 'advisory', pricingMode: 'fixed', rate: 10 })
    expect(create.status).toBe(200)
    const id = create.body.contract.id
    const path = `/api/contracts/${id}/outcome-assertions`
    const post = (token, outcome) => request(app).post(path).set('Authorization', `Bearer ${token}`).send({ outcome })
    expect((await post(clientToken, 'completed')).status).toBe(409)
    expect((await post(outsiderToken, 'completed')).status).toBe(403)
    expect((await request(app).get(path).set('Authorization', `Bearer ${outsiderToken}`)).status).toBe(403)
    expect((await request(app).post(`/api/contracts/${id}/close`).set('Authorization', `Bearer ${clientToken}`)
      .send({ outcome: 'completed' })).status).toBe(200)
    expect((await post(clientToken, 'COMPLETED')).status).toBe(400)
    const before = await request(app).get('/api/intelligence/learning/status').set('Authorization', `Bearer ${clientToken}`)
    const first = await post(clientToken, 'completed')
    expect(first.body.assertions).toMatchObject({
      client: { wallet: client.address.toLowerCase(), outcome: 'completed' },
      expert: null, agreement: 'incomplete', trusted: false
    })
    const replay = await post(clientToken, 'completed')
    expect(replay.body.created).toBe(false)
    expect(replay.body.assertions.client.assertedAt).toBe(first.body.assertions.client.assertedAt)
    expect((await post(clientToken, 'cancelled')).status).toBe(409)
    const second = await post(expertToken, 'no_show')
    expect(second.body.assertions).toMatchObject({ agreement: 'disagreed', trusted: false })
    const after = await request(app).get('/api/intelligence/learning/status').set('Authorization', `Bearer ${clientToken}`)
    expect(after.body.learning.samples).toBe(before.body.learning.samples)

    const another = await request(app).post('/api/contracts').set('Authorization', `Bearer ${clientToken}`)
      .send({ expertWallet: expert.address, scope: 'review', pricingMode: 'fixed', rate: 10 })
    const anotherPath = `/api/contracts/${another.body.contract.id}`
    await request(app).post(`${anotherPath}/close`).set('Authorization', `Bearer ${clientToken}`).send({ outcome: 'completed' })
    const assertions = (token) => request(app).post(`${anotherPath}/outcome-assertions`)
      .set('Authorization', `Bearer ${token}`).send({ outcome: 'completed' })
    const both = await Promise.all([assertions(clientToken), assertions(expertToken)])
    expect(both.map((response) => response.status)).toEqual([200, 200])
    const summary = await request(app).get(`${anotherPath}/outcome-assertions`).set('Authorization', `Bearer ${clientToken}`)
    expect(summary.body.assertions).toMatchObject({ agreement: 'agreed', trusted: false, trustReason: 'settlement_and_identity_unverified' })

    const self = await request(app).post('/api/contracts').set('Authorization', `Bearer ${clientToken}`)
      .send({ expertWallet: client.address, scope: 'self', pricingMode: 'fixed', rate: 10 })
    await request(app).post(`/api/contracts/${self.body.contract.id}/close`).set('Authorization', `Bearer ${clientToken}`)
      .send({ outcome: 'completed' })
    expect((await request(app).post(`/api/contracts/${self.body.contract.id}/outcome-assertions`)
      .set('Authorization', `Bearer ${clientToken}`).send({ outcome: 'completed' })).status).toBe(409)
  })

  it('returns an error on assertion persistence failure and flushes an identical retry', async () => {
    const client = Wallet.createRandom()
    const token = await loginWallet(client)
    const contract = await request(app).post('/api/contracts').set('Authorization', `Bearer ${token}`)
      .send({ expertWallet: Wallet.createRandom().address, scope: 'review', pricingMode: 'fixed', rate: 10 })
    const path = `/api/contracts/${contract.body.contract.id}`
    await request(app).post(`${path}/close`).set('Authorization', `Bearer ${token}`).send({ outcome: 'completed' })
    const dir = await fs.mkdtemp('/tmp/paytray-assertion-')
    const previousPath = config.state.filePath
    config.state.filePath = `${dir}/state.json`
    const rename = vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('assertion save failed'))
    try {
      const post = () => request(app).post(`${path}/outcome-assertions`).set('Authorization', `Bearer ${token}`).send({ outcome: 'completed' })
      expect((await post()).status).toBe(500)
      const retry = await post()
      expect(retry.status).toBe(200)
      expect(retry.body.created).toBe(false)
      const snapshot = JSON.parse(await fs.readFile(config.state.filePath, 'utf8'))
      const saved = snapshot.engagementContracts.find(([id]) => id === contract.body.contract.id)[1]
      expect(saved.outcomeAssertions.client).toEqual(retry.body.assertions.client)
    } finally {
      rename.mockRestore()
      config.state.filePath = previousPath
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('disputes an active engagement contract', async () => {
    const client = new Wallet('0x0505050505050505050505050505050505050505050505050505050505050505')
    const expert = new Wallet('0x0606060606060606060606060606060606060606060606060606060606060606')
    const clientToken = await loginWallet(client)

    const createResponse = await request(app)
      .post('/api/contracts')
      .set('Authorization', `Bearer ${clientToken}`)
      .send({
        expertWallet: expert.address,
        scope: 'Tokenomics design',
        pricingMode: 'hourly',
        rate: 300,
        currency: 'USDC'
      })

    expect(createResponse.status).toBe(200)
    const contractId = createResponse.body.contract.id

    const disputeResponse = await request(app)
      .post(`/api/contracts/${contractId}/dispute`)
      .set('Authorization', `Bearer ${clientToken}`)
      .send({ reason: 'Deliverables not met as agreed in scope' })

    expect(disputeResponse.status).toBe(200)
    expect(disputeResponse.body.contract.status).toBe('disputed')
    expect(disputeResponse.body.contract.disputeReason).toBeTruthy()

    const doubleDisputeResponse = await request(app)
      .post(`/api/contracts/${contractId}/dispute`)
      .set('Authorization', `Bearer ${clientToken}`)
      .send({ reason: 'Again' })

    expect(doubleDisputeResponse.status).toBe(409)
  })

  it('restricts contract visibility to participating wallets', async () => {
    const client = new Wallet('0x0707070707070707070707070707070707070707070707070707070707070707')
    const expert = new Wallet('0x0808080808080808080808080808080808080808080808080808080808080808')
    const outsider = new Wallet('0x0909090909090909090909090909090909090909090909090909090909090909')
    const clientToken = await loginWallet(client)
    const outsiderToken = await loginWallet(outsider)

    const createResponse = await request(app)
      .post('/api/contracts')
      .set('Authorization', `Bearer ${clientToken}`)
      .send({
        expertWallet: expert.address,
        scope: 'Private advisory',
        pricingMode: 'fixed',
        rate: 1000,
        currency: 'USDC'
      })

    expect(createResponse.status).toBe(200)
    const contractId = createResponse.body.contract.id

    const forbiddenResponse = await request(app)
      .get(`/api/contracts/${contractId}`)
      .set('Authorization', `Bearer ${outsiderToken}`)

    expect(forbiddenResponse.status).toBe(403)
  })

  it('admin creates and resolves a trust signal', async () => {
    const adminWallet = new Wallet('0x0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a')
    const targetWallet = new Wallet('0x0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b')
    const originalAdminWallets = config.auth.adminWallets

    try {
      config.auth.adminWallets = [adminWallet.address.toLowerCase()]
      const adminToken = await loginWallet(adminWallet)

      const flagResponse = await request(app)
        .post('/api/trust/signals')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          wallet: targetWallet.address,
          type: 'fraud_flag',
          severity: 'high',
          reason: 'Suspected wallet address spoofing in payment requests'
        })

      expect(flagResponse.status).toBe(200)
      expect(flagResponse.body.success).toBe(true)
      expect(flagResponse.body.signal.status).toBe('open')
      expect(flagResponse.body.signal.severity).toBe('high')

      const signalId = flagResponse.body.signal.id

      const resolveResponse = await request(app)
        .post(`/api/trust/signals/${signalId}/resolve`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ resolution: 'Reviewed and confirmed false positive after wallet verification' })

      expect(resolveResponse.status).toBe(200)
      expect(resolveResponse.body.signal.status).toBe('resolved')
      expect(resolveResponse.body.signal.resolvedAt).toBeTruthy()
    } finally {
      config.auth.adminWallets = originalAdminWallets
    }
  })

  it('rejects trust signal creation from non-admin wallet', async () => {
    const regularWallet = new Wallet('0x0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c')
    const targetWallet = new Wallet('0x0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d')
    const regularToken = await loginWallet(regularWallet)

    const response = await request(app)
      .post('/api/trust/signals')
      .set('Authorization', `Bearer ${regularToken}`)
      .send({
        wallet: targetWallet.address,
        type: 'manual_review',
        severity: 'low',
        reason: 'Suspicious activity'
      })

    expect(response.status).toBe(403)
  })

  it('synthesizes a conversation thread into a structured summary', async () => {
    const walletA = new Wallet('0x0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e')
    const walletB = new Wallet('0x0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f')
    const tokenA = await loginWallet(walletA)
    const tokenB = await loginWallet(walletB)

    await request(app)
      .post('/api/profiles')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ name: 'Synthesis Expert', bio: 'DeFi', hourlyRate: 100, expertise: ['defi'], timezone: 'UTC', languages: ['en'] })

    const matchResponse = await request(app)
      .post('/api/discovery/search')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ query: 'DeFi help', filters: { domain: 'defi' } })

    expect(matchResponse.status).toBe(200)
    const sessionId = matchResponse.body.matchSession.id

    await request(app)
      .post(`/api/matches/${sessionId}/select`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ expertWallet: walletB.address })

    const handoffResponse = await request(app)
      .post(`/api/matches/${sessionId}/handoff`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ expertWallet: walletB.address })

    expect(handoffResponse.status).toBe(200)
    const threadId = handoffResponse.body.thread.id

    await request(app)
      .post(`/api/threads/${threadId}/messages`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ text: 'I need help with liquidity strategy and DeFi protocol review. Action: send proposal by Friday.' })

    await request(app)
      .post(`/api/threads/${threadId}/messages`)
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ text: 'I will review the protocol and follow up with recommendations. Todo: complete audit next week.' })

    const synthResponse = await request(app)
      .post(`/api/intelligence/conversations/${threadId}/synthesize`)
      .set('Authorization', `Bearer ${tokenA}`)

    expect(synthResponse.status).toBe(200)
    expect(synthResponse.body.success).toBe(true)
    expect(synthResponse.body.synthesis.threadId).toBe(threadId)
    expect(synthResponse.body.synthesis.messageCount).toBe(2)
    expect(Array.isArray(synthResponse.body.synthesis.keyTopics)).toBe(true)
    expect(Array.isArray(synthResponse.body.synthesis.actionItems)).toBe(true)
    expect(synthResponse.body.synthesis.actionItems.length).toBeGreaterThan(0)
    expect(synthResponse.body.synthesis.suggestedFollowUp).toBeTruthy()
  })

  it('reputation events incrementally update ranking evaluation metrics', async () => {
    const actor = new Wallet('0x1010101010101010101010101010101010101010101010101010101010101010')
    const subject = new Wallet('0x1111111111111111111111111111111111111111111111111111111111111111')
    const actorToken = await loginWallet(actor)

    const beforeResponse = await request(app)
      .get('/api/intelligence/ranking/model')
      .set('Authorization', `Bearer ${actorToken}`)

    expect(beforeResponse.status).toBe(200)
    const beforeSize = beforeResponse.body.evaluation.sampleSize

    await request(app)
      .post('/api/reputation/events')
      .set('Authorization', `Bearer ${actorToken}`)
      .send({
        wallet: subject.address,
        outcome: 'completed',
        paidMinutes: 90,
        repeatBooking: true,
        expertise: ['solidity', 'audit']
      })

    const afterResponse = await request(app)
      .get('/api/intelligence/ranking/model')
      .set('Authorization', `Bearer ${actorToken}`)

    expect(afterResponse.status).toBe(200)
    expect(afterResponse.body.evaluation.sampleSize).toBe(beforeSize + 1)
    expect(afterResponse.body.evaluation.metrics.avgPaidMinutes).toBeGreaterThan(0)
  })

  it('disables ledger reconciliation even for administrators without changing balances', async () => {
    const sender = new Wallet('0x1212121212121212121212121212121212121212121212121212121212121212')
    const recipient = new Wallet('0x1313131313131313131313131313131313131313131313131313131313131313')
    const originalAdminWallets = config.auth.adminWallets
    config.auth.adminWallets = [sender.address.toLowerCase()]
    try {
      const senderToken = await loginWallet(sender)
      const recipientToken = await loginWallet(recipient)
      const streamResponse = await request(app)
        .post('/api/payments/streams')
        .set('Authorization', `Bearer ${senderToken}`)
        .send({ recipientWallet: recipient.address, token: 'USDC', amount: 50, duration: 3600, chainId: 8453 })
      expect(streamResponse.status).toBe(200)
      const streamId = streamResponse.body.stream.id
      for (const state of ['included', 'reflected']) {
        const response = await request(app)
          .post(`/api/payments/streams/${streamId}/confirm`)
          .set('Authorization', `Bearer ${senderToken}`)
          .send({ state })
        expect(response.status).toBe(200)
      }

      const ledger = () => request(app).get(`/api/ledger/${recipient.address}`).set('Authorization', `Bearer ${recipientToken}`)
      const before = await ledger()
      expect(before.status).toBe(200)
      const anonymous = await request(app).post('/api/ops/ledger/reconcile')
      expect(anonymous.status).toBe(401)
      const unauthorized = await request(app).post('/api/ops/ledger/reconcile').set('Authorization', `Bearer ${recipientToken}`)
      expect(unauthorized.status).toBe(403)
      for (let i = 0; i < 2; i += 1) {
        const response = await request(app).post('/api/ops/ledger/reconcile').set('Authorization', `Bearer ${senderToken}`)
        expect(response.status).toBe(503)
        expect(response.body.error).toContain('disabled')
      }
      const after = await ledger()
      expect(after.status).toBe(200)
      expect(after.body.entries).toEqual(before.body.entries)
    } finally {
      config.auth.adminWallets = originalAdminWallets
    }
  })

  it('rejects viewing another wallet ledger without admin scope', async () => {
    const walletA = new Wallet('0x1414141414141414141414141414141414141414141414141414141414141414')
    const walletB = new Wallet('0x1515151515151515151515151515151515151515151515151515151515151515')
    const tokenA = await loginWallet(walletA)

    const response = await request(app)
      .get(`/api/ledger/${walletB.address}`)
      .set('Authorization', `Bearer ${tokenA}`)

    expect(response.status).toBe(403)
  })

  it.each([
    ['creation', 'before rename'],
    ['creation', 'after rename'],
    ['resolution', 'before rename'],
    ['resolution', 'after rename']
  ])('reports %s snapshot failures %s without claiming rollback', async (transition, failurePoint) => {
    const dir = path.join(process.cwd(), `.dispute-failure-${randomUUID()}`)
    await fs.mkdir(dir)
    const previousPath = config.state.filePath
    const previousAdmins = config.auth.adminWallets
    const sender = Wallet.createRandom()
    const recipient = Wallet.createRandom()
    const admin = Wallet.createRandom()
    config.state.filePath = path.join(dir, 'state.json')
    config.auth.adminWallets = [admin.address.toLowerCase()]
    let failureSpy
    try {
      const senderToken = await loginWallet(sender)
      const adminToken = await loginWallet(admin)
      const created = await request(app).post('/api/payments/streams')
        .set('Authorization', `Bearer ${senderToken}`)
        .send({ recipientWallet: recipient.address, token: 'USDC', amount: 10, duration: 3600 })
      expect(created.status).toBe(200)
      const id = created.body.stream.id
      const route = `/api/payments/streams/${id}/dispute`
      const open = () => request(app).post(route).set('Authorization', `Bearer ${senderToken}`)
        .send({ reason: 'failed persistence test' })
      const resolve = () => request(app).post(`${route}/resolve`).set('Authorization', `Bearer ${adminToken}`)
        .send({ resolution: 'reviewed', outcome: 'upheld' })
      if (transition === 'resolution') expect((await open()).status).toBe(200)
      const before = JSON.parse(await fs.readFile(config.state.filePath, 'utf8'))
      const originalOpen = fs.open.bind(fs)
      if (failurePoint === 'before rename') {
        failureSpy = vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('injected rename failure'))
      } else {
        failureSpy = vi.spyOn(fs, 'open').mockImplementation(async (file, ...args) => {
          const handle = await originalOpen(file, ...args)
          if (file !== dir) return handle
          return {
            sync: async () => { throw new Error('injected directory sync failure') },
            close: () => handle.close()
          }
        })
      }
      const failed = await (transition === 'creation' ? open() : resolve())
      expect(failed.status).toBe(500)
      expect(failed.body.success).not.toBe(true)
      failureSpy.mockRestore()
      failureSpy = null

      const read = await request(app).get(`/api/payments/streams/${id}`)
        .set('Authorization', `Bearer ${senderToken}`)
      const expectedStatus = transition === 'creation' ? 'open' : 'upheld'
      expect(read.body.stream.disputeState.status).toBe(expectedStatus)
      expect((await (transition === 'creation' ? open() : resolve())).status).toBe(409)
      const after = JSON.parse(await fs.readFile(config.state.filePath, 'utf8'))
      const savedStream = (snapshot) => snapshot.paymentStreams.find(([key]) => key === id)[1]
      if (failurePoint === 'before rename') {
        expect(savedStream(after).disputeState).toEqual(savedStream(before).disputeState)
      } else {
        expect(savedStream(after).disputeState.status).toBe(expectedStatus)
      }
      const persist = await request(app).post('/api/ops/state/persist')
        .set('Authorization', `Bearer ${adminToken}`).send({})
      expect(persist.status).toBe(200)
      const retried = JSON.parse(await fs.readFile(config.state.filePath, 'utf8'))
      expect(savedStream(retried).disputeState).toEqual(read.body.stream.disputeState)
      expect(retried.trustSignals.filter(([, signal]) =>
        signal.reason === `Payment stream ${id} disputed: failed persistence test`)).toHaveLength(1)
    } finally {
      if (failureSpy) failureSpy.mockRestore()
      config.state.filePath = previousPath
      config.auth.adminWallets = previousAdmins
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('opens a payment dispute and resolves it as admin', async () => {
    const disputeSender = new Wallet('0x1616161616161616161616161616161616161616161616161616161616161616')
    const disputeRecipient = new Wallet('0x1717171717171717171717171717171717171717171717171717171717171717')
    const adminWallet = new Wallet('0x1818181818181818181818181818181818181818181818181818181818181818')
    const senderToken = await loginWallet(disputeSender)
    const originalAdminWallets = config.auth.adminWallets

    try {
      config.auth.adminWallets = [adminWallet.address.toLowerCase()]
      const adminToken = await loginWallet(adminWallet)

      const streamResponse = await request(app)
        .post('/api/payments/streams')
        .set('Authorization', `Bearer ${senderToken}`)
        .send({ recipientWallet: disputeRecipient.address, token: 'USDC', amount: 25, duration: 1800, chainId: 8453 })

      expect(streamResponse.status).toBe(200)
      const streamId = streamResponse.body.stream.id

      const disputeResponse = await request(app)
        .post(`/api/payments/streams/${streamId}/dispute`)
        .set('Authorization', `Bearer ${senderToken}`)
        .send({ reason: 'Recipient wallet address does not match agreed counterparty' })

      expect(disputeResponse.status).toBe(200)
      expect(disputeResponse.body.disputeState.status).toBe('open')
      expect(disputeResponse.body.disputeState.raisedBy).toBe(disputeSender.address.toLowerCase())

      const duplicateResponse = await request(app)
        .post(`/api/payments/streams/${streamId}/dispute`)
        .set('Authorization', `Bearer ${senderToken}`)
        .send({ reason: 'Again' })

      expect(duplicateResponse.status).toBe(409)

      const resolveResponse = await request(app)
        .post(`/api/payments/streams/${streamId}/dispute/resolve`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ resolution: 'Reviewed transaction evidence; dispute dismissed', outcome: 'dismissed' })

      expect(resolveResponse.status).toBe(200)
      expect(resolveResponse.body.disputeState.status).toBe('dismissed')
      expect(resolveResponse.body.disputeState.resolvedAt).toBeTruthy()
    } finally {
      config.auth.adminWallets = originalAdminWallets
    }
  })

  it('sets expert availability and filters discovery by available day', async () => {
    const expert = new Wallet('0x1919191919191919191919191919191919191919191919191919191919191919')
    const searcher = new Wallet('0x2020202020202020202020202020202020202020202020202020202020202020')
    const expertToken = await loginWallet(expert)
    const searcherToken = await loginWallet(searcher)

    await request(app)
      .post('/api/profiles')
      .set('Authorization', `Bearer ${expertToken}`)
      .send({ name: 'Available Expert', bio: 'NFT strategy', hourlyRate: 80, expertise: ['nft'], timezone: 'UTC', languages: ['en'] })

    const availResponse = await request(app)
      .put(`/api/profiles/${expert.address}/availability`)
      .set('Authorization', `Bearer ${expertToken}`)
      .send({ days: ['mon', 'wed', 'fri'], hoursStart: 9, hoursEnd: 17 })

    expect(availResponse.status).toBe(200)
    expect(availResponse.body.availability.days).toContain('mon')

    const matchResponse = await request(app)
      .post('/api/discovery/search')
      .set('Authorization', `Bearer ${searcherToken}`)
      .send({ query: 'NFT help', filters: { domain: 'nft' }, availableDay: 'mon' })

    expect(matchResponse.status).toBe(200)
    const found = matchResponse.body.candidates.some((c) => c.profile.wallet === expert.address.toLowerCase())
    expect(found).toBe(true)

    const noMatchResponse = await request(app)
      .post('/api/discovery/search')
      .set('Authorization', `Bearer ${searcherToken}`)
      .send({ query: 'NFT help', filters: { domain: 'nft' }, availableDay: 'sat' })

    expect(noMatchResponse.status).toBe(200)
    const notFound = noMatchResponse.body.candidates.every((c) => c.profile.wallet !== expert.address.toLowerCase())
    expect(notFound).toBe(true)
  })

  it('links and retrieves social identity for a wallet', async () => {
    const wallet = new Wallet('0x2121212121212121212121212121212121212121212121212121212121212121')
    const token = await loginWallet(wallet)

    const linkResponse = await request(app)
      .post('/api/identity/link')
      .set('Authorization', `Bearer ${token}`)
      .send({ platform: 'github', handle: 'peerstream-dev' })

    expect(linkResponse.status).toBe(200)
    expect(linkResponse.body.link.platform).toBe('github')
    expect(linkResponse.body.link.handle).toBe('peerstream-dev')

    const duplicateResponse = await request(app)
      .post('/api/identity/link')
      .set('Authorization', `Bearer ${token}`)
      .send({ platform: 'github', handle: 'other-handle' })

    expect(duplicateResponse.status).toBe(409)

    const getResponse = await request(app)
      .get(`/api/identity/${wallet.address}`)

    expect(getResponse.status).toBe(200)
    expect(getResponse.body.links.length).toBeGreaterThanOrEqual(1)
    expect(getResponse.body.links[0].platform).toBe('github')
  })

  it('removes an identity link', async () => {
    const wallet = new Wallet('0x2222222222222222222222222222222222222222222222222222222222222222')
    const token = await loginWallet(wallet)

    const linkResponse = await request(app)
      .post('/api/identity/link')
      .set('Authorization', `Bearer ${token}`)
      .send({ platform: 'twitter', handle: '@peerstream' })

    expect(linkResponse.status).toBe(200)
    const linkId = linkResponse.body.link.id

    const deleteResponse = await request(app)
      .delete(`/api/identity/${linkId}`)
      .set('Authorization', `Bearer ${token}`)

    expect(deleteResponse.status).toBe(200)
    expect(deleteResponse.body.removed).toBe(linkId)

    const getResponse = await request(app)
      .get(`/api/identity/${wallet.address}`)

    expect(getResponse.status).toBe(200)
    const stillPresent = getResponse.body.links.some((l) => l.id === linkId)
    expect(stillPresent).toBe(false)
  })

  it('saves and retrieves session artifacts for a thread', async () => {
    const participantA = new Wallet('0x2323232323232323232323232323232323232323232323232323232323232323')
    const participantB = new Wallet('0x2424242424242424242424242424242424242424242424242424242424242424')
    const outsider = new Wallet('0x2525252525252525252525252525252525252525252525252525252525252525')
    const tokenA = await loginWallet(participantA)
    const tokenB = await loginWallet(participantB)
    const outsiderToken = await loginWallet(outsider)

    await request(app)
      .post('/api/profiles')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ name: 'Artifact Expert', bio: 'Web3 consulting', hourlyRate: 120, expertise: ['web3'], timezone: 'UTC', languages: ['en'] })

    const searchResponse = await request(app)
      .post('/api/discovery/search')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ query: 'Web3 consulting', filters: { domain: 'web3' } })

    expect(searchResponse.status).toBe(200)
    const sessionId = searchResponse.body.matchSession.id

    await request(app)
      .post(`/api/matches/${sessionId}/select`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ expertWallet: participantB.address })

    const handoffResponse = await request(app)
      .post(`/api/matches/${sessionId}/handoff`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ expertWallet: participantB.address })

    expect(handoffResponse.status).toBe(200)
    const threadId = handoffResponse.body.thread.id

    const artifactResponse = await request(app)
      .post('/api/sessions/artifacts')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ threadId, type: 'action_item', content: 'Review token allocation proposal by end of week' })

    expect(artifactResponse.status).toBe(200)
    expect(artifactResponse.body.artifact.type).toBe('action_item')
    expect(artifactResponse.body.artifact.threadId).toBe(threadId)

    const noteResponse = await request(app)
      .post('/api/sessions/artifacts')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ threadId, type: 'note', content: 'Client prefers Base chain for lower gas fees' })

    expect(noteResponse.status).toBe(200)

    const listResponse = await request(app)
      .get(`/api/sessions/${threadId}/artifacts`)
      .set('Authorization', `Bearer ${tokenA}`)

    expect(listResponse.status).toBe(200)
    expect(listResponse.body.count).toBe(2)
    expect(listResponse.body.artifacts[0].type).toBe('action_item')

    const forbiddenResponse = await request(app)
      .get(`/api/sessions/${threadId}/artifacts`)
      .set('Authorization', `Bearer ${outsiderToken}`)

    expect(forbiddenResponse.status).toBe(403)
  })
})

describe('Self-learning loop', () => {
  it('ignores self-reported outcomes for learning but records them as untrusted', async () => {
    const expert = Wallet.createRandom()
    const token = await loginWallet(expert)

    const before = await request(app).get('/api/intelligence/learning/status').set('Authorization', `Bearer ${token}`)
    const samplesBefore = before.body.learning.samples

    for (let i = 0; i < 5; i += 1) {
      const eventResponse = await request(app)
        .post('/api/reputation/events')
        .set('Authorization', `Bearer ${token}`)
        .send({ wallet: expert.address, outcome: 'completed', paidMinutes: 30, expertise: ['rust'] })
      expect(eventResponse.status).toBe(200)
      expect(eventResponse.body.event.trusted).toBe(false)
      expect(eventResponse.body.event.trustReason).toBe('no_stream')
      expect(eventResponse.body.learning).toBeNull()
    }

    const after = await request(app).get('/api/intelligence/learning/status').set('Authorization', `Bearer ${token}`)
    expect(after.body.learning.samples).toBe(samplesBefore)
  })
})

describe('Receipt verification and learning safety', () => {
  const HASH = `0x${'b'.repeat(64)}`

  function fakeVerifier(statusRef) {
    return { verify: async () => ({ status: statusRef.status, blockNumber: 1, blockHash: '0xabc', confirmations: 5 }) }
  }

  async function settle(sender, recipient, token) {
    const create = await request(app).post('/api/payments/streams').set('Authorization', `Bearer ${token}`)
      .send({ recipientWallet: recipient.address, token: 'USDC', amount: 5, duration: 1800 })
    expect(create.status).toBe(200)
    return create.body.stream.id
  }

  it('requires a receipt but does not learn from unverified settlement details', async () => {
    const sender = Wallet.createRandom()
    const recipient = Wallet.createRandom()
    const token = await loginWallet(sender)
    const recipientToken = await loginWallet(recipient)
    const statusRef = { status: 'included' }
    setChainVerifier(fakeVerifier(statusRef))

    try {
      const streamId = await settle(sender, recipient, token)
      const confirmUrl = `/api/payments/streams/${streamId}/confirm`

      const missingHash = await request(app).post(confirmUrl).set('Authorization', `Bearer ${token}`).send({ state: 'included' })
      expect(missingHash.status).toBe(400)

      statusRef.status = 'not_found'
      const notFound = await request(app).post(confirmUrl).set('Authorization', `Bearer ${token}`).send({ state: 'included', txHash: HASH })
      expect(notFound.status).toBe(409)

      statusRef.status = 'included'
      const included = await request(app).post(confirmUrl).set('Authorization', `Bearer ${token}`).send({ state: 'included', txHash: HASH })
      expect(included.status).toBe(200)

      const early = await request(app).post(confirmUrl).set('Authorization', `Bearer ${token}`).send({ state: 'reflected' })
      expect(early.status).toBe(409)

      const learnerBefore = (await request(app).get('/api/intelligence/learning/status').set('Authorization', `Bearer ${token}`)).body.risk.learning.samples

      statusRef.status = 'confirmed'
      const reflected = await request(app).post(confirmUrl).set('Authorization', `Bearer ${token}`).send({ state: 'reflected' })
      expect(reflected.status).toBe(200)

      const learnerAfter = (await request(app).get('/api/intelligence/learning/status').set('Authorization', `Bearer ${token}`)).body.risk.learning.samples
      expect(learnerAfter).toBe(learnerBefore)

      const selfReport = await request(app).post('/api/reputation/events').set('Authorization', `Bearer ${recipientToken}`)
        .send({ wallet: recipient.address, streamId, outcome: 'completed', paidMinutes: 30, expertise: ['rust'] })
      expect(selfReport.body.event.trustReason).toBe('reporter_not_counterparty')

      await request(app).post('/api/profiles').set('Authorization', `Bearer ${recipientToken}`)
        .send({ name: 'Settled Expert', bio: 'Rust', expertise: ['rust'], hourlyRate: 50 })

      const report = await request(app).post('/api/reputation/events').set('Authorization', `Bearer ${token}`)
        .send({ wallet: recipient.address, streamId, outcome: 'completed', paidMinutes: 30, expertise: ['rust'] })
      expect(report.body.event.trusted).toBe(false)
      expect(report.body.event.trustReason).toBe('settlement_details_unverified')
      expect(report.body.learning).toBeNull()

      const duplicate = await request(app).post('/api/reputation/events').set('Authorization', `Bearer ${token}`)
        .send({ wallet: recipient.address, streamId, outcome: 'completed', paidMinutes: 30, expertise: ['rust'] })
      expect(duplicate.body.event.trustReason).toBe('settlement_details_unverified')
    } finally {
      setChainVerifier(null)
    }
  })

  it('rejects reusing one transaction hash for a second stream', async () => {
    const sender = Wallet.createRandom()
    const recipient = Wallet.createRandom()
    const token = await loginWallet(sender)
    setChainVerifier(fakeVerifier({ status: 'included' }))
    try {
      const first = await settle(sender, recipient, token)
      const second = await settle(sender, recipient, token)
      const body = { state: 'included', txHash: `0x${'c'.repeat(64)}` }
      const ok = await request(app).post(`/api/payments/streams/${first}/confirm`).set('Authorization', `Bearer ${token}`).send(body)
      expect(ok.status).toBe(200)
      const reuse = await request(app).post(`/api/payments/streams/${second}/confirm`).set('Authorization', `Bearer ${token}`).send(body)
      expect(reuse.status).toBe(409)
    } finally {
      setChainVerifier(null)
    }
  })

  it('atomically binds a hash across concurrent confirmations', async () => {
    const sender = Wallet.createRandom()
    const recipient = Wallet.createRandom()
    const token = await loginWallet(sender)
    let arrivals = 0
    let release
    const gate = new Promise((resolve) => { release = resolve })
    setChainVerifier({
      verify: async () => {
        arrivals += 1
        if (arrivals === 2) release()
        await gate
        return { status: 'included', blockHash: '0xabc' }
      }
    })
    try {
      const first = await settle(sender, recipient, token)
      const second = await settle(sender, recipient, token)
      const body = { state: 'included', txHash: `0x${'d'.repeat(64)}` }
      const confirm = (id) => request(app).post(`/api/payments/streams/${id}/confirm`).set('Authorization', `Bearer ${token}`).send(body)
      const responses = await Promise.all([confirm(first), confirm(second)])
      expect(responses.map((response) => response.status).sort()).toEqual([200, 409])
    } finally {
      setChainVerifier(null)
    }
  })

  it('rejects reflection when the receipt block has changed', async () => {
    const sender = Wallet.createRandom()
    const recipient = Wallet.createRandom()
    const token = await loginWallet(sender)
    let blockHash = '0xaaa'
    setChainVerifier({ verify: async () => ({ status: 'confirmed', blockHash }) })
    try {
      const streamId = await settle(sender, recipient, token)
      const url = `/api/payments/streams/${streamId}/confirm`
      const included = await request(app).post(url).set('Authorization', `Bearer ${token}`).send({ state: 'included', txHash: `0x${'e'.repeat(64)}` })
      expect(included.status).toBe(200)
      blockHash = '0xbbb'
      const reflected = await request(app).post(url).set('Authorization', `Bearer ${token}`).send({ state: 'reflected' })
      expect(reflected.status).toBe(409)
      const stream = await request(app).get(`/api/payments/streams/${streamId}`).set('Authorization', `Bearer ${token}`)
      expect(stream.body.stream.confirmationState).toBe('included')
    } finally {
      setChainVerifier(null)
    }
  })

  it('rejects a receipt from a non-canonical block before either transition', async () => {
    const sender = Wallet.createRandom()
    const token = await loginWallet(sender)
    const txHash = `0x${'9'.repeat(64)}`
    const blockHash = `0x${'a'.repeat(64)}`
    let canonicalHash = `0x${'b'.repeat(64)}`
    const verifier = new ChainVerifier({
      getNetwork: async () => ({ chainId: BigInt(config.payments.settlementChainId) }),
      getTransactionReceipt: async () => ({ status: 1, hash: txHash, blockNumber: 99, blockHash }),
      getBlockNumber: async () => 101,
      getBlock: async () => ({ number: 99, hash: canonicalHash })
    })
    setChainVerifier(verifier)
    try {
      const streamId = await settle(sender, Wallet.createRandom(), token)
      const url = `/api/payments/streams/${streamId}/confirm`
      const confirm = (state) => request(app).post(url).set('Authorization', `Bearer ${token}`)
        .send({ state, txHash })
      expect((await confirm('included')).status).toBe(409)
      expect((await request(app).get(`/api/payments/streams/${streamId}`).set('Authorization', `Bearer ${token}`)).body.stream.confirmationState).toBe('submitted')
      canonicalHash = blockHash
      expect((await confirm('included')).status).toBe(200)
      canonicalHash = `0x${'c'.repeat(64)}`
      expect((await confirm('reflected')).status).toBe(409)
      const stream = await request(app).get(`/api/payments/streams/${streamId}`).set('Authorization', `Bearer ${token}`)
      expect(stream.body.stream.confirmationState).toBe('included')
      expect(stream.body.stream.reflectedAt).toBeNull()
    } finally {
      setChainVerifier(null)
    }
  })

  it('does not acknowledge confirmation when the transaction binding cannot be saved', async () => {
    const sender = Wallet.createRandom()
    const token = await loginWallet(sender)
    const streamId = await settle(sender, Wallet.createRandom(), token)
    const txHash = `0x${'8'.repeat(64)}`
    setChainVerifier(fakeVerifier({ status: 'included' }))
    const originalPath = config.state.filePath
    const dir = await fs.mkdtemp('/tmp/paytray-confirm-')
    config.state.filePath = `${dir}/state.json`
    const rename = vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('confirmation save failed'))
    try {
      const response = await request(app).post(`/api/payments/streams/${streamId}/confirm`)
        .set('Authorization', `Bearer ${token}`).send({ state: 'included', txHash })
      expect(response.status).toBe(500)
      const stream = await request(app).get(`/api/payments/streams/${streamId}`).set('Authorization', `Bearer ${token}`)
      expect(stream.body.stream).toMatchObject({ confirmationState: 'included', txHash })
      const persisted = await request(app).post('/api/ops/state/persist').set('Authorization', `Bearer ${token}`).send({})
      expect(persisted.status).toBe(200)
      const snapshot = JSON.parse(await fs.readFile(config.state.filePath, 'utf8'))
      expect(snapshot.paymentStreams.find(([id]) => id === streamId)[1]).toMatchObject({ confirmationState: 'included', txHash })
    } finally {
      rename.mockRestore()
      config.state.filePath = originalPath
      setChainVerifier(null)
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('passes the stream chain to the verifier', async () => {
    const sender = Wallet.createRandom()
    const recipient = Wallet.createRandom()
    const token = await loginWallet(sender)
    let expectedChainId
    setChainVerifier({
      verify: async (hash, options) => {
        expectedChainId = options.expectedChainId
        return { status: 'mismatch', reason: 'unexpected_chain' }
      }
    })
    try {
      const streamId = await settle(sender, recipient, token)
      const response = await request(app).post(`/api/payments/streams/${streamId}/confirm`)
        .set('Authorization', `Bearer ${token}`)
        .send({ state: 'included', txHash: `0x${'f'.repeat(64)}` })
      expect(response.status).toBe(409)
      expect(expectedChainId).toBe(config.payments.settlementChainId)
    } finally {
      setChainVerifier(null)
    }
  })

  it('fails closed when reflecting a legacy inclusion without a recorded transaction', async () => {
    const sender = Wallet.createRandom()
    const recipient = Wallet.createRandom()
    const token = await loginWallet(sender)
    const streamId = await settle(sender, recipient, token)
    const url = `/api/payments/streams/${streamId}/confirm`
    const included = await request(app).post(url).set('Authorization', `Bearer ${token}`).send({ state: 'included' })
    expect(included.status).toBe(200)
    setChainVerifier({ verify: async () => ({ status: 'confirmed', blockHash: '0xabc' }) })
    try {
      const reflected = await request(app).post(url).set('Authorization', `Bearer ${token}`).send({ state: 'reflected' })
      expect(reflected.status).toBe(400)
    } finally {
      setChainVerifier(null)
    }
  })

  it('does not downgrade receipt verification when the RPC disappears', async () => {
    const sender = Wallet.createRandom()
    const token = await loginWallet(sender)
    const streamId = await settle(sender, Wallet.createRandom(), token)
    const url = `/api/payments/streams/${streamId}/confirm`
    const txHash = `0x${'7'.repeat(64)}`
    const confirm = (body) => request(app).post(url).set('Authorization', `Bearer ${token}`).send(body)
    setChainVerifier(fakeVerifier({ status: 'confirmed' }))
    try {
      expect((await confirm({ state: 'included', txHash })).status).toBe(200)
      expect((await confirm({ state: 'reflected', txHash: `0x${'6'.repeat(64)}` })).status).toBe(409)
      expect((await confirm({ state: 'reflected', txHash: { hash: txHash } })).status).toBe(400)
      setChainVerifier(null)
      const missing = await confirm({ state: 'reflected' })
      expect(missing.status).toBe(503)
      expect(missing.body.error).toContain('no RPC')
      const stream = await request(app).get(`/api/payments/streams/${streamId}`).set('Authorization', `Bearer ${token}`)
      expect(stream.body.stream).toMatchObject({
        confirmationState: 'included', txHash, chainVerification: { status: 'confirmed' }
      })
      setChainVerifier(fakeVerifier({ status: 'confirmed' }))
      expect((await confirm({ state: 'reflected', txHash: txHash.toUpperCase().replace('0X', '0x') })).status).toBe(200)
    } finally {
      setChainVerifier(null)
    }
  })

  it('does not silently ignore a transaction hash when no verifier is configured', async () => {
    const sender = Wallet.createRandom()
    const token = await loginWallet(sender)
    const streamId = await settle(sender, Wallet.createRandom(), token)
    const url = `/api/payments/streams/${streamId}/confirm`
    const post = (body) => request(app).post(url).set('Authorization', `Bearer ${token}`).send(body)
    expect((await post({ state: 'included', txHash: 'invalid' })).status).toBe(400)
    expect((await post({ state: 'included', txHash: `0x${'5'.repeat(64)}` })).status).toBe(503)
    const stream = await request(app).get(`/api/payments/streams/${streamId}`).set('Authorization', `Bearer ${token}`)
    expect(stream.body.stream.confirmationState).toBe('submitted')
    expect((await post({ state: 'included' })).status).toBe(200)
    expect((await post({ state: 'reflected' })).status).toBe(200)
  })

  it('does not learn risk from streams confirmed without on-chain verification', async () => {
    const sender = Wallet.createRandom()
    const recipient = Wallet.createRandom()
    const token = await loginWallet(sender)
    const before = (await request(app).get('/api/intelligence/learning/status').set('Authorization', `Bearer ${token}`)).body.risk.learning.samples
    const streamId = await settle(sender, recipient, token)
    for (const state of ['included', 'reflected']) {
      const response = await request(app).post(`/api/payments/streams/${streamId}/confirm`).set('Authorization', `Bearer ${token}`).send({ state })
      expect(response.status).toBe(200)
    }
    const after = (await request(app).get('/api/intelligence/learning/status').set('Authorization', `Bearer ${token}`)).body.risk.learning.samples
    expect(after).toBe(before)
  })
})

describe('Adaptive risk, self-review and metrics', () => {
  it('runs self-review, exports metrics and leaves risk learner untouched by unverified streams', async () => {
    const sender = Wallet.createRandom()
    const recipient = Wallet.createRandom()
    const token = await loginWallet(sender)

    const before = await request(app)
      .get('/api/intelligence/learning/status')
      .set('Authorization', `Bearer ${token}`)
    const riskBefore = before.body.risk.learning.samples

    const create = await request(app)
      .post('/api/payments/streams')
      .set('Authorization', `Bearer ${token}`)
      .send({ recipientWallet: recipient.address, token: 'USDC', amount: 5, duration: 1800 })
    expect(create.status).toBe(200)
    expect(create.body.risk.ruleScore).toBeDefined()
    expect(create.body.risk.learnedScore).toBeGreaterThanOrEqual(0)

    const streamId = create.body.stream.id
    for (const state of ['included', 'reflected']) {
      const confirm = await request(app)
        .post(`/api/payments/streams/${streamId}/confirm`)
        .set('Authorization', `Bearer ${token}`)
        .send({ state })
      expect(confirm.status).toBe(200)
    }

    const after = await request(app)
      .get('/api/intelligence/learning/status')
      .set('Authorization', `Bearer ${token}`)
    expect(after.body.risk.learning.samples).toBe(riskBefore)

    const review = await request(app)
      .post('/api/intelligence/learning/review')
      .set('Authorization', `Bearer ${token}`)
    expect(review.status).toBe(200)
    expect(review.body.selfReview.runs).toBeGreaterThanOrEqual(1)

    const metrics = await request(app)
      .get('/metrics')
      .set('Authorization', `Bearer ${token}`)
    expect(metrics.status).toBe(200)
    expect(metrics.text).toContain('paytray_ranking_samples')
    expect(metrics.text).toContain('paytray_risk_samples')
  })

  describe('Decision safety boundaries', () => {
    it('enforces the current admin allowlist for existing and refreshed sessions', async () => {
      const owner = Wallet.createRandom()
      const other = Wallet.createRandom()
      const originalAdmins = config.auth.adminWallets
      try {
        config.auth.adminWallets = [owner.address.toLowerCase()]
        const tokens = await loginTokens(owner)
        const adminAction = (token) => request(app).post('/api/trust/signals')
          .set('Authorization', `Bearer ${token}`)
          .send({ wallet: other.address, type: 'fraud_flag', reason: 'review' })
        const foreignLedger = (token) => request(app).get(`/api/ledger/${other.address}`)
          .set('Authorization', `Bearer ${token}`)
        expect((await adminAction(tokens.accessToken)).status).toBe(200)
        config.auth.adminWallets = []
        expect((await adminAction(tokens.accessToken)).status).toBe(403)
        expect((await foreignLedger(tokens.accessToken)).status).toBe(403)
        expect((await request(app).get('/api/auth/sessions').set('Authorization', `Bearer ${tokens.accessToken}`)).status).toBe(200)
        const rotated = await request(app).post('/api/auth/refresh').send({ refreshToken: tokens.refreshToken })
        expect(rotated.status).toBe(200)
        const newer = rotated.body.tokens
        expect((await adminAction(newer.accessToken)).status).toBe(403)
        config.auth.adminWallets = [owner.address.toLowerCase()]
        expect((await adminAction(newer.accessToken)).status).toBe(403)
        const rotatedAgain = await request(app).post('/api/auth/refresh').send({ refreshToken: newer.refreshToken })
        expect(rotatedAgain.status).toBe(200)
        expect((await adminAction(rotatedAgain.body.tokens.accessToken)).status).toBe(403)
        expect((await adminAction(tokens.accessToken)).status).toBe(200)
        expect((await adminAction(await loginWallet(owner))).status).toBe(200)
      } finally {
        config.auth.adminWallets = originalAdmins
      }
    })

    it('rejects refresh tokens and sessionless tokens on access endpoints', async () => {
      const wallet = Wallet.createRandom()
      const forged = generateTokenPair('user', wallet.address.toLowerCase(), ['ops:*'])
      expect((await request(app).get('/api/ops/slo').set('Authorization', `Bearer ${forged.accessToken}`)).status).toBe(401)

      const tokens = await loginTokens(wallet)
      expect((await request(app).get('/api/ops/slo').set('Authorization', `Bearer ${tokens.accessToken}`)).status).toBe(200)
      expect((await request(app).get('/api/ops/slo').set('Authorization', `Bearer ${tokens.refreshToken}`)).status).toBe(401)
    })

    it('rotates refresh tokens, detects reuse and revokes the family', async () => {
      const wallet = Wallet.createRandom()
      const first = await loginTokens(wallet)

      const rotated = await request(app).post('/api/auth/refresh').send({ refreshToken: first.refreshToken })
      expect(rotated.status).toBe(200)
      const second = rotated.body.tokens
      expect((await request(app).get('/api/ops/slo').set('Authorization', `Bearer ${second.accessToken}`)).status).toBe(200)

      const replay = await request(app).post('/api/auth/refresh').send({ refreshToken: first.refreshToken })
      expect(replay.status).toBe(401)

      expect((await request(app).get('/api/ops/slo').set('Authorization', `Bearer ${second.accessToken}`)).status).toBe(401)
      expect((await request(app).post('/api/auth/refresh').send({ refreshToken: second.refreshToken })).status).toBe(401)
    })

    it('retains valid long-lived sessions through reviews and shorter-TTL rotations', async () => {
      const previousAccessTTL = config.jwt.accessTokenTTL
      const previousRefreshTTL = config.jwt.refreshTokenTTL
      let now = Date.now()
      const start = now
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
      try {
        config.jwt.accessTokenTTL = '45d'
        config.jwt.refreshTokenTTL = '30d'
        const tokens = await loginTokens(Wallet.createRandom())
        now = start + 8 * 86400000
        expect((await request(app).post('/api/intelligence/learning/review')
          .set('Authorization', `Bearer ${tokens.accessToken}`).send({})).status).toBe(200)
        config.jwt.accessTokenTTL = '1h'
        config.jwt.refreshTokenTTL = '1h'
        const refreshed = await request(app).post('/api/auth/refresh').send({ refreshToken: tokens.refreshToken })
        expect(refreshed.status).toBe(200)
        now = start + 10 * 86400000
        expect((await request(app).post('/api/intelligence/learning/review')
          .set('Authorization', `Bearer ${tokens.accessToken}`).send({})).status).toBe(200)
        expect((await request(app).get('/api/ops/slo').set('Authorization', `Bearer ${tokens.accessToken}`)).status).toBe(200)
      } finally {
        clock.mockRestore()
        config.jwt.accessTokenTTL = previousAccessTTL
        config.jwt.refreshTokenTTL = previousRefreshTTL
      }
    })

    it('does not issue login tokens when session persistence fails', async () => {
      const wallet = Wallet.createRandom()
      const challenge = await createChallenge(wallet.address)
      const signature = await wallet.signMessage(challenge.message)
      const originalPath = config.state.filePath
      const dir = await fs.mkdtemp('/tmp/paytray-session-')
      config.state.filePath = dir
      try {
        const login = await request(app).post('/api/auth/login').send({
          wallet: wallet.address, signature, challengeId: challenge.id, message: challenge.message
        })
        expect(login.status).toBe(500)
        expect(login.body.tokens).toBeUndefined()
      } finally {
        config.state.filePath = originalPath
        await fs.rm(dir, { recursive: true, force: true })
      }
    })

    it('fails refresh and logout instead of acknowledging failed persistence', async () => {
      const tokens = await loginTokens(Wallet.createRandom())
      const originalPath = config.state.filePath
      const dir = await fs.mkdtemp('/tmp/paytray-session-')
      config.state.filePath = dir
      try {
        const refresh = await request(app).post('/api/auth/refresh').send({ refreshToken: tokens.refreshToken })
        expect(refresh.status).toBe(500)
        expect(refresh.body.tokens).toBeUndefined()
        const logout = await request(app).post('/api/auth/logout').set('Authorization', `Bearer ${tokens.accessToken}`)
        expect(logout.status).toBe(500)
        expect(logout.body.success).not.toBe(true)
        const after = await request(app).get('/api/auth/sessions').set('Authorization', `Bearer ${tokens.accessToken}`)
        expect(after.status).toBe(401)
      } finally {
        config.state.filePath = originalPath
        await fs.rm(dir, { recursive: true, force: true })
      }
    })

    it('refresh endpoint rejects access tokens and malformed input', async () => {
      const tokens = await loginTokens(Wallet.createRandom())
      expect((await request(app).post('/api/auth/refresh').send({ refreshToken: tokens.accessToken })).status).toBe(401)
      expect((await request(app).post('/api/auth/refresh').send({})).status).toBe(401)
    })

    it('logout revokes only that session; logout-all revokes every session', async () => {
      const wallet = Wallet.createRandom()
      const a = await loginTokens(wallet)
      const b = await loginTokens(wallet)

      expect((await request(app).post('/api/auth/logout').set('Authorization', `Bearer ${a.accessToken}`)).status).toBe(200)
      expect((await request(app).get('/api/ops/slo').set('Authorization', `Bearer ${a.accessToken}`)).status).toBe(401)
      expect((await request(app).get('/api/ops/slo').set('Authorization', `Bearer ${b.accessToken}`)).status).toBe(200)

      const listed = await request(app).get('/api/auth/sessions').set('Authorization', `Bearer ${b.accessToken}`)
      expect(listed.body.sessions.length).toBeGreaterThanOrEqual(2)

      const all = await request(app).post('/api/auth/logout-all').set('Authorization', `Bearer ${b.accessToken}`)
      expect(all.body.revoked).toBeGreaterThanOrEqual(1)
      expect((await request(app).get('/api/ops/slo').set('Authorization', `Bearer ${b.accessToken}`)).status).toBe(401)
    })

    it('bounds expertise on both profile write routes without changing existing profiles', async () => {
      const owner = Wallet.createRandom()
      const token = await loginWallet(owner)
      const base = { name: 'Bounded Skills', expertise: Array(50).fill('x'.repeat(128)) }
      const create = (url, body) => request(app).post(url).set('Authorization', `Bearer ${token}`).send(body)
      expect((await create('/api/profiles', base)).status).toBe(200)
      expect((await create(`/api/profiles/${owner.address}`, base)).status).toBe(200)
      for (const url of ['/api/profiles', `/api/profiles/${owner.address}`]) {
        expect((await create(url, { ...base, expertise: Array(51).fill('rust') })).status).toBe(400)
        expect((await create(url, { ...base, expertise: ['x'.repeat(129)] })).status).toBe(400)
      }
      const profile = await request(app).get(`/api/profiles/${owner.address}`)
      expect(profile.body.profile.expertise).toEqual(base.expertise)
    })

    it('validates discovery domain input and keeps lexical matches informational', async () => {
      const expert = Wallet.createRandom()
      const expertToken = await loginWallet(expert)
      const searchToken = await loginWallet(Wallet.createRandom())
      const profile = await request(app).post('/api/profiles')
        .set('Authorization', `Bearer ${expertToken}`)
        .send({ name: 'ML Expert', expertise: ['machine learning'], hourlyRate: 50 })
      expect(profile.status).toBe(200)
      const search = (domain) => request(app).post('/api/discovery/search')
        .set('Authorization', `Bearer ${searchToken}`).send({ domain })
      const response = await search('ml')
      expect(response.status).toBe(200)
      const candidate = response.body.candidates.find((item) => item.profile.wallet === expert.address.toLowerCase())
      expect(candidate.semanticMatch).toBeGreaterThan(0.9)
      expect(candidate.scoreBreakdown.skillMatch).toBe(0)
      expect(candidate.rankScore).toBe(candidate.score)
      expect((await search('x'.repeat(257))).status).toBe(400)
      expect((await search({ value: 'ml' })).status).toBe(400)
    })

    it('does not let unverified reputation outcomes affect served discovery scores', async () => {
      const expert = Wallet.createRandom()
      const expertToken = await loginWallet(expert)
      const searchToken = await loginWallet(Wallet.createRandom())
      const profile = await request(app).post('/api/profiles')
        .set('Authorization', `Bearer ${expertToken}`)
        .send({ name: 'Safety Expert', bio: 'Outcome isolation', expertise: ['safety'], hourlyRate: 50 })
      expect(profile.status).toBe(200)
      const search = async () => {
        const response = await request(app).post('/api/discovery/search')
          .set('Authorization', `Bearer ${searchToken}`).send({ domain: 'safety' })
        expect(response.status).toBe(200)
        return response.body.candidates.find((candidate) => candidate.profile.wallet === expert.address.toLowerCase())
      }
      const before = await search()
      for (let i = 0; i < 30; i += 1) {
        const event = await request(app).post('/api/reputation/events')
          .set('Authorization', `Bearer ${expertToken}`)
          .send({ wallet: expert.address, outcome: 'completed', paidMinutes: 10, expertise: ['safety'] })
        expect(event.status).toBe(200)
      }
      const train = await request(app).post('/api/intelligence/ranking/train')
        .set('Authorization', `Bearer ${expertToken}`).send({})
      expect(train.status).toBe(200)
      const after = await search()
      expect(after.score).toBe(before.score)
      expect(after.rankScore).toBe(before.rankScore)
      expect(after.explorationBonus).toBe(0)
    expect(after.semanticMatch).toBeGreaterThan(0.9)
      const status = await request(app).get('/api/intelligence/learning/status')
        .set('Authorization', `Bearer ${expertToken}`)
      expect(status.body.mode).toBe('experimental_only')
    })

    it('keeps payment decisions on rules regardless of experimental model output', async () => {
      const sender = Wallet.createRandom()
      const token = await loginWallet(sender)
      const response = await request(app).post('/api/intelligence/risk/payments/score')
        .set('Authorization', `Bearer ${token}`)
        .send({ senderWallet: sender.address, recipientWallet: Wallet.createRandom().address, amount: 10, duration: 60, chainId: 8453 })
      expect(response.status).toBe(200)
      expect(response.body.score.riskScore).toBe(response.body.score.ruleScore)
      expect(response.body.score.learningTrust).toBe(0)
    })
  })

  it('rejects unauthenticated metrics access', async () => {
    const response = await request(app).get('/metrics')
    expect(response.status).toBe(401)
  })
})
