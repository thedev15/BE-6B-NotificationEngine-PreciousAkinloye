# Changelog

## 1.0.0 — 28 Dec 2026
- 25-event taxonomy (TXNX/RISK/SIPX/MKTX/REGX) with validation.
- Multi-channel delivery (SMS/email/push/WhatsApp/in-app), simulated providers,
  primary→secondary failover, circuit breakers.
- Preference hierarchy with regulatory override; consent records; erasure.
- TRAI DND compliance at dispatch, frequency capping, quiet hours (IANA tz).
- Template engine: personalisation, 5 locales, A/B variants, SMS truncation.
- Retry with exponential backoff + jitter, DLQ with classification + manual retry/discard.
- Analytics API + Prometheus metrics; preview API; OpenAPI spec.
- Simulation scenarios (5), dataset generator, load test, Docker + CI.
- AI assistance used for boilerplate/scaffolding and test generation; all logic
  reviewed and verified by the test suite (23/23) and scenario runs.
