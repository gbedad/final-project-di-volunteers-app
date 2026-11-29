// Progress of a student (student's page, team only): what happened since
// the first pair, from what is recorded (sessions and their reports,
// absences, cancellations, "Pas de séance", incidents, tutors). Nothing
// new is asked of the tutors.
import db from '../config/database.js';
import { incidentsOf } from './incidents.js';
import { BREAK_REASONS } from './pairBreaks.js';
import { slotOn } from './pairSchedule.js';
import { parisDate, parisToday } from './schoolCalendar.js';

const q = async (sql, replacements = {}) => (await db.query(sql, { replacements, logging: false }))[0];
const day = (v) => (!v ? null : v instanceof Date ? parisDate(v) : String(v).slice(0, 10));
const name = (first, last) => [first, last].filter(Boolean).join(' ') || null;
const minutesOf = (hhmm) => {
  const [h, m] = String(hhmm || '').split(':').map(Number);
  return Number.isFinite(h) ? h * 60 + (m || 0) : null;
};
const SOURCES = { app: 'application', jotform: 'Jotform', zoom: 'Zoom', equipe: 'équipe', borne: 'borne' };
// Pairs that really existed (a proposal declined is not part of the story)
const PAIR_STATUSES = ['actif', 'en pause', 'terminé'];

export const studentProgress = async (studentId) => {
  const pairs = await q(
    `select b.*, u.first_name as t_first, u.last_name as t_last
       from binomes b left join users u on u.id = b.tutor_id
      where b.student_id = :studentId and b.status in (:statuses)
      order by coalesce(b.start_date, b.responded_at::date, b.proposed_at::date)`,
    { studentId, statuses: PAIR_STATUSES }
  );
  const ids = pairs.map((p) => p.id);
  const pairOf = Object.fromEntries(pairs.map((p) => [p.id, p]));
  const sessions = ids.length
    ? await q(
        `select id, binome_id, date, attendance, late, cancelled_by, duration_minutes, source, zoom_key, jotform_id,
                work, remark, progress
           from seances where binome_id in (:ids) order by date, id`,
        { ids }
      )
    : [];
  const breaks = ids.length
    ? await q('select * from pair_breaks where binome_id in (:ids) order by date_from', { ids })
    : [];
  const incidents = await incidentsOf(studentId);
  const today = parisToday();

  // ---- Events, newest first ----
  const tutorOf = (pairId) => name(pairOf[pairId]?.t_first, pairOf[pairId]?.t_last);
  const events = [];
  for (const p of pairs) {
    const start = day(p.start_date || p.responded_at || p.proposed_at);
    if (start) {
      events.push({
        id: `start-${p.id}`,
        date: start,
        kind: 'pair_start',
        tutor: tutorOf(p.id),
        subjects: p.subjects || [],
      });
    }
    if (p.status === 'terminé' && p.ended_at) {
      events.push({ id: `end-${p.id}`, date: day(p.ended_at), kind: 'pair_end', tutor: tutorOf(p.id), reason: p.end_reason || null });
    }
  }
  let minutes = 0;
  for (const s of sessions) {
    const date = day(s.date);
    let duration = s.duration_minutes > 0 ? s.duration_minutes : null;
    if (!duration && s.attendance === 'présent') {
      const slot = slotOn(pairOf[s.binome_id], date);
      const m = slot ? minutesOf(slot.endTime) - minutesOf(slot.startTime) : 0;
      duration = m > 0 ? m : null;
    }
    if (s.attendance === 'présent') minutes += duration || 0;
    events.push({
      id: `s-${s.id}`,
      date,
      kind: 'session',
      attendance: s.attendance,
      late: !!s.late,
      cancelled_by: s.cancelled_by || null,
      duration,
      tutor: tutorOf(s.binome_id),
      via: s.zoom_key ? 'Zoom' : SOURCES[s.source] || s.source,
      work: s.work || null,
      remark: s.remark || null,
      progress: s.progress || null,
    });
  }
  for (const b of breaks) {
    events.push({
      id: `b-${b.id}`,
      date: day(b.date_from),
      to: day(b.date_to),
      kind: 'break',
      reason: BREAK_REASONS[b.reason] || b.reason,
      note: b.note || null,
      tutor: tutorOf(b.binome_id),
      upcoming: day(b.date_from) > today,
    });
  }
  for (const i of incidents) {
    events.push({ id: `i-${i.id}`, date: i.date, kind: 'incident', type: i.type_label, note: i.note, resolved: !!i.resolved_at });
  }
  // Same day: the pair first, then the session, then the rest
  const order = { pair_start: 0, session: 1, break: 2, incident: 3, pair_end: 4 };
  events.sort((a, b) => (a.date === b.date ? order[b.kind] - order[a.kind] : a.date < b.date ? 1 : -1));

  // ---- Figures ----
  const held = sessions.filter((s) => s.attendance === 'présent');
  const absent = sessions.filter((s) => s.attendance === 'absent');
  const cancelled = sessions.filter((s) => s.attendance === 'annulé');
  const reports = sessions.filter((s) => s.work || s.remark || s.progress);
  // Months from the first session (or the first pair) to now
  const firstDay = [sessions[0] && day(sessions[0].date), ...events.filter((e) => e.kind === 'pair_start').map((e) => e.date)]
    .filter(Boolean)
    .sort()[0];
  const months = [];
  if (firstDay) {
    for (let m = firstDay.slice(0, 7); m <= today.slice(0, 7); ) {
      const of = (list) => list.filter((s) => day(s.date).startsWith(m)).length;
      months.push({ month: m, held: of(held), absent: of(absent), cancelled: of(cancelled) });
      const [y, mm] = m.split('-').map(Number);
      m = mm === 12 ? `${y + 1}-01` : `${y}-${String(mm + 1).padStart(2, '0')}`;
    }
  }
  return {
    figures: {
      held: held.length,
      minutes,
      absent: absent.length,
      cancelled: cancelled.length,
      cancelled_by_student: cancelled.filter((s) => s.cancelled_by === 'eleve').length,
      cancelled_by_tutor: cancelled.filter((s) => s.cancelled_by === 'tuteur').length,
      late: sessions.filter((s) => s.late).length,
      // Present out of the sessions due (held or student absent)
      attendance_rate: held.length + absent.length ? Math.round((100 * held.length) / (held.length + absent.length)) : null,
      reports: reports.length,
      tutors: new Set(pairs.map((p) => p.tutor_id).filter(Boolean)).size,
      first_day: firstDay || null,
    },
    months: months.slice(-12),
    // The tutor's mark (1 to 5) over time
    progress: sessions.filter((s) => s.progress).map((s) => ({ date: day(s.date), value: s.progress })),
    events,
  };
};
