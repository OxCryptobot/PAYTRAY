import { describe, expect, it, vi } from 'vitest'
import request from 'supertest'
import { Wallet } from 'ethers'
import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import config from '../lib/config.js'
import app, { runScheduledSelfReview } from '../server.js'

async function login(wallet) {
  const challengeResponse = await request(app).post('/api/auth/challenge').send({ wallet: wallet.address })
  expect(challengeResponse.status).toBe(200)
  const challenge = challengeResponse.body.challenge
  const response = await request(app).post('/api/auth/login').send({
    wallet: wallet.address,
    signature: await wallet.signMessage(challenge.message),
    challengeId: challenge.id,
    message: challenge.message
  })
  expect(response.status).toBe(200)
  return response.body.tokens.accessToken
}

describe('self-review persistence', () => {
  it('persists a successful manual review before acknowledging it', async () => {
    const statePath = path.join(process.cwd(), `.self-review-${randomUUID()}.json`)
    const previousPath = config.state.filePath
    config.state.filePath = statePath
    try {
      const token = await login(Wallet.createRandom())
      const response = await request(app)
        .post('/api/intelligence/learning/review')
        .set('Authorization', 'Bearer ' + token)
      expect(response.status).toBe(200)

      const snapshot = JSON.parse(await fs.readFile(statePath, 'utf8'))
      expect(snapshot.selfReview).toMatchObject({
        runs: response.body.selfReview.runs,
        lastRunAt: response.body.selfReview.lastRunAt
      })
    } finally {
      config.state.filePath = previousPath
      await fs.rm(statePath, { force: true })
    }
  })

  it('contains scheduled persistence failures and succeeds on a later retry', async () => {
    const statePath = path.join(process.cwd(), `.self-review-${randomUUID()}.json`)
    const previousPath = config.state.filePath
    config.state.filePath = statePath
    const renameFailure = vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('simulated snapshot failure'))
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await expect(runScheduledSelfReview()).resolves.toBeUndefined()
      expect(errorLog).toHaveBeenCalledWith(expect.stringContaining('Scheduled self-review failed'))
      expect(errorLog).toHaveBeenCalledWith(expect.stringContaining('simulated snapshot failure'))
      renameFailure.mockRestore()

      await expect(runScheduledSelfReview()).resolves.toBeUndefined()
      const snapshot = JSON.parse(await fs.readFile(statePath, 'utf8'))
      expect(snapshot.selfReview.runs).toBeGreaterThan(0)
    } finally {
      renameFailure.mockRestore()
      errorLog.mockRestore()
      config.state.filePath = previousPath
      await fs.rm(statePath, { force: true })
    }
  })

  it('skips overlapping scheduled reviews and rejects manual overlap until the save finishes', async () => {
    const statePath = path.join(process.cwd(), `.self-review-${randomUUID()}.json`)
    const previousPath = config.state.filePath
    config.state.filePath = statePath
    let releaseSave
    let scheduled
    let renameSpy
    try {
      const token = await login(Wallet.createRandom())
      const authorization = 'Bearer ' + token
      const status = await request(app).get('/api/intelligence/learning/status').set('Authorization', authorization)
      const runsBefore = status.body.selfReview.runs
      let saveEntered
      const entered = new Promise((resolve) => { saveEntered = resolve })
      const blocked = new Promise((resolve) => { releaseSave = resolve })
      const originalRename = fs.rename.bind(fs)
      renameSpy = vi.spyOn(fs, 'rename').mockImplementationOnce(async (...args) => {
        saveEntered()
        await blocked
        return originalRename(...args)
      })

      scheduled = runScheduledSelfReview()
      await entered
      await Promise.all(Array.from({ length: 50 }, () => runScheduledSelfReview()))
      const overlap = await request(app).post('/api/intelligence/learning/review').set('Authorization', authorization)
      expect(overlap.status).toBe(409)
      expect(overlap.body.error).toContain('already in progress')
      expect(renameSpy).toHaveBeenCalledTimes(1)

      releaseSave()
      await scheduled
      const saved = JSON.parse(await fs.readFile(statePath, 'utf8'))
      expect(saved.selfReview.runs).toBe(runsBefore + 1)

      const next = await request(app).post('/api/intelligence/learning/review').set('Authorization', authorization)
      expect(next.status).toBe(200)
      expect(next.body.selfReview.runs).toBe(runsBefore + 2)
    } finally {
      if (releaseSave) releaseSave()
      if (scheduled) await scheduled
      if (renameSpy) renameSpy.mockRestore()
      config.state.filePath = previousPath
      await fs.rm(statePath, { force: true })
    }
  })

  it('skips scheduled reviews during a manual review and unlocks after its save fails', async () => {
    const statePath = path.join(process.cwd(), `.self-review-${randomUUID()}.json`)
    const previousPath = config.state.filePath
    config.state.filePath = statePath
    let releaseSave
    let manual
    let renameSpy
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const token = await login(Wallet.createRandom())
      const authorization = 'Bearer ' + token
      let saveEntered
      const entered = new Promise((resolve) => { saveEntered = resolve })
      const blocked = new Promise((resolve) => { releaseSave = resolve })
      renameSpy = vi.spyOn(fs, 'rename').mockImplementationOnce(async () => {
        saveEntered()
        await blocked
        throw new Error('manual snapshot failure')
      })

      manual = request(app).post('/api/intelligence/learning/review').set('Authorization', authorization).then((response) => response)
      await entered
      await Promise.all(Array.from({ length: 10 }, () => runScheduledSelfReview()))
      const overlap = await request(app).post('/api/intelligence/learning/review').set('Authorization', authorization)
      expect(overlap.status).toBe(409)
      expect(renameSpy).toHaveBeenCalledTimes(1)

      releaseSave()
      expect((await manual).status).toBe(500)
      expect(errorLog).toHaveBeenCalledWith(expect.stringContaining('manual snapshot failure'))
      await runScheduledSelfReview()
      expect(renameSpy).toHaveBeenCalledTimes(2)
      const snapshot = JSON.parse(await fs.readFile(statePath, 'utf8'))
      expect(snapshot.selfReview.runs).toBeGreaterThan(0)
    } finally {
      if (releaseSave) releaseSave()
      if (manual) await manual
      if (renameSpy) renameSpy.mockRestore()
      errorLog.mockRestore()
      config.state.filePath = previousPath
      await fs.rm(statePath, { force: true })
    }
  })
})
