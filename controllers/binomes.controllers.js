// Tutor / student pairs: the team proposes, the tutor accepts or declines,
// the team pauses or ends the pair
import { Op } from 'sequelize';
import Binomes from '../models/binomes.model.js';
import Users from '../models/users.model.js';
import Students from '../models/students/students.model.js';
import { findTutors, OPEN_PAIR_STATUSES } from '../services/matching.js';
import { isTutor } from '../services/engagements.js';
import Seances from '../models/seances.model.js';
import { fileUrl } from '../config/aws.config.js';
import { writeObject } from '../services/conventionSigning.js';
import { pairStats, ATTENDANCES, CANCELLED_BY } from '../services/followUp.js';
import { MANAGER_ROLES } from '../middlewares/authAdmin.js';
import { sessionLog, parisToday } from '../services/sessionLog.js';
import { slotOn as slotOnDate, withNewSchedule } from '../services/pairSchedule.js';
import { syncTutorActive } from '../services/tutorActivity.js';
import { breaksOf } from '../services/pairBreaks.js';
import { roomsOf } from '../services/rooms.js';
import { addDays } from '../services/schoolCalendar.js';
import { addExtra, extraMinutes, extraOn, extrasOf } from '../services/extraSessions.js';
import {
  notifyPairProposed,
  notifyPairAnswered,
  notifyLateArrival,
} from '../services/binomesMail.js';

const me = (req) => Number(req.user.userid ?? req.user.userId);
const TUTOR_FIELDS = ['id', 'first_name', 'last_name', 'email', 'email2', 'phone', 'engagements', 'engagements_wished'];

// Student status follows the pairs: an active pair means "Binôme en cours";
// when none is left the student is waiting for a tutor again
const syncStudentStatus = async (studentId) => {
  const student = await Students.findByPk(studentId, {
    attributes: ['id', 'status'],
  });
  if (!student) return;
  const active = await Binomes.count({
    where: { student_id: studentId, status: 'actif' },
  });
  if (active && student.status !== 'Binôme en cours') {
    await student.update({ status: 'Binôme en cours' });
  } else if (!active && student.status === 'Binôme en cours') {
    await student.update({ status: 'En attente de tuteur' });
  }
};

// Reports of several pairs, grouped by pair
// The session a sign-in or a report is for, on a day. Its exceptional
// session when named (extra_id), else: the replacement of the slot, the
// slot, or the session in addition. null = the regular session of the slot.
export const targetOf = (pair, date, dayExtras, extraId) => {
  if (extraId) {
    const named = dayExtras.find((e) => e.id === Number(extraId));
    return named ? { extra: named } : { error: 'Cette séance exceptionnelle n’existe pas ce jour-là' };
  }
  const moved = dayExtras.find((e) => e.kind === 'remplacement');
  if (moved) return { extra: moved };
  if (slotOnDate(pair, date)) return { extra: null };
  return { extra: dayExtras.find((e) => e.kind === 'supplementaire') || null };
};
// Rows of the same session on that day: its exceptional session (or none).
// When it is the only session of the day, every row of that day is its own
// (rows written before the extra_id column)
const sameSession = (pair, date, extra) => {
  if (extra && (extra.kind === 'remplacement' || !slotOnDate(pair, date))) return {};
  return extra ? { extra_id: extra.id } : { extra_id: null };
};

const sessionsByPair = async (pairIds) => {
  const sessions = pairIds.length
    ? await Seances.findAll({
        where: { binome_id: { [Op.in]: pairIds } },
        order: [['date', 'DESC'], ['id', 'DESC']],
        raw: true,
      })
    : [];
  // Exceptional session of that day (badge "Supplémentaire", "Remplacement")
  const extras = sessions.length ? await extrasOf([...new Set(sessions.map((s) => s.binome_id))]) : {};
  const groups = {};
  for (const session of sessions) {
    const extra = session.extra_id
      ? (extras[session.binome_id] || []).find((e) => e.id === session.extra_id) || null
      : null;
    (groups[session.binome_id] = groups[session.binome_id] || []).push({ ...session, extra_kind: extra?.kind || null });
  }
  return groups;
};

// ---- Team ----

