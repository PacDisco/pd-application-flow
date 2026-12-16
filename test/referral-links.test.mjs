// Referral links: who qualifies, email sign-in, the invite page, friends
// recorded from the quiz and the application, HubSpot linking, the admissions
// alert, and the hourly sweep turning a deposit into a reward that's due.
// Needs TEST_PG_URL with pd-dashboard's MIGRATION-apply, -quiz, -enrolment,
// -referral and -referral-links applied.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setupDb, fakeUpstreams } from './harness.mjs';
import { cleanSettings, mergeSettings, fill, textVars, cleanCode } from '../public/referral-links-kit.mjs';

Object.assign(process.env, { HUBSPOT_TOKEN: 'x', JOTFORM_API_KEY: 'x', JOTFORM_MIRROR: 'off', HUBSPOT_SYNC: 'off', SMTP_USER: 'apply@pacificdiscovery.org', SMTP_PASS: 'x', APPLY_SITE_URL: 'https://apply.example.org', APPLY_SERVICE_KEY: 'svc-key' });
delete process.env.URL; // run syncs inline

const appSchema = JSON.parse(readFileSync(new URL('../scripts/seed-schema.json', import.meta.url)));
const { pool } = await setupDb(appSchema);
await pool.query('TRUNCATE referral_logins, referral_codes, referrals CASCADE');
await pool.query('TRUNCATE referral_events').catch(() => {});
await pool.query('TRUNCATE referral_profiles, referral_profile_images').catch(() => {});
await pool.query(`DELETE FROM referral_settings`);
await pool.query(`INSERT INTO referral_settings (id, settings) VALUES ('pd', $1)`, [JSON.stringify({ referrerReward: 400, friendDiscount: 300 })]);
const up = fakeUpstreams();
const mails = [];
const { __setTransport } = await import('../netlify/functions/_lib/notify.mjs');
__setTransport({ sendMail: async (m) => { mails.push(m); return {}; } });
const RL = await import('../netlify/functions/_lib/referral-links.mjs');
const handler = (await import('../netlify/functions/referral-links.mjs')).default;
const quiz = (await import('../netlify/functions/quiz.mjs')).default;
const apply = (await import('../netlify/functions/apply.mjs')).default;

let n = 0; const t = async (name, fn) => { await fn(); n++; console.log('  ✓', name); };
const call = async (fn, base, path, body, { method = 'POST', ip = '10.1.0.1', headers = {} } = {}) => {
  const res = await fn(new Request(`https://apply.example.org/api/${base}/${path}`, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined }), { ip });
  return { status: res.status, body: await res.json() };
};
const contactByEmail = (e) => [...up.crm.contacts.values()].find((c) => c.properties.email === e);
const lastMailTo = (e) => [...mails].reverse().find((m) => String(m.to).includes(e));

// An alum on HubSpot: Fall Semester deal at Deposit Paid/Customer.
up.crm.contacts.set('900', { id: '900', properties: { email: 'sam.alum@example.com', firstname: 'Sam', lastname: 'Rivera' } });
up.crm.deals.set('950', { id: '950', properties: { dealname: 'Sam Rivera', pipeline: '74958084', dealstage: 'f9d', pd_program: 'South America Semester' } });
up.crm.assoc.set('900', ['950']);
// An applicant who never paid a deposit.
up.crm.contacts.set('901', { id: '901', properties: { email: 'just.applied@example.com', firstname: 'Jo' } });
up.crm.deals.set('951', { id: '951', properties: { pipeline: '74958084', dealstage: 'f9i' } });
up.crm.assoc.set('901', ['951']);

await t('kit: settings merge, cleaning, placeholders, codes', () => {
  const st = mergeSettings({ referrerReward: '250', friendDiscount: '', rewardLabel: '{reward} gift card' });
  assert.equal(st.referrerReward, 250);
  assert.equal(st.friendDiscount, 500, 'blank → default');
  assert.equal(textVars(st).reward, '$250 gift card');
  assert.equal(fill('Hi {referrer}, {nope}', { referrer: 'Sam' }), 'Hi Sam, {nope}');
  const c = cleanSettings({ referrerReward: -5, notifyEmails: 'a@b.co, nope', shareMessage: 'no link here', junk: 1 });
  assert.ok(c.errors.referrerReward && c.errors.notifyEmails && c.errors.shareMessage);
  assert.equal('junk' in c.settings, false);
  assert.equal(cleanCode('Sam-K7Q2'), 'sam-k7q2');
  assert.equal(cleanCode('../x'), '');
  assert.match(RL.newCode('Zoë'), /^zoe-[a-z2-9]{4}$/);
});

await t('who qualifies: deposit-paid or later in a PD program pipeline; parents and applicants don\'t', () => {
  const fall = up.crm.pipelines.find((p) => p.label === 'Fall Semester');
  const apps = up.crm.pipelines.find((p) => p.label === 'PD Applications');
  assert.equal(RL.studentStage(fall, 'f9d')?.label, 'Deposit Paid/Customer');
  assert.equal(RL.studentStage(fall, 'f9w')?.label, 'Closed Won');
  assert.equal(RL.studentStage(fall, 'f9i'), null, 'interview');
  assert.equal(RL.studentStage(fall, 'f9x'), null, 'cancelled');
  assert.equal(RL.studentStage(apps, 'a2'), null, 'PD Applications never counts');
  assert.equal(RL.studentStage({ id: '999', label: 'Unearthed Programs', stages: [{ id: 'z', label: 'Closed Won' }] }, 'z'), null, 'other brands');
  assert.deepEqual(RL.studentDealIds([
    { toObjectId: 1, associationTypes: [{ label: 'Parent' }, { label: null }] },
    { toObjectId: 2, associationTypes: [{ label: 'Student' }] },
    { toObjectId: 3, associationTypes: [{ label: null }] },
    { toObjectId: 4, associationTypes: [{ label: 'Parent' }, { label: 'Student' }] },
  ]), ['2', '3', '4']);
});

