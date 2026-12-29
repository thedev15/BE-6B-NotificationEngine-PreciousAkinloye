import { Channel, CHANNELS, ConsentRecord, DlqEntry, EventDefinition, IncomingEvent,
  Locale, NotificationRecord, NotificationStatus, User } from '../types';
import { byCode, CATEGORIES } from '../events/taxonomy';
import { renderTemplate } from '../templates/engine';
import { ProviderRegistry } from '../delivery/providers';
import { maskEmail, maskPhone, nowIso, percentile, uuid } from '../utils';

export const RETRY_POLICY: Record<number, { maxRetries: number; baseMs: number; maxMs: number }> = {
  1: { maxRetries: 10, baseMs: 500, maxMs: 60000 },
  2: { maxRetries: 5, baseMs: 1000, maxMs: 300000 },
  3: { maxRetries: 3, baseMs: 5000, maxMs: 1800000 },
  4: { maxRetries: 3, baseMs: 10000, maxMs: 3600000 },
  5: { maxRetries: 2, baseMs: 30000, maxMs: 7200000 },
};
export function backoffMs(priority: number, attempt: number, rng: () => number = Math.random): number {
  const p = RETRY_POLICY[priority] ?? RETRY_POLICY[3];
  return Math.min(p.baseMs * 2 ** attempt + rng() * 1000, p.maxMs);
}
export const CAPS = { globalDaily: 12, channelDaily: { sms: 5, push: 8, email: 3, whatsapp: 5, in_app: 50 } as Record<Channel, number>,
  categoryHourly: 3, cooldownMinutes: 15 };

export class ValidationError extends Error {
  constructor(public details: Array<{ field: string; error: string }>) { super('Event payload validation failed'); }
}

export function validateEvent(ev: Partial<IncomingEvent>): EventDefinition {
  const details: Array<{ field: string; error: string }> = [];
  if (!ev.event_type || !byCode.has(ev.event_type)) details.push({ field: 'event_type', error: 'unknown event_type' });
  if (!ev.event_id) details.push({ field: 'event_id', error: 'required' });
  if (!ev.user_id) details.push({ field: 'user_id', error: 'required' });
  if (!ev.source_system) details.push({ field: 'source_system', error: 'required' });
  if (!ev.timestamp || Number.isNaN(Date.parse(ev.timestamp))) details.push({ field: 'timestamp', error: 'must be ISO timestamp' });
  if (!ev.payload || typeof ev.payload !== 'object') details.push({ field: 'payload', error: 'required object' });
  const def = ev.event_type ? byCode.get(ev.event_type) : undefined;
  if (def && ev.payload) {
    for (const f of def.requiredFields) {
      const v = (ev.payload as Record<string, unknown>)[f];
      if (v === undefined || v === null || v === '') details.push({ field: `payload.${f}`, error: 'required' });
      else if (f.includes('amount') && !(Number(v) > 0)) details.push({ field: `payload.${f}`, error: 'must be a positive number' });
    }
    const dl = (ev.payload as Record<string, unknown>).deadline;
    if (dl && ev.timestamp && Date.parse(String(dl)) < Date.parse(ev.timestamp) - 86400000)
      details.push({ field: 'payload.deadline', error: 'must be a future timestamp' });
  }
  if (details.length) throw new ValidationError(details);
  return def as EventDefinition;
}

/** Quiet-hours check in the user's IANA timezone. Window may wrap midnight. */
export function inQuietHours(user: User, at: Date): boolean {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: user.timezone, hour: '2-digit', minute: '2-digit', hour12: false }).format(at);
  const [h, m] = parts.split(':').map(Number); const mins = h * 60 + m;
  const [sh, sm] = user.quietHours.start.split(':').map(Number);
  const [eh, em] = user.quietHours.end.split(':').map(Number);
  const start = sh * 60 + sm, end = eh * 60 + em;
  return start <= end ? mins >= start && mins < end : mins >= start || mins < end;
}

export interface IngestResult {
  notification_id: string; event_id: string; status: string; channels_targeted: Channel[];
  estimated_delivery_ms: number; created_at: string; deduplicated?: boolean;
  notifications: NotificationRecord[];
}

