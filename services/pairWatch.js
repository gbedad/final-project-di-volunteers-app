// "Binômes à surveiller" (page "À traiter"): signals of the pairs in
// progress, for the team only. Nothing is sent to the tutors: the team
// decides whether to write (draft opened in its own mailbox).
// Follow-up of each pair by the team: "pris en charge" (with a note), "en
// attente" until a day, "reouvert" (table pair_watch_actions, history kept).
import { Op } from 'sequelize';
import db from '../config/database.js';
import Binomes from '../models/binomes.model.js';
import Seances from '../models/seances.model.js';
import Users from '../models/users.model.js';
import Students from '../models/students/students.model.js';
import { pairStats } from './followUp.js';
import { sessionLog } from './sessionLog.js';
import { addDays, parisDate, parisToday } from './schoolCalendar.js';
import { breaksOf } from './pairBreaks.js';

// Thresholds (days, counts)
export const WATCH = {
  // No session held for that long, with at least 2 slots due since
  INACTIVE_DAYS: 21,
  // Accepted that long ago, no session held yet
  START_DAYS: 15,
  // Slots with nothing recorded, over that many days
  MISSED_DAYS: 28,
  MISSED: 2,
  // Sessions cancelled (by the student or the tutor)
  CANCEL_DAYS: 30,
  CANCELS: 3,
  // Sessions held shorter than this part of the slot
  SHORT_RATIO: 0.75,
  SHORT_DAYS: 30,
  SHORTS: 3,
  // The last reports, all shorter than this (characters)
  THIN_CHARS: 40,
  THINS: 3,
  // Slot changes over that many days
  UNSTABLE_DAYS: 90,
  UNSTABLE: 2,
  // Sessions said in advance not to take place ("Pas de séance", holidays
  // aside), from a month ago to a month ahead
  TOLD_DAYS: 30,
  TOLD: 3,
  // A tutor with this many pairs to watch
  TUTOR_PAIRS: 2,
  // "Pris en charge": back in the list after this, or at once when a new
  // kind of signal shows
  HANDLED_DAYS: 30,
};
// One of these, or two signals or more: "À agir" (else "Vigilance")
const GRAVE = new Set(['inactive', 'slow_start', 'absences']);
// Shown with the others, but not enough to list a pair nor counted for its
// level: reports are seldom written (block "Comptes-rendus en retard")
const MINOR = new Set(['no_report', 'tutor']);
const major = (signals) => signals.filter((s) => !MINOR.has(s.type));
export const WATCH_ACTIONS = {
  pris_en_charge: 'Pris en charge',
  en_attente: 'En attente',
  reouvert: 'Suivi repris',
};
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY = 86400000;
const day = (v) => (!v ? null : v instanceof Date ? parisDate(v) : String(v).slice(0, 10));
const between = (from, to) => Math.round((new Date(`${to}T12:00:00Z`) - new Date(`${from}T12:00:00Z`)) / DAY);
const name = (p) => (p ? `${p.first_name || ''} ${p.last_name || ''}`.trim() : '—');
const minutes = (hhmm) => {
  const [h, m] = String(hhmm || '').split(':').map(Number);
  return Number.isFinite(h) ? h * 60 + (m || 0) : null;
};
const plural = (n, one, many = `${one}s`) => `${n} ${n > 1 ? many : one}`;
const textOf = (s) => `${s.work || ''} ${s.remark || ''}`.trim();
const started = (p) => day(p.start_date || p.responded_at || p.proposed_at);

