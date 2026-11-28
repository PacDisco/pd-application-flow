// "Finish your application" emails for applicants who started (step 1) but
// never sent the full application.
//
// Who: step1_at set, no step2_at, not withdrawn, no decision, and admissions
// hasn't stopped reminders for the application.
// When: START_REMINDER_HOURS after step 1 (4 h, 2, 5, 10 days); marked closed at
// START_CLOSE_DAYS (14) — a label, finishing later still works.
// To: the student (there are no parents on the application at step 1).
//
// On by default. Turn off with settings.startReminders.enabled = false in the
// form settings, or STEP1_REMINDERS=off on the Netlify site. Only applications
// started in the last START_CLOSE_DAYS are looked at, and a missed run (or
// switching on) never sends a burst: only the latest due email goes, earlier
// ones are recorded as skipped. Each send is claimed in the database first.
//
// State lives in applications.reminders.start = { sent: { "1": {at,to} }, skipped: [], closedAt }.
// Admissions' "stop reminders" (reminders.stopped) stops these too.

import { db } from "./db.mjs";
import { siteUrl } from "./http.mjs";
import * as A from "./applications.mjs";
import { mailOn, sendStartReminder } from "./notify.mjs";
import { logFamilyEmail } from "./email-log.mjs";
import { START_REMINDER_HOURS, START_CLOSE_DAYS, emailTemplate } from "../../../public/terms-kit.mjs";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
export const MIN_GAP_MS = 20 * HOUR;
export const MAX_SENDS_PER_RUN = 60;

export function startReminderSettings(schema) {
  const env = String(process.env.STEP1_REMINDERS || "").trim().toLowerCase();
  if (env === "off" || env === "false" || env === "0") return { enabled: false };
  return { enabled: schema?.settings?.startReminders?.enabled !== false };
}

/**
 * What to do for one application now. Pure (tested).
 *   { action: "send", stage, skip } · { action: "skip", stage, skip } · { action: "close" } · { action: "none", reason }
 */
export function startReminderAction(app, schema, now = new Date()) {
  if (!startReminderSettings(schema).enabled) return { action: "none", reason: "off" };
  if (!app.step1_at) return { action: "none", reason: "not started" };
  if (app.step2_at) return { action: "none", reason: "full application in" };
  if (app.paid_at) return { action: "none", reason: "paid" };
  if (app.status === "withdrawn") return { action: "none", reason: "withdrawn" };
  if (app.decision) return { action: "none", reason: "decided" };
  const r = app.reminders || {};
  if (r.stopped) return { action: "none", reason: "stopped" };
  const s = r.start || {};
  if (s.closedAt) return { action: "none", reason: "closed" };
  const age = now - new Date(app.step1_at);
  if (age >= START_CLOSE_DAYS * DAY) return { action: "close" };

  const sent = s.sent || {};
  const lastAt = Object.values(sent).map((x) => new Date(x?.at).getTime()).filter(Number.isFinite).sort((a, b) => b - a)[0];
  if (lastAt && now - lastAt < MIN_GAP_MS) return { action: "none", reason: "sent recently" };

  let due = 0;
  START_REMINDER_HOURS.forEach((h, i) => { if (age >= h * HOUR) due = i + 1; });
  if (!due) return { action: "none", reason: "not yet" };
  const latestDone = Math.max(0, ...Object.keys(sent).map(Number), ...(s.skipped || []).map(Number));
  if (due <= latestDone) return { action: "none", reason: "up to date" };
  const skip = [];
  for (let st = latestDone + 1; st < due; st++) skip.push(st);
  if (!emailTemplate(schema, `startReminder${due}`).enabled) return { action: "skip", stage: due, skip };
  return { action: "send", stage: due, skip };
}

export const startCloseDate = (step1At) => new Date(new Date(step1At).getTime() + START_CLOSE_DAYS * DAY);

// reminders.start, created on first use.
const START = `COALESCE(COALESCE(reminders, '{}'::jsonb)->'start', '{}'::jsonb)`;

async function claim(id, stage, skip) {
  const rows = await db().query(
    `UPDATE applications
        SET reminders = jsonb_set(COALESCE(reminders, '{}'::jsonb), '{start}',
              ${START}
              || jsonb_build_object('sent', COALESCE(${START}->'sent', '{}'::jsonb) || jsonb_build_object($2::text, jsonb_build_object('at', now(), 'pending', true)))
              || jsonb_build_object('skipped', COALESCE(${START}->'skipped', '[]'::jsonb) || $3::jsonb)),
            updated_at = now()
      WHERE id = $1 AND step2_at IS NULL AND status <> 'withdrawn'
        AND NOT (COALESCE(${START}->'sent', '{}'::jsonb) ? $2::text)
      RETURNING id`,
    [id, String(stage), JSON.stringify(skip)]);
  return rows.length > 0;
}