export class NotificationEngine {
  users = new Map<string, User>();
  notifications = new Map<string, NotificationRecord>();
  dlq = new Map<string, DlqEntry>();
  consents: ConsentRecord[] = [];
  private idempotency = new Map<string, IngestResult>();
  private fingerprints = new Map<string, number>();
  providers: ProviderRegistry;
  counters = { received: 0, deduplicated: 0, dndBlocks: 0, capHits: 0, quietQueued: 0, retries: 0 };
  constructor(private rng: () => number = Math.random, private clock: () => number = Date.now) {
    this.providers = new ProviderRegistry(rng);
  }
  private now(): Date { return new Date(this.clock()); }

  addUser(u: Partial<User> & { id?: string }): User {
    const user: User = {
      id: u.id ?? `usr_${uuid()}`, name: u.name ?? 'User', phone: u.phone ?? '+919999999999',
      email: u.email ?? 'user@example.com', language: (u.language ?? 'en') as Locale,
      timezone: u.timezone ?? 'Asia/Kolkata', segment: u.segment ?? 'basic',
      dndRegistered: u.dndRegistered ?? false, dndCategoriesOptedIn: u.dndCategoriesOptedIn ?? [],
      whatsappOptIn: u.whatsappOptIn ?? false, emailOptIn: u.emailOptIn ?? true,
      quietHours: u.quietHours ?? { start: '21:00', end: '08:00' },
      preferences: u.preferences ?? {}, digestMode: u.digestMode ?? {},
      engagement: u.engagement ?? {}, createdAt: nowIso(this.clock()),
    };
    this.users.set(user.id, user); return user;
  }
  getOrCreateUser(id: string): User { return this.users.get(id) ?? this.addUser({ id }); }

  recordConsent(userId: string, channel: Channel, action: 'opt_in' | 'opt_out', source = 'api'): ConsentRecord {
    const user = this.getOrCreateUser(userId);
    if (channel === 'whatsapp') user.whatsappOptIn = action === 'opt_in';
    if (channel === 'email') user.emailOptIn = action === 'opt_in';
    const rec: ConsentRecord = { id: uuid(), userId, channel, action, source,
      consentText: `User ${action === 'opt_in' ? 'opted in to' : 'opted out of'} ${channel} notifications`, timestamp: nowIso(this.clock()) };
    this.consents.push(rec); return rec;
  }

  /** Preference hierarchy: system defaults -> segment -> user explicit -> regulatory override. */
  resolveChannels(user: User, def: EventDefinition): { channels: Channel[]; reasons: string[] } {
    const reasons: string[] = [];
    let channels = new Set<Channel>(def.defaultChannels);
    reasons.push('system defaults: ' + [...channels].join(','));
    if (user.segment === 'premium' || user.segment === 'HNI') { channels.add('whatsapp'); reasons.push('segment override: premium/HNI adds whatsapp'); }
    if (user.segment === 'passive_investor' && def.priority >= 3) { channels = new Set(['email', 'in_app']); reasons.push('segment override: passive investor digest channels'); }
    const pref = user.preferences[def.category] ?? {};
    for (const ch of CHANNELS) {
      if (pref[ch] === false && !def.mandatoryChannels.includes(ch)) { channels.delete(ch); reasons.push(`user preference disabled ${ch} for ${def.category}`); }
      if (pref[ch] === true) channels.add(ch);
    }
    for (const ch of def.mandatoryChannels) {
      if (!channels.has(ch)) reasons.push(`regulatory override forces ${ch}`);
      channels.add(ch);
    }
    // Cost/engagement ordering: cheaper + higher-engagement first (scoring documented in docs)
    const cost: Record<Channel, number> = { in_app: 0, push: 1, email: 2, sms: 4, whatsapp: 5 };
    const sorted = [...channels].sort((a, b) =>
      (cost[a] - (user.engagement[a] ?? 0.5) * 3) - (cost[b] - (user.engagement[b] ?? 0.5) * 3));
    return { channels: sorted, reasons };
  }

