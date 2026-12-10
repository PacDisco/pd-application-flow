// Emails to referrers (students, parents, agents, instructors), written in the
// dashboard (Referral links → Emails) and sent from this site's mailbox.
//
// Each email is personalised: {first_name} {link} {org} {reward} {discount}
// {page} (a 7-day sign-in to their referral page). Turned-off links and anyone
// who unsubscribed are skipped. Sending runs in referral-email-background.mjs;
// the hourly run (apply-reminders.mjs) picks up anything left unsent.
//
// Tables: referral_emails, referral_email_recipients, referral_codes.email_opt_out
// (MIGRATION-referral-links.sql in pd-dashboard).

import crypto from "node:crypto";
import { db } from "./db.mjs";
import { siteUrl } from "./http.mjs";
import { sendMail } from "./notify.mjs";
import { settings, settingsFor, textVars, fill, linkFor, loginToken, shell, SEND_LINK_TTL_DAYS, logEvent } from "./referral-links.mjs";
import { KINDS, KIND_LABELS, cleanKind } from "../../../public/referral-links-kit.mjs";

export const PLACEHOLDERS = ["first_name", "link", "org", "reward", "discount", "page"];
export const MAX_RECIPIENTS = 2000;     // per email; Google Workspace sends ~2,000 a day
export const SEND_GAP_MS = 250;         // between messages, to stay friendly with SMTP
const RUN_BUDGET_MS = 13 * 60 * 1000;   // background functions get 15 minutes

const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Only known referrer types; empty = everyone. */
export function cleanKinds(kinds) {
  return [...new Set((Array.isArray(kinds) ? kinds : []).filter((k) => cleanKind(k) === k && KINDS.includes(k)))];
}

export function validate({ subject, body }) {
  const s = String(subject || "").trim();
  const b = String(body || "").trim();
  if (!s) return "Add a subject.";
  if (s.length > 200) return "The subject is too long.";
  if (!b) return "Write the email.";
  if (b.length > 20000) return "The email is too long.";
  const unknown = [...new Set([...`${s}\n${b}`.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).filter((k) => !PLACEHOLDERS.includes(k)))];
  if (unknown.length) return `Unknown placeholder: {${unknown.join("}, {")}}. You can use {${PLACEHOLDERS.join("}, {")}}.`;
  return null;
}

/** Who an email to these types goes to. */
export async function audience(kinds) {
  const k = cleanKinds(kinds);
  return db().query(
    `SELECT * FROM referral_codes WHERE active AND NOT email_opt_out AND ($1::text[] = '{}' OR referrer_kind = ANY($1::text[]))
      ORDER BY created_at LIMIT ${MAX_RECIPIENTS + 1}`, [k]);
}

// ── unsubscribe ─────────────────────────────────────────────────────────────

const secret = () => process.env.APPLY_SERVICE_KEY || process.env.SMTP_PASS || "pd-referrals";
export const unsubToken = (code) => crypto.createHmac("sha256", secret()).update(`unsub:${code}`).digest("base64url").slice(0, 24);
export const unsubUrl = (code) => `${siteUrl()}/api/referral-link/unsubscribe?c=${encodeURIComponent(code)}&t=${unsubToken(code)}`;

export async function unsubscribe(code, token) {
  if (!code || !token || token !== unsubToken(code)) return false;
  const rows = await db().query(`UPDATE referral_codes SET email_opt_out = true, email_opt_out_at = COALESCE(email_opt_out_at, now()) WHERE code = $1 AND NOT email_opt_out RETURNING code`, [code]);
  if (rows[0]) await logEvent(code, "unsubscribe");
  return rows.length > 0 || (await db().query(`SELECT 1 FROM referral_codes WHERE code = $1 AND email_opt_out`, [code])).length > 0;
}

// ── rendering ───────────────────────────────────────────────────────────────

/** Plain text → simple HTML: paragraphs, line breaks, clickable links. Pure (tested). */
export function textToHtml(text) {
  return String(text).trim().split(/\n{2,}/).map((p) =>
    `<p style="margin:0 0 14px">${esc(p).replace(/(https?:\/\/[^\s<]+[^\s<.,;:!?)\]'"])/g, '<a href="$1" style="color:#288195">$1</a>').replace(/\n/g, "<br>")}</p>`).join("\n");
}

/** One person's email. `page` = their sign-in link (a sample when previewing). */
export function render(row, st, { subject, body }, { page, unsub }) {
  const conf = settingsFor(st, row.referrer_kind, row);
  const tv = textVars(conf, { link: linkFor(row.code), orgName: row.org_name || "" });
  // {org} is " from Agency" (empty when there's no agency), the same as in materials and wording.
  const vars = { first_name: row.first_name || "there", link: linkFor(row.code), org: tv.org, reward: tv.reward, discount: tv.discount, page };
  const s = fill(subject, vars).trim();
  const b = fill(body, vars);
  return {
    subject: s,
    text: `${b}\n\n—\nYou're getting this because you have a Pacific Discovery referral link. Unsubscribe: ${unsub}`,
    html: shell(`${textToHtml(b)}<p style="font-size:12px;color:#6b7378;margin-top:24px">You're getting this because you have a Pacific Discovery referral link. <a href="${esc(unsub)}" style="color:#6b7378">Unsubscribe</a></p>`),
  };
}

