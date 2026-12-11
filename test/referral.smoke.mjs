// node test/referral.smoke.mjs — the referral pages in Chromium (desktop + mobile):
// ask for a link, the student's page, the friend's invite page and the pd_ref
// cookie reaching the application. Needs TEST_PG_URL (as referral-links.test.mjs).
// SHOTS=dir saves screenshots.
import assert from 'node:assert/strict';
import { readFileSync, mkdirSync } from 'node:fs';
import { chromium } from 'playwright';
import { setupDb, fakeUpstreams, startServer } from './harness.mjs';

Object.assign(process.env, { HUBSPOT_TOKEN: 'x', JOTFORM_API_KEY: 'x', JOTFORM_MIRROR: 'off', HUBSPOT_SYNC: 'off', SMTP_USER: 'apply@pacificdiscovery.org', SMTP_PASS: 'x', APPLY_SITE_URL: 'http://localhost:8897' });
delete process.env.URL; delete process.env.APPLY_SERVICE_KEY;
const schema = JSON.parse(readFileSync(new URL('../scripts/seed-schema.json', import.meta.url)));
const { pool } = await setupDb(schema);
await pool.query('TRUNCATE referral_logins, referral_codes, referrals CASCADE');
await pool.query('TRUNCATE referral_materials');
await pool.query('TRUNCATE referral_profiles, referral_profile_images');
await pool.query(`INSERT INTO referral_materials (title, description, mode, url, file_name, file_size, kinds, sort) VALUES
  ('2027 program brochure', 'All programs, print-ready', 'file', 'https://example.org/brochure.pdf', 'brochure.pdf', 2400000, '{}', 1),
  ('Instagram story graphics', 'Canva templates you can edit', 'link', 'https://www.canva.com/design/abc', NULL, NULL, '{student}', 2),
  ('Agent pack', NULL, 'file', 'https://example.org/agent.pdf', 'agent.pdf', 900000, '{agent}', 3)`);
await pool.query(`INSERT INTO referral_materials (title, mode, body, kinds, sort) VALUES ('Text to a friend', 'text', 'Thinking about a gap year? I went with Pacific Discovery. Have a look: {link}', '{student}', 4)`);
const up = fakeUpstreams();
up.crm.contacts.set('900', { id: '900', properties: { email: 'sam.alum@example.com', firstname: 'Sam', lastname: 'Rivera' } });
up.crm.deals.set('950', { id: '950', properties: { pipeline: '74958084', dealstage: 'f9d', pd_program: 'South America Semester' } });
up.crm.assoc.set('900', ['950']);
const mails = [];
(await import('../netlify/functions/_lib/notify.mjs')).__setTransport({ sendMail: async (m) => { mails.push(m); return {}; } });
const server = await startServer(8897);
const browser = await chromium.launch({ executablePath: process.env.PW_CHROMIUM || undefined });
const shots = process.env.SHOTS; if (shots) mkdirSync(shots, { recursive: true });
const shot = async (page, name) => { if (shots) await page.screenshot({ path: `${shots}/${name}.png`, fullPage: true }); };
const base = 'http://localhost:8897';
let n = 0; const t = async (name, fn) => { await fn(); n++; console.log('  ✓', name); };
const errors = [];

for (const [label, viewport] of [['desktop', { width: 1280, height: 900 }], ['mobile', { width: 390, height: 844 }]]) {
  const ctx = await browser.newContext({ viewport });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(`${label}: ${e.message}`));
  await t(`${label}: ask for a link → check your email`, async () => {
    await page.goto(`${base}/referrals`);
    await page.getByLabel('Your email').fill('sam.alum@example.com');
    await shot(page, `${label}-1-ask`);
    await page.getByRole('button', { name: 'Email me my link' }).click();
    await page.getByRole('heading', { name: 'Check your email' }).waitFor();
  });
  await t(`${label}: sign-in link → personal page with link + share buttons`, async () => {
    const m = [...mails].reverse().find((x) => x.to === 'sam.alum@example.com');
    const login = /(\/referrals\?login=[\w-]+)/.exec(m.text)[1];
    await page.goto(`${base}${login}`);
    await page.getByRole('heading', { name: /Hi Sam/ }).waitFor();
    const link = await page.locator('#link').textContent();
    assert.match(link, /\/r\/sam-[a-z2-9]{4}$/);
    assert.equal(new URL(page.url()).search, '', 'token removed from the address bar');
    assert.match(await page.locator('#wa').getAttribute('href'), /^https:\/\/wa\.me\/\?text=.*%2Fr%2Fsam-/);
    // Materials for students (not the agent pack), the QR code, and a filled-in text.
    const titles = await page.locator('.mat-body b').allTextContents();
    assert.deepEqual(titles, ['Your QR code', '2027 program brochure', 'Instagram story graphics']);
    assert.match(await page.locator('textarea[readonly]').inputValue(), /Have a look: http:\/\/localhost:8897\/r\/sam-/);
    const qrOk = await page.locator('.mat--qr img').evaluate((img) => img.complete && img.naturalWidth > 0);
    assert.ok(qrOk, 'QR image loads');
    await shot(page, `${label}-2-student`);
    await page.reload();
    await page.getByRole('heading', { name: /Hi Sam/ }).waitFor(); // session kept
  });
  await ctx.close();
}

