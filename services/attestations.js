// Attestation of volunteering, established by the team from the volunteer's
// page, and sent to the volunteer only when the team decides (never
// automatically). Hours: the sessions held (attendance "présent") and the
// outings accompanied. The figures are kept at issue (table
// volunteer_attestations): the PDF of an attestation never changes.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import db from '../config/database.js';
import sendEmail from '../config/sendEmails.js';
import { escapeHtml } from '../config/notify.js';
import { slotOn } from './pairSchedule.js';
import { parisToday } from './schoolCalendar.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Signatory; her signature: assets/signature-presidente.png when present
export const SIGNATORY = { name: 'Emmanuelle Berrebi', title: 'Présidente' };
const ASSOCIATION = 'Association Séphora Berrebi';
const SIGNATURE_FILE = path.join(__dirname, '../assets/signature-presidente.png');
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

const q = async (sql, replacements = {}) => (await db.query(sql, { replacements, logging: false }))[0];
const one = async (sql, replacements) => (await q(sql, replacements))[0] || null;
const day = (v) => (!v ? null : v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));
const frDate = (d) => new Date(`${day(d)}T12:00:00Z`).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' });
const minutesOf = (hhmm) => {
  const [h, m] = String(hhmm || '').split(':').map(Number);
  return Number.isFinite(h) ? h * 60 + (m || 0) : null;
};
const span = (start, end) => {
  const a = minutesOf(start);
  const b = minutesOf(end);
  return a !== null && b !== null && b > a ? b - a : 0;
};
// "12 h 30", "3 h", "45 min"
export const hoursText = (minutes) => {
  const h = Math.floor(minutes / 60);
  const m = Math.round(minutes % 60);
  if (!h) return `${m} min`;
  return m ? `${h} h ${String(m).padStart(2, '0')}` : `${h} h`;
};
const plural = (n, one, many = `${one}s`) => `${n} ${n > 1 ? many : one}`;

// School year of a day: 1 September to 31 August
export const schoolYear = (d = parisToday()) => {
  const y = Number(d.slice(0, 4)) - (Number(d.slice(5, 7)) < 9 ? 1 : 0);
  return { from: `${y}-09-01`, to: `${y + 1}-08-31`, label: `Année ${y}-${y + 1}` };
};

// What the volunteer did between two days (both included, up to today)
export const attestationFigures = async (userId, from, to) => {
  const user = await one('select id, first_name, last_name, email, email2, role from users where id = :userId', { userId });
  if (!user) return null;
  const last = to < parisToday() ? to : parisToday();
  // Sessions held, with the pair (slot: duration when none was given)
  const sessions = await q(
    `select s.date, s.duration_minutes, b.id as binome_id, b.student_id, b.schedule, b.schedule_history
       from seances s join binomes b on b.id = s.binome_id
      where b.tutor_id = :userId and s.attendance = 'présent' and s.date between :from and :last
      order by s.date`,
    { userId, from, last }
  );
  let tutoring = 0;
  let estimated = 0;
  for (const s of sessions) {
    if (s.duration_minutes > 0) tutoring += s.duration_minutes;
    else {
      const slot = slotOn(s, day(s.date));
      const m = slot ? span(slot.startTime, slot.endTime) : 0;
      tutoring += m;
      if (m) estimated += 1;
    }
  }
  // Outings accompanied (not cancelled, not a draft)
  const outings = await q(
    `select a.id, a.title, a.date, a.start_time, a.end_time, a.volunteer_minutes
       from activity_staff st join activities a on a.id = st.activity_id
      where st.user_id = :userId and a.date between :from and :last and a.status not in ('annulée', 'brouillon')
      group by a.id order by a.date`,
    { userId, from, last }
  );
  const outingMinutes = outings.reduce((n, a) => n + (a.volunteer_minutes > 0 ? a.volunteer_minutes : span(a.start_time, a.end_time)), 0);
  const dates = [...sessions.map((s) => day(s.date)), ...outings.map((a) => day(a.date))].sort();
  return {
    user: { id: user.id, first_name: user.first_name, last_name: user.last_name, email: user.email2 || user.email },
    from,
    to,
    first_date: dates[0] || null,
    last_date: dates[dates.length - 1] || null,
    sessions: sessions.length,
    // Sessions without a duration, counted with their slot
    estimated,
    students: new Set(sessions.map((s) => s.student_id)).size,
    tutoring_minutes: tutoring,
    outings: outings.length,
    outing_minutes: outingMinutes,
    total_minutes: tutoring + outingMinutes,
  };
};

