import { describe, expect, it } from 'vitest'
import { spawn } from 'child_process'
import fs from 'fs/promises'
import path from 'path'
import { randomUUID } from 'crypto'
import { AuditJournal } from '../lib/auditJournal.js'

function run(statePath) {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: process.cwd(),
    env: { ...process.env, HOST: '127.0.0.1', PORT: '0', STATE_FILE_PATH: statePath, DATABASE_URL: '', CHAIN_RPC_URL: '' },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let output = ''
  child.stdout.on('data', (data) => { output += data.toString() })
  child.stderr.on('data', (data) => { output += data.toString() })
  const exited = new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code) => resolve(code))
  })
  return { child, exited, output: () => output }
}

async function waitStarted(server) {
  const deadline = Date.now() + 10000
  while (!server.output().includes('PayTray backend skeleton started')) {
    if (server.child.exitCode !== null || Date.now() > deadline) throw new Error(`Startup failed: ${server.output()}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

describe('audit journal snapshot startup', () => {
  it('accepts old snapshots, persists/restores a journal and rejects a tampered snapshot', async () => {
    const dir = path.join(process.cwd(), `.audit-restart-${randomUUID()}`)
    await fs.mkdir(dir)
    const state = path.join(dir, 'state.json')
    const servers = []
    try {
      let server = run(state)
      servers.push(server)
      await waitStarted(server)
      server.child.kill('SIGTERM')
      expect(await server.exited).toBe(0)
      const snapshot = JSON.parse(await fs.readFile(state, 'utf8'))
      delete snapshot.auditJournal
      await fs.writeFile(state, JSON.stringify(snapshot))
      server = run(state)
      servers.push(server)
      await waitStarted(server)
      server.child.kill('SIGTERM')
      expect(await server.exited).toBe(0)
      const upgraded = JSON.parse(await fs.readFile(state, 'utf8'))
      const journal = new AuditJournal()
      journal.append({ idempotencyKey: 'external-test', entries: [
        { account: 'a', asset: 'opaque', side: 'debit', amount: '123' },
        { account: 'b', asset: 'opaque', side: 'credit', amount: '123' }
      ] })
      upgraded.auditJournal = journal.toJSON()
      await fs.writeFile(state, JSON.stringify(upgraded))
      server = run(state)
      servers.push(server)
      await waitStarted(server)
      server.child.kill('SIGTERM')
      expect(await server.exited).toBe(0)
      const saved = JSON.parse(await fs.readFile(state, 'utf8'))
      expect(saved.auditJournal).toEqual(journal.toJSON())
      saved.auditJournal.records[0].entry.entries[0].amount = '124'
      const corrupt = JSON.stringify(saved)
      await fs.writeFile(state, corrupt)
      server = run(state)
      servers.push(server)
      expect(await server.exited).not.toBe(0)
      expect(server.output()).toContain('corrupt auditJournal')
      expect(server.output()).not.toContain('PayTray backend skeleton started')
      expect(await fs.readFile(state, 'utf8')).toBe(corrupt)
    } finally {
      for (const server of servers) {
        if (server.child.exitCode === null && server.child.signalCode === null) server.child.kill('SIGTERM')
        await server.exited
      }
      await fs.rm(dir, { recursive: true, force: true })
    }
  }, 30000)
})
