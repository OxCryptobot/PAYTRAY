import fs from 'fs/promises'
import path from 'path'
import crypto from 'crypto'
import { isValidId } from './streamIds.js'
import { AuditJournal } from './auditJournal.js'

async function ensureDirectory(filePath) {
  const dir = path.dirname(filePath)
  await fs.mkdir(dir, { recursive: true })
}

const mapSections = [
  'profiles', 'paymentStreams', 'calls', 'matchSessions', 'conversationThreads',
  'engagementContracts', 'trustSignals', 'offchainLedger', 'identityLinks',
  'sessionArtifacts', 'chainRegistry', 'paymentCreateIdempotency', 'queueJobs',
  'extensionHooks', 'webhookDeliveries'
]
const objectSections = ['rankingModel', 'learner', 'riskLearner', 'selfReview']
const numericIdSections = [
  'paymentStreams', 'calls', 'matchSessions', 'conversationThreads', 'engagementContracts',
  'trustSignals', 'identityLinks', 'sessionArtifacts', 'queueJobs', 'extensionHooks', 'webhookDeliveries'
]
const idHighWaterSections = [...numericIdSections, 'reputationEvents']
const requiredV2Sections = [
  ...mapSections, 'reputationEvents', 'sessions', ...objectSections, 'learningTrustPolicy', 'updatedAt'
]
const optionalMapSections = ['paymentWithdrawIdempotency']

export const SNAPSHOT_VERSION = 2

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function validateArrayIds(records, section) {
  if (!Array.isArray(records)) throw new Error(`Invalid state snapshot: malformed ${section}`)
  const ids = new Set()
  for (const record of records) {
    if (!isRecord(record) || !isValidId(record.id)) {
      throw new Error(`Invalid state snapshot: invalid ${section} ID`)
    }
    if (ids.has(record.id)) throw new Error(`Invalid state snapshot: duplicate ${section} ID`)
    ids.add(record.id)
  }
}

function validateStateSnapshot(snapshot, { requireV2 = false, validateRecordIds = false } = {}) {
  if (!isRecord(snapshot)) throw new Error('Invalid state snapshot: expected an object')
  if (snapshot.version !== 1 && snapshot.version !== SNAPSHOT_VERSION) {
    throw new Error('Invalid state snapshot: unsupported version')
  }
  if (requireV2 && snapshot.version !== SNAPSHOT_VERSION) {
    throw new Error(`Invalid state snapshot: version ${SNAPSHOT_VERSION} required`)
  }
  if (snapshot.version === SNAPSHOT_VERSION) {
    for (const section of requiredV2Sections) {
      if (!Object.hasOwn(snapshot, section)) throw new Error(`Invalid state snapshot: missing ${section}`)
    }
    for (const field of ['learningTrustPolicy', 'updatedAt']) {
      if (typeof snapshot[field] !== 'string' || snapshot[field].length === 0) {
        throw new Error(`Invalid state snapshot: malformed ${field}`)
      }
    }
  }

  for (const section of [...mapSections, ...optionalMapSections]) {
    if (!Object.hasOwn(snapshot, section)) continue
    const entries = snapshot[section]
    if (!Array.isArray(entries)) throw new Error(`Invalid state snapshot: ${section} must be an array`)
    const keys = new Set()
    for (const entry of entries) {
      if (!Array.isArray(entry) || entry.length !== 2 ||
          typeof entry[0] !== 'string' || entry[0].length === 0 || !isRecord(entry[1])) {
        throw new Error(`Invalid state snapshot: malformed ${section} entry`)
      }
      if (keys.has(entry[0])) throw new Error(`Invalid state snapshot: duplicate ${section} key`)
      keys.add(entry[0])
    }
  }

  if (Object.hasOwn(snapshot, 'auditJournal')) {
    try {
      AuditJournal.restore(snapshot.auditJournal)
    } catch (error) {
      throw new Error(`Invalid state snapshot: corrupt auditJournal: ${error.message}`)
    }
  }

  for (const [, entry] of snapshot.paymentWithdrawIdempotency || []) {
    if (typeof entry.ownerWallet !== 'string' || !/^0x[0-9a-f]{40}$/.test(entry.ownerWallet) ||
        !isValidId(entry.streamId) || typeof entry.amount !== 'number' ||
        !Number.isFinite(entry.amount) || entry.amount <= 0) {
      throw new Error('Invalid state snapshot: malformed paymentWithdrawIdempotency binding')
    }
  }

  if (Object.hasOwn(snapshot, 'reputationEvents') &&
      (!Array.isArray(snapshot.reputationEvents) || snapshot.reputationEvents.some((event) => !isRecord(event)))) {
    throw new Error('Invalid state snapshot: malformed reputationEvents')
  }
  if (Object.hasOwn(snapshot, 'sessions')) {
    if (!Array.isArray(snapshot.sessions)) throw new Error('Invalid state snapshot: sessions must be an array')
    const ids = new Set()
    for (const family of snapshot.sessions) {
      if (!isRecord(family) || typeof family.sid !== 'string' || !family.sid ||
          typeof family.currentJti !== 'string' || !family.currentJti || typeof family.revoked !== 'boolean') {
        throw new Error('Invalid state snapshot: malformed session')
      }
      if (ids.has(family.sid)) throw new Error('Invalid state snapshot: duplicate session')
      ids.add(family.sid)
    }
  }
  for (const section of objectSections) {
    if (Object.hasOwn(snapshot, section) &&
        !(snapshot.version === 1 && snapshot[section] === null) && !isRecord(snapshot[section])) {
      throw new Error(`Invalid state snapshot: malformed ${section}`)
    }
    if (Object.hasOwn(snapshot, 'idHighWater')) {
      if (!isRecord(snapshot.idHighWater)) throw new Error('Invalid state snapshot: malformed idHighWater')
      for (const [section, value] of Object.entries(snapshot.idHighWater)) {
        if (!idHighWaterSections.includes(section) || !Number.isSafeInteger(value) || value < 0) {
          throw new Error(`Invalid state snapshot: malformed idHighWater ${section}`)
        }
      }
    }
  }
  if (validateRecordIds) {
    for (const section of numericIdSections) {
      for (const [key, record] of snapshot[section] || []) {
        if (!isValidId(key) || record.id !== key) {
          throw new Error(`Invalid state snapshot: invalid ${section} ID or key mismatch`)
        }
        if (section === 'conversationThreads') {
          validateArrayIds(record.messages, `conversationThreads ${key} messages`)
        }
      }
    }
    if (Object.hasOwn(snapshot, 'reputationEvents')) {
      validateArrayIds(snapshot.reputationEvents, 'reputationEvents')
    }
  }
}

