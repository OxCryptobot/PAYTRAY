import { describe, expect, it } from 'vitest'
import express from 'express'
import request from 'supertest'
import { Wallet } from 'ethers'
import config from '../lib/config.js'
import app from '../server.js'

// Routes without route-local bearer middleware. API-key routes are listed separately below.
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
]

function withImplicitHead(ids) {
  return ids.flatMap((id) => id.startsWith('GET ') ? [id, `HEAD ${id.slice(4)}`] : [id]).sort()
}

const OPS_SCOPES = {
  'GET /api/ops/slo': 'ops:*',
  'GET /api/ops/ether/assessment': 'ops:*',
  'GET /api/ops/audit/journal/verify': 'ops:*',
  'POST /api/ops/chains/enable': 'admin:*',
  'GET /api/ops/chains': 'ops:*',
  'POST /api/ops/queue/jobs': 'ops:*',
  'POST /api/ops/queue/process': 'ops:*',
  'GET /api/ops/queue/jobs': 'ops:*',
  'POST /api/ops/queue/jobs/:jobId/retry': 'ops:*',
  'POST /api/ops/reconciliation/run': 'ops:*',
  'POST /api/ops/webhooks/process': 'ops:*',
  'POST /api/ops/webhooks/deliveries/:deliveryId/retry': 'ops:*',
  'GET /api/ops/webhooks/deliveries': 'ops:*',
  'POST /api/ops/state/persist': 'ops:*',
  'POST /api/ops/ledger/reconcile': 'admin:*'
}

const EXTENSION_SCOPES = {
  'GET /api/extensions/hooks': 'extensions:*',
  'POST /api/extensions/hooks': 'extensions:*',
  'DELETE /api/extensions/hooks/:hookId': 'extensions:*'
}

// Express does not retain the original router mount path. Accept only simple literal
// mounts, and fail closed for patterns or sub-apps rather than silently skipping routes.
function mountPath(layer) {
  if (layer.regexp.fast_slash) return ''
  const match = /^\^((?:\\\/[a-zA-Z0-9_-]+)+)\\\/\?\(\?=\\\/\|\$\)$/.exec(layer.regexp.source)
  if (!match || layer.keys.length) throw new Error(`Unsupported router mount: ${layer.regexp}`)
  return match[1].replace(/\\\//g, '/')
}

function inventory(stack, prefix = '') {
  const routes = []
  for (const layer of stack) {
    if (layer.route) {
      const paths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path]
      if (paths.some((path) => typeof path !== 'string')) throw new Error('Unsupported non-string route path')
      // _all applies to every method, so it cannot be represented as one reviewed method.
      if (layer.route.methods._all) throw new Error('Unsupported route.all()')
      for (const path of paths) {
        const methods = Object.keys(layer.route.methods)
        if (methods.includes('get') && !methods.includes('head')) methods.push('head')
        for (const method of methods) {
          const handlerMethod = method === 'head' && !layer.route.methods.head ? 'get' : method
          const handlers = layer.route.stack.filter((item) => !item.method || item.method === handlerMethod)
          routes.push({ id: `${method.toUpperCase()} ${prefix}${path}`, handlers })
        }
      }
    } else if (layer.handle?.stack) {
      routes.push(...inventory(layer.handle.stack, prefix + mountPath(layer)))
    } else if (layer.name === 'mounted_app') {
      throw new Error('Unsupported mounted Express application')
    }
  }
  return routes
}

async function login(wallet, scopes) {
  const challengeResponse = await request(app).post('/api/auth/challenge').send({ wallet: wallet.address })
  expect(challengeResponse.status).toBe(200)
  const challenge = challengeResponse.body.challenge
  const response = await request(app).post('/api/auth/login').send({
    wallet: wallet.address,
    signature: await wallet.signMessage(challenge.message),
    challengeId: challenge.id,
    message: challenge.message,
    scopes
  })
  expect(response.status).toBe(200)
  return response.body.tokens.accessToken
}