// Every pair with its student, tutor, figures and alerts (page "Binômes")
export const listPairs = async (req, res) => {
  try {
    const pairs = await Binomes.findAll({ order: [['proposed_at', 'DESC']], raw: true });
    const students = await Students.findAll({
      where: { id: [...new Set(pairs.map((p) => p.student_id))] },
      attributes: ['id', 'first_name', 'last_name', 'level', 'is_demo'],
      raw: true,
    });
    const tutors = await Users.findAll({
      where: { id: [...new Set(pairs.map((p) => p.tutor_id).filter(Boolean))] },
      attributes: ['id', 'first_name', 'last_name', 'is_demo'],
      raw: true,
    });
    const sessions = await sessionsByPair(pairs.map((p) => p.id));
    res.json(
      pairs.map((p) => ({
        ...p,
        student: students.find((x) => x.id === p.student_id) || null,
        tutor: tutors.find((x) => x.id === p.tutor_id) || null,
        stats: pairStats(p, sessions[p.id] || []),
      }))
    );
  } catch (err) {
    console.log(err);
    res.status(500).json({ error: 'Could not list the pairs' });
  }
};

// Sessions log: ?from=YYYY-MM-DD&to=YYYY-MM-DD (default: current month)
export const listSessionLog = async (req, res) => {
  const valid = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v || '');
  const today = parisToday();
  const from = valid(req.query.from) ? req.query.from : `${today.slice(0, 7)}-01`;
  const to = valid(req.query.to) ? req.query.to : today;
  if (from > to) return res.status(400).json({ error: 'Période invalide' });
  try {
    res.json(await sessionLog(from, to));
  } catch (err) {
    console.log(err);
    res.status(500).json({ error: "Le journal des séances n'a pas pu être chargé" });
  }
};

export const pairSessions = async (req, res) => {
  try {
    const pair = await Binomes.findByPk(req.params.id, { raw: true });
    if (!pair) return res.status(404).json({ error: 'Binôme introuvable' });
    const sessions = (await sessionsByPair([pair.id]))[pair.id] || [];
    res.json({ sessions, stats: pairStats(pair, sessions) });
  } catch (err) {
    console.log(err);
    res.status(500).json({ error: 'Could not list the reports' });
  }
};

export const getMatches = async (req, res) => {
  try {
    const student = await Students.findByPk(req.params.id);
    if (!student) return res.status(404).json({ error: 'Élève introuvable' });
    res.json(
      await findTutors(student.toJSON(), {
        // '1' / '0'; not given: demo tutors only for a demo student
        demo: req.query.demo === undefined ? undefined : req.query.demo === '1',
      })
    );
  } catch (err) {
    console.log(err);
    res.status(500).json({ error: 'Could not find tutors' });
  }
};

export const listStudentPairs = async (req, res) => {
  try {
    const pairs = await Binomes.findAll({
      where: { student_id: req.params.id },
      order: [['proposed_at', 'DESC']],
      raw: true,
    });
    const tutors = await Users.findAll({
      where: { id: pairs.map((p) => p.tutor_id).filter(Boolean) },
      attributes: TUTOR_FIELDS,
      raw: true,
    });
    const sessions = await sessionsByPair(pairs.map((p) => p.id));
    res.json(
      pairs.map((p) => ({
        ...p,
        tutor: tutors.find((t) => t.id === p.tutor_id) || null,
        stats: pairStats(p, sessions[p.id] || []),
      }))
    );
  } catch (err) {
    console.log(err);
    res.status(500).json({ error: 'Could not list the pairs' });
  }
};

