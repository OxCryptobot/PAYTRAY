import { describe, expect, it } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { acquireStateLock } from '../lib/stateLock.js'

describe('state lock', () => {
  it('does not remove a replacement marker on release', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paytray-lock-replacement-'))
    try {
      const statePath = path.join(dir, 'state.json')
      const lockPath = `${statePath}.lock`
      const lock = await acquireStateLock(statePath)
      const original = `${lockPath}.original`
      await fs.rename(lockPath, original)
      await fs.writeFile(lockPath, 'replacement')
      await expect(lock.release()).rejects.toThrow('State lock was replaced')
      expect(await fs.readFile(lockPath, 'utf8')).toBe('replacement')
      await fs.unlink(lockPath)
      await fs.rename(original, lockPath)
      await lock.release()
      await lock.release()
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })
})