// Signals of one pair. sessions: all its sessions; rows: its rows of the
// sessions log (recorded and expected) of the last 60 days
export const pairSignals = (pair, sessions, rows, breaks, today) => {
  const out = [];
  const add = (type, label) => out.push({ type, label });
  const ago = (d) => between(d, today);
  const held = sessions.filter((s) => s.attendance === 'présent').sort((a, b) => day(a.date).localeCompare(day(b.date)));
  const lastHeld = held.length ? day(held[held.length - 1].date) : null;
  const begin = started(pair);

  // Inactive, or never started
  let quiet = false;
  if (!lastHeld) {
    if (begin && ago(begin) > WATCH.START_DAYS) {
      add('slow_start', `Aucune séance faite depuis l'acceptation (${ago(begin)} jours)`);
      quiet = true;
    }
  } else if (ago(lastHeld) > WATCH.INACTIVE_DAYS) {
    const due = rows.filter(
      (r) => r.date > lastHeld && !r.today && (r.kind === 'attendue' || (r.kind === 'session' && r.attendance !== 'présent'))
    ).length;
    if (due >= 2) {
      add('inactive', `Aucune séance faite depuis ${ago(lastHeld)} jours`);
      quiet = true;
    }
  }
  // Slots with nothing recorded (not repeated when already inactive)
  const missed = rows.filter((r) => r.kind === 'attendue' && !r.today && ago(r.date) <= WATCH.MISSED_DAYS).length;
  if (!quiet && missed >= WATCH.MISSED) {
    add('missed', `${plural(missed, 'créneau', 'créneaux')} sans rien d'enregistré en 4 semaines`);
  }
  // Cancellations
  const cancelled = sessions.filter((s) => s.attendance === 'annulé' && ago(day(s.date)) <= WATCH.CANCEL_DAYS);
  if (cancelled.length >= WATCH.CANCELS) {
    const by = (who) => cancelled.filter((s) => s.cancelled_by === who).length;
    const detail = [by('eleve') && `${by('eleve')} par l'élève`, by('tuteur') && `${by('tuteur')} par le tuteur`]
      .filter(Boolean)
      .join(', ');
    add('cancels', `${cancelled.length} annulations en ${WATCH.CANCEL_DAYS} jours${detail ? ` (${detail})` : ''}`);
  }
  // Alerts of the "Binômes" page (absences, late arrivals, progress, reports)
  for (const a of pairStats(pair, sessions).alerts) {
    if (['absences', 'lateness', 'progress_down', 'no_report'].includes(a.type)) add(a.type, a.label);
  }
  // Sessions shorter than the slot (no slot for a pair without weekly slot)
  const short = rows.filter((r) => {
    if (pair.flexible_schedule) return false;
    if (r.kind !== 'session' || r.attendance !== 'présent' || ago(r.date) > WATCH.SHORT_DAYS) return false;
    const planned = r.slot && minutes(r.slot.endTime) - minutes(r.slot.startTime);
    return planned > 0 && r.duration_minutes > 0 && r.duration_minutes < planned * WATCH.SHORT_RATIO;
  }).length;
  if (short >= WATCH.SHORTS) add('short', `${short} séances écourtées en ${WATCH.SHORT_DAYS} jours`);
  // Very short reports (sessions signed on Jotform left aside: no report there)
  const lastOnes = held.slice(-WATCH.THINS);
  if (
    lastOnes.length === WATCH.THINS &&
    lastOnes.every((s) => !s.jotform_id && s.source !== 'jotform') &&
    lastOnes.some((s) => textOf(s)) &&
    lastOnes.every((s) => textOf(s).length < WATCH.THIN_CHARS)
  ) {
    add('thin', `Comptes-rendus très courts sur les ${WATCH.THINS} dernières séances`);
  }
  // Slot changes (not for a pair without weekly slot: its sessions are
  // fixed week by week, and going over to that is not a change of slot)
  const since = addDays(today, -WATCH.UNSTABLE_DAYS);
  const changes = (pair.schedule_history || []).filter(
    (h) => h.since && h.since >= since && h.since <= today && (h.schedule || []).length
  ).length;
  if (!pair.flexible_schedule && changes >= WATCH.UNSTABLE) add('unstable', `${changes} changements de créneau en 3 mois`);
  // "Pas de séance" said in advance: one break a day, often several weeks
  const from = addDays(today, -WATCH.TOLD_DAYS);
  const to = addDays(today, WATCH.TOLD_DAYS);
  const told = (breaks || []).filter((b) => b.reason !== 'vacances' && b.to >= from && b.from <= to);
  if (told.length >= WATCH.TOLD) {
    const ahead = told.filter((b) => b.from > today).length;
    const who = (r) => told.filter((b) => b.reason === r).length;
    const t = who('tuteur');
    const e = who('eleve');
    const why = t && e ? `tuteur : ${t}, élève : ${e}` : t === told.length ? 'tuteur indisponible' : e === told.length ? 'élève indisponible' : '';
    add('told', `${told.length} « Pas de séance » annoncés${ahead ? `, dont ${ahead} à venir` : ''}${why ? ` (${why})` : ''}`);
  }
  return out;
};

const levelOf = (signals) => (signals.some((s) => GRAVE.has(s.type)) || major(signals).length >= 2 ? 'agir' : 'vigilance');

// Actions of the team ({ pairId: [action, newest first] }); null when the
// table does not exist yet (migration not applied)
const actionsOf = async (pairIds) => {
  if (!pairIds.length) return {};
  try {
    const [rows] = await db.query(
      `select a.*, u.first_name, u.last_name from pair_watch_actions a left join users u on u.id = a.created_by
        where a.binome_id in (:ids) order by a.created_at desc, a.id desc`,
      { replacements: { ids: pairIds }, logging: false }
    );
    const out = {};
    for (const a of rows) {
      (out[a.binome_id] = out[a.binome_id] || []).push({
        id: a.id,
        action: a.action,
        action_label: WATCH_ACTIONS[a.action] || a.action,
        note: a.note || null,
        until: day(a.until),
        signals: a.signals || [],
        by: name(a),
        at: a.created_at,
      });
    }
    return out;
  } catch (err) {
    if (err.original?.code === '42P01') return null;
    throw err;
  }
};

