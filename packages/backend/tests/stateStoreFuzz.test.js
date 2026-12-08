import { describe, expect, it } from 'vitest'
import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import { loadStateSnapshot, saveStateSnapshot } from '../lib/stateStore.js'
import { NumericIdAllocator, selectNumericPage } from '../lib/streamIds.js'

function seededRandom(seed) {
  let state = seed >>> 0
  return () => {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    return (state >>> 0) / 0x100000000
  }
}

function randomInt(random, min, max) {
  return min + Math.floor(random() * (max - min + 1))
}

function makeSnapshot(random) {
  const mapSections = [
    'profiles', 'paymentStreams', 'calls', 'matchSessions', 'conversationThreads',
    'engagementContracts', 'trustSignals', 'offchainLedger', 'identityLinks',
    'sessionArtifacts', 'chainRegistry', 'paymentCreateIdempotency', 'queueJobs',
    'extensionHooks', 'webhookDeliveries'
  ]
  const numericIdSections = new Set([
    'paymentStreams', 'calls', 'matchSessions', 'conversationThreads', 'engagementContracts',
    'trustSignals', 'identityLinks', 'sessionArtifacts', 'queueJobs', 'extensionHooks', 'webhookDeliveries'
  ])
  const snapshot = {
    version: 2,
    updatedAt: '2026-12-08T00:00:00.000Z',
    learningTrustPolicy: 'seeded-test',
    reputationEvents: [],
    sessions: [],
    rankingModel: {},
    learner: {},
    riskLearner: {},
    selfReview: {}
  }
  for (const section of mapSections) {
    const count = section === 'profiles' ? 2 : randomInt(random, 0, 3)
    const used = new Set()
    snapshot[section] = Array.from({ length: count }, (_, index) => {
      let id
      do { id = String(randomInt(random, 1, 2000)) } while (used.has(id))
      used.add(id)
      const record = { value: randomInt(random, -100, 100) }
      if (numericIdSections.has(section)) record.id = id
      if (section === 'conversationThreads') record.messages = []
      return [section === 'profiles' ? `profile-${index}-${id}` : id, record]
    })
  }
  snapshot.reputationEvents = Array.from({ length: randomInt(random, 0, 3) }, (_, index) => ({
    id: String(index + 1), value: randomInt(random, -100, 100)
  }))
  snapshot.paymentWithdrawIdempotency = [[`withdraw-${randomInt(random, 1, 1000)}`, {
    ownerWallet: `0x${'a'.repeat(39)}${randomInt(random, 0, 9)}`,
    streamId: String(randomInt(random, 1, 2000)),
    amount: randomInt(random, 1, 1000) / 10
  }]]
  snapshot.idHighWater = {
    paymentStreams: randomInt(random, 0, 1000),
    reputationEvents: randomInt(random, 0, 1000)
  }
  return snapshot
}

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

function mutationsFor(snapshot) {
  const result = []
  const add = (name, mutate, validateRecordIds = false) => result.push({
    name, mutate, options: { requireV2: true, validateRecordIds }
  })
  add('downgraded version', (value) => { value.version = 1 })
  add('missing required section', (value) => { delete value.calls })
  add('wrong section type', (value) => { value.paymentStreams = null })
  add('malformed map entry', (value) => { value.calls = [['invalid-entry']] })
  add('duplicate map key', (value) => { value.profiles[1][0] = value.profiles[0][0] })
  add('invalid record ID', (value) => {
    value.paymentStreams = [['01', { id: '01' }]]
  }, true)
  add('record key mismatch', (value) => {
    value.paymentStreams = [['1', { id: '2' }]]
  }, true)
  add('duplicate reputation event ID', (value) => {
    value.reputationEvents = [{ id: '1' }, { id: '1' }]
  }, true)
  add('invalid reputation event ID', (value) => {
    value.reputationEvents = [{ id: 1 }]
  }, true)
  add('missing thread messages', (value) => {
    value.conversationThreads = [['1', { id: '1' }]]
  }, true)
  add('duplicate nested message ID', (value) => {
    value.conversationThreads = [['1', { id: '1', messages: [{ id: '2' }, { id: '2' }] }]]
  }, true)
  add('wrong idHighWater type', (value) => { value.idHighWater = null })
  add('idHighWater NaN', (value) => { value.idHighWater.paymentStreams = NaN })
  add('idHighWater Infinity', (value) => { value.idHighWater.paymentStreams = Infinity })
  add('negative idHighWater', (value) => { value.idHighWater.paymentStreams = -1 })
  add('fractional idHighWater', (value) => { value.idHighWater.paymentStreams = 1.5 })
  add('unsafe idHighWater', (value) => { value.idHighWater.paymentStreams = Number.MAX_SAFE_INTEGER + 1 })
  add('unknown idHighWater section', (value) => { value.idHighWater.unknown = 1 })
  add('invalid withdraw owner', (value) => { value.paymentWithdrawIdempotency[0][1].ownerWallet = 'not-a-wallet' })
  add('invalid withdraw stream ID', (value) => { value.paymentWithdrawIdempotency[0][1].streamId = '01' })
  add('withdraw amount NaN', (value) => { value.paymentWithdrawIdempotency[0][1].amount = NaN })
  add('withdraw amount Infinity', (value) => { value.paymentWithdrawIdempotency[0][1].amount = Infinity })
  add('zero withdraw amount', (value) => { value.paymentWithdrawIdempotency[0][1].amount = 0 })
  add('negative withdraw amount', (value) => { value.paymentWithdrawIdempotency[0][1].amount = -1 })
  add('wrong withdraw amount type', (value) => { value.paymentWithdrawIdempotency[0][1].amount = '2' })
  return result.map((mutation) => ({ ...mutation, snapshot }))
}

