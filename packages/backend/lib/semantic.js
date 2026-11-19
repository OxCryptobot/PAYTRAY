// Informational lexical similarity using hashed character n-grams and a small alias lexicon.

const DIM = 512

const SYNONYMS = {
  rust: ['rustlang'],
  frontend: ['front end', 'front-end'],
  backend: ['back end', 'back-end'],
  security: ['cybersecurity', 'cyber security', 'infosec', 'information security'],
  defi: ['decentralized finance'],
  ml: ['machine learning'],
  nodejs: ['node.js', 'node js'],
  javascript: ['js'],
  typescript: ['ts'],
  postgres: ['postgresql'],
  k8s: ['kubernetes']
}

const CANON = new Map()
for (const [canon, aliases] of Object.entries(SYNONYMS)) {
  for (const alias of aliases) CANON.set(normalize(alias), canon)
}
const MAX_ALIAS_WORDS = Math.max(...Array.from(CANON.keys(), (alias) => alias.split(' ').length))

function hash(str) {
  let h = 2166136261
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

function normalize(text) {
  return String(text || '').toLowerCase().replace(/[^a-z0-9+# ]+/g, ' ').replace(/\s+/g, ' ').trim()
}

export function canonicalize(text) {
  const words = normalize(text).split(' ').filter(Boolean)
  const output = []
  for (let i = 0; i < words.length;) {
    let matched = false
    for (let length = Math.min(MAX_ALIAS_WORDS, words.length - i); length > 0; length -= 1) {
      const canon = CANON.get(words.slice(i, i + length).join(' '))
      if (canon) {
        output.push(canon)
        i += length
        matched = true
        break
      }
    }
    if (!matched) output.push(words[i++])
  }
  return output.join(' ')
}

export function embed(text) {
  const vec = new Float32Array(DIM)
  const canon = canonicalize(text)
  if (!canon) return vec
  for (const word of canon.split(' ')) {
    vec[hash(`w:${word}`) % DIM] += 2
    const padded = `^${word}$`
    for (let i = 0; i + 3 <= padded.length; i += 1) {
      vec[hash(`g:${padded.slice(i, i + 3)}`) % DIM] += 1
    }
  }
  let norm = 0
  for (const v of vec) norm += v * v
  norm = Math.sqrt(norm) || 1
  for (let i = 0; i < DIM; i += 1) vec[i] /= norm
  return vec
}

export function cosine(a, b) {
  let dot = 0
  for (let i = 0; i < a.length; i += 1) dot += a[i] * b[i]
  return Math.max(0, Math.min(1, dot))
}

export class BoundedVectorCache {
  constructor({ maxEntries = 1024, maxKeyLength = 1000, vectorize = embed } = {}) {
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1 || !Number.isSafeInteger(maxKeyLength) || maxKeyLength < 1) {
      throw new TypeError('Cache limits must be positive integers')
    }
    this.maxEntries = maxEntries
    this.maxKeyLength = maxKeyLength
    this.vectorize = vectorize
    this.entries = new Map()
  }

  get(text) {
    if (typeof text !== 'string' || text.length > this.maxKeyLength) return this.vectorize(text)
    if (this.entries.has(text)) {
      const value = this.entries.get(text)
      this.entries.delete(text)
      this.entries.set(text, value)
      return value
    }
    const value = this.vectorize(text)
    if (this.entries.size >= this.maxEntries) this.entries.delete(this.entries.keys().next().value)
    this.entries.set(text, value)
    return value
  }
}

const profileVectorCache = new BoundedVectorCache()

// Best similarity between a query and any of a profile's expertise terms/bio (0..1).
export function createSemanticSkillScorer(query) {
  const q = embed(query)
  return (profile) => {
    const terms = [...(Array.isArray(profile.expertise) ? profile.expertise : []), profile.bio || ''].filter(Boolean)
    let best = 0
    for (const term of terms) best = Math.max(best, cosine(q, profileVectorCache.get(term)))
    return Number(best.toFixed(4))
  }
}

export function semanticSkillScore(query, profile) {
  return createSemanticSkillScorer(query)(profile)
}
