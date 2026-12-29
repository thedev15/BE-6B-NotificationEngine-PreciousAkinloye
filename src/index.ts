import { createApp } from './api/server';
import { seedDemoUsers } from './database/seeds/seed';
import { log } from './utils';

const port = Number(process.env.PORT ?? 3000);
const { server, engine } = createApp();
seedDemoUsers(engine);
const worker = setInterval(() => { void engine.processDue(); }, 5000);
server.listen(port, () => log('info', `notification-engine listening on :${port}`));
const shutdown = (): void => { clearInterval(worker); server.close(() => process.exit(0)); };
process.on('SIGTERM', shutdown); process.on('SIGINT', shutdown);
