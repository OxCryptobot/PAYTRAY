import { describe, expect, it } from 'vitest'
import { isWebhookDestinationAllowed, parseWebhookOrigin } from '../lib/webhookPolicy.js'

describe('webhook origin policy', () => {
  it('normalizes valid origins and rejects invalid allowlist entries', () => {
    expect(parseWebhookOrigin('https://EXAMPLE.com:443/')).toBe('https://example.com')
    for (const origin of ['https://example.com/path', 'https://user@example.com', 'https://example.com/?x=1', 'file:///tmp/x', 'invalid']) {
      expect(() => parseWebhookOrigin(origin)).toThrow()
    }
  })

  it('requires an exact origin and rejects credentials and malformed destinations', () => {
    const allowed = ['https://example.com']
    expect(isWebhookDestinationAllowed('https://example.com/hook?x=1', allowed)).toBe(true)
    for (const destination of ['http://example.com/hook', 'https://example.com:444/hook', 'https://example.com.attacker.test', 'https://example.com@127.0.0.1/', 'https://user@example.com/', 'http://127.0.0.1/', 'invalid']) {
      expect(isWebhookDestinationAllowed(destination, allowed)).toBe(false)
    }
    expect(isWebhookDestinationAllowed('https://example.com', [])).toBe(false)
  })
})
