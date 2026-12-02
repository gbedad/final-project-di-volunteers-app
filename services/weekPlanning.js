// Planning of the sessions of one week (page "Binômes", tab "Planning"): for
// each active pair, its slots of the seven days from a Monday on, with the
// school and public holidays, the breaks and the exceptional sessions taken
// into account. Nothing is recorded here: these are the expected sessions.
import Binomes from '../models/binomes.model.js';
import Students from '../models/students/students.model.js';
import Users from '../models/users.model.js';
import { scheduleOn, dayOf } from './pairSchedule.js';
import { addDays, offDayFinder, parisToday, weekOf } from './schoolCalendar.js';
import { breaksOf, breakOn } from './pairBreaks.js';
import { extrasOf, extraOn } from './extraSessions.js';
import { activeRooms, allRooms, roomIndex, suggestionIndex, markRoomConflicts } from './rooms.js';
import Seances from '../models/seances.model.js';
import { Op } from 'sequelize';

// Status of a past session: held (present), absent (absent or cancelled), or
// missing (nothing recorded). Null for the future and for pauses.
const STATUS = { held: 'held', absent: 'absent', missing: 'missing' };

// Sessions recorded for the pairs in the week: { 'binome|date': [record] }
const recordedOf = async (ids, from, to) => {
  const out = {};
  if (!ids.length) return out;
  const rows = await Seances.findAll({
    where: { binome_id: ids, date: { [Op.between]: [from, to] } },
    attributes: ['binome_id', 'date', 'attendance', 'extra_id'],
    raw: true,
  });
  for (const s of rows) {
    const key = `${s.binome_id}|${String(s.date).slice(0, 10)}`;
    (out[key] = out[key] || []).push(s);
  }
  return out;
};

const REMOTE = /^\s*(à|a) distance\s*$/i;
const isRemote = (pair) => REMOTE.test(pair.how_location || '');

// Student as shown to the team and to tutors: first name and initial
const studentLabel = (s) => (s ? `${s.first_name} ${(s.last_name || '').charAt(0).toUpperCase()}.`.trim() : '');
const tutorLabel = (u) => (u ? `${u.first_name} ${u.last_name}` : '');

// "Nouveau créneau depuis le …" when the pair's current slots start within
// the week and the day is on or after that start
const newSlotSince = (pair, from, to, date) => {
  const history = [...(pair.schedule_history || [])].filter((h) => h.since).sort((a, b) => a.since.localeCompare(b.since));
  const latest = history.at(-1);
  if (!latest || latest.since < from || latest.since > to || date < latest.since) return null;
  return `Nouveau créneau depuis le ${latest.since.split('-').reverse().join('/')}`;
};

// The Monday of the next week (from today in Paris), or of the week of `from`
export const defaultWeekStart = () => addDays(weekOf(parisToday()), 7);