export async function loadStateSnapshot(filePath, { requireExisting = false, requireV2 = false, validateRecordIds = false } = {}) {
  let raw
  try {
    raw = await fs.readFile(filePath, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') {
      if (requireExisting) throw new Error(`Required state snapshot does not exist: ${filePath}`)
      return null
    }
    throw error
  }
  const snapshot = JSON.parse(raw)
  validateStateSnapshot(snapshot, { requireV2, validateRecordIds })
  return snapshot
}

export async function saveStateSnapshot(filePath, snapshot, options = {}) {
  const contents = JSON.stringify(snapshot, null, 2)
  validateStateSnapshot(JSON.parse(contents), options)
  await ensureDirectory(filePath)
  const tempPath = `${filePath}.${crypto.randomUUID()}.tmp`
  let handle
  let created = false
  let renamed = false
  try {
    handle = await fs.open(tempPath, 'wx', 0o600)
    created = true
    await handle.writeFile(contents, 'utf8')
    await handle.sync()
    await handle.close()
    handle = null
    await fs.rename(tempPath, filePath)
    renamed = true
    const directory = await fs.open(path.dirname(filePath), 'r')
    try {
      await directory.sync()
    } finally {
      await directory.close()
    }
  } finally {
    if (handle) await handle.close()
    if (created && !renamed) await fs.unlink(tempPath).catch((error) => {
      if (error.code !== 'ENOENT') throw error
    })
  }
}

export class SnapshotWriter {
  constructor(capture, save) {
    this.capture = capture
    this.save = save
    this.revision = 0
    this.savedRevision = 0
    this.tail = Promise.resolve()
    this.pending = null
    this.writeFailures = 0
    this.lastWriteSucceeded = null
    this.lastWriteAt = null
    this.writing = false
  }

  markDirty() {
    this.revision += 1
  }

  status() {
    return {
      dirty: this.revision !== this.savedRevision,
      writing: this.writing,
      queued: this.pending !== null,
      failures: this.writeFailures,
      lastWriteSucceeded: this.lastWriteSucceeded,
      lastWriteAt: this.lastWriteAt
    }
  }

  flush(force = false) {
    if (this.pending) {
      this.pending.force ||= force
      return this.pending.promise
    }
    const pending = { force, promise: null }
    const operation = this.tail.catch(() => {}).then(async () => {
      this.pending = null
      if (!pending.force && this.revision === this.savedRevision) return false
      const revision = this.revision
      this.writing = true
      try {
        const snapshot = this.capture()
        await this.save(snapshot)
        this.savedRevision = revision
        this.lastWriteSucceeded = true
        return true
      } catch (error) {
        this.writeFailures += 1
        this.lastWriteSucceeded = false
        throw error
      } finally {
        this.lastWriteAt = new Date().toISOString()
        this.writing = false
      }
    })
    pending.promise = operation
    this.pending = pending
    this.tail = operation
    return operation
  }
}

export default {
  loadStateSnapshot,
  saveStateSnapshot
}