const row = (a) => ({
  id: a.id,
  number: a.number,
  user_id: a.user_id,
  from: day(a.period_from),
  to: day(a.period_to),
  first_date: day(a.first_date),
  last_date: day(a.last_date),
  sessions: a.sessions,
  students: a.students,
  tutoring_minutes: a.tutoring_minutes,
  outings: a.outings,
  outing_minutes: a.outing_minutes,
  total_minutes: a.tutoring_minutes + a.outing_minutes,
  first_name: a.first_name,
  last_name: a.last_name,
  created_at: a.created_at,
  created_by_name: [a.c_first, a.c_last].filter(Boolean).join(' ') || null,
  sent_at: a.sent_at || null,
  sent_to: a.sent_to || null,
  sent_by_name: [a.s_first, a.s_last].filter(Boolean).join(' ') || null,
});
const SELECT = `
  select a.*, c.first_name as c_first, c.last_name as c_last, s.first_name as s_first, s.last_name as s_last
    from volunteer_attestations a
    left join users c on c.id = a.created_by
    left join users s on s.id = a.sent_by`;
export const attestationsOf = async (userId) =>
  (await q(`${SELECT} where a.user_id = :userId order by a.created_at desc, a.id desc`, { userId })).map(row);
export const findAttestation = async (id) => {
  const a = await one(`${SELECT} where a.id = :id`, { id });
  return a ? row(a) : null;
};

// Body: { from, to }; error: a message for the user
export const issueAttestation = async (userId, body, issuerId) => {
  const from = String(body.from || '');
  const to = String(body.to || '');
  if (!DAY_RE.test(from) || !DAY_RE.test(to) || to < from) return { error: 'Période invalide' };
  if (from > parisToday()) return { error: 'La période n’a pas encore commencé' };
  const f = await attestationFigures(userId, from, to);
  if (!f) return { error: 'Bénévole introuvable' };
  if (!f.total_minutes) return { error: 'Aucune séance effectuée ni sortie accompagnée sur cette période' };
  const created = await db.transaction(async (transaction) => {
    const [[a]] = await db.query(
      `insert into volunteer_attestations (number, user_id, period_from, period_to, first_date, last_date, first_name, last_name,
         sessions, students, tutoring_minutes, outings, outing_minutes, created_by)
       values ('', :userId, :from, :to, :first, :last, :firstName, :lastName, :sessions, :students, :tutoring, :outings, :outingMinutes, :issuerId)
       returning id, created_at`,
      {
        replacements: {
          userId,
          from,
          to,
          first: f.first_date,
          last: f.last_date,
          firstName: f.user.first_name,
          lastName: f.user.last_name,
          sessions: f.sessions,
          students: f.students,
          tutoring: f.tutoring_minutes,
          outings: f.outings,
          outingMinutes: f.outing_minutes,
          issuerId,
        },
        transaction,
        logging: false,
      }
    );
    const number = `ATT-${String(a.created_at.getFullYear())}-${String(a.id).padStart(4, '0')}`;
    await db.query('update volunteer_attestations set number = :number where id = :id', {
      replacements: { number, id: a.id },
      transaction,
      logging: false,
    });
    return a.id;
  });
  return { attestation: await findAttestation(created) };
};

// ---- PDF ----
const pdfText = (s) =>
  String(s || '')
    .replace(/[’‘]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, '-')
    .replace(/…/g, '...')
    .replace(/ /g, ' ')
    .replace(/[^\x20-\x7E\xA0-\xFF\n]/g, '');
const wrapText = (text, font, size, width) => {
  const lines = [];
  for (const p of pdfText(text).split('\n')) {
    let line = '';
    for (const w of p.split(' ')) {
      const t = line ? `${line} ${w}` : w;
      if (font.widthOfTextAtSize(t, size) > width && line) {
        lines.push(line);
        line = w;
      } else line = t;
    }
    lines.push(line);
  }
  return lines;
};

