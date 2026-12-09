import { afterEach, describe, expect, it, vi } from 'vitest'

describe('webhook fan-out configuration', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.resetModules()
  })

  async function load(value) {
    if (value === undefined) delete process.env.WEBHOOK_MAX_FANOUT_PER_EVENT
    else vi.stubEnv('WEBHOOK_MAX_FANOUT_PER_EVENT', value)
    vi.resetModules()
    return import('../lib/config.js')
  }

  it('defaults to 100 and accepts the positive integer boundaries', async () => {
    vi.stubEnv('WEBHOOK_MAX_FANOUT_PER_EVENT', '')
    for (const [input, expected] of [[undefined, 100], ['1', 1], ['10000', 10000]]) {
      const { config, validateConfig } = await load(input)
      expect(config.webhooks.maxFanoutPerEvent).toBe(expected)
      expect(validateConfig()).toBe(true)
    }
  })

  it('rejects malformed, fractional, unsafe and out-of-range values at validation', async () => {
    for (const input of ['', '0', '-1', '10001', '1.5', '1e2', '0x10', ' 1', '1 ', '2abc', 'Infinity', '9007199254740992']) {
      const { validateConfig } = await load(input)
      expect(() => validateConfig(), input).toThrow('WEBHOOK_MAX_FANOUT_PER_EVENT must be an integer between 1 and 10000')
    }
  })

  it('validates the effective config value as well as environment input', async () => {
    const { config, validateConfig } = await load('1')
    for (const value of [0, 10001, 1.5, NaN, '2']) {
      config.webhooks.maxFanoutPerEvent = value
      expect(() => validateConfig()).toThrow('WEBHOOK_MAX_FANOUT_PER_EVENT must be an integer between 1 and 10000')
    }
  })

  it('validates the per-owner quota independently of the global limit', async () => {
    vi.stubEnv('WEBHOOK_MAX_HOOKS_PER_OWNER_PER_EVENT', '')
    for (const [input, expected] of [[undefined, 10], ['1', 1], ['10000', 10000]]) {
      if (input === undefined) delete process.env.WEBHOOK_MAX_HOOKS_PER_OWNER_PER_EVENT
      else vi.stubEnv('WEBHOOK_MAX_HOOKS_PER_OWNER_PER_EVENT', input)
      const { config, validateConfig } = await load('1')
      expect(config.webhooks.maxHooksPerOwnerPerEvent).toBe(expected)
      expect(validateConfig()).toBe(true)
    }
    for (const input of ['', '0', '-1', '10001', '1.5', '1e2', '0x10', ' 1', '1 ', '2abc', 'Infinity', '9007199254740992']) {
      vi.stubEnv('WEBHOOK_MAX_HOOKS_PER_OWNER_PER_EVENT', input)
      const { validateConfig } = await load('100')
      expect(() => validateConfig(), input).toThrow('WEBHOOK_MAX_HOOKS_PER_OWNER_PER_EVENT must be an integer between 1 and 10000')
    }
    vi.stubEnv('WEBHOOK_MAX_HOOKS_PER_OWNER_PER_EVENT', '1')
    const { config, validateConfig } = await load('100')
    for (const value of [0, 10001, 1.5, NaN, '2']) {
      config.webhooks.maxHooksPerOwnerPerEvent = value
      expect(() => validateConfig()).toThrow('WEBHOOK_MAX_HOOKS_PER_OWNER_PER_EVENT must be an integer between 1 and 10000')
    }
  })
})