async function record(id, stage, value) {
  await db().query(
    `UPDATE applications SET reminders = jsonb_set(reminders, ARRAY['start', 'sent', $2::text], $3::jsonb), updated_at = now() WHERE id = $1`,
    [id, String(stage), JSON.stringify(value)]);
}

async function release(id, stage, err) {
  await db().query(
    `UPDATE applications SET reminders = jsonb_set(reminders #- ARRAY['start', 'sent', $2::text], '{start,lastError}',
       jsonb_build_object('at', now(), 'stage', $2::int, 'error', $3::text)), updated_at = now() WHERE id = $1`,
    [id, String(stage), String(err?.message || err).slice(0, 300)]);
}

async function patchStart(id, patch) {
  await db().query(
    `UPDATE applications SET reminders = jsonb_set(COALESCE(reminders, '{}'::jsonb), '{start}', ${START} || $2::jsonb), updated_at = now() WHERE id = $1`,
    [id, JSON.stringify(patch)]);
}

/** The departure's start date from HubSpot, or null (never fails the send). */
async function startDate(app, log) {
  try {
    const { programDates } = await import("./enrol.mjs");
    const d = await programDates(app);
    return d?.start || null;
  } catch (err) { log.warn?.("[start-reminders] start date:", err.message); return null; }
}

/** One pass over recent unfinished applications. Returns a summary. */
export async function runStartReminders({ schema, now = new Date(), log = console } = {}) {
  const out = { sent: 0, closed: 0, skipped: 0, failed: 0, checked: 0, off: false };
  if (!startReminderSettings(schema).enabled) { out.off = true; return out; }
  if (!mailOn()) { out.off = true; out.reason = "SMTP not configured"; return out; }
  const rows = await db().query(
    `SELECT ${A.COLS}, reminders, to_jsonb(applications)->'decision' AS decision FROM applications
      WHERE step1_at IS NOT NULL AND step2_at IS NULL AND paid_at IS NULL AND status <> 'withdrawn'
        AND step1_at > now() - interval '${START_CLOSE_DAYS + 2} days'
        AND NOT (COALESCE(reminders, '{}'::jsonb) ? 'stopped')
        AND NOT (COALESCE(reminders, '{}'::jsonb)->'start' ? 'closedAt')
      ORDER BY step1_at LIMIT 1000`);
  for (const app of rows) {
    out.checked++;
    const act = startReminderAction(app, schema, now);
    if (act.action === "close") { await patchStart(app.id, { closedAt: new Date().toISOString() }); out.closed++; continue; }
    if (act.action === "skip") {
      await patchStart(app.id, { skipped: [...((app.reminders?.start?.skipped) || []), ...act.skip, act.stage] });
      out.skipped++; continue;
    }
    if (act.action !== "send") continue;
    if (out.sent >= MAX_SENDS_PER_RUN) { out.deferred = (out.deferred || 0) + 1; continue; }
    if (!(await claim(app.id, act.stage, act.skip))) continue;
    try {
      const token = await A.addLinkToken(app.id);
      const link = `${siteUrl()}/?token=${encodeURIComponent(token)}`;
      const start = await startDate(app, log);
      const msg = await sendStartReminder(app, schema, act.stage, { link, closeDate: startCloseDate(app.step1_at), start, now });
      await record(app.id, act.stage, { at: new Date().toISOString(), to: msg.to });
      out.sent++;
      // On the HubSpot timeline, with the personal (login) link removed.
      const scrub = (x) => String(x || "").split(link).join(`${siteUrl()}/`);
      const lg = await logFamilyEmail(app, { ...msg, text: scrub(msg.text), html: scrub(msg.html.split(link.replace(/&/g, "&amp;")).join(`${siteUrl()}/`)) });
      await record(app.id, act.stage, { at: new Date().toISOString(), to: msg.to, hubspot: lg });
    } catch (err) {
      log.error(`[start-reminders] ${app.id} stage ${act.stage}:`, err.message);
      await release(app.id, act.stage, err);
      out.failed++;
    }
  }
  return out;
}
