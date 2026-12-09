import { describe, expect, it, vi } from 'vitest'
import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import { loadStateSnapshot, saveStateSnapshot, SnapshotWriter } from '../lib/stateStore.js'

function deferred() {
  let resolve
  let reject
  const promise = new Promise((ok, fail) => {
    resolve = ok
    reject = fail
  })
  return { promise, resolve, reject }
}

function actionSequences(actions, maxLength) {
  const sequences = [[]]
  let frontier = [[]]
  for (let length = 1; length <= maxLength; length += 1) {
    frontier = frontier.flatMap((sequence) => actions.map((action) => [...sequence, action]))
    sequences.push(...frontier)
  }
  return sequences
}

describe('SnapshotWriter', () => {
  it('reports actual write attempts, dirty state, in-flight work and recovery without exposing errors', async () => {
    const deferredWrite = deferred()
    const writeStarted = deferred()
    const save = vi.fn()
      .mockImplementationOnce(() => {
        writeStarted.resolve()
        return deferredWrite.promise
      })
      .mockResolvedValueOnce()
    const writer = new SnapshotWriter(() => ({}), save)
    expect(writer.status()).toEqual({
      dirty: false, writing: false, queued: false, failures: 0, lastWriteSucceeded: null, lastWriteAt: null
    })
    writer.markDirty()
    const first = writer.flush()
    expect(writer.status()).toMatchObject({ dirty: true, queued: true, writing: false })
    await writeStarted.promise
    expect(writer.status().writing).toBe(true)
    const queued = writer.flush()
    expect(writer.status()).toMatchObject({ dirty: true, queued: true, writing: true })
    const failure = expect(first).rejects.toThrow('private disk path')
    deferredWrite.reject(new Error('private disk path'))
    await failure
    await expect(queued).resolves.toBe(true)
    expect(writer.status()).toMatchObject({
      dirty: false, writing: false, queued: false, failures: 1, lastWriteSucceeded: true
    })
    expect(writer.status().lastWriteAt).toMatch(/^\d{4}-\d\d-\d\dT/)
    expect(JSON.stringify(writer.status())).not.toContain('private disk path')
    await expect(writer.flush()).resolves.toBe(false)
    expect(writer.status().failures).toBe(1)
  })

  it('records capture failures and leaves the revision dirty', async () => {
    const writer = new SnapshotWriter(() => { throw new Error('capture failed') }, vi.fn())
    writer.markDirty()
    await expect(writer.flush()).rejects.toThrow('capture failed')
    expect(writer.status()).toMatchObject({
      dirty: true, writing: false, queued: false, failures: 1, lastWriteSucceeded: false
    })
  })

  it('recovers when a queued capture fails after an overlapping write succeeds', async () => {
    const firstWrite = deferred()
    const firstStarted = deferred()
    let value = 1
    let captures = 0
    const saved = []
    const writer = new SnapshotWriter(() => {
      captures += 1
      if (captures === 2) throw new Error('queued capture failed')
      return { value }
    }, async (snapshot) => {
      saved.push(snapshot.value)
      if (saved.length === 1) {
        firstStarted.resolve()
        await firstWrite.promise
      }
    })

    writer.markDirty()
    const first = writer.flush()
    await firstStarted.promise
    value = 2
    writer.markDirty()
    const queued = writer.flush()
    firstWrite.resolve()

    await expect(first).resolves.toBe(true)
    await expect(queued).rejects.toThrow('queued capture failed')
    expect(writer.status()).toMatchObject({
      dirty: true, writing: false, queued: false, failures: 1, lastWriteSucceeded: false
    })
    await expect(writer.flush()).resolves.toBe(true)
    expect(saved).toEqual([1, 2])
    expect(writer.status()).toMatchObject({
      dirty: false, writing: false, queued: false, failures: 1, lastWriteSucceeded: true
    })
  })

  it('serializes overlapping flushes and preserves mutations during a write', async () => {
    const firstWrite = deferred()
    const writeStarted = deferred()
    let value = 1
    const snapshots = []
    const save = vi.fn(async (snapshot) => {
      snapshots.push(snapshot.value)
      if (snapshots.length === 1) {
        writeStarted.resolve()
        await firstWrite.promise
      }
    })

    const writer = new SnapshotWriter(() => ({ value }), save)
    writer.markDirty()
    const first = writer.flush()
    await writeStarted.promise
    expect(save).toHaveBeenCalledTimes(1)
    value = 2
    writer.markDirty()
    const second = writer.flush()
    expect(save).toHaveBeenCalledTimes(1)
    firstWrite.resolve()
    await expect(first).resolves.toBe(true)
    await expect(second).resolves.toBe(true)
    expect(snapshots).toEqual([1, 2])
    await expect(writer.flush()).resolves.toBe(false)
  })

  it('keeps state dirty after a failed write and retries successfully', async () => {
    const save = vi.fn().mockRejectedValueOnce(new Error('disk failure')).mockResolvedValueOnce()
    const writer = new SnapshotWriter(() => ({ value: 1 }), save)
    writer.markDirty()
    await expect(writer.flush()).rejects.toThrow('disk failure')
    await expect(writer.flush()).resolves.toBe(true)
    expect(save).toHaveBeenCalledTimes(2)
    await expect(writer.flush()).resolves.toBe(false)
  })

  it('writes when forced even if no state is dirty', async () => {
    const save = vi.fn().mockResolvedValue()
    const writer = new SnapshotWriter(() => ({ value: 1 }), save)
    await expect(writer.flush(true)).resolves.toBe(true)
    expect(save).toHaveBeenCalledTimes(1)
  })

  it('coalesces queued flushes while retaining mutations made during the active write', async () => {
    const firstWrite = deferred()
    const writeStarted = deferred()
    let value = 1
    const snapshots = []
    const writer = new SnapshotWriter(() => ({ value }), async (snapshot) => {
      snapshots.push(snapshot.value)
      if (snapshots.length === 1) {
        writeStarted.resolve()
        await firstWrite.promise
      }
    })
    writer.markDirty()
    const first = writer.flush()
    await writeStarted.promise
    expect(snapshots).toEqual([1])
    value = 2
    writer.markDirty()
    const queued = Array.from({ length: 1000 }, () => writer.flush())
    expect(queued.every((promise) => promise === queued[0])).toBe(true)
    value = 3
    writer.markDirty()
    firstWrite.resolve()
    expect(await Promise.all([first, ...queued])).toEqual(Array(1001).fill(true))
    expect(snapshots).toEqual([1, 3])
    await expect(writer.flush()).resolves.toBe(false)
  })

  it.each(actionSequences(['markDirty', 'flush', 'force'], 3).map((actions) => ({ actions })))(
    'matches queued-write behavior for action sequence %j',
    async ({ actions }) => {
      const firstWrite = deferred()
      const firstStarted = deferred()
      const secondWrite = deferred()
      const secondStarted = deferred()
      const snapshots = []
      let value = 1
      const writer = new SnapshotWriter(() => ({ value }), async (snapshot) => {
        snapshots.push(snapshot.value)
        if (snapshots.length === 1) {
          firstStarted.resolve()
          await firstWrite.promise
        } else if (snapshots.length === 2) {
          secondStarted.resolve()
          await secondWrite.promise
        }
      })

      writer.markDirty()
      const first = writer.flush()
      await firstStarted.promise

      let queued
      let forced = false
      for (const action of actions) {
        if (action === 'markDirty') {
          value += 1
          writer.markDirty()
        } else {
          const request = writer.flush(action === 'force')
          if (queued) expect(request).toBe(queued)
          else queued = request
          forced ||= action === 'force'
        }
      }

      firstWrite.resolve()
      await expect(first).resolves.toBe(true)
      const shouldWriteAgain = Boolean(queued) && (forced || value !== 1)
      if (queued && shouldWriteAgain) {
        await secondStarted.promise
        expect(snapshots).toEqual([1, value])
        secondWrite.resolve()
        await expect(queued).resolves.toBe(true)
      } else if (queued) {
        await expect(queued).resolves.toBe(false)
        expect(snapshots).toEqual([1])
      } else {
        expect(snapshots).toEqual([1])
      }

      expect(writer.status()).toMatchObject({
        dirty: !shouldWriteAgain && value !== 1,
        writing: false,
        queued: false,
        failures: 0,
        lastWriteSucceeded: true
      })
      expect(snapshots).toHaveLength(shouldWriteAgain ? 2 : 1)
    }
  )

  it('preserves a forced queued request and propagates shared failures without clearing dirty state', async () => {
    const firstWrite = deferred()
    const writeStarted = deferred()
    const save = vi.fn()
      .mockImplementationOnce(() => {
        writeStarted.resolve()
        return firstWrite.promise
      })
      .mockRejectedValueOnce(new Error('coalesced write failed'))
      .mockResolvedValue()
    const writer = new SnapshotWriter(() => ({}), save)
    const first = writer.flush(true)
    await writeStarted.promise
    expect(save).toHaveBeenCalledTimes(1)
    const queued = writer.flush()
    expect(writer.flush(true)).toBe(queued)
    const failure = expect(queued).rejects.toThrow('coalesced write failed')
    firstWrite.resolve()
    await expect(first).resolves.toBe(true)
    await failure
    writer.markDirty()
    await expect(writer.flush()).resolves.toBe(true)
    expect(save).toHaveBeenCalledTimes(3)
  })

  it('fails every queued waiter on a failed shared save and retries the unsaved revision', async () => {
    const firstWrite = deferred()
    const writeStarted = deferred()
    let value = 1
    const saved = []
    const save = vi.fn()
      .mockImplementationOnce(async (snapshot) => {
        saved.push(snapshot.value)
        writeStarted.resolve()
        await firstWrite.promise
      })
      .mockRejectedValueOnce(new Error('disk failure'))
      .mockImplementationOnce(async (snapshot) => { saved.push(snapshot.value) })
    const writer = new SnapshotWriter(() => ({ value }), save)
    writer.markDirty()
    const first = writer.flush()
    await writeStarted.promise
    expect(save).toHaveBeenCalledTimes(1)
    value = 2
    writer.markDirty()
    const waiters = Array.from({ length: 10 }, () => writer.flush())
    const outcomes = Promise.allSettled(waiters)
    firstWrite.resolve()
    await first
    expect(await outcomes).toEqual(Array.from({ length: 10 }, () => ({
      status: 'rejected', reason: expect.objectContaining({ message: 'disk failure' })
    })))
    await expect(writer.flush()).resolves.toBe(true)
    expect(saved).toEqual([1, 2])
    expect(save).toHaveBeenCalledTimes(3)
  })
})

