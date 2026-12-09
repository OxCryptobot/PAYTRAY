import { describe, expect, it } from 'vitest'
import { ArrayIdAllocator, MAX_ID_RESERVATION, NumericIdAllocator, StreamIdAllocator, selectNumericPage, sortedNumericRecords } from '../lib/streamIds.js'

describe('stream ID allocation', () => {
  it('uses the maximum existing ID and advances without reusing IDs in this process', () => {
    const streams = new Map([['9', {}], ['2', {}]])
    const allocator = new StreamIdAllocator(streams)
    expect(allocator.next()).toBe('10')
    streams.set('10', {})
    streams.delete('10')
    expect(allocator.next()).toBe('11')
  })

  it('restores a high-water mark without bypassing existing-ID validation', () => {
    let reservations = 0
    const records = new Map([['12', {}]])
    const allocator = new NumericIdAllocator(records, 'job', () => { reservations += 1 })
    allocator.restoreHighWater(9)
    expect(allocator.highWater()).toBe(9)
    expect(allocator.next()).toBe('13')
    records.clear()
    expect(allocator.highWater()).toBe(13)
    expect(reservations).toBe(1)
    const restored = new NumericIdAllocator(records, 'job')
    restored.restoreHighWater(allocator.highWater())
    expect(restored.next()).toBe('14')
    expect(() => restored.restoreHighWater(1)).toThrow('high-water mark')
    const invalid = new NumericIdAllocator(new Map([['bad', {}]]), 'job')
    invalid.restoreHighWater(50)
    expect(() => invalid.next()).toThrow('require reconciliation')
    expect(() => new NumericIdAllocator(new Map(), 'job').restoreHighWater(-1)).toThrow('high-water mark')
  })

  describe('array ID allocation', () => {
    it('advances above sparse IDs and does not reuse removed IDs in the process', () => {
      const records = [{ id: '3' }, { id: '1' }]
      const allocator = new ArrayIdAllocator(records, 'event')
      expect(allocator.next()).toBe('4')
      records.push({ id: '4' })
      records.pop()
      expect(allocator.next()).toBe('5')
    })

    it('rejects duplicate, invalid, missing, and exhausted IDs', () => {
      for (const records of [[{ id: '1' }, { id: '1' }], [{ id: '01' }], [{}], [null], null]) {
        expect(() => new ArrayIdAllocator(records, 'event').next()).toThrow('require reconciliation')
      }
      expect(() => new ArrayIdAllocator([{ id: String(Number.MAX_SAFE_INTEGER) }], 'event').next())
        .toThrow('ID space exhausted')
    })
  })

  describe('numeric cursor ordering', () => {
    it('matches full sorting across randomized insertion orders, cursors, filters and page sizes', () => {
      let seed = 134921
      const random = () => {
        seed = (seed * 1664525 + 1013904223) >>> 0
        return seed / 0x100000000
      }
      for (let iteration = 0; iteration < 120; iteration++) {
        const ids = Array.from({ length: 1 + Math.floor(random() * 350) }, (_, index) => index * 3 + 1)
        for (let i = ids.length - 1; i > 0; i--) {
          const j = Math.floor(random() * (i + 1))
          ;[ids[i], ids[j]] = [ids[j], ids[i]]
        }
        const records = new Map(ids.map((id) => [String(id), { id: String(id), visible: id % 4 !== 0 }]))
        const limit = 1 + Math.floor(random() * 100)
        const afterId = Math.floor(random() * 1100)
        const expected = [...records.values()].filter((item) => Number(item.id) > afterId && item.visible)
          .sort((a, b) => Number(a.id) - Number(b.id))
        const page = selectNumericPage(records, 'jobs', { limit, afterId, eligible: (item) => item.visible })
        expect(page.records.map((item) => item.id)).toEqual(expected.slice(0, limit).map((item) => item.id))
        expect(page.nextCursor).toBe(expected.length > limit ? expected[limit - 1].id : null)
      }
    })

    it('handles large reverse-ordered collections and validates the whole collection before returning a page', () => {
      const records = new Map()
      for (let id = 50000; id >= 1; id--) records.set(String(id), { id: String(id) })
      const options = { limit: 3, afterId: 49996, eligible: () => true }
      const page = selectNumericPage(records, 'jobs', options)
      expect(page.records.map((item) => item.id)).toEqual(['49997', '49998', '49999'])
      expect(page.nextCursor).toBe('49999')
      records.set('bad', { id: 'bad' })
      expect(() => selectNumericPage(records, 'jobs', options)).toThrow('IDs require reconciliation')
      records.delete('bad')
      records.set('1', { id: '2' })
      expect(() => selectNumericPage(records, 'jobs', { ...options, eligible: () => false })).toThrow('IDs require reconciliation')
      expect(() => selectNumericPage(new Map(), 'jobs', { ...options, limit: 101 })).toThrow(RangeError)
      const last = selectNumericPage(new Map([['9007199254740991', { id: '9007199254740991' }]]), 'jobs', options)
      expect(last.records[0].id).toBe('9007199254740991')
      expect(last.nextCursor).toBeNull()
    })

    it('orders sparse records numerically without modifying the map', () => {
      const records = new Map([['10', { id: '10' }], ['2', { id: '2' }], ['1', { id: '1' }]])
      expect(sortedNumericRecords(records, 'jobs').map((record) => record.id)).toEqual(['1', '2', '10'])
      expect([...records.keys()]).toEqual(['10', '2', '1'])
    })

    it('rejects invalid keys and key/value ID mismatches', () => {
      for (const records of [
        new Map([['01', { id: '01' }]]),
        new Map([['9007199254740992', { id: '9007199254740992' }]]),
        new Map([['1', { id: '2' }]]),
        new Map([['1', {}]])
      ]) {
        expect(() => sortedNumericRecords(records, 'jobs')).toThrow('Cannot paginate jobs: IDs require reconciliation')
      }
    })
  })

  it('fails closed on invalid or exhausted existing IDs', () => {
    for (const id of ['0', '01', '-1', 'abc', '9007199254740992']) {
      expect(() => new StreamIdAllocator(new Map([[id, {}]])).next()).toThrow('require reconciliation')
    }
    expect(() => new StreamIdAllocator(new Map([[String(Number.MAX_SAFE_INTEGER), {}]])).next())
      .toThrow('ID space exhausted')
    const allocator = new StreamIdAllocator(new Map([[String(Number.MAX_SAFE_INTEGER - 1), {}]]))
    expect(allocator.next()).toBe(String(Number.MAX_SAFE_INTEGER))
    expect(() => allocator.next()).toThrow('ID space exhausted')
  })

  it('allocates IDs independently for different resources and reports invalid keys', () => {
    const contracts = new NumericIdAllocator(new Map([['4', {}], ['2', {}]]), 'contract')
    const links = new NumericIdAllocator(new Map([['1', {}]]), 'identity link')
    expect(contracts.next()).toBe('5')
    expect(links.next()).toBe('2')
    expect(() => new NumericIdAllocator(new Map([['bad', {}]]), 'identity link').next())
      .toThrow('Cannot allocate identity link ID')
  })

  it('reserves an entire batch or none when the ID space is exhausted', () => {
    const allocator = new NumericIdAllocator(new Map([[String(Number.MAX_SAFE_INTEGER - 2), {}]]), 'job')
    expect(allocator.reserve(0)).toEqual([])
    expect(() => allocator.reserve(3)).toThrow('ID space exhausted')
    expect(allocator.reserve(2)).toEqual([String(Number.MAX_SAFE_INTEGER - 1), String(Number.MAX_SAFE_INTEGER)])
    expect(() => allocator.next()).toThrow('ID space exhausted')
    expect(() => allocator.reserve(-1)).toThrow(RangeError)
  })

  it('rejects oversized reservations before initializing or advancing the high-water mark', () => {
    let reservations = 0
    const allocator = new NumericIdAllocator(new Map([['9', {}]]), 'job', () => { reservations += 1 })
    expect(() => allocator.reserve(MAX_ID_RESERVATION + 1)).toThrow('batch exceeds 10000')
    try {
      allocator.reserve(MAX_ID_RESERVATION + 1)
    } catch (error) {
      expect(error.statusCode).toBe(503)
    }
    expect(() => allocator.reserve(Number.MAX_SAFE_INTEGER)).toThrow('batch exceeds 10000')
    expect(allocator.highWater()).toBe(0)
    expect(reservations).toBe(0)
    expect(allocator.next()).toBe('10')
    expect(reservations).toBe(1)
    const batch = allocator.reserve(MAX_ID_RESERVATION)
    expect(batch).toHaveLength(MAX_ID_RESERVATION)
    expect(batch[0]).toBe('11')
    expect(batch[batch.length - 1]).toBe('10010')
  })
})
