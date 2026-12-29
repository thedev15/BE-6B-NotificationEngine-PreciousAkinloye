# Database Schema

Migration: `src/database/migrations/001_init.sql` (PostgreSQL 15).

```mermaid
erDiagram
  users ||--o{ user_preferences : has
  users ||--o{ notifications : receives
  users ||--o{ consent_records : grants
  notifications ||--o{ notification_state_log : transitions
  notifications ||--o| dead_letter_queue : may_enter
  templates ||--o{ notifications : renders
```

Tables: `users` (PII encrypted at rest), `user_preferences`, `templates`,
`notifications`, `notification_state_log` (immutable audit), `dead_letter_queue`,
`consent_records`, `delivery_providers`.

Indexes: composite `(user_id, status, channel)`; partial worker index on
`next_retry_at WHERE status IN ('QUEUED','RETRYING','QUIET')`; BRIN on
`created_at`; GIN on `personalisation_data`; `(event_type, created_at)` for
analytics. At production volume, partition `notifications` monthly by
`created_at` (RANGE) with partition-wise indexes and 90-day personalisation
scrubbing for retention.
