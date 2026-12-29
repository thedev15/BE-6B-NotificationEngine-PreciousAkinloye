# Sequence Diagrams

## 1. Critical notification flow (margin call RISK-001, target <10s)
```mermaid
sequenceDiagram
  participant ME as Margin Engine
  participant API as Ingestion API
  participant K as Kafka notification-critical
  participant E as Enrichment/Routing
  participant C as Compliance (DND/Cap/Quiet)
  participant T as Template Engine
  participant Q as RabbitMQ priority queue
  participant SMS as SMS Worker (MSG91→Twilio)
  participant PUSH as Push Worker (FCM)
  participant A as Analytics
  ME->>API: POST /api/v1/events RISK-001 (idempotency_key)
  API->>K: publish (partition by user_id hash)
  K->>E: critical consumer group (<100ms)
  E->>E: resolve user, preferences; regulatory override SMS+Push+In-App
  E->>C: DND check at dispatch (TRANSACTIONAL = exempt), caps/quiet bypass audited
  E->>T: render in user language (en/hi/mr/ta/te)
  T->>Q: priority=1 per channel
  Q->>SMS: send; on 503 circuit breaker → Twilio failover
  Q->>PUSH: send + in-app feed
  SMS-->>API: DLR webhook DELIVRD → state DELIVERED
  API->>A: latency, cost, delivery counters
```

## 2. Non-critical flow with frequency capping (MKTX-003)
```mermaid
sequenceDiagram
  participant M as Market Feed
  participant E as Engine
  participant F as Frequency Cap
  participant S as State Machine
  M->>E: MKTX-003 event
  E->>F: global daily 8/12 allow; category hourly 3/3 BLOCK
  F-->>S: transition CAPPED (reason recorded)
  S->>S: quiet hours? queue QUIET for active window / morning digest
  Note over E,S: A CRITICAL event arriving concurrently bypasses caps<br/>on its own priority path — no head-of-line blocking.
```

## 3. Provider failover (circuit breaker)
```mermaid
sequenceDiagram
  participant W as SMS Worker
  participant CB as Circuit Breaker
  participant P1 as MSG91 (primary)
  participant P2 as Twilio (secondary)
  W->>P1: send → 503
  W->>CB: record failure (threshold 5/60s)
  CB-->>W: OPEN → route to secondary
  W->>P2: send (idempotency key prevents duplicates)
  Note over CB: after 60s OPEN → HALF_OPEN probe
  W->>P1: single test send
  alt success
    CB-->>W: CLOSED, resume primary
  else failure
    CB-->>W: OPEN another 60s
  end
```
