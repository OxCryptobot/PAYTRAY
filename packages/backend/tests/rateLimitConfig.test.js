import { afterEach, describe, expect, it, vi } from 'vitest'
import { spawn } from 'node:child_process'

const settings = [
  ['RATE_LIMIT_WINDOW', 60000, 2147483647],
  ['RATE_LIMIT_MAX', 100, Number.MAX_SAFE_INTEGER],
  ['TOKEN_GEN_LIMIT', 10, Number.MAX_SAFE_INTEGER],
  ['AUTH_LOGIN_ATTEMPT_LIMIT', 20, Number.MAX_SAFE_INTEGER],
  ['WALLET_VERIFY_ATTEMPT_LIMIT', 20, Number.MAX_SAFE_INTEGER],
  ['AUTH_CHALLENGE_TTL_SECONDS', 300, 2147483],
  ['WALLET_VERIFY_CHALLENGE_TTL_SECONDS', 300, 2147483]
]

describe('rate limit configuration', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.resetModules()
  })

  it('accepts defaults and positive integer bounds and rejects malformed values', async () => {
    for (const [name, fallback, max] of settings) {
      vi.stubEnv(name, '')
      delete process.env[name]
      vi.resetModules()
      let loaded = await import('../lib/config.js')
      expect(loaded.validateConfig()).toBe(true)
      const readValue = () => ({
        RATE_LIMIT_WINDOW: loaded.config.rateLimit.windowMs,
        RATE_LIMIT_MAX: loaded.config.rateLimit.max,
        TOKEN_GEN_LIMIT: loaded.config.rateLimit.tokenGenLimit,
        AUTH_LOGIN_ATTEMPT_LIMIT: loaded.config.auth.loginAttemptLimit,
        WALLET_VERIFY_ATTEMPT_LIMIT: loaded.config.auth.walletVerifyAttemptLimit,
        AUTH_CHALLENGE_TTL_SECONDS: loaded.config.auth.challengeTTLSeconds,
        WALLET_VERIFY_CHALLENGE_TTL_SECONDS: loaded.config.auth.walletVerifyChallengeTTLSeconds
      })[name]
      expect(readValue()).toBe(fallback)
      for (const input of ['1', String(max)]) {
        vi.stubEnv(name, input)
        vi.resetModules()
        loaded = await import('../lib/config.js')
        expect(loaded.validateConfig()).toBe(true)
        expect(readValue()).toBe(Number(input))
      }
      for (const input of ['', '0', '-1', '1.5', '1e2', '2abc', ' 1', 'Infinity', String(max + 1), '9007199254740992']) {
        vi.stubEnv(name, input)
        vi.resetModules()
        loaded = await import('../lib/config.js')
        expect(() => loaded.validateConfig(), `${name}=${input}`).toThrow(`${name} must be an integer`)
      }
      vi.unstubAllEnvs()
    }
  })

  it('refuses startup when a malformed login limit would otherwise disable enforcement', async () => {
    const child = spawn(process.execPath, ['server.js'], {
      cwd: process.cwd(),
      env: { ...process.env, AUTH_LOGIN_ATTEMPT_LIMIT: 'not-a-number' },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let output = ''
    child.stdout.on('data', (data) => { output += data.toString() })
    child.stderr.on('data', (data) => { output += data.toString() })
    const result = await new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('close', (code) => resolve(code))
    })
    expect(result).not.toBe(0)
    expect(output).toContain('AUTH_LOGIN_ATTEMPT_LIMIT must be an integer')
  }, 15000)
})
