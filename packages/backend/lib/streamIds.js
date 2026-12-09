import { AppError } from './errors.js'

export const MAX_ID_RESERVATION = 10000

export function isValidId(id) {
  return typeof id === 'string' && /^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id))
}

export function sortedNumericRecords(records, resource) {
  const entries = Array.from(records.entries())
  for (const [id, record] of entries) {
    if (!isValidId(id) || record?.id !== id) {
      throw new AppError(`Cannot paginate ${resource}: IDs require reconciliation`, 503)
    }
  }
  entries.sort(([a], [b]) => Number(a) - Number(b))
  return entries.map(([, record]) => record)
}

export function selectNumericPage(records, resource, { afterId, limit, eligible }) {
  if (!Number.isSafeInteger(afterId) || afterId < 0 ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 100 || typeof eligible !== 'function') {
    throw new RangeError('Invalid numeric page options')
  }
  const heap = []
  const capacity = limit + 1
  for (const [id, record] of records) {
    if (!isValidId(id) || record?.id !== id) {
      throw new AppError(`Cannot paginate ${resource}: IDs require reconciliation`, 503)
    }
    const numericId = Number(id)
    if (numericId <= afterId || !eligible(record)) continue
    const item = { numericId, record }
    if (heap.length < capacity) {
      heap.push(item)
      let index = heap.length - 1
      while (index > 0) {
        const parent = Math.floor((index - 1) / 2)
        if (heap[parent].numericId >= item.numericId) break
        heap[index] = heap[parent]
        index = parent
      }
      heap[index] = item
    } else if (numericId < heap[0].numericId) {
      let index = 0
      while (index * 2 + 1 < heap.length) {
        let child = index * 2 + 1
        if (child + 1 < heap.length && heap[child + 1].numericId > heap[child].numericId) child += 1
        if (heap[child].numericId <= numericId) break
        heap[index] = heap[child]
        index = child
      }
      heap[index] = item
    }
  }
  heap.sort((a, b) => a.numericId - b.numericId)
  const hasMore = heap.length > limit
  const page = heap.slice(0, limit).map((item) => item.record)
  return { records: page, nextCursor: hasMore ? page[page.length - 1].id : null }
}

export class NumericIdAllocator {
  constructor(records, resource, onReserve = () => {}) {
    this.records = records
    this.resource = resource
    this.onReserve = onReserve
    this.lastId = null
    this.restoredHighWater = 0
  }

  next() {
    return this.reserve(1)[0]
  }

  existingIds() {
    return this.records.keys()
  }

  restoreHighWater(value) {
    if (!Number.isSafeInteger(value) || value < 0 || this.lastId !== null) {
      throw new Error(`Invalid ${this.resource} ID high-water mark`)
    }
    this.restoredHighWater = value
  }

  highWater() {
    return this.lastId ?? this.restoredHighWater
  }

  initialize() {
    if (this.lastId !== null) return
    let highest = this.restoredHighWater
    for (const id of this.existingIds()) {
      if (!isValidId(id)) {
        throw new AppError(`Cannot allocate ${this.resource} ID: existing IDs require reconciliation`, 503)
      }
      highest = Math.max(highest, Number(id))
    }
    this.lastId = highest
  }

  reserve(count) {
    if (!Number.isSafeInteger(count) || count < 0) {
      throw new RangeError('ID reservation count must be a non-negative safe integer')
    }
    if (count > MAX_ID_RESERVATION) {
      throw new AppError(`Cannot allocate ${this.resource} IDs: batch exceeds ${MAX_ID_RESERVATION}`, 503)
    }
    if (count === 0) return []
    this.initialize()
    if (count > Number.MAX_SAFE_INTEGER - this.lastId) {
      throw new AppError(`Cannot allocate ${this.resource} ID: ID space exhausted`, 503)
    }
    const first = this.lastId + 1
    this.lastId += count
    this.onReserve()
    return Array.from({ length: count }, (_, index) => String(first + index))
  }
}

export class ArrayIdAllocator extends NumericIdAllocator {
  * existingIds() {
    if (!Array.isArray(this.records)) {
      throw new AppError(`Cannot allocate ${this.resource} ID: existing records require reconciliation`, 503)
    }
    const seen = new Set()
    for (const record of this.records) {
      const id = record?.id
      if (!isValidId(id) || seen.has(id)) {
        throw new AppError(`Cannot allocate ${this.resource} ID: existing IDs require reconciliation`, 503)
      }
      seen.add(id)
      yield id
    }
  }
}

export class StreamIdAllocator extends NumericIdAllocator {
  constructor(streams, onReserve) {
    super(streams, 'stream', onReserve)
  }
}
