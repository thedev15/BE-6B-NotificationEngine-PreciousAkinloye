import { Channel, Locale } from '../types';
import { TAXONOMY } from '../events/taxonomy';
import { formatINR } from '../utils';

/** Localised lead-ins per locale; falls back to English. Full per-event copy is
 *  generated from the taxonomy so every event x channel x locale renders. */
export const LOCALES: Record<Locale, { alert: string; dear: string; action: string }> = {
  en: { alert: 'Alert', dear: 'Hi', action: 'Please review in the app.' },
  hi: { alert: 'सूचना', dear: 'नमस्ते', action: 'कृपया ऐप में देखें।' },
  mr: { alert: 'सूचना', dear: 'नमस्कार', action: 'कृपया अॅपमध्ये पहा.' },
  ta: { alert: 'அறிவிப்பு', dear: 'வணக்கம்', action: 'செயலியில் பார்க்கவும்.' },
  te: { alert: 'హెచ్చరిక', dear: 'నమస్కారం', action: 'యాప్‌లో చూడండి.' },
};
export const SUPPORTED_LOCALES = Object.keys(LOCALES) as Locale[];

const MONEY_FIELDS = new Set(['amount','price','total','shortfall_amount','current_margin','required_margin',
  'available_balance','portfolio_value','current_price','target_price','pnl','current_amount','suggested_amount']);

export function interpolate(template: string, data: Record<string, unknown>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_m, key: string) => {
    const v = data[key];
    if (v === undefined || v === null || v === '') return '—';
    if (MONEY_FIELDS.has(key)) return formatINR(v);
    return String(v).replace(/[<>&"']/g, ''); // sanitise: no template/HTML injection
  });
}
export function truncateSms(body: string, max = 160): string {
  if (body.length <= max) return body;
  const cut = body.slice(0, max - 14);
  const lastSpace = cut.lastIndexOf(' ');
  return (lastSpace > 40 ? cut.slice(0, lastSpace) : cut) + '… app link';
}

export interface Rendered { title: string; body: string; subject?: string; templateId: string; version: number; variant: 'A' | 'B'; localeUsed: Locale; }

/** Deterministic A/B assignment by user id hash (stable per user). */
export function variantFor(userId: string): 'A' | 'B' {
  let h = 0; for (const c of userId) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return h % 2 === 0 ? 'A' : 'B';
}

export function renderTemplate(eventCode: string, channel: Channel, locale: Locale,
  payload: Record<string, unknown>, userName: string, userId: string): Rendered {
  const def = TAXONOMY.find(e => e.code === eventCode);
  if (!def) throw new Error(`unknown event_type ${eventCode}`);
  const localeUsed: Locale = SUPPORTED_LOCALES.includes(locale) ? locale : 'en';
  const L = LOCALES[localeUsed];
  const variant = variantFor(userId);
  const fields = def.personalisation.filter(f => payload[f] !== undefined && payload[f] !== null);
  const detail = fields.map(f => `${f.replace(/_/g, ' ')}: {{${f}}}`).join(', ');
  const data = { ...payload, name: userName, app_name: 'WealthBridge' };
  const lead = variant === 'A' ? `${L.alert}: ${def.name}` : `${def.name} — ${L.alert.toLowerCase()}`;
  let body = interpolate(`${L.dear} {{name}}, ${def.name}. ${detail ? detail + '. ' : ''}${L.action} -{{app_name}}`, data);
  const title = interpolate(lead, data);
  if (channel === 'sms') body = truncateSms(body, 160);
  return {
    title, body,
    subject: channel === 'email' ? title : undefined,
    templateId: `${eventCode}-v2`, version: 2, variant, localeUsed,
  };
}
export function templateRegistry(): Array<Record<string, unknown>> {
  return TAXONOMY.map(e => ({ template_id: `${e.code}-v2`, event_type: e.code, version: 2,
    channels: e.defaultChannels, locales: SUPPORTED_LOCALES, personalisation_fields: e.personalisation,
    classification: e.classification }));
}
