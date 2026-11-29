// Practical reminders to the tutors (decided 29/11/2026), by e-mail:
//  - "veille": the day before each session (regular slot or session fixed
//    for that day), from 18:00, with the time and the place;
//  - "a_fixer": pairs without weekly slot with nothing fixed for next week,
//    on Thursday from 18:00 (same list as "Créneaux à fixer").
// Once each (table session_reminders). Holidays, public holidays and
// "Pas de séance" are left out. The pause of the volunteers' e-mails
// applies (config/sendEmails.js).
import db from '../config/database.js';
import Binomes from '../models/binomes.model.js';
import Users from '../models/users.model.js';
import Students from '../models/students/students.model.js';
import sendEmail from '../config/sendEmails.js';
import { clientUrl, emailButton, escapeHtml } from '../config/notify.js';
import { scheduleOn } from './pairSchedule.js';
import { addDays, dayOf, offDayFinder, parisToday } from './schoolCalendar.js';
import { breakOn, breaksOf } from './pairBreaks.js';
import { extrasOf } from './extraSessions.js';
import { toPlan } from './flexibleSchedule.js';

export const REMINDERS = {
  // Hour (Paris) from which the reminders of the day go
  HOUR: 18,
  // Thursday: the reminder to fix next week's sessions
  PLAN_DAY: 4,
};
const REMOTE = /^\s*(à|a) distance\s*$/i;
const q = async (sql, replacements = {}) => (await db.query(sql, { replacements, logging: false }))[0];
const frDay = (d) =>
  new Date(`${d}T12:00:00Z`)
    .toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' })
    .replace(/ 1 /, ' 1er ');
const parisHour = () => Number(new Date().toLocaleString('fr-FR', { timeZone: 'Europe/Paris', hour: '2-digit', hour12: false }).slice(0, 2));
const pairLink = (pair, action) => `${clientUrl()}/login?onglet=eleves&binome=${pair.id}${action ? `&action=${action}` : ''}`;

// Pairs in progress, with their tutor and student (demonstration left out)
const activePairs = async () => {
  const pairs = await Binomes.findAll({ where: { status: 'actif' }, raw: true });
  const [tutors, students] = await Promise.all([
    Users.findAll({ where: { id: pairs.map((p) => p.tutor_id).filter(Boolean) }, attributes: ['id', 'first_name', 'email', 'email2', 'is_demo'], raw: true }),
    Students.findAll({ where: { id: pairs.map((p) => p.student_id) }, attributes: ['id', 'first_name', 'is_demo'], raw: true }),
  ]);
  const tutorOf = Object.fromEntries(tutors.map((t) => [t.id, t]));
  const studentOf = Object.fromEntries(students.map((s) => [s.id, s]));
  return pairs
    .map((p) => ({ pair: p, tutor: tutorOf[p.tutor_id], student: studentOf[p.student_id] }))
    .filter((x) => x.tutor && x.student && !x.tutor.is_demo && !x.student.is_demo && (x.tutor.email2 || x.tutor.email));
};

// Sessions expected on that day: [{ pair, tutor, student, start, end, remote }]
export const sessionsOn = async (date) => {
  const list = await activePairs();
  if (!list.length) return [];
  const ids = list.map((x) => x.pair.id);
  const [extras, breaks, { off, calendarOk }] = await Promise.all([extrasOf(ids, date, date), breaksOf(ids, date), offDayFinder()]);
  const out = [];
  for (const x of list) {
    const { pair } = x;
    const told = breakOn(breaks[pair.id], date);
    const extra = (extras[pair.id] || []).find((e) => e.date === date);
    if (extra) {
      // Set on purpose for that day: expected whatever the holidays
      if (!told) out.push({ ...x, start: extra.start_time, end: extra.end_time, remote: !!extra.remote });
      continue;
    }
    // School holidays unknown (calendar not loaded): no reminder for the
    // regular slots rather than one during the holidays
    if (pair.flexible_schedule || told || !calendarOk) continue;
    const holiday = off(date);
    if (holiday && (holiday === 'Jour férié' || !pair.during_holidays)) continue;
    for (const s of scheduleOn(pair, date).filter((sl) => sl.day === dayOf(date))) {
      out.push({ ...x, start: s.startTime, end: s.endTime, remote: REMOTE.test(pair.how_location || '') });
    }
  }
  return out;
};

// Already sent (pair, day, kind)
const tableReady = async () =>
  (await q(`select 1 from information_schema.tables where table_name = 'session_reminders'`)).length > 0;
const sentKeys = async (kind, dates) => {
  // Before the migration (simulation only: nothing is sent then)
  if (!(await tableReady())) return new Set();
  const rows = await q('select binome_id, date from session_reminders where kind = :kind and date in (:dates)', { kind, dates });
  return new Set(rows.map((r) => `${r.binome_id}|${String(r.date instanceof Date ? r.date.toISOString() : r.date).slice(0, 10)}`));
};
const markSent = (pairId, date, kind) =>
  q(
    `insert into session_reminders (binome_id, date, kind) values (:pairId, :date, :kind)
     on conflict (binome_id, date, kind) do nothing`,
    { pairId, date, kind }
  );

