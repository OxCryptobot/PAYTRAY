import { describe, expect, it, vi } from 'vitest'
import request from 'supertest'
import { Wallet } from 'ethers'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import config from '../lib/config.js'
import app from '../server.js'

describe('snapshot persistence diagnostics', () => {
  it('exposes failed writes and later recovery without exposing the error', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paytray-snapshot-metrics-'))
    const oldPath = config.state.filePath
    config.state.filePath = path.join(dir, 'state.json')
    try {
      const owner = Wallet.createRandom()
      const challengeResponse = await request(app).post('/api/auth/challenge').send({ wallet: owner.address })
      const challenge = challengeResponse.body.challenge
      const login = await request(app).post('/api/auth/login').send({
        wallet: owner.address, signature: await owner.signMessage(challenge.message),
        challengeId: challenge.id, message: challenge.message
      })
      expect(login.status).toBe(200)
      const authorization = `Bearer ${login.body.tokens.accessToken}`
      const baseline = await request(app).get('/metrics').set('Authorization', authorization)
      expect(baseline.text).toContain('paytray_snapshot_write_failures_total 0\n')
      const fail = vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('private disk failure'))
      try {
        const hook = await request(app).post('/api/extensions/hooks').set('Authorization', authorization)
          .send({ event: 'snapshot.metrics.test', callbackUrl: 'https://example.com/hook' })
        expect(hook.status).toBe(500)
      } finally {
        fail.mockRestore()
      }
      const slo = await request(app).get('/api/ops/slo').set('Authorization', authorization)
      expect(slo.body.slo.operations.snapshot).toMatchObject({
        dirty: true, writing: false, failures: 1, lastWriteSucceeded: false
      })
      expect(JSON.stringify(slo.body)).not.toContain('private disk failure')
      const ether = await request(app).get('/api/ops/ether/assessment').set('Authorization', authorization)
      expect(ether.status).toBe(200)
      expect(ether.headers['cache-control']).toBe('no-store')
      expect(ether.body).toMatchObject({ success: true, mode: 'read_only_rules', scope: 'process_local',
        assessment: { severity: 'warning', evidenceComplete: true } })
      expect(ether.body.assessment.observations).toEqual(expect.arrayContaining([
        expect.objectContaining({ code: 'SNAPSHOT_LAST_WRITE_FAILED', value: false }),
        expect.objectContaining({ code: 'SNAPSHOT_FAILURES_OBSERVED', value: 1 })
      ]))
      expect(JSON.stringify(ether.body)).not.toContain('private disk failure')
      const metrics = await request(app).get('/metrics').set('Authorization', authorization)
      expect(metrics.text).toContain('paytray_snapshot_write_failures_total 1\n')
      expect(metrics.text).toContain('paytray_snapshot_last_write_success 0\n')
      expect(metrics.text).toContain('paytray_snapshot_dirty 1\n')
      expect((await request(app).post('/api/ops/state/persist').set('Authorization', authorization).send({})).status).toBe(200)
      const recovered = await request(app).get('/metrics').set('Authorization', authorization)
      expect(recovered.text).toContain('paytray_snapshot_write_failures_total 1\n')
      expect(recovered.text).toContain('paytray_snapshot_last_write_success 1\n')
      expect(recovered.text).toContain('paytray_snapshot_dirty 0\n')
      const etherRecovered = await request(app).get('/api/ops/ether/assessment').set('Authorization', authorization)
      expect(etherRecovered.body.assessment.observations).toEqual(expect.arrayContaining([
        expect.objectContaining({ code: 'SNAPSHOT_LAST_WRITE_SUCCEEDED', value: true }),
        expect.objectContaining({ code: 'SNAPSHOT_FAILURES_OBSERVED', value: 1 })
      ]))

      const failBetweenScrapes = vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('private disk failure'))
      try {
        const hook = await request(app).post('/api/extensions/hooks').set('Authorization', authorization)
          .send({ event: 'snapshot.metrics.second', callbackUrl: 'https://example.com/hook' })
        expect(hook.status).toBe(500)
      } finally {
        failBetweenScrapes.mockRestore()
      }
      expect((await request(app).post('/api/ops/state/persist').set('Authorization', authorization).send({})).status).toBe(200)
      const nextScrape = await request(app).get('/metrics').set('Authorization', authorization)
      expect(nextScrape.text).toContain('paytray_snapshot_write_failures_total 2\n')
      expect(nextScrape.text).toContain('paytray_snapshot_last_write_success 1\n')
    } finally {
      config.state.filePath = oldPath
      await fs.rm(dir, { recursive: true, force: true })
    }
  })
})
