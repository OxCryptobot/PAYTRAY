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

  it('uses counters for deltas and gauges for instantaneous values', async () => {
    const rules = await fs.readFile(path.join(root, 'ops', 'prometheus-alerts.yml'), 'utf8')
    const expressionByAlert = Object.fromEntries(
      [...rules.matchAll(/- alert:\s*(\S+)[\s\S]*?expr:\s*(.+)/g)].map((match) => [match[1], match[2].trim()])
    )

    expect(expressionByAlert.PayTrayHighErrorRate).toContain(
      'sum(increase(paytray_http_errors_total[5m]))'
    )
    expect(expressionByAlert.PayTrayHighErrorRate).toContain(
      'sum(increase(paytray_http_requests_total[5m]))'
    )
    expect(expressionByAlert.PayTrayHighErrorRate).not.toContain('increase(paytray_http_latency_p95_ms')

    expect(expressionByAlert.PayTrayHighLatencyP95).toBe('paytray_http_latency_p95_ms > 1500')
    expect(expressionByAlert.PayTrayWebhookProducerStuck).toBe(
      'sum(paytray_webhook_producer_pending) > 0'
    )
    expect(expressionByAlert.PayTraySnapshotWriteFailed).toBe('paytray_snapshot_last_write_success == 0')
    expect(expressionByAlert.PayTraySnapshotWriteFailureObserved).toBe('increase(paytray_snapshot_write_failures_total[5m]) > 0')
    expect(expressionByAlert.PayTraySnapshotWriteStuck).toBe('paytray_snapshot_writing == 1')
    expect(expressionByAlert.PayTraySnapshotDirtyStuck).toBe('paytray_snapshot_dirty == 1')
  })

  it('fills absent gauge inputs and keeps empty/zero denominators non-alerting', async () => {
    const rules = await fs.readFile(path.join(root, 'ops', 'prometheus-alerts.yml'), 'utf8')
    const expressionByAlert = Object.fromEntries(
      [...rules.matchAll(/- alert:\s*(\S+)[\s\S]*?expr:\s*(.+)/g)].map((match) => [match[1], match[2].trim()])
    )

    expect(expressionByAlert.PayTrayUnknownStatuses).toContain(
      'sum(paytray_webhook_unknown_status) or vector(0)'
    )
    expect(expressionByAlert.PayTrayUnknownStatuses).toContain(
      'sum(paytray_queue_unknown_status) or vector(0)'
    )
    expect(expressionByAlert.PayTrayRetryableBacklog).toContain(
      'sum(paytray_retryable_queue_jobs) or vector(0)'
    )
    expect(expressionByAlert.PayTrayRetryableBacklog).toContain(
      'sum(paytray_retryable_webhook_deliveries) or vector(0)'
    )

    expect(expressionByAlert.PayTrayHighErrorRate).toContain(
      '/ sum(increase(paytray_http_requests_total[5m])) > 0.05'
    )
    expect(expressionByAlert.PayTrayHighErrorRate).not.toContain('clamp_min')
    expect(expressionByAlert.PayTrayHighErrorRate).toContain(
      'sum(increase(paytray_http_requests_total[5m])) > 0'
    )
  })

  it('does not treat the exporter name suffix as evidence of metric metadata', async () => {
    const rules = await fs.readFile(path.join(root, 'ops', 'prometheus-alerts.yml'), 'utf8')
    const server = await fs.readFile(path.resolve(process.cwd(), 'server.js'), 'utf8')
    const exportLines = server.match(/\['paytray_[^']+'/g) || []
    expect(exportLines.length).toBeGreaterThan(0)

    // The exporter emits Prometheus text samples but no # TYPE declarations.
    // Alerts must therefore rely on metric semantics documented here, not infer
    // type from the presence or absence of a "_total" name suffix.
    expect(server).not.toContain('# TYPE paytray_http_requests_total')
    expect(rules).toContain('# paytray_http_requests_total, paytray_http_errors_total and paytray_snapshot_write_failures_total are process counters')
  })
})