// Body: { student_id, tutor_id, subjects, schedule, how_location, site,
// start_date, note }
// Body: { student_id, tutor_id, subjects, schedule, …, already_accepted }
export const proposePair = async (req, res) => {
  const { student_id, tutor_id } = req.body;
  const alreadyAccepted = req.body.already_accepted === true;
  try {
    const student = await Students.findByPk(student_id);
    const tutor = await Users.findOne({
      where: { id: tutor_id, role: 'volunteer', status: 'Validé' },
      attributes: TUTOR_FIELDS,
    });
    if (!student || !tutor) {
      return res.status(404).json({ error: 'Élève ou tuteur introuvable' });
    }
    if (!isTutor(tutor)) {
      return res.status(400).json({ error: "Ce bénévole n'est pas affecté au tutorat" });
    }
    const subjects = (req.body.subjects || []).filter(Boolean);
    if (!subjects.length) {
      return res.status(400).json({ error: 'Choisissez au moins une matière' });
    }
    const open = await Binomes.count({
      where: { student_id, tutor_id, status: { [Op.in]: OPEN_PAIR_STATUSES } },
    });
    if (open) {
      return res
        .status(409)
        .json({ error: 'Ce tuteur accompagne déjà cet élève ou une proposition est en cours' });
    }
    const binome = await Binomes.create({
      student_id,
      tutor_id,
      subjects,
      schedule: req.body.schedule || [],
      how_location: req.body.how_location || null,
      site: req.body.site || null,
      start_date: req.body.start_date || null,
      note: req.body.note || null,
      proposed_by: me(req),
      // The tutor already said yes outside the application (pairs set up
      // before MyCogniverse): active at once, nothing to accept, no e-mail
      status: alreadyAccepted ? 'actif' : 'proposé',
      responded_at: alreadyAccepted ? new Date() : null,
    });
    if (alreadyAccepted) {
      await syncStudentStatus(student.id);
      // Same as an accepted proposal: the tutor becomes active
      await syncTutorActive(tutor.id);
      return res.status(201).json(binome);
    }
    if (student.status === 'Nouvelle demande') {
      await student.update({ status: 'En attente de tuteur' });
    }
    res.status(201).json(binome);
    notifyPairProposed(tutor, student, binome);
  } catch (err) {
    console.log(err);
    res.status(500).json({ error: "La proposition n'a pas pu être créée" });
  }
};

// Body: { action: 'cancel' | 'pause' | 'resume' | 'end', reason }
const TRANSITIONS = {
  cancel: { from: ['proposé'], to: 'annulé' },
  pause: { from: ['actif'], to: 'en pause' },
  resume: { from: ['en pause'], to: 'actif' },
  end: { from: ['actif', 'en pause'], to: 'terminé' },
};
export const updatePair = async (req, res) => {
  const transition = TRANSITIONS[req.body.action];
  if (!transition) return res.status(400).json({ error: 'Action inconnue' });
  try {
    const binome = await Binomes.findByPk(req.params.id);
    if (!binome) return res.status(404).json({ error: 'Binôme introuvable' });
    if (!transition.from.includes(binome.status)) {
      return res.status(409).json({ error: 'Action impossible dans cet état' });
    }
    const changes = { status: transition.to };
    if (req.body.action === 'end') {
      changes.ended_at = new Date();
      changes.end_reason = req.body.reason || null;
    }
    await binome.update(changes);
    await syncStudentStatus(binome.student_id);
    // Active while a pair is in progress (no more question to the admin)
    await syncTutorActive(binome.tutor_id);
    res.json(binome.toJSON());
  } catch (err) {
    console.log(err);
    res.status(500).json({ error: "Le binôme n'a pas pu être modifié" });
  }
};

// Body: { schedule: [{ day, startTime, endTime }], how_location, site }
// (the slot agreed for the pair; the availabilities of the tutor and the
// student are not changed)
const DAYS_LIST = ['Lundi', 'Mardi', 'Mercredi', 'Jeudi', 'Vendredi', 'Samedi', 'Dimanche'];
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
export const updatePairDetails = async (req, res) => {
  try {
    const binome = await Binomes.findByPk(req.params.id);
    if (!binome) return res.status(404).json({ error: 'Binôme introuvable' });
    const changes = {};
    if ('schedule' in req.body) {
      const schedule = Array.isArray(req.body.schedule) ? req.body.schedule : [];
      const valid = schedule.every(
        (s) =>
          DAYS_LIST.includes(s?.day) && HHMM.test(s.startTime || '') && HHMM.test(s.endTime || '') && s.startTime < s.endTime
      );
      if (!valid) return res.status(400).json({ error: 'Créneau incomplet ou heure de fin avant le début' });
      const clean = schedule.map(({ day, startTime, endTime }) => ({ day, startTime, endTime }));
      // From that day on (earlier dates keep the earlier slot); none: the
      // slot is corrected for the whole life of the pair
      const since = /^\d{4}-\d{2}-\d{2}$/.test(req.body.since || '') ? req.body.since : null;
      Object.assign(changes, withNewSchedule(binome, clean, since));
      // The slot told by the tutor is dealt with
      changes.schedule_request = null;
    }
    // Team: the slot told by the tutor set aside without applying it
    if (req.body.schedule_request === null) changes.schedule_request = null;
    if ('during_holidays' in req.body) changes.during_holidays = req.body.during_holidays === true;
    // Sessions fixed week by week: no weekly slot from today on (the past
    // keeps its slots)
    if ('flexible_schedule' in req.body) {
      changes.flexible_schedule = req.body.flexible_schedule === true;
      if (changes.flexible_schedule && (binome.schedule || []).length) {
        Object.assign(changes, withNewSchedule(binome, [], parisToday()));
      }
    }
    if ('how_location' in req.body) changes.how_location = String(req.body.how_location || '').trim() || null;
    if ('site' in req.body || 'how_location' in req.body) {
      changes.site = /^\s*(à|a) distance\s*$/i.test(changes.how_location ?? binome.how_location ?? '')
        ? null
        : String(req.body.site ?? binome.site ?? '').trim() || null;
    }
    await binome.update(changes);
    res.json(binome);
  } catch (err) {
    console.log(err);
    res.status(500).json({ error: "Le binôme n'a pas pu être modifié" });
  }
};

