import { createHmac, randomUUID, timingSafeEqual } from 'crypto';
export const uuid = (): string => randomUUID();
export const nowIso = (t?: number): string => new Date(t ?? Date.now()).toISOString();
export function maskPhone(p: string): string { return p.length > 4 ? p.slice(0, 3) + 'XXXX' + p.slice(-4) : 'XXXX'; }
export function maskEmail(e: string): string { const [a, b] = e.split('@'); return b ? `${(a || '')[0] || ''}***@${b}` : '***'; }
export function formatINR(v: unknown): string {
  const n = Number(v); if (!Number.isFinite(n)) return String(v ?? '');
  return '₹' + n.toLocaleString('en-IN', { maximumFractionDigits: 2 });
}
export function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
}
/** Minimal HS256 JWT (no external dependency). TTL capped at 1h by caller policy. */
export function signJwt(payload: Record<string, unknown>, secret: string, ttlSec = 3600): string {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const head = enc({ alg: 'HS256', typ: 'JWT' });
  const body = enc({ ...payload, exp: Math.floor(Date.now() / 1000) + Math.min(ttlSec, 3600) });
  const sig = createHmac('sha256', secret).update(`${head}.${body}`).digest('base64url');
  return `${head}.${body}.${sig}`;
}
export function verifyJwt(token: string, secret: string): Record<string, unknown> | null {
  const parts = token.split('.'); if (parts.length !== 3) return null;
  const expected = createHmac('sha256', secret).update(`${parts[0]}.${parts[1]}`).digest('base64url');
  const a = Buffer.from(expected), b = Buffer.from(parts[2]);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString()) as Record<string, unknown>;
    if (typeof payload.exp === 'number' && payload.exp < Date.now() / 1000) return null;
    return payload;
  } catch { return null; }
}
export function log(level: string, message: string, ctx: Record<string, unknown> = {}): void {
  if (process.env.NODE_ENV === 'test') return;
  console.log(JSON.stringify({ timestamp: nowIso(), level, message, service_name: 'notification-engine', ...ctx }));
}