  private recent(userId: string, windowMs: number): NotificationRecord[] {
    const since = this.clock() - windowMs;
    return [...this.notifications.values()].filter(n => n.userId === userId &&
      Date.parse(n.createdAt) >= since && ['DELIVERED', 'SENT', 'READ', 'QUEUED'].includes(n.status));
  }
  /** Returns cap reason or null. CRITICAL + regulatory bypass (audited by caller). */
  capCheck(user: User, def: EventDefinition, channel: Channel): string | null {
    if (def.urgency === 'CRITICAL' || def.mandatoryChannels.includes(channel)) return null;
    const day = this.recent(user.id, 86400000);
    if (day.length >= CAPS.globalDaily) return 'global_daily_cap';
    if (day.filter(n => n.channel === channel).length >= CAPS.channelDaily[channel]) return 'channel_daily_cap';
    const hour = this.recent(user.id, 3600000);
    if (hour.filter(n => n.eventType.startsWith(def.category)).length >= CAPS.categoryHourly) return 'category_hourly_cap';
    const cool = this.recent(user.id, CAPS.cooldownMinutes * 60000);
    if (def.category === 'MKTX' && cool.some(n => n.eventType === def.code)) return 'same_type_cooldown';
    return null;
  }
  /** TRAI DND: promotional SMS blocked for DND-registered users without Category-1 opt-in.
   *  Transactional exempt. Checked at dispatch (last moment), not only routing. */
  dndCheck(user: User, def: EventDefinition, channel: Channel): { blocked: boolean; result: string } {
    if (channel !== 'sms') return { blocked: false, result: 'NOT_APPLICABLE' };
    if (!user.dndRegistered) return { blocked: false, result: 'NOT_REGISTERED' };
    if (def.classification === 'TRANSACTIONAL') return { blocked: false, result: 'REGISTERED_TRANSACTIONAL_EXEMPT' };
    if (user.dndCategoriesOptedIn.includes(1)) return { blocked: false, result: 'REGISTERED_CATEGORY1_OPTED_IN' };
    return { blocked: true, result: 'REGISTERED_PROMOTIONAL_BLOCKED' };
  }

  private transition(n: NotificationRecord, status: NotificationStatus, actor: string, meta?: Record<string, unknown>): void {
    n.status = status; n.updatedAt = nowIso(this.clock());
    n.history.push({ status, timestamp: n.updatedAt, actor, metadata: meta });
  }

  async ingest(ev: IncomingEvent): Promise<IngestResult> {
    const def = validateEvent(ev);
    this.counters.received++;
    const idemKey = ev.idempotency_key ?? `${ev.event_type}:${ev.event_id}:${ev.user_id}`;
    const existing = this.idempotency.get(idemKey);
    if (existing) { this.counters.deduplicated++; return { ...existing, deduplicated: true }; }
    // Fingerprint dedup: same type+user+entity inside 60s window (notification-storm guard)
    const entity = String(ev.payload.stock_name ?? ev.payload.fund_name ?? ev.payload.company ?? '');
    const fp = `${ev.event_type}:${ev.user_id}:${entity}`;
    const lastFp = this.fingerprints.get(fp);
    if (entity && lastFp && this.clock() - lastFp < 60000 && def.urgency !== 'CRITICAL') {
      this.counters.deduplicated++;
      const dup: IngestResult = { notification_id: `ntf_${uuid()}`, event_id: ev.event_id, status: 'SUPPRESSED',
        channels_targeted: [], estimated_delivery_ms: 0, created_at: nowIso(this.clock()), deduplicated: true, notifications: [] };
      this.idempotency.set(idemKey, dup); return dup;
    }
    this.fingerprints.set(fp, this.clock());

    const user = this.getOrCreateUser(ev.user_id);
    const correlationId = ev.correlation_id ?? uuid();
    const { channels, reasons } = this.resolveChannels(user, def);
    const records: NotificationRecord[] = [];
    for (const channel of channels) {
      const rendered = renderTemplate(def.code, channel, user.language, ev.payload, user.name, user.id);
      const n: NotificationRecord = {
        id: `ntf_${uuid()}`, eventType: def.code, eventId: ev.event_id, userId: user.id, channel,
        priority: def.priority, urgency: def.urgency, classification: def.classification, status: 'CREATED',
        templateId: rendered.templateId, templateVersion: rendered.version, variant: rendered.variant,
        locale: rendered.localeUsed, rendered: { title: rendered.title, body: rendered.body, subject: rendered.subject },
        attempts: 0, maxRetries: (RETRY_POLICY[def.priority] ?? RETRY_POLICY[3]).maxRetries,
        costPaisa: 0, correlationId, compliance: {}, routingReasons: reasons,
        payload: ev.payload, history: [], createdAt: nowIso(this.clock()), updatedAt: nowIso(this.clock()),
      };
      this.transition(n, 'CREATED', 'event_ingestion');
      this.transition(n, 'ENRICHED', 'enrichment_worker', { language: user.language, segment: user.segment });
      this.transition(n, 'ROUTED', 'routing_engine', { channels_selected: channels });
      this.notifications.set(n.id, n); records.push(n);
      await this.dispatch(n, user, def);
    }
    const result: IngestResult = {
      notification_id: records[0]?.id ?? `ntf_${uuid()}`, event_id: ev.event_id, status: 'CREATED',
      channels_targeted: channels, estimated_delivery_ms: def.urgency === 'CRITICAL' ? 3000 : 15000,
      created_at: nowIso(this.clock()), notifications: records,
    };
    this.idempotency.set(idemKey, result);
    return result;
  }

