import { describe, expect, it, vi } from 'vitest'
import request from 'supertest'
import { Wallet } from 'ethers'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import undici from 'undici'
import config from '../lib/config.js'
import app from '../server.js'

describe('webhook pagination concurrency', () => {
  it('does not send a selected delivery again if another request processes it first', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paytray-webhook-page-'))
    const previousPath = config.state.filePath
    const previousOrigins = config.webhooks.allowedOrigins
    config.state.filePath = path.join(dir, 'state.json')
    config.webhooks.allowedOrigins = ['https://example.com']
    let release
    let started
    const gate = new Promise((resolve) => { release = resolve })
    const began = new Promise((resolve) => { started = resolve })
    const fetchMock = vi.spyOn(undici, 'fetch').mockImplementationOnce(async () => {
      started()
      await gate
      return { ok: true }
    }).mockResolvedValue({ ok: true })
    let first
    try {
      const owner = Wallet.createRandom()
      const challenge = (await request(app).post('/api/auth/challenge').send({ wallet: owner.address })).body.challenge
      const login = await request(app).post('/api/auth/login').send({
        wallet: owner.address,
        signature: await owner.signMessage(challenge.message),
        challengeId: challenge.id,
        message: challenge.message
      })
      expect(login.status).toBe(200)
      const authorization = `Bearer ${login.body.tokens.accessToken}`
      const hook = await request(app).post('/api/extensions/hooks').set('Authorization', authorization)
        .send({ event: 'reputation.event.created', callbackUrl: 'https://example.com/hook' })
      expect(hook.status).toBe(200)
      for (let i = 0; i < 3; i++) {
        const event = await request(app).post('/api/reputation/events').set('Authorization', authorization)
          .send({ wallet: owner.address, outcome: 'completed', paidMinutes: 1 })
        expect(event.status).toBe(200)
      }
      const process = () => request(app).post('/api/ops/webhooks/process').set('Authorization', authorization)
        .send({ dryRun: false, limit: 2 })
      first = process().then((response) => response)
      await began
      const second = await process()
      expect(second.status).toBe(200)
      expect(second.body.results).toHaveLength(2)
      release()
      const firstResponse = await first
      expect(firstResponse.status).toBe(200)
      expect(firstResponse.body.nextCursor).toBe(second.body.results[0].id)
      const sent = [...firstResponse.body.results, ...second.body.results].map((result) => result.id)
      expect(sent).toHaveLength(3)
      expect(new Set(sent).size).toBe(3)
      expect(fetchMock).toHaveBeenCalledTimes(3)
    } finally {
      release()
      if (first) await first
      fetchMock.mockRestore()
      config.state.filePath = previousPath
      config.webhooks.allowedOrigins = previousOrigins
      await fs.rm(dir, { recursive: true, force: true })
    }
  })
})
