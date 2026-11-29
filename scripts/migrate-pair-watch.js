// One-off migration: follow-up of the pairs to watch ("À traiter")
//  - pair_watch_actions: what the team did about a pair to watch: "pris en
//    charge" (note, signals of the moment), "en attente" until a day,
//    "reouvert"; the history is kept (nothing is ever sent to the tutor)
//   node scripts/migrate-pair-watch.js          -> dry run
//   node scripts/migrate-pair-watch.js --apply  -> writes the changes
import db from '../config/database.js';

const apply = process.argv.includes('--apply');
const q = (sql, transaction) => db.query(sql, { transaction, logging: false });

const [found] = await q(`select table_name from information_schema.tables where table_name = 'pair_watch_actions'`);
console.log(`pair_watch_actions: ${found.length ? 'present' : 'to create'}`);

if (apply) {
  await db.transaction(async (transaction) => {
    await q(
      `CREATE TABLE IF NOT EXISTS pair_watch_actions (
         id SERIAL PRIMARY KEY,
         binome_id INTEGER NOT NULL REFERENCES binomes(id) ON DELETE CASCADE,
         action TEXT NOT NULL CHECK (action IN ('pris_en_charge', 'en_attente', 'reouvert')),
         note TEXT,
         until DATE,
         signals TEXT[] NOT NULL DEFAULT '{}',
         created_by INTEGER,
         created_at TIMESTAMPTZ NOT NULL DEFAULT now()
       )`,
      transaction
    );
    await q('CREATE INDEX IF NOT EXISTS pair_watch_actions_pair ON pair_watch_actions (binome_id, created_at)', transaction);
    await q(`insert into "SequelizeMeta"(name) values ('20261129120000-pair-watch.cjs') on conflict do nothing`, transaction);
  });
  console.log('Applied.');
} else console.log('Dry run only. Add --apply to write these changes.');
await db.close();
