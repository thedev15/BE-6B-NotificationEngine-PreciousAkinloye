# Event-Driven Notification Engine with Multi-Channel Delivery

**Project BE-6B · Precious Adebayo Akinloye**

A backend that processes **25 financial event types** (transactions, risk/margin,
SIP, market, regulatory) and delivers them across **SMS, email, push, WhatsApp
and in-app** — with user preferences, TRAI DND compliance, frequency capping,
quiet hours, template personalisation/localisation (en/hi/mr/ta/te), delivery
tracking, retry + dead-letter queue, and real-time analytics.

## Run it
```bash
npm install
npm test              # 23 tests: unit + API integration + scenario e2e
npm run simulate -- 1000   # five challenge scenarios at scale
npm start             # API on http://localhost:3000 (demo users seeded)
```
Docker: `docker compose up app` · full infra topology: `docker compose --profile infra up`
(PostgreSQL, Redis, Kafka, RabbitMQ; migrations in `src/database/migrations/`).

Try it:
```bash
curl -X POST localhost:3000/api/v1/events -H 'content-type: application/json' -d '{
  "event_type":"RISK-001","event_id":"EVT-1","source_system":"margin_engine",
  "timestamp":"2026-12-28T10:15:23Z","priority":1,"user_id":"usr_demo_dnd",
  "payload":{"shortfall_amount":125000,"deadline":"2026-12-28T11:30:00Z"},
  "idempotency_key":"mc-1"}'
curl localhost:3000/api/v1/analytics/delivery-rates
curl localhost:3000/metrics
```
Note `usr_demo_dnd` is DND-registered: the margin call still delivers
(transactional + regulatory override), while a promotional `MKTX-004` SMS to
the same user is `DND_BLOCKED`. That distinction is the compliance core.

## How it works
`validate → dedup (idempotency + fingerprint) → enrich → route (system →
segment → user → regulatory override) → consent → quiet hours → frequency
caps → DND at dispatch → render template (locale, A/B variant, SMS ≤160) →
provider failover + circuit breaker → retry/backoff → DLQ → analytics`

Every notification carries a full state history
(`CREATED→ENRICHED→ROUTED→QUEUED→SENT→DELIVERED→READ`, plus
`CAPPED/QUIET/DND_BLOCKED/RETRYING/DLQ/BOUNCED/SUPPRESSED`), compliance audit
(DND timestamp/result, cap result, quiet-hours result), correlation ID, cost.

## API
OpenAPI: `docs/api-specification.yaml`. Key endpoints:
`POST /api/v1/events` (202 / 422 validation shape) ·
`GET|PUT /api/v1/users/:id/preferences` · `POST /api/v1/users/:id/consent` ·
`DELETE /api/v1/users/:id` (erasure) · `GET /api/v1/notifications/:id` ·
`POST /api/v1/notifications/preview` · `GET /api/v1/analytics/delivery-rates` ·
`GET /api/v1/dlq`, `POST /api/v1/dlq/:id/retry|discard` ·
`GET /api/v1/event-types`, `/api/v1/templates` · `GET /health`, `/metrics`.
Auth enforced when `API_KEY`/`JWT_SECRET` are set (x-api-key or HS256 JWT,
roles ADMIN/OPERATOR/SERVICE); sliding-window rate limiting; PII masked in
responses/logs.

## Verified results (28 Dec 2026, this machine)
- **23/23 tests pass** (`npm test`): taxonomy, validation, margin-call
  override, DND promotional block + Category-1 opt-in, quiet hours, caps,
  dedup, failover, retry→DLQ→manual retry, circuit breaker, templates
  (25 events × 5 channels × 5 locales, SMS ≤160), consent, analytics, JWT.
- **5/5 simulation scenarios pass** at 1,000-user scale: market crash
  (62/62 margin calls delivered, 0 DND violations), provider outage
  (200/200 via failover), compliance audit (400/400 SMS audited),
  duplicate storm (500→1), multi-language emergency (1,000/1,000).
- Load: 5,000 events / 15,000 notifications in 4.6s (~1,087 events/sec,
  p99 3ms ingest). Details + honest scope: `docs/performance-benchmarks.md`.

## Honest scope
Providers are **simulated** with explicit failure injection behind the
provider interface (MSG91/Twilio, SMTP/SES, FCM/APNs, WhatsApp Cloud, in-app);
no real messages are sent. The runnable store is in-memory with the same
semantics as the PostgreSQL migration provided; Kafka/RabbitMQ/Redis run via
the compose `infra` profile for the production topology. Datasets in `data/`
are generated samples (`npm run datasets -- 100000 10000 5000 2000` for
brief-scale volumes).

## Document Error Log
Discrepancies noticed while implementing (for assessment discussion):
1. **Priority scale gaps**: retry table defines priorities 1, 2, 3, 5 but not 4,
   while MEDIUM events exist between HIGH and LOW — implemented priority 4 policy.
2. **Quiet-hours defaults conflict**: 21:00–08:00 in the compliance section vs
   22:00–07:30 in the sample preferences payload — treated as per-user setting
   with 21:00–08:00 default.
3. **Frequency-cap arithmetic**: global 12/day vs channel caps summing to
   16/day (SMS 5 + Push 8 + Email 3) before WhatsApp/in-app — global cap binds
   first; implemented as multi-dimensional caps where the strictest wins.
4. **Preference table primary key** uses `COALESCE(event_type,'*')` inside a
   PRIMARY KEY, which PostgreSQL does not allow — replaced with a plain
   composite key + separate handling.
5. **In-app "100% delivery"** is qualified as "when user opens the app", so it
   is not comparable to other channels' delivery rates in analytics.

## Layout
`src/events` taxonomy+validation · `src/notifications` engine/state machine ·
`src/delivery` providers/circuit breaker · `src/templates` engine/locales ·
`src/api` HTTP routes · `src/database` migrations/seeds · `tests/` unit,
integration, e2e, load · `scripts/` simulate, datasets, load, seed ·
`docs/` architecture, API spec, taxonomy, schema, benchmarks, sequences.