const code = (await pool.query(`SELECT code FROM referral_codes`)).rows[0].code;
for (const [label, viewport] of [['desktop', { width: 1280, height: 900 }], ['mobile', { width: 390, height: 844 }]]) {
  const ctx = await browser.newContext({ viewport });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(`${label}: ${e.message}`));
  await t(`${label}: invite page sets pd_ref and links to the application with referral UTMs`, async () => {
    await page.goto(`${base}/r/${code}`);
    await page.getByRole('heading', { name: /Sam R\. thinks you'd love/ }).waitFor();
    const cookie = (await ctx.cookies()).find((c) => c.name === 'pd_ref');
    assert.equal(cookie?.value, code);
    const href = await page.getByRole('link', { name: 'Start your application' }).getAttribute('href');
    assert.match(href, /utm_medium=referral/);
    await shot(page, `${label}-3-invite`);
  });
  await ctx.close();
}

await t('unknown code: friendly page, no cookie', async () => {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto(`${base}/r/nobody-zzzz`);
  await page.getByRole('heading', { name: "This invite link isn't active" }).waitFor();
  assert.equal((await ctx.cookies()).find((c) => c.name === 'pd_ref'), undefined);
  await shot(page, 'desktop-4-inactive');
  await ctx.close();
});

await t('agent edits their invite page (logo, own words, contact) → approval → friends see it', async () => {
  const RL = await import('../netlify/functions/_lib/referral-links.mjs');
  const PR = await import('../netlify/functions/_lib/referral-profiles.mjs');
  RL.__resetSettings();
  await pool.query(`INSERT INTO referral_codes (code, email, first_name, last_name, referrer_kind, org_name) VALUES ('heleen-k2m4', 'heleen@agency.nl', 'Heleen', 'Visser', 'agent', 'Weg-Wijs') ON CONFLICT DO NOTHING`);
  const token = await RL.loginToken(await RL.codeRow('heleen-k2m4'));
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(`agent: ${e.message}`));
  await page.goto(`${base}/referrals?login=${token}`);
  await page.getByRole('heading', { name: 'Your invite page' }).waitFor();
  await page.click('#pg-start');
  assert.match(await page.inputValue('#pg-headline'), /^Heleen V\. recommends/);
  await page.fill('#pg-headline', 'Heleen van Weg-Wijs raadt Pacific Discovery aan');
  await page.fill('#pg-text', 'Hallo! Wij begeleiden al jaren Nederlandse studenten bij hun tussenjaar.\n\nNeem gerust contact op.');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  await page.setInputFiles('#pg-file', { name: 'logo.png', mimeType: 'image/png', buffer: png });
  await page.waitForFunction(() => !document.querySelector('#pg-img').hidden);
  await page.fill('#pg-whatsapp', '+31 6 1234 5678'); await page.fill('#pg-email', 'heleen@agency.nl'); await page.fill('#pg-website', 'weg-wijs.nl');
  await shot(page, 'desktop-5-agent-editor');
  await page.click('#pg-save');
  await page.locator('.okbox', { hasText: 'waiting for approval' }).waitFor();
  // Not live yet.
  const friend = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const fp = await friend.newPage();
  await fp.goto(`${base}/r/heleen-k2m4`);
  await fp.getByRole('heading', { name: /Heleen V\. recommends/ }).waitFor();
  // Approve → live.
  await PR.review({ code: 'heleen-k2m4', decision: 'approve', by: 'Megan' });
  await fp.goto(`${base}/r/heleen-k2m4`);
  await fp.getByRole('heading', { name: 'Heleen van Weg-Wijs raadt Pacific Discovery aan' }).waitFor();
  assert.equal(await fp.locator('.hero p').count(), 2, 'blank line = new paragraph');
  assert.ok(await fp.locator('.hero-logo').evaluate((i) => i.complete && i.naturalWidth > 0));
  assert.match(await fp.locator('.ask').textContent(), /Questions\? Ask Heleen at Weg-Wijs/);
  assert.equal(await fp.getByRole('link', { name: 'WhatsApp' }).getAttribute('href'), 'https://wa.me/31612345678');
  await shot(fp, 'desktop-6-agent-invite');
  const mob = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const mp = await mob.newPage();
  await mp.goto(`${base}/r/heleen-k2m4?preview=1`);
  await mp.getByRole('heading', { name: /raadt Pacific Discovery aan/ }).waitFor();
  await shot(mp, 'mobile-6-agent-invite');
  await ctx.close(); await friend.close(); await mob.close();
});

assert.deepEqual(errors, []);
await browser.close(); server.close(); up.restore(); await pool.end();
console.log(`referral pages: ${n} passed`);
