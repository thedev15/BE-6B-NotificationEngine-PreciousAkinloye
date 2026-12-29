import { NotificationEngine } from '../src/notifications/engine';
import { generateUsers, seedDemoUsers } from '../src/database/seeds/seed';
const e = new NotificationEngine();
seedDemoUsers(e);
console.log(`Seeded demo users + ${generateUsers(e, 1000)} generated users (in-memory demo store).`);
