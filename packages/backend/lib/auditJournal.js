import { createHash } from 'crypto'

const GENESIS = '0'.repeat(64)
const HASH = /^[0-9a-f]{64}$/
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/
const AMOUNT = /^(0|[1-9][0-9]{0,77})$/

// JSON keys are sorted recursively; arrays retain their order. Amounts are decimal strings.
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

function exactObject(value, keys, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.getPrototypeOf(value) !== Object.prototype ||
      Reflect.ownKeys(value).length !== keys.length || keys.some((key) => !Object.hasOwn(value, key))) {
    throw new Error(`Invalid audit journal ${label}`)
  }
}

function identifier(value, label) {
  if (typeof value !== 'string' || !IDENTIFIER.test(value)) throw new Error(`Invalid audit journal ${label}`)
  return value
}

function limit(value, fallback, maximum, label) {
  const result = value === undefined ? fallback : value
  if (!Number.isSafeInteger(result) || result < 1 || result > maximum) throw new Error(`Invalid audit journal ${label}`)
  return result
}

function hashRecord(prevHash, entry) {
  return createHash('sha256').update(canonical({ prevHash, entry }), 'utf8').digest('hex')
}

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

/**
 * Opaque integer units only. Debits increase and credits decrease derived balances.
 * An anchor must be retained independently to detect replacement of the journal and its head.
 * This journal does not prove settlement, authorization, custody, or asset precision.
 */
export class AuditJournal {
  #records = []
  #keys = new Map()
  #maxJournalLength
  #maxEntriesPerPosting

  constructor({ maxJournalLength, maxEntriesPerPosting } = {}) {
    this.#maxJournalLength = limit(maxJournalLength, 10000, 1000000, 'maxJournalLength')
    this.#maxEntriesPerPosting = limit(maxEntriesPerPosting, 100, 1000, 'maxEntriesPerPosting')
  }

  #normalize(posting, allowBigInt) {
    exactObject(posting, ['idempotencyKey', 'entries'], 'posting')
    const idempotencyKey = identifier(posting.idempotencyKey, 'idempotency key')
    if (!Array.isArray(posting.entries) || posting.entries.length < 2 || posting.entries.length > this.#maxEntriesPerPosting) {
      throw new Error('Invalid audit journal entries count')
    }
    const totals = new Map()
    const entries = Array.from(posting.entries, (entry) => {
      exactObject(entry, ['account', 'asset', 'side', 'amount'], 'entry')
      const account = identifier(entry.account, 'account')
      const asset = identifier(entry.asset, 'asset')
      if (entry.side !== 'debit' && entry.side !== 'credit') throw new Error('Invalid audit journal side')
      const amount = allowBigInt && typeof entry.amount === 'bigint' ? entry.amount.toString() : entry.amount
      if (typeof amount !== 'string' || !AMOUNT.test(amount)) throw new Error('Invalid audit journal amount')
      const total = totals.get(asset) || { debit: 0n, credit: 0n, debitCount: 0, creditCount: 0 }
      total[entry.side] += BigInt(amount)
      total[`${entry.side}Count`] += 1
      totals.set(asset, total)
      return { account, asset, side: entry.side, amount }
    })
    for (const total of totals.values()) {
      if (!total.debitCount || !total.creditCount || total.debit !== total.credit) {
        throw new Error('Unbalanced audit journal posting')
      }
    }
    return { idempotencyKey, entries }
  }

  append(posting) {
    const entry = this.#normalize(posting, true)
    const existing = this.#keys.get(entry.idempotencyKey)
    if (existing) {
      if (canonical(existing.entry) !== canonical(entry)) throw new Error('Audit journal idempotency conflict')
      return { replayed: true, record: clone(existing) }
    }
    if (this.#records.length >= this.#maxJournalLength) throw new Error('Audit journal length limit exceeded')
    const prevHash = this.#records.length ? this.#records[this.#records.length - 1].hash : GENESIS
    const record = { prevHash, entry, hash: hashRecord(prevHash, entry) }
    this.#records.push(record)
    this.#keys.set(entry.idempotencyKey, record)
    return { replayed: false, record: clone(record) }
  }

  getBalance(account, asset) {
    identifier(account, 'account')
    identifier(asset, 'asset')
    let balance = 0n
    for (const record of this.#records) {
      for (const entry of record.entry.entries) {
        if (entry.account === account && entry.asset === asset) {
          balance += (entry.side === 'debit' ? 1n : -1n) * BigInt(entry.amount)
        }
      }
    }
    return balance
  }

  /** The optional anchor is an independently retained { length, hash } exact head. */
  verifyChain(anchor) {
    try {
      let prevHash = GENESIS
      const keys = new Set()
      if (this.#records.length > this.#maxJournalLength) throw new Error('journal length limit exceeded')
      for (const record of this.#records) {
        exactObject(record, ['prevHash', 'entry', 'hash'], 'record')
        const entry = this.#normalize(record.entry, false)
        if (keys.has(entry.idempotencyKey)) throw new Error('duplicate idempotency key')
        keys.add(entry.idempotencyKey)
        if (record.prevHash !== prevHash || typeof record.hash !== 'string' || !HASH.test(record.hash) ||
            record.hash !== hashRecord(prevHash, entry)) throw new Error('hash chain mismatch')
        prevHash = record.hash
      }
      if (anchor !== undefined) {
        exactObject(anchor, ['length', 'hash'], 'anchor')
        if (!Number.isSafeInteger(anchor.length) || anchor.length < 0 || typeof anchor.hash !== 'string' || !HASH.test(anchor.hash) ||
            anchor.length !== this.#records.length || anchor.hash !== prevHash) throw new Error('anchor mismatch')
      }
      return { valid: true, length: this.#records.length, hash: prevHash }
    } catch (error) {
      return { valid: false, error: error.message }
    }
  }

  toJSON() {
    const verification = this.verifyChain()
    if (!verification.valid) throw new Error(`Invalid audit journal: ${verification.error}`)
    return { version: 1, records: clone(this.#records), anchor: { length: verification.length, hash: verification.hash } }
  }

  static restore(snapshot, options) {
    exactObject(snapshot, ['version', 'records', 'anchor'], 'snapshot')
    const journal = new AuditJournal(options)
    if (snapshot.version !== 1 || !Array.isArray(snapshot.records) || snapshot.records.length > journal.#maxJournalLength) {
      throw new Error('Invalid audit journal snapshot')
    }
    exactObject(snapshot.anchor, ['length', 'hash'], 'anchor')
    // Validate before copying so non-JSON values cannot be silently transformed.
    journal.#records = snapshot.records
    const result = journal.verifyChain(snapshot.anchor)
    if (!result.valid) throw new Error(`Invalid audit journal: ${result.error}`)
    journal.#records = clone(snapshot.records)
    for (const record of journal.#records) journal.#keys.set(record.entry.idempotencyKey, record)
    return journal
  }
}
