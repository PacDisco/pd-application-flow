// The quiz result email: rendered per result, sent once after the quiz, logged
// on the HubSpot contact, rate-limited per address, test copies and "send again"
// from the dashboard. Needs the local Postgres used by flow.test.mjs.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setupDb, fakeUpstreams } from './harness.mjs';
import { renderResultEmail, lintResultEmail, publicQuiz, emailSafeHtml, resultButtonUrl } from '../public/quiz-kit.mjs';

Object.assign(process.env, { HUBSPOT_TOKEN: 'x', JOTFORM_API_KEY: 'x', HUBSPOT_SYNC: 'off', ADMISSIONS_ALERTS: 'off', SMTP_USER: 'apply@pacificdiscovery.org', SMTP_PASS: 'x', APPLY_SITE_URL: 'https://apply.example.org', APPLY_SERVICE_KEY: 'svc' });
delete process.env.URL; // no background functions: everything runs inline

const appSchema = JSON.parse(readFileSync(new URL('../scripts/seed-schema.json', import.meta.url)));
const seed = JSON.parse(readFileSync(new URL('../scripts/quiz-seed.json', import.meta.url)));
const { pool } = await setupDb(appSchema);
const up = fakeUpstreams();
const quiz = (await import('../netlify/functions/quiz.mjs')).default;
const { __resetQuizCache } = await import('../netlify/functions/_lib/quiz.mjs');
const { __setTransport } = await import('../netlify/functions/_lib/notify.mjs');
const sent = [];
let failNext = false;
__setTransport({ sendMail: async (m) => { if (failNext) { failNext = false; throw new Error('SMTP down'); } sent.push(m); return {}; } });