// Pairs in progress with signals: { ready, waiting, items } (items: those
// to look at first, "À agir" before "Vigilance", then those taken in charge)
export const pairWatch = async () => {
  const today = parisToday();
  const pairs = await Binomes.findAll({ where: { status: 'actif' }, raw: true });
  const [students, tutors] = await Promise.all([
    Students.findAll({ where: { id: pairs.map((p) => p.student_id) }, attributes: ['id', 'first_name', 'last_name', 'is_demo'], raw: true }),
    Users.findAll({
      where: { id: pairs.map((p) => p.tutor_id).filter(Boolean) },
      attributes: ['id', 'first_name', 'last_name', 'email', 'email2', 'phone', 'is_demo'],
      raw: true,
    }),
  ]);
  const studentOf = Object.fromEntries(students.map((s) => [s.id, s]));
  const tutorOf = Object.fromEntries(tutors.map((t) => [t.id, t]));
  const real = pairs.filter((p) => studentOf[p.student_id] && !studentOf[p.student_id].is_demo && !tutorOf[p.tutor_id]?.is_demo);
  if (!real.length) return { ready: true, waiting: 0, items: [] };
  const ids = real.map((p) => p.id);
  const sessions = await Seances.findAll({
    where: { binome_id: { [Op.in]: ids } },
    attributes: ['binome_id', 'date', 'attendance', 'cancelled_by', 'late', 'progress', 'duration_minutes', 'work', 'remark', 'source', 'jotform_id'],
    raw: true,
  });
  const log = await sessionLog(addDays(today, -60), today);
  const breaks = await breaksOf(ids, addDays(today, -WATCH.UNSTABLE_DAYS));

  let watched = real
    .map((pair) => ({
      pair,
      signals: pairSignals(
        pair,
        sessions.filter((s) => s.binome_id === pair.id),
        log.rows.filter((r) => r.binome_id === pair.id),
        breaks[pair.id],
        today
      ),
    }))
    .filter((w) => major(w.signals).length);
  // Tutors with several pairs to watch
  const perTutor = {};
  for (const w of watched) perTutor[w.pair.tutor_id] = (perTutor[w.pair.tutor_id] || 0) + 1;
  for (const w of watched) {
    const n = perTutor[w.pair.tutor_id];
    if (w.pair.tutor_id && n >= WATCH.TUTOR_PAIRS) w.signals.push({ type: 'tutor', label: `Le tuteur a ${n} binômes à surveiller` });
  }

  const actions = await actionsOf(watched.map((w) => w.pair.id));
  let waiting = 0;
  watched = watched
    .map((w) => {
      const history = actions?.[w.pair.id] || [];
      const last = history[0];
      let state = 'ouvert';
      if (last?.action === 'en_attente' && last.until && last.until >= today) state = 'en_attente';
      if (last?.action === 'pris_en_charge') {
        const fresh = between(day(last.at), today) <= WATCH.HANDLED_DAYS;
        const known = new Set(last.signals);
        if (fresh && w.signals.every((s) => known.has(s.type))) state = 'pris_en_charge';
      }
      const tutor = tutorOf[w.pair.tutor_id];
      const student = studentOf[w.pair.student_id];
      return {
        id: w.pair.id,
        pair_id: w.pair.id,
        label: `${name(student)} · ${name(tutor)}`,
        level: levelOf(w.signals),
        signals: w.signals,
        detail: w.signals.map((s) => s.label).join(' · '),
        state,
        student: { id: student.id, first_name: student.first_name },
        tutor: tutor
          ? { id: tutor.id, first_name: tutor.first_name, last_name: tutor.last_name, email: tutor.email2 || tutor.email, phone: tutor.phone || null }
          : null,
        history,
        link: { path: '/binomes', pairId: w.pair.id },
      };
    })
    .filter((w) => {
      if (w.state !== 'en_attente') return true;
      waiting += 1;
      return false;
    });
  const rank = (w) => (w.state === 'pris_en_charge' ? 2 : w.level === 'agir' ? 0 : 1);
  watched.sort((a, b) => rank(a) - rank(b) || b.signals.length - a.signals.length || a.label.localeCompare(b.label));
  return { ready: actions !== null, waiting, items: watched };
};

// Body: { action, note, until }; error: a message for the user
export const addWatchAction = async (pairId, body, userId) => {
  const action = String(body.action || '');
  if (!WATCH_ACTIONS[action]) return { error: 'Action inconnue' };
  const note = String(body.note || '').trim().slice(0, 1000) || null;
  let until = null;
  if (action === 'en_attente') {
    until = String(body.until || '');
    if (!DAY_RE.test(until) || until < parisToday()) return { error: 'Choisissez une date à venir' };
  }
  const pair = await Binomes.findByPk(pairId, { raw: true });
  if (!pair) return { error: 'Binôme introuvable' };
  // The signals of the moment: a new kind of signal brings the pair back
  let signals = [];
  if (action === 'pris_en_charge') {
    const { items } = await pairWatch();
    signals = (items.find((i) => i.pair_id === pair.id)?.signals || []).map((s) => s.type);
  }
  await db.query(
    `insert into pair_watch_actions (binome_id, action, note, until, signals, created_by)
     values (:pairId, :action, :note, :until, :signals, :userId)`,
    { replacements: { pairId: pair.id, action, note, until, signals: `{${signals.join(',')}}`, userId }, logging: false }
  );
  return { ok: true };
};
