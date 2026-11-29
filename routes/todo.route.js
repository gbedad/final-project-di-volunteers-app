import express from 'express';
import { adminAuth, managerAuth } from '../middlewares/authAdmin.js';
import { getTodo } from '../controllers/todo.controllers.js';
import { getControls } from '../controllers/controls.controllers.js';
import { createWatchAction } from '../controllers/pairWatch.controllers.js';
import { getAnnualReport, getOutingAnalytics, getMasterclassAnalytics } from '../controllers/report.controllers.js';

const router = express.Router();
router.get('/admin/todo', adminAuth, getTodo);
// Pairs to watch: taken in charge, waiting until a day, followed again
router.post('/admin/pair-watch/:id', managerAuth, createWatchAction);
// Inconsistencies in the data
router.get('/admin/controls', adminAuth, getControls);
// Annual report for the funders
router.get('/admin/annual-report', adminAuth, getAnnualReport);
router.get('/admin/analytics/outings', adminAuth, getOutingAnalytics);
router.get('/admin/analytics/masterclasses', adminAuth, getMasterclassAnalytics);

export default router;