// ---- The e-mails ----
export const reminderMail = (s, date) => {
  const where = s.remote ? 'à distance' : [s.pair.site, s.pair.how_location].filter(Boolean)[0] || null;
  return {
    to: s.tutor.email2 || s.tutor.email,
    subject: `Rappel : séance avec ${s.student.first_name} demain`,
    html: `<p>Bonjour ${escapeHtml(s.tutor.first_name)},</p>
    <p>Petit rappel : vous avez une séance avec <b>${escapeHtml(s.student.first_name)}</b> demain, <b>${frDay(date)}, de ${escapeHtml(
      s.start
    )} à ${escapeHtml(s.end)}</b>${where ? ` (${escapeHtml(where)})` : ''}.</p>
    <p>Un empêchement ? Dites-le en un clic, l'association sera au courant :</p>
    <p>${emailButton(pairLink(s.pair, 'pas-de-seance'), 'Pas de séance demain')}</p>
    <p>Bonne séance !<br>L'équipe MyCogniverse</p>`,
  };
};
export const planMail = (x, week) => ({
  to: x.tutor.email2 || x.tutor.email,
  subject: `Fixez la séance de la semaine prochaine avec ${x.student.first_name}`,
  html: `<p>Bonjour ${escapeHtml(x.tutor.first_name)},</p>
    <p>Vos séances avec <b>${escapeHtml(x.student.first_name)}</b> n'ont pas de créneau fixe : rien n'est encore prévu pour la semaine du
    <b>${frDay(week.from)} au ${frDay(week.to)}</b>.</p>
    <p>Pouvez-vous fixer la ou les séances de cette semaine-là ? Cela prend une minute, depuis « Mes élèves » :</p>
    <p>${emailButton(pairLink(x.pair), 'Fixer les séances')}</p>
    <p>Pas de séance cette semaine-là ? Dites-le aussi depuis « Mes élèves » (« Pas de séance »).</p>
    <p>Merci pour votre engagement,<br>L'équipe MyCogniverse</p>`,
});

// What would go now (or for that day): { veille: [...], a_fixer: [...] }.
// force: whatever the hour and the weekday (simulation)
export const remindersDue = async ({ today = parisToday(), force = false } = {}) => {
  const out = { veille: [], a_fixer: [] };
  const hourOk = force || parisHour() >= REMINDERS.HOUR;
  if (hourOk) {
    const tomorrow = addDays(today, 1);
    const sessions = await sessionsOn(tomorrow);
    const sent = sessions.length ? await sentKeys('veille', [tomorrow]) : new Set();
    // One e-mail per pair and day (two slots the same day: the first)
    const seen = new Set();
    for (const s of sessions.sort((a, b) => a.start.localeCompare(b.start))) {
      if (seen.has(s.pair.id) || sent.has(`${s.pair.id}|${tomorrow}`)) continue;
      seen.add(s.pair.id);
      out.veille.push({ session: s, date: tomorrow, mail: reminderMail(s, tomorrow) });
    }
  }
  // Thursday to Sunday (a server down on Thursday catches up), from 18:00
  const day = new Date(`${today}T12:00:00Z`).getUTCDay();
  const planDay = force || (hourOk && (day >= REMINDERS.PLAN_DAY || day === 0));
  if (planDay) {
    const list = await activePairs();
    const due = await toPlan(list.map((x) => x.pair));
    if (due.length) {
      const week = due[0].week;
      const sent = await sentKeys('a_fixer', [week.from]);
      for (const { pair } of due) {
        if (sent.has(`${pair.id}|${week.from}`)) continue;
        const x = list.find((l) => l.pair.id === pair.id);
        out.a_fixer.push({ pair: x.pair, week, mail: planMail(x, week) });
      }
    }
  }
  return out;
};

export const sendReminders = async () => {
  // Nothing goes until each reminder can be marked as sent (else it would
  // go again every half hour)
  if (!(await tableReady())) return 0;
  const due = await remindersDue();
  let n = 0;
  for (const r of due.veille) {
    await sendEmail(r.mail.to, r.mail.subject, r.mail.html);
    await markSent(r.session.pair.id, r.date, 'veille');
    n += 1;
  }
  for (const r of due.a_fixer) {
    await sendEmail(r.mail.to, r.mail.subject, r.mail.html);
    await markSent(r.pair.id, r.week.from, 'a_fixer');
    n += 1;
  }
  return n;
};

// Checked every 30 minutes (first run 3 minutes after start)
export const scheduleSessionReminders = () => {
  const run = () =>
    sendReminders()
      .then((n) => n && console.log(`Session reminders sent: ${n}`))
      .catch((err) => {
        // Table not created yet: nothing sent, nothing marked
        if (err.original?.code === '42P01') return;
        console.log('Session reminders failed:', err.message);
      });
  setTimeout(run, 3 * 60 * 1000);
  setInterval(run, 30 * 60 * 1000);
};
