import { createServer, IncomingMessage, Server, ServerResponse } from 'http';
import { NotificationEngine, ValidationError } from '../notifications/engine';
import { TAXONOMY } from '../events/taxonomy';
import { renderTemplate, templateRegistry } from '../templates/engine';
import { Channel } from '../types';
import { log, nowIso, uuid, verifyJwt } from '../utils';

function send(res: ServerResponse, code: number, body: unknown): void {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(code, { 'content-type': typeof body === 'string' ? 'text/plain' : 'application/json' });
  res.end(text);
}
async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>;
}

/** Sliding-window rate limiter (100/min standard, per IP). */
export class RateLimiter {
  private hits = new Map<string, number[]>();
  constructor(private limit = 100, private windowMs = 60000) {}
  allow(key: string, now = Date.now()): boolean {
    const arr = (this.hits.get(key) ?? []).filter(t => now - t < this.windowMs);
    if (arr.length >= this.limit) { this.hits.set(key, arr); return false; }
    arr.push(now); this.hits.set(key, arr); return true;
  }
}

export function createApp(engine = new NotificationEngine()): { server: Server; engine: NotificationEngine } {
  const limiter = new RateLimiter(Number(process.env.RATE_LIMIT_PER_MIN ?? 100000));
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname; const method = req.method ?? 'GET';
    const requestId = `req_${uuid().slice(0, 12)}`;
    try {
      if (!limiter.allow(req.socket.remoteAddress ?? 'local')) return send(res, 429, { error: 'RATE_LIMITED', request_id: requestId });
      // Auth: enforced only when secrets configured (local demo stays runnable).
      const apiKey = process.env.API_KEY, jwtSecret = process.env.JWT_SECRET;
      const publicPaths = ['/health', '/metrics', '/api-docs', '/'];
      if (!publicPaths.includes(path) && (apiKey || jwtSecret)) {
        const keyOk = apiKey && req.headers['x-api-key'] === apiKey;
        const auth = String(req.headers.authorization ?? '');
        const jwtOk = jwtSecret && auth.startsWith('Bearer ') && verifyJwt(auth.slice(7), jwtSecret);
        if (!keyOk && !jwtOk) return send(res, 401, { error: 'UNAUTHORISED', request_id: requestId });
      }
      log('info', `${method} ${path}`, { correlation_id: requestId });

      if (method === 'GET' && path === '/') return send(res, 200, { service: 'notification-engine', version: '1.0.0', docs: '/api-docs' });
      if (method === 'GET' && path === '/health') return send(res, 200, {
        status: 'ok', timestamp: nowIso(), checks: { store: 'ok', providers: engine.providers.health(),
          dlq_depth: [...engine.dlq.values()].filter(e => !e.resolved).length } });
      if (method === 'GET' && path === '/metrics') return send(res, 200, engine.metricsText());
      if (method === 'GET' && path === '/api-docs') return send(res, 200,
        'OpenAPI spec: docs/api-specification.yaml (serve with Swagger UI in deployment). Endpoints: POST /api/v1/events, GET/PUT /api/v1/users/:id/preferences, GET /api/v1/analytics/delivery-rates, GET /api/v1/notifications/:id, GET /api/v1/dlq, POST /api/v1/dlq/:id/retry, GET /health, GET /metrics\n');

      if (method === 'GET' && path === '/api/v1/event-types') return send(res, 200, { count: TAXONOMY.length, event_types: TAXONOMY });
      if (method === 'GET' && path === '/api/v1/templates') return send(res, 200, { templates: templateRegistry() });

      if (method === 'POST' && path === '/api/v1/users') {
        const body = await readJson(req);
        const user = engine.addUser(body as never);
        return send(res, 201, engine.publicUser(user));
      }
      const prefMatch = path.match(/^\/api\/v1\/users\/([^/]+)\/preferences$/);
      if (prefMatch && method === 'GET') return send(res, 200, engine.preferencesView(engine.getOrCreateUser(decodeURIComponent(prefMatch[1]))));
      if (prefMatch && method === 'PUT') {
        const body = await readJson(req);
        const user = engine.getOrCreateUser(decodeURIComponent(prefMatch[1]));
        const category = String(body.category ?? '*');
        const warnings: string[] = [];
        if (body.channels) {
          user.preferences[category] = { ...(user.preferences[category] ?? {}), ...(body.channels as object) };
          if ((body.channels as Record<string, unknown>).email === false)
            warnings.push(`Email disabled for ${category}. Regulatory notifications in this category will still be delivered via mandatory channels.`);
        }
        if (body.digest_mode) user.digestMode[category] = String(body.digest_mode);
        if (body.quiet_hours) user.quietHours = body.quiet_hours as { start: string; end: string };
        if (body.language) user.language = body.language as never;
        return send(res, 200, { status: 'updated', category, warnings, cache_invalidated: true, updated_at: nowIso() });
      }
      const consentMatch = path.match(/^\/api\/v1\/users\/([^/]+)\/consent$/);
      if (consentMatch && method === 'POST') {
        const body = await readJson(req);
        return send(res, 201, engine.recordConsent(decodeURIComponent(consentMatch[1]),
          String(body.channel ?? 'whatsapp') as Channel, body.action === 'opt_out' ? 'opt_out' : 'opt_in', String(body.source ?? 'api')));
      }
      const eraseMatch = path.match(/^\/api\/v1\/users\/([^/]+)$/);
      if (eraseMatch && method === 'DELETE')
        return send(res, 200, { anonymised: engine.anonymiseUser(decodeURIComponent(eraseMatch[1])) });

      if (method === 'POST' && path === '/api/v1/events') {
        const body = await readJson(req);
        try {
          const result = await engine.ingest(body as never);
          const { notifications, ...rest } = result;
          return send(res, 202, { ...rest, notification_ids: notifications.map(n => n.id),
            statuses: notifications.map(n => ({ channel: n.channel, status: n.status })) });
        } catch (e) {
          if (e instanceof ValidationError)
            return send(res, 422, { error: 'VALIDATION_FAILED', message: e.message, details: e.details, request_id: requestId });
          throw e;
        }
      }
      if (method === 'POST' && path === '/api/v1/notifications/preview') {
        const body = await readJson(req);
        const user = engine.getOrCreateUser(String(body.user_id ?? 'preview-user'));
        const channels = (body.channels as Channel[] | undefined) ?? ['sms', 'email', 'push', 'whatsapp', 'in_app'];
        return send(res, 200, { previews: channels.map(ch => ({ channel: ch,
          ...renderTemplate(String(body.event_type), ch, user.language, (body.payload as Record<string, unknown>) ?? {}, user.name, user.id) })) });
      }
      const notifMatch = path.match(/^\/api\/v1\/notifications\/([^/]+)(\/(read|click))?$/);
      if (notifMatch && method === 'GET') {
        const n = engine.notifications.get(decodeURIComponent(notifMatch[1]));
        if (!n) return send(res, 404, { error: 'NOT_FOUND', request_id: requestId });
        return send(res, 200, { notification_id: n.id, event_type: n.eventType, user_id: n.userId, channel: n.channel,
          priority: n.priority, status: n.status, template_id: n.templateId, provider: n.provider,
          external_id: n.externalId, delivery_attempts: n.attempts, rendered_content: n.rendered,
          state_history: n.history, compliance: n.compliance, cost_paisa: n.costPaisa,
          created_at: n.createdAt, delivered_at: n.deliveredAt, latency_ms: n.latencyMs, correlation_id: n.correlationId });
      }
      if (notifMatch && method === 'POST' && notifMatch[3]) {
        const n = notifMatch[3] === 'read' ? engine.markRead(notifMatch[1]) : engine.markClicked(notifMatch[1]);
        return n ? send(res, 200, { notification_id: n.id, status: n.status }) : send(res, 404, { error: 'NOT_FOUND' });
      }
      if (method === 'GET' && path === '/api/v1/notifications') {
        const userId = url.searchParams.get('user_id');
        const list = [...engine.notifications.values()].filter(n => !userId || n.userId === userId);
        return send(res, 200, { count: list.length, notifications: list.slice(-200) });
      }
      if (method === 'GET' && path.startsWith('/api/v1/analytics/')) return send(res, 200, engine.analytics());
      if (method === 'GET' && path === '/api/v1/dlq') {
        const reason = url.searchParams.get('reason');
        const list = [...engine.dlq.values()].filter(e => !reason || e.failureReason.includes(reason));
        return send(res, 200, { depth: list.filter(e => !e.resolved).length, entries: list });
      }
      const dlqMatch = path.match(/^\/api\/v1\/dlq\/([^/]+)\/(retry|discard)$/);
      if (dlqMatch && method === 'POST') {
        const entry = dlqMatch[2] === 'retry' ? await engine.retryDlq(dlqMatch[1]) : engine.discardDlq(dlqMatch[1]);
        return entry ? send(res, 200, entry) : send(res, 404, { error: 'NOT_FOUND' });
      }
      if (method === 'POST' && path === '/api/v1/webhooks/dlr') {
        const body = await readJson(req);
        const n = [...engine.notifications.values()].find(x => x.externalId === body.external_id);
        if (n && body.status === 'DELIVRD' && !n.deliveredAt) n.deliveredAt = nowIso();
        return send(res, 200, { received: true, matched: Boolean(n) });
      }
      return send(res, 404, { error: 'NOT_FOUND', path, request_id: requestId });
    } catch (e) {
      log('error', 'request failed', { correlation_id: requestId, error: String(e) });
      return send(res, 500, { error: 'INTERNAL', message: String(e), request_id: requestId });
    }
  });
  return { server, engine };
}
