# Performance Benchmarks (measured locally, 28 Dec 2026)

In-process engine, simulated providers, single Node 20 process.
Reproduce: `npm run load -- 5000` and `npm run simulate -- 1000`.

| Test | Result |
|---|---|
| Load: 5,000 events (15,000 channel notifications) | 4,598 ms wall, **1,087 events/sec**, p50 1 ms, p95 2 ms, p99 3 ms per event ingest, DLQ 0 |
| Market crash scenario (1,000 price alerts + 62 margin calls) | All 62 margin calls fully delivered, 646 ms, 0 DND violations |
| Provider outage (MSG91 down, 200 SMS) | 200/200 delivered via Twilio failover, 0 duplicates |
| Compliance audit (200 DND users) | 200/200 promotional blocked, 200/200 transactional delivered, 400/400 SMS records carry DND audit |
| Duplicate storm (500 identical alerts) | 1 passed through, 499 deduplicated |
| Multi-language emergency (1,000 users, 5 locales) | 1,000/1,000 delivered in correct locale, 664 ms (~1,506/sec) |

Honest scope: these are scaled-down simulations on one machine with simulated
providers, not a 450K/30-min production load test. The architecture path to
that scale (Kafka partitioning, separate critical consumers, Redis caps,
Postgres partitioning) is documented in `docs/architecture.md`; HTTP-level
load script: `tests/load/k6.js`.