  private recipient(user: User, channel: Channel): string {
    return channel === 'email' ? user.email : channel === 'push' ? `device:${user.id}` :
      channel === 'in_app' ? `inbox:${user.id}` : user.phone;
  }

  async dispatch(n: NotificationRecord, user: User, def: EventDefinition): Promise<void> {
    // Consent gates
    if (n.channel === 'whatsapp' && !user.whatsappOptIn && !def.mandatoryChannels.includes('whatsapp')) {
      n.compliance = { consent: 'whatsapp_opt_in_missing' };
      this.transition(n, 'SUPPRESSED', 'compliance', { reason: 'whatsapp_opt_in_missing' }); return;
    }
    if (n.channel === 'email' && !user.emailOptIn && def.classification === 'PROMOTIONAL') {
      this.transition(n, 'SUPPRESSED', 'compliance', { reason: 'email_opt_out' }); return;
    }
    // Quiet hours (CRITICAL bypasses, audited)
    const quiet = inQuietHours(user, this.now());
    n.compliance.quiet_hours_checked = true;
    if (quiet && def.urgency !== 'CRITICAL') {
      this.counters.quietQueued++;
      n.scheduledFor = nowIso(this.clock() + 3600000);
      n.compliance.quiet_hours_result = 'QUEUED_FOR_ACTIVE_WINDOW';
      this.transition(n, 'QUIET', 'quiet_hours', { scheduled_for: n.scheduledFor }); return;
    }
    if (quiet) n.compliance.quiet_hours_result = 'CRITICAL_BYPASS_AUDITED';
    // Frequency cap
    const cap = this.capCheck(user, def, n.channel);
    n.compliance.frequency_cap_checked = true;
    n.compliance.frequency_cap_result = cap ?? 'WITHIN_LIMITS';
    if (cap) { this.counters.capHits++; this.transition(n, 'CAPPED', 'frequency_cap', { reason: cap }); return; }
    // DND at dispatch (last moment)
    const dnd = this.dndCheck(user, def, n.channel);
    n.compliance.dnd_checked = true; n.compliance.dnd_check_timestamp = nowIso(this.clock());
    n.compliance.dnd_result = dnd.result; n.compliance.classification = def.classification;
    n.compliance.regulatory_override = def.mandatoryChannels.includes(n.channel);
    if (dnd.blocked) { this.counters.dndBlocks++; this.transition(n, 'DND_BLOCKED', 'dnd_service', { result: dnd.result }); return; }

    this.transition(n, 'QUEUED', 'delivery_queue', { priority: def.priority });
    await this.attempt(n, user, def);
  }

  async attempt(n: NotificationRecord, user: User, def: EventDefinition): Promise<void> {
    n.attempts++;
    const started = this.clock();
    const res = await this.providers.sendWithFailover({
      channel: n.channel, to: this.recipient(user, n.channel),
      title: n.rendered.title, body: n.rendered.body, correlationId: n.correlationId,
    });
    n.provider = res.provider; n.costPaisa = res.costPaisa;
    if (res.ok) {
      n.externalId = res.externalId; n.latencyMs = res.latencyMs;
      this.transition(n, 'SENT', `${n.channel}_delivery_worker`, { provider: res.provider, external_id: res.externalId });
      n.deliveredAt = nowIso(started + res.latencyMs);
      this.transition(n, 'DELIVERED', 'dlr_webhook_handler', { dlr_status: 'DELIVRD' });
      return;
    }
    n.failedReason = res.error;
    if (res.permanent || n.attempts > n.maxRetries) {
      this.transition(n, res.permanent ? 'BOUNCED' : 'FAILED', 'retry_worker', { error: res.error });
      this.toDlq(n, res.error ?? 'delivery_failed', res.permanent ? 'permanent' : 'transient');
      return;
    }
    this.counters.retries++;
    n.nextRetryAt = nowIso(this.clock() + backoffMs(def.priority, n.attempts, this.rng));
    this.transition(n, 'RETRYING', 'retry_worker', { error: res.error, next_retry_at: n.nextRetryAt, attempt: n.attempts });
  }

