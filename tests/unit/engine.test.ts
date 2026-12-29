import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TAXONOMY, byCode } from '../../src/events/taxonomy';
import { NotificationEngine, validateEvent, ValidationError, backoffMs, inQuietHours } from '../../src/notifications/engine';
import { renderTemplate, truncateSms, variantFor, SUPPORTED_LOCALES } from '../../src/templates/engine';
import { CircuitBreaker } from '../../src/delivery/providers';
import { signJwt, verifyJwt, maskPhone, maskEmail } from '../../src/utils';
import { Channel } from '../../src/types';

// Fixed clock: 2026-12-28 10:00 IST (04:30 UTC) — outside default quiet hours.
const T0 = Date.parse('2026-12-28T04:30:00.000Z');
const mk = (clock = () => T0) => new NotificationEngine(() => 0.5, clock);
const ev = (type: string, payload: Record<string, unknown>, user = 'u1', id = Math.random().toString(36).slice(2)) => ({
  event_type: type, event_id: `EVT-${id}`, source_system: 'test', timestamp: new Date(T0).toISOString(),
  user_id: user, payload, idempotency_key: `key-${id}`,
});

test('taxonomy has 25 event types, 5 per category', () => {
  assert.equal(TAXONOMY.length, 25);
  for (const cat of ['TXNX', 'RISK', 'SIPX', 'MKTX', 'REGX'])
    assert.equal(TAXONOMY.filter(e => e.category === cat).length, 5, cat);
});

test('validation rejects unknown type and missing fields', () => {
  assert.throws(() => validateEvent(ev('NOPE-001', {}) as never), ValidationError);
  assert.throws(() => validateEvent(ev('RISK-001', {}) as never), ValidationError);
  assert.throws(() => validateEvent(ev('TXNX-005', { amount: -5 }) as never), ValidationError);
  assert.ok(validateEvent(ev('RISK-001', { shortfall_amount: 1000, deadline: '2026-12-28T06:00:00Z' }) as never));
});

test('margin call: mandatory channels delivered despite preferences + DND + quiet hours', async () => {
  const quietClock = () => Date.parse('2026-12-28T18:00:00.000Z'); // 23:30 IST
  const e = mk(quietClock);
  e.addUser({ id: 'u1', name: 'Asha', dndRegistered: true, preferences: { RISK: { sms: false, push: false } } });
  const r = await e.ingest(ev('RISK-001', { shortfall_amount: 125000, deadline: '2026-12-28T19:30:00Z' }));
  assert.deepEqual(new Set(r.channels_targeted), new Set(['sms', 'push', 'in_app']));
  assert.ok(r.notifications.every(n => n.status === 'DELIVERED'));
  const sms = r.notifications.find(n => n.channel === 'sms')!;
  assert.equal(sms.compliance.dnd_result, 'REGISTERED_TRANSACTIONAL_EXEMPT');
  assert.equal(sms.compliance.quiet_hours_result, 'CRITICAL_BYPASS_AUDITED');
  assert.ok(sms.history.map(h => h.status).join('>').includes('CREATED>ENRICHED>ROUTED>QUEUED>SENT>DELIVERED'));
});

test('promotional SMS blocked for DND user without category-1 opt-in; allowed with opt-in', async () => {
  const e = mk();
  e.addUser({ id: 'u1', dndRegistered: true, preferences: { MKTX: { sms: true, push: false, email: false } } });
  const r = await e.ingest(ev('MKTX-004', { stock_name: 'INFY', milestone: '52W_HIGH', current_price: 1900 }));
  assert.equal(r.notifications.find(n => n.channel === 'sms')?.status, 'DND_BLOCKED');
  e.addUser({ id: 'u2', dndRegistered: true, dndCategoriesOptedIn: [1], preferences: { MKTX: { sms: true, push: false, email: false } } });
  const r2 = await e.ingest(ev('MKTX-004', { stock_name: 'TCS', milestone: '52W_HIGH', current_price: 4100 }, 'u2'));
  assert.equal(r2.notifications.find(n => n.channel === 'sms')?.status, 'DELIVERED');
});

