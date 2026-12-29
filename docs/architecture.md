# Architecture

## Context (C4 level 1)
```mermaid
flowchart LR
  Producers[Trading / Margin / SIP / Market / Compliance systems] -->|POST /api/v1/events| Engine[Notification Engine]
  Engine --> SMS[SMS MSG91/Twilio]
  Engine --> Email[Email SMTP/SES]
  Engine --> Push[FCM/APNs]
  Engine --> WA[WhatsApp Cloud]
  Engine --> InApp[In-App WebSocket]
  Ops[Operations / Compliance] -->|DLQ, analytics, audit| Engine
  Users[End users] -->|preferences, consent| Engine
```

## Containers (C4 level 2) — production topology
```mermaid
flowchart TB
  API[Ingestion + REST API<br/>Node/TypeScript] --> Kafka[(Kafka<br/>notification-events / -critical / -dlq)]
  Kafka --> Workers[Enrichment + Routing + Compliance workers<br/>separate critical consumer group]
  Workers --> Rabbit[(RabbitMQ priority queues per channel)]
  Rabbit --> Delivery[Delivery workers + circuit breakers + failover]
  Workers --> PG[(PostgreSQL<br/>notifications, state log, DLQ, consent)]
  Workers --> Redis[(Redis<br/>preferences cache, caps, dedup TTL, counters)]
  Delivery --> Providers[Simulated providers in this build;<br/>real SDKs behind same interface]
  PG --> Analytics[Analytics API + /metrics Prometheus]
```

## What runs in this repository
Zero-runtime-dependency TypeScript service implementing the full pipeline
in-process: validation → idempotency/fingerprint dedup → enrichment →
preference hierarchy + regulatory override → consent → quiet hours →
frequency caps → TRAI DND at dispatch → template render (5 locales) →
provider failover with circuit breakers → retry/backoff → DLQ → analytics.
PostgreSQL/Redis/Kafka/RabbitMQ are provided via `docker-compose --profile infra`
with migrations in `src/database/migrations/`; the in-memory store mirrors the
same semantics so the system is runnable and testable without infrastructure.
Provider adapters are simulated (failure injection) behind the
`DeliveryProvider`-style interface in `src/delivery/providers.ts`.

## Key decisions
| Decision | Why |
|---|---|
| Critical events on a separate priority path, bypass caps/quiet/DND-promotional rules with audit entries | Prevents priority inversion (margin calls delayed by market updates); regulatory mandate is non-negotiable |
| DND checked at dispatch, not routing | Closes the race where a user registers for DND between routing and send |
| Idempotency key + 60s fingerprint dedup (type+user+entity) | Kills duplicate storms without dropping legitimate distinct events |
| Failover primary→secondary per channel + circuit breaker (5 failures/60s → OPEN 60s → HALF_OPEN probe) | Provider outage without loss or double-send |
| Exponential backoff + jitter, priority-based retry budgets, then DLQ with classification | No retry storms; permanent failures go straight to DLQ |
| Preference hierarchy: system → segment → user → regulatory override | Users control engagement noise, never regulatory alerts |
| Cost/engagement-aware channel ordering | Cheaper channels first for non-critical; SMS reserved for mandatory/urgent |
| State machine + immutable history per notification | Compliance audit: DND timestamp/result, consent, full lifecycle by ID |

## Scaling notes (2M → 20M/day)
Kafka partitions by user_id hash (ordering per user, parallelism across users);
separate `notification-critical` topic/consumer group with reserved capacity;
stateless workers scale horizontally; Redis Cluster for caps/dedup (atomic
counters, TTL keys); PostgreSQL monthly partitions + BRIN/GIN/composite
indexes, read replica for analytics; backpressure sheds LOW priority first.
Redis outage policy: caps fail **closed for promotional** (queue), **open for
critical/transactional** (deliver + audit) — compliance and safety over fatigue.
Kafka rebalance: manual offset commit after processing (at-least-once) +
idempotency keys make redelivery safe; tune session/heartbeat/max-poll and
cooperative-sticky assignment to minimise rebalance stalls.

## Daily delivery-rate query (production)
```sql
SELECT channel, count(*) FILTER (WHERE delivered_at IS NOT NULL)::float
       / NULLIF(count(*),0) AS delivery_rate, count(*) AS sent
FROM notifications
WHERE created_at >= CURRENT_DATE - INTERVAL '1 day' AND created_at < CURRENT_DATE
GROUP BY channel;
-- Supported by idx_notif_event_created / BRIN(created_at); verify with EXPLAIN ANALYZE.
```
