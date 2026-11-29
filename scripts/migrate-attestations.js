// One-off migration: attestations of volunteering
//  - volunteer_attestations: each attestation issued by the team, with its
//    figures at the time (the PDF never changes), and when it was sent to
//    the volunteer (only on the team's decision)
//   node scripts/migrate-attestations.js          -> dry run
//   node scripts/migrate-attestations.js --apply  -> writes the changes
import db from '../config/database.js';

const apply = process.argv.includes('--apply');
const q = (sql, transaction) => db.query(sql, { transaction, logging: false });

const [found] = await q(`select table_name from information_schema.tables where table_name = 'volunteer_attestations'`);
console.log(`volunteer_attestations: ${found.length ? 'present' : 'to create'}`);

if (apply) {
  await db.transaction(async (transaction) => {
    await q(
      `CREATE TABLE IF NOT EXISTS volunteer_attestations (
         id SERIAL PRIMARY KEY,
         number TEXT NOT NULL,
         user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
         period_from DATE NOT NULL,
         period_to DATE NOT NULL,
         first_date DATE,
         last_date DATE,
         first_name TEXT,
         last_name TEXT,
         sessions INTEGER NOT NULL DEFAULT 0,
         students INTEGER NOT NULL DEFAULT 0,
         tutoring_minutes INTEGER NOT NULL DEFAULT 0,
         outings INTEGER NOT NULL DEFAULT 0,
         outing_minutes INTEGER NOT NULL DEFAULT 0,
         created_by INTEGER,
         created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
         sent_at TIMESTAMPTZ,
         sent_to TEXT,
         sent_by INTEGER
       )`,
      transaction
    );
    await q('CREATE INDEX IF NOT EXISTS volunteer_attestations_user ON volunteer_attestations (user_id, created_at)', transaction);
    await q(`insert into "SequelizeMeta"(name) values ('20261129140000-attestations.cjs') on conflict do nothing`, transaction);
  });
  console.log('Applied.');
} else console.log('Dry run only. Add --apply to write these changes.');
await db.close();
