// k6 HTTP load test: k6 run tests/load/k6.js (server on :3000)
import http from 'k6/http';
import { check } from 'k6';
export const options = { stages: [
  { duration: '1m', target: 50 },   // normal
  { duration: '1m', target: 500 },  // peak 10x
  { duration: '30s', target: 0 },
], thresholds: { http_req_duration: ['p(95)<500', 'p(99)<2000'] } };
export default function () {
  const res = http.post('http://localhost:3000/api/v1/events', JSON.stringify({
    event_type: 'TXNX-001', event_id: `K6-${__VU}-${__ITER}`, source_system: 'k6',
    timestamp: new Date().toISOString(), user_id: `usr_demo_trader`,
    payload: { stock_name: 'INFY', qty: 1, price: 1500 },
    idempotency_key: `k6-${__VU}-${__ITER}`,
  }), { headers: { 'content-type': 'application/json' } });
  check(res, { 'accepted 202': r => r.status === 202 });
}