let session; let code;
await t('request: an alum gets a sign-in email; the answer is the same for anyone', async () => {
  const r = await call(handler, 'referral-link', 'request', { email: 'Sam.Alum@example.com' });
  assert.equal(r.status, 200); assert.deepEqual(r.body, { ok: true });
  const m = lastMailTo('sam.alum@example.com');
  assert.match(m.subject, /referral link/);
  const token = /login=([\w-]+)/.exec(m.text)[1];
  const row = (await pool.query(`SELECT * FROM referral_codes WHERE email = 'sam.alum@example.com'`)).rows[0];
  code = row.code;
  assert.match(code, /^sam-[a-z2-9]{4}$/);
  assert.equal(row.hubspot_contact_id, '900');
  assert.match(row.basis, /South America Semester · Deposit Paid/);

  const no = await call(handler, 'referral-link', 'request', { email: 'just.applied@example.com' });
  assert.deepEqual(no.body, { ok: true }, 'same answer, so the page never reveals who is a student');
  assert.match(lastMailTo('just.applied@example.com').text, /couldn't find a Pacific Discovery trip/);
  assert.equal((await pool.query(`SELECT count(*)::int n FROM referral_codes WHERE email = 'just.applied@example.com'`)).rows[0].n, 0);

  const bad = await call(handler, 'referral-link', 'request', { email: 'nope' });
  assert.equal(bad.status, 422);
  const hp = await call(handler, 'referral-link', 'request', { email: 'sam.alum@example.com', hp: 'bot' });
  assert.deepEqual(hp.body, { ok: true });

  const login = await call(handler, 'referral-link', 'login', { token });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  session = login.body.session;
  assert.equal(login.body.profile.link, `https://apply.example.org/r/${code}`);
  assert.match(login.body.profile.intro, /\$400.*\$300 off/);
  assert.match(login.body.profile.shareMessage, new RegExp(`/r/${code}`));
  const again = await call(handler, 'referral-link', 'login', { token });
  assert.equal(again.status, 401, 'one-time link');
});

await t('rate limit: 5 sign-in emails per address per hour', async () => {
  for (let i = 0; i < 4; i++) await call(handler, 'referral-link', 'request', { email: 'sam.alum@example.com' }, { ip: `10.2.0.${i}` });
  const r = await call(handler, 'referral-link', 'request', { email: 'sam.alum@example.com' }, { ip: '10.2.0.9' });
  assert.equal(r.status, 429);
});

await t('me: needs the session', async () => {
  const r = await call(handler, 'referral-link', 'me', null, { method: 'GET', headers: { authorization: `Bearer ${session}` } });
  assert.equal(r.status, 200);
  assert.equal(r.body.profile.code, code);
  assert.equal((await call(handler, 'referral-link', 'me', null, { method: 'GET', headers: { authorization: 'Bearer nope' } })).status, 401);
});

await t('invite: counts a view (not in preview); unknown or turned-off codes 404', async () => {
  const r = await call(handler, 'referral-link', `invite?code=${code}`, null, { method: 'GET' });
  assert.equal(r.status, 200);
  assert.equal(r.body.invite.referrer, 'Sam R.');
  assert.equal(r.body.invite.discount, '$300');
  assert.match(r.body.invite.headline, /^Sam R\. thinks/);
  assert.doesNotMatch(JSON.stringify(r.body.invite), /\$400|thank-you/, 'no referrer reward on the friend\'s page');
  await call(handler, 'referral-link', `invite?code=${code}&preview=1`, null, { method: 'GET' });
  assert.equal((await pool.query(`SELECT clicks FROM referral_codes WHERE code = $1`, [code])).rows[0].clicks, 1);
  assert.equal((await call(handler, 'referral-link', 'invite?code=zzz-0000', null, { method: 'GET' })).status, 404);
});

await t('quiz through the link: friend recorded, linked to Sam in HubSpot', async () => {
  const quizSeed = JSON.parse(readFileSync(new URL('../scripts/quiz-seed.json', import.meta.url)));
  const answers = {};
  for (const st of quizSeed.steps) for (const sec of st.sections) for (const f of sec.fields) {
    if (f.type === 'radio' || f.type === 'select') answers[f.key] = f.options[0].label ?? f.options[0];
    if (f.type === 'checkbox') answers[f.key] = [f.options[0].label ?? f.options[0]];
  }
  const values = { ...answers, name: { first: 'Mia', last: 'Chen' }, email: 'mia@example.com', mobile: { cc: '1', number: '303 555 0123' } };
  const r = await call(quiz, 'quiz', 'submit', { values, attribution: { ref: code.toUpperCase(), last: { utm_source: 'student-referral', utm_medium: 'referral' } } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const ref = (await pool.query(`SELECT * FROM referrals WHERE lower(referred_email) = 'mia@example.com'`)).rows[0];
  assert.equal(ref.source, 'link'); assert.equal(ref.ref_code, code); assert.equal(ref.stage, 'lead');
  assert.equal(Number(ref.friend_discount), 300);
  const mia = contactByEmail('mia@example.com');
  assert.equal(mia.properties.pd_referred_by_email, 'sam.alum@example.com');
  assert.equal(mia.properties.pd_referred_by, 'Sam Rivera');
  assert.equal(mia.properties.pd_referred_by_code, code);
  assert.ok(up.crm.assocLog.some((a) => a.from === 'contacts' && a.fromId === mia.id && a.to === 'contacts' && a.toId === '900'), 'friend → referrer association');
  assert.equal(contactByEmail('sam.alum@example.com').properties.pd_referral_code, code);
  assert.match(contactByEmail('sam.alum@example.com').properties.pd_referrals_made, /<mia@example\.com> \(link\)/);
});

let appId;
await t('application through the link: same row moves to "applied"; admissions told about the discount', async () => {
  const before = mails.length;
  const r = await call(apply, 'apply', 'start', {
    values: { name: { first: 'Mia', last: 'Chen' }, preferredName: 'Mia', dob: '2008-05-06', email: 'mia@example.com', mobile: { cc: '1', number: '303 555 0123' }, gender: 'Female', program: 'South America Gap Semester', term: 'Spring 2027' },
    attribution: { ref: code },
  }, { ip: '10.3.0.1' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const rows = (await pool.query(`SELECT * FROM referrals WHERE lower(referred_email) = 'mia@example.com'`)).rows;
  assert.equal(rows.length, 1, 'one row per friend + code');
  assert.equal(rows[0].stage, 'applied');
  appId = rows[0].application_id;
  assert.ok(appId);
  const app = (await pool.query(`SELECT attribution, sync FROM applications WHERE id = $1`, [appId])).rows[0];
  assert.equal(app.attribution.ref, code);
  assert.equal(app.sync.referral.ok, true, JSON.stringify(app.sync.referral));
  const alert = mails.slice(before).find((m) => /^Referral: Mia Chen/.test(m.subject));
  assert.ok(alert, 'admissions alert');
  assert.match(alert.text, /\$300\. Take it off the HubSpot deal amount/);
  assert.match(alert.text, /won't be offered the pay-in-full discount/);
});

await t('referred applicant: no pay-in-full discount; two instalments unchanged', async () => {
  const { familyDiscounts } = await import('../netlify/functions/_lib/enrol.mjs');
  const e = (await pool.query(`SELECT enrolment FROM applications WHERE id = $1`, [appId])).rows[0].enrolment;
  assert.equal(e.referral.code, code);
  assert.equal(e.referral.friendDiscount, 300);
  const offer = { discounts: { full: 1000, two: 400 } };
  const app = { program: 'South America Gap Semester' };
  assert.deepEqual(familyDiscounts(app, { offer }, appSchema), { full: 1000, two: 400 }, 'not referred: both');
  assert.deepEqual(familyDiscounts(app, { offer, referral: e.referral }, appSchema), { full: 0, two: 400 }, 'referred: no pay-in-full');
  assert.equal(await RL.markApplicationReferred(appId, { stage: 'duplicate', ref_code: 'x' }), false, 'a duplicate never marks');
});

await t('self-referral ignored; a second link for the same friend is recorded but never rewarded', async () => {
  const s = await RL.recordFriend({ code, email: 'SAM.ALUM@example.com' });
  assert.equal(s.skipped, 'self-referral');
  const other = await RL.ensureCode({ email: 'kai@example.com', first: 'Kai', createdBy: 'Jake' });
  const dup = await RL.recordFriend({ code: other.code, email: 'mia@example.com', first: 'Mia' });
  assert.equal(dup.stage, 'duplicate'); assert.equal(dup.reward_status, 'void');
  assert.match(dup.reward_note, new RegExp(code));
});

await t('sweep: deposit → "enrolled", no reward; paid in full → reward due (once), emails', async () => {
  let out = await RL.runSweep();
  assert.equal(out.due, 0);
  await pool.query(`UPDATE applications SET enrolment = enrolment || '{"deposit":{"status":"paid","amount":2250},"schedule":[{"kind":"deposit","amount":2250,"status":"paid"},{"kind":"instalment","amount":5000,"status":"scheduled"}]}'::jsonb WHERE id = $1`, [appId]);
  await pool.query(`UPDATE referrals SET checked_at = NULL`);
  out = await RL.runSweep();
  assert.equal(out.due, 0, 'a deposit alone earns nothing');
  let ref = (await pool.query(`SELECT * FROM referrals WHERE application_id = $1`, [appId])).rows[0];
  assert.equal(ref.stage, 'enrolled'); assert.equal(ref.reward_status, 'none');
  await pool.query(`UPDATE applications SET enrolment = jsonb_set(enrolment, '{schedule,1,status}', '"paid"') WHERE id = $1`, [appId]);
  await pool.query(`UPDATE referrals SET checked_at = NULL`);
  const before = mails.length;
  out = await RL.runSweep();
  assert.equal(out.due, 1, JSON.stringify(out));
  ref = (await pool.query(`SELECT * FROM referrals WHERE application_id = $1`, [appId])).rows[0];
  assert.equal(ref.stage, 'paid in full'); assert.equal(ref.reward_status, 'due'); assert.equal(Number(ref.reward_amount), 400);
  const sent = mails.slice(before);
  assert.ok(sent.find((m) => /Referral reward due: Sam Rivera \(\$400\)/.test(m.subject) && /paid their tuition in full/.test(m.text)));
  assert.ok(sent.find((m) => m.to === 'sam.alum@example.com' && /Mia is going/.test(m.subject)));
  await pool.query(`UPDATE referrals SET checked_at = NULL`);
  assert.equal((await RL.runSweep()).due, 0, 'never twice');
  const me = await call(handler, 'referral-link', 'me', null, { method: 'GET', headers: { authorization: `Bearer ${session}` } });
  assert.deepEqual(me.body.profile.referrals.map((r) => [r.name, r.stage, r.reward]), [['Mia C.', 'Enrolled and paid', 'On its way']]);
});

await t('HubSpot-only: Deposit Paid stage → enrolled; Closed Won → reward due', async () => {
  const kai = await RL.codeByEmail('kai@example.com');
  up.crm.contacts.set('960', { id: '960', properties: { email: 'leo@example.com', firstname: 'Leo' } });
  up.crm.deals.set('961', { id: '961', properties: { pipeline: '694619955', dealstage: 's9d', pd_program: 'Bali Summer Program', amount: '9000' } });
  up.crm.assoc.set('960', ['961']);
  const ref = await RL.recordFriend({ code: kai.code, email: 'leo@example.com', first: 'Leo' });
  await pool.query(`UPDATE referrals SET referred_contact_id = '960' WHERE id = $1`, [ref.id]);
  let out = await RL.runSweep({ ids: [ref.id] });
  assert.equal(out.due, 0);
  assert.equal((await pool.query(`SELECT stage FROM referrals WHERE id = $1`, [ref.id])).rows[0].stage, 'enrolled');
  up.crm.deals.get('961').properties.dealstage = 's9w';
  out = await RL.runSweep({ ids: [ref.id] });
  assert.equal(out.due, 1);
});

await t('dealProgress: payments logged on the deal that cover its amount count as paid in full', () => {
  const pipes = up.crm.pipelines;
  const deal = (props) => ({ id: '1', properties: { pipeline: '74958084', dealstage: 'f9d', amount: '10000', ...props } });
  assert.equal(RL.dealProgress([deal({})], pipes).stage, 'enrolled');
  assert.equal(RL.dealProgress([deal({ payment_1: '2500, pi_1, 2026-10-01', payment_2: '7500, wise, 2026-11-01' })], pipes).stage, 'paid in full');
  assert.equal(RL.dealProgress([deal({ dealstage: 'f9i' })], pipes), null);
});

await t('kit: kinds, % commission on tuition paid, per-agent override', async () => {
  const { mergeSettings: M, settingsFor, rewardFor, textVars: TV, cleanCommission, cleanSettings: CS } = await import('../public/referral-links-kit.mjs');
  const st = M({ kinds: { agent: { commission: '12' }, instructor: { commission: 300, friendDiscount: 0 } } });
  const agent = settingsFor(st, 'agent');
  assert.deepEqual([agent.commissionType, agent.commission, agent.friendDiscount], ['percent', 12, 0]);
  assert.deepEqual(rewardFor(agent, 14250), { amount: 1710, basis: '12% of $14,250' });
  assert.equal(TV(agent).reward, 'a commission of 12% of tuition paid');
  const over = settingsFor(st, 'agent', { commission_type: 'fixed', commission_value: '750' });
  assert.deepEqual(rewardFor(over, 14250), { amount: 750, basis: 'fixed' });
  assert.equal(settingsFor(st, 'instructor').commission, 300);
  assert.equal(settingsFor(st, 'nonsense').kind, 'student');
  assert.ok(cleanCommission('percent', 150).error);
  assert.deepEqual(cleanCommission('fixed', ''), { type: null, value: null });
  assert.ok(CS({ kinds: { agent: { commissionType: 'percent', commission: 101 } } }).errors['agent.commission']);
});

await t('agent: own invite wording, no discount (keeps pay-in-full), % of tuition PAID when paid in full', async () => {
  await pool.query(`UPDATE referral_settings SET settings = settings || $1::jsonb WHERE id = 'pd'`, [JSON.stringify({ kinds: { agent: { commission: 10 } } })]);
  RL.__resetSettings();
  await pool.query(`INSERT INTO referral_codes (code, email, first_name, last_name, referrer_kind, org_name, created_by) VALUES ('heleen-abcd', 'heleen@agency.nl', 'Heleen', 'Visser', 'agent', 'Weg-Wijs', 'Jake')`);
  const inv = (await call(handler, 'referral-link', 'invite?code=heleen-abcd', null, { method: 'GET' })).body.invite;
  assert.equal(inv.kind, 'agent');
  assert.match(inv.body, /^Heleen V\. from Weg-Wijs recommends Pacific Discovery/);
  assert.equal(inv.discount, '', 'no discount badge');
  assert.doesNotMatch(JSON.stringify(inv), /commission|10%/);
  // An application through Heleen's link, paid in full: $9,000 deal, $8,800 actually paid (discounts) → 10% = $880.
  const r = await call(apply, 'apply', 'start', {
    values: { name: { first: 'Noa', last: 'Bakker' }, preferredName: 'Noa', dob: '2008-02-03', email: 'noa@example.nl', mobile: { cc: '31', number: '612345678' }, gender: 'Female', program: 'South America Gap Semester', term: 'Spring 2027' },
    attribution: { ref: 'heleen-abcd' },
  }, { ip: '10.4.0.1' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const ref = (await pool.query(`SELECT * FROM referrals WHERE referred_email = 'noa@example.nl'`)).rows[0];
  assert.equal(ref.referrer_kind, 'agent'); assert.equal(ref.referrer_type, 'Agent (referral link)'); assert.equal(Number(ref.friend_discount), 0);
  const app = (await pool.query(`SELECT id, enrolment, hubspot_deal_id FROM applications WHERE id = $1`, [ref.application_id])).rows[0];
  assert.equal(app.enrolment?.referral, undefined, 'no friend discount → pay-in-full discount stays');
  const alert = [...mails].reverse().find((m) => /^Referral: Noa Bakker/.test(m.subject));
  assert.match(alert.text, /Heleen Visser \(agent, Weg-Wijs\)/);
  assert.match(alert.text, /Commission: 10% of tuition paid/);
  assert.match(alert.text, /No friend discount/);
  up.crm.deals.set(app.hubspot_deal_id || '980', { id: app.hubspot_deal_id || '980', properties: { pipeline: '74958084', dealstage: 'f9w', amount: '9000', payment_1: '2500, pi_1, 2026-10-01', payment_2: '6300, wise, 2026-11-01' } });
  if (!app.hubspot_deal_id) await pool.query(`UPDATE applications SET hubspot_deal_id = '980' WHERE id = $1`, [app.id]);
  await pool.query(`UPDATE applications SET enrolment = '{"deposit":{"status":"paid"},"schedule":[{"kind":"deposit","amount":2500,"status":"paid"},{"kind":"balance","amount":6300,"status":"paid"}]}'::jsonb WHERE id = $1`, [app.id]);
  const before = mails.length;
  const out = await RL.runSweep({ ids: [ref.id] });
  assert.equal(out.due, 1, JSON.stringify(out));
  const due = (await pool.query(`SELECT reward_amount, reward_basis FROM referrals WHERE id = $1`, [ref.id])).rows[0];
  assert.equal(Number(due.reward_amount), 880);
  assert.equal(due.reward_basis, '10% of $8,800 paid');
  const sent = mails.slice(before);
  assert.ok(sent.find((m) => /^Commission due: Heleen Visser \(\$880\)/.test(m.subject) && /10% of \$8,800 paid/.test(m.text)));
  assert.match(sent.find((m) => m.to === 'heleen@agency.nl').text, /\$880 commission is on its way; it will be paid under your agreement/);
});

await t('agent override: a fixed amount from their MoU beats the default %', async () => {
  await pool.query(`INSERT INTO referral_codes (code, email, first_name, referrer_kind, commission_type, commission_value) VALUES ('stephanie-wxyz', 'steph@agency.nl', 'Stephanie', 'agent', 'fixed', 1000)`);
  const ref = await RL.recordFriend({ code: 'stephanie-wxyz', email: 'jip@example.nl', first: 'Jip' });
  up.crm.contacts.set('990', { id: '990', properties: { email: 'jip@example.nl' } });
  up.crm.deals.set('991', { id: '991', properties: { pipeline: '74958084', dealstage: 'f9w', amount: '12000' } });
  up.crm.assoc.set('990', ['991']);
  await pool.query(`UPDATE referrals SET referred_contact_id = '990' WHERE id = $1`, [ref.id]);
  await RL.runSweep({ ids: [ref.id] });
  const due = (await pool.query(`SELECT reward_status, reward_amount, reward_basis FROM referrals WHERE id = $1`, [ref.id])).rows[0];
  assert.deepEqual([due.reward_status, Number(due.reward_amount), due.reward_basis], ['due', 1000, null]);
});

await t('instructor: fixed bonus, own wording, discount from instructor settings', async () => {
  await pool.query(`INSERT INTO referral_codes (code, email, first_name, last_name, referrer_kind) VALUES ('tama-qrst', 'tama@pd.org', 'Tama', 'Ngata', 'instructor')`);
  const inv = (await call(handler, 'referral-link', 'invite?code=tama-qrst', null, { method: 'GET' })).body.invite;
  assert.match(inv.body, /^Tama N\. leads Pacific Discovery programs/);
  assert.equal(inv.discount, '$500');
  const ref = await RL.recordFriend({ code: 'tama-qrst', email: 'ari@example.com', first: 'Ari' });
  assert.equal(Number(ref.friend_discount), 500); assert.equal(ref.referrer_kind, 'instructor');
  up.crm.contacts.set('995', { id: '995', properties: { email: 'ari@example.com' } });
  up.crm.deals.set('996', { id: '996', properties: { pipeline: '74958084', dealstage: 'f9w', amount: '12000' } });
  up.crm.assoc.set('995', ['996']);
  await pool.query(`UPDATE referrals SET referred_contact_id = '995' WHERE id = $1`, [ref.id]);
  const before = mails.length;
  await RL.runSweep({ ids: [ref.id] });
  assert.equal(Number((await pool.query(`SELECT reward_amount FROM referrals WHERE id = $1`, [ref.id])).rows[0].reward_amount), 250);
  assert.ok(mails.slice(before).find((m) => /^Referral bonus due: Tama Ngata \(\$250\)/.test(m.subject)));
});

await t('advisor: no fee and no discount, even if set; student keeps pay-in-full; paid in full closes it quietly', async () => {
  // Someone tries to give advisors (and agents) money or discounts in settings, or a per-code override: all ignored.
  await pool.query(`UPDATE referral_settings SET settings = settings || $1::jsonb WHERE id = 'pd'`, [JSON.stringify({ kinds: { advisor: { commission: 300, friendDiscount: 400 }, agent: { commission: 10, friendDiscount: 250 } } })]);
  RL.__resetSettings();
  const st = mergeSettings({ kinds: { advisor: { commission: 300, friendDiscount: 400 }, agent: { friendDiscount: 250 } } });
  assert.equal(st.kinds.advisor.commission, 0); assert.equal(st.kinds.advisor.friendDiscount, 0); assert.equal(st.kinds.agent.friendDiscount, 0);
  await pool.query(`INSERT INTO referral_codes (code, email, first_name, last_name, referrer_kind, org_name, commission_type, commission_value, created_by)
    VALUES ('holly-hjkl', 'holly@interimprograms.com', 'Holly', 'Bull', 'advisor', 'Interim Programs', 'fixed', 750, 'Jake')`);
  const inv = (await call(handler, 'referral-link', 'invite?code=holly-hjkl', null, { method: 'GET' })).body.invite;
  assert.equal(inv.kind, 'advisor');
  assert.match(inv.body, /^Holly B\. from Interim Programs recommends Pacific Discovery/);
  assert.equal(inv.discount, '', 'no discount badge');
  assert.doesNotMatch(JSON.stringify(inv), /\$|fee|commission|reward/i);
  const row = (await pool.query(`SELECT * FROM referral_codes WHERE code = 'holly-hjkl'`)).rows[0];
  const prof = await RL.profile(row);
  assert.equal(prof.noReward, true); assert.equal(prof.reward, '');
  assert.match(prof.smallPrint, /no referral fee or referral discount/);
  assert.match(RL.loginEmail(row, 'tok', await RL.settings()).text, /follow their progress/);
  // An application through Holly's link: recorded, no friend discount, pay-in-full discount kept.
  const r = await call(apply, 'apply', 'start', {
    values: { name: { first: 'Maya', last: 'Chen' }, preferredName: 'Maya', dob: '2008-05-06', email: 'maya@example.com', mobile: { cc: '1', number: '4155550123' }, gender: 'Female', program: 'South America Gap Semester', term: 'Spring 2027' },
    attribution: { ref: 'holly-hjkl' },
  }, { ip: '10.4.0.9' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const ref = (await pool.query(`SELECT * FROM referrals WHERE referred_email = 'maya@example.com'`)).rows[0];
  assert.equal(ref.referrer_kind, 'advisor'); assert.equal(ref.referrer_type, 'Advisor (referral link)'); assert.equal(Number(ref.friend_discount), 0);
  const app = (await pool.query(`SELECT id, enrolment FROM applications WHERE id = $1`, [ref.application_id])).rows[0];
  assert.equal(app.enrolment?.referral, undefined, 'pay-in-full discount stays');
  assert.match([...mails].reverse().find((m) => /^Referral: Maya Chen/.test(m.subject)).text, /No friend discount/);
  // Paid in full: nothing due, no "due" alert, a plain thank-you to Holly, and the sweep stops checking.
  await pool.query(`UPDATE applications SET enrolment = '{"deposit":{"status":"paid"},"schedule":[{"kind":"deposit","amount":2500,"status":"paid"},{"kind":"balance","amount":9000,"status":"paid"}]}'::jsonb WHERE id = $1`, [app.id]);
  const before = mails.length;
  const out = await RL.runSweep({ ids: [ref.id] });
  assert.equal(out.due, 0, JSON.stringify(out));
  const done = (await pool.query(`SELECT reward_status, reward_amount, stage FROM referrals WHERE id = $1`, [ref.id])).rows[0];
  assert.deepEqual([done.reward_status, done.reward_amount, done.stage], ['n/a', null, 'paid in full']);
  const sent = mails.slice(before);
  assert.ok(!sent.find((m) => /due:/i.test(m.subject)), 'no due alert');
  const thanks = sent.find((m) => m.to === 'holly@interimprograms.com');
  assert.match(thanks.subject, /^Maya is going with Pacific Discovery!/);
  assert.doesNotMatch(thanks.text, /\$|reward|commission|on its way/i);
  assert.equal((await pool.query(`SELECT count(*)::int n FROM referral_events WHERE code = 'holly-hjkl' AND type = 'reward_due'`)).rows[0].n, 0);
  await RL.runSweep({ ids: [ref.id] });
  assert.equal(mails.slice(before).filter((m) => m.to === 'holly@interimprograms.com').length, 1, 'once only');
  await pool.query(`UPDATE referral_settings SET settings = settings - 'kinds' WHERE id = 'pd'`); RL.__resetSettings();
});

await t('materials: per referrer type, texts filled with their link, downloads counted, QR code', async () => {
  await pool.query('TRUNCATE referral_materials');
  await pool.query(`INSERT INTO referral_materials (title, mode, url, file_name, file_size, kinds, sort) VALUES
    ('Program brochure', 'file', 'https://cdn.example/brochure.pdf', 'brochure.pdf', 2400000, '{}', 1),
    ('Agent pack', 'file', 'https://cdn.example/agent.pdf', 'agent.pdf', 900000, '{agent}', 2),
    ('Canva templates', 'link', 'https://canva.example/t', NULL, NULL, '{student,agent}', 3),
    ('Old flyer', 'file', 'https://cdn.example/old.pdf', 'old.pdf', 1, '{}', 4)`);
  await pool.query(`UPDATE referral_materials SET active = false WHERE title = 'Old flyer'`);
  await pool.query(`INSERT INTO referral_materials (title, mode, body, kinds, sort) VALUES ('Email to families', 'text', 'Hi! Have a look at Pacific Discovery: {link} ({referrer}{org})', '{agent}', 5)`);
  const agentRow = await RL.codeRow('heleen-abcd');
  const ap = await RL.profile(agentRow);
  assert.deepEqual(ap.materials.map((m) => m.title), ['Program brochure', 'Agent pack', 'Canva templates', 'Email to families']);
  const txt = ap.materials.find((m) => m.mode === 'text');
  assert.equal(txt.text, 'Hi! Have a look at Pacific Discovery: https://apply.example.org/r/heleen-abcd (Heleen from Weg-Wijs)');
  assert.equal(txt.href, undefined);
  const brochure = ap.materials[0];
  assert.match(brochure.href, /\/api\/referral-link\/material\?id=/); assert.equal(brochure.size, 2400000);
  assert.match(ap.qr.png, /qr\?code=heleen-abcd&format=png/);
  const kai = await RL.codeByEmail('kai@example.com'); // student
  assert.deepEqual((await RL.profile(kai)).materials.map((m) => m.title), ['Program brochure', 'Canva templates']);
  const tama = await RL.codeRow('tama-qrst'); // instructor
  assert.deepEqual((await RL.profile(tama)).materials.map((m) => m.title), ['Program brochure']);
  // Download: counted, then redirected to the file.
  const id = brochure.id;
  const res = await handler(new Request(`https://apply.example.org/api/referral-link/material?id=${id}`), { ip: '1.1.1.1' });
  assert.equal(res.status, 302); assert.equal(res.headers.get('location'), 'https://cdn.example/brochure.pdf');
  assert.equal((await pool.query(`SELECT downloads FROM referral_materials WHERE id = $1`, [id])).rows[0].downloads, 1);
  const off = (await pool.query(`SELECT id FROM referral_materials WHERE title = 'Old flyer'`)).rows[0].id;
  assert.equal((await handler(new Request(`https://apply.example.org/api/referral-link/material?id=${off}`), {})).status, 404);
  assert.equal((await handler(new Request(`https://apply.example.org/api/referral-link/material?id=nope`), {})).status, 404);
  // QR code.
  const png = await handler(new Request('https://apply.example.org/api/referral-link/qr?code=heleen-abcd&format=png&download=1'), {});
  assert.equal(png.status, 200); assert.equal(png.headers.get('content-type'), 'image/png');
  assert.match(png.headers.get('content-disposition'), /attachment; filename="pacific-discovery-heleen-abcd\.png"/);
  const buf = Buffer.from(await png.arrayBuffer()); assert.equal(buf.subarray(1, 4).toString(), 'PNG');
  const svg = await handler(new Request('https://apply.example.org/api/referral-link/qr?code=heleen-abcd&format=svg'), {});
  assert.match(await svg.text(), /^<svg/);
  assert.equal((await handler(new Request('https://apply.example.org/api/referral-link/qr?code=zzz-0000'), {})).status, 404);
});

await t('emails to referrers: preview, test, send by type, personalised, skip opted-out/off, once only', async () => {
  const EM = await import('../netlify/functions/_lib/referral-emails.mjs');
  await pool.query('TRUNCATE referral_emails CASCADE');
  await pool.query(`UPDATE referral_codes SET email_opt_out = false, active = true`);
  await pool.query(`UPDATE referral_codes SET org_name = 'Stap Verder' WHERE code = 'stephanie-wxyz'`);
  assert.match(EM.validate({ subject: 'Hi', body: 'x {nope}' }), /Unknown placeholder: \{nope\}/);
  assert.equal(EM.textToHtml('Hi\n\nSee https://x.org/a.\nThanks').includes('<a href="https://x.org/a"'), true);
  const svc = { headers: { 'x-apply-key': 'svc-key' } };
  const draft = { subject: 'New materials for you, {first_name}', body: 'Hi {first_name}{org},\n\nYour link: {link}\nYour page: {page}\nYou earn {reward}.', kinds: ['agent'] };
  // Preview: agents only.
  const pv = (await call(handler, 'referral-link', 'email-preview', draft, svc)).body;
  const agents = (await pool.query(`SELECT count(*)::int n FROM referral_codes WHERE referrer_kind = 'agent' AND active`)).rows[0].n;
  assert.equal(pv.count, agents); assert.ok(agents >= 2);
  assert.match(pv.sample.subject, /^New materials for you, /);
  assert.match(pv.sample.text, /\/r\/[a-z0-9-]+/);
  assert.match(pv.sample.html, /Unsubscribe/);
  // Test copy goes to the staff member only.
  const before = mails.length;
  const tst = await call(handler, 'referral-link', 'email-test', { ...draft, to: 'megan@pacificdiscovery.org' }, svc);
  assert.equal(tst.status, 200);
  assert.equal(mails.length, before + 1); assert.match(mails.at(-1).subject, /^\[TEST\] /); assert.equal(mails.at(-1).to, 'megan@pacificdiscovery.org');
  // One agent unsubscribes, one link is turned off after the list is made.
  const [a1, a2] = (await pool.query(`SELECT code FROM referral_codes WHERE referrer_kind = 'agent' ORDER BY created_at`)).rows.map((r) => r.code);
  const unsubRes = await handler(new Request(EM.unsubUrl(a1)), {});
  assert.equal(unsubRes.status, 200); assert.match(await unsubRes.text(), /unsubscribed/);
  assert.equal((await handler(new Request(`https://apply.example.org/api/referral-link/unsubscribe?c=${a2}&t=wrong`), {})).status, 400);
  const pv2 = (await call(handler, 'referral-link', 'email-preview', draft, svc)).body;
  assert.equal(pv2.count, agents - 1, 'unsubscribed people are left out');
  // Send (inline in tests).
  const sendStart = mails.length;
  const sent = await call(handler, 'referral-link', 'email-send', { ...draft, by: 'Megan' }, svc);
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal(sent.body.mode, 'inline');
  const out = mails.slice(sendStart);
  assert.equal(out.length, agents - 1);
  assert.ok(!out.some((m) => m.to === (pv.sample.to === 'x' ? '' : undefined)));
  assert.ok(!out.some((m) => /heleen@agency\.nl/.test(m.to) && a1 === 'heleen-abcd'), 'unsubscribed agent not emailed');
  for (const m of out) {
    const row = (await pool.query(`SELECT code, first_name, org_name FROM referral_codes WHERE lower(email) = lower($1)`, [m.to])).rows[0];
    assert.equal(m.subject, `New materials for you, ${row.first_name}`);
    assert.ok(m.text.startsWith(`Hi ${row.first_name}${row.org_name ? ` from ${row.org_name}` : ''},`), m.text.slice(0, 60));
    assert.match(m.text, new RegExp(`Your link: https://apply\\.example\\.org/r/${row.code}`));
    assert.match(m.text, /Your page: https:\/\/apply\.example\.org\/referrals\?login=[\w-]+/);
    assert.match(m.text, /You earn a commission of/);
    assert.match(m.headers['List-Unsubscribe'], new RegExp(`unsubscribe\\?c=${row.code}&t=`));
  }
  const e = (await pool.query(`SELECT * FROM referral_emails WHERE id = $1`, [sent.body.email.id])).rows[0];
  assert.equal(e.status, 'sent'); assert.equal(e.sent, agents - 1); assert.equal(e.total, agents - 1); assert.equal(e.created_by, 'Megan');
  // Running again sends nothing more.
  const again = await EM.run(e.id, { gapMs: 0 });
  assert.equal(again.thisRun.sent, 0);
  // A link turned off between saving and sending is skipped.
  await pool.query(`UPDATE referral_codes SET email_opt_out = false`);
  const e2 = await EM.create({ subject: 'Hi {first_name}', body: 'Hello', kinds: ['agent'] });
  await pool.query(`UPDATE referral_codes SET active = false WHERE code = $1`, [a2]);
  const r2 = await EM.run(e2.id, { gapMs: 0 });
  assert.equal(r2.skipped, 1);
  assert.equal((await pool.query(`SELECT error FROM referral_email_recipients WHERE email_id = $1 AND code = $2`, [e2.id, a2])).rows[0].error, 'link turned off');
  await pool.query(`UPDATE referral_codes SET active = true WHERE code = $1`, [a2]);
  // Cancel.
  const e3 = await EM.create({ subject: 'x', body: 'y', kinds: [] });
  assert.equal((await EM.cancel(e3.id)).ok, true);
  assert.equal((await EM.run(e3.id, { gapMs: 0 })).cancelled, true);
  // Needs the service key.
  assert.equal((await call(handler, 'referral-link', 'email-send', draft)).status, 403);
});

await t('activity: sign-ins, visits (with source), shares, downloads, QR, referrals, stages, rewards, emails', async () => {
  const ev = async (code, type) => (await pool.query(`SELECT detail FROM referral_events WHERE code = $1 AND type = $2 ORDER BY id`, [code, type])).rows.map((r) => r.detail);
  assert.equal(RL.visitSource('https://l.instagram.com/?u=x'), 'Instagram');
  assert.equal(RL.visitSource('https://web.whatsapp.com/'), 'WhatsApp');
  assert.equal(RL.visitSource(''), 'direct');
  assert.equal(RL.visitSource('https://www.somesite.nz/page'), 'somesite.nz');
  const sam = (await pool.query(`SELECT code FROM referral_codes WHERE email = 'sam.alum@example.com'`)).rows[0].code;
  await pool.query(`UPDATE referral_codes SET active = true WHERE code = $1`, [sam]);
  assert.ok((await ev(sam, 'joined')).length === 1, 'joined when the link was made');
  assert.ok((await ev(sam, 'signin')).length >= 1);
  // A visit from WhatsApp; previews aren't logged.
  await call(handler, 'referral-link', `invite?code=${sam}&from=${encodeURIComponent('https://web.whatsapp.com/')}`, null, { method: 'GET' });
  await call(handler, 'referral-link', `invite?code=${sam}&preview=1`, null, { method: 'GET' });
  assert.deepEqual((await ev(sam, 'visit')).map((d) => d.from), ['direct', 'WhatsApp']);
  // Shares need their session.
  const tok = await RL.loginToken(await RL.codeRow(sam));
  const { session } = await RL.exchangeLogin(tok);
  assert.equal((await call(handler, 'referral-link', 'track', { type: 'share', channel: 'whatsapp' }, { headers: { authorization: `Bearer ${session}` } })).status, 200);
  assert.equal((await call(handler, 'referral-link', 'track', { type: 'share', channel: 'whatsapp' })).status, 401);
  assert.equal((await call(handler, 'referral-link', 'track', { type: 'share', channel: 'carrier-pigeon' }, { headers: { authorization: `Bearer ${session}` } })).status, 422);
  assert.deepEqual((await ev(sam, 'share')).map((d) => d.channel), ['whatsapp']);
  // Download with their code; QR download.
  const m = (await RL.profile(await RL.codeRow(sam))).materials.find((x) => x.href);
  assert.match(m.href, new RegExp(`&c=${sam}$`));
  await handler(new Request(m.href), {});
  assert.equal((await ev(sam, 'download'))[0].title, m.title);
  await handler(new Request(`https://apply.example.org/api/referral-link/qr?code=${sam}&format=svg&download=1`), {});
  assert.deepEqual((await ev(sam, 'qr')).map((d) => d.format), ['svg']);
  // Referrals and how far they got (from the earlier tests).
  const referred = await ev(sam, 'referred');
  assert.deepEqual(referred.map((d) => [d.friend, d.via]), [['Mia C.', 'quiz']]);
  assert.deepEqual((await ev(sam, 'stage')).map((d) => d.stage), ['applied', 'enrolled', 'paid in full']);
  assert.equal((await ev(sam, 'reward_due'))[0].amount, 400);
  // Emails and unsubscribes (from the email test).
  const agentEmails = (await pool.query(`SELECT count(*)::int n FROM referral_events WHERE type = 'email'`)).rows[0].n;
  assert.ok(agentEmails >= 1);
  assert.equal((await pool.query(`SELECT count(*)::int n FROM referral_events WHERE type = 'unsubscribe'`)).rows[0].n, 1);
});

await t('invite pages: agents edit headline/text/logo/contact; approval; reject with note; approve; reset; lock', async () => {
  const PR = await import('../netlify/functions/_lib/referral-profiles.mjs');
  await pool.query(`UPDATE referral_codes SET active = true WHERE code IN ('heleen-abcd', 'tama-qrst')`);
  RL.__resetSettings();
  const heleen = await RL.codeRow('heleen-abcd');
  const login = async (row) => (await RL.exchangeLogin(await RL.loginToken(row))).session;
  const hs = await login(heleen);
  const auth = { headers: { authorization: `Bearer ${hs}` } };
  const svc = { headers: { 'x-apply-key': 'svc-key' } };
  // Agents can edit by default; instructors can't.
  const st0 = (await call(handler, 'referral-link', 'me', null, { method: 'GET', ...auth })).body.profile.page;
  assert.equal(st0.allowed, true); assert.equal(st0.approval, true);
  assert.match(st0.standard.headline, /^Heleen V\. recommends Pacific Discovery/);
  const tama = await RL.codeRow('tama-qrst');
  assert.equal((await PR.pageState(tama)).allowed, false);
  assert.equal((await call(handler, 'referral-link', 'page-save', { headline: 'x' }, { headers: { authorization: `Bearer ${await login(tama)}` } })).status, 403);
  // Validation.
  const bad = await call(handler, 'referral-link', 'page-save', { text: 'Kijk op www.weg-wijs.nl', email: 'nope' }, auth);
  assert.equal(bad.status, 422); assert.ok(bad.body.errors.text && bad.body.errors.email);
  // Images: real PNG ok; a text file pretending to be PNG, or an SVG, isn't.
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  const img = await call(handler, 'referral-link', 'page-image', { mime: 'image/png', data: png.toString('base64') }, auth);
  assert.equal(img.status, 200, JSON.stringify(img.body));
  assert.equal((await call(handler, 'referral-link', 'page-image', { mime: 'image/png', data: Buffer.from('<script>').toString('base64') }, auth)).status, 422);
  assert.equal((await call(handler, 'referral-link', 'page-image', { mime: 'image/svg+xml', data: Buffer.from('<svg/>').toString('base64') }, auth)).status, 422);
  // Submit → waits for approval; friends still see the standard page; admissions told.
  const before = mails.length;
  const draft = { headline: 'Heleen van Weg-Wijs raadt Pacific Discovery aan', text: 'Hallo! Wij helpen je graag met je tussenjaar. Je krijgt {discount} korting. ({reward})',
    email: 'Heleen@Agency.nl', whatsapp: '+31 6 1234 5678', website: 'weg-wijs.nl', imageId: img.body.id };
  const sub = await call(handler, 'referral-link', 'page-save', draft, auth);
  assert.equal(sub.status, 200, JSON.stringify(sub.body)); assert.equal(sub.body.waiting, true);
  assert.equal(sub.body.state.status, 'pending'); assert.equal(sub.body.state.pending.website, 'https://weg-wijs.nl/');
  assert.ok(mails.slice(before).find((m) => /^Invite page changes to approve: Heleen Visser \(Weg-Wijs\)/.test(m.subject)));
  let inv = (await call(handler, 'referral-link', 'invite?code=heleen-abcd&preview=1', null, { method: 'GET' })).body.invite;
  assert.match(inv.headline, /^Heleen V\. recommends/); assert.equal(inv.contact.email, '');
  // Reject needs a note; then it's emailed to them and shown on their page.
  assert.equal((await call(handler, 'referral-link', 'page-review', { code: 'heleen-abcd', decision: 'reject' }, svc)).status, 422);
  const m0 = mails.length;
  assert.equal((await call(handler, 'referral-link', 'page-review', { code: 'heleen-abcd', decision: 'reject', note: 'Please take out the reward placeholder.', by: 'Megan' }, svc)).status, 200);
  assert.match(mails.slice(m0).find((m) => m.to === 'heleen@agency.nl').text, /couldn't publish[\s\S]*take out the reward placeholder/);
  assert.equal((await PR.pageState(heleen)).reviewNote, 'Please take out the reward placeholder.');
  // They fix it and resubmit; approve → live.
  await call(handler, 'referral-link', 'page-save', { ...draft, text: 'Hallo! Wij helpen je graag met je tussenjaar. Je krijgt {discount} korting.\n\n\n\nGroetjes' }, auth);
  assert.equal((await call(handler, 'referral-link', 'page-review', { code: 'heleen-abcd', decision: 'approve', by: 'Megan' }, svc)).status, 200);
  inv = (await call(handler, 'referral-link', 'invite?code=heleen-abcd&preview=1', null, { method: 'GET' })).body.invite;
  assert.equal(inv.headline, 'Heleen van Weg-Wijs raadt Pacific Discovery aan');
  assert.equal(inv.body, 'Hallo! Wij helpen je graag met je tussenjaar. Je krijgt $0 korting.\n\nGroetjes');
  assert.deepEqual({ ...inv.contact, image: !!inv.contact.image }, { email: 'heleen@agency.nl', phone: '', whatsapp: '+31 6 1234 5678', website: 'https://weg-wijs.nl/', image: true });
  assert.equal(inv.smallPrint, '', 'the small print stays ours');
  const imgRes = await handler(new Request(inv.contact.image), {});
  assert.equal(imgRes.status, 200); assert.equal(imgRes.headers.get('content-type'), 'image/png');
  // {reward} is never filled into their own text.
  await pool.query(`UPDATE referral_profiles SET live = jsonb_set(live, '{text}', '"Bonus: {reward}"') WHERE code = 'heleen-abcd'`);
  inv = (await call(handler, 'referral-link', 'invite?code=heleen-abcd&preview=1', null, { method: 'GET' })).body.invite;
  assert.equal(inv.body, 'Bonus: {reward}');
  // Approval off → straight to live.
  await pool.query(`UPDATE referral_settings SET settings = settings || '{"profileApproval": false}'::jsonb WHERE id = 'pd'`);
  RL.__resetSettings();
  const now = await call(handler, 'referral-link', 'page-save', { headline: 'Direct live', email: 'heleen@agency.nl' }, auth);
  assert.equal(now.body.live, true);
  assert.equal((await call(handler, 'referral-link', 'invite?code=heleen-abcd&preview=1', null, { method: 'GET' })).body.invite.headline, 'Direct live');
  // Locked → can't edit; reset → back to the standard page.
  await pool.query(`UPDATE referral_profiles SET locked = true WHERE code = 'heleen-abcd'`);
  assert.equal((await call(handler, 'referral-link', 'page-save', { headline: 'x' }, auth)).status, 403);
  assert.equal((await call(handler, 'referral-link', 'page-reset', { code: 'heleen-abcd', by: 'Megan' }, svc)).body.ok, true);
  assert.match((await call(handler, 'referral-link', 'invite?code=heleen-abcd&preview=1', null, { method: 'GET' })).body.invite.headline, /^Heleen V\. recommends/);
  await pool.query(`UPDATE referral_profiles SET locked = false WHERE code = 'heleen-abcd'`);
  await pool.query(`UPDATE referral_settings SET settings = settings - 'profileApproval' WHERE id = 'pd'`);
  RL.__resetSettings();
  const actions = (await pool.query(`SELECT detail->>'action' a FROM referral_events WHERE code = 'heleen-abcd' AND type = 'page' ORDER BY id`)).rows.map((r) => r.a);
  assert.deepEqual(actions, ['submitted', 'rejected', 'submitted', 'approved', 'published', 'reset']);
});

await t('service routes need the key; send-link emails a 7-day sign-in', async () => {
  assert.equal((await call(handler, 'referral-link', 'send-link', { code })).status, 403);
  const r = await call(handler, 'referral-link', 'send-link', { code }, { headers: { 'x-apply-key': 'svc-key' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.match(lastMailTo('sam.alum@example.com').text, /works for 7 days/);
  const chk = await call(handler, 'referral-link', 'check', { email: 'just.applied@example.com' }, { headers: { 'x-apply-key': 'svc-key' } });
  assert.equal(chk.body.ok, false);
});

await t('turned off: no invite, no sign-in', async () => {
  await pool.query(`UPDATE referral_codes SET active = false WHERE code = $1`, [code]);
  assert.equal((await call(handler, 'referral-link', `invite?code=${code}`, null, { method: 'GET' })).status, 404);
  assert.equal((await call(handler, 'referral-link', 'me', null, { method: 'GET', headers: { authorization: `Bearer ${session}` } })).status, 403);
  const r = await RL.recordFriend({ code, email: 'new.friend@example.com' });
  assert.ok(r.skipped);
});

up.restore();
await pool.end();
console.log(`referral-links: ${n} passed`);