async function expectThrownError(operation) {
  let thrown
  try {
    await operation()
  } catch (error) {
    thrown = error
  }
  expect(thrown).toBeInstanceOf(Error)
}

describe('deterministic state and stream ID properties', () => {
  it('round-trips randomized valid snapshots and rejects invalid mutations before replacement and on load', async () => {
    const random = seededRandom(0x5eed1234)
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'paytray-state-fuzz-'))
    const file = path.join(directory, 'state.json')
    const options = { requireV2: true, validateRecordIds: true }
    const mutations = []

    try {
      for (let iteration = 0; iteration < 16; iteration++) {
        const snapshot = makeSnapshot(random)
        await saveStateSnapshot(file, snapshot, options)
        expect(await loadStateSnapshot(file, options)).toEqual(snapshot)
        mutations.push(...mutationsFor(snapshot))
      }

      for (let index = mutations.length - 1; index > 0; index--) {
        const other = Math.floor(random() * (index + 1))
        ;[mutations[index], mutations[other]] = [mutations[other], mutations[index]]
      }
      const prior = await fs.readFile(file, 'utf8')
      for (const mutation of mutations) {
        const invalid = clone(mutation.snapshot)
        mutation.mutate(invalid)
        await expectThrownError(() => saveStateSnapshot(file, invalid, mutation.options))
        expect(await fs.readFile(file, 'utf8')).toBe(prior)

        await fs.writeFile(file, JSON.stringify(invalid))
        await expectThrownError(() => loadStateSnapshot(file, mutation.options))
        await fs.writeFile(file, prior)
      }
    } finally {
      await fs.rm(directory, { recursive: true, force: true })
    }
  }, 5000)

  it('matches numeric page selection to full sorting and preserves randomized reservation invariants', () => {
    const random = seededRandom(0xc0ffee)
    for (let iteration = 0; iteration < 120; iteration++) {
      const ids = Array.from({ length: randomInt(random, 1, 180) }, (_, index) => (index + 1) * 3)
      for (let index = ids.length - 1; index > 0; index--) {
        const other = Math.floor(random() * (index + 1))
        ;[ids[index], ids[other]] = [ids[other], ids[index]]
      }
      const records = new Map(ids.map((id) => [String(id), { id: String(id), eligible: random() > 0.3 }]))
      const afterId = randomInt(random, 0, 600)
      const limit = randomInt(random, 1, 100)
      const expected = [...records.values()]
        .filter((record) => Number(record.id) > afterId && record.eligible)
        .sort((left, right) => Number(left.id) - Number(right.id))
      const page = selectNumericPage(records, 'fuzz-jobs', {
        afterId, limit, eligible: (record) => record.eligible
      })
      expect(page.records.map((record) => record.id)).toEqual(expected.slice(0, limit).map((record) => record.id))
      expect(page.nextCursor).toBe(expected.length > limit ? expected[limit - 1].id : null)

      const existing = new Map(ids.slice(0, randomInt(random, 0, ids.length)).map((id) => [String(id), { id: String(id) }]))
      const existingMaximum = Math.max(0, ...[...existing.keys()].map(Number))
      const restored = randomInt(random, 0, 600)
      const reservedCalls = []
      const allocator = new NumericIdAllocator(existing, 'fuzz-job', () => reservedCalls.push(1))
      allocator.restoreHighWater(restored)
      const start = Math.max(existingMaximum, restored) + 1
      const count = randomInt(random, 0, 8)
      const reserved = allocator.reserve(count)
      expect(reserved).toEqual(Array.from({ length: count }, (_, index) => String(start + index)))
      expect(allocator.highWater()).toBe(count ? start + count - 1 : restored)
      expect(reservedCalls).toHaveLength(count ? 1 : 0)
      const next = allocator.reserve(1)
      expect(next).toEqual([String(Math.max(existingMaximum, restored) + count + 1)])
      expect(allocator.highWater()).toBe(Number(next[0]))
    }
  })
})
