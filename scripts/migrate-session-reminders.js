// One-off migration: reminders sent to the tutors (once each)
//  - session_reminders: kind 'veille' (day before a session; date = the
//    session's day) or 'a_fixer' (pair without weekly slot; date = the
//    Monday of the week to fix)
//   node scripts/migrate-session-reminders.js          -> dry run
//   node scripts/migrate-session-reminders.js --apply  -> writes the changes
import db from '../config/database.js';

const apply = process.argv.includes('--apply');
const q = (sql, transaction) => db.query(sql, { transaction, logging: false });

const [found] = await q(`select table_name from information_schema.tables where table_name = 'session_reminders'`);
console.log(`session_reminders: ${found.length ? 'present' : 'to create'}`);

if (apply) {
  await db.transaction(async (transaction) => {
    await q(
      `CREATE TABLE IF NOT EXISTS session_reminders (
         id SERIAL PRIMARY KEY,
         binome_id INTEGER NOT NULL REFERENCES binomes(id) ON DELETE CASCADE,
         date DATE NOT NULL,
         kind TEXT NOT NULL CHECK (kind IN ('veille', 'a_fixer')),
         sent_at TIMESTAMPTZ NOT NULL DEFAULT now(),
         UNIQUE (binome_id, date, kind)
       )`,
      transaction
    );
    await q(`insert into "SequelizeMeta"(name) values ('20261129160000-session-reminders.cjs') on conflict do nothing`, transaction);
  });
  console.log('Applied.');
} else console.log('Dry run only. Add --apply to write these changes.');
await db.close();
