// One-off migration: pairs whose sessions are fixed week by week
//  - binomes.flexible_schedule: no weekly slot; the sessions are planned
//    one by one (exceptional sessions, by the team or the tutor) and the
//    pair shows in "Créneaux à fixer" when next week has none
//   node scripts/migrate-flexible-schedule.js          -> dry run
//   node scripts/migrate-flexible-schedule.js --apply  -> writes the changes
// To apply BEFORE deploying the server (the model reads the column)
import db from '../config/database.js';

const apply = process.argv.includes('--apply');
const q = (sql, transaction) => db.query(sql, { transaction, logging: false });

const [found] = await q(
  `select column_name from information_schema.columns where table_name = 'binomes' and column_name = 'flexible_schedule'`
);
console.log(`binomes.flexible_schedule: ${found.length ? 'present' : 'to add'}`);

if (apply) {
  await db.transaction(async (transaction) => {
    await q('ALTER TABLE binomes ADD COLUMN IF NOT EXISTS flexible_schedule BOOLEAN NOT NULL DEFAULT false', transaction);
    await q(`insert into "SequelizeMeta"(name) values ('20261129140000-flexible-schedule.cjs') on conflict do nothing`, transaction);
  });
  console.log('Applied.');
} else console.log('Dry run only. Add --apply to write these changes.');
await db.close();