  private toDlq(n: NotificationRecord, reason: string, cls: DlqEntry['classification']): void {
    const entry: DlqEntry = { id: uuid(), notificationId: n.id,
      originalEvent: { event_type: n.eventType, event_id: n.eventId, user_id: n.userId, payload: n.payload },
      failureReason: reason, classification: cls, retryCount: n.attempts, lastError: reason,
      resolved: false, createdAt: nowIso(this.clock()) };
    this.dlq.set(entry.id, entry);
    this.transition(n, 'DLQ', 'dlq_consumer', { dlq_id: entry.id, classification: cls });
  }

  /** Process due retries + quiet-queued items (called by worker loop / tests). */
  async processDue(atMs?: number): Promise<number> {
    const at = atMs ?? this.clock(); let processed = 0;
    for (const n of [...this.notifications.values()]) {
      const user = this.users.get(n.userId); const def = byCode.get(n.eventType);
      if (!user || !def) continue;
      if (n.status === 'RETRYING' && n.nextRetryAt && Date.parse(n.nextRetryAt) <= at) { processed++; await this.attempt(n, user, def); }
      else if (n.status === 'QUIET' && n.scheduledFor && Date.parse(n.scheduledFor) <= at && !inQuietHours(user, new Date(at))) {
        processed++; await this.dispatch(n, user, def);
      }
    }
    return processed;
  }

  async retryDlq(id: string, actor = 'operator'): Promise<DlqEntry | null> {
    const entry = this.dlq.get(id); if (!entry || entry.resolved) return entry ?? null;
    const n = this.notifications.get(entry.notificationId);
    if (n) { const user = this.getOrCreateUser(n.userId); const def = byCode.get(n.eventType) as EventDefinition;
      n.attempts = 0; await this.attempt(n, user, def); }
    entry.resolved = true; entry.resolvedBy = actor; entry.resolvedAt = nowIso(this.clock());
    entry.resolutionAction = 'retried'; return entry;
  }
  discardDlq(id: string, actor = 'operator'): DlqEntry | null {
    const entry = this.dlq.get(id); if (!entry) return null;
    entry.resolved = true; entry.resolvedBy = actor; entry.resolvedAt = nowIso(this.clock());
    entry.resolutionAction = 'discarded'; return entry;
  }

  markRead(id: string): NotificationRecord | null {
    const n = this.notifications.get(id); if (!n) return null;
    if (n.status === 'DELIVERED') { n.readAt = nowIso(this.clock()); this.transition(n, 'READ', 'client'); }
    return n;
  }
  markClicked(id: string): NotificationRecord | null {
    const n = this.notifications.get(id); if (!n) return null;
    n.clickedAt = nowIso(this.clock()); if (!n.readAt) this.markRead(id); return n;
  }
  anonymiseUser(userId: string): boolean {
    const u = this.users.get(userId); if (!u) return false;
    u.name = 'ANONYMISED'; u.phone = 'XXXX'; u.email = 'anon@example.invalid'; u.anonymised = true;
    for (const n of this.notifications.values()) if (n.userId === userId) n.payload = {};
    return true;
  }

