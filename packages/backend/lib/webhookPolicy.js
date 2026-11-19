export function parseWebhookOrigin(value) {
  const url = new URL(value)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Webhook origin must be an HTTP(S) origin without credentials')
  }
  if (url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Webhook allowlist entries must be origins without paths, queries or fragments')
  }
  return url.origin
}

export function isWebhookDestinationAllowed(value, allowedOrigins) {
  try {
    const url = new URL(value)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return false
    return allowedOrigins.includes(url.origin)
  } catch {
    return false
  }
}
