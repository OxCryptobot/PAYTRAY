import crypto from 'crypto'
import jwt from 'jsonwebtoken'
import { verifyMessage } from 'ethers'
import config from './config.js'
import { AuthenticationError, RateLimitError } from './errors.js'

export function generateToken(payload, expiresIn = config.jwt.accessTokenTTL) {
  return jwt.sign(payload, config.jwt.secret, {
    expiresIn,
    algorithm: 'HS256',
    issuer: 'paytray'
  })
}

export function generateServiceToken(payload, secret, expiresIn, issuer = 'paytray-service') {
  if (!secret || typeof secret !== 'string') {
    throw new AuthenticationError('Service token secret is missing')
  }

  return jwt.sign(payload, secret, {
    expiresIn,
    algorithm: 'HS256',
    issuer
  })
}

export function verifyToken(token) {
  try {
    return jwt.verify(token, config.jwt.secret, { algorithms: ['HS256'] })
  } catch (error) {
    throw new AuthenticationError(error.message)
  }
}

export function decodeToken(token) {
  return jwt.decode(token)
}

export function generateTokenPair(userId, walletAddress, scopes = ['core:access'], session = {}) {
  const claims = { userId, walletAddress, scopes }
  if (session.sid) claims.sid = session.sid
  return {
    accessToken: generateToken({ ...claims, type: 'access' }, config.jwt.accessTokenTTL),
    refreshToken: generateToken({ ...claims, type: 'refresh', ...(session.jti ? { jti: session.jti } : {}) }, config.jwt.refreshTokenTTL)
  }
}

export function verifyWalletSignature(message, signature, address) {
  try {
    if (typeof message !== 'string' || typeof signature !== 'string' || typeof address !== 'string') {
      throw new AuthenticationError('Invalid signature payload')
    }

    const recoveredAddress = verifyMessage(message, signature)
    const verified = recoveredAddress.toLowerCase() === address.toLowerCase()

    return {
      verified,
      address: recoveredAddress.toLowerCase(),
      message
    }
  } catch (error) {
    throw new AuthenticationError(`Signature verification failed: ${error.message}`)
  }
}

export function hashValue(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex')
}

export function hashWithSalt(value, salt = crypto.randomBytes(16)) {
  const derivedKey = crypto.pbkdf2Sync(String(value), salt, 100000, 64, 'sha512').toString('hex')
  return `${derivedKey}:${salt.toString('hex')}`
}

export function verifyHash(value, hashedValue) {
  try {
    const [derivedKey, saltHex] = hashedValue.split(':')
    const salt = Buffer.from(saltHex, 'hex')
    const comparison = crypto.pbkdf2Sync(String(value), salt, 100000, 64, 'sha512').toString('hex')
    return crypto.timingSafeEqual(Buffer.from(comparison, 'hex'), Buffer.from(derivedKey, 'hex'))
  } catch {
    return false
  }
}

export function generateRandomToken(length = 32) {
  return crypto.randomBytes(length).toString('hex')
}

class RateLimitMap extends Map {
  #heap = []
  #positions = new Map()

  get earliestResetAt() {
    return this.#heap[0]?.resetAt ?? Infinity
  }

  get indexedSize() {
    return this.#heap.length
  }

