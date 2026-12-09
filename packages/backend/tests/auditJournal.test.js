import { describe, expect, it } from 'vitest'
import { createHash } from 'crypto'
import { AuditJournal } from '../lib/auditJournal.js'

function posting(key = 'key-1', amount = '900719925474099312345') {
  return { idempotencyKey: key, entries: [
    { account: 'alice', asset: 'asset/A', side: 'debit', amount },
    { account: 'bob', asset: 'asset/A', side: 'credit', amount }
  ] }
}

describe('audit journal', () => {
  it('uses exact integers, balanced per asset, and derives signed debit-minus-credit balances', () => {
    const journal = new AuditJournal()
    journal.append(posting('first', 900719925474099312345n))
    journal.append({ idempotencyKey: 'second', entries: [
      { account: 'alice', asset: 'asset/A', side: 'credit', amount: '25' },
      { account: 'bob', asset: 'asset/A', side: 'debit', amount: '25' },
      { account: 'alice', asset: 'asset/B', side: 'debit', amount: '2' },
      { account: 'bob', asset: 'asset/B', side: 'credit', amount: '2' }
    ] })
    expect(journal.getBalance('alice', 'asset/A')).toBe(900719925474099312320n)
    expect(journal.getBalance('bob', 'asset/A')).toBe(-900719925474099312320n)
    expect(journal.getBalance('alice', 'asset/B')).toBe(2n)
    expect(journal.getBalance('alice', 'missing')).toBe(0n)
    expect(journal.verifyChain()).toMatchObject({ valid: true, length: 2 })
    const first = journal.toJSON().records[0]
    expect(first.entry.entries[0].amount).toBe('900719925474099312345')
    const canonical = '{"entry":{"entries":[{"account":"alice","amount":"900719925474099312345","asset":"asset/A","side":"debit"},{"account":"bob","amount":"900719925474099312345","asset":"asset/A","side":"credit"}],"idempotencyKey":"first"},"prevHash":"' + '0'.repeat(64) + '"}'
    expect(first.hash).toBe(createHash('sha256').update(canonical).digest('hex'))
  })

  it('replays equivalent payloads including bigint forms and rejects conflicts, even at capacity', () => {
    const journal = new AuditJournal({ maxJournalLength: 1 })
    const first = journal.append(posting('key', 10n))
    expect(journal.append(posting('key', '10'))).toEqual({ replayed: true, record: first.record })
    expect(() => journal.append(posting('key', '11'))).toThrow('conflict')
    expect(() => journal.append(posting('next', '10'))).toThrow('length limit')
    expect(journal.verifyChain().length).toBe(1)
    const restored = AuditJournal.restore(journal.toJSON(), { maxJournalLength: 1 })
    expect(restored.append(posting('key', '10')).replayed).toBe(true)
    expect(() => restored.append(posting('key', '11'))).toThrow('conflict')
  })

  it('rejects malformed, unsafe and unbalanced postings without mutating state', () => {
    const journal = new AuditJournal({ maxEntriesPerPosting: 2 })
    const cases = [
      posting('key', 1), posting('key', 1.5), posting('key', -1n), posting('key', '-1'),
      posting('key', '1.0'), posting('key', '01'), posting('key', '1e3'), posting('key', '9'.repeat(79)),
      posting('bad key'), posting('__proto__\n'),
      { ...posting(), extra: true },
      { ...posting(), entries: [{ ...posting().entries[0], account: 'a\n' }, posting().entries[1]] },
      { ...posting(), entries: [posting().entries[0], { ...posting().entries[1], asset: 'other' }] },
      { ...posting(), entries: [posting().entries[0], { ...posting().entries[1], amount: '1' }] },
      { ...posting(), entries: [posting().entries[0], { ...posting().entries[1], side: 'debit' }] },
      { ...posting(), entries: [...posting().entries, posting().entries[0]] },
      { ...posting(), entries: new Array(2) }
    ]
    for (const invalid of cases) expect(() => journal.append(invalid)).toThrow()
    expect(journal.verifyChain()).toMatchObject({ valid: true, length: 0 })
    expect(() => new AuditJournal({ maxJournalLength: 1.5 })).toThrow()
    expect(() => new AuditJournal({ maxEntriesPerPosting: 1001 })).toThrow()
  })

  it('round-trips canonically, isolates copies, and rejects tampering, reorder, duplicates and truncation', () => {
    const journal = new AuditJournal()
    journal.append(posting('a', '5'))
    journal.append(posting('b', '6'))
    const snapshot = journal.toJSON()
    const anchor = snapshot.anchor
    const restored = AuditJournal.restore(JSON.parse(JSON.stringify(snapshot)))
    expect(restored.toJSON()).toEqual(snapshot)
    expect(restored.verifyChain(anchor)).toMatchObject({ valid: true })
    expect(restored.verifyChain({ length: 1, hash: snapshot.records[0].hash }).valid).toBe(false)
    const variants = [
      (s) => { s.records[0].entry.entries[0].amount = '6' },
      (s) => { s.records.reverse() },
      (s) => { s.records.pop() },
      (s) => { s.records[1] = s.records[0] },
      (s) => { s.anchor.hash = 'f'.repeat(64) },
      (s) => { delete s.anchor },
      (s) => { s.records[0].entry.entries[0].amount = 5 },
      (s) => { s.records[0].unexpected = true }
    ]
    for (const mutate of variants) {
      const changed = structuredClone(snapshot)
      mutate(changed)
      expect(() => AuditJournal.restore(changed)).toThrow()
    }
    const truncated = structuredClone(snapshot)
    truncated.records.pop()
    truncated.anchor = { length: 1, hash: truncated.records[0].hash }
    const shortened = AuditJournal.restore(truncated)
    expect(shortened.verifyChain(anchor).valid).toBe(false)
    snapshot.records[0].entry.entries[0].amount = '999'
    expect(journal.verifyChain(anchor).valid).toBe(true)
    const result = journal.append(posting('c', '1'))
    result.record.entry.entries[0].amount = '999'
    expect(journal.verifyChain().valid).toBe(true)
    expect(journal.verifyChain(anchor).valid).toBe(false)
  })
})