// A session the team knows took place, with no sign-in (call or message
// to the tutor, the family…). Body: { date, attendance, duration_minutes,
// channel, note }
const CONFIRMATION_CHANNELS = {
  appel_tuteur: 'Appel au tuteur',
  message_tuteur: 'Message au tuteur',
  famille: 'Contact avec la famille',
  wa: 'Messages groupés WA',
  non_renseigne: 'Non renseigné',
  autre: 'Autre',
};
export const confirmSession = async (req, res) => {
  try {
    const pair = await Binomes.findByPk(req.params.id, { raw: true });
    if (!pair) return res.status(404).json({ error: 'Binôme introuvable' });
    const date = String(req.body.date || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date > parisNow().date) {
      return res.status(400).json({ error: 'Date invalide (pas de séance dans le futur)' });
    }
    const attendance = ATTENDANCES.includes(req.body.attendance) ? req.body.attendance : 'présent';
    const cancelledBy = attendance === 'annulé' ? req.body.cancelled_by : null;
    if (attendance === 'annulé' && !CANCELLED_BY[cancelledBy]) {
      return res.status(400).json({ error: 'Indiquez qui a annulé : l’élève ou le tuteur' });
    }
    const channel = CONFIRMATION_CHANNELS[req.body.channel];
    if (!channel) return res.status(400).json({ error: 'Indiquez comment la séance a été confirmée' });
    if (await Seances.count({ where: { binome_id: pair.id, date } })) {
      return res.status(409).json({ error: 'Une séance est déjà enregistrée ce jour-là pour ce binôme' });
    }
    // Duration given, else the exceptional session or the slot of that day
    const extra = extraOn((await extrasOf([pair.id], date, date))[pair.id], date);
    const slot = slotOnDate(pair, date);
    const fromSlot = extra
      ? extraMinutes(extra)
      : slot
      ? minutesOf(slot.endTime) - minutesOf(slot.startTime)
      : null;
    const given = Number(req.body.duration_minutes);
    const note = String(req.body.note || '').trim().slice(0, 500);
    const session = await Seances.create({
      binome_id: pair.id,
      author_id: me(req),
      date,
      attendance,
      duration_minutes: attendance === 'présent' ? (given > 0 && given <= 600 ? given : fromSlot > 0 ? fromSlot : null) : null,
      // The student arrived 15 minutes late or more (known by the team)
      late: attendance === 'présent' && req.body.late === true,
      cancelled_by: cancelledBy,
      source: 'equipe',
      confirmation: note ? `${channel} — ${note}` : channel,
    });
    res.status(201).json(session);
  } catch (err) {
    console.log(err);
    res.status(500).json({ error: "La séance n'a pas pu être enregistrée" });
  }
};

