import { Channel } from '../types';
import { uuid } from '../utils';

export interface DeliveryResult { ok: boolean; provider: string; externalId?: string; error?: string; permanent?: boolean; latencyMs: number; costPaisa: number; }
export interface Prepared { channel: Channel; to: string; title: string; body: string; correlationId: string; }

/** Circuit breaker: CLOSED -> OPEN after N failures in window -> HALF_OPEN probe. */
export class CircuitBreaker {
  state: 'CLOSED' | 'OPEN' | 'HALF_OPEN' = 'CLOSED';
  private failures: number[] = []; private openedAt = 0;
  constructor(private threshold = 5, private windowMs = 60000, private openMs = 60000) {}
  canAttempt(now = Date.now()): boolean {
    if (this.state === 'OPEN' && now - this.openedAt >= this.openMs) this.state = 'HALF_OPEN';
    return this.state !== 'OPEN';
  }
  recordSuccess(): void { this.failures = []; this.state = 'CLOSED'; }
  recordFailure(now = Date.now()): void {
    this.failures = [...this.failures.filter(t => now - t < this.windowMs), now];
    if (this.state === 'HALF_OPEN' || this.failures.length >= this.threshold) { this.state = 'OPEN'; this.openedAt = now; }
  }
  gauge(): number { return this.state === 'CLOSED' ? 0 : this.state === 'HALF_OPEN' ? 1 : 2; }
}

const COST_PAISA: Record<Channel, number> = { sms: 18, email: 3, push: 0, whatsapp: 45, in_app: 0 };
const BASE_LATENCY: Record<Channel, number> = { sms: 1200, email: 800, push: 250, whatsapp: 600, in_app: 60 };

/** Simulated provider (MSG91/Twilio/FCM/WhatsApp Cloud/Ethereal stand-ins).
 *  Failure injection is explicit so outage scenarios are reproducible in tests. */
export class SimulatedProvider {
  breaker = new CircuitBreaker();
  down = false; failNext = 0; failureRate = 0; sent = 0; failed = 0;
  constructor(public name: string, public channel: Channel, private rng: () => number = Math.random) {}
  async send(p: Prepared): Promise<DeliveryResult> {
    const latencyMs = BASE_LATENCY[this.channel];
    if (!p.to || /invalid|bounce|expired/i.test(p.to)) {
      this.failed++; return { ok: false, provider: this.name, error: 'invalid_recipient', permanent: true, latencyMs, costPaisa: 0 };
    }
    if (!this.breaker.canAttempt()) {
      this.failed++; return { ok: false, provider: this.name, error: 'circuit_open', latencyMs: 1, costPaisa: 0 };
    }
    const shouldFail = this.down || this.failNext > 0 || this.rng() < this.failureRate;
    if (this.failNext > 0) this.failNext--;
    if (shouldFail) {
      this.breaker.recordFailure(); this.failed++;
      return { ok: false, provider: this.name, error: this.down ? 'provider_503' : 'provider_timeout', latencyMs, costPaisa: 0 };
    }
    this.breaker.recordSuccess(); this.sent++;
    return { ok: true, provider: this.name, externalId: `${this.name}_${uuid().slice(0, 12)}`, latencyMs, costPaisa: COST_PAISA[this.channel] };
  }
  health(): Record<string, unknown> {
    return { provider: this.name, channel: this.channel, circuit: this.breaker.state, down: this.down, sent: this.sent, failed: this.failed };
  }
}

/** Primary + secondary per channel; failover without duplication because a
 *  notification is attempted once per provider chain and idempotency is checked upstream. */
export class ProviderRegistry {
  private chains: Record<Channel, SimulatedProvider[]>;
  constructor(rng: () => number = Math.random) {
    this.chains = {
      sms: [new SimulatedProvider('msg91', 'sms', rng), new SimulatedProvider('twilio', 'sms', rng)],
      email: [new SimulatedProvider('ethereal-smtp', 'email', rng), new SimulatedProvider('ses', 'email', rng)],
      push: [new SimulatedProvider('fcm', 'push', rng), new SimulatedProvider('apns', 'push', rng)],
      whatsapp: [new SimulatedProvider('whatsapp-cloud', 'whatsapp', rng)],
      in_app: [new SimulatedProvider('in-app-ws', 'in_app', rng)],
    };
  }
  get(channel: Channel): SimulatedProvider[] { return this.chains[channel]; }
  primary(channel: Channel): SimulatedProvider { return this.chains[channel][0]; }
  async sendWithFailover(p: Prepared): Promise<DeliveryResult> {
    let last: DeliveryResult | undefined;
    for (const provider of this.chains[p.channel]) {
      last = await provider.send(p);
      if (last.ok || last.permanent) return last;
    }
    return last as DeliveryResult;
  }
  health(): Array<Record<string, unknown>> { return Object.values(this.chains).flat().map(p => p.health()); }
}
