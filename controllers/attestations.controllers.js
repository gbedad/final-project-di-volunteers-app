// Attestations of volunteering (volunteer's page, managers only)
import {
  attestationFigures,
  attestationFile,
  attestationsOf,
  issueAttestation,
  schoolYear,
  sendAttestation,
  SIGNATORY,
} from '../services/attestations.js';

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const missingTable = (err, res) => {
  if (err.original?.code !== '42P01') return false;
  res.status(503).json({ error: 'Les attestations ne sont pas encore activées (migration à faire)' });
  return true;
};

// Figures of a period (default: the school year) and the attestations issued
export const getAttestations = async (req, res) => {
  try {
    const year = schoolYear();
    const from = DAY_RE.test(req.query.from || '') ? req.query.from : year.from;
    const to = DAY_RE.test(req.query.to || '') ? req.query.to : year.to;
    const figures = await attestationFigures(Number(req.params.id), from, to);
    if (!figures) return res.status(404).json({ error: 'Bénévole introuvable' });
    let list = [];
    let ready = true;
    try {
      list = await attestationsOf(Number(req.params.id));
    } catch (err) {
      if (err.original?.code !== '42P01') throw err;
      ready = false;
    }
    res.json({ figures, list, ready, signatory: SIGNATORY, years: [schoolYear(), schoolYear(`${Number(year.from.slice(0, 4))}-06-01`)] });
  } catch (err) {
    console.log(err);
    res.status(500).json({ error: 'Les attestations n’ont pas pu être chargées' });
  }
};

export const createAttestation = async (req, res) => {
  try {
    const result = await issueAttestation(Number(req.params.id), req.body || {}, req.user?.userid || null);
    if (result.error) return res.status(400).json({ error: result.error });
    res.json(result);
  } catch (err) {
    if (missingTable(err, res)) return;
    console.log(err);
    res.status(500).json({ error: 'L’attestation n’a pas pu être établie' });
  }
};

export const getAttestationPdf = async (req, res) => {
  try {
    const file = await attestationFile(Number(req.params.id));
    if (!file) return res.status(404).json({ error: 'Attestation introuvable' });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${file.name}"`);
    res.send(file.pdf);
  } catch (err) {
    console.log(err);
    res.status(500).json({ error: 'Le PDF n’a pas pu être créé' });
  }
};

// Sent to the volunteer: only on the team's click
export const postSendAttestation = async (req, res) => {
  try {
    const result = await sendAttestation(Number(req.params.id), req.user?.userid || null);
    if (result.error) return res.status(400).json({ error: result.error });
    res.json(result);
  } catch (err) {
    console.log(err);
    res.status(500).json({ error: 'L’attestation n’a pas pu être envoyée' });
  }
};
