import { describe, expect, it } from 'vitest'
import { spawn } from 'child_process'
import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import { randomUUID } from 'crypto'
import { Wallet } from 'ethers'

async function startBackend(statePath, extraEnv = {}) {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: process.cwd(),
    env: { ...process.env, HOST: '127.0.0.1', PORT: '0', STATE_FILE_PATH: statePath, DATABASE_URL: '', CHAIN_RPC_URL: '', ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let output = ''
  child.stdout.on('data', (data) => { output += data.toString() })
  child.stderr.on('data', (data) => { output += data.toString() })
  const exited = new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code, signal) => resolve({ code, signal }))
  })
  try {
    await new Promise((resolve, reject) => {
      const timer = setInterval(() => {
        if (output.includes('PayTray backend skeleton started')) {
          clearInterval(timer)
          resolve()
        } else if (child.exitCode !== null || child.signalCode !== null) {
          clearInterval(timer)
          reject(new Error(`Backend exited during startup: ${output}`))
        }
      }, 20)
      setTimeout(() => {
        clearInterval(timer)
        reject(new Error(`Backend did not start: ${output}`))
      }, 5000).unref()
    })
  } catch (error) {
    child.kill('SIGTERM')
    await exited
    throw error
  }
  const started = output.split('\n').find((line) => line.includes('PayTray backend skeleton started'))
  const port = JSON.parse(started).data.port
  const health = await fetch(`http://127.0.0.1:${port}/health`)
  if (!health.ok) {
    child.kill('SIGTERM')
    await exited
    throw new Error(`Backend health returned ${health.status}`)
  }
  return { child, exited, url: `http://127.0.0.1:${port}`, getOutput: () => output }
}

async function expectQueueAttemptDiagnostics(server, token, invalid, exhausted) {
  const headers = { authorization: `Bearer ${token}` }
  const slo = await fetch(`${server.url}/api/ops/slo`, { headers })
  expect(slo.status).toBe(200)
  expect((await slo.json()).slo.operations.queue).toMatchObject({ invalidAttempts: invalid, exhaustedAttempts: exhausted })
  const metrics = await fetch(`${server.url}/metrics`, { headers })
  expect(metrics.status).toBe(200)
  const text = await metrics.text()
  expect(text).toContain(`paytray_queue_invalid_attempts ${invalid}\n`)
  expect(text).toContain(`paytray_queue_exhausted_attempts ${exhausted}\n`)
  const ether = await fetch(`${server.url}/api/ops/ether/assessment`, { headers })
  expect(ether.status).toBe(200)
  expect((await ether.json()).assessment.observations).toEqual(expect.arrayContaining([
    expect.objectContaining({ code: invalid ? 'QUEUE_INVALID_ATTEMPTS_PRESENT' : 'QUEUE_INVALID_ATTEMPTS_ZERO', value: invalid }),
    expect.objectContaining({ code: exhausted ? 'QUEUE_EXHAUSTED_ATTEMPTS_PRESENT' : 'QUEUE_EXHAUSTED_ATTEMPTS_ZERO', value: exhausted })
  ]))
}

