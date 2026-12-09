// Derived in-memory index; extensionHooks remains the source of truth.
export class WebhookHookIndex {
  #events = new Map()

  add(hook) {
    if (hook.deletedAt || typeof hook.event !== 'string') return
    let hooks = this.#events.get(hook.event)
    if (!hooks) {
      hooks = new Set()
      this.#events.set(hook.event, hooks)
    }
    hooks.add(hook)
  }

  remove(hook) {
    const hooks = this.#events.get(hook.event)
    if (!hooks) return
    hooks.delete(hook)
    if (hooks.size === 0) this.#events.delete(hook.event)
  }

  candidates(event) {
    return this.#events.get(event) || []
  }
}
