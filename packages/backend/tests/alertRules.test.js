import { describe, expect, it } from 'vitest'
import fs from 'node:fs/promises'
import path from 'node:path'

const root = path.resolve(process.cwd(), '..', '..')

describe('prometheus alert rules', () => {
  it('reference only metrics that the server exports', async () => {
    const rules = await fs.readFile(path.join(root, 'ops', 'prometheus-alerts.yml'), 'utf8')
    const server = await fs.readFile(path.resolve(process.cwd(), 'server.js'), 'utf8')
    const referenced = new Set(rules.match(/paytray_[a-z0-9_]+/g))
    referenced.delete('paytray_backend')
    expect(referenced.size).toBeGreaterThan(0)
    for (const name of referenced) expect(server).toContain(`'${name}'`)
    expect((rules.match(/- alert:/g) || []).length).toBe((rules.match(/expr:/g) || []).length)
  })
})
