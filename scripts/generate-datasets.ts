import { mkdirSync, writeFileSync } from 'fs';
import { TAXONOMY } from '../src/events/taxonomy';

/** Generates the four simulation datasets as CSV.
 *  Usage: node dist/scripts/generate-datasets.js [events] [users] [failures] [complaints]
 *  Defaults are small for repo size; pass 100000 10000 5000 2000 for brief-scale. */
const [nEvents = 5000, nUsers = 1000, nFail = 500, nComplaints = 200] = process.argv.slice(2).map(Number);
let seed = 42; const rnd = (): number => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
const pick = <T,>(arr: T[]): T => arr[Math.floor(rnd() * arr.length)];
mkdirSync('data', { recursive: true });

const langs = ['hi','hi','hi','hi','en','en','mr','mr','ta','te']; // ~42/20/18/12/8 approx
const users = ['user_id,name,phone,email,language,timezone,dnd_status,dnd_categories,account_type,risk_profile,quiet_hours_start,quiet_hours_end,created_at'];
for (let i = 0; i < nUsers; i++)
  users.push(`usr_${i},User ${i},+9198${10000000 + i},user${i}@example.com,${pick(langs)},Asia/Kolkata,${rnd() < 0.3 ? 'registered' : 'not_registered'},${rnd() < 0.2 ? '1' : ''},${pick(['basic','basic','premium','HNI'])},${pick(['conservative','moderate','aggressive'])},21:00,08:00,2026-01-01T00:00:00Z`);
writeFileSync('data/user_profiles.csv', users.join('\n'));

const weighted = [...TAXONOMY.filter(e => e.category === 'TXNX'), ...TAXONOMY.filter(e => e.category === 'TXNX'),
  ...TAXONOMY.filter(e => e.category === 'RISK'), ...TAXONOMY.slice(10, 20), ...TAXONOMY.slice(20)];
const events = ['event_id,event_type,user_id,timestamp,priority,source_system,channel_preference'];
for (let i = 0; i < nEvents; i++) {
  const e = pick(weighted); const hour = rnd() < 0.8 ? 9 + Math.floor(rnd() * 7) : Math.floor(rnd() * 24);
  events.push(`EVT-${i},${e.code},usr_${Math.floor(rnd() * nUsers)},2026-12-01T${String(hour).padStart(2, '0')}:15:00Z,${e.priority},${e.category.toLowerCase()}_engine,${pick(e.defaultChannels)}`);
}
writeFileSync('data/notification_events.csv', events.join('\n'));

const reasons = ['invalid_recipient','invalid_recipient','provider_timeout','rate_limited','network_error','invalid_template','dnd_blocked','expired_token'];
const fails = ['notification_id,channel,provider,failure_code,failure_reason,retry_count,final_status,timestamp'];
for (let i = 0; i < nFail; i++)
  fails.push(`ntf_${i},${pick(['sms','email','push','whatsapp'])},simulated,ERR,${pick(reasons)},${Math.floor(rnd() * 5)},${pick(['DLQ','DELIVERED','FAILED'])},2026-12-01T10:00:00Z`);
writeFileSync('data/delivery_failures.csv', fails.join('\n'));

const complaints = ['complaint_id,user_id,complaint_type,channel,event_type,description,timestamp,resolved'];
for (let i = 0; i < nComplaints; i++)
  complaints.push(`cmp_${i},usr_${Math.floor(rnd() * nUsers)},${pick(['too_many_notifications','too_many_notifications','wrong_time','irrelevant_content','wrong_channel','missing_critical_notification'])},${pick(['sms','push','email','whatsapp'])},${pick(TAXONOMY).code},simulated complaint,2026-12-01T10:00:00Z,${rnd() < 0.5}`);
writeFileSync('data/user_complaints.csv', complaints.join('\n'));
console.log(`Wrote data/*.csv events=${nEvents} users=${nUsers} failures=${nFail} complaints=${nComplaints}`);