let n = 0; const t = async (name, fn) => { await fn(); n++; console.log('  ✓', name); };
const call = async (path, body, { key, ip = `10.1.0.${n}` } = {}) => {
  const res = await quiz(new Request(`https://apply.example.org/api/quiz/${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(key ? { 'x-apply-key': key } : {}) }, body: JSON.stringify(body) }), { ip });
  return { status: res.status, body: await res.json() };
};

const answers = {
  motivation: 'Cultural immersion — I want to live and learn alongside locals.', feelAtEnd: 'Connected to a new culture and community',
  travelExcites: 'Trying new foods and languages', idealDay: 'Living with a host family, learning local customs', offGrid: 'A bit nervous but I’d adapt',
  climate: 'Variable – I’m happy anywhere as long as it’s new', groupRole: 'The connector – I bring people together', challenge: 'Look for help or guidance',
  learnStyle: 'Immersed in local culture', topic: 'Language and cultural studies', experience: 'Volunteering or community homestays',
  credit: 'It’s a bonus, but not required', travelLength: '10 weeks (Semester)', travelWhen: 'Fall 2027', regions: ['Japan', 'Southeast Asia (Bali, Thailand, Vietnam, Cambodia)'],
};
const person = (email, first = 'Lena') => ({ ...answers, name: { first, last: 'Park' }, email, mobile: { cc: '1', number: '303 555 0144' } });

const quizWith = (patch = {}) => {
  const q = JSON.parse(JSON.stringify(seed));
  q.settings.hubspotFormGuid = 'quiz-guid-1';
  q.settings.resultEmail = { on: true, subject: '{first_name}, you are {result}', body: 'Hi {first_name},\n\n{result_text}\n\n{programs}\n\n{button}\n\nThe Pacific Discovery team' };
  const c = q.archetypes.find((a) => a.key === 'connector');
  c.html = '<p>Homestays are your thing.</p><div class="quiz-programs"><p><strong>Programs to look at:</strong></p><ul><li><a href="https://www.pacificdiscovery.org/programs/japan" target="_blank" rel="noopener">Japan Mini Semester</a></li></ul></div>';
  c.email = { text: 'Connectors make friends everywhere, {first_name}.\n\nAsk us about homestays.' };
  return Object.assign(q, patch);
};
const publish = async (q) => {
  await pool.query(`DELETE FROM apply_forms WHERE id = 'pd-quiz'`);
  await pool.query(`INSERT INTO apply_forms (id, draft, published, published_rev) VALUES ('pd-quiz', $1, $1, 5)`, [JSON.stringify(q)]);
  __resetQuizCache();
};
const rowFor = async (email) => (await pool.query(`SELECT * FROM quiz_responses WHERE email = $1 ORDER BY created_at DESC LIMIT 1`, [email])).rows[0];

await t('render: shared template + the result\'s own text, programs and button', () => {
  const q = quizWith();
  const r = renderResultEmail(q, 'connector', { firstName: 'Maya', site: 'https://apply.example.org' });
  assert.equal(r.subject, 'Maya, you are The Cultural Connector');
  assert.match(r.text, /Connectors make friends everywhere, Maya\./);
  assert.ok(!r.text.includes('Homestays are your thing'), 'own email text replaces the page text');
  assert.match(r.text, /Japan Mini Semester \(https:\/\/www\.pacificdiscovery\.org\/programs\/japan\)/);
  assert.match(r.html, /href="https:\/\/apply\.example\.org\/\?utm_source=quiz-result-email&amp;utm_medium=email&amp;utm_campaign=gap-year-quiz"/);
  // a result with no email text falls back to its result page text
  const a = renderResultEmail(q, 'adventurer', { firstName: '' });
  assert.match(a.text, /^Hi there,/);
  assert.match(a.text, /You come alive outdoors/);
  assert.equal(renderResultEmail(q, 'nope'), null);
});

await t('render: result HTML is made email-safe', () => {
  const h = emailSafeHtml('<p onclick="x">Hi <img src=x onerror=alert(1)><script>alert(2)</script><a href="javascript:alert(3)">a</a> <a href="https://x.org/?a=1&amp;b=2">b</a></p>');
  assert.ok(!/onclick|onerror|script|javascript|<img/i.test(h), h);
  assert.match(h, /<a href="https:\/\/x\.org\/\?a=1&amp;b=2" style=/);
  assert.equal(resultButtonUrl({ ctaUrl: 'javascript:alert(1)' }, 'https://apply.example.org').startsWith('https://apply.example.org/'), true);
  assert.match(resultButtonUrl({ ctaUrl: 'https://www.pacificdiscovery.org/contact?utm_source=x' }, ''), /utm_source=x&utm_medium=email/);
});

await t('lint: unknown placeholders, blocks inside a result, missing {result_text}', () => {
  const q = quizWith();
  assert.deepEqual(lintResultEmail(q), []);
  q.settings.resultEmail.subject = 'Hi {firstname}';
  q.archetypes[0].email = { text: 'see {button}' };
  q.settings.resultEmail.body = 'Hi there';
  const msgs = lintResultEmail(q).map((m) => m.message).join('\n');
  assert.match(msgs, /unknown placeholder \{firstname\}/);
  assert.match(msgs, /can't contain \{result_text\}/);
  assert.match(msgs, /won't change with the result/);
});

await t('the public quiz never includes the email wording', () => {
  const p = publicQuiz(quizWith());
  assert.equal(p.settings.resultEmail, undefined);
  assert.ok(p.archetypes.every((a) => a.email === undefined));
});

await t('turned off (the default): no email', async () => {
  await publish(quizWith({ settings: { ...quizWith().settings, resultEmail: { ...quizWith().settings.resultEmail, on: false } } }));
  const r = await call('submit', { values: person('off@example.com') });
  assert.equal(r.status, 200);
  assert.equal(sent.length, 0);
  assert.equal((await rowFor('off@example.com')).sync.email, undefined);
});

await t('after the quiz: one email with their result, logged on the HubSpot contact', async () => {
  await publish(quizWith());
  const r = await call('submit', { values: person('lena@example.com') });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.archetype, 'connector');
  assert.equal(sent.length, 1);
  const m = sent[0];
  assert.equal(m.to, 'lena@example.com');
  assert.match(m.from, /admissions@pacificdiscovery\.org/);
  assert.equal(m.subject, 'Lena, you are The Cultural Connector');
  assert.match(m.text, /Connectors make friends everywhere, Lena/);
  assert.match(m.html, /\/api\/e\/o\/[0-9a-f-]+\.gif/, 'open tracking pixel');
  const row = await rowFor('lena@example.com');
  assert.equal(row.sync.email.status, 'sent');
  assert.ok(row.sync.email.hubspot?.id, JSON.stringify(row.sync.email));
  const logged = up.crm.emails.at(-1);
  assert.equal(logged.properties.hs_email_subject, 'Lena, you are The Cultural Connector');
  assert.ok(!/\/api\/e\/o\//.test(logged.properties.hs_email_html), 'HubSpot gets the untracked copy');
  // running again (e.g. the background retrying) doesn't send twice
  const { sendResultEmail } = await import('../netlify/functions/_lib/quiz-email.mjs');
  assert.deepEqual(await sendResultEmail(row.id), { skipped: 'already sent' });
  assert.equal(sent.length, 1);
});

await t('at most 3 a day to one address', async () => {
  sent.length = 0;
  for (let i = 0; i < 3; i++) await call('submit', { values: person('lena@example.com') });
  assert.equal(sent.length, 2, '1 earlier + 2 more = 3');
  assert.equal((await rowFor('lena@example.com')).sync.email.status, 'skipped');
});

await t('a failed send is recorded; "send again" from the dashboard works', async () => {
  sent.length = 0;
  failNext = true;
  await call('submit', { values: person('kai@example.com', 'Kai') });
  const row = await rowFor('kai@example.com');
  assert.equal(row.sync.email.status, 'failed');
  assert.match(row.sync.email.error, /SMTP down/);
  assert.equal((await call('email-send', { id: row.id })).status, 403, 'service key needed');
  const r = await call('email-send', { id: row.id }, { key: 'svc' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(sent.length, 1);
  assert.equal((await rowFor('kai@example.com')).sync.email.status, 'sent');
});

await t('test copy of the draft, to a staff member', async () => {
  sent.length = 0;
  const draft = quizWith();
  draft.archetypes.find((a) => a.key === 'seeker').email = { subject: 'Draft subject for {result}', text: 'Unpublished seeker wording.' };
  const r = await call('email-test', { schema: draft, archetype: 'seeker', to: 'jake@pacificdiscovery.org' }, { key: 'svc' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(sent[0].to, 'jake@pacificdiscovery.org');
  assert.equal(sent[0].subject, '[TEST] Draft subject for The Seeker');
  assert.match(sent[0].text, /Unpublished seeker wording/);
  const bad = await call('email-test', { schema: { ...draft, settings: { ...draft.settings, resultEmail: { on: true, subject: '{nope}', body: 'x' } } }, archetype: 'seeker', to: 'jake@pacificdiscovery.org' }, { key: 'svc' });
  assert.equal(bad.status, 422);
  assert.match(bad.body.error, /unknown placeholder/);
});

await pool.end();
console.log(`\n${n} passed`);