// The team corrects a session it confirmed (e.g. recorded as "Non renseigné"
// and then known). Only those sessions: a tutor's report is not touched here.
// Body: { attendance, cancelled_by, duration_minutes, late, channel, note }
export const teamEditSession = async (req, res) => {
  try {
    const session = await Seances.findByPk(req.params.id);
    if (!session) return res.status(404).json({ error: 'Séance introuvable' });
    if (session.source !== 'equipe') {
      return res.status(409).json({ error: "Seule une séance confirmée par l'équipe se modifie ici" });
    }
    const attendance = ATTENDANCES.includes(req.body.attendance) ? req.body.attendance : null;
    if (!attendance) return res.status(400).json({ error: 'Indiquez ce qui s’est passé' });
    const cancelledBy = attendance === 'annulé' ? req.body.cancelled_by : null;
    if (attendance === 'annulé' && !CANCELLED_BY[cancelledBy]) {
      return res.status(400).json({ error: 'Indiquez qui a annulé : l’élève ou le tuteur' });
    }
    const channel = CONFIRMATION_CHANNELS[req.body.channel];
    if (!channel) return res.status(400).json({ error: 'Indiquez comment la séance a été confirmée' });
    const given = Number(req.body.duration_minutes);
    const note = String(req.body.note || '').trim().slice(0, 500);
    await session.update({
      attendance,
      cancelled_by: cancelledBy,
      duration_minutes:
        attendance === 'présent'
          ? given > 0 && given <= 600
            ? given
            : session.duration_minutes
          : null,
      late: attendance === 'présent' && req.body.late === true,
      confirmation: note ? `${channel} — ${note}` : channel,
    });
    res.json(session);
  } catch (err) {
    console.log(err);
    res.status(500).json({ error: "La séance n'a pas pu être modifiée" });
  }
};

// ---- Tutor ----

// The tutor's pairs: only what is needed to teach (no family contact, no
// special needs: the association is the go-between)
export const myPairs = async (req, res) => {
  try {
    const pairs = await Binomes.findAll({
      where: {
        tutor_id: me(req),
        status: { [Op.in]: ['proposé', 'actif', 'en pause', 'terminé'] },
      },
      order: [['proposed_at', 'DESC']],
      raw: true,
    });
    const students = await Students.findAll({
      where: { id: pairs.map((p) => p.student_id) },
      attributes: [
        'id',
        'first_name',
        'last_name',
        'level',
        'track',
        'school',
        'topics',
        'goals',
        'needs',
      ],
      raw: true,
    });
    const sessions = await sessionsByPair(pairs.map((p) => p.id));
    // "Pas de séance" still to come or in progress
    const breaks = await breaksOf(pairs.map((p) => p.id), parisToday());
    // Exceptional sessions from today on (set by the association)
    const extras = await extrasOf(pairs.map((p) => p.id), parisToday());
    // Rooms of the next two weeks: the tutor sees where to go
    const rooms = await roomsOf(pairs.map((p) => p.id), parisToday(), addDays(parisToday(), 14));
    res.json(
      pairs.map((p) => {
        const s = students.find((x) => x.id === p.student_id) || {};
        return {
          ...p,
          breaks: breaks[p.id] || [],
          extras: extras[p.id] || [],
          rooms: rooms[p.id] || [],
          sessions: sessions[p.id] || [],
          stats: pairStats(p, sessions[p.id] || []),
          student: {
            first_name: s.first_name,
            initial: s.last_name ? `${s.last_name[0]}.` : '',
            level: s.level,
            track: s.track,
            school: s.school
              ? { type: s.school.type, city: s.school.city }
              : null,
            topics: s.topics || [],
            goals: s.goals || [],
            needs: s.needs,
          },
        };
      })
    );
  } catch (err) {
    console.log(err);
    res.status(500).json({ error: 'Could not list your students' });
  }
};

// Body: { accept: true } or { accept: false, reason }
export const answerPair = async (req, res) => {
  try {
    const binome = await Binomes.findByPk(req.params.id);
    if (!binome || binome.tutor_id !== me(req)) {
      return res.status(404).json({ error: 'Proposition introuvable' });
    }
    if (binome.status !== 'proposé') {
      return res.status(409).json({ error: 'Vous avez déjà répondu' });
    }
    await binome.update({
      status: req.body.accept ? 'actif' : 'refusé',
      responded_at: new Date(),
      decline_reason: req.body.accept ? null : req.body.reason || null,
    });
    await syncStudentStatus(binome.student_id);
    // A tutor who takes a student is an active tutor (cohort of the year too)
    if (req.body.accept) await syncTutorActive(binome.tutor_id);
    res.json(binome);
    const tutor = await Users.findByPk(binome.tutor_id, { attributes: TUTOR_FIELDS });
    const student = await Students.findByPk(binome.student_id, {
      attributes: ['id', 'first_name', 'last_name'],
    });
    notifyPairAnswered(tutor, student, binome);
  } catch (err) {
    console.log(err);
    res.status(500).json({ error: "La réponse n'a pas pu être enregistrée" });
  }
};

