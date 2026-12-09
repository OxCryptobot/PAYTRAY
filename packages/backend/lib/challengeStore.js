import { RateLimitError } from './errors.js'

export class ChallengeStore {
  #expiryHeap = []
  #positions = new Map()
  #nextOrder = 0

  constructor() {
    this.entries = new Map()
  }

  add(challenge, maxEntries, now = Date.now()) {
    if (this.entries.size >= maxEntries) {
      while (this.#expiryHeap.length && now > this.#expiryHeap[0].expiresAtMs) {
        this.delete(this.#expiryHeap[0].id)
      }
    }

    if (this.entries.size >= maxEntries) {
      const earliestExpiry = this.#expiryHeap[0]?.expiresAtMs ?? Infinity
      const retryAfter = Math.max(1, Math.ceil((earliestExpiry - now + 1) / 1000))
      throw new RateLimitError('Challenge capacity exceeded', retryAfter)
    }

    const position = this.#positions.get(challenge.id)
    this.entries.set(challenge.id, challenge)
    if (position === undefined) {
      const expiresAtMs = Number.isNaN(Number(challenge.expiresAtMs))
        ? Infinity
        : Number(challenge.expiresAtMs)
      this.#positions.set(challenge.id, this.#expiryHeap.length)
      this.#expiryHeap.push({ id: challenge.id, expiresAtMs, order: this.#nextOrder++ })
      this.#repair(this.#expiryHeap.length - 1)
    } else {
      const node = this.#expiryHeap[position]
      const expiresAtMs = Number.isNaN(Number(challenge.expiresAtMs))
        ? Infinity
        : Number(challenge.expiresAtMs)
      if (node.expiresAtMs !== expiresAtMs) {
        node.expiresAtMs = expiresAtMs
        this.#repair(position)
      }
    }
  }

  get(id) {
    return this.entries.get(id)
  }

  delete(id) {
    const position = this.#positions.get(id)
    if (position === undefined) return false

    const last = this.#expiryHeap.pop()
    this.#positions.delete(id)
    this.entries.delete(id)
    if (position < this.#expiryHeap.length) {
      this.#expiryHeap[position] = last
      this.#positions.set(last.id, position)
      this.#repair(position)
    }
    return true
  }

  #less(left, right) {
    return left.expiresAtMs < right.expiresAtMs ||
      (left.expiresAtMs === right.expiresAtMs && left.order < right.order)
  }

  #swap(left, right) {
    const heap = this.#expiryHeap
    ;[heap[left], heap[right]] = [heap[right], heap[left]]
    this.#positions.set(heap[left].id, left)
    this.#positions.set(heap[right].id, right)
  }

  #repair(index) {
    const heap = this.#expiryHeap
    while (index > 0) {
      const parent = Math.floor((index - 1) / 2)
      if (!this.#less(heap[index], heap[parent])) break
      this.#swap(index, parent)
      index = parent
    }

    while (index < heap.length) {
      const left = index * 2 + 1
      const right = left + 1
      let smallest = index
      if (left < heap.length && this.#less(heap[left], heap[smallest])) smallest = left
      if (right < heap.length && this.#less(heap[right], heap[smallest])) smallest = right
      if (smallest === index) break
      this.#swap(index, smallest)
      index = smallest
    }
  }
}