  analytics(): Record<string, unknown> {
    const all = [...this.notifications.values()];
    const sent = all.filter(n => ['SENT', 'DELIVERED', 'READ'].includes(n.status) || n.deliveredAt);
    const delivered = all.filter(n => n.deliveredAt);
    const read = all.filter(n => n.readAt);
    const byChannel: Record<string, unknown> = {};
    for (const ch of CHANNELS) {
      const s = sent.filter(n => n.channel === ch), dv = delivered.filter(n => n.channel === ch);
      byChannel[ch] = { sent: s.length, delivered: dv.length, rate: s.length ? +(dv.length / s.length).toFixed(4) : 0 };
    }
    const byPriority: Record<string, unknown> = {};
    for (const [label, urg] of [['CRITICAL', 'CRITICAL'], ['HIGH', 'HIGH'], ['MEDIUM', 'MEDIUM'], ['LOW', 'LOW']] as const) {
      const s = sent.filter(n => n.urgency === urg), dv = delivered.filter(n => n.urgency === urg);
      byPriority[label] = { sent: s.length, delivered: dv.length, rate: s.length ? +(dv.length / s.length).toFixed(4) : 0,
        p50_latency_ms: percentile(dv.map(n => n.latencyMs ?? 0), 50),
        p95_latency_ms: percentile(dv.map(n => n.latencyMs ?? 0), 95),
        p99_latency_ms: percentile(dv.map(n => n.latencyMs ?? 0), 99) };
    }
    const failures: Record<string, number> = {};
    for (const n of all) if (n.failedReason) failures[n.failedReason] = (failures[n.failedReason] ?? 0) + 1;
    const totalCost = all.reduce((a, n) => a + n.costPaisa, 0);
    return {
      period: { start: nowIso(this.clock() - 7 * 86400000), end: nowIso(this.clock()) },
      summary: { total_sent: sent.length, total_delivered: delivered.length, total_read: read.length,
        overall_delivery_rate: sent.length ? +(delivered.length / sent.length).toFixed(4) : 0,
        overall_read_rate: delivered.length ? +(read.length / delivered.length).toFixed(4) : 0,
        click_through_rate: delivered.length ? +(all.filter(n => n.clickedAt).length / delivered.length).toFixed(4) : 0 },
      by_channel: byChannel, by_priority: byPriority,
      frequency_cap_hits: { total: this.counters.capHits },
      dnd_blocks: { total: this.counters.dndBlocks, promotional_blocked: this.counters.dndBlocks, transactional_blocked: 0 },
      failures_by_reason: failures,
      dlq_depth: [...this.dlq.values()].filter(e => !e.resolved).length,
      cost_summary: { total_paisa: totalCost, total_inr: +(totalCost / 100).toFixed(2),
        per_notification_avg_paisa: delivered.length ? +(totalCost / delivered.length).toFixed(2) : 0 },
      counters: this.counters,
    };
  }

  metricsText(): string {
    const a = this.analytics() as { summary: { total_delivered: number } };
    const lines = [
      '# HELP notification_events_received_total Events received',
      '# TYPE notification_events_received_total counter',
      `notification_events_received_total ${this.counters.received}`,
      `notification_delivery_total{status="delivered"} ${a.summary.total_delivered}`,
      `notification_frequency_cap_hits_total ${this.counters.capHits}`,
      `notification_dnd_blocks_total ${this.counters.dndBlocks}`,
      `notification_dlq_depth ${[...this.dlq.values()].filter(e => !e.resolved).length}`,
      `notification_retry_total ${this.counters.retries}`,
      `notification_deduplicated_total ${this.counters.deduplicated}`,
    ];
    for (const h of this.providers.health())
      lines.push(`delivery_provider_circuit_state{provider="${h.provider}"} ${h.circuit === 'CLOSED' ? 0 : h.circuit === 'HALF_OPEN' ? 1 : 2}`);
    return lines.join('\n') + '\n';
  }
  publicUser(u: User): Record<string, unknown> {
    return { ...u, phone: maskPhone(u.phone), email: maskEmail(u.email) };
  }
  preferencesView(user: User): Record<string, unknown> {
    return {
      user_id: user.id,
      global_preferences: { quiet_hours: { ...user.quietHours, timezone: user.timezone },
        language: user.language, digest_mode: user.digestMode['*'] ?? 'none' },
      category_preferences: CATEGORIES.map(cat => ({
        category: cat,
        channels: Object.fromEntries(CHANNELS.map(ch => [ch, user.preferences[cat]?.[ch] ?? true])),
        digest_mode: user.digestMode[cat] ?? 'immediate',
      })),
      regulatory_overrides: [...byCode.values()].filter(e => e.mandatoryChannels.length)
        .map(e => ({ event_type: e.code, channels: e.mandatoryChannels, cannot_disable: true })),
      updated_at: nowIso(this.clock()),
    };
  }
}
