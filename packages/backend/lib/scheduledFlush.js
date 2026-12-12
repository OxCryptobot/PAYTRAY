export function createScheduledFlush(flush, onError) {
  let running = false
  return async function scheduledFlush() {
    if (running) return
    running = true
    try {
      await flush()
    } catch (error) {
      onError(error)
    } finally {
      running = false
    }
  }
}
