import { describe, expect, it } from 'vitest'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { Wallet } from 'ethers'

async function startBackend(statePath) {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: process.cwd(),
    env: { ...process.env, HOST: '127.0.0.1', PORT: '0', STATE_FILE_PATH: statePath, DATABASE_URL: '',
      CHAIN_RPC_URL: '', WEBHOOK_MAX_FANOUT_PER_EVENT: '4', WEBHOOK_MAX_HOOKS_PER_OWNER_PER_EVENT: '2' },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let output = ''
  child.stdout.on('data', (data) => { output += data.toString() })
  child.stderr.on('data', (data) => { output += data.toString() })
  const exited = new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code, signal) => resolve({ code, signal }))
  })
  const deadline = Date.now() + 10000
  while (!output.includes('PayTray backend skeleton started')) {
    if (child.exitCode !== null || child.signalCode !== null || Date.now() > deadline) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
      await exited
      throw new Error(`Backend failed to start: ${output}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  const line = output.split('\n').find((item) => item.includes('PayTray backend skeleton started'))
  return { child, exited, url: `http://127.0.0.1:${JSON.parse(line).data.port}` }
}

describe('per-owner webhook registration quota', () => {
  it('refuses startup for a malformed owner quota', async () => {
    const child = spawn(process.execPath, ['server.js'], {
      cwd: process.cwd(),
      env: { ...process.env, WEBHOOK_MAX_HOOKS_PER_OWNER_PER_EVENT: '2abc' },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let output = ''
    child.stdout.on('data', (data) => { output += data.toString() })
    child.stderr.on('data', (data) => { output += data.toString() })
    const result = await new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('close', (code, signal) => resolve({ code, signal }))
    })
    expect(result.code).not.toBe(0)
    expect(output).toContain('WEBHOOK_MAX_HOOKS_PER_OWNER_PER_EVENT must be an integer between 1 and 10000')
  }, 15000)

  it('preserves legacy hooks and enforces active per-event quotas across deletion, concurrent requests and restart', async () => {
    const dir = path.join(process.cwd(), `.webhook-owner-quota-${randomUUID()}`)
    await fs.mkdir(dir)
    let server
    try {
      const statePath = path.join(dir, 'state.json')
      const owner = Wallet.createRandom()
      const other = Wallet.createRandom()
      const event = 'reputation.event.created'
      const hooks = ['1', '2', '3', '4'].map((id) => [id, {
        id, ownerWallet: owner.address, event, callbackUrl: 'https://example.com/hook',
        ...(id === '4' ? { deletedAt: '2025-01-01T00:00:00.000Z' } : {})
      }])
      await fs.writeFile(statePath, JSON.stringify({ version: 1, extensionHooks: hooks }))
      server = await startBackend(statePath)
      const call = (method, route, token, body) => fetch(`${server.url}${route}`, {
        method,
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {})
      })
      const login = async (wallet) => {
        const { challenge } = await (await call('POST', '/api/auth/challenge', null, { wallet: wallet.address })).json()
        const response = await call('POST', '/api/auth/login', null, {
          wallet: wallet.address, signature: await wallet.signMessage(challenge.message),
          challengeId: challenge.id, message: challenge.message
        })
        expect(response.status).toBe(200)
        return (await response.json()).tokens.accessToken
      }
      const ownerToken = await login(owner)
      const otherToken = await login(other)
      const register = (token, hookEvent = event) => call('POST', '/api/extensions/hooks', token,
        { event: hookEvent, callbackUrl: 'https://example.com/hook' })
      const remove = (id) => call('DELETE', `/api/extensions/hooks/${id}`, ownerToken)

      expect((await (await call('GET', '/api/extensions/hooks', ownerToken)).json()).count).toBe(3)
      const rejected = await register(ownerToken)
      expect(rejected.status).toBe(503)
      expect((await rejected.json()).error).toMatch(/Webhook owner limit/)
      expect((await register(ownerToken, 'another.event')).status).toBe(200)
      expect((await register(otherToken)).status).toBe(200)
      const global = await register(otherToken)
      expect(global.status).toBe(503)
      expect((await global.json()).error).toMatch(/Webhook fan-out limit/)
      expect((await call('POST', '/api/reputation/events', ownerToken,
        { wallet: owner.address, outcome: 'completed' })).status).toBe(200)
      const ownerDeliveries = await (await call('GET', '/api/ops/webhooks/deliveries', ownerToken)).json()
      expect(ownerDeliveries.deliveries.filter((item) => ['1', '2', '3'].includes(item.hookId))).toHaveLength(3)
      const preview = await (await call('POST', '/api/ops/webhooks/process', ownerToken, { dryRun: true })).json()
      expect(preview.results).toHaveLength(3)
      expect((await remove('1')).status).toBe(200)
      expect((await register(ownerToken)).status).toBe(503)
      expect((await remove('2')).status).toBe(200)
      const concurrent = await Promise.all(Array.from({ length: 5 }, () => register(ownerToken)))
      expect(concurrent.map((response) => response.status).sort()).toEqual([200, 503, 503, 503, 503])
      const created = (await concurrent.find((response) => response.status === 200).json()).hook
      expect(created.id).toBe('7')
      expect((await remove('1')).status).toBe(200)
      expect((await register(ownerToken)).status).toBe(503)

      server.child.kill('SIGTERM')
      expect(await server.exited).toEqual({ code: 0, signal: null })
      const saved = JSON.parse(await fs.readFile(statePath, 'utf8'))
      expect(saved.webhookDeliveries).toHaveLength(4)
      expect(saved.extensionHooks.find(([id]) => id === '3')[1].deletedAt).toBeUndefined()
      server = await startBackend(statePath)
      expect((await register(ownerToken)).status).toBe(503)
      expect((await remove(created.id)).status).toBe(200)
      expect((await register(ownerToken)).status).toBe(200)
      expect((await register(ownerToken)).status).toBe(503)
    } finally {
      if (server && server.child.exitCode === null && server.child.signalCode === null) {
        server.child.kill('SIGTERM')
        await server.exited
      }
      await fs.rm(dir, { recursive: true, force: true })
    }
  }, 30000)
})
