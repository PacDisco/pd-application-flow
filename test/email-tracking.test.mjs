// Email open/click tracking. Pure parts always run; the database part runs
// when TEST_PG_URL points at a Postgres (uses a scratch `applications` table
// only if one doesn't exist).
import assert from 'node:assert/strict';
import pg from 'pg';

process.env.APPLY_SERVICE_KEY = process.env.APPLY_SERVICE_KEY || 'test-key';
process.env.URL = 'https://apply.example.org';
const ET = await import('../netlify/functions/_lib/email-tracking.mjs');
const { __setSql } = await import('../netlify/functions/_lib/db.mjs');

let passed = 0;
const t = async (name, fn) => { await fn(); passed += 1; console.log('  ✓', name); };
const SEND = '11111111-2222-4333-8444-555555555555';

await t('links are routed through the signed redirect; pixel added; mailto left alone', () => {
  const html = '<html><body><a href="https://apply.example.org/?token=abc&amp;x=1">Finish</a> <a href="mailto:a@b.c">mail</a></body></html>';
  const out = ET.instrument(html, SEND, 'https://apply.example.org');
  const m = /href="(https:\/\/apply\.example\.org\/api\/e\/c\/[^"]+)"/.exec(out);
  assert.ok(m, out);
  const u = new URL(m[1].replace(/&amp;/g, '&'));
  assert.equal(u.searchParams.get('u'), 'https://apply.example.org/?token=abc&x=1');
  assert.ok(ET.verify(SEND, u.searchParams.get('u'), u.searchParams.get('s')));
  assert.match(out, /href="mailto:a@b.c"/);
  assert.match(out, /api\/e\/o\/11111111-2222-4333-8444-555555555555\.gif".*<\/body>/s);
  assert.equal(ET.instrument(out, SEND, 'https://apply.example.org').match(/api\/e\/c\//g).length, 1, 'not double-wrapped');
});

await t('a tampered destination fails the signature', () => {
  const sig = ET.sign(SEND, 'https://www.pacificdiscovery.org/');
  assert.equal(ET.verify(SEND, 'https://evil.example/', sig), false);
  assert.equal(ET.verify(SEND, 'https://www.pacificdiscovery.org/', 'nope'), false);
});

await t('stored URLs never keep personal login tokens', () => {
  assert.equal(ET.storableUrl('https://apply.example.org/?token=secret&utm=x'), 'https://apply.example.org/?utm=x');
});

const url = process.env.TEST_PG_URL;
if (url) {
  const pool = new pg.Pool({ connectionString: url });
  const sql = async (s, ...v) => (await pool.query(s.reduce((a, x, i) => a + x + (i < v.length ? `$${i + 1}` : ''), ''), v)).rows;
  sql.query = async (text, params = []) => (await pool.query(text, params)).rows;
  __setSql(sql);
  await pool.query('DROP TABLE IF EXISTS email_events; DROP TABLE IF EXISTS email_sends');
  await pool.query('CREATE TABLE IF NOT EXISTS applications (id uuid PRIMARY KEY, step2_at timestamptz, paid_at timestamptz)');
  const A1 = 'aaaaaaaa-0000-4000-8000-000000000001', A2 = 'aaaaaaaa-0000-4000-8000-000000000002';
  await pool.query('DELETE FROM applications WHERE id = ANY($1)', [[A1, A2]]);
  await pool.query(`INSERT INTO applications (id, step2_at) VALUES ($1, now() + interval '1 hour'), ($2, NULL)`, [A1, A2]);

  await t('sends, opens, clicks and next step are counted; scanner hits are not', async () => {
    const s1 = await ET.prepare('startReminder2', { id: A1 }, { subject: 'S', html: '<body><a href="https://x.org/">x</a></body>', recipients: 1 });
    const s2 = await ET.prepare('startReminder2', { id: A2 }, { subject: 'S', html: '<body></body>', recipients: 1 });
    assert.ok(s1.sendId && s2.sendId);
    // s2: a scanner "click" right after sending → bot
    await ET.recordEvent(s2.sendId, 'click', { url: 'https://x.org/?token=zzz' });
    // s1: sent a minute ago, then opened twice and clicked
    await pool.query(`UPDATE email_sends SET sent_at = now() - interval '1 minute' WHERE id = $1`, [s1.sendId]);
    await ET.recordEvent(s1.sendId, 'open');
    await ET.recordEvent(s1.sendId, 'open');
    await ET.recordEvent(s1.sendId, 'click', { url: 'https://x.org/' });
    const m = (await ET.emailMetrics()).find((r) => r.kind === 'startReminder2');
    assert.equal(m.sent, 2);
    assert.equal(m.opened, 1);
    assert.equal(m.clicked, 1);
    assert.equal(m.totalOpens, 2);
    assert.equal(m.openRate, 50);
    assert.equal(m.clickToOpen, 100);
    assert.equal(m.nextStep, 1, 'A1 finished the application after the email');
    const bot = (await pool.query('SELECT bot, url FROM email_events WHERE send_id = $1', [s2.sendId])).rows[0];
    assert.equal(bot.bot, true);
    assert.equal(bot.url, 'https://x.org/');
    const hist = await ET.emailHistory(A1);
    assert.equal(hist[0].opens, 2);
    assert.deepEqual(hist[0].clicked_urls, ['https://x.org/']);
  });

  await t('kinds without a next step report null, not 0', async () => {
    await ET.prepare('accepted', { id: A2 }, { subject: 'A', html: '<body></body>' });
    const m = (await ET.emailMetrics()).find((r) => r.kind === 'accepted');
    assert.equal(m.nextStep, null);
  });

  await t('a failed send is discarded', async () => {
    const s = await ET.prepare('declined', { id: A2 }, { subject: 'D', html: '<body></body>' });
    await ET.discard(s.sendId);
    assert.equal((await ET.emailMetrics()).find((r) => r.kind === 'declined'), undefined);
  });
  await pool.end();
} else {
  console.log('  (database tests skipped — set TEST_PG_URL)');
}

console.log(`\nemail tracking: ${passed} passed`);