const message = (row, r, unsub) => ({
  from: `"Pacific Discovery" <${process.env.SMTP_USER}>`, to: row.email, replyTo: "admissions@pacificdiscovery.org",
  subject: r.subject, text: r.text, html: r.html,
  headers: { "List-Unsubscribe": `<${unsub}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
});

const SAMPLE = { code: "sample-k7q2", email: "sample@example.com", first_name: "Sam", referrer_kind: "student", org_name: null };

/** Count + one rendered sample, for the dashboard. */
export async function preview({ subject, body, kinds }) {
  const err = validate({ subject, body });
  const list = await audience(kinds);
  const st = await settings({ fresh: true });
  const row = list[0] || { ...SAMPLE, referrer_kind: cleanKinds(kinds)[0] || "student" };
  const out = { count: Math.min(list.length, MAX_RECIPIENTS), tooMany: list.length > MAX_RECIPIENTS, error: err, byKind: {} };
  for (const r of list) out.byKind[r.referrer_kind] = (out.byKind[r.referrer_kind] || 0) + 1;
  if (!err) out.sample = { to: row.email, name: `${row.first_name || ""} ${row.last_name || ""}`.trim(), ...render(row, st, { subject, body }, { page: `${siteUrl()}/referrals?login=…`, unsub: unsubUrl(row.code) }) };
  return out;
}

/** A test copy to a staff member, using the first recipient's details (sign-in link left out). */
export async function sendTest({ subject, body, kinds, to }) {
  const err = validate({ subject, body });
  if (err) throw Object.assign(new Error(err), { status: 422 });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(to || ""))) throw Object.assign(new Error("No address to send the test to."), { status: 422 });
  const list = await audience(kinds);
  const row = list[0] || { ...SAMPLE, referrer_kind: cleanKinds(kinds)[0] || "student" };
  const st = await settings({ fresh: true });
  const r = render(row, st, { subject, body }, { page: `${siteUrl()}/referrals (their personal sign-in link)`, unsub: unsubUrl(row.code) });
  await sendMail({ ...message({ ...row, email: to }, r, unsubUrl(row.code)), subject: `[TEST] ${r.subject}` });
  return { ok: true, to, as: row.email };
}

/** Save the email and its recipient list. Sending happens in run(). */
export async function create({ subject, body, kinds, by }) {
  const err = validate({ subject, body });
  if (err) throw Object.assign(new Error(err), { status: 422 });
  const list = await audience(kinds);
  if (!list.length) throw Object.assign(new Error("No one to send to. Check the referrer types, or whether everyone has unsubscribed."), { status: 422 });
  if (list.length > MAX_RECIPIENTS) throw Object.assign(new Error(`That's more than ${MAX_RECIPIENTS} people. Send to fewer types at a time.`), { status: 422 });
  const k = cleanKinds(kinds);
  const [e] = await db().query(
    `INSERT INTO referral_emails (subject, body, kinds, status, total, created_by) VALUES ($1, $2, $3, 'sending', $4, $5) RETURNING *`,
    [String(subject).trim(), String(body).trim(), k, list.length, by || null]);
  await db().query(
    `INSERT INTO referral_email_recipients (email_id, code, email) SELECT $1, c, e FROM unnest($2::text[], $3::text[]) AS t(c, e) ON CONFLICT DO NOTHING`,
    [e.id, list.map((r) => r.code), list.map((r) => r.email)]);
  return e;
}

/** Send what's left of one email, within a time budget. Safe to run again: each person gets it once. */
export async function run(id, { budgetMs = RUN_BUDGET_MS, gapMs = SEND_GAP_MS, log = console } = {}) {
  const started = Date.now();
  const [e] = await db().query(`UPDATE referral_emails SET started_at = COALESCE(started_at, now()) WHERE id = $1 RETURNING *`, [id]);
  if (!e) throw Object.assign(new Error("Unknown email."), { status: 404 });
  if (e.status === "cancelled") return { id, cancelled: true };
  const st = await settings({ fresh: true });
  let sent = 0; let failed = 0; let skipped = 0;
  while (Date.now() - started < budgetMs) {
    // Claim one at a time so two runs never send the same message.
    const [rec] = await db().query(
      `UPDATE referral_email_recipients SET status = 'sending', attempted_at = now()
        WHERE (email_id, code) = (SELECT email_id, code FROM referral_email_recipients
                                   WHERE email_id = $1 AND (status = 'pending' OR (status = 'sending' AND attempted_at < now() - interval '15 minutes'))
                                   ORDER BY email LIMIT 1 FOR UPDATE SKIP LOCKED)
        RETURNING *`, [id]);
    if (!rec) break;
    const row = (await db().query(`SELECT * FROM referral_codes WHERE code = $1`, [rec.code]))[0];
    if (!row || !row.active || row.email_opt_out) {
      skipped++;
      await db().query(`UPDATE referral_email_recipients SET status = 'skipped', error = $3 WHERE email_id = $1 AND code = $2`, [id, rec.code, !row ? "link deleted" : !row.active ? "link turned off" : "unsubscribed"]);
      continue;
    }
    try {
      const needsPage = /\{page\}/.test(`${e.subject}\n${e.body}`);
      const page = needsPage ? `${siteUrl()}/referrals?login=${encodeURIComponent(await loginToken(row, { minutes: SEND_LINK_TTL_DAYS * 24 * 60 }))}` : `${siteUrl()}/referrals`;
      const unsub = unsubUrl(row.code);
      await sendMail(message(row, render(row, st, e, { page, unsub }), unsub));
      sent++;
      await db().query(`UPDATE referral_email_recipients SET status = 'sent', sent_at = now(), error = NULL WHERE email_id = $1 AND code = $2`, [id, rec.code]);
      await logEvent(rec.code, "email", { subject: e.subject.slice(0, 120), emailId: id });
    } catch (err) {
      failed++;
      log.error?.("[referral email]", id, rec.email, err.message);
      await db().query(`UPDATE referral_email_recipients SET status = 'failed', error = $3 WHERE email_id = $1 AND code = $2`, [id, rec.code, String(err.message).slice(0, 300)]);
    }
    if (gapMs) await sleep(gapMs);
  }
  const [c] = await db().query(
    `SELECT count(*) FILTER (WHERE status = 'sent')::int AS sent, count(*) FILTER (WHERE status = 'failed')::int AS failed,
            count(*) FILTER (WHERE status = 'skipped')::int AS skipped, count(*) FILTER (WHERE status IN ('pending', 'sending'))::int AS left
       FROM referral_email_recipients WHERE email_id = $1`, [id]);
  await db().query(
    `UPDATE referral_emails SET sent = $2, failed = $3, skipped = $4,
        status = CASE WHEN $5 = 0 THEN 'sent' ELSE 'sending' END, finished_at = CASE WHEN $5 = 0 THEN now() ELSE NULL END
      WHERE id = $1 AND status <> 'cancelled'`, [id, c.sent, c.failed, c.skipped, c.left]);
  return { id, thisRun: { sent, failed, skipped }, ...c };
}

/** Start sending in the background (or inline when there's no background function, e.g. tests). */
export async function start(id) {
  const base = (process.env.URL || process.env.APPLY_SITE_URL || "").replace(/\/+$/, "");
  if (base && process.env.APPLY_SERVICE_KEY && process.env.URL) {
    try {
      const res = await fetch(`${base}/.netlify/functions/referral-email-background`, {
        method: "POST", headers: { "Content-Type": "application/json", "x-apply-key": process.env.APPLY_SERVICE_KEY }, body: JSON.stringify({ id }),
      });
      if (res.status === 202 || res.ok) return { mode: "background" };
    } catch (err) { console.warn("[referral email] background call failed:", err.message); }
  }
  return { mode: "inline", result: await run(id, { budgetMs: 20_000 }) };
}

/** Hourly: carry on with any email that didn't finish (a timed-out or failed run). */
export async function resumeStalled({ log = console } = {}) {
  let rows;
  try {
    rows = await db().query(
      `SELECT DISTINCT e.id FROM referral_emails e JOIN referral_email_recipients r ON r.email_id = e.id
        WHERE e.status = 'sending' AND (r.status = 'pending' OR (r.status = 'sending' AND r.attempted_at < now() - interval '15 minutes'))
          AND e.created_at < now() - interval '10 minutes' LIMIT 3`);
  } catch (err) { if (/referral_email/.test(err.message)) return { off: "run MIGRATION-referral-links.sql" }; throw err; }
  const out = [];
  for (const { id } of rows) out.push(await run(id, { budgetMs: 60_000, log }));
  return { resumed: out.length, out };
}

export async function cancel(id) {
  const rows = await db().query(`UPDATE referral_emails SET status = 'cancelled', finished_at = now() WHERE id = $1 AND status = 'sending' RETURNING id`, [id]);
  if (rows[0]) await db().query(`UPDATE referral_email_recipients SET status = 'skipped', error = 'cancelled' WHERE email_id = $1 AND status = 'pending'`, [id]);
  return { ok: rows.length > 0 };
}

export { KIND_LABELS };
