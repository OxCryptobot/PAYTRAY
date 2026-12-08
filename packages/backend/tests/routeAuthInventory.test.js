import { describe, expect, it } from 'vitest'
import app from '../server.js'

// Routes intentionally reachable without a bearer token. Adding a route here is a security decision.
const PUBLIC_ROUTES = [
  'GET /health',
  'GET /api/health',
  'POST /api/auth/challenge',
  'POST /api/auth/login',
  'POST /api/auth/refresh',
  'GET /api/profiles/search',
  'GET /api/profiles/experts/:expertise',
  'GET /api/profiles/trending',
  'GET /api/profiles/:wallet',
  'GET /api/reputation/:wallet',
  'POST /api/wallet/verify',
  'POST /api/wallet/verify/challenge',
  'GET /api/identity/:wallet',
  'GET /api/public/experts',
  'GET /api/public/payments/streams/:streamId'
].sort()

describe('route authentication inventory', () => {
  it('exposes only the reviewed public routes without bearer authentication', () => {
    const open = []
    const keyed = []
    for (const layer of app._router.stack) {
      if (!layer.route) continue
      const names = layer.route.stack.map((item) => item.name)
      const method = Object.keys(layer.route.methods)[0].toUpperCase()
      const id = `${method} ${layer.route.path}`
      if (!names.includes('authenticateToken')) open.push(id)
      if (names.includes('authenticatePublicApi')) keyed.push(id)
    }
    expect(open.sort()).toEqual(PUBLIC_ROUTES)
    expect(keyed.sort()).toEqual(['GET /api/public/experts', 'GET /api/public/payments/streams/:streamId'])
  })

  it('requires an explicit scope check on every ops and admin route', () => {
    const unscoped = []
    for (const layer of app._router.stack) {
      if (!layer.route || !/^\/api\/(ops|admin)\b/.test(layer.route.path)) continue
      const names = layer.route.stack.map((item) => item.name)
      if (!names.includes('authenticateToken') || names.length < 3) unscoped.push(layer.route.path)
    }
    expect(unscoped).toEqual([])
  })
})
