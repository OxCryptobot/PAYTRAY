import { afterEach, describe, expect, it, vi } from 'vitest'
import { spawn } from 'node:child_process'

const timerSettings = [
  ['STATE_FLUSH_INTERVAL_MS', 5000],
  ['WEBHOOK_TIMEOUT_MS', 2500]
]

describe('operational configuration', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.resetModules()
  })

  it.each(timerSettings)('accepts defaults and timer boundaries for %s', async (name, fallback) => {
    vi.stubEnv(name, process.env[name] ?? '')
    delete process.env[name]
    vi.resetModules()
    let loaded = await import('../lib/config.js')
    expect(loaded.validateConfig()).toBe(true)
    const readValue = () => name === 'STATE_FLUSH_INTERVAL_MS'
      ? loaded.config.state.flushIntervalMs
      : loaded.config.webhooks.timeoutMs
    expect(readValue()).toBe(fallback)

    for (const value of ['1', '2147483647']) {
      vi.stubEnv(name, value)
      vi.resetModules()
      loaded = await import('../lib/config.js')
      expect(loaded.validateConfig()).toBe(true)
      expect(readValue()).toBe(Number(value))
    }

    for (const value of ['', '0', '-1', '1.5', '1e2', '2abc', ' 1', 'Infinity', '2147483648', '9007199254740992']) {
      vi.stubEnv(name, value)
      vi.resetModules()
      loaded = await import('../lib/config.js')
      expect(() => loaded.validateConfig(), `${name}=${value}`).toThrow(`${name} must be an integer`)
    }
  })

  it.each([
    ['STATE_FLUSH_INTERVAL_MS', '5oops', 'STATE_FLUSH_INTERVAL_MS must be an integer'],
    ['WEBHOOK_TIMEOUT_MS', '5oops', 'WEBHOOK_TIMEOUT_MS must be an integer'],
    ['LEARNING_REVIEW_INTERVAL_MS', '2147483648', 'LEARNING_REVIEW_INTERVAL_MS must be an integer'],
    ['CHAIN_REQUIRE_VERIFICATION', 'tru', 'CHAIN_REQUIRE_VERIFICATION must be true or false']
  ])('refuses startup for malformed %s', async (name, value, message) => {
    const child = spawn(process.execPath, ['server.js'], {
      cwd: process.cwd(),
      env: { ...process.env, NODE_ENV: 'test', [name]: value },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let output = ''
    child.stdout.on('data', (data) => { output += data.toString() })
    child.stderr.on('data', (data) => { output += data.toString() })
    const code = await new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('close', resolve)
    })
    expect(code).not.toBe(0)
    expect(output).toContain(message)
  }, 15000)

  it('validates the review timer while allowing zero to disable it', async () => {
    for (const [value, expected] of [[undefined, 3600000], ['0', 0], ['1', 1], ['2147483647', 2147483647]]) {
      vi.stubEnv('LEARNING_REVIEW_INTERVAL_MS', value ?? '')
      if (value === undefined) delete process.env.LEARNING_REVIEW_INTERVAL_MS
      vi.resetModules()
      const { config, validateConfig } = await import('../lib/config.js')
      expect(config.learning.reviewIntervalMs).toBe(expected)
      expect(validateConfig()).toBe(true)
    }
    for (const value of ['', '-1', '1.5', '1e2', '2abc', ' 1', 'Infinity', '2147483648', '9007199254740992']) {
      vi.stubEnv('LEARNING_REVIEW_INTERVAL_MS', value)
      vi.resetModules()
      const { validateConfig } = await import('../lib/config.js')
      expect(() => validateConfig(), value).toThrow('LEARNING_REVIEW_INTERVAL_MS must be an integer between 0 and 2147483647')
    }
  })

  it('accepts only explicit true or false for chain verification when configured', async () => {
    for (const value of ['true', 'false']) {
      vi.stubEnv('CHAIN_REQUIRE_VERIFICATION', value)
      vi.resetModules()
      const loaded = await import('../lib/config.js')
      expect(loaded.config.chain.requireVerification).toBe(value === 'true')
      expect(loaded.validateConfig()).toBe(true)
    }

    vi.stubEnv('CHAIN_REQUIRE_VERIFICATION', '')
    vi.resetModules()
    const loaded = await import('../lib/config.js')
    expect(() => loaded.validateConfig()).toThrow('CHAIN_REQUIRE_VERIFICATION must be true or false')
  })
})