test('quiet hours queue non-critical, critical bypasses', async () => {
  const e = mk(() => Date.parse('2026-12-28T18:00:00.000Z'));
  e.addUser({ id: 'u1', whatsappOptIn: true });
  const r = await e.ingest(ev('SIPX-001', { fund_name: 'Index Fund', amount: 5000, due_date: '2026-12-31' }));
  assert.ok(r.notifications.every(n => n.status === 'QUIET'));
  assert.equal(inQuietHours(e.users.get('u1')!, new Date('2026-12-28T18:00:00Z')), true);
  assert.equal(inQuietHours(e.users.get('u1')!, new Date(T0)), false);
});

test('frequency caps: category hourly + global daily; critical bypasses', async () => {
  const e = mk(); e.addUser({ id: 'u1', whatsappOptIn: true, preferences: { MKTX: { sms: false } } });
  for (let i = 0; i < 3; i++)
    await e.ingest(ev('MKTX-003', { index_name: 'NIFTY', index_level: 26000 + i }, 'u1', `cap${i}`));
  const capped = await e.ingest(ev('MKTX-003', { index_name: 'SENSEX', index_level: 85000 }, 'u1', 'capx'));
  assert.ok(capped.notifications.some(n => n.status === 'CAPPED'));
  const crit = await e.ingest(ev('RISK-002', { shortfall_amount: 5000 }, 'u1', 'crit1'));
  assert.ok(crit.notifications.every(n => n.status === 'DELIVERED'));
});

test('idempotency + fingerprint dedup prevent duplicate sends', async () => {
  const e = mk(); e.addUser({ id: 'u1' });
  const event = ev('MKTX-001', { stock_name: 'RELIANCE', target_price: 3000, current_price: 3010 }, 'u1', 'dup1');
  const a = await e.ingest(event); const b = await e.ingest(event);
  assert.equal(b.deduplicated, true); assert.equal(a.notification_id, b.notification_id);
  const storm = await e.ingest(ev('MKTX-001', { stock_name: 'RELIANCE', target_price: 3000, current_price: 3012 }, 'u1', 'dup2'));
  assert.equal(storm.deduplicated, true);
});

test('provider failover: primary down -> secondary delivers, no duplicate', async () => {
  const e = mk(); e.addUser({ id: 'u1' });
  e.providers.primary('sms').down = true;
  const r = await e.ingest(ev('TXNX-005', { amount: 10000 }));
  const sms = r.notifications.find(n => n.channel === 'sms')!;
  assert.equal(sms.status, 'DELIVERED'); assert.equal(sms.provider, 'twilio');
});

test('retry with backoff then DLQ after max retries; DLQ retry resolves', async () => {
  let t = T0; const e = mk(() => t); e.addUser({ id: 'u1', preferences: { TXNX: { push: false } } });
  for (const p of e.providers.get('sms')) p.down = true;
  const r = await e.ingest(ev('TXNX-005', { amount: 10000 }));
  const sms = r.notifications.find(n => n.channel === 'sms')!;
  assert.equal(sms.status, 'RETRYING');
  for (let i = 0; i < 12 && sms.status === 'RETRYING'; i++) { t += 400000; await e.processDue(t); }
  assert.equal(sms.status, 'DLQ'); assert.equal(e.dlq.size, 1);
  for (const p of e.providers.get('sms')) { p.down = false; p.breaker.recordSuccess(); }
  const entry = [...e.dlq.values()][0];
  await e.retryDlq(entry.id);
  assert.equal(entry.resolved, true); assert.equal(sms.status, 'DELIVERED');
});

test('permanent failure (invalid recipient) goes straight to DLQ as BOUNCED', async () => {
  const e = mk(); e.addUser({ id: 'u1', phone: 'invalid', preferences: { TXNX: { push: false } } });
  const r = await e.ingest(ev('TXNX-005', { amount: 100 }));
  assert.equal(r.notifications.find(n => n.channel === 'sms')?.status, 'DLQ');
  assert.equal([...e.dlq.values()][0].classification, 'permanent');
});

test('backoff grows exponentially and is capped', () => {
  assert.ok(backoffMs(2, 3, () => 0) > backoffMs(2, 1, () => 0));
  assert.ok(backoffMs(1, 20, () => 1) <= 60000);
});

