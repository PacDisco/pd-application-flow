// "Finish your application" emails + withdrawn → Closed Lost. No services needed.
import assert from 'node:assert/strict';
import { startReminderAction, startCloseDate } from '../netlify/functions/_lib/start-reminders.mjs';
import { startReminderLines, startReminderContent } from '../netlify/functions/_lib/notify.mjs';
import { closeTarget, depositPaid } from '../netlify/functions/_lib/deal-close.mjs';

let passed = 0;
const t = (name, fn) => { fn(); passed += 1; console.log('  ✓', name); };
const H = 3600e3;
const now = new Date('2026-11-28T12:00:00Z');
const app = (over = {}) => ({ id: 'a', email: 'ann@example.com', first_name: 'Ann', program: 'Southeast Asia Gap Semester', term: 'Spring 2027', status: 'step1', step1_at: new Date(now - 5 * H).toISOString(), step2_at: null, paid_at: null, decision: null, reminders: {}, ...over });
const schema = { settings: {} };

t('first email 4 hours after starting', () => {
  assert.deepEqual(startReminderAction(app({ step1_at: new Date(now - 3 * H).toISOString() }), schema, now), { action: 'none', reason: 'not yet' });
  assert.deepEqual(startReminderAction(app(), schema, now), { action: 'send', stage: 1, skip: [] });
});

t('a backlog sends only the latest due email', () => {
  const a = app({ step1_at: new Date(now - 6 * 24 * H).toISOString() });
  assert.deepEqual(startReminderAction(a, schema, now), { action: 'send', stage: 3, skip: [1, 2] });
});

t('no two emails within 20 hours; up to date when sent', () => {
  const a = app({ step1_at: new Date(now - 49 * H).toISOString(), reminders: { start: { sent: { 1: { at: new Date(now - 10 * H).toISOString() } } } } });
  assert.equal(startReminderAction(a, schema, now).reason, 'sent recently');
  const b = app({ step1_at: new Date(now - 30 * H).toISOString(), reminders: { start: { sent: { 1: { at: new Date(now - 25 * H).toISOString() } } } } });
  assert.equal(startReminderAction(b, schema, now).reason, 'up to date');
});

t('stops for full application, withdrawn, decision, admissions stop, closed; closes at 14 days', () => {
  assert.equal(startReminderAction(app({ step2_at: now.toISOString() }), schema, now).action, 'none');
  assert.equal(startReminderAction(app({ status: 'withdrawn' }), schema, now).action, 'none');
  assert.equal(startReminderAction(app({ decision: { outcome: 'accepted' } }), schema, now).action, 'none');
  assert.equal(startReminderAction(app({ reminders: { stopped: { at: 'x' } } }), schema, now).action, 'none');
  assert.equal(startReminderAction(app({ reminders: { start: { closedAt: 'x' } } }), schema, now).action, 'none');
  assert.equal(startReminderAction(app({ step1_at: new Date(now - 15 * 24 * H).toISOString() }), schema, now).action, 'close');
});

t('switched off by settings or STEP1_REMINDERS=off; a disabled template is skipped', () => {
  assert.equal(startReminderAction(app(), { settings: { startReminders: { enabled: false } } }, now).reason, 'off');
  process.env.STEP1_REMINDERS = 'off';
  assert.equal(startReminderAction(app(), schema, now).reason, 'off');
  delete process.env.STEP1_REMINDERS;
  const s = { settings: { emails: { startReminder1: { enabled: false } } } };
  assert.equal(startReminderAction(app(), s, now).action, 'skip');
});

t('date lines: real start date, honest plan deadline, nothing when unknown or passed', () => {
  assert.deepEqual(startReminderLines(app(), null, now), { startLine: '', planLine: '' });
  const far = startReminderLines(app({ program: 'Fall Program' }), '2027-09-06', now);
  assert.match(far.startLine, /departs on \*\*September 6, 2027\*\*/);
  assert.match(far.planLine, /Monthly payment plans/);
  assert.match(far.planLine, /June 1, 2027/); // 97 days before
  const mid = startReminderLines(app(), '2027-02-20', now); // 84 days out
  assert.match(mid.planLine, /two instalments/);
  const near = startReminderLines(app(), '2027-02-01', now); // 65 days out: no plan deadline left
  assert.equal(near.planLine, '');
  assert.match(near.startLine, /9 weeks from now/);
  assert.deepEqual(startReminderLines(app(), '2026-11-01', now), { startLine: '', planLine: '' });
});

t('email content fills the program and link and drops empty date lines', () => {
  const c = startReminderContent(app({ answers: { preferredName: 'Annie' } }), schema, 2, { link: 'https://apply.example/?token=abc', closeDate: startCloseDate(app().step1_at), start: null, now });
  assert.equal(c.subject, 'Southeast Asia Gap Semester Spring 2027: places are limited');
  assert.match(c.text, /Hi Annie/);
  assert.match(c.html, /https:\/\/apply\.example\/\?token=abc/);
  assert.doesNotMatch(c.text, /\{planLine\}|\n\n\n/);
  const c4 = startReminderContent(app(), schema, 4, { link: 'x', closeDate: '2026-12-12T00:00:00Z', now });
  assert.match(c4.subject, /December 12/);
});

const PD_APPS = { id: '742406417', label: 'PD Applications', stages: [{ id: '1079984969', label: 'Application Received', displayOrder: 0 }, { id: '1079984975', label: 'Closed Lost', displayOrder: 1 }] };
const SPRING = { id: '74759274', label: 'Spring Semester', stages: [
  { id: '1', label: 'Application Fee Received', displayOrder: 0 }, { id: '2', label: 'Interview', displayOrder: 1 },
  { id: '3', label: 'Interview Complete', displayOrder: 2 }, { id: '4', label: 'Deposit Paid/Customer', displayOrder: 3 },
  { id: '5', label: 'Closed Won', displayOrder: 4 }, { id: '6', label: 'Closed Lost', displayOrder: 5 }, { id: '7', label: 'Cancelled', displayOrder: 6 }] };

t('withdrawn: Closed Lost in PD Applications and program pipelines; Cancelled after a deposit', () => {
  assert.equal(closeTarget(PD_APPS, '1079984969').stage.label, 'Closed Lost');
  assert.equal(closeTarget(SPRING, '3').stage.label, 'Closed Lost');
  assert.equal(closeTarget(SPRING, '4', { deposit: true }).stage.label, 'Cancelled');
  assert.equal(closeTarget(PD_APPS, '1079984969', { deposit: true }).stage.label, 'Closed Lost');
});

t('withdrawn: already-closed deals and unrecorded deposits are left alone', () => {
  assert.match(closeTarget(SPRING, '5').skip, /Closed Won/);
  assert.match(closeTarget(PD_APPS, '1079984975').skip, /Closed Lost/);
  assert.match(closeTarget(SPRING, '4').error, /Deposit Paid/);
  assert.match(closeTarget(null, '1').error, /pipeline/);
  assert.match(closeTarget({ label: 'X', stages: [{ id: '1', label: 'Open' }] }, '1').error, /no Closed Lost/);
  assert.equal(depositPaid({ deposit: { status: 'paid' } }), true);
  assert.equal(depositPaid({ schedule: [{ status: 'scheduled' }] }), false);
});

console.log(`\nstart reminders + close withdrawn: ${passed} passed`);