export const attestationPdf = async (a) => {
  const pdf = await PDFDocument.create();
  const fullName = `${a.first_name || ''} ${a.last_name || ''}`.trim();
  pdf.setTitle(`Attestation de bénévolat - ${fullName}`);
  pdf.setAuthor(ASSOCIATION);
  const regular = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const dark = rgb(0, 0.38, 0.39);
  const grey = rgb(0.35, 0.35, 0.35);
  const W = 595.28;
  const H = 841.89;
  const M = 64;
  const page = pdf.addPage([W, H]);
  let y = H - M;
  const para = (text, { size = 11, font = regular, color = rgb(0, 0, 0), x = M, gap = 6, center = false } = {}) => {
    for (const l of wrapText(text, font, size, W - x - M)) {
      const lx = center ? (W - font.widthOfTextAtSize(l, size)) / 2 : x;
      page.drawText(l, { x: lx, y: y - size, size, font, color });
      y -= size + 4;
    }
    y -= gap;
  };
  try {
    const logo = await pdf.embedPng(fs.readFileSync(path.join(__dirname, '../assets/logo-asb.png')));
    page.drawImage(logo, { x: (W - 72) / 2, y: y - 72, width: 72, height: 72 });
    y -= 90;
  } catch {}
  para('Attestation de bénévolat', { size: 22, font: bold, color: dark, center: true, gap: 2 });
  para(`N° ${a.number}`, { size: 10, color: grey, center: true, gap: 30 });

  para(
    `${SIGNATORY.name}, ${SIGNATORY.title.toLowerCase()} de l'${ASSOCIATION}, atteste que ${fullName} a participé bénévolement aux activités de l'association du ${frDate(
      a.first_date || a.from
    )} au ${frDate(a.last_date || a.to)} :`,
    { gap: 14 }
  );
  const line = (title, text) => {
    page.drawCircle({ x: M + 6, y: y - 7, size: 2.2, color: dark });
    para(title, { font: bold, x: M + 18, gap: 1 });
    para(text, { x: M + 18, gap: 10 });
  };
  if (a.sessions) {
    line(
      'Tutorat scolaire',
      `${plural(a.sessions, 'séance effectuée', 'séances effectuées')} auprès de ${plural(a.students, 'élève')}, soit ${hoursText(a.tutoring_minutes)} d'accompagnement.`
    );
  }
  if (a.outings) {
    line(
      'Sorties culturelles et scientifiques',
      `${plural(a.outings, 'sortie accompagnée', 'sorties accompagnées')}${a.outing_minutes ? `, soit ${hoursText(a.outing_minutes)}` : ''}.`
    );
  }
  y -= 4;
  para(`Soit un engagement bénévole total de ${hoursText(a.total_minutes)}.`, { font: bold, gap: 18 });
  para('Cette attestation est délivrée pour servir et valoir ce que de droit.', { gap: 30 });

  const issued = new Date(a.created_at).toLocaleDateString('fr-FR', { timeZone: 'Europe/Paris', day: 'numeric', month: 'long', year: 'numeric' });
  const x = W / 2 + 20;
  para(`Fait à Paris, le ${issued}`, { x, gap: 8 });
  para(SIGNATORY.name, { x, font: bold, gap: 0 });
  para(`${SIGNATORY.title} de l'${ASSOCIATION}`, { x, size: 10, color: grey, gap: 6 });
  if (fs.existsSync(SIGNATURE_FILE)) {
    try {
      const image = await pdf.embedPng(fs.readFileSync(SIGNATURE_FILE));
      const scale = Math.min(180 / image.width, 70 / image.height, 1);
      page.drawImage(image, { x, y: y - image.height * scale, width: image.width * scale, height: image.height * scale });
    } catch {}
  }

  page.drawLine({ start: { x: M, y: M + 18 }, end: { x: W - M, y: M + 18 }, thickness: 0.5, color: grey });
  const foot = pdfText(`${ASSOCIATION} · Attestation N° ${a.number} · établie à partir des séances et sorties enregistrées sur MyCogniverse`);
  page.drawText(foot, { x: (W - regular.widthOfTextAtSize(foot, 8)) / 2, y: M + 4, size: 8, font: regular, color: grey });
  return pdf.save();
};

const fileName = (a) =>
  `attestation-benevolat-${`${a.first_name}-${a.last_name}`
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Za-z0-9]+/g, '-')
    .toLowerCase()}-${a.number}.pdf`;
export const attestationFile = async (id) => {
  const a = await findAttestation(id);
  if (!a) return null;
  return { name: fileName(a), pdf: Buffer.from(await attestationPdf(a)) };
};

// Sent to the volunteer, on the team's decision only
export const sendAttestation = async (id, senderId) => {
  const a = await findAttestation(id);
  if (!a) return { error: 'Attestation introuvable' };
  const user = await one('select first_name, email, email2 from users where id = :id', { id: a.user_id });
  const to = user?.email2 || user?.email;
  if (!to) return { error: 'Pas d’adresse e-mail pour ce bénévole' };
  const { name, pdf } = await attestationFile(id);
  await sendEmail(
    to,
    'Votre attestation de bénévolat',
    `<p>Bonjour ${escapeHtml(user.first_name)},</p>
    <p>Vous trouverez ci-joint votre attestation de bénévolat auprès de l'${ASSOCIATION} (${hoursText(a.total_minutes)} d'engagement du ${frDate(
      a.first_date || a.from
    )} au ${frDate(a.last_date || a.to)}).</p>
    <p>Merci pour votre engagement auprès des élèves,<br>L'équipe MyCogniverse</p>`,
    [{ filename: name, content: pdf, contentType: 'application/pdf' }]
  );
  await q('update volunteer_attestations set sent_at = now(), sent_to = :to, sent_by = :senderId where id = :id', { id, to, senderId });
  return { attestation: await findAttestation(id) };
};