describe('server shutdown persistence', () => {
  it('only requeues system reconciliation jobs when retry budget remains after manual review', async () => {
    const dir = path.join(process.cwd(), `.test-queue-reconcile-${randomUUID()}`)
    await fs.mkdir(dir)
    let server
    try {
      const statePath = path.join(dir, 'state.json')
      const admin = Wallet.createRandom()
      const stream = {
        id: '1', senderWallet: admin.address.toLowerCase(), recipientWallet: Wallet.createRandom().address.toLowerCase(),
        status: 'active', confirmationState: 'submitted', start_time: 100, stop_time: 200, amount: 10, withdrawn: 11
      }
      const availableStream = { ...stream, id: '2' }
      const invalidStream = { ...stream, id: '3' }
      const job = (id, attempts) => ({
        id, ownerWallet: null, type: 'reconcile_stream', payload: { streamId: id },
        status: 'manual_review', attempts, maxAttempts: 3
      })
      await fs.writeFile(statePath, JSON.stringify({
        version: 1, paymentStreams: [['1', stream], ['2', availableStream], ['3', invalidStream]],
        queueJobs: [['1', job('1', 3)], ['2', job('2', 2)], ['3', job('3', null)]]
      }))
      server = await startBackend(statePath, { ADMIN_WALLETS: admin.address })
      const post = (route, body, token) => fetch(`${server.url}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify(body)
      })
      const challenge = (await (await post('/api/auth/challenge', { wallet: admin.address })).json()).challenge
      const login = await post('/api/auth/login', {
        wallet: admin.address, challengeId: challenge.id, message: challenge.message,
        signature: await admin.signMessage(challenge.message)
      })
      expect(login.status).toBe(200)
      const token = (await login.json()).tokens.accessToken

      expect((await post('/api/ops/reconciliation/run', {}, token)).status).toBe(200)
      const list = await fetch(`${server.url}/api/ops/queue/jobs`, { headers: { authorization: `Bearer ${token}` } })
      const jobs = (await list.json()).jobs
      expect(jobs).toMatchObject([
        { id: '1', status: 'dead', attempts: 3, maxAttempts: 3 },
        { id: '2', status: 'pending', attempts: 2, maxAttempts: 3 },
        { id: '3', status: 'manual_review', attempts: null, maxAttempts: 3, lastError: 'invalid_queue_attempts' }
      ])
      const processed = await post('/api/ops/queue/process', {}, token)
      expect(processed.status).toBe(200)
      expect((await processed.json()).results).toMatchObject([{ id: '2', status: 'dead' }])

      const retry = await post('/api/ops/queue/jobs/1/retry', {}, token)
      expect(retry.status).toBe(200)
      expect((await retry.json()).job).toMatchObject({ status: 'pending', attempts: 0 })
    } finally {
      if (server && server.child.exitCode === null && server.child.signalCode === null) {
        server.child.kill('SIGTERM')
        await server.exited
      }
      await fs.rm(dir, { recursive: true, force: true })
    }
  }, 15000)

  it('refuses exhausted legacy queue jobs until an explicit retry resets their attempt cycle', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paytray-queue-exhausted-'))
    let server
    try {
      const statePath = path.join(dir, 'state.json')
      const owner = Wallet.createRandom()
      const wallet = owner.address.toLowerCase()
      const jobs = [
        ['1', { id: '1', ownerWallet: wallet, type: 'unknown', status: 'pending', attempts: 0, maxAttempts: 1 }],
        ['2', { id: '2', ownerWallet: wallet, type: 'unknown', status: 'failed', attempts: 1, maxAttempts: 1 }]
      ]
      await fs.writeFile(statePath, JSON.stringify({ version: 1, queueJobs: jobs }))
      server = await startBackend(statePath)
      const post = (route, body, token) => fetch(`${server.url}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body)
      })
      const challenge = (await (await post('/api/auth/challenge', { wallet: owner.address })).json()).challenge
      const login = await post('/api/auth/login', {
        wallet: owner.address, challengeId: challenge.id, message: challenge.message,
        signature: await owner.signMessage(challenge.message)
      })
      expect(login.status).toBe(200)
      const token = (await login.json()).tokens.accessToken
      await expectQueueAttemptDiagnostics(server, token, 0, 1)
      expect((await post('/api/ops/queue/process', { limit: 2 }, token)).status).toBe(503)
      const list = await fetch(`${server.url}/api/ops/queue/jobs`, { headers: { authorization: `Bearer ${token}` } })
      expect((await list.json()).jobs).toMatchObject(jobs.map(([, job]) => job))
      expect((await post('/api/ops/queue/jobs/2/retry', {}, token)).status).toBe(200)
      await expectQueueAttemptDiagnostics(server, token, 0, 0)
      const processed = await post('/api/ops/queue/process', { limit: 2 }, token)
      expect(processed.status).toBe(200)
      expect((await processed.json()).results.map((item) => item.status)).toEqual(['dead', 'dead'])
    } finally {
      if (server && server.child.exitCode === null && server.child.signalCode === null) {
        server.child.kill('SIGTERM')
        await server.exited
      }
      await fs.rm(dir, { recursive: true, force: true })
    }
  }, 15000)

  it('refuses an entire queue processing page containing malformed legacy attempts', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paytray-queue-legacy-'))
    let server
    try {
      const statePath = path.join(dir, 'state.json')
      const owner = Wallet.createRandom()
      const wallet = owner.address.toLowerCase()
      const jobs = [
        ['1', { id: '1', ownerWallet: wallet, type: 'unknown', status: 'pending', attempts: 0, maxAttempts: 1 }],
        ['2', { id: '2', ownerWallet: wallet, type: 'unknown', status: 'failed', attempts: 1, maxAttempts: null }]
      ]
      await fs.writeFile(statePath, JSON.stringify({ version: 1, queueJobs: jobs }))
      server = await startBackend(statePath)
      const post = (route, body, token) => fetch(`${server.url}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body)
      })
      const challenge = (await (await post('/api/auth/challenge', { wallet: owner.address })).json()).challenge
      const login = await post('/api/auth/login', {
        wallet: owner.address, challengeId: challenge.id, message: challenge.message,
        signature: await owner.signMessage(challenge.message)
      })
      expect(login.status).toBe(200)
      const token = (await login.json()).tokens.accessToken
      await expectQueueAttemptDiagnostics(server, token, 1, 0)
      const processed = await post('/api/ops/queue/process', { limit: 2 }, token)
      expect(processed.status).toBe(503)
      expect((await processed.json()).error).toContain('require reconciliation')
      expect((await post('/api/ops/queue/jobs/2/retry', {}, token)).status).toBe(503)
      const list = await fetch(`${server.url}/api/ops/queue/jobs`, { headers: { authorization: `Bearer ${token}` } })
      expect((await list.json()).jobs).toMatchObject(jobs.map(([, job]) => job))
    } finally {
      if (server && server.child.exitCode === null && server.child.signalCode === null) {
        server.child.kill('SIGTERM')
        await server.exited
      }
      await fs.rm(dir, { recursive: true, force: true })
    }
  }, 15000)

  it('restores acknowledged payment dispute creation and resolution after abrupt restarts', async () => {
    const dir = path.join(process.cwd(), `.dispute-restart-${randomUUID()}`)
    await fs.mkdir(dir)
    const processes = []
    try {
      const statePath = path.join(dir, 'state.json')
      const sender = Wallet.createRandom()
      const recipient = Wallet.createRandom()
      const admin = Wallet.createRandom()
      const env = { STATE_FLUSH_INTERVAL_MS: '600000', ADMIN_WALLETS: admin.address }
      let server = await startBackend(statePath, env)
      processes.push(server)
      const post = (route, body, token) => fetch(`${server.url}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body)
      })
      const login = async (wallet) => {
        const { challenge } = await (await post('/api/auth/challenge', { wallet: wallet.address })).json()
        const response = await post('/api/auth/login', {
          wallet: wallet.address, signature: await wallet.signMessage(challenge.message),
          challengeId: challenge.id, message: challenge.message
        })
        expect(response.status).toBe(200)
        return (await response.json()).tokens.accessToken
      }
      const senderToken = await login(sender)
      const adminToken = await login(admin)
      const create = await post('/api/payments/streams', {
        recipientWallet: recipient.address, token: 'USDC', amount: 10, duration: 3600
      }, senderToken)
      expect(create.status).toBe(200)
      const id = (await create.json()).stream.id
      const disputeRoute = `/api/payments/streams/${id}/dispute`
      expect((await post(disputeRoute, { reason: 'unauthorized' }, adminToken)).status).toBe(403)
      expect((await post(disputeRoute, { reason: ' ' }, senderToken)).status).toBe(400)
      expect((await post(`${disputeRoute}/resolve`, { resolution: 'premature' }, adminToken)).status).toBe(409)
      const opened = await post(disputeRoute, { reason: 'service issue' }, senderToken)
      expect(opened.status).toBe(200)
      const openState = (await opened.json()).disputeState
      server.child.kill('SIGKILL')
      expect((await server.exited).signal).toBe('SIGKILL')

      server = await startBackend(statePath, env)
      processes.push(server)
      const readStream = () => fetch(`${server.url}/api/payments/streams/${id}`, {
        headers: { authorization: `Bearer ${senderToken}` }
      })
      let restored = await readStream()
      expect(restored.status).toBe(200)
      expect((await restored.json()).stream.disputeState).toEqual(openState)
      const signals = await fetch(`${server.url}/api/trust/signals/${recipient.address}`, {
        headers: { authorization: `Bearer ${adminToken}` }
      })
      expect(signals.status).toBe(200)
      expect((await signals.json()).signals).toEqual([
        expect.objectContaining({ type: 'dispute_record', status: 'open', createdBy: sender.address.toLowerCase() })
      ])
      expect((await post(disputeRoute, { reason: 'again' }, senderToken)).status).toBe(409)
      expect((await post(`${disputeRoute}/resolve`, { resolution: 'dismissed' }, senderToken)).status).toBe(403)
      const resolved = await post(`${disputeRoute}/resolve`, { resolution: 'reviewed', outcome: 'dismissed' }, adminToken)
      expect(resolved.status).toBe(200)
      const resolvedState = (await resolved.json()).disputeState
      server.child.kill('SIGKILL')
      expect((await server.exited).signal).toBe('SIGKILL')

      server = await startBackend(statePath, env)
      processes.push(server)
      restored = await readStream()
      expect(restored.status).toBe(200)
      expect((await restored.json()).stream.disputeState).toEqual(resolvedState)
      expect((await post(`${disputeRoute}/resolve`, { resolution: 'again' }, adminToken)).status).toBe(409)
      expect((await post(disputeRoute, { reason: 'again' }, senderToken)).status).toBe(409)
      const snapshot = JSON.parse(await fs.readFile(statePath, 'utf8'))
      expect(snapshot.trustSignals).toHaveLength(1)
      expect(snapshot.idHighWater.trustSignals).toBe(1)
    } finally {
      for (const process of processes) {
        if (process.child.exitCode === null && process.child.signalCode === null) process.child.kill('SIGTERM')
        await process.exited
      }
      await fs.rm(dir, { recursive: true, force: true })
    }
  }, 20000)

  it('persists experimental ranking training on a subsequent scheduled snapshot', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paytray-ranking-snapshot-'))
    let server
    try {
      const statePath = path.join(dir, 'state.json')
      server = await startBackend(statePath, { STATE_FLUSH_INTERVAL_MS: '100', LEARNING_MUTATION_ENABLED: 'true' })
      const owner = Wallet.createRandom()
      const post = (route, body, token) => fetch(`${server.url}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body)
      })
      const { challenge } = await (await post('/api/auth/challenge', { wallet: owner.address })).json()
      const login = await post('/api/auth/login', {
        wallet: owner.address, signature: await owner.signMessage(challenge.message),
        challengeId: challenge.id, message: challenge.message
      })
      expect(login.status).toBe(200)
      const token = (await login.json()).tokens.accessToken
      const previous = JSON.parse(await fs.readFile(statePath, 'utf8')).rankingModel.version
      const training = await post('/api/intelligence/ranking/train', {}, token)
      expect(training.status).toBe(200)
      const version = (await training.json()).model.version
      expect(version).toBe(previous + 1)
      let savedVersion
      const deadline = Date.now() + 5000
      do {
        await new Promise((resolve) => setTimeout(resolve, 50))
        savedVersion = JSON.parse(await fs.readFile(statePath, 'utf8')).rankingModel.version
      } while (savedVersion !== version && Date.now() < deadline)
      expect(savedVersion).toBe(version)
      server.child.kill('SIGKILL')
      expect((await server.exited).signal).toBe('SIGKILL')
      server = await startBackend(statePath, { LEARNING_MUTATION_ENABLED: 'true' })
      const model = await fetch(`${server.url}/api/intelligence/ranking/model`, {
        headers: { authorization: `Bearer ${token}` }
      })
      expect(model.status).toBe(200)
      expect((await model.json()).model.version).toBe(version)
    } finally {
      if (server && server.child.exitCode === null && server.child.signalCode === null) {
        server.child.kill('SIGTERM')
        await server.exited
      }
      await fs.rm(dir, { recursive: true, force: true })
    }
  }, 15000)

  it('persists keyed and unkeyed prototype withdrawals and deduplicates keyed retries after crashes', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paytray-withdraw-restart-'))
    let server
    try {
      const statePath = path.join(dir, 'state.json')
      const owner = Wallet.createRandom()
      const wallet = owner.address.toLowerCase()
      await fs.writeFile(statePath, JSON.stringify({
        version: 1, paymentStreams: [['1', {
          id: '1', senderWallet: wallet, recipientWallet: wallet, status: 'active',
          confirmationState: 'submitted', start_time: 1, stop_time: 2, amount: 10, withdrawn: 0
        }]]
      }))
      const env = { STATE_FLUSH_INTERVAL_MS: '600000' }
      server = await startBackend(statePath, env)
      const post = (route, body, token, key) => fetch(`${server.url}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(key ? { 'x-idempotency-key': key } : {}) },
        body: JSON.stringify(body)
      })
      const { challenge } = await (await post('/api/auth/challenge', { wallet })).json()
      const login = await post('/api/auth/login', {
        wallet, signature: await owner.signMessage(challenge.message),
        challengeId: challenge.id, message: challenge.message
      })
      expect(login.status).toBe(200)
      const token = (await login.json()).tokens.accessToken
      const route = '/api/payments/streams/1/withdraw'
      const request = (amount, key) => post(route, { amount }, token, key)
      const first = await request(2, 'withdraw-1')
      expect(first.status).toBe(200)
      expect((await first.json()).idempotentReplay).toBe(false)
      server.child.kill('SIGKILL')
      expect((await server.exited).signal).toBe('SIGKILL')
      server = await startBackend(statePath, env)
      const replay = await request(2, 'withdraw-1')
      expect(replay.status).toBe(200)
      expect((await replay.json()).idempotentReplay).toBe(true)
      expect((await request(3, 'withdraw-1')).status).toBe(409)
      expect((await request(1)).status).toBe(200)
      server.child.kill('SIGKILL')
      expect((await server.exited).signal).toBe('SIGKILL')
      server = await startBackend(statePath, env)
      const snapshot = JSON.parse(await fs.readFile(statePath, 'utf8'))
      expect(snapshot.paymentStreams[0][1].withdrawn).toBe(3)
      expect(snapshot.paymentWithdrawIdempotency).toHaveLength(1)
      const responses = await Promise.all([request(1, 'withdraw-2'), request(1, 'withdraw-2')])
      expect(responses.map((response) => response.status)).toEqual([200, 200])
      expect((await Promise.all(responses.map((response) => response.json()))).map((body) => body.idempotentReplay).sort())
        .toEqual([false, true])
      expect(JSON.parse(await fs.readFile(statePath, 'utf8')).paymentStreams[0][1].withdrawn).toBe(4)
    } finally {
      if (server && server.child.exitCode === null && server.child.signalCode === null) {
        server.child.kill('SIGTERM')
        await server.exited
      }
      await fs.rm(dir, { recursive: true, force: true })
    }
  }, 20000)

  it('preserves deleted identity high-water marks across abrupt restarts, including legacy snapshots', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paytray-id-watermark-'))
    let server
    try {
      const statePath = path.join(dir, 'state.json')
      const owner = Wallet.createRandom()
      const wallet = owner.address.toLowerCase()
      await fs.writeFile(statePath, JSON.stringify({
        version: 1, identityLinks: [['9', { id: '9', wallet, platform: 'github', handle: 'old' }]]
      }))
      const env = { STATE_FLUSH_INTERVAL_MS: '600000' }
      server = await startBackend(statePath, env)
      const request = (route, method, body, token) => fetch(`${server.url}${route}`, {
        method,
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {})
      })
      const post = (route, body, token) => request(route, 'POST', body, token)
      const { challenge } = await (await post('/api/auth/challenge', { wallet })).json()
      const login = await post('/api/auth/login', {
        wallet, signature: await owner.signMessage(challenge.message),
        challengeId: challenge.id, message: challenge.message
      })
      expect(login.status).toBe(200)
      const token = (await login.json()).tokens.accessToken
      expect((await request('/api/identity/9', 'DELETE', null, token)).status).toBe(200)
      server.child.kill('SIGKILL')
      expect((await server.exited).signal).toBe('SIGKILL')
      expect(JSON.parse(await fs.readFile(statePath, 'utf8')).idHighWater.identityLinks).toBe(9)
      server = await startBackend(statePath, env)
      const link = await post('/api/identity/link', { platform: 'github', handle: 'new' }, token)
      expect(link.status).toBe(200)
      expect((await link.json()).link.id).toBe('10')
      server.child.kill('SIGKILL')
      expect((await server.exited).signal).toBe('SIGKILL')
      server = await startBackend(statePath, env)
      expect((await request('/api/identity/10', 'DELETE', null, token)).status).toBe(200)
      server.child.kill('SIGKILL')
      expect((await server.exited).signal).toBe('SIGKILL')
      server = await startBackend(statePath, env)
      const next = await post('/api/identity/link', { platform: 'github', handle: 'next' }, token)
      expect(next.status).toBe(200)
      expect((await next.json()).link.id).toBe('11')
      const snapshot = JSON.parse(await fs.readFile(statePath, 'utf8'))
      expect(snapshot.idHighWater.identityLinks).toBe(11)
    } finally {
      if (server && server.child.exitCode === null && server.child.signalCode === null) {
        server.child.kill('SIGTERM')
        await server.exited
      }
      await fs.rm(dir, { recursive: true, force: true })
    }
  }, 20000)

  it('retains restored high-water marks through unrelated saves and reconciles them with existing records', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paytray-id-watermark-restore-'))
    let server
    try {
      const statePath = path.join(dir, 'state.json')
      const owner = Wallet.createRandom()
      const wallet = owner.address.toLowerCase()
      await fs.writeFile(statePath, JSON.stringify({
        version: 1, idHighWater: { reputationEvents: 50, queueJobs: 60, calls: 99 },
        queueJobs: [['70', { id: '70', ownerWallet: wallet, type: 'old', status: 'pending', payload: {} }]]
      }))
      const env = { STATE_FLUSH_INTERVAL_MS: '600000' }
      server = await startBackend(statePath, env)
      const post = (route, body, token) => fetch(`${server.url}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body)
      })
      const { challenge } = await (await post('/api/auth/challenge', { wallet })).json()
      const login = await post('/api/auth/login', {
        wallet, signature: await owner.signMessage(challenge.message),
        challengeId: challenge.id, message: challenge.message
      })
      expect(login.status).toBe(200)
      const token = (await login.json()).tokens.accessToken
      const before = JSON.parse(await fs.readFile(statePath, 'utf8'))
      expect(before.idHighWater).toMatchObject({ reputationEvents: 50, queueJobs: 60, calls: 99 })
      const event = await post('/api/reputation/events', { wallet, outcome: 'completed' }, token)
      expect(event.status).toBe(200)
      expect((await event.json()).event.id).toBe('51')
      const job = await post('/api/ops/queue/jobs', { type: 'new' }, token)
      expect(job.status).toBe(200)
      expect((await job.json()).job.id).toBe('71')
      server.child.kill('SIGKILL')
      expect((await server.exited).signal).toBe('SIGKILL')
      server = await startBackend(statePath, env)
      const snapshot = JSON.parse(await fs.readFile(statePath, 'utf8'))
      expect(snapshot.idHighWater).toMatchObject({ reputationEvents: 51, queueJobs: 71, calls: 99 })
      const next = await post('/api/reputation/events', { wallet, outcome: 'completed' }, token)
      expect(next.status).toBe(200)
      expect((await next.json()).event.id).toBe('52')
    } finally {
      if (server && server.child.exitCode === null && server.child.signalCode === null) {
        server.child.kill('SIGTERM')
        await server.exited
      }
      await fs.rm(dir, { recursive: true, force: true })
    }
  }, 20000)

  it('reports identity write failures without claiming rollback of in-memory changes', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paytray-id-save-failure-'))
    let server
    try {
      const statePath = path.join(dir, 'state.json')
      const backupPath = path.join(dir, 'backup.json')
      const owner = Wallet.createRandom()
      const wallet = owner.address.toLowerCase()
      server = await startBackend(statePath, { STATE_FLUSH_INTERVAL_MS: '600000' })
      const request = (route, method, body, token) => fetch(`${server.url}${route}`, {
        method,
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {})
      })
      const post = (route, body, token) => request(route, 'POST', body, token)
      const { challenge } = await (await post('/api/auth/challenge', { wallet })).json()
      const login = await post('/api/auth/login', {
        wallet, signature: await owner.signMessage(challenge.message),
        challengeId: challenge.id, message: challenge.message
      })
      expect(login.status).toBe(200)
      const token = (await login.json()).tokens.accessToken
      await fs.rename(statePath, backupPath)
      await fs.mkdir(statePath)
      expect((await post('/api/identity/link', { platform: 'github', handle: 'new' }, token)).status).toBe(500)
      expect((await request('/api/identity/1', 'DELETE', null, token)).status).toBe(500)
      await fs.rmdir(statePath)
      await fs.rename(backupPath, statePath)
      expect((await post('/api/ops/state/persist', {}, token)).status).toBe(200)
      const snapshot = JSON.parse(await fs.readFile(statePath, 'utf8'))
      expect(snapshot.identityLinks).toEqual([])
      expect(snapshot.idHighWater.identityLinks).toBe(1)
      server.child.kill('SIGKILL')
      expect((await server.exited).signal).toBe('SIGKILL')
      server = await startBackend(statePath, { STATE_FLUSH_INTERVAL_MS: '600000' })
      const next = await post('/api/identity/link', { platform: 'github', handle: 'next' }, token)
      expect(next.status).toBe(200)
      expect((await next.json()).link.id).toBe('2')
    } finally {
      if (server && server.child.exitCode === null && server.child.signalCode === null) {
        server.child.kill('SIGTERM')
        await server.exited
      }
      await fs.rm(dir, { recursive: true, force: true })
    }
  }, 20000)

  it('persists each acknowledged webhook-producing transition and its complete delivery batch after a crash', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paytray-event-durable-'))
    let server
    try {
      const statePath = path.join(dir, 'state.json')
      const owner = Wallet.createRandom()
      const wallet = owner.address.toLowerCase()
      const events = ['match.handoff.created', 'reputation.event.created', 'payment.stream.reflected', 'contract.closed', 'contract.disputed']
      const hooks = events.flatMap((event, index) => [0, 1].map((offset) => {
        const id = String(index * 2 + offset + 1)
        return [id, { id, ownerWallet: wallet, event, callbackUrl: 'https://example.com/hook' }]
      }))
      await fs.writeFile(statePath, JSON.stringify({
        version: 1, extensionHooks: hooks,
        matchSessions: [['1', { id: '1', requesterWallet: wallet, selectedWallet: wallet, filters: {} }]],
        paymentStreams: [['1', {
          id: '1', senderWallet: wallet, recipientWallet: wallet, confirmationState: 'included',
          includedAt: '2026-01-01T00:00:00.000Z', status: 'active', amount: 1, token: 'TEST', chainId: 1
        }]],
        engagementContracts: ['1', '2'].map((id) => [id, {
          id, clientWallet: wallet, expertWallet: wallet, status: 'active'
        }])
      }))
      const env = { STATE_FLUSH_INTERVAL_MS: '600000', CHAIN_REQUIRE_VERIFICATION: 'false' }
      server = await startBackend(statePath, env)
      const post = (route, body, token) => fetch(`${server.url}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body)
      })
      const { challenge } = await (await post('/api/auth/challenge', { wallet })).json()
      const login = await post('/api/auth/login', {
        wallet, signature: await owner.signMessage(challenge.message),
        challengeId: challenge.id, message: challenge.message
      })
      expect(login.status).toBe(200)
      const token = (await login.json()).tokens.accessToken
      const operations = [
        ['/api/matches/1/handoff', {}],
        ['/api/reputation/events', { wallet, outcome: 'completed' }],
        ['/api/payments/streams/1/confirm', { state: 'reflected' }],
        ['/api/contracts/1/close', { outcome: 'completed' }],
        ['/api/contracts/2/dispute', { reason: 'test' }]
      ]
      for (const [index, [route, body]] of operations.entries()) {
        expect((await post(route, body, token)).status, route).toBe(200)
        server.child.kill('SIGKILL')
        expect((await server.exited).signal).toBe('SIGKILL')
        const state = JSON.parse(await fs.readFile(statePath, 'utf8'))
        expect(state.webhookDeliveries).toHaveLength((index + 1) * 2)
        expect(state.webhookDeliveries.slice(index * 2).map(([, delivery]) => delivery.event)).toEqual([events[index], events[index]])
        if (index === 0) expect(state.conversationThreads).toHaveLength(1)
        if (index === 1) expect(state.reputationEvents).toHaveLength(1)
        if (index === 2) expect(state.paymentStreams[0][1].confirmationState).toBe('reflected')
        if (index === 3) {
          expect(state.engagementContracts[0][1].status).toBe('closed')
          expect(state.reputationEvents).toHaveLength(2)
        }
        if (index === 4) expect(state.engagementContracts[1][1].status).toBe('disputed')
        server = await startBackend(statePath, env)
      }
    } finally {
      if (server && server.child.exitCode === null && server.child.signalCode === null) {
        server.child.kill('SIGTERM')
        await server.exited
      }
      await fs.rm(dir, { recursive: true, force: true })
    }
  }, 30000)

  it('reports webhook-producing transition save failures and retains dirty changes for a later flush', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paytray-event-save-failure-'))
    let server
    try {
      const statePath = path.join(dir, 'state.json')
      const backupPath = path.join(dir, 'backup.json')
      const owner = Wallet.createRandom()
      const wallet = owner.address.toLowerCase()
      const events = ['match.handoff.created', 'reputation.event.created', 'payment.stream.reflected', 'contract.closed', 'contract.disputed']
      await fs.writeFile(statePath, JSON.stringify({
        version: 1,
        extensionHooks: events.map((event, index) => {
          const id = String(index + 1)
          return [id, { id, ownerWallet: wallet, event, callbackUrl: 'https://example.com/hook' }]
        }),
        matchSessions: [['1', { id: '1', requesterWallet: wallet, selectedWallet: wallet, filters: {} }]],
        paymentStreams: [['1', {
          id: '1', senderWallet: wallet, recipientWallet: wallet, confirmationState: 'included',
          includedAt: '2026-01-01T00:00:00.000Z', status: 'active', amount: 1, token: 'TEST', chainId: 1
        }]],
        engagementContracts: ['1', '2'].map((id) => [id, {
          id, clientWallet: wallet, expertWallet: wallet, status: 'active'
        }])
      }))
      server = await startBackend(statePath, { STATE_FLUSH_INTERVAL_MS: '600000', CHAIN_REQUIRE_VERIFICATION: 'false' })
      const post = (route, body, token) => fetch(`${server.url}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body)
      })
      const { challenge } = await (await post('/api/auth/challenge', { wallet })).json()
      const login = await post('/api/auth/login', {
        wallet, signature: await owner.signMessage(challenge.message),
        challengeId: challenge.id, message: challenge.message
      })
      expect(login.status).toBe(200)
      const token = (await login.json()).tokens.accessToken
      await fs.rename(statePath, backupPath)
      await fs.mkdir(statePath)
      for (const [route, body] of [
        ['/api/matches/1/handoff', {}],
        ['/api/reputation/events', { wallet, outcome: 'completed' }],
        ['/api/payments/streams/1/confirm', { state: 'reflected' }],
        ['/api/contracts/1/close', { outcome: 'completed' }],
        ['/api/contracts/2/dispute', { reason: 'test' }]
      ]) {
        expect((await post(route, body, token)).status, route).toBe(500)
      }
      await fs.rmdir(statePath)
      await fs.rename(backupPath, statePath)
      expect((await post('/api/ops/state/persist', {}, token)).status).toBe(200)
      server.child.kill('SIGKILL')
      expect((await server.exited).signal).toBe('SIGKILL')
      const saved = JSON.parse(await fs.readFile(statePath, 'utf8'))
      expect(saved.webhookDeliveries.map(([, delivery]) => delivery.event)).toEqual(events)
      expect(saved.webhookDeliveries.map(([, delivery]) => [delivery.status, delivery.lastError])).toEqual(
        events.map(() => ['dead', 'producer_persistence_failed_outcome_unknown'])
      )
      expect(saved.conversationThreads).toHaveLength(1)
      expect(saved.reputationEvents).toHaveLength(2)
      expect(saved.paymentStreams[0][1].confirmationState).toBe('reflected')
      expect(saved.engagementContracts.map(([, contract]) => contract.status)).toEqual(['closed', 'disputed'])
    } finally {
      if (server && server.child.exitCode === null && server.child.signalCode === null) {
        server.child.kill('SIGTERM')
        await server.exited
      }
      await fs.rm(dir, { recursive: true, force: true })
    }
  }, 20000)

  it('persists acknowledged queue, reconciliation and hook mutations across abrupt restarts', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paytray-ops-durable-'))
    let server
    try {
      const statePath = path.join(dir, 'state.json')
      const owner = Wallet.createRandom()
      const wallet = owner.address.toLowerCase()
      await fs.writeFile(statePath, JSON.stringify({
        version: 1,
        paymentStreams: [['1', {
          id: '1', senderWallet: wallet, recipientWallet: wallet, status: 'active',
          confirmationState: 'reflected', amount: 1, withdrawn: 0, start_time: 1, stop_time: 2
        }]]
      }))
      const env = { STATE_FLUSH_INTERVAL_MS: '600000' }
      server = await startBackend(statePath, env)
      const post = (route, body, token) => fetch(`${server.url}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body)
      })
      const { challenge } = await (await post('/api/auth/challenge', { wallet })).json()
      const login = await post('/api/auth/login', {
        wallet, signature: await owner.signMessage(challenge.message),
        challengeId: challenge.id, message: challenge.message
      })
      expect(login.status).toBe(200)
      const token = (await login.json()).tokens.accessToken
      const restart = async () => {
        server.child.kill('SIGKILL')
        expect((await server.exited).signal).toBe('SIGKILL')
        server = await startBackend(statePath, env)
      }
      const stored = async () => JSON.parse(await fs.readFile(statePath, 'utf8'))

      expect((await post('/api/ops/queue/jobs', { type: 'unsupported' }, token)).status).toBe(200)
      await restart()
      expect((await stored()).queueJobs[0][1].status).toBe('pending')
      expect((await post('/api/ops/queue/process', {}, token)).status).toBe(200)
      await restart()
      expect((await stored()).queueJobs[0][1].status).toBe('failed')
      expect((await post('/api/ops/queue/jobs/1/retry', {}, token)).status).toBe(200)
      await restart()
      expect((await stored()).queueJobs[0][1]).toMatchObject({ status: 'pending', attempts: 0 })
      expect((await post('/api/ops/reconciliation/run', {}, token)).status).toBe(200)
      await restart()
      expect((await stored()).queueJobs[1][1]).toMatchObject({ type: 'reconcile_stream', status: 'manual_review' })
      expect((await post('/api/extensions/hooks', { event: 'other', callbackUrl: 'https://example.com' }, token)).status).toBe(200)
      await restart()
      expect((await stored()).extensionHooks[0][1]).toMatchObject({ id: '1', event: 'other' })
    } finally {
      if (server && server.child.exitCode === null && server.child.signalCode === null) {
        server.child.kill('SIGTERM')
        await server.exited
      }
      await fs.rm(dir, { recursive: true, force: true })
    }
  }, 30000)

  it('reports ops snapshot failures and retries dirty state even for an unchanged reconciliation scan', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paytray-ops-save-failure-'))
    let server
    try {
      const statePath = path.join(dir, 'state.json')
      const backupPath = path.join(dir, 'backup.json')
      const owner = Wallet.createRandom()
      const wallet = owner.address.toLowerCase()
      await fs.writeFile(statePath, JSON.stringify({
        version: 1,
        paymentStreams: [['1', {
          id: '1', senderWallet: wallet, recipientWallet: wallet, status: 'active',
          confirmationState: 'reflected', amount: 1, withdrawn: 0, start_time: 1, stop_time: 2
        }]]
      }))
      server = await startBackend(statePath, { STATE_FLUSH_INTERVAL_MS: '600000' })
      const post = (route, body, token) => fetch(`${server.url}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body)
      })
      const { challenge } = await (await post('/api/auth/challenge', { wallet })).json()
      const login = await post('/api/auth/login', {
        wallet, signature: await owner.signMessage(challenge.message),
        challengeId: challenge.id, message: challenge.message
      })
      expect(login.status).toBe(200)
      const token = (await login.json()).tokens.accessToken
      await fs.rename(statePath, backupPath)
      await fs.mkdir(statePath)
      expect((await post('/api/ops/queue/jobs', { type: 'unsupported' }, token)).status).toBe(500)
      expect((await post('/api/ops/queue/process', {}, token)).status).toBe(500)
      expect((await post('/api/ops/queue/jobs/1/retry', {}, token)).status).toBe(500)
      expect((await post('/api/ops/reconciliation/run', {}, token)).status).toBe(500)
      expect((await post('/api/ops/reconciliation/run', {}, token)).status).toBe(500)
      expect((await post('/api/extensions/hooks', { event: 'other', callbackUrl: 'https://example.com' }, token)).status).toBe(500)
      await fs.rmdir(statePath)
      await fs.rename(backupPath, statePath)
      expect((await post('/api/ops/reconciliation/run', {}, token)).status).toBe(200)
      server.child.kill('SIGKILL')
      expect((await server.exited).signal).toBe('SIGKILL')
      server = await startBackend(statePath, { STATE_FLUSH_INTERVAL_MS: '600000' })
      const snapshot = JSON.parse(await fs.readFile(statePath, 'utf8'))
      expect(snapshot.queueJobs.map(([, job]) => job.status)).toEqual(['pending', 'manual_review'])
      expect(snapshot.extensionHooks).toHaveLength(1)
    } finally {
      if (server && server.child.exitCode === null && server.child.signalCode === null) {
        server.child.kill('SIGTERM')
        await server.exited
      }
      await fs.rm(dir, { recursive: true, force: true })
    }
  }, 20000)

  it('pins snapshot version and checks record IDs before restore and on subsequent saves', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paytray-strict-state-'))
    let server
    try {
      const statePath = path.join(dir, 'state.json')
      for (const [name, value] of [['STATE_REQUIRE_SNAPSHOT_V2', 'TRUE'], ['STATE_VALIDATE_RECORD_IDS', '1']]) {
        await expect(startBackend(statePath, { [name]: value })).rejects.toThrow(`${name} must be true or false`)
      }
      const legacy = JSON.stringify({ version: 1, paymentStreams: [['1', { id: '1' }]] })
      await fs.writeFile(statePath, legacy)
      const strict = { STATE_REQUIRE_SNAPSHOT_V2: 'true', STATE_VALIDATE_RECORD_IDS: 'true', STATE_EXCLUSIVE_LOCK: 'true' }
      await expect(startBackend(statePath, strict)).rejects.toThrow('version 2 required')
      expect(await fs.readFile(statePath, 'utf8')).toBe(legacy)
      await expect(fs.access(`${statePath}.lock`)).rejects.toMatchObject({ code: 'ENOENT' })
      server = await startBackend(statePath)
      server.child.kill('SIGTERM')
      expect(await server.exited).toEqual({ code: 0, signal: null })
      server = null
      const upgraded = JSON.parse(await fs.readFile(statePath, 'utf8'))
      expect(upgraded.version).toBe(2)
      const tampered = { ...upgraded, version: 1 }
      delete tampered.paymentStreams
      await fs.writeFile(statePath, JSON.stringify(tampered))
      await expect(startBackend(statePath, strict)).rejects.toThrow('version 2 required')
      await fs.writeFile(statePath, JSON.stringify({ ...upgraded, paymentStreams: [['1', { id: '2' }]] }))
      await expect(startBackend(statePath, strict)).rejects.toThrow('invalid paymentStreams ID')
      await fs.writeFile(statePath, JSON.stringify(upgraded))
      server = await startBackend(statePath, strict)
      const owner = Wallet.createRandom()
      const post = (route, body, token) => fetch(`${server.url}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body)
      })
      const { challenge } = await (await post('/api/auth/challenge', { wallet: owner.address })).json()
      const login = await post('/api/auth/login', {
        wallet: owner.address, signature: await owner.signMessage(challenge.message),
        challengeId: challenge.id, message: challenge.message
      })
      expect(login.status).toBe(200)
      const token = (await login.json()).tokens.accessToken
      expect((await post('/api/reputation/events', { wallet: owner.address, outcome: 'completed' }, token)).status).toBe(200)
      expect((await post('/api/ops/state/persist', {}, token)).status).toBe(200)
      expect(JSON.parse(await fs.readFile(statePath, 'utf8')).reputationEvents).toHaveLength(1)
    } finally {
      if (server && server.child.exitCode === null && server.child.signalCode === null) {
        server.child.kill('SIGTERM')
        await server.exited
      }
      await fs.rm(dir, { recursive: true, force: true })
    }
  }, 15000)

  it('excludes cooperating writers and retains the guard after an abrupt exit', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paytray-state-lock-'))
    let server
    try {
      const statePath = path.join(dir, 'state.json')
      const lockPath = `${statePath}.lock`
      const env = { STATE_EXCLUSIVE_LOCK: 'true' }
      await expect(startBackend(statePath, { STATE_EXCLUSIVE_LOCK: 'TRUE' }))
        .rejects.toThrow('STATE_EXCLUSIVE_LOCK must be true or false')
      server = await startBackend(statePath, env)
      const metadata = JSON.parse(await fs.readFile(lockPath, 'utf8'))
      expect(metadata.pid).toBe(server.child.pid)
      expect((await fs.stat(lockPath)).mode & 0o777).toBe(0o600)
      await expect(startBackend(statePath, env)).rejects.toThrow('State lock already exists')
      expect((await fetch(`${server.url}/health`)).status).toBe(200)
      server.child.kill('SIGKILL')
      expect((await server.exited).signal).toBe('SIGKILL')
      server = null
      await expect(startBackend(statePath, env)).rejects.toThrow('State lock already exists')
      await fs.unlink(lockPath)
      server = await startBackend(statePath, env)
      server.child.kill('SIGTERM')
      expect(await server.exited).toEqual({ code: 0, signal: null })
      server = null
      await expect(fs.access(lockPath)).rejects.toMatchObject({ code: 'ENOENT' })
      server = await startBackend(statePath, env)
    } finally {
      if (server && server.child.exitCode === null && server.child.signalCode === null) {
        server.child.kill('SIGTERM')
        await server.exited
      }
      await fs.rm(dir, { recursive: true, force: true })
    }
  }, 15000)

  it('releases the guard after failed restore but retains it after a failed final flush', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paytray-state-lock-failure-'))
    let server
    try {
      const statePath = path.join(dir, 'state.json')
      const lockPath = `${statePath}.lock`
      const env = { STATE_EXCLUSIVE_LOCK: 'true' }
      await fs.writeFile(statePath, '{"version":2}')
      await expect(startBackend(statePath, env)).rejects.toThrow('missing profiles')
      await expect(fs.access(lockPath)).rejects.toMatchObject({ code: 'ENOENT' })
      await fs.unlink(statePath)
      server = await startBackend(statePath, env)
      await fs.mkdir(statePath)
      server.child.kill('SIGTERM')
      expect(await server.exited).toEqual({ code: 1, signal: null })
      expect(server.getOutput()).toContain('Final state snapshot flush failed')
      server = null
      expect(JSON.parse(await fs.readFile(lockPath, 'utf8')).pid).toBeGreaterThan(0)
      await expect(startBackend(statePath, env)).rejects.toThrow('State lock already exists')
    } finally {
      if (server && server.child.exitCode === null && server.child.signalCode === null) {
        server.child.kill('SIGTERM')
        await server.exited
      }
      await fs.rm(dir, { recursive: true, force: true })
    }
  }, 15000)

  it('fails startup on invalid or empty webhook IPv4 allowlist configuration', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paytray-webhook-cidr-config-'))
    let server
    try {
      const statePath = path.join(dir, 'state.json')
      for (const value of ['', '8.8.8.1/24', '8.8.8.0/33']) {
        await expect(startBackend(statePath, { WEBHOOK_ALLOWED_IPV4_CIDRS: value }))
          .rejects.toThrow('WEBHOOK_ALLOWED_IPV4_CIDRS')
      }
      server = await startBackend(statePath, { WEBHOOK_ALLOWED_IPV4_CIDRS: '8.8.8.0/24,1.1.1.1/32' })
    } finally {
      if (server && server.child.exitCode === null && server.child.signalCode === null) {
        server.child.kill('SIGTERM')
        await server.exited
      }
      await fs.rm(dir, { recursive: true, force: true })
    }
  }, 15000)

  it('allocates sparse message and reputation IDs independently and across restart', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paytray-array-ids-'))
    let server
    try {
      const statePath = path.join(dir, 'state.json')
      const owner = Wallet.createRandom()
      const wallet = owner.address.toLowerCase()
      const thread = (id) => ({
        id, participants: [wallet], messages: [{ id: '3', text: 'retained' }], status: 'active'
      })
      await fs.writeFile(statePath, JSON.stringify({
        version: 1,
        conversationThreads: [['1', thread('1')], ['2', thread('2')]],
        reputationEvents: [{ id: '3', wallet, outcome: 'completed', expertise: [] }],
        engagementContracts: [['1', { id: '1', clientWallet: wallet, expertWallet: wallet, status: 'active' }]]
      }))
      server = await startBackend(statePath)
      const post = (route, body, token) => fetch(`${server.url}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body)
      })
      const { challenge } = await (await post('/api/auth/challenge', { wallet })).json()
      const login = await post('/api/auth/login', {
        wallet, signature: await owner.signMessage(challenge.message),
        challengeId: challenge.id, message: challenge.message
      })
      expect(login.status).toBe(200)
      const token = (await login.json()).tokens.accessToken
      for (const id of ['1', '2']) {
        const response = await post(`/api/threads/${id}/messages`, { text: 'new' }, token)
        expect(response.status).toBe(200)
        expect((await response.json()).message.id).toBe('4')
      }
      const direct = await post('/api/reputation/events', { wallet, outcome: 'completed' }, token)
      expect(direct.status).toBe(200)
      expect((await direct.json()).event.id).toBe('4')
      const close = await post('/api/contracts/1/close', { outcome: 'completed' }, token)
      expect(close.status).toBe(200)
      expect((await close.json()).reputationEvent.id).toBe('5')
      server.child.kill('SIGTERM')
      expect(await server.exited).toEqual({ code: 0, signal: null })
      server = await startBackend(statePath)
      const nextMessage = await post('/api/threads/1/messages', { text: 'after restart' }, token)
      expect(nextMessage.status).toBe(200)
      expect((await nextMessage.json()).message.id).toBe('5')
      const nextEvent = await post('/api/reputation/events', { wallet, outcome: 'completed' }, token)
      expect(nextEvent.status).toBe(200)
      expect((await nextEvent.json()).event.id).toBe('6')
      expect((await post('/api/ops/state/persist', {}, token)).status).toBe(200)
      const saved = JSON.parse(await fs.readFile(statePath, 'utf8'))
      expect(saved.conversationThreads[0][1].messages.map(({ id }) => id)).toEqual(['3', '4', '5'])
      expect(saved.reputationEvents.map(({ id }) => id)).toEqual(['3', '4', '5', '6'])
    } finally {
      if (server && server.child.exitCode === null && server.child.signalCode === null) {
        server.child.kill('SIGTERM')
        await server.exited
      }
      await fs.rm(dir, { recursive: true, force: true })
    }
  }, 15000)

  it('rejects duplicate restored array IDs without changing messages, events, or contracts', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paytray-array-invalid-'))
    let server
    try {
      const statePath = path.join(dir, 'state.json')
      const owner = Wallet.createRandom()
      const wallet = owner.address.toLowerCase()
      await fs.writeFile(statePath, JSON.stringify({
        version: 1,
        conversationThreads: [['1', { id: '1', participants: [wallet], messages: [{ id: '1' }, { id: '1' }] }]],
        reputationEvents: [{ id: '1', wallet }, { id: '1', wallet }],
        engagementContracts: [['1', { id: '1', clientWallet: wallet, expertWallet: wallet, status: 'active' }]]
      }))
      server = await startBackend(statePath)
      const post = (route, body, token) => fetch(`${server.url}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body)
      })
      const { challenge } = await (await post('/api/auth/challenge', { wallet })).json()
      const login = await post('/api/auth/login', {
        wallet, signature: await owner.signMessage(challenge.message),
        challengeId: challenge.id, message: challenge.message
      })
      expect(login.status).toBe(200)
      const token = (await login.json()).tokens.accessToken
      const baseline = JSON.parse(await fs.readFile(statePath, 'utf8'))
      for (const [route, body] of [
        ['/api/threads/1/messages', { text: 'new' }],
        ['/api/reputation/events', { wallet, outcome: 'completed' }],
        ['/api/contracts/1/close', { outcome: 'completed' }]
      ]) {
        expect((await post(route, body, token)).status, route).toBe(503)
      }
      expect((await post('/api/ops/state/persist', {}, token)).status).toBe(200)
      const saved = JSON.parse(await fs.readFile(statePath, 'utf8'))
      for (const section of ['conversationThreads', 'reputationEvents', 'engagementContracts', 'webhookDeliveries']) {
        expect(saved[section]).toEqual(baseline[section])
      }
    } finally {
      if (server && server.child.exitCode === null && server.child.signalCode === null) {
        server.child.kill('SIGTERM')
        await server.exited
      }
      await fs.rm(dir, { recursive: true, force: true })
    }
  }, 15000)

  it('preserves sparse deliveries and reserves IDs for all matching hooks across restart', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paytray-webhook-ids-'))
    let server
    try {
      const statePath = path.join(dir, 'state.json')
      const owner = Wallet.createRandom()
      const wallet = owner.address.toLowerCase()
      const hooks = ['1', '2'].map((id) => [id, {
        id, ownerWallet: wallet, event: 'reputation.event.created', callbackUrl: 'https://example.com/hook'
      }])
      const original = {
        id: '3', hookId: '1', event: 'old', payload: { retained: true }, status: 'pending', attempts: 0
      }
      await fs.writeFile(statePath, JSON.stringify({
        version: 1, extensionHooks: hooks, webhookDeliveries: [['3', original]]
      }))
      server = await startBackend(statePath)
      const post = (route, body, token) => fetch(`${server.url}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body)
      })
      const { challenge } = await (await post('/api/auth/challenge', { wallet })).json()
      const login = await post('/api/auth/login', {
        wallet, signature: await owner.signMessage(challenge.message),
        challengeId: challenge.id, message: challenge.message
      })
      expect(login.status).toBe(200)
      const token = (await login.json()).tokens.accessToken
      const create = () => post('/api/reputation/events', { wallet, outcome: 'completed' }, token)
      expect((await create()).status).toBe(200)
      server.child.kill('SIGTERM')
      expect(await server.exited).toEqual({ code: 0, signal: null })
      const saved = JSON.parse(await fs.readFile(statePath, 'utf8'))
      expect(saved.webhookDeliveries.map(([id]) => id)).toEqual(['3', '4', '5'])
      expect(saved.webhookDeliveries[0][1]).toEqual(original)
      expect(saved.webhookDeliveries.slice(1).map(([, delivery]) => delivery.hookId)).toEqual(['1', '2'])
      server = await startBackend(statePath)
      expect((await create()).status).toBe(200)
      expect((await post('/api/ops/state/persist', {}, token)).status).toBe(200)
      const afterRestart = JSON.parse(await fs.readFile(statePath, 'utf8'))
      expect(afterRestart.webhookDeliveries.map(([id]) => id)).toEqual(['3', '4', '5', '6', '7'])
      expect(afterRestart.webhookDeliveries[0][1]).toEqual(original)
    } finally {
      if (server && server.child.exitCode === null && server.child.signalCode === null) {
        server.child.kill('SIGTERM')
        await server.exited
      }
      await fs.rm(dir, { recursive: true, force: true })
    }
  }, 15000)

  it('rejects restored over-limit fan-out before every producer mutation and ID allocation', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paytray-webhook-fanout-'))
    let server
    try {
      const statePath = path.join(dir, 'state.json')
      const owner = Wallet.createRandom()
      const wallet = owner.address.toLowerCase()
      const events = ['match.handoff.created', 'reputation.event.created', 'payment.stream.reflected', 'contract.closed', 'contract.disputed']
      const hooks = events.flatMap((event, index) => [0, 1].map((offset) => {
        const id = String(index * 2 + offset + 1)
        return [id, { id, ownerWallet: wallet, event, callbackUrl: 'https://example.com/hook' }]
      }))
      const originalDelivery = { id: '7', hookId: '1', event: 'old', payload: {}, status: 'pending', attempts: 0 }
      await fs.writeFile(statePath, JSON.stringify({
        version: 1, extensionHooks: hooks, webhookDeliveries: [['7', originalDelivery]],
        matchSessions: [['1', { id: '1', requesterWallet: wallet, selectedWallet: wallet, filters: {} }]],
        paymentStreams: [['1', { id: '1', senderWallet: wallet, recipientWallet: wallet,
          confirmationState: 'included', includedAt: '2026-01-01T00:00:00.000Z', status: 'active' }]],
        engagementContracts: ['1', '2'].map((id) => [id, { id, clientWallet: wallet, expertWallet: wallet, status: 'active' }])
      }))
      server = await startBackend(statePath, { WEBHOOK_MAX_FANOUT_PER_EVENT: '1' })
      const post = (route, body, token) => fetch(`${server.url}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body)
      })
      const { challenge } = await (await post('/api/auth/challenge', { wallet })).json()
      const login = await post('/api/auth/login', {
        wallet, signature: await owner.signMessage(challenge.message),
        challengeId: challenge.id, message: challenge.message
      })
      expect(login.status).toBe(200)
      const token = (await login.json()).tokens.accessToken
      const baseline = JSON.parse(await fs.readFile(statePath, 'utf8'))
      const transitions = [
        ['/api/matches/1/handoff', {}],
        ['/api/reputation/events', { wallet, outcome: 'completed' }],
        ['/api/payments/streams/1/confirm', { state: 'reflected' }],
        ['/api/contracts/1/close', { outcome: 'completed' }],
        ['/api/contracts/2/dispute', { reason: 'test' }]
      ]
      for (const [route, body] of transitions) {
        const response = await post(route, body, token)
        expect(response.status, route).toBe(503)
        expect((await response.json()).error).toMatch(/Webhook fan-out limit exceeded/)
      }
      expect((await post('/api/ops/state/persist', {}, token)).status).toBe(200)
      const rejected = JSON.parse(await fs.readFile(statePath, 'utf8'))
      for (const section of ['extensionHooks', 'conversationThreads', 'reputationEvents', 'paymentStreams', 'engagementContracts', 'webhookDeliveries', 'idHighWater']) {
        expect(rejected[section], section).toEqual(baseline[section])
      }
      server.child.kill('SIGTERM')
      expect(await server.exited).toEqual({ code: 0, signal: null })
      server = await startBackend(statePath, { WEBHOOK_MAX_FANOUT_PER_EVENT: '2' })
      for (const [route, body] of transitions) {
        expect((await post(route, body, token)).status, route).toBe(200)
      }
      const saved = JSON.parse(await fs.readFile(statePath, 'utf8'))
      expect(saved.extensionHooks).toEqual(hooks)
      expect(saved.webhookDeliveries.map(([id]) => id)).toEqual(['7', '8', '9', '10', '11', '12', '13', '14', '15', '16', '17'])
      expect(saved.webhookDeliveries.slice(1).map(([, delivery]) => delivery.event)).toEqual(events.flatMap((event) => [event, event]))
      expect(saved.conversationThreads[0][0]).toBe('1')
      expect(saved.reputationEvents.map((event) => event.id)).toEqual(['1', '2'])
    } finally {
      if (server && server.child.exitCode === null && server.child.signalCode === null) {
        server.child.kill('SIGTERM')
        await server.exited
      }
      await fs.rm(dir, { recursive: true, force: true })
    }
  }, 15000)

  it('recovers legacy fan-out by durable owner-scoped hook deletion without orphaning deliveries', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paytray-hook-delete-'))
    let server
    try {
      const statePath = path.join(dir, 'state.json')
      const owner = Wallet.createRandom()
      const stranger = Wallet.createRandom()
      const wallet = owner.address.toLowerCase()
      const event = 'reputation.event.created'
      const hooks = ['1', '2'].map((id) => [id, {
        id, ownerWallet: wallet, event, callbackUrl: 'https://example.com/hook'
      }])
      const delivery = { id: '7', hookId: '1', event, callbackUrl: 'https://example.com/hook',
        payload: {}, status: 'pending', attempts: 0 }
      await fs.writeFile(statePath, JSON.stringify({
        version: 1, extensionHooks: hooks, webhookDeliveries: [['7', delivery]]
      }))
      server = await startBackend(statePath, { WEBHOOK_MAX_FANOUT_PER_EVENT: '1' })
      const request = (method, route, token, body) => fetch(`${server.url}${route}`, {
        method,
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {})
      })
      const login = async (person, scopes) => {
        const { challenge } = await (await request('POST', '/api/auth/challenge', null, { wallet: person.address })).json()
        const response = await request('POST', '/api/auth/login', null, {
          wallet: person.address, signature: await person.signMessage(challenge.message),
          challengeId: challenge.id, message: challenge.message, ...(scopes ? { scopes } : {})
        })
        expect(response.status).toBe(200)
        return (await response.json()).tokens.accessToken
      }
      const token = await login(owner)
      const strangerToken = await login(stranger)
      const limitedToken = await login(owner, ['profile:*'])
      const hookRoute = '/api/extensions/hooks/1'
      const registration = () => request('POST', '/api/extensions/hooks', token, { event, callbackUrl: 'https://example.com/hook' })
      expect((await registration()).status).toBe(503)
      expect((await request('DELETE', hookRoute)).status).toBe(401)
      expect((await request('DELETE', hookRoute, limitedToken)).status).toBe(403)
      expect((await request('DELETE', hookRoute, strangerToken)).status).toBe(404)
      expect((await request('DELETE', '/api/extensions/hooks/999', token)).status).toBe(404)
      expect((await request('DELETE', hookRoute, token)).status).toBe(200)
      expect((await request('DELETE', hookRoute, token)).status).toBe(200)
      expect((await registration()).status).toBe(503)
      expect((await (await request('GET', '/api/extensions/hooks', token)).json()).hooks.map((hook) => hook.id)).toEqual(['2'])
      const list = await (await request('GET', '/api/ops/webhooks/deliveries', token)).json()
      expect(list.deliveries).toEqual([delivery])
      const preview = await (await request('POST', '/api/ops/webhooks/process', token, { dryRun: true })).json()
      expect(preview.results.map((item) => item.id)).toEqual(['7'])
      server.child.kill('SIGKILL')
      expect((await server.exited).signal).toBe('SIGKILL')
      server = await startBackend(statePath, { WEBHOOK_MAX_FANOUT_PER_EVENT: '1' })
      expect((await request('DELETE', hookRoute, token)).status).toBe(200)
      expect((await (await request('GET', '/api/ops/webhooks/deliveries', token)).json()).deliveries).toEqual([delivery])
      expect((await request('POST', '/api/reputation/events', token, { wallet, outcome: 'completed' })).status).toBe(200)
      let saved = JSON.parse(await fs.readFile(statePath, 'utf8'))
      expect(saved.webhookDeliveries.map(([id, item]) => [id, item.hookId])).toEqual([['7', '1'], ['8', '2']])
      expect((await request('DELETE', '/api/extensions/hooks/2', token)).status).toBe(200)
      const results = await Promise.all([registration(), registration()])
      expect(results.map((response) => response.status).sort()).toEqual([200, 503])
      const registered = await results.find((response) => response.status === 200).json()
      expect(registered.hook.id).toBe('3')
      expect((await request('POST', '/api/reputation/events', token, { wallet, outcome: 'completed' })).status).toBe(200)
      saved = JSON.parse(await fs.readFile(statePath, 'utf8'))
      expect(saved.webhookDeliveries.map(([id, item]) => [id, item.hookId])).toEqual([['7', '1'], ['8', '2'], ['9', '3']])
      expect(saved.extensionHooks.slice(0, 2).every(([, hook]) => Boolean(hook.deletedAt))).toBe(true)
    } finally {
      if (server && server.child.exitCode === null && server.child.signalCode === null) {
        server.child.kill('SIGTERM')
        await server.exited
      }
      await fs.rm(dir, { recursive: true, force: true })
    }
  }, 15000)

  it('rejects all webhook-producing transitions before mutation when batch IDs are exhausted', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paytray-webhook-exhaust-'))
    let server
    try {
      const statePath = path.join(dir, 'state.json')
      const owner = Wallet.createRandom()
      const wallet = owner.address.toLowerCase()
      const events = ['match.handoff.created', 'reputation.event.created', 'payment.stream.reflected', 'contract.closed', 'contract.disputed']
      const hooks = events.flatMap((event, index) => [0, 1].map((offset) => {
        const id = String(index * 2 + offset + 1)
        return [id, { id, ownerWallet: wallet, event, callbackUrl: 'https://example.com/hook' }]
      }))
      const max = String(Number.MAX_SAFE_INTEGER - 1)
      const originalDelivery = { id: max, hookId: '1', event: 'old', payload: {}, status: 'pending', attempts: 0 }
      const stream = {
        id: '1', senderWallet: wallet, recipientWallet: wallet, confirmationState: 'included',
        includedAt: '2026-01-01T00:00:00.000Z', status: 'active'
      }
      const contracts = ['1', '2'].map((id) => [id, {
        id, clientWallet: wallet, expertWallet: wallet, status: 'active'
      }])
      await fs.writeFile(statePath, JSON.stringify({
        version: 1, extensionHooks: hooks, webhookDeliveries: [[max, originalDelivery]],
        matchSessions: [['1', { id: '1', requesterWallet: wallet, selectedWallet: wallet, filters: {} }]],
        paymentStreams: [['1', stream]], engagementContracts: contracts
      }))
      server = await startBackend(statePath)
      const post = (route, body, token) => fetch(`${server.url}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body)
      })
      const { challenge } = await (await post('/api/auth/challenge', { wallet })).json()
      const login = await post('/api/auth/login', {
        wallet, signature: await owner.signMessage(challenge.message),
        challengeId: challenge.id, message: challenge.message
      })
      expect(login.status).toBe(200)
      const token = (await login.json()).tokens.accessToken
      const baseline = JSON.parse(await fs.readFile(statePath, 'utf8'))
      for (const [route, body] of [
        ['/api/matches/1/handoff', {}],
        ['/api/reputation/events', { wallet, outcome: 'completed' }],
        ['/api/payments/streams/1/confirm', { state: 'reflected' }],
        ['/api/contracts/1/close', { outcome: 'completed' }],
        ['/api/contracts/2/dispute', { reason: 'test' }]
      ]) {
        expect((await post(route, body, token)).status, route).toBe(503)
      }
      expect((await post('/api/ops/state/persist', {}, token)).status).toBe(200)
      const saved = JSON.parse(await fs.readFile(statePath, 'utf8'))
      for (const section of ['conversationThreads', 'reputationEvents', 'paymentStreams', 'engagementContracts', 'webhookDeliveries']) {
        expect(saved[section]).toEqual(baseline[section])
      }
    } finally {
      if (server && server.child.exitCode === null && server.child.signalCode === null) {
        server.child.kill('SIGTERM')
        await server.exited
      }
      await fs.rm(dir, { recursive: true, force: true })
    }
  }, 15000)

  it('allocates queue and hook IDs above sparse restored keys across both queue creation paths', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paytray-ops-ids-'))
    let server
    try {
      const statePath = path.join(dir, 'state.json')
      const owner = Wallet.createRandom()
      const wallet = owner.address.toLowerCase()
      const stream = (id) => ({
        id, senderWallet: wallet, recipientWallet: wallet, withdrawn: 0, amount: 1,
        start_time: 1, stop_time: 2, status: 'active', confirmationState: 'reflected'
      })
      await fs.writeFile(statePath, JSON.stringify({
        version: 1,
        paymentStreams: [['1', stream('1')], ['2', stream('2')]],
        queueJobs: [['3', { id: '3', ownerWallet: wallet, type: 'other', status: 'pending', payload: {} }]],
        extensionHooks: [['3', { id: '3', ownerWallet: wallet, event: 'other', callbackUrl: 'https://example.com' }]]
      }))
      server = await startBackend(statePath)
      const post = (route, body, token) => fetch(`${server.url}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body)
      })
      const { challenge } = await (await post('/api/auth/challenge', { wallet })).json()
      const login = await post('/api/auth/login', {
        wallet, signature: await owner.signMessage(challenge.message),
        challengeId: challenge.id, message: challenge.message
      })
      expect(login.status).toBe(200)
      const token = (await login.json()).tokens.accessToken
      const scan = await post('/api/ops/reconciliation/run', {}, token)
      expect(scan.status).toBe(200)
      expect((await scan.json()).inconsistent).toBe(2)
      const directJob = await post('/api/ops/queue/jobs', { type: 'other' }, token)
      expect((await directJob.json()).job.id).toBe('6')
      const hook = await post('/api/extensions/hooks', { event: 'other', callbackUrl: 'https://example.com' }, token)
      expect((await hook.json()).hook.id).toBe('4')
      server.child.kill('SIGTERM')
      expect(await server.exited).toEqual({ code: 0, signal: null })
      const stored = JSON.parse(await fs.readFile(statePath, 'utf8'))
      expect(stored.queueJobs.map(([id]) => id)).toEqual(['3', '4', '5', '6'])
      expect(stored.extensionHooks.map(([id]) => id)).toEqual(['3', '4'])
      server = await startBackend(statePath)
      const nextJob = await post('/api/ops/queue/jobs', { type: 'other' }, token)
      expect((await nextJob.json()).job.id).toBe('7')
      const nextHook = await post('/api/extensions/hooks', { event: 'other', callbackUrl: 'https://example.com' }, token)
      expect((await nextHook.json()).hook.id).toBe('5')
    } finally {
      if (server && server.child.exitCode === null && server.child.signalCode === null) {
        server.child.kill('SIGTERM')
        await server.exited
      }
      await fs.rm(dir, { recursive: true, force: true })
    }
  }, 15000)

  it('does not partially change reconciliation jobs when batch ID reservation fails', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paytray-ops-exhaust-'))
    let server
    try {
      const statePath = path.join(dir, 'state.json')
      const owner = Wallet.createRandom()
      const wallet = owner.address.toLowerCase()
      const stream = (id, confirmationState) => ({
        id, senderWallet: wallet, recipientWallet: wallet, withdrawn: 0, amount: 1,
        start_time: 1, stop_time: 2, status: 'active', confirmationState
      })
      const lastId = String(Number.MAX_SAFE_INTEGER - 1)
      const originalJob = {
        id: lastId, ownerWallet: null, type: 'reconcile_stream', payload: { streamId: '1' },
        status: 'pending', attempts: 0, maxAttempts: 3, lastError: 'original'
      }
      await fs.writeFile(statePath, JSON.stringify({
        version: 1,
        paymentStreams: [['1', stream('1', 'submitted')], ['2', stream('2', 'reflected')], ['3', stream('3', 'reflected')]],
        queueJobs: [[lastId, originalJob]]
      }))
      server = await startBackend(statePath)
      const post = (route, body, token) => fetch(`${server.url}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body)
      })
      const { challenge } = await (await post('/api/auth/challenge', { wallet })).json()
      const login = await post('/api/auth/login', {
        wallet, signature: await owner.signMessage(challenge.message),
        challengeId: challenge.id, message: challenge.message
      })
      expect(login.status).toBe(200)
      const token = (await login.json()).tokens.accessToken
      expect((await post('/api/ops/reconciliation/run', {}, token)).status).toBe(503)
      expect((await post('/api/ops/state/persist', {}, token)).status).toBe(200)
      expect(JSON.parse(await fs.readFile(statePath, 'utf8')).queueJobs).toEqual([[lastId, originalJob]])
    } finally {
      if (server && server.child.exitCode === null && server.child.signalCode === null) {
        server.child.kill('SIGTERM')
        await server.exited
      }
      await fs.rm(dir, { recursive: true, force: true })
    }
  }, 15000)

  it('paginates restored out-of-order streams, jobs and deliveries by numeric ID', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paytray-cursors-'))
    let server
    try {
      const statePath = path.join(dir, 'state.json')
      const owner = Wallet.createRandom()
      const wallet = owner.address.toLowerCase()
      const ids = ['10', '2', '1']
      await fs.writeFile(statePath, JSON.stringify({
        version: 1,
        paymentStreams: ids.map((id) => [id, {
          id, senderWallet: wallet, recipientWallet: wallet, withdrawn: 0, amount: 1,
          start_time: 1, stop_time: 2, status: 'active', confirmationState: 'submitted'
        }]),
        queueJobs: ids.map((id) => [id, {
          id, ownerWallet: wallet, type: 'unsupported', payload: {}, status: 'pending', attempts: 0, maxAttempts: 1
        }]),
        extensionHooks: [['1', { id: '1', ownerWallet: wallet }]],
        webhookDeliveries: ids.map((id) => [id, {
          id, hookId: '1', event: 'test', payload: {}, status: 'pending', attempts: 0
        }])
      }))
      server = await startBackend(statePath)
      const post = (route, body, token) => fetch(`${server.url}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body)
      })
      const { challenge } = await (await post('/api/auth/challenge', { wallet })).json()
      const login = await post('/api/auth/login', {
        wallet, signature: await owner.signMessage(challenge.message),
        challengeId: challenge.id, message: challenge.message
      })
      expect(login.status).toBe(200)
      const token = (await login.json()).tokens.accessToken
      for (const [route, field, idField] of [
        ['/api/ops/reconciliation/run', 'report', 'streamId'],
        ['/api/ops/queue/process', 'results', 'id'],
        ['/api/ops/webhooks/process', 'results', 'id']
      ]) {
        const found = []
        let cursor = null
        for (let page = 0; page < 3; page += 1) {
          const response = await post(route, { limit: 1, cursor, dryRun: true }, token)
          expect(response.status).toBe(200)
          const body = await response.json()
          found.push(body[field][0][idField])
          cursor = body.nextCursor
          expect(cursor).toBe(page < 2 ? found[page] : null)
        }
        expect(found).toEqual(['1', '2', '10'])
      }
    } finally {
      if (server && server.child.exitCode === null && server.child.signalCode === null) {
        server.child.kill('SIGTERM')
        await server.exited
      }
      await fs.rm(dir, { recursive: true, force: true })
    }
  }, 15000)

  it('preserves sparse identity records across deletion, creation and restart', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paytray-identity-id-'))
    let server
    try {
      const statePath = path.join(dir, 'state.json')
      const owner = Wallet.createRandom()
      const wallet = owner.address.toLowerCase()
      await fs.writeFile(statePath, JSON.stringify({
        version: 1,
        identityLinks: [
          ['1', { id: '1', wallet, platform: 'github', handle: 'first' }],
          ['3', { id: '3', wallet, platform: 'twitter', handle: 'retained' }]
        ]
      }))
      server = await startBackend(statePath)
      const post = (route, body, token) => fetch(`${server.url}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body)
      })
      const { challenge } = await (await post('/api/auth/challenge', { wallet })).json()
      const login = await post('/api/auth/login', {
        wallet, signature: await owner.signMessage(challenge.message),
        challengeId: challenge.id, message: challenge.message
      })
      expect(login.status).toBe(200)
      const token = (await login.json()).tokens.accessToken
      const removed = await fetch(`${server.url}/api/identity/1`, {
        method: 'DELETE', headers: { authorization: `Bearer ${token}` }
      })
      expect(removed.status).toBe(200)
      const created = await post('/api/identity/link', { platform: 'github', handle: 'new' }, token)
      expect(created.status).toBe(200)
      expect((await created.json()).link.id).toBe('4')
      server.child.kill('SIGTERM')
      expect(await server.exited).toEqual({ code: 0, signal: null })
      server = await startBackend(statePath)
      const links = await (await fetch(`${server.url}/api/identity/${wallet}`)).json()
      expect(links.links.map(({ id, handle }) => ({ id, handle }))).toEqual([
        { id: '3', handle: 'retained' }, { id: '4', handle: 'new' }
      ])
      const next = await post('/api/identity/link', { platform: 'ens', handle: 'next' }, token)
      expect(next.status).toBe(200)
      expect((await next.json()).link.id).toBe('5')
    } finally {
      if (server && server.child.exitCode === null && server.child.signalCode === null) {
        server.child.kill('SIGTERM')
        await server.exited
      }
      await fs.rm(dir, { recursive: true, force: true })
    }
  }, 15000)

  it('does not overwrite streams when restored IDs have gaps', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paytray-stream-id-'))
    let server
    try {
      const statePath = path.join(dir, 'state.json')
      const sender = Wallet.createRandom()
      const recipient = Wallet.createRandom()
      const existing = {
        id: '2', senderWallet: sender.address.toLowerCase(), recipientWallet: recipient.address.toLowerCase(),
        amount: 10, withdrawn: 0, token: 'USDC', status: 'active', confirmationState: 'submitted',
        start_time: 100, stop_time: 200
      }
      await fs.writeFile(statePath, JSON.stringify({ version: 1, paymentStreams: [['2', existing]] }))
      server = await startBackend(statePath)
      const post = (route, body, token) => fetch(`${server.url}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body)
      })
      const { challenge } = await (await post('/api/auth/challenge', { wallet: sender.address })).json()
      const login = await post('/api/auth/login', {
        wallet: sender.address, signature: await sender.signMessage(challenge.message),
        challengeId: challenge.id, message: challenge.message
      })
      expect(login.status).toBe(200)
      const token = (await login.json()).tokens.accessToken
      const create = () => post('/api/payments/streams', {
        recipientWallet: recipient.address, token: 'USDC', amount: 5, duration: 3600
      }, token)
      const first = await create()
      expect(first.status).toBe(200)
      expect((await first.json()).stream.id).toBe('3')
      const original = await fetch(`${server.url}/api/payments/streams/2`, {
        headers: { authorization: `Bearer ${token}` }
      })
      expect((await original.json()).stream).toMatchObject(existing)
      server.child.kill('SIGTERM')
      expect(await server.exited).toEqual({ code: 0, signal: null })
      server = await startBackend(statePath)
      const next = await create()
      expect(next.status).toBe(200)
      expect((await next.json()).stream.id).toBe('4')
    } finally {
      if (server && server.child.exitCode === null && server.child.signalCode === null) {
        server.child.kill('SIGTERM')
        await server.exited
      }
      await fs.rm(dir, { recursive: true, force: true })
    }
  }, 15000)

  it('restores acknowledged idempotent stream creation after abrupt termination', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paytray-create-crash-'))
    const processes = []
    try {
      const statePath = path.join(dir, 'state.json')
      const sender = Wallet.createRandom()
      const recipient = Wallet.createRandom()
      const first = await startBackend(statePath)
      processes.push(first)
      const post = (server, route, body, headers = {}) => fetch(`${server.url}${route}`, {
        method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body)
      })
      const { challenge } = await (await post(first, '/api/auth/challenge', { wallet: sender.address })).json()
      const login = await post(first, '/api/auth/login', {
        wallet: sender.address, signature: await sender.signMessage(challenge.message),
        challengeId: challenge.id, message: challenge.message
      })
      expect(login.status).toBe(200)
      const token = (await login.json()).tokens.accessToken
      const body = { recipientWallet: recipient.address, token: 'USDC', amount: 5, duration: 3600 }
      const headers = { authorization: `Bearer ${token}`, 'x-idempotency-key': 'restart-test' }
      const created = await post(first, '/api/payments/streams', body, headers)
      expect(created.status).toBe(200)
      const id = (await created.json()).stream.id
      first.child.kill('SIGKILL')
      expect((await first.exited).signal).toBe('SIGKILL')
      const second = await startBackend(statePath)
      processes.push(second)
      const replay = await post(second, '/api/payments/streams', body, headers)
      expect(replay.status).toBe(200)
      expect(await replay.json()).toMatchObject({ idempotentReplay: true, stream: { id } })
      const list = await fetch(`${second.url}/api/payments/streams`, { headers: { authorization: `Bearer ${token}` } })
      expect((await list.json()).streams).toHaveLength(1)
    } finally {
      for (const process of processes) {
        if (process.child.exitCode === null && process.child.signalCode === null) process.child.kill('SIGTERM')
        await process.exited
      }
      await fs.rm(dir, { recursive: true, force: true })
    }
  }, 15000)

  it('bounds both challenge types without invalidating existing challenges', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paytray-challenge-cap-'))
    let server
    try {
      await expect(startBackend(path.join(dir, 'state.json'), { AUTH_CHALLENGE_MAX_PENDING: '10001' }))
        .rejects.toThrow('AUTH_CHALLENGE_MAX_PENDING must be an integer between 1 and 10000')
      server = await startBackend(path.join(dir, 'state.json'), { AUTH_CHALLENGE_MAX_PENDING: '2' })
      const wallet = Wallet.createRandom()
      const post = (route, body) => fetch(`${server.url}${route}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
      })
      for (const [challengeRoute, consumeRoute, chainId] of [
        ['/api/auth/challenge', '/api/auth/login', null],
        ['/api/wallet/verify/challenge', '/api/wallet/verify', 8453]
      ]) {
        const body = { wallet: wallet.address, ...(chainId ? { chainId } : {}) }
        const first = await post(challengeRoute, body)
        const second = await post(challengeRoute, body)
        expect(first.status).toBe(200)
        expect(second.status).toBe(200)
        const challenge = (await first.json()).challenge
        expect((await post(challengeRoute, body)).status).toBe(429)
        const payload = {
          ...body, challengeId: challenge.id, message: challenge.message,
          signature: await wallet.signMessage(challenge.message)
        }
        expect((await post(consumeRoute, payload)).status).toBe(200)
        expect((await post(consumeRoute, payload)).status).toBe(401)
        expect((await post(challengeRoute, body)).status).toBe(200)
      }
    } finally {
      if (server && server.child.exitCode === null && server.child.signalCode === null) {
        server.child.kill('SIGTERM')
        await server.exited
      }
      await fs.rm(dir, { recursive: true, force: true })
    }
  }, 15000)

  it('removes admin access after restart and persists narrowed refresh scopes', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paytray-admin-restart-'))
    const processes = []
    try {
      const statePath = path.join(dir, 'state.json')
      const admin = Wallet.createRandom()
      const target = Wallet.createRandom()
      const first = await startBackend(statePath, { ADMIN_WALLETS: admin.address })
      processes.push(first)
      const post = (server, route, body, token) => fetch(`${server.url}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body)
      })
      const { challenge } = await (await post(first, '/api/auth/challenge', { wallet: admin.address })).json()
      const login = await post(first, '/api/auth/login', {
        wallet: admin.address, signature: await admin.signMessage(challenge.message),
        challengeId: challenge.id, message: challenge.message
      })
      expect(login.status).toBe(200)
      const tokens = (await login.json()).tokens
      const action = (server, token) => post(server, '/api/trust/signals', {
        wallet: target.address, type: 'manual_review', reason: 'review'
      }, token)
      expect((await action(first, tokens.accessToken)).status).toBe(200)
      first.child.kill('SIGTERM')
      expect(await first.exited).toEqual({ code: 0, signal: null })
      const second = await startBackend(statePath, { ADMIN_WALLETS: '' })
      processes.push(second)
      expect((await action(second, tokens.accessToken)).status).toBe(403)
      const refresh = await post(second, '/api/auth/refresh', { refreshToken: tokens.refreshToken })
      expect(refresh.status).toBe(200)
      const narrowed = (await refresh.json()).tokens
      expect((await action(second, narrowed.accessToken)).status).toBe(403)
      second.child.kill('SIGKILL')
      expect((await second.exited).signal).toBe('SIGKILL')
      const third = await startBackend(statePath, { ADMIN_WALLETS: admin.address })
      processes.push(third)
      expect((await action(third, narrowed.accessToken)).status).toBe(403)
      const rotated = await post(third, '/api/auth/refresh', { refreshToken: narrowed.refreshToken })
      expect(rotated.status).toBe(200)
      expect((await action(third, (await rotated.json()).tokens.accessToken)).status).toBe(403)
    } finally {
      for (const process of processes) {
        if (process.child.exitCode === null && process.child.signalCode === null) process.child.kill('SIGTERM')
        await process.exited
      }
      await fs.rm(dir, { recursive: true, force: true })
    }
  }, 15000)

  it('requires an existing snapshot when configured and accepts an explicit bootstrap', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paytray-require-state-'))
    let server
    try {
      const statePath = path.join(dir, 'state.json')
      await expect(startBackend(statePath, { STATE_REQUIRE_EXISTING: 'true' }))
        .rejects.toThrow('Required state snapshot does not exist')
      await expect(fs.access(statePath)).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(startBackend(statePath, { STATE_REQUIRE_EXISTING: 'TRUE' }))
        .rejects.toThrow('STATE_REQUIRE_EXISTING must be true or false')
      await expect(fs.access(statePath)).rejects.toMatchObject({ code: 'ENOENT' })

      server = await startBackend(statePath, { STATE_REQUIRE_EXISTING: 'false' })
      const owner = Wallet.createRandom()
      const post = (route, body, token) => fetch(`${server.url}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body)
      })
      const { challenge } = await (await post('/api/auth/challenge', { wallet: owner.address })).json()
      const login = await post('/api/auth/login', {
        wallet: owner.address, signature: await owner.signMessage(challenge.message),
        challengeId: challenge.id, message: challenge.message
      })
      expect(login.status).toBe(200)
      const token = (await login.json()).tokens.accessToken
      const create = await post('/api/payments/streams', {
        recipientWallet: Wallet.createRandom().address, token: 'USDC', amount: 10, duration: 3600
      }, token)
      expect(create.status).toBe(200)
      const streamId = (await create.json()).stream.id
      server.child.kill('SIGTERM')
      expect(await server.exited).toEqual({ code: 0, signal: null })
      server = null
      expect(JSON.parse(await fs.readFile(statePath, 'utf8')).version).toBe(2)
      const savedPath = path.join(dir, 'saved-state.json')
      await fs.rename(statePath, savedPath)
      await expect(startBackend(statePath, { STATE_REQUIRE_EXISTING: 'true' }))
        .rejects.toThrow('Required state snapshot does not exist')
      await expect(fs.access(statePath)).rejects.toMatchObject({ code: 'ENOENT' })
      await fs.rename(savedPath, statePath)
      server = await startBackend(statePath, { STATE_REQUIRE_EXISTING: 'true' })
      const restored = await fetch(`${server.url}/api/payments/streams/${streamId}`, {
        headers: { authorization: `Bearer ${token}` }
      })
      expect(restored.status).toBe(200)
      expect((await restored.json()).stream.id).toBe(streamId)
      server.child.kill('SIGTERM')
      expect(await server.exited).toEqual({ code: 0, signal: null })
      server = null

      const corrupt = '{"version":2}'
      await fs.writeFile(statePath, corrupt)
      await expect(startBackend(statePath, { STATE_REQUIRE_EXISTING: 'true' })).rejects.toThrow('missing profiles')
      expect(await fs.readFile(statePath, 'utf8')).toBe(corrupt)
    } finally {
      if (server && server.child.exitCode === null && server.child.signalCode === null) {
        server.child.kill('SIGTERM')
        await server.exited
      }
      await fs.rm(dir, { recursive: true, force: true })
    }
  }, 15000)

  it('refuses malformed snapshots without starting or overwriting them', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paytray-invalid-state-'))
    try {
      const statePath = path.join(dir, 'state.json')
      for (const [contents, reason] of [
        ['null', 'expected an object'],
        ['{"version":3,"paymentStreams":[]}', 'unsupported version'],
        ['{"version":2,"paymentStreams":[]}', 'missing profiles'],
        ['{"version":1,"paymentStreams":{}}', 'paymentStreams must be an array'],
        ['{"version":1,"sessions":[{"sid":"x","currentJti":"j"}]}', 'malformed session'],
        ['{"version":', 'Unexpected']
      ]) {
        await fs.writeFile(statePath, contents)
        await expect(startBackend(statePath)).rejects.toThrow(reason)
        expect(await fs.readFile(statePath, 'utf8')).toBe(contents)
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  }, 15000)

  it('writes a snapshot on SIGTERM and exits successfully', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paytray-shutdown-'))
    try {
      const statePath = path.join(dir, 'state.json')
      const { child, exited, url } = await startBackend(statePath)
      const health = await (await fetch(`${url}/api/health`)).json()
      expect(health.metrics.reliability).toMatchObject({
        totalStreams: 0, reflectedStreams: 0, reflectedStreamRatioPct: null,
        reliabilityPct: null, evidence: 'unverified_stream_states'
      })
      child.kill('SIGTERM')
      expect(await exited).toEqual({ code: 0, signal: null })
      expect(JSON.parse(await fs.readFile(statePath, 'utf8')).version).toBe(2)
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('upgrades a legacy snapshot on save and rejects a missing v2 section', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paytray-state-upgrade-'))
    let server
    try {
      const statePath = path.join(dir, 'state.json')
      await fs.writeFile(statePath, JSON.stringify({
        version: 1, paymentStreams: [['1', { id: '1', confirmationState: 'submitted' }]]
      }))
      server = await startBackend(statePath)
      server.child.kill('SIGTERM')
      expect(await server.exited).toEqual({ code: 0, signal: null })
      server = null
      const upgraded = JSON.parse(await fs.readFile(statePath, 'utf8'))
      expect(upgraded.version).toBe(2)
      expect(upgraded.paymentStreams).toEqual([['1', { id: '1', confirmationState: 'submitted', riskLearned: false }]])
      server = await startBackend(statePath)
      server.child.kill('SIGTERM')
      expect(await server.exited).toEqual({ code: 0, signal: null })
      server = null
      const restored = JSON.parse(await fs.readFile(statePath, 'utf8'))
      expect(restored.paymentStreams).toEqual(upgraded.paymentStreams)
      delete restored.sessions
      const malformed = JSON.stringify(restored)
      await fs.writeFile(statePath, malformed)
      await expect(startBackend(statePath)).rejects.toThrow('missing sessions')
      expect(await fs.readFile(statePath, 'utf8')).toBe(malformed)
    } finally {
      if (server && server.child.exitCode === null && server.child.signalCode === null) {
        server.child.kill('SIGTERM')
        await server.exited
      }
      await fs.rm(dir, { recursive: true, force: true })
    }
  }, 15000)

  it('logs a failed final flush and exits nonzero', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paytray-shutdown-'))
    try {
      const statePath = path.join(dir, 'state.json')
      const { child, exited, getOutput } = await startBackend(statePath)
      await fs.mkdir(statePath)
      child.kill('SIGTERM')
      expect(await exited).toEqual({ code: 1, signal: null })
      expect(getOutput()).toContain('Final state snapshot flush failed')
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('quarantines interrupted webhook deliveries after restart', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paytray-shutdown-'))
    try {
      const statePath = path.join(dir, 'state.json')
      await fs.writeFile(statePath, JSON.stringify({
        version: 1,
        webhookDeliveries: [
          ['1', { id: '1', status: 'processing', attempts: 1 }],
          ['2', { id: '2', status: 'pending', attempts: 0 }],
          ['3', { id: '3', status: 'producer_pending', attempts: 0 }]
        ]
      }))
      const { child, exited } = await startBackend(statePath)
      child.kill('SIGTERM')
      expect(await exited).toEqual({ code: 0, signal: null })
      const state = JSON.parse(await fs.readFile(statePath, 'utf8'))
      expect(state.webhookDeliveries[0][1]).toMatchObject({
        status: 'dead', attempts: 1, lastError: 'interrupted_delivery_outcome_unknown'
      })
      expect(state.webhookDeliveries[1][1].status).toBe('pending')
      expect(state.webhookDeliveries[2][1]).toMatchObject({
        status: 'dead', attempts: 0, lastError: 'interrupted_producer_outcome_unknown'
      })
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('keeps restored producer-pending deliveries quarantined across crashes until an operator retries', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paytray-producer-recovery-'))
    let server
    try {
      const statePath = path.join(dir, 'state.json')
      const owner = Wallet.createRandom()
      const wallet = owner.address.toLowerCase()
      await fs.writeFile(statePath, JSON.stringify({
        version: 1,
        extensionHooks: [['1', { id: '1', ownerWallet: wallet, event: 'example', callbackUrl: 'https://example.com/hook' }]],
        webhookDeliveries: [['1', {
          id: '1', hookId: '1', event: 'example', callbackUrl: 'https://example.com/hook',
          payload: {}, status: 'producer_pending', attempts: 0
        }]]
      }))
      const env = { STATE_FLUSH_INTERVAL_MS: '600000' }
      server = await startBackend(statePath, env)
      server.child.kill('SIGKILL')
      expect((await server.exited).signal).toBe('SIGKILL')
      expect(JSON.parse(await fs.readFile(statePath, 'utf8')).webhookDeliveries[0][1].status).toBe('producer_pending')
      server = await startBackend(statePath, env)
      const post = (route, body, token) => fetch(`${server.url}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body)
      })
      const { challenge } = await (await post('/api/auth/challenge', { wallet })).json()
      const login = await post('/api/auth/login', {
        wallet, signature: await owner.signMessage(challenge.message),
        challengeId: challenge.id, message: challenge.message
      })
      expect(login.status).toBe(200)
      const token = (await login.json()).tokens.accessToken
      const list = await fetch(`${server.url}/api/ops/webhooks/deliveries`, {
        headers: { authorization: `Bearer ${token}` }
      })
      expect((await list.json()).deliveries[0]).toMatchObject({
        status: 'dead', lastError: 'interrupted_producer_outcome_unknown'
      })
      const processed = await post('/api/ops/webhooks/process', { dryRun: false }, token)
      expect((await processed.json()).processed).toBe(0)
      const state = JSON.parse(await fs.readFile(statePath, 'utf8'))
      expect(state.webhookDeliveries[0][1].status).toBe('dead')
      expect((await post('/api/ops/webhooks/deliveries/1/retry', {}, token)).status).toBe(200)
      server.child.kill('SIGKILL')
      expect((await server.exited).signal).toBe('SIGKILL')
      server = await startBackend(statePath, env)
      const restored = await fetch(`${server.url}/api/ops/webhooks/deliveries`, {
        headers: { authorization: `Bearer ${token}` }
      })
      expect((await restored.json()).deliveries[0].status).toBe('pending')
    } finally {
      if (server && server.child.exitCode === null && server.child.signalCode === null) {
        server.child.kill('SIGTERM')
        await server.exited
      }
      await fs.rm(dir, { recursive: true, force: true })
    }
  }, 20000)

  it('restores an acknowledged webhook retry after abrupt termination', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paytray-retry-crash-'))
    const processes = []
    try {
      const statePath = path.join(dir, 'state.json')
      const owner = Wallet.createRandom()
      await fs.writeFile(statePath, JSON.stringify({
        version: 1,
        extensionHooks: [['1', { id: '1', ownerWallet: owner.address.toLowerCase(), event: 'example', callbackUrl: 'https://example.com/hook' }]],
        webhookDeliveries: [['1', {
          id: '1', hookId: '1', event: 'example', callbackUrl: 'https://example.com/hook',
          payload: {}, status: 'dead', attempts: 1, lastError: 'interrupted_delivery_outcome_unknown'
        }]]
      }))
      const first = await startBackend(statePath)
      processes.push(first)
      const post = (url, body, token) => fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body)
      })
      const { challenge } = await (await post(`${first.url}/api/auth/challenge`, { wallet: owner.address })).json()
      const login = await post(`${first.url}/api/auth/login`, {
        wallet: owner.address, signature: await owner.signMessage(challenge.message),
        challengeId: challenge.id, message: challenge.message
      })
      expect(login.status).toBe(200)
      const token = (await login.json()).tokens.accessToken
      const retry = await post(`${first.url}/api/ops/webhooks/deliveries/1/retry`, {}, token)
      expect(retry.status).toBe(200)
      first.child.kill('SIGKILL')
      expect((await first.exited).signal).toBe('SIGKILL')
      const second = await startBackend(statePath)
      processes.push(second)
      const result = await fetch(`${second.url}/api/ops/webhooks/deliveries`, {
        headers: { authorization: `Bearer ${token}` }
      })
      expect(result.status).toBe(200)
      expect((await result.json()).deliveries[0]).toMatchObject({ id: '1', status: 'pending', attempts: 0, lastError: null })
    } finally {
      for (const process of processes) {
        if (process.child.exitCode === null && process.child.signalCode === null) process.child.kill('SIGTERM')
        await process.exited
      }
      await fs.rm(dir, { recursive: true, force: true })
    }
  }, 15000)

  it('disables previously expanded chains without discarding history or prototype streams', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paytray-chain-quarantine-'))
    let server
    try {
      const statePath = path.join(dir, 'state.json')
      await fs.writeFile(statePath, JSON.stringify({
        version: 1,
        chainRegistry: [
          ['8453', { enabled: true, reason: 'default settlement chain' }],
          ['42161', { enabled: true, reason: 'reliability gate passed', enabledAt: '2025-01-01T00:00:00.000Z' }],
          ['10', { enabled: false, reason: 'previously disabled' }]
        ],
        paymentStreams: [['1', { id: '1', chainId: 42161, confirmationState: 'reflected' }]]
      }))
      server = await startBackend(statePath, { SETTLEMENT_CHAIN_ID: '8453' })
      const health = await (await fetch(`${server.url}/api/health`)).json()
      expect(health.metrics.reliability).toMatchObject({
        totalStreams: 1, reflectedStreams: 1, reflectedStreamRatioPct: 100,
        reliabilityPct: null, evidence: 'unverified_stream_states'
      })
      server.child.kill('SIGTERM')
      expect(await server.exited).toEqual({ code: 0, signal: null })
      const snapshot = JSON.parse(await fs.readFile(statePath, 'utf8'))
      const chains = Object.fromEntries(snapshot.chainRegistry)
      expect(chains['8453'].enabled).toBe(true)
      expect(chains['42161']).toMatchObject({
        enabled: false, reason: 'reliability gate passed',
        enabledAt: '2025-01-01T00:00:00.000Z', disabledReason: 'unverified_reliability_evidence'
      })
      expect(chains['10']).toEqual({ enabled: false, reason: 'previously disabled' })
      expect(snapshot.paymentStreams[0][1].chainId).toBe(42161)
      server = await startBackend(statePath, { SETTLEMENT_CHAIN_ID: '8453' })
      server.child.kill('SIGTERM')
      expect(await server.exited).toEqual({ code: 0, signal: null })
      const restored = JSON.parse(await fs.readFile(statePath, 'utf8'))
      expect(Object.fromEntries(restored.chainRegistry)['42161']).toEqual(chains['42161'])
    } finally {
      if (server && server.child.exitCode === null && server.child.signalCode === null) {
        server.child.kill('SIGTERM')
        await server.exited
      }
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('isolates malformed stream balances in reconciliation and refuses stats and withdrawals', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paytray-invalid-accrual-'))
    let server
    try {
      const statePath = path.join(dir, 'state.json')
      const owner = Wallet.createRandom()
      const wallet = owner.address.toLowerCase()
      const stream = (id, fields) => [id, {
        id, senderWallet: wallet, recipientWallet: wallet, status: 'active',
        confirmationState: 'submitted', start_time: 100, stop_time: 200, amount: 10, withdrawn: 0,
        ...fields
      }]
      await fs.writeFile(statePath, JSON.stringify({
        version: 1, paymentStreams: [
          stream('1', { amount: null }), stream('2', { withdrawn: null }),
          stream('3', { status: 'unknown' }), stream('4', {})
        ]
      }))
      server = await startBackend(statePath)
      const post = (route, body, token) => fetch(`${server.url}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body)
      })
      const { challenge } = await (await post('/api/auth/challenge', { wallet })).json()
      const login = await post('/api/auth/login', {
        wallet, signature: await owner.signMessage(challenge.message),
        challengeId: challenge.id, message: challenge.message
      })
      expect(login.status).toBe(200)
      const token = (await login.json()).tokens.accessToken
      for (const id of ['1', '2', '3']) {
        const stats = await fetch(`${server.url}/api/payments/streams/${id}/stats`, {
          headers: { authorization: `Bearer ${token}` }
        })
        expect(stats.status).toBe(503)
        expect((await post(`/api/payments/streams/${id}/withdraw`, { amount: 1 }, token)).status).toBe(503)
      }
      const scan = await post('/api/ops/reconciliation/run', {}, token)
      expect(scan.status).toBe(200)
      const { report } = await scan.json()
      expect(report.map(({ reasons, manualReview }) => ({ reasons, manualReview }))).toEqual([
        { reasons: ['invalid_stream_accrual'], manualReview: true },
        { reasons: ['invalid_withdrawn'], manualReview: true },
        { reasons: ['invalid_stream_accrual'], manualReview: true },
        { reasons: [], manualReview: false }
      ])
      const snapshot = JSON.parse(await fs.readFile(statePath, 'utf8'))
      expect(snapshot.queueJobs.map(([, job]) => job.status)).toEqual(['manual_review', 'manual_review', 'manual_review'])
      expect(snapshot.paymentStreams.map(([, record]) => record.withdrawn)).toEqual([0, null, 0, 0])
    } finally {
      if (server && server.child.exitCode === null && server.child.signalCode === null) {
        server.child.kill('SIGTERM')
        await server.exited
      }
      await fs.rm(dir, { recursive: true, force: true })
    }
  }, 15000)

  it('flags legacy cancelled streams rather than calculating an invented cutoff', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paytray-legacy-stream-'))
    let server
    try {
      const statePath = path.join(dir, 'state.json')
      const sender = Wallet.createRandom()
      const recipient = Wallet.createRandom()
      await fs.writeFile(statePath, JSON.stringify({
        version: 1,
        paymentStreams: [['1', {
          id: '1', senderWallet: sender.address.toLowerCase(), recipientWallet: recipient.address.toLowerCase(),
          status: 'cancelled', confirmationState: 'submitted', start_time: 100, stop_time: 200, amount: 10, withdrawn: 0
        }]]
      }))
      server = await startBackend(statePath)
      const post = (route, body, token) => fetch(`${server.url}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body)
      })
      const { challenge } = await (await post('/api/auth/challenge', { wallet: sender.address })).json()
      const login = await post('/api/auth/login', {
        wallet: sender.address, signature: await sender.signMessage(challenge.message),
        challengeId: challenge.id, message: challenge.message
      })
      expect(login.status).toBe(200)
      const { tokens } = await login.json()
      const headers = { authorization: `Bearer ${tokens.accessToken}` }
      const stats = await fetch(`${server.url}/api/payments/streams/1/stats`, { headers })
      expect(stats.status).toBe(503)
      expect((await post('/api/payments/streams/1/withdraw', { amount: 1 }, tokens.accessToken)).status).toBe(503)
      expect((await post('/api/payments/streams/1/cancel', {}, tokens.accessToken)).status).toBe(409)
      const reconciliation = await post('/api/ops/reconciliation/run', {}, tokens.accessToken)
      expect(reconciliation.status).toBe(200)
      const report = await reconciliation.json()
      expect(report.report.find((entry) => entry.streamId === '1')).toMatchObject({
        consistent: false, reasons: ['cancellation_time_unknown']
      })
    } finally {
      if (server) {
        server.child.kill('SIGTERM')
        await server.exited
      }
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('restores an acknowledged outcome assertion after abrupt termination', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paytray-assertion-restart-'))
    let server
    try {
      const statePath = path.join(dir, 'state.json')
      const client = Wallet.createRandom()
      const expert = Wallet.createRandom()
      await fs.writeFile(statePath, JSON.stringify({
        version: 1,
        engagementContracts: [['1', {
          id: '1', status: 'closed', clientWallet: client.address.toLowerCase(), expertWallet: expert.address.toLowerCase()
        }]]
      }))
      server = await startBackend(statePath)
      const post = (route, body, token) => fetch(`${server.url}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body)
      })
      const { challenge } = await (await post('/api/auth/challenge', { wallet: client.address })).json()
      const login = await post('/api/auth/login', {
        wallet: client.address, signature: await client.signMessage(challenge.message),
        challengeId: challenge.id, message: challenge.message
      })
      expect(login.status).toBe(200)
      const { tokens } = await login.json()
      const assertion = await post('/api/contracts/1/outcome-assertions', { outcome: 'completed' }, tokens.accessToken)
      expect(assertion.status).toBe(200)
      const original = (await assertion.json()).assertions
      server.child.kill('SIGKILL')
      expect(await server.exited).toEqual({ code: null, signal: 'SIGKILL' })
      server = await startBackend(statePath)
      const restored = await fetch(`${server.url}/api/contracts/1/outcome-assertions`, {
        headers: { authorization: `Bearer ${tokens.accessToken}` }
      })
      expect(restored.status).toBe(200)
      expect((await restored.json()).assertions).toEqual(original)
    } finally {
      if (server && server.child.exitCode === null && server.child.signalCode === null) {
        server.child.kill('SIGTERM')
        await server.exited
      }
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('deduplicates paginated reconciliation jobs across restart and separates manual review', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paytray-reconcile-'))
    let server
    try {
      const statePath = path.join(dir, 'state.json')
      const admin = Wallet.createRandom()
      const owner = Wallet.createRandom()
      const stranger = Wallet.createRandom()
      const stream = (id, fields) => [id, {
        id, senderWallet: owner.address.toLowerCase(), recipientWallet: admin.address.toLowerCase(),
        status: 'active', confirmationState: 'submitted', start_time: 100, stop_time: 200, amount: 10, withdrawn: 0,
        ...fields
      }]
      await fs.writeFile(statePath, JSON.stringify({
        version: 1,
        paymentStreams: [
          stream('1', { status: 'cancelled' }),
          stream('2', { withdrawn: 11 }),
          stream('3', { confirmationState: 'reflected' }),
          stream('4', {})
        ]
      }))
      const env = { ADMIN_WALLETS: admin.address }
      server = await startBackend(statePath, env)
      const post = (route, body, token) => fetch(`${server.url}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body)
      })
      const login = async (wallet) => {
        const { challenge } = await (await post('/api/auth/challenge', { wallet: wallet.address })).json()
        const response = await post('/api/auth/login', {
          wallet: wallet.address, signature: await wallet.signMessage(challenge.message),
          challengeId: challenge.id, message: challenge.message
        })
        expect(response.status).toBe(200)
        return (await response.json()).tokens.accessToken
      }
      const adminToken = await login(admin)
      const strangerToken = await login(stranger)
      const run = (body, token = adminToken) => post('/api/ops/reconciliation/run', body, token)
      expect((await (await run({}, strangerToken)).json()).report).toEqual([])
      const seen = []
      let cursor
      do {
        const response = await run({ limit: 1, cursor })
        expect(response.status).toBe(200)
        const page = await response.json()
        expect(page.report).toHaveLength(1)
        seen.push(page.report[0])
        cursor = page.nextCursor
      } while (cursor)
      expect(seen.map((entry) => entry.streamId)).toEqual(['1', '2', '3', '4'])
      expect(seen.map((entry) => entry.manualReview)).toEqual([true, false, true, false])
      expect((await run({ limit: 0 })).status).toBe(400)
      expect((await run({ cursor: 'not-an-id' })).status).toBe(400)
      const jobs = async () => (await (await fetch(`${server.url}/api/ops/queue/jobs`, {
        headers: { authorization: `Bearer ${adminToken}` }
      })).json()).jobs
      const initial = await jobs()
      expect(initial).toHaveLength(3)
      expect(initial.map((job) => job.status)).toEqual(['manual_review', 'pending', 'manual_review'])
      expect((await post(`/api/ops/queue/jobs/${initial[0].id}/retry`, {}, adminToken)).status).toBe(409)
      const processed = await (await post('/api/ops/queue/process', { limit: 1 }, adminToken)).json()
      expect(processed.results).toHaveLength(1)
      expect(processed.results[0].status).toBe('failed')
      await run({})
      expect(await jobs()).toHaveLength(3)
      server.child.kill('SIGTERM')
      expect(await server.exited).toEqual({ code: 0, signal: null })
      server = await startBackend(statePath, env)
      expect((await run({})).status).toBe(200)
      const restored = await jobs()
      expect(restored).toHaveLength(3)
      expect(restored.map((job) => job.status)).toEqual(['manual_review', 'failed', 'manual_review'])
      const manualJob = await (await post('/api/ops/queue/jobs', {
        type: 'reconcile_stream', payload: { streamId: '3' }
      }, adminToken)).json()
      const result = await (await post('/api/ops/queue/process', {}, adminToken)).json()
      expect(result.results.find((item) => item.id === manualJob.job.id)).toMatchObject({
        status: 'manual_review', error: 'reflected_without_inclusion'
      })
      expect((await post(`/api/ops/queue/jobs/${manualJob.job.id}/retry`, {}, adminToken)).status).toBe(409)
      server.child.kill('SIGTERM')
      expect(await server.exited).toEqual({ code: 0, signal: null })
      const state = JSON.parse(await fs.readFile(statePath, 'utf8'))
      state.paymentStreams.find(([id]) => id === '1')[1].cancelledAtSeconds = 150
      state.paymentStreams.find(([id]) => id === '2')[1].withdrawn = 0
      state.paymentStreams.find(([id]) => id === '3')[1].includedAt = '1970-01-01T00:02:30.000Z'
      await fs.writeFile(statePath, JSON.stringify(state))
      server = await startBackend(statePath, env)
      expect((await post(`/api/ops/queue/jobs/${manualJob.job.id}/retry`, {}, adminToken)).status).toBe(200)
      await run({})
      const rechecked = await jobs()
      expect(rechecked.slice(0, 3).map((job) => job.status)).toEqual(['completed', 'completed', 'completed'])
      const completed = await (await post('/api/ops/queue/process', {}, adminToken)).json()
      expect(completed.results.find((item) => item.id === manualJob.job.id).status).toBe('completed')
    } finally {
      if (server && server.child.exitCode === null && server.child.signalCode === null) {
        server.child.kill('SIGTERM')
        await server.exited
      }
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('restores a logged-in session after a graceful restart', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paytray-shutdown-'))
    const processes = []
    try {
      const statePath = path.join(dir, 'state.json')
      const first = await startBackend(statePath)
      processes.push(first)
      const wallet = Wallet.createRandom()
      const post = (url, body) => fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body)
      })
      const challengeResponse = await post(`${first.url}/api/auth/challenge`, { wallet: wallet.address })
      expect(challengeResponse.status).toBe(200)
      const { challenge } = await challengeResponse.json()
      const login = await post(`${first.url}/api/auth/login`, {
        wallet: wallet.address,
        signature: await wallet.signMessage(challenge.message),
        challengeId: challenge.id,
        message: challenge.message
      })
      expect(login.status).toBe(200)
      const { tokens } = await login.json()
      first.child.kill('SIGTERM')
      expect(await first.exited).toEqual({ code: 0, signal: null })
      const second = await startBackend(statePath)
      processes.push(second)
      const sessions = await fetch(`${second.url}/api/auth/sessions`, {
        headers: { authorization: `Bearer ${tokens.accessToken}` }
      })
      expect(sessions.status).toBe(200)
      expect((await sessions.json()).sessions).toHaveLength(1)
      second.child.kill('SIGTERM')
      expect(await second.exited).toEqual({ code: 0, signal: null })
    } finally {
      for (const process of processes) {
        if (process.child.exitCode === null && process.child.signalCode === null) process.child.kill('SIGTERM')
        await process.exited
      }
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('preserves refresh rotation and logout across abrupt process termination', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paytray-session-crash-'))
    const processes = []
    try {
      const statePath = path.join(dir, 'state.json')
      const first = await startBackend(statePath)
      processes.push(first)
      const wallet = Wallet.createRandom()
      const post = (url, body, token) => fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body)
      })
      const challenge = await (await post(`${first.url}/api/auth/challenge`, { wallet: wallet.address })).json()
      const login = await post(`${first.url}/api/auth/login`, {
        wallet: wallet.address,
        signature: await wallet.signMessage(challenge.challenge.message),
        challengeId: challenge.challenge.id,
        message: challenge.challenge.message
      })
      expect(login.status).toBe(200)
      const original = (await login.json()).tokens
      const refresh = await post(`${first.url}/api/auth/refresh`, { refreshToken: original.refreshToken })
      expect(refresh.status).toBe(200)
      const rotated = (await refresh.json()).tokens
      const currentJti = JSON.parse(Buffer.from(rotated.refreshToken.split('.')[1], 'base64url').toString()).jti
      const priorJti = JSON.parse(Buffer.from(original.refreshToken.split('.')[1], 'base64url').toString()).jti
      const saved = JSON.parse(await fs.readFile(statePath, 'utf8'))
      const family = saved.sessions.find((session) => session.wallet === wallet.address.toLowerCase())
      expect(family.currentJti).toBe(currentJti)
      const expiry = (token) => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).exp * 1000
      expect(family.tokenExpiryTracked).toBe(true)
      expect(family.latestTokenExpiryMs).toBe(Math.max(
        expiry(original.accessToken), expiry(original.refreshToken), expiry(rotated.accessToken), expiry(rotated.refreshToken)
      ))
      expect(currentJti).not.toBe(priorJti)
      first.child.kill('SIGKILL')
      expect((await first.exited).signal).toBe('SIGKILL')

      const second = await startBackend(statePath)
      processes.push(second)
      const sessions = await fetch(`${second.url}/api/auth/sessions`, { headers: { authorization: `Bearer ${rotated.accessToken}` } })
      expect(sessions.status).toBe(200)
      const logout = await post(`${second.url}/api/auth/logout`, {}, rotated.accessToken)
      expect(logout.status).toBe(200)
      second.child.kill('SIGKILL')
      expect((await second.exited).signal).toBe('SIGKILL')

      const third = await startBackend(statePath)
      processes.push(third)
      expect((await fetch(`${third.url}/api/auth/sessions`, { headers: { authorization: `Bearer ${rotated.accessToken}` } })).status).toBe(401)
      expect((await post(`${third.url}/api/auth/refresh`, { refreshToken: rotated.refreshToken })).status).toBe(401)
      expect((await post(`${third.url}/api/auth/refresh`, { refreshToken: original.refreshToken })).status).toBe(401)
    } finally {
      for (const process of processes) {
        if (process.child.exitCode === null && process.child.signalCode === null) process.child.kill('SIGTERM')
        await process.exited
      }
      await fs.rm(dir, { recursive: true, force: true })
    }
  }, 15000)

  it('restores an acknowledged prototype confirmation after abrupt termination', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paytray-confirm-crash-'))
    const processes = []
    try {
      const statePath = path.join(dir, 'state.json')
      const first = await startBackend(statePath, { CHAIN_REQUIRE_VERIFICATION: 'false' })
      processes.push(first)
      const wallet = Wallet.createRandom()
      const post = (url, body, token) => fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body)
      })
      const { challenge } = await (await post(`${first.url}/api/auth/challenge`, { wallet: wallet.address })).json()
      const login = await post(`${first.url}/api/auth/login`, {
        wallet: wallet.address, signature: await wallet.signMessage(challenge.message),
        challengeId: challenge.id, message: challenge.message
      })
      expect(login.status).toBe(200)
      const token = (await login.json()).tokens.accessToken
      const create = await post(`${first.url}/api/payments/streams`, {
        recipientWallet: Wallet.createRandom().address, token: 'USDC', amount: 10, duration: 3600
      }, token)
      expect(create.status).toBe(200)
      const id = (await create.json()).stream.id
      const confirmation = await post(`${first.url}/api/payments/streams/${id}/confirm`, { state: 'included' }, token)
      expect(confirmation.status).toBe(200)
      first.child.kill('SIGKILL')
      expect((await first.exited).signal).toBe('SIGKILL')
      const second = await startBackend(statePath, { CHAIN_REQUIRE_VERIFICATION: 'false' })
      processes.push(second)
      const restored = await fetch(`${second.url}/api/payments/streams/${id}`, {
        headers: { authorization: `Bearer ${token}` }
      })
      expect(restored.status).toBe(200)
      expect((await restored.json()).stream.confirmationState).toBe('included')
    } finally {
      for (const process of processes) {
        if (process.child.exitCode === null && process.child.signalCode === null) process.child.kill('SIGTERM')
        await process.exited
      }
      await fs.rm(dir, { recursive: true, force: true })
    }
  }, 15000)

  it('rejects a rotated refresh token after an abrupt restart and persists reuse revocation', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paytray-reuse-crash-'))
    const processes = []
    try {
      const statePath = path.join(dir, 'state.json')
      const first = await startBackend(statePath)
      processes.push(first)
      const wallet = Wallet.createRandom()
      const post = (url, body) => fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body)
      })
      const { challenge } = await (await post(`${first.url}/api/auth/challenge`, { wallet: wallet.address })).json()
      const login = await post(`${first.url}/api/auth/login`, {
        wallet: wallet.address,
        signature: await wallet.signMessage(challenge.message),
        challengeId: challenge.id,
        message: challenge.message
      })
      expect(login.status).toBe(200)
      const original = (await login.json()).tokens
      const refresh = await post(`${first.url}/api/auth/refresh`, { refreshToken: original.refreshToken })
      expect(refresh.status).toBe(200)
      const rotated = (await refresh.json()).tokens
      first.child.kill('SIGKILL')
      await first.exited
      const second = await startBackend(statePath)
      processes.push(second)
      const replay = await post(`${second.url}/api/auth/refresh`, { refreshToken: original.refreshToken })
      expect(replay.status).toBe(401)
      expect((await replay.json()).error).toContain('reuse detected')
      second.child.kill('SIGKILL')
      await second.exited
      const third = await startBackend(statePath)
      processes.push(third)
      expect((await post(`${third.url}/api/auth/refresh`, { refreshToken: rotated.refreshToken })).status).toBe(401)
    } finally {
      for (const process of processes) {
        if (process.child.exitCode === null && process.child.signalCode === null) process.child.kill('SIGTERM')
        await process.exited
      }
      await fs.rm(dir, { recursive: true, force: true })
    }
  }, 15000)
})
