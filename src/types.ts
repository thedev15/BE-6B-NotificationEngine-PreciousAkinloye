export type Channel = 'sms' | 'email' | 'push' | 'whatsapp' | 'in_app';
export const CHANNELS: Channel[] = ['sms', 'email', 'push', 'whatsapp', 'in_app'];
export type Urgency = 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW';
export type Classification = 'TRANSACTIONAL' | 'PROMOTIONAL';
export type Locale = 'en' | 'hi' | 'mr' | 'ta' | 'te';
export type NotificationStatus =
  | 'CREATED' | 'ENRICHED' | 'ROUTED' | 'QUEUED' | 'SENT' | 'DELIVERED' | 'READ'
  | 'CAPPED' | 'QUIET' | 'DND_BLOCKED' | 'FAILED' | 'RETRYING' | 'DLQ' | 'BOUNCED' | 'SUPPRESSED';

export interface EventDefinition {
  code: string; name: string; category: string; urgency: Urgency; priority: number;
  regulatory: string; classification: Classification;
  mandatoryChannels: Channel[]; defaultChannels: Channel[];
  maxLatency: string; requiredFields: string[]; personalisation: string[];
}

export interface User {
  id: string; name: string; phone: string; email: string; language: Locale;
  timezone: string; segment: 'basic' | 'premium' | 'HNI' | 'active_trader' | 'passive_investor';
  dndRegistered: boolean; dndCategoriesOptedIn: number[]; // TRAI categories opted-in; 1 = Banking/Financial
  whatsappOptIn: boolean; emailOptIn: boolean;
  quietHours: { start: string; end: string };
  preferences: Record<string, Partial<Record<Channel, boolean>>>; // category -> channel -> enabled
  digestMode: Record<string, string>;
  engagement: Partial<Record<Channel, number>>; // 0..1 historical open rate
  createdAt: string; anonymised?: boolean;
}

export interface IncomingEvent {
  event_type: string; event_id: string; source_system: string; timestamp: string;
  priority?: number; user_id: string; payload: Record<string, unknown>;
  idempotency_key?: string; correlation_id?: string;
}

export interface StateEntry { status: NotificationStatus; timestamp: string; actor: string; metadata?: Record<string, unknown>; }

export interface NotificationRecord {
  id: string; eventType: string; eventId: string; userId: string; channel: Channel;
  priority: number; urgency: Urgency; classification: Classification;
  status: NotificationStatus; templateId: string; templateVersion: number; variant: 'A' | 'B';
  locale: Locale; rendered: { title: string; body: string; subject?: string };
  provider?: string; externalId?: string; attempts: number; maxRetries: number;
  nextRetryAt?: string; scheduledFor?: string; deliveredAt?: string; readAt?: string; clickedAt?: string;
  failedReason?: string; costPaisa: number; correlationId: string;
  compliance: Record<string, unknown>; routingScore?: number; routingReasons: string[];
  payload: Record<string, unknown>; history: StateEntry[]; createdAt: string; updatedAt: string;
  latencyMs?: number;
}

export interface DlqEntry {
  id: string; notificationId: string; originalEvent: Record<string, unknown>;
  failureReason: string; classification: 'transient' | 'permanent' | 'configuration';
  retryCount: number; lastError: string; resolved: boolean;
  resolvedBy?: string; resolvedAt?: string; resolutionAction?: string; createdAt: string;
}

export interface ConsentRecord {
  id: string; userId: string; channel: Channel; action: 'opt_in' | 'opt_out';
  source: string; consentText: string; timestamp: string;
}
