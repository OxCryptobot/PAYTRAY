import { describe, expect, it } from 'vitest'
import fs from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import yaml from 'js-yaml'

const policyPath = fileURLToPath(new URL('../../../ops/egress/network-policy.yaml', import.meta.url))
const nftablesPath = fileURLToPath(new URL('../../../ops/egress/nftables.conf', import.meta.url))

async function policies () {
  return yaml.loadAll(await fs.readFile(policyPath, 'utf8'))
}

describe('example egress policies', () => {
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

  it('allows only selected DNS pods and the single explicit webhook CIDR', async () => {
    const allow = (await policies()).find((doc) => doc.metadata.name === 'backend-webhook-egress')
    const rules = allow.spec.egress
    const dnsRules = rules.filter((rule) => rule.to?.some((peer) => peer.namespaceSelector))
    const webhookRules = rules.filter((rule) => rule.to?.some((peer) => peer.ipBlock))

    expect(dnsRules).toHaveLength(1)
    expect(dnsRules[0].to).toEqual([{
      namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'kube-system' } },
      podSelector: { matchLabels: { 'k8s-app': 'kube-dns' } }
    }])
    expect(dnsRules[0].ports).toEqual([
      { protocol: 'UDP', port: 53 },
      { protocol: 'TCP', port: 53 }
    ])

    expect(webhookRules).toHaveLength(1)
    expect(webhookRules[0].to).toEqual([{ ipBlock: { cidr: '203.0.113.10/32' } }])
    expect(webhookRules[0].ports).toEqual([{ protocol: 'TCP', port: 443 }])
    expect(JSON.stringify(rules)).not.toContain('0.0.0.0/0')
  })

  it('keeps the nftables example scoped to one UID with explicit terminal deny rules', async () => {
    const rules = await fs.readFile(nftablesPath, 'utf8')
    const ipv6Deny = rules.indexOf('meta skuid 12345 meta nfproto ipv6 drop')
    const unsafeDeny = rules.indexOf('meta skuid 12345 ip daddr {')
    const dnsAllow = rules.indexOf('meta skuid 12345 ip daddr 192.0.2.53 udp dport 53 accept')
    const webhookAllow = rules.indexOf('meta skuid 12345 ip daddr 203.0.113.10 tcp dport 443 accept')
    const finalDeny = rules.indexOf('meta skuid 12345 meta nfproto { ipv4, ipv6 } drop')
    expect(ipv6Deny).toBeGreaterThan(-1)
    expect(unsafeDeny).toBeGreaterThan(ipv6Deny)
    expect(rules).toContain('169.254.0.0/16')
    expect(dnsAllow).toBeGreaterThan(unsafeDeny)
    expect(rules).toContain('meta skuid 12345 ip daddr 192.0.2.53 tcp dport 53 accept')
    expect(webhookAllow).toBeGreaterThan(dnsAllow)
    expect(finalDeny).toBeGreaterThan(webhookAllow)
    expect(rules).toContain('Documentation-only resolver placeholder')
  })
})
