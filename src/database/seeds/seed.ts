import { NotificationEngine } from '../../notifications/engine';
import { Locale } from '../../types';

/** Deterministic seed: demo users + generator for 1,000 varied test users. */
export function seedDemoUsers(engine: NotificationEngine): void {
  engine.addUser({ id: 'usr_demo_trader', name: 'Asha Trader', phone: '+919876543210', email: 'asha@example.com',
    language: 'hi', segment: 'active_trader', whatsappOptIn: true, engagement: { push: 0.9, sms: 0.6, whatsapp: 0.8 } });
  engine.addUser({ id: 'usr_demo_passive', name: 'Ravi Investor', phone: '+919876543211', email: 'ravi@example.com',
    language: 'en', segment: 'passive_investor', whatsappOptIn: false, preferences: { MKTX: { sms: false } } });
  engine.addUser({ id: 'usr_demo_dnd', name: 'Meera DND', phone: '+919876543212', email: 'meera@example.com',
    language: 'mr', dndRegistered: true, dndCategoriesOptedIn: [], whatsappOptIn: true });
}
export function generateUsers(engine: NotificationEngine, count: number): number {
  const langs: Locale[] = ['en', 'hi', 'hi', 'mr', 'ta', 'te'];
  for (let i = 0; i < count; i++) {
    engine.addUser({ id: `usr_seed_${i}`, name: `Seed User ${i}`, phone: `+9198${String(10000000 + i)}`,
      email: `seed${i}@example.com`, language: langs[i % langs.length],
      segment: i % 10 === 0 ? 'premium' : i % 3 === 0 ? 'active_trader' : 'basic',
      dndRegistered: i % 10 < 3, whatsappOptIn: i % 2 === 0 });
  }
  return count;
}
