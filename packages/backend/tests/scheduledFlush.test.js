import { describe, expect, it, vi } from 'vitest'
import { createScheduledFlush } from '../lib/scheduledFlush.js'
import { SnapshotWriter } from '../lib/stateStore.js'

describe('scheduled snapshot flush', () => {
  it('skips repeated ticks during a slow write and resumes after it completes', async () => {
    let finish
    const pending = new Promise((resolve) => { finish = resolve })
    const flush = vi.fn().mockReturnValueOnce(pending).mockResolvedValue(false)
    const onError = vi.fn()
    const tick = createScheduledFlush(flush, onError)
    const first = tick()
    await Promise.all(Array.from({ length: 10000 }, () => tick()))
    expect(flush).toHaveBeenCalledTimes(1)
    finish()
    await first
    await tick()
    expect(flush).toHaveBeenCalledTimes(2)
    expect(onError).not.toHaveBeenCalled()
  })

  it('logs a failed write once and retries on a later tick', async () => {
    const failure = new Error('disk error')
    const flush = vi.fn().mockRejectedValueOnce(failure).mockResolvedValueOnce(true)
    const onError = vi.fn()
    const tick = createScheduledFlush(flush, onError)
    await tick()
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledWith(failure)
    await tick()
    expect(flush).toHaveBeenCalledTimes(2)
  })

  it('coalesces behind another write and later persists mutations made during the scheduled write', async () => {
    const gates = []
    const starts = []
    let value = 0
    const saved = []
    const writer = new SnapshotWriter(() => value, (snapshot) => {
      saved.push(snapshot)
      starts.shift()?.()
      return new Promise((resolve) => { gates.push(resolve) })
    })
    const waitForStart = () => new Promise((resolve) => { starts.push(resolve) })
    const firstStarted = waitForStart()
    writer.markDirty()
    const first = writer.flush()
    await firstStarted
    value = 1
    writer.markDirty()
    const tick = createScheduledFlush(() => writer.flush(), () => { throw new Error('unexpected failure') })
    const scheduled = tick()
    await Promise.all(Array.from({ length: 100 }, () => tick()))
    const secondStarted = waitForStart()
    gates.shift()()
    await first
    await secondStarted
    expect(saved).toEqual([0, 1])
    value = 2
    writer.markDirty()
    await tick()
    gates.shift()()
    await scheduled
    expect(writer.status().dirty).toBe(true)
    const thirdStarted = waitForStart()
    const third = tick()
    await thirdStarted
    expect(saved).toEqual([0, 1, 2])
    gates.shift()()
    await third
    expect(writer.status().dirty).toBe(false)
  })

  it('releases its guard if error reporting fails', async () => {
    const flush = vi.fn().mockRejectedValueOnce(new Error('disk')).mockResolvedValueOnce(true)
    const tick = createScheduledFlush(flush, () => { throw new Error('logger') })
    await expect(tick()).rejects.toThrow('logger')
    await tick()
    expect(flush).toHaveBeenCalledTimes(2)
  })
})
