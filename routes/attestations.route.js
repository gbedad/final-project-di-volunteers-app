import express from 'express';
import { managerAuth } from '../middlewares/authAdmin.js';
import {
  createAttestation,
  getAttestationPdf,
  getAttestations,
  postSendAttestation,
} from '../controllers/attestations.controllers.js';

// Attestations of volunteering: established and sent by the team only
const router = express.Router();
router.get('/admin/volunteers/:id/attestations', managerAuth, getAttestations);
router.post('/admin/volunteers/:id/attestations', managerAuth, createAttestation);
router.get('/admin/attestations/:id/pdf', managerAuth, getAttestationPdf);
router.post('/admin/attestations/:id/send', managerAuth, postSendAttestation);

export default router;