// Body: { date, duration_minutes, attendance, work, progress, remark }
// E-mail to the team for a late arrival (after the answer, never blocking)
export const tellLate = async (pair, session) => {
  try {
    const [tutor, student] = await Promise.all([
      Users.findByPk(pair.tutor_id, { attributes: ['first_name', 'last_name'] }),
      Students.findByPk(pair.student_id, { attributes: ['id', 'first_name', 'last_name'] }),
    ]);
    if (tutor && student) notifyLateArrival(tutor, student, session);
  } catch (err) {
    console.log('Late arrival not notified:', err.message);
  }
};

// ---- Attendance sheet ("émargement"): one tap by the tutor ----
const DAYS_FR = ['Dimanche', 'Lundi', 'Mardi', 'Mercredi', 'Jeudi', 'Vendredi', 'Samedi'];
const parisNow = () => {
  const now = new Date();
  const date = now.toLocaleDateString('sv-SE', { timeZone: 'Europe/Paris' });
  const day = DAYS_FR[new Date(`${date}T12:00:00Z`).getUTCDay()];
  return { now, date, day };
};
const minutesOf = (hhmm) => {
  const m = /^(\d{1,2}):(\d{2})/.exec(hhmm || '');
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};
// Slot of the pair on that day (the first one if there are several)
const slotOn = (pair, day) => (pair.schedule || []).find((s) => s.day === day) || null;
// Remote sessions are proven by the Zoom report (Charte): no attendance sheet
export const needsSignIn = (pair) => !/^\s*(à|a) distance\s*$/i.test(pair.how_location || '');

// Body: { attendance: 'présent' | 'absent' }. Date and time are the
// server's; the duration comes from the pair's slot of the day.
export const signIn = async (req, res) => {
  try {
    const pair = await Binomes.findByPk(req.params.id);
    if (!pair || pair.tutor_id !== me(req)) return res.status(404).json({ error: 'Binôme introuvable' });
    if (pair.status !== 'actif') return res.status(409).json({ error: 'Ce binôme n’est pas en cours' });
    const { date, day } = parisNow();
    // Which session: the slot, or an exceptional one of today (its hours and
    // its place, on site or not); body.extra_id names it when there are two
    const target = targetOf(pair, date, (await extrasOf([pair.id], date, date))[pair.id] || [], req.body.extra_id);
    if (target.error) return res.status(400).json({ error: target.error });
    const extra = target.extra;
    if (extra ? extra.remote : !needsSignIn(pair)) {
      return res.status(400).json({ error: 'Séance à distance : le rapport Zoom fait foi, pas d’émargement.' });
    }
    const attendance = req.body.attendance === 'absent' ? 'absent' : 'présent';
    const late = attendance === 'présent' && req.body.late === true;
    const existing = await Seances.findOne({ where: { binome_id: pair.id, date, ...sameSession(pair, date, extra) } });
    if (existing) {
      return res.status(409).json({ error: 'Séance déjà émargée aujourd’hui', session: existing });
    }
    const slot = slotOn(pair, day) || (pair.schedule || [])[0];
    const duration = extra ? extraMinutes(extra) : slot ? minutesOf(slot.endTime) - minutesOf(slot.startTime) : null;
    const session = await Seances.create({
      binome_id: pair.id,
      author_id: me(req),
      date,
      extra_id: extra ? extra.id : null,
      attendance,
      duration_minutes: attendance === 'présent' && duration > 0 ? duration : null,
      late,
      signed_in_at: new Date(),
    });
    res.status(201).json(session);
    if (late) tellLate(pair, session);
  } catch (err) {
    console.log(err);
    res.status(500).json({ error: "L'émargement n'a pas pu être enregistré" });
  }
};

// ---- Signature of the student (end of the session, same day) ----
const signableSession = async (req, res) => {
  const session = await Seances.findByPk(req.params.id);
  const pair = session && (await Binomes.findByPk(session.binome_id));
  if (!session || !pair || pair.tutor_id !== me(req)) {
    res.status(404).json({ error: 'Séance introuvable' });
    return null;
  }
  if (String(session.date).slice(0, 10) !== parisNow().date || session.attendance !== 'présent') {
    res.status(409).json({ error: 'La signature se fait le jour de la séance, si elle a eu lieu' });
    return null;
  }
  if (session.student_signed_at) {
    res.status(409).json({ error: 'Séance déjà signée par l’élève' });
    return null;
  }
  return { session, pair };
};

