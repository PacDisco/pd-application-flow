// The quiz result email: sent to the person who took the quiz, straight after
// they finish, with wording that depends on their result. Written in the
// dashboard (Quiz → Settings → Result email, and each result's "Email" box);
// rendered by quiz-kit.mjs renderResultEmail so the dashboard preview matches.
//
// Sent from the same Gmail mailbox as the application emails (SMTP_USER /
// SMTP_PASS), as APPLICANT_FROM_EMAIL (default admissions@), reply-to the same.
// Opens and clicks are tracked (kind "quiz_result" in email_sends), and the
// untracked copy is logged on the HubSpot contact's timeline.
//
// Status lives in quiz_responses.sync.email:
//   { status: "sending" | "sent" | "failed" | "skipped", at, subject?, error?, hubspot? }
// Each response gets the email once; "Send again" in the dashboard forces it.

import { db } from "./db.mjs";
import { siteUrl } from "./http.mjs";
import { sendMail, mailOn, applicantFrom, EMAIL_LOGO_URL } from "./notify.mjs";
import * as ET from "./email-tracking.mjs";
import * as HS from "./hubspot.mjs";
import * as Q from "../../../public/quiz-kit.mjs";
import { byId, publishedQuiz } from "./quiz.mjs";

/** Most result emails one address gets in a day (stops the form being used to spam someone). */
export const MAX_PER_ADDRESS_PER_DAY = 3;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const hsOn = () => !!(process.env.HUBSPOT_TOKEN || process.env.HUBSPOT_API_KEY || process.env.HUBSPOT_PRIVATE_APP_TOKEN);

async function setEmail(id, patch) {
  await db().query(`UPDATE quiz_responses SET sync = jsonb_set(sync, '{email}', COALESCE(sync->'email', '{}'::jsonb) || $2::jsonb) WHERE id = $1`, [id, JSON.stringify(patch)]);
}

export function renderFor(schema, r) {
  return Q.renderResultEmail(schema, r.archetype, { firstName: r.first_name, site: siteUrl(), logo: EMAIL_LOGO_URL });
}

/**
 * Send one response's result email. Never throws; returns { ok } / { skipped } / { error }.
 * force = send even if it was sent before (the dashboard's "Send again").
 */
export async function sendResultEmail(id, { schema, force = false, log = console } = {}) {
  try {
    const sc = schema || (await publishedQuiz()).schema;
    if (!Q.resultEmailSettings(sc).on) return { skipped: "the result email is turned off" };
    if (!mailOn()) return { skipped: "SMTP_USER / SMTP_PASS not set" };
    const r0 = await byId(id);
    if (!r0) return { error: "not found" };
    if (!EMAIL_RE.test(r0.email || "")) { await setEmail(id, { status: "skipped", error: "no valid email address", at: new Date().toISOString() }); return { skipped: "no valid email address" }; }
    if (!force) {
      const [{ n }] = await db().query(
        `SELECT count(*)::int AS n FROM quiz_responses WHERE lower(email) = lower($1) AND id <> $2 AND sync->'email'->>'status' = 'sent' AND created_at > now() - interval '1 day'`, [r0.email, id]);
      if (n >= MAX_PER_ADDRESS_PER_DAY) { await setEmail(id, { status: "skipped", error: `already sent ${n} today`, at: new Date().toISOString() }); return { skipped: "daily limit for this address" }; }
    }
    // Claim it, so two runs never both send.
    const claimed = await db().query(
      `UPDATE quiz_responses SET sync = sync || jsonb_build_object('email', jsonb_build_object('status', 'sending', 'at', now()))
        WHERE id = $1 AND ($2 OR NOT (sync ? 'email') OR (sync->'email'->>'status' = 'sending' AND (sync->'email'->>'at')::timestamptz < now() - interval '15 minutes'))
        RETURNING *`, [id, !!force]);
    const r = claimed[0];
    if (!r) return { skipped: "already sent" };
    const msg = renderFor(sc, r);
    if (!msg) { await setEmail(id, { status: "skipped", error: `no result "${r.archetype}" in the quiz`, at: new Date().toISOString() }); return { skipped: "unknown result" }; }
    const t = await ET.prepare("quiz_result", null, { subject: msg.subject, html: msg.html, recipients: 1 }, { log });
    try {
      await sendMail({ ...applicantFrom(), to: r.email, subject: msg.subject, text: msg.text, html: t.html });
    } catch (err) {
      await ET.discard(t.sendId);
      log.error?.("[quiz email]", id, err.message);
      await setEmail(id, { status: "failed", error: String(err.message).slice(0, 300), at: new Date().toISOString() });
      return { error: err.message };
    }
    await setEmail(id, { status: "sent", ok: true, error: null, subject: msg.subject.slice(0, 200), sendId: t.sendId, at: new Date().toISOString(), hubspot: null });
    if (r.hubspot_contact_id) await logOnHubspot(id, { schema: sc });
    return { ok: true, to: r.email, subject: msg.subject };
  } catch (err) {
    log.error?.("[quiz email]", id, err.message);
    return { error: err.message };
  }
}

/** Put a sent result email on the HubSpot contact's timeline (once). Never throws. */
export async function logOnHubspot(id, { schema } = {}) {
  try {
    if (!hsOn()) return { skipped: "HubSpot not configured" };
    const r = await byId(id);
    const e = r?.sync?.email;
    if (!r || e?.status !== "sent" || e?.hubspot?.id) return { skipped: "nothing to log" };
    if (!r.hubspot_contact_id) return { skipped: "no HubSpot contact yet" };
    const msg = renderFor(schema || (await publishedQuiz()).schema, r);
    if (!msg) return { skipped: "unknown result" };
    const out = await HS.logEmail({ subject: msg.subject, html: msg.html, text: msg.text, from: applicantFrom().from, to: [r.email], contactIds: [r.hubspot_contact_id], at: new Date(e.at || Date.now()) });
    await setEmail(id, { hubspot: { id: out?.id ? String(out.id) : null, at: new Date().toISOString() } });
    return { ok: true };
  } catch (err) {
    await setEmail(id, { hubspot: { error: String(err.message).slice(0, 300), at: new Date().toISOString() } }).catch(() => {});
    return { error: err.message };
  }
}

/** A test copy of the DRAFT email for one result, to a staff member (from the dashboard). */
export async function sendTest({ schema, archetype, to, firstName }) {
  if (!schema || schema.kind !== "quiz") throw Object.assign(new Error("Send the quiz draft."), { status: 400 });
  if (!EMAIL_RE.test(String(to || ""))) throw Object.assign(new Error("No address to send the test to."), { status: 422 });
  if (!mailOn()) throw Object.assign(new Error("Email isn't set up on the apply site (SMTP_USER / SMTP_PASS)."), { status: 409 });
  const errors = Q.lintResultEmail(schema).filter((m) => m.level === "error");
  if (errors.length) throw Object.assign(new Error(errors[0].message), { status: 422 });
  const msg = Q.renderResultEmail(schema, archetype, { firstName: firstName || "Alex", site: siteUrl(), logo: EMAIL_LOGO_URL });
  if (!msg) throw Object.assign(new Error("Unknown result."), { status: 422 });
  await sendMail({ ...applicantFrom(), to, subject: `[TEST] ${msg.subject}`, text: msg.text, html: msg.html });
  return { ok: true, to, subject: msg.subject };
}
