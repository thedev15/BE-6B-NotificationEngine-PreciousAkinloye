-- PostgreSQL 15 schema for production deployment.
-- The runnable demo uses an in-memory store with identical semantics;
-- this migration is the production persistence contract.
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE users (
  id TEXT PRIMARY KEY, name TEXT NOT NULL,
  phone_encrypted BYTEA, email_encrypted BYTEA, -- column-level encryption at rest
  language VARCHAR(5) NOT NULL DEFAULT 'en', timezone TEXT NOT NULL DEFAULT 'Asia/Kolkata',
  segment VARCHAR(30) NOT NULL DEFAULT 'basic',
  dnd_registered BOOLEAN NOT NULL DEFAULT FALSE, dnd_categories_opted_in INT[] NOT NULL DEFAULT '{}',
  whatsapp_opt_in BOOLEAN NOT NULL DEFAULT FALSE, email_opt_in BOOLEAN NOT NULL DEFAULT TRUE,
  quiet_hours_start TIME NOT NULL DEFAULT '21:00', quiet_hours_end TIME NOT NULL DEFAULT '08:00',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), anonymised_at TIMESTAMPTZ
);
CREATE TABLE user_preferences (
  user_id TEXT NOT NULL REFERENCES users(id), event_category VARCHAR(10) NOT NULL,
  event_type VARCHAR(10), channel VARCHAR(20) NOT NULL, enabled BOOLEAN NOT NULL DEFAULT TRUE,
  digest_mode VARCHAR(20) NOT NULL DEFAULT 'immediate',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, event_category, channel)
);
CREATE TABLE templates (
  template_id VARCHAR(50) PRIMARY KEY, event_type VARCHAR(10) NOT NULL, version INT NOT NULL,
  classification VARCHAR(20) NOT NULL CHECK (classification IN ('TRANSACTIONAL','PROMOTIONAL')),
  channels JSONB NOT NULL, locales JSONB NOT NULL, personalisation_fields JSONB NOT NULL
);
CREATE TABLE notifications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(), event_type VARCHAR(10) NOT NULL,
  event_id VARCHAR(80) NOT NULL, user_id TEXT NOT NULL REFERENCES users(id),
  channel VARCHAR(20) NOT NULL, priority INT NOT NULL DEFAULT 5,
  status VARCHAR(20) NOT NULL DEFAULT 'CREATED', template_id VARCHAR(50) NOT NULL,
  template_version INT NOT NULL, locale VARCHAR(5) NOT NULL DEFAULT 'en', variant CHAR(1) NOT NULL DEFAULT 'A',
  personalisation_data JSONB NOT NULL DEFAULT '{}', rendered_content JSONB,
  provider VARCHAR(30), external_id VARCHAR(120), delivery_attempts INT NOT NULL DEFAULT 0,
  max_retries INT NOT NULL DEFAULT 3, next_retry_at TIMESTAMPTZ, delivered_at TIMESTAMPTZ,
  read_at TIMESTAMPTZ, failed_reason TEXT, cost_paisa INT NOT NULL DEFAULT 0,
  correlation_id UUID NOT NULL, compliance JSONB NOT NULL DEFAULT '{}',
  idempotency_key TEXT UNIQUE, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_notif_user_status_channel ON notifications (user_id, status, channel);
CREATE INDEX idx_notif_worker ON notifications (next_retry_at) WHERE status IN ('QUEUED','RETRYING','QUIET');
CREATE INDEX idx_notif_created_brin ON notifications USING BRIN (created_at);
CREATE INDEX idx_notif_payload_gin ON notifications USING GIN (personalisation_data);
CREATE INDEX idx_notif_event_created ON notifications (event_type, created_at);
-- Monthly partitioning note: at >2M/day, recreate notifications PARTITION BY RANGE (created_at)
-- with monthly partitions + partition-wise indexes (see docs/database-schema.md).

CREATE TABLE notification_state_log (
  id BIGSERIAL PRIMARY KEY, notification_id UUID NOT NULL REFERENCES notifications(id),
  from_status VARCHAR(20), to_status VARCHAR(20) NOT NULL, actor VARCHAR(50) NOT NULL,
  metadata JSONB, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_nsl_notification ON notification_state_log (notification_id);
CREATE INDEX idx_nsl_created ON notification_state_log (created_at);

CREATE TABLE dead_letter_queue (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  notification_id UUID NOT NULL REFERENCES notifications(id),
  original_event JSONB NOT NULL, failure_reason TEXT NOT NULL,
  classification VARCHAR(20) NOT NULL, retry_count INT NOT NULL, last_error TEXT,
  resolved BOOLEAN NOT NULL DEFAULT FALSE, resolved_by VARCHAR(50),
  resolved_at TIMESTAMPTZ, resolution_action VARCHAR(50),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE consent_records (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(), user_id TEXT NOT NULL REFERENCES users(id),
  channel VARCHAR(20) NOT NULL, action VARCHAR(10) NOT NULL, source VARCHAR(50) NOT NULL,
  consent_text TEXT NOT NULL, ip_address INET, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE delivery_providers (
  name VARCHAR(30) PRIMARY KEY, channel VARCHAR(20) NOT NULL, is_primary BOOLEAN NOT NULL DEFAULT TRUE,
  circuit_state VARCHAR(20) NOT NULL DEFAULT 'CLOSED', updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