// Body: { signature: 'data:image/png;base64,…' }
export const signSession = async (req, res) => {
  try {
    const found = await signableSession(req, res);
    if (!found) return;
    const m = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(String(req.body.signature || ''));
    const png = m ? Buffer.from(m[1], 'base64') : null;
    if (!png || png.length < 200 || png.length > 400000) {
      return res.status(400).json({ error: 'Signature vide ou illisible' });
    }
    const key = `student-signatures/${found.pair.student_id}/seance-${found.session.id}-${Date.now()}.png`;
    await writeObject(key, png, 'image/png');
    await found.session.update({ student_signature: key, student_signed_at: new Date(), no_signature: false });
    res.json(found.session);
  } catch (err) {
    console.log(err);
    res.status(500).json({ error: "La signature n'a pas pu être enregistrée" });
  }
};

export const skipSignature = async (req, res) => {
  try {
    const found = await signableSession(req, res);
    if (!found) return;
    await found.session.update({ no_signature: true });
    res.json(found.session);
  } catch (err) {
    console.log(err);
    res.status(500).json({ error: "L'information n'a pas pu être enregistrée" });
  }
};

// Team: link to see the signature (1 hour)
export const signatureUrl = async (req, res) => {
  try {
    const session = await Seances.findByPk(req.params.id, { attributes: ['student_signature'] });
    if (!session?.student_signature) return res.status(404).json({ error: 'Pas de signature' });
    res.json({ url: await fileUrl(session.student_signature) });
  } catch (err) {
    console.log(err);
    res.status(500).json({ error: 'Could not create the link' });
  }
};

export const addSession = async (req, res) => {
  try {
    const pair = await Binomes.findByPk(req.params.id);
    if (!pair || pair.tutor_id !== me(req)) {
      return res.status(404).json({ error: 'Binôme introuvable' });
    }
    if (!['actif', 'en pause'].includes(pair.status)) {
      return res
        .status(409)
        .json({ error: 'Ce binôme n’est pas en cours' });
    }
    const { date, attendance } = req.body;
    if (!date || new Date(date) > new Date()) {
      return res.status(400).json({ error: 'Date de séance invalide' });
    }
    if (!ATTENDANCES.includes(attendance)) {
      return res.status(400).json({ error: 'Présence invalide' });
    }
    if (attendance === 'annulé' && !CANCELLED_BY[req.body.cancelled_by]) {
      return res.status(400).json({ error: 'Indiquez qui a annulé : l’élève ou le tuteur' });
    }
    const duration = Number(req.body.duration_minutes) || null;
    const progress = Number(req.body.progress) || null;
    const fields = {
      attendance,
      duration_minutes:
        attendance === 'présent' && duration ? Math.min(Math.max(duration, 15), 600) : null,
      progress: progress && progress >= 1 && progress <= 5 ? progress : null,
      work: req.body.work?.trim() || null,
      remark: req.body.remark?.trim() || null,
      late: attendance === 'présent' && req.body.late === true,
      cancelled_by: attendance === 'annulé' ? req.body.cancelled_by : null,
    };
    // A report for a day already signed in completes that session (the
    // time of the sign-in, created_at, stays as the proof)
    // One session is one row: the report completes the row already there for
    // that day when it has no report yet (sign-in, Zoom, Jotform, the team)
    // The session reported: the one named (extra_id), or the one the day holds
    // (see targetOf). When it is the only session of the day, every row of
    // that day is its own (rows written before the extra_id column)
    let target = { extra: null };
    if (!req.body.extra) {
      target = targetOf(pair, date, (await extrasOf([pair.id], date, date))[pair.id] || [], req.body.extra_id);
      if (target.error) return res.status(400).json({ error: target.error });
    }
    const scope = sameSession(pair, date, target.extra);
    const solo = Object.keys(scope).length === 0;
    const complete = await Seances.findOne({
      where: {
        binome_id: pair.id,
        date,
        ...scope,
        [Op.or]: [
          { work: { [Op.ne]: null } },
          { progress: { [Op.ne]: null } },
          { remark: { [Op.ne]: null } },
        ],
      },
    });
    // A second report for the same day, unless it is a session in addition
    if (complete && !req.body.extra) {
      return res.status(409).json({ error: 'Un compte-rendu est déjà enregistré pour cette date' });
    }
    // A session in addition to the slot, held earlier (told by the tutor)
    let extraId = target.extra ? target.extra.id : null;
    if (req.body.extra) {
      const out = await addExtra(
        pair,
        { ...req.body.extra, kind: 'supplementaire', date, note: 'Déclarée par le tuteur' },
        me(req),
        { byTutor: true }
      );
      if (out.error) return res.status(400).json({ error: out.error });
      if (attendance === 'présent' && !duration) fields.duration_minutes = extraMinutes(out.extra);
      extraId = out.extra.id;
    }
    const open = req.body.extra
      ? null
      : await Seances.findOne({
          where: { binome_id: pair.id, date, ...scope, work: null, progress: null, remark: null },
          order: [['id', 'ASC']],
        });
    if (open) {
      const wasLate = open.late;
      await open.update({
        ...fields,
        ...(solo && extraId && !open.extra_id ? { extra_id: extraId } : {}),
        author_id: me(req),
        duration_minutes:
          attendance === 'présent' ? fields.duration_minutes ?? open.duration_minutes : null,
      });
      res.status(200).json(open);
      if (fields.late && !wasLate) tellLate(pair, open);
      return;
    }
    const session = await Seances.create({
      binome_id: pair.id,
      author_id: me(req),
      date,
      extra_id: extraId,
      ...fields,
    });
    res.status(201).json(session);
    if (fields.late) tellLate(pair, session);
  } catch (err) {
    console.log(err);
    res.status(500).json({ error: "Le compte-rendu n'a pas pu être enregistré" });
  }
};

