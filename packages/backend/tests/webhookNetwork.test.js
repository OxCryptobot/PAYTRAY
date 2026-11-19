import dns from 'node:dns'
import undici from 'undici'
import { describe, expect, it, vi } from 'vitest'
import { createPublicWebhookLookup, createWebhookDispatcher, createWebhookNetworkPolicy, isAllowedWebhookLiteral, isPublicWebhookIPv4 } from '../lib/webhookNetwork.js'

describe('webhook network policy', () => {
  it('rejects private, reserved, mapped and non-IPv4 destinations', () => {
    for (const address of [
      '0.1.1.1', '10.0.0.1', '100.64.1.1', '127.0.0.1', '169.254.169.254',
      '172.16.0.1', '192.0.0.1', '192.0.2.1', '192.88.99.1', '192.168.1.1',
      '198.18.0.1', '198.51.100.1', '203.0.113.1', '224.0.0.1', '240.0.0.1',
      '255.255.255.255', '::1', '::ffff:127.0.0.1'
    ]) expect(isPublicWebhookIPv4(address), address).toBe(false)
    for (const address of ['8.8.8.8', '1.1.1.1', '100.63.255.255', '172.32.0.1']) {
      expect(isPublicWebhookIPv4(address), address).toBe(true)
    }
    for (const url of ['http://127.1', 'http://0x7f000001', 'http://[::1]', 'http://[::ffff:7f00:1]']) {
      expect(isAllowedWebhookLiteral(url), url).toBe(false)
    }
    expect(isAllowedWebhookLiteral('https://example.com/hook')).toBe(true)
    expect(isAllowedWebhookLiteral('https://8.8.8.8/hook')).toBe(true)
  })

  it('pins validated IPv4 results and rejects a mixed DNS answer', async () => {
    const resolve = vi.fn((hostname, options, callback) => {
      expect(hostname).toBe('example.test')
      expect(options).toEqual({ all: true, family: 4, verbatim: true })
      callback(null, [{ address: '8.8.8.8', family: 4 }])
    })
    const lookup = createPublicWebhookLookup(resolve)
    const result = await new Promise((resolveResult, reject) => {
      lookup('example.test', {}, (error, address, family) => error ? reject(error) : resolveResult({ address, family }))
    })
    expect(result).toEqual({ address: '8.8.8.8', family: 4 })
    resolve.mockImplementationOnce((host, options, callback) => callback(null, [
      { address: '8.8.8.8', family: 4 }, { address: '127.0.0.1', family: 4 }
    ]))
    const error = await new Promise((resolveResult) => lookup('example.test', {}, resolveResult))
    expect(error.message).toBe('webhook_dns_non_public_or_empty')
    resolve.mockImplementationOnce((host, options, callback) => callback(null, []))
    const empty = await new Promise((resolveResult) => lookup('example.test', {}, resolveResult))
    expect(empty.message).toBe('webhook_dns_non_public_or_empty')
    resolve.mockImplementationOnce((host, options, callback) => callback(null, [null]))
    const invalid = await new Promise((resolveResult) => lookup('example.test', {}, resolveResult))
    expect(invalid.message).toBe('webhook_dns_non_public_or_empty')
  })

  it('restricts literals and every DNS answer to configured public IPv4 CIDRs', async () => {
    const policy = createWebhookNetworkPolicy('8.8.8.0/24, 1.1.1.1/32, 10.0.0.0/8')
    for (const address of ['8.8.8.0', '8.8.8.255', '1.1.1.1']) expect(policy.allows(address)).toBe(true)
    for (const address of ['8.8.9.0', '1.1.1.2', '10.1.2.3', '::1']) expect(policy.allows(address)).toBe(false)
    expect(isAllowedWebhookLiteral('https://8.8.8.8/hook', policy)).toBe(true)
    expect(isAllowedWebhookLiteral('https://1.1.1.2/hook', policy)).toBe(false)
    expect(isAllowedWebhookLiteral('https://example.com/hook', policy)).toBe(true)
    const resolve = vi.fn((host, options, callback) => callback(null, [
      { address: '8.8.8.8', family: 4 }, { address: '1.1.1.2', family: 4 }
    ]))
    const lookup = createPublicWebhookLookup(resolve, policy)
    const error = await new Promise((done) => lookup('example.com', {}, done))
    expect(error.message).toBe('webhook_dns_address_not_allowed')
    resolve.mockImplementationOnce((host, options, callback) => callback(null, [
      { address: '8.8.8.8', family: 4 }, { address: '1.1.1.1', family: 4 }
    ]))
    const allowed = await new Promise((done) => lookup('example.com', { all: true }, (error, addresses) => done({ error, addresses })))
    expect(allowed.error).toBeNull()
    expect(allowed.addresses.map(({ address }) => address)).toEqual(['8.8.8.8', '1.1.1.1'])
  })

  it('fails closed on malformed, empty, non-network and oversized CIDR configuration', () => {
    for (const cidrs of ['', ' ', '8.8.8.8', '8.8.8.0/33', '8.8.8.1/24',
      '8.8.8.0/024', '8.8.8.0/24,', '::/0', '0.0.0.1/0', Array(129).fill('8.8.8.8/32').join(',')]) {
      expect(() => createWebhookNetworkPolicy(cidrs), cidrs).toThrow()
    }
    expect(createWebhookNetworkPolicy('0.0.0.0/0').allows('8.8.8.8')).toBe(true)
    expect(createWebhookNetworkPolicy('0.0.0.0/0').allows('127.0.0.1')).toBe(false)
    expect(createWebhookNetworkPolicy().allows('8.8.8.8')).toBe(true)
  })

  it('prevents a real fetch from connecting when DNS resolves to loopback', async () => {
    const spy = vi.spyOn(dns, 'lookup').mockImplementation((host, options, callback) => {
      callback(null, [{ address: '127.0.0.1', family: 4 }])
    })
    const dispatcher = createWebhookDispatcher()
    try {
      await expect(undici.fetch('http://rebind.example:34567/', { dispatcher, signal: AbortSignal.timeout(2000) }))
        .rejects.toMatchObject({ cause: { message: 'webhook_dns_non_public_or_empty' } })
      expect(spy).toHaveBeenCalledTimes(1)
    } finally {
      await dispatcher.destroy()
      spy.mockRestore()
    }
  })

  it('prevents a real fetch when DNS returns a public address outside the CIDR allowlist', async () => {
    const spy = vi.spyOn(dns, 'lookup').mockImplementation((host, options, callback) => {
      callback(null, [{ address: '1.1.1.1', family: 4 }])
    })
    const dispatcher = createWebhookDispatcher(createWebhookNetworkPolicy('8.8.8.0/24'))
    try {
      await expect(undici.fetch('http://rebind.example:34567/', { dispatcher, signal: AbortSignal.timeout(2000) }))
        .rejects.toMatchObject({ cause: { message: 'webhook_dns_address_not_allowed' } })
      expect(spy).toHaveBeenCalledTimes(1)
    } finally {
      await dispatcher.destroy()
      spy.mockRestore()
    }
  })

  it('aborts and closes the dispatcher when DNS never answers', async () => {
    const spy = vi.spyOn(dns, 'lookup').mockImplementation(() => {})
    const dispatcher = createWebhookDispatcher()
    try {
      await expect(undici.fetch('http://slow.example:34567/', { dispatcher, signal: AbortSignal.timeout(50) })).rejects.toThrow()
      await expect(Promise.race([
        dispatcher.destroy().then(() => 'closed'),
        new Promise((resolve) => setTimeout(() => resolve('timed_out'), 1000))
      ])).resolves.toBe('closed')
    } finally {
      spy.mockRestore()
    }
  })
})
