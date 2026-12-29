import { NotificationEngine } from '../src/notifications/engine';
import { percentile } from '../src/utils';

/** In-process load test (k6 script in tests/load for HTTP-level).
 *  Usage: node dist/scripts/load-test.js [events] */
async function main(): Promise<void> {
  const total = Number(process.argv[2] ?? 5000);
  const T0 = Date.parse('2026-12-28T04:30:00.000Z');
  const e = new NotificationEngine(() => 0.5, () => T0);
  for (let i = 0; i < 1000; i++) e.addUser({ id: `load-${i}`, whatsappOptIn: true });
  const lat: number[] = []; const started = Date.now();
  for (let i = 0; i < total; i++) {
    const t = Date.now();
    await e.ingest({ event_type: i % 20 === 0 ? 'RISK-001' : 'TXNX-001', event_id: `LOAD-${i}`,
      source_system: 'load', timestamp: new Date(T0).toISOString(), user_id: `load-${i % 1000}`,
      payload: i % 20 === 0 ? { shortfall_amount: 1000, deadline: '2026-12-28T06:00:00Z' }
        : { stock_name: `S${i}`, qty: 1, price: 100 }, idempotency_key: `load-${i}` });
    lat.push(Date.now() - t);
  }
  const wall = Date.now() - started;
  console.log(JSON.stringify({ events: total, wall_ms: wall, events_per_sec: Math.round(total / wall * 1000),
    p50_ms: percentile(lat, 50), p95_ms: percentile(lat, 95), p99_ms: percentile(lat, 99),
    notifications: e.notifications.size, dlq: e.dlq.size }, null, 2));
}
void main();