// The tutor can remove a report written in the last 30 days; admins any
export const deleteSession = async (req, res) => {
  try {
    const session = await Seances.findByPk(req.params.id);
    if (!session) return res.status(404).json({ error: 'Compte-rendu introuvable' });
    const manager = MANAGER_ROLES.includes(req.user?.role);
    const recent = Date.now() - new Date(session.created_at) < 30 * 86400000;
    if (!manager && (session.author_id !== me(req) || !recent)) {
      return res.status(403).json({ error: 'Not authorized' });
    }
    await session.destroy();
    res.json({ deleted: session.id });
  } catch (err) {
    console.log(err);
    res.status(500).json({ error: "Le compte-rendu n'a pas pu être supprimé" });
  }
};

// The tutor comes back to a report of their pair afterwards (30 days after
// the session): what was worked on, the rating, the remark, a late arrival.
// The date, the attendance and the duration stay (sign-in, hours).
// Body: { work, progress, remark, late }
export const EDIT_DAYS = 30;
export const editSession = async (req, res) => {
  try {
    const session = await Seances.findByPk(req.params.id);
    const pair = session && (await Binomes.findByPk(session.binome_id));
    if (!session || !pair || pair.tutor_id !== me(req)) {
      return res.status(404).json({ error: 'Compte-rendu introuvable' });
    }
    const date = String(session.date).slice(0, 10);
    if (date < addDaysTo(parisNow().date, -EDIT_DAYS)) {
      return res.status(409).json({ error: `Plus de ${EDIT_DAYS} jours : demandez à l’association` });
    }
    const held = session.attendance === 'présent';
    const progress = Number(req.body.progress) || null;
    const wasLate = session.late;
    // The real duration can be corrected (a session that ran longer than the slot)
    const duration = Number(req.body.duration_minutes) || null;
    await session.update({
      work: String(req.body.work ?? '').trim() || null,
      remark: String(req.body.remark ?? '').trim() || null,
      progress: held && progress >= 1 && progress <= 5 ? progress : null,
      late: held && req.body.late === true,
      ...(held && duration
        ? { duration_minutes: Math.min(Math.max(duration, 15), 600) }
        : {}),
    });
    res.json(session);
    if (session.late && !wasLate) tellLate(pair, session);
  } catch (err) {
    console.log(err);
    res.status(500).json({ error: "Le compte-rendu n'a pas pu être modifié" });
  }
};
const addDaysTo = (date, n) => {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