  #swap(a, b) {
    const heap = this.#heap
    const node = heap[a]
    heap[a] = heap[b]
    heap[b] = node
    this.#positions.set(heap[a].key, a)
    this.#positions.set(heap[b].key, b)
  }

  #repair(index) {
    const heap = this.#heap
    while (index > 0) {
      const parent = Math.floor((index - 1) / 2)
      if (heap[parent].resetAt <= heap[index].resetAt) break
      this.#swap(parent, index)
      index = parent
    }
    while (index < heap.length) {
      const left = index * 2 + 1
      const right = left + 1
      let smallest = index
      if (left < heap.length && heap[left].resetAt < heap[smallest].resetAt) smallest = left
      if (right < heap.length && heap[right].resetAt < heap[smallest].resetAt) smallest = right
      if (smallest === index) break
      this.#swap(index, smallest)
      index = smallest
    }
  }

  set(key, record) {
    const resetAt = Number(record.resetAt)
    const expiry = Number.isNaN(resetAt) ? Infinity : resetAt
    const index = this.#positions.get(key)
    super.set(key, record)
    if (index === undefined) {
      this.#positions.set(key, this.#heap.length)
      this.#heap.push({ key, resetAt: expiry })
      this.#repair(this.#heap.length - 1)
    } else if (this.#heap[index].resetAt !== expiry) {
      this.#heap[index].resetAt = expiry
      this.#repair(index)
    }
    return this
  }

  delete(key) {
    const index = this.#positions.get(key)
    if (index === undefined) return false
    const last = this.#heap.pop()
    this.#positions.delete(key)
    super.delete(key)
    if (index < this.#heap.length) {
      this.#heap[index] = last
      this.#positions.set(last.key, index)
      this.#repair(index)
    }
    return true
  }

  clear() {
    super.clear()
    this.#heap = []
    this.#positions.clear()
  }

  reclaimExpired(now, maxRemovals = Infinity) {
    let removed = 0
    while (removed < maxRemovals && this.#heap.length && now >= this.#heap[0].resetAt) {
      const { key } = this.#heap[0]
      const record = this.get(key)
      // Recheck the live record: callers can mutate values obtained from the map.
      if (now >= record.resetAt) {
        this.delete(key)
        removed += 1
      } else {
        this.set(key, record)
        // NaN expiries do not expire, even when now is Infinity.
        if (this.earliestResetAt === Infinity && Number.isNaN(Number(record.resetAt))) break
      }
    }
  }
}

export const rateLimitMap = new RateLimitMap()

export const RATE_LIMIT_MAX_KEYS = 50000

// Never evict active windows: that would allow attackers to reset other clients' limits.
export function sweepRateLimits(now = Date.now()) {
  // Explicit sweeps also reconcile resetAt changes made directly on map values.
  for (const [key, record] of rateLimitMap) {
    if (now >= record.resetAt) rateLimitMap.delete(key)
    else rateLimitMap.set(key, record)
  }
}

export function checkRateLimit(key, limit = config.rateLimit.max, windowMs = config.rateLimit.windowMs) {
  const now = Date.now()
  if (!rateLimitMap.has(key) && rateLimitMap.size >= RATE_LIMIT_MAX_KEYS) {
    if (now >= rateLimitMap.earliestResetAt) rateLimitMap.reclaimExpired(now, 1)
    if (rateLimitMap.size >= RATE_LIMIT_MAX_KEYS) {
      throw new RateLimitError('Rate limiter capacity exceeded', Math.max(1, Math.ceil(windowMs / 1000)))
    }
  }
  const record = rateLimitMap.get(key) || { count: 0, resetAt: now + windowMs }

  if (now >= record.resetAt) {
    record.count = 0
    record.resetAt = now + windowMs
  }

  record.count += 1
  rateLimitMap.set(key, record)

  if (record.count > limit) {
    const retryAfter = Math.ceil((record.resetAt - now) / 1000)
    throw new RateLimitError(`Rate limit exceeded. Retry after ${retryAfter}s`, retryAfter)
  }

  return {
    remaining: Math.max(0, limit - record.count),
    resetAt: record.resetAt
  }
}

export function getClientIP(req) {
  return req.ip || req.socket?.remoteAddress || 'unknown'
}

export default {
  generateToken,
  generateServiceToken,
  verifyToken,
  decodeToken,
  generateTokenPair,
  verifyWalletSignature,
  hashValue,
  hashWithSalt,
  verifyHash,
  generateRandomToken,
  checkRateLimit,
  getClientIP,
  rateLimitMap,
  sweepRateLimits
}