test('circuit breaker opens after threshold, half-open probe closes', () => {
  const cb = new CircuitBreaker(3, 60000, 1000); const t = Date.now();
  cb.recordFailure(t); cb.recordFailure(t); assert.equal(cb.state, 'CLOSED');
  cb.recordFailure(t); assert.equal(cb.state, 'OPEN'); assert.equal(cb.canAttempt(t), false);
  assert.equal(cb.canAttempt(t + 2000), true); assert.equal(cb.state, 'HALF_OPEN');
  cb.recordSuccess(); assert.equal(cb.state, 'CLOSED');
});

test('templates render all 25 events x channels x 5 locales, SMS <=160', () => {
  for (const def of TAXONOMY) {
    const payload: Record<string, unknown> = {};
    for (const f of [...def.requiredFields, ...def.personalisation]) payload[f] = f.includes('amount') || f.includes('price') ? 12345 : 'X';
    for (const ch of ['sms', 'email', 'push', 'whatsapp', 'in_app'] as Channel[])
      for (const loc of SUPPORTED_LOCALES) {
        const r = renderTemplate(def.code, ch, loc, payload, 'Test User', 'u1');
        assert.ok(r.body.length > 5); if (ch === 'sms') assert.ok(r.body.length <= 160, `${def.code} sms ${r.body.length}`);
      }
  }
  assert.equal(truncateSms('x'.repeat(300)).length <= 160, true);
  assert.equal(variantFor('u1'), variantFor('u1'));
  assert.ok(renderTemplate('TXNX-001', 'sms', 'hi', { stock_name: 'INFY', qty: 10, price: 1500 }, 'Asha', 'u1').body.includes('नमस्ते'));
});

test('whatsapp requires opt-in; consent records flip it', async () => {
  const e = mk(); e.addUser({ id: 'u1', whatsappOptIn: false, segment: 'premium' });
  const r = await e.ingest(ev('SIPX-001', { fund_name: 'F', amount: 1000, due_date: '2026-12-31' }));
  assert.equal(r.notifications.find(n => n.channel === 'whatsapp')?.status, 'SUPPRESSED');
  e.recordConsent('u1', 'whatsapp', 'opt_in');
  assert.equal(e.users.get('u1')!.whatsappOptIn, true); assert.equal(e.consents.length, 1);
});

test('analytics + metrics reflect deliveries, caps, dnd, cost', async () => {
  const e = mk(); e.addUser({ id: 'u1', whatsappOptIn: true });
  await e.ingest(ev('RISK-001', { shortfall_amount: 1000, deadline: '2026-12-28T06:00:00Z' }));
  const a = e.analytics() as { summary: { total_delivered: number; overall_delivery_rate: number }; dnd_blocks: { transactional_blocked: number } };
  assert.ok(a.summary.total_delivered >= 3); assert.equal(a.summary.overall_delivery_rate, 1);
  assert.equal(a.dnd_blocks.transactional_blocked, 0);
  assert.ok(e.metricsText().includes('notification_dlq_depth'));
});

test('jwt sign/verify + pii masking', () => {
  const token = signJwt({ sub: 'u1', role: 'ADMIN' }, 'secret');
  assert.equal(verifyJwt(token, 'secret')?.role, 'ADMIN');
  assert.equal(verifyJwt(token, 'wrong'), null);
  assert.equal(maskPhone('+919876543210'), '+91XXXX3210');
  assert.equal(maskEmail('asha@example.com'), 'a***@example.com');
});

test('preference hierarchy: regulatory cannot be disabled, view exposes overrides', () => {
  const e = mk(); const u = e.addUser({ id: 'u1', preferences: { RISK: { sms: false } } });
  const { channels } = e.resolveChannels(u, byCode.get('RISK-001')!);
  assert.ok(channels.includes('sms'));
  const view = e.preferencesView(u) as { regulatory_overrides: Array<{ cannot_disable: boolean }> };
  assert.ok(view.regulatory_overrides.length >= 5 && view.regulatory_overrides.every(o => o.cannot_disable));
});

test('read/click tracking and erasure', async () => {
  const e = mk(); e.addUser({ id: 'u1' });
  const r = await e.ingest(ev('TXNX-005', { amount: 500 }));
  const n = r.notifications[0];
  e.markClicked(n.id); assert.equal(n.status, 'READ'); assert.ok(n.clickedAt);
  assert.equal(e.anonymiseUser('u1'), true); assert.equal(e.users.get('u1')!.name, 'ANONYMISED');
});
