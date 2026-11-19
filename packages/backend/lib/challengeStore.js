import { RateLimitError } from './errors.js'

export class ChallengeStore {
  constructor() {
    this.entries = new Map()
    this.earliestExpiry = Infinity
  }

  add(challenge, maxEntries, now = Date.now()) {
    if (this.entries.size >= maxEntries && now > this.earliestExpiry) {
      this.earliestExpiry = Infinity
      for (const [id, entry] of this.entries) {
        if (now > entry.expiresAtMs) {
          this.entries.delete(id)
        } else {
          this.earliestExpiry = Math.min(this.earliestExpiry, entry.expiresAtMs)
        }
      }
    }
    if (this.entries.size >= maxEntries) {
      const retryAfter = Math.max(1, Math.ceil((this.earliestExpiry - now + 1) / 1000))
      throw new RateLimitError('Challenge capacity exceeded', retryAfter)
    }
    this.entries.set(challenge.id, challenge)
    this.earliestExpiry = Math.min(this.earliestExpiry, challenge.expiresAtMs)
  }

  get(id) {
    return this.entries.get(id)
  }

  delete(id) {
    return this.entries.delete(id)
  }
}