describe('snapshot files', () => {
  it('validates optional withdrawal idempotency bindings before reading or replacing snapshots', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paytray-withdraw-bindings-'))
    try {
      const file = path.join(dir, 'state.json')
      const good = { version: 1, paymentWithdrawIdempotency: [['key', {
        ownerWallet: '0x1234567890123456789012345678901234567890', streamId: '1', amount: 2
      }]] }
      await saveStateSnapshot(file, good)
      const prior = await fs.readFile(file, 'utf8')
      for (const binding of [{}, { ...good.paymentWithdrawIdempotency[0][1], amount: -1 },
        { ...good.paymentWithdrawIdempotency[0][1], streamId: '01' }]) {
        const bad = { version: 1, paymentWithdrawIdempotency: [['key', binding]] }
        await expect(saveStateSnapshot(file, bad)).rejects.toThrow('malformed paymentWithdrawIdempotency')
        expect(await fs.readFile(file, 'utf8')).toBe(prior)
        await fs.writeFile(file, JSON.stringify(bad))
        await expect(loadStateSnapshot(file)).rejects.toThrow('malformed paymentWithdrawIdempotency')
        await fs.writeFile(file, prior)
      }
      expect(await loadStateSnapshot(file)).toEqual(good)
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('atomically replaces a snapshot with owner-only permissions', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paytray-state-'))
    try {
      const file = path.join(dir, 'state.json')
      await saveStateSnapshot(file, { version: 1 })
      await saveStateSnapshot(file, { version: 1, profiles: [] })
      expect(await loadStateSnapshot(file)).toEqual({ version: 1, profiles: [] })
      expect((await fs.stat(file)).mode & 0o777).toBe(0o600)
      expect(await fs.readdir(dir)).toEqual(['state.json'])
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('rejects invalid snapshots instead of silently restoring partial state', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paytray-state-'))
    try {
      const file = path.join(dir, 'state.json')
      expect(await loadStateSnapshot(file)).toBeNull()
      await expect(loadStateSnapshot(file, { requireExisting: true })).rejects.toThrow('Required state snapshot does not exist')
      const invalid = [
        ['null', 'expected an object'],
        ['[]', 'expected an object'],
        ['{}', 'unsupported version'],
        ['{"version":3}', 'unsupported version'],
        ['{"version":2}', 'missing profiles'],
        ['{"version":1,"paymentStreams":null}', 'paymentStreams must be an array'],
        ['{"version":1,"paymentStreams":[["1"]]}', 'malformed paymentStreams entry'],
        ['{"version":1,"profiles":[["1",{}],["1",{}]]}', 'duplicate profiles key'],
        ['{"version":1,"sessions":[{"sid":"x","currentJti":"j"}]}', 'malformed session'],
        ['{"version":1,"sessions":[{"sid":"x","currentJti":"j","revoked":true},{"sid":"x","currentJti":"k","revoked":false}]}', 'duplicate session'],
        ['{"version":1,"reputationEvents":[null]}', 'malformed reputationEvents'],
        ['{"version":1,"rankingModel":[]}', 'malformed rankingModel']
      ]
      for (const [contents, reason] of invalid) {
        await fs.writeFile(file, contents)
        await expect(loadStateSnapshot(file)).rejects.toThrow(reason)
        expect(await fs.readFile(file, 'utf8')).toBe(contents)
      }
      await fs.writeFile(file, '{"version":1,"profiles":[]}')
      await expect(loadStateSnapshot(file)).resolves.toEqual({ version: 1, profiles: [] })
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('requires every v2 section on read and prevents invalid replacements', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paytray-state-v2-'))
    try {
      const file = path.join(dir, 'state.json')
      const snapshot = {
        version: 2, updatedAt: '2026-11-14T00:00:00.000Z', learningTrustPolicy: 'test',
        profiles: [], paymentStreams: [], calls: [], matchSessions: [], conversationThreads: [],
        engagementContracts: [], trustSignals: [], offchainLedger: [], identityLinks: [],
        sessionArtifacts: [], chainRegistry: [], paymentCreateIdempotency: [], queueJobs: [],
        extensionHooks: [], webhookDeliveries: [], reputationEvents: [], sessions: [],
        rankingModel: {}, learner: {}, riskLearner: {}, selfReview: {}
      }
      await saveStateSnapshot(file, snapshot)
      expect(await loadStateSnapshot(file)).toEqual(snapshot)
      const prior = await fs.readFile(file, 'utf8')
      for (const section of Object.keys(snapshot).filter((key) => key !== 'version')) {
        const partial = { ...snapshot }
        delete partial[section]
        await expect(saveStateSnapshot(file, partial)).rejects.toThrow(`missing ${section}`)
        expect(await fs.readFile(file, 'utf8')).toBe(prior)
        await fs.writeFile(file, JSON.stringify(partial))
        await expect(loadStateSnapshot(file)).rejects.toThrow(`missing ${section}`)
        await fs.writeFile(file, prior)
      }
      await expect(saveStateSnapshot(file, { ...snapshot, learner: null })).rejects.toThrow('malformed learner')
      await expect(saveStateSnapshot(file, { ...snapshot, profiles: [['1', undefined]] })).rejects.toThrow('malformed profiles entry')
      expect(await fs.readFile(file, 'utf8')).toBe(prior)
      expect(await fs.readdir(dir)).toEqual(['state.json'])
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('validates optional ID high-water marks on load and before replacing state', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paytray-state-ids-'))
    try {
      const file = path.join(dir, 'state.json')
      const good = { version: 1, idHighWater: { identityLinks: 12, reputationEvents: 0 } }
      await saveStateSnapshot(file, good)
      const prior = await fs.readFile(file, 'utf8')
      for (const idHighWater of [null, [], { identityLinks: -1 }, { identityLinks: 1.5 },
        { identityLinks: '12' }, { identityLinks: Number.MAX_SAFE_INTEGER + 1 }, { unknown: 3 }]) {
        const bad = { version: 1, idHighWater }
        await expect(saveStateSnapshot(file, bad)).rejects.toThrow('malformed idHighWater')
        expect(await fs.readFile(file, 'utf8')).toBe(prior)
        await fs.writeFile(file, JSON.stringify(bad))
        await expect(loadStateSnapshot(file)).rejects.toThrow('malformed idHighWater')
        await fs.writeFile(file, prior)
      }
      expect(await loadStateSnapshot(file)).toEqual(good)
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('optionally rejects downgraded versions and malformed IDs on read and before replacement', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paytray-state-strict-'))
    try {
      const file = path.join(dir, 'state.json')
      const options = { requireV2: true, validateRecordIds: true }
      const snapshot = {
        version: 2, updatedAt: '2026-11-16T00:00:00.000Z', learningTrustPolicy: 'test',
        profiles: [], paymentStreams: [], calls: [], matchSessions: [], conversationThreads: [],
        engagementContracts: [], trustSignals: [], offchainLedger: [], identityLinks: [],
        sessionArtifacts: [], chainRegistry: [], paymentCreateIdempotency: [], queueJobs: [],
        extensionHooks: [], webhookDeliveries: [], reputationEvents: [], sessions: [],
        rankingModel: {}, learner: {}, riskLearner: {}, selfReview: {}
      }
      await saveStateSnapshot(file, snapshot, options)
      const prior = await fs.readFile(file, 'utf8')
      const invalid = [
        [{ ...snapshot, version: 1 }, 'version 2 required'],
        ...['paymentStreams', 'calls', 'matchSessions', 'conversationThreads', 'engagementContracts',
          'trustSignals', 'identityLinks', 'sessionArtifacts', 'queueJobs', 'extensionHooks', 'webhookDeliveries']
          .map((section) => [{ ...snapshot, [section]: [['1', { id: '2' }]] }, `invalid ${section} ID`]),
        [{ ...snapshot, queueJobs: [['01', { id: '01' }]] }, 'invalid queueJobs ID'],
        [{ ...snapshot, queueJobs: [['9007199254740992', { id: '9007199254740992' }]] }, 'invalid queueJobs ID'],
        [{ ...snapshot, conversationThreads: [['1', { id: '1' }]] }, 'malformed conversationThreads 1 messages'],
        [{ ...snapshot, conversationThreads: [['1', { id: '1', messages: [{ id: '2' }, { id: '2' }] }]] }, 'duplicate conversationThreads 1 messages ID'],
        [{ ...snapshot, reputationEvents: [{ id: '1' }, { id: '1' }] }, 'duplicate reputationEvents ID'],
        [{ ...snapshot, reputationEvents: [{ id: 1 }] }, 'invalid reputationEvents ID']
      ]
      for (const [value, reason] of invalid) {
        await expect(saveStateSnapshot(file, value, options)).rejects.toThrow(reason)
        expect(await fs.readFile(file, 'utf8')).toBe(prior)
        await fs.writeFile(file, JSON.stringify(value))
        await expect(loadStateSnapshot(file, options)).rejects.toThrow(reason)
        await fs.writeFile(file, prior)
      }
      const valid = {
        ...snapshot, conversationThreads: [['3', { id: '3', messages: [{ id: '7' }] }]],
        reputationEvents: [{ id: '7' }], paymentStreams: [['2', { id: '2' }]]
      }
      await saveStateSnapshot(file, valid, options)
      expect(await loadStateSnapshot(file, options)).toEqual(valid)
      await fs.writeFile(file, '{"version":1,"reputationEvents":[{"id":"1"},{"id":"1"}]}')
      await expect(loadStateSnapshot(file)).resolves.toMatchObject({ version: 1 })
      await expect(loadStateSnapshot(file, { validateRecordIds: true })).rejects.toThrow('duplicate reputationEvents ID')
      await fs.unlink(file)
      expect(await loadStateSnapshot(file, options)).toBeNull()
      await expect(loadStateSnapshot(file, { ...options, requireExisting: true })).rejects.toThrow('does not exist')
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('removes its temporary file when replacement fails', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paytray-state-'))
    try {
      const target = path.join(dir, 'target')
      await fs.mkdir(target)
      await expect(saveStateSnapshot(target, { version: 1 })).rejects.toThrow()
      expect(await fs.readdir(dir)).toEqual(['target'])
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })
})
