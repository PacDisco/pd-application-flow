// Open and click tracking for family emails (sent through Gmail SMTP, which
// tracks nothing itself).
//
// Every family email gets a row in email_sends. Its HTML gets a 1×1 pixel
// (/api/e/o/<send>.gif) and every https link is routed through
// /api/e/c/<send>?u=<url>&s=<signature> — signed, so the redirect can't be
// used to send people anywhere else. Opens and clicks land in email_events.
// The copy returned to callers (and logged on HubSpot timelines) is the
// UNTRACKED one, so staff reading the timeline don't count as opens.
//
// One email goes to the student and parents together, so opens/clicks are per
// email, not per person. Tracking never blocks an email: if the database is
// unavailable the email is sent untracked.
//
// Reading the numbers:
//   • Opens are approximate. Apple Mail (Mail Privacy Protection) loads the
//     pixel for every email it receives, opened or not, and some clients block
//     images. Treat open rate as a trend, not a fact.
//   • Clicks are reliable, except security scanners (Outlook Safe Links,
//     Mimecast, …) that "click" every link within seconds of delivery. Events
//     in the first 20 seconds after sending are stored with bot = true and left
//     out of the metrics.
//   • The best measure is the next step: did they finish the application /
//     pay after the email (see emailMetrics).

import crypto from "node:crypto";
import { db } from "./db.mjs";
import { siteUrl } from "./http.mjs";

export const BOT_WINDOW_MS = 20 * 1000;

let _ready = null;
/** Creates the two tables on first use (idempotent). Also in scripts/MIGRATION-email-tracking.sql. */
export function ensureTables() {
  if (!_ready) {
    _ready = (async () => {
      await db().query(`CREATE TABLE IF NOT EXISTS email_sends (
        id uuid PRIMARY KEY, application_id uuid, kind text NOT NULL, stage int,
        subject text, recipients int, sent_at timestamptz NOT NULL DEFAULT now())`);
      await db().query(`CREATE INDEX IF NOT EXISTS email_sends_kind_idx ON email_sends (kind, sent_at)`);
      await db().query(`CREATE INDEX IF NOT EXISTS email_sends_app_idx ON email_sends (application_id)`);
      await db().query(`CREATE TABLE IF NOT EXISTS email_events (
        id bigserial PRIMARY KEY, send_id uuid NOT NULL, type text NOT NULL, url text,
        at timestamptz NOT NULL DEFAULT now(), ua text, bot boolean NOT NULL DEFAULT false)`);
      await db().query(`CREATE INDEX IF NOT EXISTS email_events_send_idx ON email_events (send_id, type)`);
    })().catch((err) => { _ready = null; throw err; });
  }
  return _ready;
}

function secret() {
  const s = process.env.EMAIL_TRACKING_SECRET || process.env.APPLY_SERVICE_KEY;
  if (!s) throw new Error("No EMAIL_TRACKING_SECRET / APPLY_SERVICE_KEY to sign tracked links");
  return s;
}
export function sign(sendId, url) {
  return crypto.createHmac("sha256", secret()).update(`${sendId}\n${url}`).digest("base64url").slice(0, 22);
}
export function verify(sendId, url, sig) {
  try {
    const want = Buffer.from(sign(sendId, url));
    const got = Buffer.from(String(sig || ""));
    return want.length === got.length && crypto.timingSafeEqual(want, got);
  } catch { return false; }
}

const decodeAttr = (s) => s.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'");
const encodeAttr = (s) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;");

/**
 * The HTML with a pixel and tracked links. Pure (tested).
 * mailto:/tel: and links already pointing at the tracker are left as they are.
 */
export function instrument(html, sendId, base = siteUrl()) {
  const root = String(base || "").replace(/\/+$/, "");
  let out = String(html || "").replace(/href="(https?:\/\/[^"]+)"/gi, (m, raw) => {
    const url = decodeAttr(raw);
    if (url.startsWith(`${root}/api/e/`)) return m;
    const t = `${root}/api/e/c/${sendId}?u=${encodeURIComponent(url)}&s=${sign(sendId, url)}`;
    return `href="${encodeAttr(t)}"`;
  });
  const pixel = `<img src="${root}/api/e/o/${sendId}.gif" width="1" height="1" alt="" style="display:block;width:1px;height:1px;border:0;opacity:0">`;
  out = /<\/body>/i.test(out) ? out.replace(/<\/body>/i, `${pixel}</body>`) : out + pixel;
  return out;
}

/** Records the send and returns { html, sendId }. Never throws: falls back to the untracked HTML. */
export async function prepare(kind, app, { subject, html, recipients = 1 }, { log = console } = {}) {
  try {
    await ensureTables();
    const id = crypto.randomUUID();
    const stage = Number(/(\d+)$/.exec(kind)?.[1]) || null;
    await db().query(
      `INSERT INTO email_sends (id, application_id, kind, stage, subject, recipients) VALUES ($1, $2, $3, $4, $5, $6)`,
      [id, app?.id || null, String(kind).slice(0, 60), stage, String(subject || "").slice(0, 300), recipients]);
    return { html: instrument(html, id), sendId: id };
  } catch (err) {
    log.warn?.("[email-tracking] untracked send:", err.message);
    return { html, sendId: null };
  }
}

