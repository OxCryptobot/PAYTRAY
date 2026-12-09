import { describe, expect, it } from 'vitest'
import request from 'supertest'
import { Wallet } from 'ethers'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import config from '../lib/config.js'
import app from '../server.js'

async function login(wallet) {
  const challenge = (await request(app).post('/api/auth/challenge').send({ wallet: wallet.address })).body.challenge
  const response = await request(app).post('/api/auth/login').send({
    wallet: wallet.address, signature: await wallet.signMessage(challenge.message),
    challengeId: challenge.id, message: challenge.message
  })
  expect(response.status).toBe(200)
  return `Bearer ${response.body.tokens.accessToken}`
}

describe('optional scoped list pagination', () => {
  it('preserves legacy lists and pages hooks, deliveries and queue jobs without leaking other owners', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paytray-list-page-'))
    const oldPath = config.state.filePath
    const oldAdmins = config.auth.adminWallets
    config.state.filePath = path.join(dir, 'state.json')
    try {
      const owner = Wallet.createRandom()
      const other = Wallet.createRandom()
      const admin = Wallet.createRandom()
      config.auth.adminWallets = [admin.address.toLowerCase()]
      const ownerAuth = await login(owner)
      const otherAuth = await login(other)
      const adminAuth = await login(admin)
      for (const value of [null, 0, -1, 1.5, '3', {}, true, 9007199254740992]) {
        expect((await request(app).post('/api/ops/queue/jobs').set('Authorization', ownerAuth)
          .send({ type: 'example', maxAttempts: value })).status).toBe(400)
      }
      const hookIds = []
      for (const auth of [ownerAuth, otherAuth, ownerAuth, ownerAuth]) {
        const hook = await request(app).post('/api/extensions/hooks').set('Authorization', auth)
          .send({ event: 'reputation.event.created', callbackUrl: 'https://example.com/hook' })
        expect(hook.status).toBe(200)
        if (auth === ownerAuth) hookIds.push(hook.body.hook.id)
        expect((await request(app).post('/api/ops/queue/jobs').set('Authorization', auth)
          .send({ type: 'example' })).status).toBe(200)
      }
      expect((await request(app).delete(`/api/extensions/hooks/${hookIds[1]}`).set('Authorization', ownerAuth)).status).toBe(200)
      for (let i = 0; i < 2; i++) {
        expect((await request(app).post('/api/reputation/events').set('Authorization', ownerAuth)
          .send({ wallet: owner.address, outcome: 'completed' })).status).toBe(200)
      }

      for (const [route, field, expected] of [
        ['/api/extensions/hooks', 'hooks', 2],
        ['/api/ops/queue/jobs', 'jobs', 3],
        ['/api/ops/webhooks/deliveries', 'deliveries', 4]
      ]) {
        const legacy = await request(app).get(route).set('Authorization', ownerAuth)
        expect(legacy.status).toBe(200)
        expect(legacy.body.count).toBe(expected)
        expect(legacy.body).not.toHaveProperty('nextCursor')
        const foreign = await request(app).get(route).set('Authorization', otherAuth)
        expect(foreign.status).toBe(200)
        expect(foreign.body[field]).toHaveLength(route.includes('deliveries') ? 2 : 1)
        const ownerIds = new Set(legacy.body[field].map((item) => item.id))
        expect(foreign.body[field].every((item) => !ownerIds.has(item.id))).toBe(true)
        const foreignPage = await request(app).get(route).query({ limit: '100' }).set('Authorization', otherAuth)
        expect(foreignPage.status).toBe(200)
        expect(foreignPage.body[field].map((item) => item.id)).toEqual(foreign.body[field].map((item) => item.id))
        expect(foreignPage.body[field].every((item) => !ownerIds.has(item.id))).toBe(true)
        const collected = []
        let cursor
        do {
          const query = { limit: '1', ...(cursor ? { cursor } : {}) }
          const page = await request(app).get(route).query(query).set('Authorization', ownerAuth)
          expect(page.status).toBe(200)
          expect(page.body.count).toBe(page.body[field].length)
          expect(page.body.count).toBeLessThanOrEqual(1)
          collected.push(...page.body[field])
          cursor = page.body.nextCursor
        } while (cursor)
        expect(collected.map((item) => item.id)).toEqual(legacy.body[field].map((item) => item.id))
        expect((await request(app).get(route).query({ cursor: collected.at(-1).id }).set('Authorization', ownerAuth)).body[field]).toEqual([])
        for (const query of [
          'limit=', 'limit=0', 'limit=1.5', 'limit=101', 'limit=9007199254740992',
          'limit=1&limit=2', 'limit%5Bvalue%5D=1', 'cursor=0', 'cursor=01',
          'cursor=9007199254740992', 'cursor=1&cursor=2', 'cursor%5Bvalue%5D=1'
        ]) {
          expect((await request(app).get(`${route}?${query}`).set('Authorization', ownerAuth)).status).toBe(400)
        }
      }
      for (const [route, field, expected] of [
        ['/api/ops/queue/jobs', 'jobs', 4],
        ['/api/ops/webhooks/deliveries', 'deliveries', 6]
      ]) {
        const page = await request(app).get(route).query({ limit: 100 }).set('Authorization', adminAuth)
        expect(page.status).toBe(200)
        expect(page.body[field]).toHaveLength(expected)
        expect(page.body.nextCursor).toBeNull()
      }
      const adminHooks = await request(app).get('/api/extensions/hooks').query({ limit: 100 }).set('Authorization', adminAuth)
      expect(adminHooks.body.hooks).toEqual([])
    } finally {
      config.state.filePath = oldPath
      config.auth.adminWallets = oldAdmins
      await fs.rm(dir, { recursive: true, force: true })
    }
  }, 30000)
})