function invokeGuard(handler, scopes) {
  let result = 'not-called'
  handler({ scopes }, {}, (error) => { result = error || null })
  return result
}

describe('route authentication inventory', () => {
  it('enumerates nested literal mounts and each explicit method without merging handlers', () => {
    const root = express()
    const parent = express.Router()
    const child = express.Router()
    function getAuth(req, res, next) { next() }
    child.route('/item').get(getAuth, () => {}).post(() => {})
    parent.use('/ops', child)
    root.use('/api', parent)
    const routes = inventory(root._router.stack)
    expect(routes.map(({ id }) => id)).toEqual(['GET /api/ops/item', 'POST /api/ops/item', 'HEAD /api/ops/item'])
    expect(routes[0].handlers.map(({ name }) => name)).toContain('getAuth')
    expect(routes[1].handlers.map(({ name }) => name)).not.toContain('getAuth')
    expect(routes[2].handlers.map(({ name }) => name)).toContain('getAuth')
  })

  it('fails closed on mounts and route forms it cannot enumerate reliably', () => {
    const patterned = express()
    patterned.use('/api/:version', express.Router())
    expect(() => inventory(patterned._router.stack)).toThrow('Unsupported router mount')
    const subapp = express()
    subapp.use('/api', express())
    expect(() => inventory(subapp._router.stack)).toThrow('Unsupported mounted Express application')
    const all = express()
    all.route('/api/ops/all').all(() => {})
    expect(() => inventory(all._router.stack)).toThrow('Unsupported route.all()')
  })

  it('uses explicit HEAD handlers instead of GET handlers when both are registered on one route', () => {
    const root = express()
    function getAuth(req, res, next) { next() }
    root.route('/item').get(getAuth, () => {}).head(() => {})
    const routes = inventory(root._router.stack)
    expect(routes.map(({ id }) => id)).toEqual(['GET /item', 'HEAD /item'])
    expect(routes[0].handlers.map(({ name }) => name)).toContain('getAuth')
    expect(routes[1].handlers.map(({ name }) => name)).not.toContain('getAuth')
  })

  it('lists only reviewed routes without route-local bearer middleware and identifies API-key routes', () => {
    const routes = inventory(app._router.stack)
    const bearer = routes.find(({ id }) => id === 'GET /api/users/me').handlers[0].handle
    const apiKey = routes.find(({ id }) => id === 'GET /api/public/experts').handlers[0].handle
    expect(bearer.name).toBe('authenticateToken')
    expect(apiKey.name).toBe('authenticatePublicApi')
    const open = routes.filter(({ handlers }) => handlers[0]?.handle !== bearer)
    const keyed = routes.filter(({ handlers }) => handlers[0]?.handle === apiKey)
    expect(open.map(({ id }) => id).sort()).toEqual(withImplicitHead(PUBLIC_ROUTES))
    expect(keyed.map(({ id }) => id).sort()).toEqual(withImplicitHead(['GET /api/public/experts', 'GET /api/public/payments/streams/:streamId']))
  })

  it('requires a configured API key on both key-protected public routes', async () => {
    const originalKey = config.publicApi.key
    try {
      for (const path of ['/api/public/experts', '/api/public/payments/streams/not-found']) {
        config.publicApi.key = null
        expect((await request(app).get(path)).status, path).toBe(503)
        config.publicApi.key = 'inventory-test-key'
        expect((await request(app).get(path)).status, path).toBe(401)
        expect((await request(app).get(path).set('x-api-key', 'wrong')).status, path).toBe(401)
        const authorized = await request(app).get(path).set('x-api-key', 'inventory-test-key')
        expect(authorized.status, path).toBe(path.endsWith('experts') ? 200 : 404)
      }
    } finally {
      config.publicApi.key = originalKey
    }
  })

  it('requires bearer authentication followed by the expected scope guard for every ops/admin route', () => {
    const routes = inventory(app._router.stack).filter(({ id }) => /^\S+ \/api\/(ops|admin)(?:\/|$)/.test(id))
    expect(routes.map(({ id }) => id).sort()).toEqual(withImplicitHead(Object.keys(OPS_SCOPES)))
    for (const { id, handlers } of routes) {
      expect(handlers[0]?.name, id).toBe('authenticateToken')
      expect(handlers.length, id).toBeGreaterThanOrEqual(3)
      const guard = handlers[1].handle
      const scope = OPS_SCOPES[id.startsWith('HEAD ') ? `GET ${id.slice(5)}` : id]
      for (const scopes of [[], [scope === 'ops:*' ? 'admin:*' : 'ops:*'], [scope.replace('*', 'read')]]) {
        const error = invokeGuard(guard, scopes)
        expect(error?.statusCode, id).toBe(403)
        expect(error?.message, id).toBe(`Missing required scopes: ${scope}`)
      }
      expect(invokeGuard(guard, [scope]), id).toBeNull()
      expect(invokeGuard(guard, ['*']), id).toBeNull()
    }
  })

  it('requires bearer authentication and extension scope for all hook routes', () => {
    const routes = inventory(app._router.stack).filter(({ id }) => /^\S+ \/api\/extensions(?:\/|$)/.test(id))
    expect(routes.map(({ id }) => id).sort()).toEqual(withImplicitHead(Object.keys(EXTENSION_SCOPES)))
    for (const { id, handlers } of routes) {
      expect(handlers[0]?.name, id).toBe('authenticateToken')
      const guard = handlers[1].handle
      expect(invokeGuard(guard, [])?.statusCode, id).toBe(403)
      expect(invokeGuard(guard, ['ops:*'])?.statusCode, id).toBe(403)
      expect(invokeGuard(guard, ['extensions:*']), id).toBeNull()
    }
  })

  it('rejects anonymous and wrongly scoped requests before the ops/admin handlers', async () => {
    const originalAdmins = config.auth.adminWallets
    const wallet = Wallet.createRandom()
    config.auth.adminWallets = [wallet.address.toLowerCase()]
    try {
      const coreToken = await login(wallet, ['profile:*'])
      const opsToken = await login(wallet, ['ops:*'])
      const adminToken = await login(wallet, ['admin:*'])
      for (const id of withImplicitHead(Object.keys(OPS_SCOPES))) {
        const scope = OPS_SCOPES[id.startsWith('HEAD ') ? `GET ${id.slice(5)}` : id]
        const [method, pattern] = id.split(' ')
        const path = pattern.replace(/:[^/]+/g, '1')
        const send = (token) => {
          const req = request(app)[method.toLowerCase()](path)
          if (token) req.set('Authorization', `Bearer ${token}`)
          return method === 'POST' ? req.send({}) : req
        }
        const anonymous = await send()
        expect(anonymous.status, id).toBe(401)
        const noScope = await send(coreToken)
        expect(noScope.status, id).toBe(403)
        if (method !== 'HEAD') expect(noScope.body.error, id).toBe(`Missing required scopes: ${scope}`)
        const wrongScope = await send(scope === 'ops:*' ? adminToken : opsToken)
        expect(wrongScope.status, id).toBe(403)
        if (method !== 'HEAD') expect(wrongScope.body.error, id).toBe(`Missing required scopes: ${scope}`)
      }
      expect((await request(app).get('/api/ops/chains').set('Authorization', `Bearer ${opsToken}`)).status).toBe(200)
      const journal = await request(app).get('/api/ops/audit/journal/verify').set('Authorization', `Bearer ${opsToken}`)
      expect(journal.status).toBe(200)
      expect(journal.body.verification).toMatchObject({ valid: true, length: 0, hash: '0'.repeat(64) })
      const disabled = await request(app).post('/api/ops/chains/enable').set('Authorization', `Bearer ${adminToken}`).send({})
      expect(disabled.status).toBe(503)
      expect(disabled.body.error).toBe('Chain expansion is disabled pending verified settlement and reliability evidence')
    } finally {
      config.auth.adminWallets = originalAdmins
    }
  })
})
