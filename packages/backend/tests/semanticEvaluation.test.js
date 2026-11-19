import { describe, expect, it, vi } from 'vitest'
import { BoundedVectorCache, cosine, embed, semanticSkillScore } from '../lib/semantic.js'

// Small hand-authored regression set, not a representative relevance benchmark.
const cases = [
  ['machine learning', 'ml', 'data science'],
  ['postgresql', 'postgres', 'mongodb'],
  ['kubernetes', 'k8s', 'docker'],
  ['rustlang', 'rust', 'javascript'],
  ['front-end', 'frontend', 'react'],
  ['back end', 'backend', 'node.js'],
  ['node.js', 'nodejs', 'backend'],
  ['cyber security', 'security', 'audit'],
  ['decentralized finance', 'defi', 'cryptography']
]

describe('informational skill matching regression set', () => {
  it.each(cases)('ranks the alias for %s above a related distinct skill', (query, alias, distinct) => {
    const aliasScore = semanticSkillScore(query, { expertise: [alias] })
    const distinctScore = semanticSkillScore(query, { expertise: [distinct] })
    expect(aliasScore).toBeGreaterThan(0.99)
    expect(aliasScore).toBeGreaterThan(distinctScore)
  })

  describe('bounded skill vector cache', () => {
    it('reuses vectors, evicts least-recently-used entries, and bounds key length', () => {
      const vectorize = vi.fn(embed)
      const cache = new BoundedVectorCache({ maxEntries: 2, maxKeyLength: 4, vectorize })
      cache.get('rust')
      cache.get('go')
      cache.get('rust')
      expect(vectorize).toHaveBeenCalledTimes(2)
      cache.get('java')
      expect(cache.entries.size).toBe(2)
      cache.get('go')
      expect(vectorize).toHaveBeenCalledTimes(4)
      cache.get('longer')
      cache.get('longer')
      expect(vectorize).toHaveBeenCalledTimes(6)
      expect(cache.entries.size).toBe(2)
    })

    it('preserves scores across cached calls and profile edits', () => {
      const profile = { expertise: ['rust', 'javascript'], bio: 'backend systems' }
      const expected = Number(Math.max(...[...profile.expertise, profile.bio].map((term) => cosine(embed('rust'), embed(term)))).toFixed(4))
      expect(semanticSkillScore('rust', profile)).toBe(expected)
      expect(semanticSkillScore('rust', profile)).toBe(expected)
      profile.expertise = ['python']
      expect(semanticSkillScore('rust', profile)).toBe(Number(Math.max(cosine(embed('rust'), embed('python')), cosine(embed('rust'), embed(profile.bio))).toFixed(4)))
    })
  })

  it('returns zero for an empty query or profile', () => {
    expect(semanticSkillScore('', { expertise: ['rust'] })).toBe(0)
    expect(semanticSkillScore('rust', {})).toBe(0)
  })
})
