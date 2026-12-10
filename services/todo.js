// "À traiter" and "Administratif": what waits for the team (each block says
// its page), each with its count,
// the first people concerned and where to act. Demonstration people are
// left out (tests only).
import { Op } from 'sequelize';
import db from '../config/database.js';
import Users from '../models/users.model.js';
import Students from '../models/students/students.model.js';
import Binomes from '../models/binomes.model.js';
import Seances from '../models/seances.model.js';
import { conventionState } from './application.js';
import { isTutor } from './engagements.js';
import { ANSWER_DAYS, pairStats } from './followUp.js';
import { sessionLog, parisToday } from './sessionLog.js';
import { resumeProblems, RESUME_SLOTS } from './pairBreaks.js';
import { toCollect } from './accounting.js';
import { incidentItems } from './incidents.js';
import { pairWatch } from './pairWatch.js';
import { PLAN_ASK, toPlan } from './flexibleSchedule.js';

const SHOWN = 6;
// Family conventions exist since then: students registered before are not
// asked for one for now
const CONVENTIONS_SINCE = '2026-11-13';
const name = (p) => (p ? `${p.first_name || ''} ${p.last_name || ''}`.trim() : '—');
const daysSince = (d) => Math.floor((Date.now() - new Date(d).getTime()) / 86400000);
const frDate = (d) => new Date(`${String(d).slice(0, 10)}T12:00:00Z`).toLocaleDateString('fr-FR');
const addDays = (s, n) => {
  const d = new Date(`${s}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

// One block of the page; items: the first ones (count is the total)
const block = (key, label, severity, link, all, hint) => ({
  key,
  label,
  severity,
  link,
  hint: hint || null,
  count: all.length,
  items: all.slice(0, SHOWN),
});

// Sessions expected these last two weeks with nothing recorded (demonstration
// left out). Shared by "À traiter" and the daily summary sent by n8n.
export const sessionsToConfirm = async (today = parisToday()) => {
  const log = await sessionLog(addDays(today, -14), today);
  return log.rows.filter((r) => r.kind === 'attendue' && !r.is_demo);
};

// manager: admins and superadmins, the only ones who see the pairs to watch
export const todoList = async ({ manager = false } = {}) => {
  const today = parisToday();

  // ---- Tutors ----
  const volunteers = await Users.findAll({
    where: { role: 'volunteer', is_demo: { [Op.not]: true }, status: { [Op.ne]: 'Archivé' } },
    attributes: [
      'id',
      'first_name',
      'last_name',
      'status',
      'paper_documents',
      'b3_received',
      'convention_received',
      'engagements',
      'engagements_wished',
    ],
    include: [{ association: 'file', attributes: ['id', 'path', 'filename', 'doc_type', 'uploaded_at'] }],
  });
  const tutorLink = (u) => ({ path: '/change-status', userId: u.id });
  const countersign = volunteers
    .filter(
      (u) => conventionState(u.file, (u.paper_documents || []).includes('convention')).state === 'to_countersign'
    )
    .map((u) => ({ id: u.id, label: name(u), detail: u.status, link: tutorLink(u) }));
  const validated = volunteers.filter((u) => u.status === 'Validé');
  const missingDocs = validated
    .map((u) => ({
      u,
      missing: isTutor(u)
        ? [!u.b3_received && 'B3', !u.convention_received && 'convention'].filter(Boolean)
        : [!u.b3_received && 'B3'].filter(Boolean),
    }))
    .filter((x) => x.missing.length)
    .map(({ u, missing }) => ({ id: u.id, label: name(u), detail: missing.join(', '), link: tutorLink(u) }));

  // ---- Pairs ----
  const pairs = await Binomes.findAll({ raw: true });
  const students = await Students.findAll({
    attributes: ['id', 'first_name', 'last_name', 'status', 'is_demo', 'parental_consent_at', 'created_at'],
    raw: true,
  });
  const studentOf = Object.fromEntries(students.map((s) => [s.id, s]));
  const tutorIds = [...new Set(pairs.map((p) => p.tutor_id).filter(Boolean))];
  const tutors = await Users.findAll({
    where: { id: tutorIds },
    attributes: ['id', 'first_name', 'last_name', 'is_demo', 'phone'],
    raw: true,
  });
  const tutorOf = Object.fromEntries(tutors.map((t) => [t.id, t]));
  const real = (p) => !studentOf[p.student_id]?.is_demo && !tutorOf[p.tutor_id]?.is_demo;
  const pairLabel = (p) => `${name(studentOf[p.student_id])} · ${name(tutorOf[p.tutor_id])}`;
  const open = pairs.filter((p) => ['actif', 'en pause'].includes(p.status) && real(p));

  const proposals = pairs
    .filter((p) => p.status === 'proposé' && real(p) && daysSince(p.proposed_at) > ANSWER_DAYS)
    .sort((a, b) => new Date(a.proposed_at) - new Date(b.proposed_at))
    .map((p) => ({
      id: p.id,
      label: pairLabel(p),
      detail: `proposé il y a ${daysSince(p.proposed_at)} jours`,
      link: { path: '/binomes', pairId: p.id },
    }));

  const consentStudents = [...new Set(open.map((p) => p.student_id))]
    .map((id) => studentOf[id])
    .filter((s) => s && !s.parental_consent_at)
    .map((s) => ({ id: s.id, label: name(s), detail: 'binôme en cours', link: { path: `/eleves/${s.id}` } }));

  const waiting = students
    .filter((s) => !s.is_demo && ['Nouvelle demande', 'En attente de tuteur'].includes(s.status))
    .sort((a, b) => new Date(a.created_at) - new Date(b.created_at))
    .map((s) => ({
      id: s.id,
      label: name(s),
      detail: `${s.status.toLowerCase()} depuis ${daysSince(s.created_at)} jours`,
      link: { path: `/eleves/${s.id}` },
    }));

  // Reports: active pairs without a written report for a month (same rule
  // as the alerts of the "Binômes" page)
  const sessions = await Seances.findAll({
    where: { binome_id: { [Op.in]: open.map((p) => p.id) } },
    attributes: ['binome_id', 'date', 'attendance', 'progress', 'duration_minutes', 'work', 'remark', 'late'],
    raw: true,
  });
  const reports = open
    .map((p) => ({ p, alert: pairStats(p, sessions.filter((s) => s.binome_id === p.id)).alerts.find((a) => a.type === 'no_report') }))
    .filter((x) => x.alert)
    .map(({ p, alert }) => ({
      id: p.id,
      label: pairLabel(p),
      detail: alert.label.replace('Pas de compte-rendu depuis', 'depuis'),
      link: { path: '/binomes', pairId: p.id },
    }));

  // ---- Sessions: expected these last two weeks, nothing recorded ----
  const toConfirm = (await sessionsToConfirm(today))
    .map((r) => ({
      id: r.id,
      label: `${name(r.student)} · ${name(r.tutor)}`,
      detail: `${r.today ? "aujourd'hui, pas encore émargée" : frDate(r.date)}${
        r.slot ? ` · ${r.slot.startTime}–${r.slot.endTime}` : ''
      }`,
      link: { path: '/binomes/seances' },
    }));
  const [[pending]] = await db.query(
    `select (select count(*)::int from jotform_pending where resolved_at is null) as jotform,
            (select count(*)::int from zoom_pending where resolved_at is null) as zoom`,
    { logging: false }
  );
  const toMatch = [
    ...Array.from({ length: pending.jotform }, (_, i) => ({ id: `j${i}`, label: 'Signature Jotform' })),
    ...Array.from({ length: pending.zoom }, (_, i) => ({ id: `z${i}`, label: 'Séance Zoom' })),
  ];

  // ---- After the holidays: active pairs with nothing since the return ----
  const resume = (await resumeProblems(open.filter((p) => p.status === 'actif'))).map(({ pair, back, slots }) => ({
    id: pair.id,
    label: pairLabel(pair),
    detail: `rien depuis la rentrée du ${frDate(back.back)} (créneaux du ${slots
      .map((x) => frDate(x.date).slice(0, 5))
      .join(' et du ')})${tutorOf[pair.tutor_id]?.phone ? ` · tuteur : ${tutorOf[pair.tutor_id].phone}` : ''}`,
    link: { path: '/binomes', pairId: pair.id },
  }));
  // ---- Pairs without weekly slot: nothing fixed for next week ----
  const planning = (await toPlan(open)).map(({ pair, week }) => ({
    id: pair.id,
    label: pairLabel(pair),
    detail: `rien de fixé pour la semaine du ${frDate(week.from).slice(0, 5)}${
      tutorOf[pair.tutor_id]?.phone ? ` · tuteur : ${tutorOf[pair.tutor_id].phone}` : ''
    }`,
    link: { path: '/binomes', pairId: pair.id },
  }));
  // ---- New slots told by the tutors ----
  const slotText = (schedule) => (schedule || []).map((x) => `${x.day.toLowerCase()} ${x.startTime}–${x.endTime}`).join(', ');
  const slotRequests = open
    .filter((p) => p.schedule_request?.schedule?.length)
    .map((p) => ({
      id: p.id,
      label: pairLabel(p),
      detail: `${slotText(p.schedule) || 'aucun créneau'} → ${slotText(p.schedule_request.schedule)}${
        p.schedule_request.since ? ` à partir du ${frDate(p.schedule_request.since)}` : ''
      }`,
      link: { path: '/binomes', pairId: p.id },
    }));

  // ---- Family conventions: to send at registration (students registered
  // since the conventions exist; those followed before: not now), or sent a
  // week ago and not signed ----
  const [conventionRows] = await db.query(
    `select s.id, s.first_name, s.last_name, s.status, s.created_at,
            (select c.status from family_conventions c where c.student_id = s.id and c.status in ('envoyée', 'signée', 'papier')
              and (c.status <> 'envoyée' or c.expires_at > now()) order by c.created_at desc limit 1) as state,
            (select max(c.requested_at) from family_conventions c where c.student_id = s.id and c.status = 'envoyée') as sent_at
       from students s
      where not coalesce(s.is_demo, false)
        and s.status in ('Nouvelle demande', 'En attente de tuteur', 'Binôme en cours', 'En pause')
        and s.created_at >= :since`,
    { replacements: { since: CONVENTIONS_SINCE }, logging: false }
  );
  const conventions = conventionRows
    .filter((s) => !s.state || (s.state === 'envoyée' && daysSince(s.sent_at) >= 7))
    .map((s) => ({
      id: s.id,
      label: name(s),
      detail: s.state ? `envoyée il y a ${daysSince(s.sent_at)} jours, pas encore signée` : 'à envoyer',
      link: { path: `/eleves/${s.id}` },
    }));

  // ---- Participations late (a term unpaid a month after it began, a
  // package used up) ----
  const late = (await toCollect())
    .filter((s) => s.late)
    .map((s) => ({
      id: s.id,
      label: s.name,
      detail: `${s.owed.toLocaleString('fr-FR')} € : ${s.items.filter((i) => i.status === 'en retard').map((i) => i.label.toLowerCase()).join(', ')}`,
      link: { path: '/encaissements', open: 'a-encaisser' },
    }));

  // ---- Cultural outings: expenses advanced by someone, to refund ----
  const [toRefund] = await db.query(
    `select e.id, e.label, e.amount, e.paid_by, a.title from activity_expenses e join activities a on a.id = e.activity_id
      where e.to_refund and e.refunded_at is null order by e.paid_on nulls last, e.id`,
    { logging: false }
  );
  const refunds = toRefund.map((e) => ({
    id: e.id,
    label: `${e.paid_by || 'Quelqu’un'} · ${Number(e.amount).toLocaleString('fr-FR')} €`,
    detail: `${e.title} : ${e.label}`,
    link: { path: '/activites', open: 'remboursements' },
  }));

  // ---- Validated tutors never proposed to a student ----
  const everPaired = new Set(pairs.map((p) => p.tutor_id));
  const neverProposed = validated
    .filter((u) => !everPaired.has(u.id))
    .map((u) => ({ id: u.id, label: name(u), detail: 'validé, aucun élève proposé', link: tutorLink(u) }));

  // ---- Incidents declared on the students' pages, not dealt with ----
  const incidents = await incidentItems();

  // ---- Pairs to watch: signals for the admins only (all shown: "À agir",
  // "Vigilance", then those taken in charge, not counted) ----
  const watch = manager ? await pairWatch() : null;
  const watchOpen = watch ? watch.items.filter((i) => i.state !== 'pris_en_charge') : [];
  const watchBlock = watch && {
    ...block('watch', 'Binômes à surveiller', watchOpen.some((i) => i.level === 'agir') ? 'error' : 'warning', null, watchOpen,
      'Signaux visibles par les admins seulement : rien n’est envoyé au tuteur. Appuyez sur une ligne pour le détail et le suivi.'),
    items: watch.items,
    ready: watch.ready,
    waiting: watch.waiting,
  };

  // Two pages: "À traiter" (what touches a pair or a student this week)
  // and "Administratif" (papers, money, matching Jotform/Zoom, follow-up)
  const urgent = [
    ...(watchBlock ? [watchBlock] : []),
    block('incidents', 'Incidents élèves à traiter', 'error', null, incidents,
      'Déclarés sur la fiche de l’élève : appuyez sur une ligne, puis « Traité… » une fois réglé.'),
    block('resume', 'Reprise non constatée après les vacances', 'error', { path: '/binomes/seances' }, resume,
      `Rien d’enregistré (émargement, Zoom, Jotform) sur les ${RESUME_SLOTS} premiers créneaux après la rentrée : appelez le tuteur.`),
    block('confirm', 'Séances non renseignées', 'warning', { path: '/binomes/seances' }, toConfirm,
      'Créneaux des 14 derniers jours sans rien d’enregistré : « Renseigner » dans le journal (eu lieu, élève absent ou pas de séance).'),
    block('toplan', 'Créneaux à fixer', 'warning', { path: '/binomes' }, planning,
      `Binômes sans créneau régulier, rien de fixé pour la semaine prochaine : contactez le tuteur (« ${PLAN_ASK} »). Le tuteur les fixe depuis « Mes élèves », ou l’équipe dans la fiche du binôme.`),
    block('slots', 'Créneaux signalés par les tuteurs', 'warning', { path: '/binomes' }, slotRequests,
      'À appliquer (ou écarter) dans la fiche du binôme.'),
    block('proposals', 'Propositions sans réponse', 'warning', { path: '/binomes' }, proposals,
      `Tuteurs qui n'ont pas répondu depuis plus de ${ANSWER_DAYS} jours.`),
    block('waiting', 'Élèves en attente de tuteur', 'info', { path: '/eleves' }, waiting),
  ];
  const admin = [
    block('consent', 'Accords manquants', 'error', { path: '/eleves' }, consentStudents,
      'Élèves en binôme sans accord : des parents, ou de l’élève lui-même s’il est majeur.'),
    block('countersign', 'Conventions à contresigner', 'warning', { path: '/view-users' }, countersign,
      'Signées par le bénévole, en attente de la présidente.'),
    block('conventions', 'Conventions famille à envoyer', 'warning', { path: '/eleves' }, conventions,
      'Élèves inscrits depuis la mise en place des conventions : à envoyer depuis la fiche élève, ou à relancer.'),
    block('documents', 'Documents manquants des tuteurs validés', 'info', { path: '/documents' }, missingDocs),
    block('late', 'Participations en retard', 'warning', { path: '/encaissements', open: 'a-encaisser' }, late,
      'Trimestre impayé un mois après son début, ou forfait d’heures épuisé : envoyer le lien AssoConnect, puis enregistrer le paiement.'),
    block('refunds', 'Remboursements à faire', 'warning', { path: '/activites', open: 'remboursements' }, refunds,
      'Dépenses des sorties avancées par un bénévole : à rembourser, puis « Remboursé » dans Activités culturelles.'),
    block('match', 'Jotform et Zoom à rattacher', 'warning', { path: '/binomes/seances', open: 'jotform-zoom' },
      toMatch.length ? [{ id: 'all', label: [pending.jotform && `${pending.jotform} signature(s) Jotform`, pending.zoom && `${pending.zoom} séance(s) Zoom`].filter(Boolean).join(' et ') }] : [],
      'Non reconnues automatiquement : à rattacher au bon binôme.'),
    block('reports', 'Comptes-rendus en retard', 'info', { path: '/binomes' }, reports,
      'Binômes sans compte-rendu écrit depuis plus d’un mois.'),
    block('new', 'Nouveaux tuteurs jamais proposés', 'info', { path: '/view-users' }, neverProposed,
      'Validés, sans aucun élève proposé.'),
  ];
  return [
    ...urgent.map((b) => ({ ...b, page: 'a-traiter' })),
    ...admin.map((b) => ({ ...b, page: 'administratif' })),
  ].map((b) => (b.key === 'match' ? { ...b, count: pending.jotform + pending.zoom } : b));
};
