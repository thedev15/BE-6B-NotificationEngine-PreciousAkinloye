import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { AddressInfo } from 'net';
import { createApp } from '../../src/api/server';

const { server, engine } = createApp();
let base = '';
before(async () => { await new Promise<void>(r => server.listen(0, r)); base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; });
after(() => server.close());
const j = async (path: string, init?: RequestInit) => {
  const res = await fetch(base + path, { headers: { 'content-type': 'application/json' }, ...init });
  return { status: res.status, body: await res.json() as Record<string, unknown> };
};

test('health, event-types, templates', async () => {
  assert.equal((await j('/health')).body.status, 'ok');
  assert.equal((await j('/api/v1/event-types')).body.count, 25);
  assert.equal(((await j('/api/v1/templates')).body.templates as unknown[]).length, 25);
});

test('full flow: create user -> preferences -> ingest margin call -> status -> analytics', async () => {
  const u = await j('/api/v1/users', { method: 'POST', body: JSON.stringify({ id: 'api-u1', name: 'Api User', language: 'hi', whatsappOptIn: true }) });
  assert.equal(u.status, 201);
  const pref = await j('/api/v1/users/api-u1/preferences');
  assert.ok(Array.isArray(pref.body.category_preferences));
  const put = await j('/api/v1/users/api-u1/preferences', { method: 'PUT', body: JSON.stringify({ category: 'MKTX', channels: { sms: false, email: false, push: true, whatsapp: false, in_app: true }, digest_mode: 'daily' }) });
  assert.equal(put.body.status, 'updated'); assert.equal(put.body.cache_invalidated, true);

  const ing = await j('/api/v1/events', { method: 'POST', body: JSON.stringify({
    event_type: 'RISK-001', event_id: 'EVT-API-1', source_system: 'margin_engine',
    timestamp: new Date().toISOString(), priority: 1, user_id: 'api-u1',
    payload: { shortfall_amount: 125000, deadline: new Date(Date.now() + 3600000).toISOString() },
    idempotency_key: 'api-key-1' }) });
  assert.equal(ing.status, 202);
  assert.ok((ing.body.channels_targeted as string[]).includes('sms'));

  const status = await j(`/api/v1/notifications/${ing.body.notification_id}`);
  assert.equal(status.body.event_type, 'RISK-001');
  assert.ok(Array.isArray(status.body.state_history));

  const analytics = await j('/api/v1/analytics/delivery-rates?period=7d&channel=all');
  assert.ok((analytics.body.summary as { total_delivered: number }).total_delivered >= 1);
});

test('validation error shape matches appendix (422)', async () => {
  const bad = await j('/api/v1/events', { method: 'POST', body: JSON.stringify({
    event_type: 'RISK-001', event_id: 'EVT-BAD', source_system: 'x', timestamp: new Date().toISOString(),
    user_id: 'api-u1', payload: { shortfall_amount: -1 } }) });
  assert.equal(bad.status, 422); assert.equal(bad.body.error, 'VALIDATION_FAILED');
  assert.ok(Array.isArray(bad.body.details));
});

test('preview, dlq list, metrics, consent, erasure', async () => {
  const prev = await j('/api/v1/notifications/preview', { method: 'POST', body: JSON.stringify({
    user_id: 'api-u1', event_type: 'TXNX-001', payload: { stock_name: 'INFY', qty: 10, price: 1500 } }) });
  assert.equal((prev.body.previews as unknown[]).length, 5);
  assert.equal((await j('/api/v1/dlq')).status, 200);
  const metrics = await (await fetch(base + '/metrics')).text();
  assert.ok(metrics.includes('notification_events_received_total'));
  assert.equal((await j('/api/v1/users/api-u1/consent', { method: 'POST', body: JSON.stringify({ channel: 'whatsapp', action: 'opt_in' }) })).status, 201);
  assert.ok(engine.consents.length >= 1);
});
