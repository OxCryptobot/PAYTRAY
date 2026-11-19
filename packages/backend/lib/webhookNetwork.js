import dns from 'node:dns'
import net from 'node:net'
import { Agent } from 'undici'

const blocked = new net.BlockList()
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10],
  ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]
]) blocked.addSubnet(address, prefix, 'ipv4')

export function isPublicWebhookIPv4(address) {
  return net.isIP(address) === 4 && !blocked.check(address, 'ipv4')
}

export function createWebhookNetworkPolicy(cidrs = null) {
  if (cidrs === null) return { allows: isPublicWebhookIPv4 }
  if (typeof cidrs !== 'string' || !cidrs.trim()) {
    throw new Error('IPv4 CIDR allowlist must not be empty')
  }
  const entries = cidrs.split(',').map((entry) => entry.trim())
  if (entries.length > 128) throw new Error('IPv4 CIDR allowlist exceeds 128 entries')
  const allowed = new net.BlockList()
  for (const entry of entries) {
    const match = /^([^/]+)\/(0|[1-9]\d?)$/.exec(entry)
    if (!match || net.isIP(match[1]) !== 4 || Number(match[2]) > 32) {
      throw new Error(`Invalid IPv4 CIDR: ${entry}`)
    }
    const prefix = Number(match[2])
    const address = match[1].split('.').reduce((value, octet) => ((value << 8) | Number(octet)) >>> 0, 0)
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0
    if ((address & mask) >>> 0 !== address) throw new Error(`IPv4 CIDR must use its network address: ${entry}`)
    allowed.addSubnet(match[1], prefix, 'ipv4')
  }
  return { allows: (address) => isPublicWebhookIPv4(address) && allowed.check(address, 'ipv4') }
}

export function isAllowedWebhookLiteral(url, policy = createWebhookNetworkPolicy()) {
  const hostname = new URL(url).hostname.replace(/^\[|\]$/g, '')
  const family = net.isIP(hostname)
  return family === 0 || (family === 4 && policy.allows(hostname))
}

export function createPublicWebhookLookup(resolve = dns.lookup, policy = createWebhookNetworkPolicy()) {
  return (hostname, options, callback) => {
    resolve(hostname, { all: true, family: 4, verbatim: true }, (error, addresses) => {
      if (error) return callback(error)
      if (!Array.isArray(addresses) || addresses.length === 0 ||
          addresses.some((entry) => !entry || entry.family !== 4 || !isPublicWebhookIPv4(entry.address))) {
        return callback(new Error('webhook_dns_non_public_or_empty'))
      }
      if (addresses.some((entry) => !policy.allows(entry.address))) {
        return callback(new Error('webhook_dns_address_not_allowed'))
      }
      if (options.all) return callback(null, addresses)
      return callback(null, addresses[0].address, 4)
    })
  }
}

export function createWebhookDispatcher(policy = createWebhookNetworkPolicy()) {
  return new Agent({ connect: { lookup: createPublicWebhookLookup(dns.lookup, policy), autoSelectFamily: false } })
}
