import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'

async function syncDirectory(directory) {
  const handle = await fs.open(directory, 'r')
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

export async function acquireStateLock(statePath) {
  const lockPath = `${path.resolve(statePath)}.lock`
  await fs.mkdir(path.dirname(lockPath), { recursive: true })
  let handle
  try {
    handle = await fs.open(lockPath, 'wx', 0o600)
  } catch (error) {
    if (error.code === 'EEXIST') {
      throw new Error(`State lock already exists: ${lockPath}; verify the prior writer is stopped before recovery`)
    }
    throw error
  }

  try {
    await handle.writeFile(JSON.stringify({
      token: crypto.randomUUID(), pid: process.pid, hostname: os.hostname(), createdAt: new Date().toISOString()
    }))
    await handle.sync()
    await syncDirectory(path.dirname(lockPath))
    const identity = await handle.stat()
    let released = false
    return {
      async release() {
        if (released) return
        const current = await fs.lstat(lockPath)
        if (!current.isFile() || current.dev !== identity.dev || current.ino !== identity.ino) {
          throw new Error(`State lock was replaced: ${lockPath}`)
        }
        await fs.unlink(lockPath)
        released = true
        try {
          await syncDirectory(path.dirname(lockPath))
        } finally {
          await handle.close()
        }
      }
    }
  } catch (error) {
    await handle.close()
    throw error
  }
}
