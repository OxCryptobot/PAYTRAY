import { describe, expect, it } from 'vitest'
import fs from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import yaml from 'js-yaml'

const policyPath = fileURLToPath(new URL('../../../ops/egress/network-policy.yaml', import.meta.url))
const forbidden = [
  '0.0.0.0/8', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16',
  '169.254.0.0/16', '169.254.169.254/32', '127.0.0.0/8', '100.64.0.0/10'
]

function range (cidr) {
  const match = /^(\d+)\.(\d+)\.(\d+)\.(\d+)\/(\d+)$/.exec(cidr)
  if (!match) throw new Error(`Invalid IPv4 CIDR: ${cidr}`)
  const octets = match.slice(1, 5).map(Number)
  const prefix = Number(match[5])
  if (octets.some((n) => n > 255) || prefix > 32) throw new Error(`Invalid IPv4 CIDR: ${cidr}`)
  const address = octets.reduce((value, octet) => value * 256 + octet, 0)
  const size = 2 ** (32 - prefix)
  if (address % size !== 0) throw new Error(`CIDR is not a network: ${cidr}`)
  return [address, address + size - 1]
}

function covered (start, end, exclusions) {
  let next = start
  for (const [low, high] of exclusions.slice().sort((a, b) => a[0] - b[0])) {
    if (high < next) continue
    if (low > next) return false
    next = high + 1
    if (next > end) return true
  }
  return false
}

async function policies () {
  return yaml.loadAll(await fs.readFile(policyPath, 'utf8'))
}

describe('example Kubernetes egress policy', () => {
  it('isolates the selected backend pods with an empty egress policy', async () => {
    const documents = await policies()
    const deny = documents.find((doc) => doc.metadata.name === 'backend-default-deny-egress')
    const allow = documents.find((doc) => doc.metadata.name === 'backend-webhook-egress')
    expect(deny.kind).toBe('NetworkPolicy')
    expect(deny.spec.policyTypes).toContain('Egress')
    expect(deny.spec.egress).toEqual([])
    expect(deny.metadata.namespace).toBe(allow.metadata.namespace)
    expect(deny.spec.podSelector).toEqual(allow.spec.podSelector)
    expect(allow.spec.policyTypes).toContain('Egress')
  })

  it('restricts DNS to selected pods and excludes unsafe IP ranges from webhook rules', async () => {
    const allow = (await policies()).find((doc) => doc.metadata.name === 'backend-webhook-egress')
    const rules = allow.spec.egress
    expect(rules.length).toBeGreaterThan(0)
    let blocks = 0
    let dnsPeers = 0
    for (const rule of rules) {
      expect(rule.to?.length).toBeGreaterThan(0)
      expect(rule.ports?.length).toBeGreaterThan(0)
      for (const peer of rule.to) {
        if (!peer.ipBlock) {
          dnsPeers++
          expect(peer.namespaceSelector.matchLabels['kubernetes.io/metadata.name']).toBe('kube-system')
          expect(peer.podSelector.matchLabels['k8s-app']).toBe('kube-dns')
          expect(rule.ports).toEqual(expect.arrayContaining([
            { protocol: 'UDP', port: 53 }, { protocol: 'TCP', port: 53 }
          ]))
          expect(rule.ports).toHaveLength(2)
          continue
        }
        blocks++
        const block = peer.ipBlock
        const [start, end] = range(block.cidr)
        const exclusions = (block.except || []).map(range)
        if (block.cidr === '0.0.0.0/0') expect(exclusions.length).toBeGreaterThan(0)
        for (const [low, high] of exclusions) {
          expect(low).toBeGreaterThanOrEqual(start)
          expect(high).toBeLessThanOrEqual(end)
        }
        for (const cidr of forbidden) {
          const [low, high] = range(cidr)
          const overlapStart = Math.max(start, low)
          const overlapEnd = Math.min(end, high)
          if (overlapStart <= overlapEnd) expect(covered(overlapStart, overlapEnd, exclusions)).toBe(true)
        }
        expect(rule.ports).toEqual([{ protocol: 'TCP', port: 443 }])
        // The shipped placeholder must not silently widen beyond its one example IP.
        const [example] = range('203.0.113.10/32')
        expect(covered(start, example - 1, exclusions)).toBe(true)
        expect(covered(example + 1, end, exclusions)).toBe(true)
        expect(covered(example, example, exclusions)).toBe(false)
      }
    }
    expect(blocks).toBeGreaterThan(0)
    expect(dnsPeers).toBeGreaterThan(0)
  })
})
