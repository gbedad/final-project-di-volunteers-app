import express from 'express';
import dotenv from 'dotenv';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);

const __dirname = path.dirname(__filename);
console.log(__dirname);
import db from './config/database.js';
import corsOptions from './config/cors.js';
import { scheduleCohortRenewal } from './services/cohorts.js';
import { scheduleResumeNotices } from './services/pairBreaks.js';
import { scheduleSessionReminders } from './services/sessionReminders.js';
import { scheduleConsentReminders } from './services/parentalConsent.js';
import { scheduleRetention } from './services/retention.js';
import { scheduleJotformSync } from './services/jotform.js';
import { scheduleZoomSync } from './services/zoom.js';

import users_router from './routes/users.route.js';
import files_router from './routes/files.route.js';
import skills_router from './routes/skills.route.js';
import missions_router from './routes/missions.route.js';
import binomes_router from './routes/binomes.route.js';

import students_router from './routes/students_routes/students.route.js';
import student_files_router from './routes/students_routes/student-files.route.js';
import consent_router from './routes/students_routes/consent.route.js';
import convention_signing_router from './routes/conventionSigning.route.js';
import tutorials_router from './routes/tutorials.route.js';
import jotform_router from './routes/jotform.route.js';
import zoom_router from './routes/zoom.route.js';
import todo_router from './routes/todo.route.js';
import attestations_router from './routes/attestations.route.js';
import kiosk_router from './routes/kiosk.route.js';
import mcl_router from './routes/mcl.route.js';
import n8n_router from './routes/n8n.route.js';
import activities_router from './routes/activities.route.js';
import family_convention_router from './routes/familyConvention.route.js';
import accounting_router from './routes/accounting.route.js';

dotenv.config();

const app = express();
app.enable('trust proxy');
// Enable cors on all routes (allowed origins in config/cors.js)
app.use(cors(corsOptions));

app.options('*', cors(corsOptions)); // Handle preflight requests

// app.use(cors());
app.use(cookieParser());

app.use('/', express.static(__dirname + '/public'));
// Parental consent signature: larger body (signature image), parsed first
app.post('/consentement/:token', express.json({ limit: '1mb' }));
// Signatures drawn in the browser (convention)
app.post('/users/:id/convention/sign', express.json({ limit: '1mb' }));
app.post('/my/seances/:id/signature', express.json({ limit: '1mb' }));
app.post('/kiosk/seances/:id/signature', express.json({ limit: '1mb' }));
app.put('/admin/president-signature', express.json({ limit: '1mb' }));
// Cultural activities: the card's image
app.post('/admin/activites', express.json({ limit: '1mb' }));
app.patch('/admin/activites/:id', express.json({ limit: '1mb' }));
app.post('/admin/depenses/:id/justificatif', express.json({ limit: '9mb' }));
app.post('/admin/inscriptions-activites/:id/autorisation-papier', express.json({ limit: '13mb' }));
app.post('/autorisation-sortie/:token', express.json({ limit: '1mb' }));
app.post('/convention-famille/:token', express.json({ limit: '1mb' }));
app.post('/admin/students/:id/conventions-famille/papier', express.json({ limit: '13mb' }));
// Zoom webhook: signed, the signature is checked on the raw body
app.post(
  '/webhooks/zoom',
  express.json({
    verify: (req, res, buf) => {
      req.rawBody = buf.toString('utf8');
    },
  })
);
app.use(express.urlencoded({ extended: true }));
app.use(express.json());

app.use('/s3-proxy', (req, res) => {
  const s3Url =
    'https://volunteers-app.s3.eu-central-1.amazonaws.com/documents' + req.url;
  req.pipe(request(s3Url)).pipe(res);
});

// app.use(function (req, res, next) {
//   res.header('Access-Control-Allow-Origin', '*');
//   res.header(
//     'Access-Control-Allow-Headers',
//     'Origin, X-Requested-With, Content-Type, Accept'
//   );
//   next();
// });

app.use(users_router);
app.use(files_router);
app.use(skills_router);
app.use(missions_router);
app.use(binomes_router);

app.use(students_router);
app.use(student_files_router);
app.use(consent_router);
app.use(convention_signing_router);
app.use(tutorials_router);
app.use(jotform_router);
app.use(zoom_router);
app.use(todo_router);
app.use(attestations_router);
app.use(kiosk_router);
app.use(mcl_router);
app.use(n8n_router);
app.use(activities_router);
app.use(family_convention_router);
app.use(accounting_router);

// Serve static files from the Next.js build directory
app.use('/_next', express.static(path.join(__dirname, '.next')));

// Connection to database
try {
  await db.authenticate();
  console.log(
    `Database connected on port ${process.env.AIVEN_PORT} || ${process.env.DATABASE_PORT}`
  );
} catch (err) {
  console.log(err);
}

// Connection to server
// Adds the new academic year to active volunteers (checked every 6 hours)
scheduleCohortRenewal();
// No automatic alert e-mail to the tutors (decided 29/11/2026): the team
// sees the alerts ("À traiter") and decides whether to write. Turned off:
// scheduleSessionReminders (followUp.js, missing reports).
// Kept: the practical notice the day before a school return
scheduleResumeNotices();
// Practical reminder (decided 29/11/2026): on Thursday for the pairs
// without weekly slot (next week to fix); none the day before a session
scheduleSessionReminders();
scheduleConsentReminders();
scheduleRetention();
// Sessions signed on Jotform (hourly, besides the webhook)
scheduleJotformSync();
// Remote sessions held on Zoom (hourly, besides the webhook)
scheduleZoomSync();

app.listen(process.env.PORT || 3030, () => {
  console.log(`server running on port ${process.env.PORT}`);
});
