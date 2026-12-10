import crypto from 'crypto';
import express from 'express';
import { sessionsToConfirm } from '../services/todo.js';
import { parisToday } from '../services/sessionLog.js';
import { clientUrl } from '../config/notify.js';

const router = express.Router();

// Clé de l'automatisation n8n (variable N8N_API_KEY). Comparaison des
// empreintes, à temps constant ; sans clé configurée, la route est fermée.
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();
const n8nAuth = (req, res, next) => {
  const expected = process.env.N8N_API_KEY;
  const given = req.headers['x-api-key'];
  if (!expected || !given || !crypto.timingSafeEqual(sha(given), sha(expected))) {
    return res.status(401).json({ error: 'Clé invalide' });
  }
  next();
};

// Prénom + initiale du nom : les élèves sont mineurs, le mail n'en dit pas plus
const short = (p) => {
  if (!p) return '—';
  const first = (p.first_name || '').trim();
  const initial = (p.last_name || '').trim().charAt(0).toUpperCase();
  return [first, initial && `${initial}.`].filter(Boolean).join(' ') || '—';
};
const addDays = (s, n) => {
  const d = new Date(`${s}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const frDay = (s) =>
  new Date(`${String(s).slice(0, 10)}T12:00:00Z`).toLocaleDateString('fr-FR', {
    weekday: 'long',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    timeZone: 'UTC',
  });

// Séances non renseignées (même liste que le bloc de « À traiter »), pour le
// récapitulatif quotidien envoyé aux admins par n8n. Lecture seule.
router.get('/api/n8n/seances-non-renseignees', n8nAuth, async (req, res) => {
  try {
    const today = parisToday();
    const rows = await sessionsToConfirm(today);
    const seances = rows
      .map((r) => ({
        eleve: short(r.student),
        tuteur: short(r.tutor),
        date: String(r.date).slice(0, 10),
        date_fr: frDay(r.date),
        creneau: r.slot ? `${r.slot.startTime}–${r.slot.endTime}` : '',
        aujourdhui: !!r.today,
      }))
      .sort((a, b) => a.date.localeCompare(b.date) || a.creneau.localeCompare(b.creneau));
    res.json({
      du: addDays(today, -14),
      au: today,
      total: seances.length,
      lien: `${clientUrl()}/binomes/seances`,
      seances,
    });
  } catch (err) {
    console.log(err);
    res.status(500).json({ error: 'Liste indisponible' });
  }
});

export default router;