// from: a Monday (YYYY-MM-DD). Returns { from, to, days: [{ date, day, off, rows }] }
export const weekPlanning = async (from) => {
  const dates = Array.from({ length: 7 }, (_, i) => addDays(from, i));
  const to = dates[6];

  const pairs = await Binomes.findAll({ where: { status: 'actif' }, raw: true });
  const ids = pairs.map((p) => p.id);
  const students = await Students.findAll({
    where: { id: [...new Set(pairs.map((p) => p.student_id))] },
    attributes: ['id', 'first_name', 'last_name', 'is_demo'],
    raw: true,
  });
  const tutors = await Users.findAll({
    where: { id: [...new Set(pairs.map((p) => p.tutor_id).filter(Boolean))] },
    attributes: ['id', 'first_name', 'last_name', 'is_demo'],
    raw: true,
  });
  const { off } = await offDayFinder();
  const recorded = await recordedOf(ids, from, to);
  const today = parisToday();
  const breaks = await breaksOf(ids, from);
  const extras = await extrasOf(ids, from, to);
  // Room of each session of the week, and the rooms to choose from
  const rooms = await roomIndex(ids, from, to);
  // Suggestion for a session without a room: the room of the week before
  const suggested = await suggestionIndex(ids, from, to);
  const roomChoices = await activeRooms();
  const activeIds = new Set(roomChoices.map((r) => r.id));
  // Capacity and alert threshold of every room (also the inactive ones)
  const roomInfo = Object.fromEntries((await allRooms()).map((r) => [r.id, r]));

  const days = dates.map((date) => ({ date, day: dayOf(date), off: off(date), rows: [] }));

  for (const pair of pairs) {
    const student = students.find((x) => x.id === pair.student_id) || null;
    const tutor = tutors.find((x) => x.id === pair.tutor_id) || null;
    const isDemo = !!(student?.is_demo || tutor?.is_demo);
    // Demonstration pairs are not planned
    if (isDemo) continue;
    const base = {
      binome_id: pair.id,
      student: studentLabel(student),
      tutor: tutorLabel(tutor),
      subjects: pair.subjects || [],
      is_demo: isDemo,
      // A tutor's slot change waiting for the team
      pending_change: pair.schedule_request ? pair.schedule_request.schedule || null : null,
    };

    for (const d of days) {
      const exceptional = extraOn(extras[pair.id], d.date);
      // A replacement session takes the place of the regular one of its day
      const replaced = exceptional && exceptional.kind === 'remplacement' && exceptional.replaces_date === d.date;
      const regular = scheduleOn(pair, d.date).filter((s) => s.day === d.day);
      const holiday = d.off;
      const skipped = holiday && (holiday === 'Jour férié' || !pair.during_holidays);

      if (regular.length && !replaced) {
        if (skipped) {
          // Nothing expected on a holiday the pair does not go on in
        } else if (breakOn(breaks[pair.id], d.date)) {
          const b = breakOn(breaks[pair.id], d.date);
          d.rows.push({
            ...base,
            kind: 'pause',
            start: regular[0].startTime,
            end: regular[0].endTime,
            remote: isRemote(pair),
            remark: `En pause : ${b.reason_label}`,
          });
        } else {
          d.rows.push({
            ...base,
            kind: 'regular',
            start: regular[0].startTime,
            end: regular[0].endTime,
            remote: isRemote(pair),
            place: pair.site || pair.how_location || '',
            remark: [
              base.pending_change ? 'Changement de créneau demandé, pas encore appliqué' : null,
              // A slot that starts within this week: say so from its first day on
              newSlotSince(pair, from, to, d.date),
            ]
              .filter(Boolean)
              .join(' · '),
          });
        }
      }

      if (exceptional) {
        d.rows.push({
          ...base,
          kind: exceptional.kind === 'remplacement' ? 'remplacement' : 'supplementaire',
          start: exceptional.start_time,
          end: exceptional.end_time,
          remote: exceptional.remote,
          place: exceptional.remote ? 'À distance' : pair.site || pair.how_location || '',
          remark: exceptional.kind === 'remplacement' ? `Remplace la séance du ${d.date}` : exceptional.note || 'Séance exceptionnelle',
        });
      }
    }
  }

  for (const d of days) {
    // Room of each session; a session without one is flagged (not for pauses
    // or remote sessions)
    d.rows = d.rows.map((r) => {
      const key = `${r.binome_id}|${d.date}|${r.start}`;
      const room = rooms[key] || null;
      const needsRoom = !r.remote && r.kind !== 'pause' && !room;
      // Only an active room is proposed
      const sugg = needsRoom ? suggested[key] : null;
      const proposal = sugg && activeIds.has(sugg.room_id) ? sugg : null;
      return {
        ...r,
        date: d.date,
        room_id: room?.room_id ?? null,
        room_label: room?.room_label ?? null,
        needs_room: needsRoom,
        suggested_room_id: proposal?.room_id ?? null,
        suggested_room_label: proposal?.room_label ?? null,
      };
    });
    // Past days: each expected session gets the status of its record. A regular
    // session takes a record without extra_id, an exceptional one a record with it.
    d.rows.forEach((r) => (r.status = null));
    if (d.date < today) {
      for (const pairId of new Set(d.rows.filter((r) => r.kind !== 'pause').map((r) => r.binome_id))) {
        const own = d.rows.filter((r) => r.binome_id === pairId && r.kind !== 'pause');
        const list = recorded[`${pairId}|${d.date}`] || [];
        const pools = { regular: list.filter((s) => s.extra_id == null), extra: list.filter((s) => s.extra_id != null) };
        for (const r of own) {
          const pool = r.kind === 'regular' ? pools.regular : pools.extra;
          // A single session of the pair may take a record of either kind
          const rec = pool.shift() ?? (own.length === 1 ? (pools.regular.shift() ?? pools.extra.shift()) : undefined);
          r.status = !rec ? STATUS.missing : rec.attendance === 'présent' ? STATUS.held : STATUS.absent;
        }
      }
    }
    d.rows.sort((a, b) => String(a.start).localeCompare(String(b.start)) || a.student.localeCompare(b.student));
    markRoomConflicts(d.rows, (id) => roomInfo[id]);
  }

  return { from, to, days, rooms: roomChoices, total: days.reduce((n, d) => n + d.rows.length, 0) };
};

export default weekPlanning;
