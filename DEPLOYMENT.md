# Deployment

## Local
`npm install && npm test && npm start` (port 3000).

## Docker
`docker compose up app` — standalone app.
`docker compose --profile infra up` — adds PostgreSQL 15 (migrations auto-applied),
Redis 7, Kafka, RabbitMQ for the production topology.

## Production checklist
- [ ] Set `API_KEY` and `JWT_SECRET` (enables auth); rotate via secrets manager.
- [ ] Replace simulated providers with real SDKs behind `src/delivery/providers.ts`
      interface; store credentials in env/secrets manager, never in repo.
- [ ] Point store at PostgreSQL (migration `001_init.sql`); enable monthly
      partitioning + 90-day personalisation scrubbing.
- [ ] Kafka topics `notification-events`, `notification-critical`, `notification-dlq`;
      manual offset commits; idempotent producer.
- [ ] Redis for preference cache, caps, dedup TTL keys, real-time counters.
- [ ] DND registry sync at least daily; consent audit retention per TRAI/SEBI.
- [ ] Alerts: DLQ depth, circuit OPEN, critical p99 latency, DND violation (zero tolerance).
- [ ] Non-root container (already `USER node`), resource limits set in compose.