/** The email didn't go: forget the send so it doesn't count. */
export async function discard(sendId) {
  if (!sendId) return;
  await db().query(`DELETE FROM email_sends WHERE id = $1`, [sendId]).catch(() => {});
}

/** A URL safe to store: personal login tokens removed. */
export function storableUrl(url) {
  try {
    const u = new URL(url);
    for (const k of ["token", "t", "key"]) u.searchParams.delete(k);
    return u.toString().slice(0, 500);
  } catch { return String(url || "").slice(0, 500); }
}

/** Store an open or click. bot = within BOT_WINDOW_MS of sending. Never throws. */
export async function recordEvent(sendId, type, { url = null, ua = "" } = {}) {
  try {
    await ensureTables();
    await db().query(
      `INSERT INTO email_events (send_id, type, url, ua, bot)
       SELECT id, $2, $3, $4, (now() - sent_at) < ($5 || ' milliseconds')::interval FROM email_sends WHERE id = $1`,
      [sendId, type, url ? storableUrl(url) : null, String(ua || "").slice(0, 300), String(BOT_WINDOW_MS)]);
  } catch (err) { console.warn("[email-tracking] event:", err.message); }
}

// Which application step counts as "converted" after each kind of email.
const NEXT_STEP = {
  startReminder: "a.step2_at",
  feeReminder: "a.paid_at",
};

/**
 * Per email kind since `since` (ISO date): sent, opened, clicked (unique per
 * email, scanners excluded), the rates, and — for reminders — how many
 * applications took the next step within 7 days of the email.
 */
export async function emailMetrics({ since = null, until = null } = {}) {
  await ensureTables();
  const nextStepCase = Object.entries(NEXT_STEP)
    .map(([prefix, col]) => `WHEN s.kind LIKE '${prefix}%' THEN (${col} IS NOT NULL AND ${col} > s.sent_at AND ${col} <= s.sent_at + interval '7 days')`)
    .join(" ");
  const rows = await db().query(
    `WITH ev AS (
       SELECT send_id,
              bool_or(type = 'open' AND NOT bot) AS opened,
              bool_or(type = 'click' AND NOT bot) AS clicked,
              count(*) FILTER (WHERE type = 'open' AND NOT bot) AS opens,
              count(*) FILTER (WHERE type = 'click' AND NOT bot) AS clicks
         FROM email_events GROUP BY send_id)
     SELECT s.kind,
            count(*)::int AS sent,
            count(*) FILTER (WHERE ev.opened)::int AS opened,
            count(*) FILTER (WHERE ev.clicked)::int AS clicked,
            COALESCE(sum(ev.opens), 0)::int AS total_opens,
            COALESCE(sum(ev.clicks), 0)::int AS total_clicks,
            count(*) FILTER (WHERE CASE ${nextStepCase} ELSE NULL END)::int AS next_step,
            bool_or(CASE ${nextStepCase} ELSE NULL END IS NOT NULL) AS has_next_step,
            min(s.sent_at) AS first_sent, max(s.sent_at) AS last_sent
       FROM email_sends s
       LEFT JOIN ev ON ev.send_id = s.id
       LEFT JOIN applications a ON a.id = s.application_id
      WHERE ($1::timestamptz IS NULL OR s.sent_at >= $1) AND ($2::timestamptz IS NULL OR s.sent_at < $2)
      GROUP BY s.kind ORDER BY s.kind`,
    [since || null, until || null]);
  const pct = (n, d) => (d ? Math.round((n / d) * 1000) / 10 : null);
  return rows.map((r) => ({
    kind: r.kind, sent: r.sent, opened: r.opened, clicked: r.clicked,
    openRate: pct(r.opened, r.sent), clickRate: pct(r.clicked, r.sent), clickToOpen: pct(r.clicked, r.opened),
    totalOpens: r.total_opens, totalClicks: r.total_clicks,
    nextStep: r.has_next_step ? r.next_step : null, nextStepRate: r.has_next_step ? pct(r.next_step, r.sent) : null,
    firstSent: r.first_sent, lastSent: r.last_sent,
  }));
}

/** Every tracked email for one application, newest first, with its opens and clicks. */
export async function emailHistory(applicationId) {
  await ensureTables();
  return db().query(
    `SELECT s.id, s.kind, s.subject, s.sent_at,
            min(e.at) FILTER (WHERE e.type = 'open' AND NOT e.bot) AS first_open,
            count(e.*) FILTER (WHERE e.type = 'open' AND NOT e.bot)::int AS opens,
            count(e.*) FILTER (WHERE e.type = 'click' AND NOT e.bot)::int AS clicks,
            array_remove(array_agg(DISTINCT e.url) FILTER (WHERE e.type = 'click' AND NOT e.bot), NULL) AS clicked_urls
       FROM email_sends s LEFT JOIN email_events e ON e.send_id = s.id
      WHERE s.application_id = $1
      GROUP BY s.id ORDER BY s.sent_at DESC`,
    [applicationId]);
}
