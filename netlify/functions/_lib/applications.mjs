// Application records + the sync that pushes them to Jotform and HubSpot.
//
// One row per application in `applications` (see MIGRATION-apply.sql in
// pd-dashboard). The row keeps:
//   answers    every answer, keyed by field key (step 1 + step 2 + derived)
//   jf_step1   the step-1 record in Jotform submission shape   ┐ what the
//   jf_step2   the full application in Jotform submission shape ┘ portals read
//   sync       per-target status { jf1, jf2, hsContact, hsDeal, hsStep2, hsInterview, hsPaid }
//
// Sync is idempotent and safe to re-run: every target records when it
// succeeded and is skipped afterwards. A short row lock stops two runs (the
// step-1 sync still going when step 2 lands) from creating duplicate deals.

import { db } from "./db.mjs";
import { hashToken, newToken, fileUrl, flag } from "./http.mjs";
import * as K from "../../../public/form-kit.mjs";
import * as HS from "./hubspot.mjs";
import * as HSF from "./hsforms.mjs";
import * as JF from "./jotform.mjs";
import * as R from "./routing.mjs";
import { alertOn, mailOn, sendStep1Alert, sendInterviewNeededAlert, sendFeeConfirmation, sendFeePaidAlert, familyRecipients, feeConfirmationContent, applicantFrom } from "./notify.mjs";
import { logFamilyEmail } from "./email-log.mjs";
import { refreshInterview } from "./interview-check.mjs";
import { publishedTermsOrNull } from "./terms.mjs";
import { emailTemplate } from "../../../public/terms-kit.mjs";
import * as REF from "./referral-links.mjs";

export const mirrorOn = () => flag("JOTFORM_MIRROR", true);
export const hubspotSyncOn = () => flag("HUBSPOT_SYNC", true);
export const paymentSyncOn = () => flag("HUBSPOT_PAYMENT_SYNC", true);

export const COLS = `id, email, first_name, last_name, program, term, season, travel_year, program_type, deal_amount, status,
  answers, form_rev, jf_step1, jf_step2, step1_at, step2_at, interview_at, interview, paid_at, payment,
  hubspot_contact_id, hubspot_deal_id, jotform_step1_id, jotform_step2_id, sync, attribution, ip, user_agent, created_at, updated_at`;

export async function byToken(token) {
  if (!token || typeof token !== "string" || token.length < 20) return null;
  const h = hashToken(token);
  const rows = await db().query(`SELECT ${COLS} FROM applications WHERE token_hash = $1`, [h]);
  if (rows[0]) return rows[0];
  // "Continue your application" links from reminder emails carry their own
  // token (MIGRATION-reminders.sql). Before that migration the column doesn't
  // exist — then there are no such links, so not finding one is the answer.
  try {
    const more = await db().query(`SELECT ${COLS} FROM applications WHERE $1 = ANY(link_token_hashes) LIMIT 1`, [h]);
    return more[0] || null;
  } catch { return null; }
}

/**
 * A new resume token for an emailed link. The applicant's browser token keeps
 * working, and so does every link ever emailed. Returns the raw token.
 */
export async function addLinkToken(appId) {
  const token = newToken();
  // Kept indefinitely: a link a family was emailed must always open their
  // application, whenever they come back to it.
  await db().query(
    `UPDATE applications SET link_token_hashes = ARRAY[$2::text] || link_token_hashes WHERE id = $1`,
    [appId, hashToken(token)]);
  return token;
}

export async function byId(id) {
  if (!/^[0-9a-f-]{36}$/i.test(String(id || ""))) return null;
  const rows = await db().query(`SELECT ${COLS} FROM applications WHERE id = $1`, [id]);
  return rows[0] || null;
}

/** Jotform-shaped records for both forms from the merged answers. */
export function jotformShapes(schema, answers) {
  const opts = { fileUrl };
  return {
    jf1: { answers: K.toJotformAnswers(schema, "step1", answers, opts) },
    jf2: { answers: K.toJotformAnswers(schema, "step2", answers, opts) },
  };
}

export async function createFromStep1({ schema, rev, clean, attribution, ip, userAgent }) {
  const token = newToken();
  const answers = K.computeDerived(schema, clean);
  const facts = K.enrolmentFacts(schema, answers);
  const { jf1 } = jotformShapes(schema, answers);
  const rows = await db().query(
    `INSERT INTO applications (token_hash, email, first_name, last_name, program, term, season, travel_year, program_type,
       deal_amount, status, answers, form_rev, jf_step1, step1_at, attribution, ip, user_agent)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'step1',$11,$12,$13, now(), $14, $15, $16)
     RETURNING ${COLS}`,
    [hashToken(token), answers.email, answers.name?.first || "", answers.name?.last || "", facts.program, answers.term || "",
      facts.season, facts.year, facts.programType, facts.price, JSON.stringify(answers), rev, JSON.stringify(jf1),
      JSON.stringify(attribution || {}), ip || null, String(userAgent || "").slice(0, 300)],
  );
  return { app: rows[0], token };
}

/** Save the "how you plan to pay" answer (between step 1 and step 2) on the application. */
export async function saveFunding(app, { sources, plan, tuition }) {
  const funding = { sources, plan, tuition: tuition ?? null, at: new Date().toISOString() };
  const rows = await db().query(
    `UPDATE applications SET answers = $2, updated_at = now() WHERE id = $1 RETURNING ${COLS}`,
    [app.id, JSON.stringify({ ...(app.answers || {}), funding })],
  );
  return rows[0];
}

export async function saveStep2(app, { schema, rev, clean }) {
  // Step-1 answers win for identity fields — step 2 never re-asks them.
  // The funding answer (saved between the two steps) is carried over too.
  const answers = K.computeDerived(schema, { ...clean, ...pickStep(schema, "step1", app.answers) });
  if (app.answers?.funding) answers.funding = app.answers.funding;
  const { jf1, jf2 } = jotformShapes(schema, answers);
  const rows = await db().query(
    `UPDATE applications SET answers = $2, form_rev = $3, jf_step1 = $4, jf_step2 = $5,
       step2_at = COALESCE(step2_at, now()),
       status = CASE WHEN status = 'step1' THEN 'step2' ELSE status END, updated_at = now()
     WHERE id = $1 RETURNING ${COLS}`,
    [app.id, JSON.stringify(answers), rev, JSON.stringify(jf1), JSON.stringify(jf2)],
  );
  return rows[0];
}

function pickStep(schema, stepKey, answers) {
  const out = {};
  for (const f of K.stepFields(schema, stepKey)) if (answers?.[f.key] !== undefined) out[f.key] = answers[f.key];
  return out;
}

export async function markInterview(app, booking) {
  const rows = await db().query(
    `UPDATE applications SET interview = $2, interview_at = COALESCE(interview_at, now()),
       status = CASE WHEN status IN ('step1','step2') THEN 'interview' ELSE status END, updated_at = now()
     WHERE id = $1 RETURNING ${COLS}`,
    [app.id, JSON.stringify(booking || {})],
  );
  return rows[0];
}

/**
 * The most recent FULL application (step 2 done) from this email, other than
 * `exceptId`. The date of birth must match too, so typing someone else's
 * email can't pull their application (health, passport) into a new one.
 */
export async function previousFullApplication(email, dob, exceptId) {
  if (!email || !dob) return null;
  const rows = await db().query(
    `SELECT ${COLS} FROM applications
      WHERE lower(email) = lower($1) AND step2_at IS NOT NULL AND id <> $2
      ORDER BY step2_at DESC LIMIT 10`,
    [String(email).trim(), exceptId],
  );
  return rows.find((r) => String(r.answers?.dob || "") === String(dob)) || null;
}

/**
 * Returning applicant: copy the step-2 answers from their previous full
 * application into this one and clear the interview, so they go straight to
 * payment. Step-1 answers (program, dates, contact details) are the new ones.
 */
export async function reusePreviousApplication(app, prev, { schema, rev }) {
  const updated = await saveStep2(app, { schema, rev, clean: pickStep(schema, "step2", prev.answers) });
  const interview = {
    source: "previous-application", reused: true, fromApplication: prev.id,
    previousProgram: prev.program || null, previousTerm: prev.term || null,
    previousInterviewAt: prev.interview_at || null, at: new Date().toISOString(),
  };
  const rows = await db().query(
    `UPDATE applications SET interview = $2, updated_at = now() WHERE id = $1 RETURNING ${COLS}`,
    [app.id, JSON.stringify(interview)],
  );
  return rows[0] || { ...updated, interview };
}

/** Idempotent: returns { app, first } — first=false when it was already paid. */
export async function markPaid(appId, payment) {
  const rows = await db().query(
    `UPDATE applications SET paid_at = now(), payment = $2, status = 'paid', updated_at = now()
     WHERE id = $1 AND paid_at IS NULL RETURNING ${COLS}`,
    [appId, JSON.stringify(payment)],
  );
  if (rows[0]) return { app: rows[0], first: true };
  return { app: await byId(appId), first: false };
}

/** Merge keys into applications.sync (undefined removes a key). */
export async function setSyncPatch(id, patch) { return setSync(id, patch); }

async function setSync(id, patch, cols = {}) {
  // Keys set to undefined are removed (e.g. clearing an old error).
  const remove = Object.keys(patch).filter((k) => patch[k] === undefined);
  const sets = ["sync = (sync - $3::text[]) || $2::jsonb", "updated_at = now()"];
  const vals = [id, JSON.stringify(patch), remove];
  for (const [k, v] of Object.entries(cols)) {
    if (!["hubspot_contact_id", "hubspot_deal_id", "jotform_step1_id", "jotform_step2_id"].includes(k)) continue;
    vals.push(v);
    sets.push(`${k} = $${vals.length}`);
  }
  await db().query(`UPDATE applications SET ${sets.join(", ")} WHERE id = $1`, vals);
}

async function lock(id) {
  const rows = await db().query(
    `UPDATE applications SET sync_lock = now() + interval '3 minutes', sync_pending = false
     WHERE id = $1 AND (sync_lock IS NULL OR sync_lock < now()) RETURNING id`, [id]);
  if (rows[0]) return true;
  await db().query(`UPDATE applications SET sync_pending = true WHERE id = $1`, [id]);
  return false;
}

async function unlock(id) {
  const rows = await db().query(`UPDATE applications SET sync_lock = NULL WHERE id = $1 RETURNING sync_pending`, [id]);
  return !!rows[0]?.sync_pending;
}

export const FEE_EMAIL_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;

const ok = (extra = {}) => ({ ok: true, at: new Date().toISOString(), ...extra });
const fail = (err) => ({ ok: false, at: new Date().toISOString(), error: String(err?.message || err).slice(0, 500) });

/**
 * Built-in contact mapping for the student's own details. Used only for a
 * field that has NO contact mapping in the form editor (a mapping set there
 * always wins), so these reach HubSpot without anyone having to map them.
 * Fields marked `sensitive` in the form (passport, health, …) are never sent
 * by default — map one in the editor if HubSpot really should hold it.
 * Property names are the existing ones in the Pacific Discovery portal.
 */
export const DEFAULT_CONTACT_MAP = {
  name: { first: "firstname", last: "lastname" },
  email: "email",
  mobile: "mobilephone",
  dob: "date_of_birth_",
  gender: "gender",
  pronouns: "preferred_pronouns",
  homeAddress: { street: "address", city: "city", state: "state", zip: "zip" },
  homeCountry: "country",
  homePhone: "phone",
  highSchool: "high_school",
  schoolYear: "school_year",
};

/**
 * Program, travel term and WhatsApp number on the contact (the deal holds the
 * program too, but admissions views, lists and filters work on contacts):
 *   program → PD Program Interest (pd_program_interest)
 *   term    → My interest is for (my_interest_is_for, "Spring 2027"),
 *             PD Travel Season + PD Travel Year
 *   mobile  → WhatsApp Phone Number (hs_whatsapp_phone_number, +15551234567)
 * The latest application wins. A form-editor mapping on any of these fields
 * still overrides this.
 */
export const ENROLMENT_CONTACT_PROPS = {
  program: "pd_program_interest", term: "my_interest_is_for",
  season: "pd_travel_season", year: "pd_travel_year", whatsapp: "hs_whatsapp_phone_number",
};

/** { cc, number } or "+1 805…" → "+1805…" (E.164-ish), "" if there aren't enough digits. */
export function whatsappNumber(v) {
  const text = typeof v === "object" && v ? K.phoneText(v) : String(v || "");
  const digits = text.replace(/\D/g, "");
  return digits.length >= 8 && /^\s*\+/.test(text) ? `+${digits}` : "";
}

export function enrolmentContactProps(schema, answers) {
  const a = answers || {};
  const f = K.enrolmentFacts(schema, a);
  const P = ENROLMENT_CONTACT_PROPS;
  const out = {};
  if (f.program) out[P.program] = f.program;
  if (a.term) out[P.term] = String(a.term);
  if (f.season) out[P.season] = f.season;
  if (f.year) out[P.year] = String(f.year);
  const wa = whatsappNumber(a.mobile);
  if (wa) out[P.whatsapp] = wa;
  return out;
}

/** Contact / deal properties: the form editor's mapping, else (contacts) the built-in default. */
export function hubspotProps(schema, answers, target, { defaults = target === "contact" } = {}) {
  const props = target === "contact" && defaults ? enrolmentContactProps(schema, answers) : {};
  for (const { field } of K.allFields(schema)) {
    let map = field.hubspot?.[target];
    if (!map && defaults && !field.sensitive) map = DEFAULT_CONTACT_MAP[field.key];
    const v = answers[field.key];
    if (!map || v == null || v === "") continue;
    if (typeof map === "object" && field.type === "fullname") {
      if (map.first) props[map.first] = v.first || "";
      if (map.last) props[map.last] = v.last || "";
    } else if (typeof map === "object" && field.type === "address") {
      // Split the address into HubSpot's separate address properties.
      const parts = {
        street: [v.addr_line1, v.addr_line2].filter(Boolean).map((s) => String(s).trim()).join(", "),
        city: v.city, state: v.state, zip: v.postal, country: v.country,
      };
      for (const [part, prop] of Object.entries(map)) if (prop && parts[part]) props[prop] = String(parts[part]).trim();
    } else if (typeof map === "string") {
      props[map] = field.type === "date" ? v : K.valueText(field, v);
    }
  }
  return props;
}

/** Stable fingerprint of the contact properties, so a change (step 2, a new mapping) is pushed once. */
const propsSig = (props) => JSON.stringify(Object.keys(props).sort().map((k) => [k, props[k]]));

/**
 * Write the application's contact properties to the student's HubSpot
 * contact when they differ from what was last pushed. Creates the contact
 * (upsert by email) if there isn't one yet. Returns "ok", "unchanged" or throws.
 */
export async function pushContactProps(app, schema, { force = false } = {}) {
  const props = { ...hubspotProps(schema, app.answers || {}, "contact"), company_tag: process.env.HUBSPOT_COMPANY_TAG || "Pacific Discovery" };
  const sig = propsSig(props);
  if (!force && app.hubspot_contact_id && app.sync?.hsContact?.ok && app.sync.hsContact.sig === sig) return "unchanged";
  const c = await HS.upsertContact(app.email, props);
  app.hubspot_contact_id = c.id;
  await setSync(app.id, { hsContact: ok({ dropped: c.dropped, created: c.created, sig, fields: Object.keys(props).length }), hsError: undefined }, { hubspot_contact_id: c.id });
  return "ok";
}

/**
 * One-off backfill: push contact properties for every application that has
 * reached step 1, oldest first. Run from the background function.
 */
export async function backfillContacts(schema, { since = null, log = console } = {}) {
  const rows = await db().query(
    `SELECT ${COLS} FROM applications WHERE step1_at IS NOT NULL ${since ? "AND created_at >= $1" : ""} ORDER BY created_at`,
    since ? [since] : []);
  const res = { total: rows.length, pushed: 0, unchanged: 0, failed: [] };
  for (const app of rows) {
    try {
      const r = await pushContactProps(app, schema);
      if (r === "ok") res.pushed += 1; else res.unchanged += 1;
    } catch (err) {
      log.error("[backfill contact]", app.id, err.message);
      await setSync(app.id, { hsError: fail(err) }).catch(() => {});
      res.failed.push({ id: app.id, email: app.email, error: String(err.message).slice(0, 200) });
    }
  }
  return res;
}

/**
 * Starting AND completing an application make the contact a new lead: lead
 * status (default "NEW" = "New lead"; settings.leadStatus = "" turns it off)
 * is ALWAYS set, whatever it was. Lifecycle stage moves to "lead" only from
 * nothing or Subscriber (see lifecycleMayBecome).
 */
export function step1LeadProps(schema) {
  const st = schema?.settings || {};
  const leadStatus = st.leadStatus === undefined ? "NEW" : String(st.leadStatus || "");
  return {
    ...(leadStatus ? { hs_lead_status: leadStatus } : {}),
    lifecyclestage: "lead",
    company_tag: process.env.HUBSPOT_COMPANY_TAG || "Pacific Discovery",
  };
}

/** Run every outstanding sync target for one application. */
export async function syncApplication(id, { schema, log = console, inline = false } = {}) {
  if (!(await lock(id))) return { skipped: "locked" };
  let again = false;
  const results = {};
  try {
    do {
      const app = await byId(id);
      if (!app) return { error: "not found" };
      Object.assign(results, await syncOnce(app, schema, log, { inline }));
      again = await unlock(id);
      if (again && !(await lock(id))) break;
    } while (again);
  } catch (err) {
    await unlock(id).catch(() => {});
    throw err;
  }
  return results;
}

async function syncOnce(app, schema, log, { inline = false } = {}) {
  const s = app.sync || {};
  const out = {};
  const answers = app.answers || {};
  const jfForms = schema?.settings?.jotform || {};
  let hsReady = !!(process.env.HUBSPOT_TOKEN || process.env.HUBSPOT_API_KEY || process.env.HUBSPOT_PRIVATE_APP_TOKEN);

  // Wrong HubSpot account → write nothing, and say so on the application.
  if (hsReady) {
    try { await HS.checkPortal(); }
    catch (err) {
      log.error("[sync portal]", err.message);
      await setSync(app.id, { hsError: fail(err) });
      out.hubspot = err.message;
      hsReady = false;
    }
  }

  // ── HubSpot form submission + source properties (FIRST) ──────────────────
  // Runs before the Jotform mirror (which can fire the old Zap) and before the
  // CRM upsert, so the contact is created by the HubSpot form with the
  // visitor's cookie and HubSpot's Original Source is the real channel.
  if (hsReady && app.step1_at && !s.hsSource?.ok) {
    try {
      const names = hubspotProps(schema, answers, "contact");
      const r = await HSF.submitAndAttribute({
        formGuid: String(schema?.settings?.hubspotFormGuid || process.env.HUBSPOT_STEP1_FORM_GUID || "").trim(),
        fields: { email: app.email, firstname: names.firstname || app.first_name || "", lastname: names.lastname || app.last_name || "" },
        attr: app.attribution || {}, ip: app.ip, conversion: "Application (step 1)", waitMs: inline ? 6000 : 30000,
        extraProps: step1LeadProps(schema), resetLeadStatus: true,
      });
      await setSync(app.id, { hsSource: ok({ form: r.formOk, formError: r.formError, waited: r.waited, note: r.note, dropped: r.dropped }) });
      out.hsSource = r.formError ? `ok (form: ${r.formError})` : "ok";
    } catch (err) { log.error("[sync hsSource]", err.message); await setSync(app.id, { hsSource: fail(err) }); out.hsSource = err.message; }
  }

  // ── Jotform mirror ───────────────────────────────────────────────────────
  if (mirrorOn() && app.step1_at && !app.jotform_step1_id && jfForms.step1) {
    try {
      const sid = await JF.createSubmission(jfForms.step1, K.toJotformParams(schema, "step1", answers, { fileUrl }));
      await setSync(app.id, { jf1: ok({ id: sid }) }, { jotform_step1_id: sid });
      app.jotform_step1_id = sid; out.jf1 = "ok";
    } catch (err) { log.error("[sync jf1]", err.message); await setSync(app.id, { jf1: fail(err) }); out.jf1 = err.message; }
  }
  if (mirrorOn() && app.step2_at && !app.jotform_step2_id && jfForms.step2) {
    try {
      const sid = await JF.createSubmission(jfForms.step2, K.toJotformParams(schema, "step2", answers, { fileUrl }));
      await setSync(app.id, { jf2: ok({ id: sid }) }, { jotform_step2_id: sid });
      app.jotform_step2_id = sid; out.jf2 = "ok";
    } catch (err) { log.error("[sync jf2]", err.message); await setSync(app.id, { jf2: fail(err) }); out.jf2 = err.message; }
  }

  // ── HubSpot: contact (always, from step 1) + applicant deal ──────────────
  // The contact is created/updated as soon as step 1 is in, in both modes —
  // upsert-by-email, so it never duplicates a contact the Zap also touches.
  // The deal is only created here when HUBSPOT_SYNC is on (otherwise the Zap
  // makes it, and step 2 / payment find it).
  if (hsReady) {
    try {
      // Pushed whenever the mapped answers differ from the last push — step 2,
      // a later edit, or a new mapping — in both HUBSPOT_SYNC modes.
      const r = await pushContactProps(app, schema);
      if (r === "ok") out.hsContact = "ok";
      if (hubspotSyncOn() && !app.hubspot_deal_id) {
        const deal = await createApplicantDeal(app, schema);
        app.hubspot_deal_id = deal.id;
        await setSync(app.id, { hsDeal: ok({ dropped: deal.dropped, reused: !!deal.reused }) }, { hubspot_deal_id: deal.id });
        out.hsDeal = "ok";
      }
    } catch (err) {
      log.error("[sync hubspot]", err.message);
      await setSync(app.id, { hsError: fail(err) });
      out.hubspot = err.message;
    }
  }

  // ── Came through a student's referral link ────────────────────────────────
  // Recorded in `referrals`, linked to the referrer in HubSpot ("Referred by"),
  // and admissions is told to apply the friend discount. Done once.
  if (app.step1_at && app.attribution?.ref && !s.referral?.ok) {
    try {
      const r = await REF.syncForApplication(app, { hubspot: hsReady });
      const linked = r.skipped || !hsReady || r.referred === "ok" || r.stage === "duplicate";
      await setSync(app.id, { referral: linked ? ok(r) : fail(r.referred || "not linked yet") });
      out.referral = linked ? "ok" : r.referred;
    } catch (err) { log.error("[sync referral]", err.message); await setSync(app.id, { referral: fail(err) }); out.referral = err.message; }
  }

  // ── Completed application → new lead again ───────────────────────────────
  if (hsReady && app.step2_at && app.hubspot_contact_id && !s.hsLead2?.ok) {
    try {
      const lead = step1LeadProps(schema);
      const cur = await HS.getContact(app.hubspot_contact_id, ["lifecyclestage"]).catch(() => null);
      if (!HSF.lifecycleMayBecome(cur?.properties?.lifecyclestage, "lead")) delete lead.lifecyclestage;
      const r = await HS.patchContact(app.hubspot_contact_id, lead);
      await setSync(app.id, { hsLead2: ok({ dropped: r.dropped }) });
      out.hsLead2 = "ok";
    } catch (err) { log.error("[sync lead2]", err.message); await setSync(app.id, { hsLead2: fail(err) }); out.hsLead2 = err.message; }
  }

  // ── Alert admissions: new step-1 applicant ───────────────────────────────
  // Sent once, after the HubSpot contact attempt so the email can link to it.
  if (app.step1_at && !s.alert1 && alertOn()) {
    try {
      const to = await sendStep1Alert(app, schema);
      await setSync(app.id, { alert1: ok({ to }), alert1Error: undefined });
      out.alert1 = "ok";
    } catch (err) { log.error("[sync alert1]", err.message); await setSync(app.id, { alert1Error: fail(err) }); out.alert1 = err.message; }
  }

  // ── Interview fallback: "couldn't book" → tell admissions to arrange it ──
  if (app.interview?.fallback && !app.interview_at && !s.interviewNeeded) {
    const res = {}; const errs = [];
    if (alertOn()) {
      try { res.to = await sendInterviewNeededAlert(app, schema); } catch (err) { errs.push(`email: ${err.message}`); }
    }
    if (hsReady) {
      try {
        const { contactId, dealId } = await resolveHubspot(app, schema);
        const fb = app.interview;
        await HS.addNote(`<p><strong>Interview still needed</strong> — the applicant couldn't book through the online application (${escapeHtml(fb.reasonLabel || fb.reason || "")}).</p>${fb.note ? `<p>Their note: ${escapeHtml(fb.note)}</p>` : ""}<p>Please contact them to arrange the admissions interview.</p>`, { contactId, dealId });
        res.hubspotNote = true;
      } catch (err) { errs.push(`HubSpot note: ${err.message}`); }
    }
    if (errs.length) { await setSync(app.id, { interviewNeededError: { ok: false, at: new Date().toISOString(), error: errs.join("; ") } }); out.interviewNeeded = errs.join("; "); }
    else { await setSync(app.id, { interviewNeeded: ok(res), interviewNeededError: undefined }); out.interviewNeeded = "ok"; }
  }

  // ── Interview booked outside the application? (HubSpot meeting) ─────────
  // Before anything emails the family, so the email knows.
  if (app.step2_at && !app.interview_at && hsReady) {
    const before = app.interview_at;
    app = await refreshInterview(app, schema, { log });
    if (app.interview_at && !before) out.interviewFound = app.interview?.label || "yes";
  }

  // ── Application fee paid → confirmation to the family + alert admissions ─
  // Student and parents get the receipt + next steps with the terms they were
  // shown at checkout (the version is recorded on the payment). Only for fees
  // paid in the last 3 days, so a "Retry sync" on an old application never
  // emails a family out of the blue.
  const paidRecently = app.paid_at && Date.now() - new Date(app.paid_at).getTime() < FEE_EMAIL_WINDOW_MS;
  if (paidRecently && !s.feeEmail && mailOn() && emailTemplate(schema, "feeConfirmation").enabled) {
    try {
      const v = app.payment?.termsVersion;
      const terms = await publishedTermsOrNull(v ? { version: v } : {});
      const msg = await sendFeeConfirmation(app, schema, terms);
      await setSync(app.id, { feeEmail: ok({ to: msg.to, termsVersion: terms?.version ?? null }), feeEmailError: undefined });
      out.feeEmail = "ok";
      // On the student's, parents' and deal's HubSpot timelines.
      const lg = await logFamilyEmail(app, msg);
      await setSync(app.id, { feeEmailLog: lg.error ? { ok: false, at: new Date().toISOString(), error: lg.error } : ok(lg) });
    } catch (err) { log.error("[sync feeEmail]", err.message); await setSync(app.id, { feeEmailError: fail(err) }); out.feeEmail = err.message; }
  } else if (s.feeEmail?.ok && s.feeEmailLog?.ok === false) {
    // The email went but HubSpot didn't take the log (e.g. a missing scope,
    // since fixed). Log it now — never resend the email itself.
    const v = s.feeEmail.termsVersion;
    const terms = await publishedTermsOrNull(v ? { version: v } : {});
    const c = feeConfirmationContent(app, schema, terms);
    const lg = await logFamilyEmail(app, { to: s.feeEmail.to || familyRecipients(app), from: applicantFrom().from, subject: c.subject, text: c.text, html: c.html }, { at: s.feeEmail.at });
    await setSync(app.id, { feeEmailLog: lg.error ? { ok: false, at: new Date().toISOString(), error: lg.error } : ok({ ...lg, late: true }) });
    out.feeEmailLog = lg.error || "ok";
  }
  if (paidRecently && !s.feeAlert && alertOn()) {
    try {
      const to = await sendFeePaidAlert(app);
      await setSync(app.id, { feeAlert: ok({ to }), feeAlertError: undefined });
      out.feeAlert = "ok";
    } catch (err) { log.error("[sync feeAlert]", err.message); await setSync(app.id, { feeAlertError: fail(err) }); out.feeAlert = err.message; }
  }

  if (!hsReady) return out;

  // ── HubSpot: full application in, fee not paid → PD Applications ─────────
  // Runs in both modes (HUBSPOT_SYNC on, or the Zap creating the deal): the
  // deal is put in the application pipeline at "Application Complete" so
  // admissions can see who applied but hasn't paid. Once the fee is paid the
  // payment step moves it on to the program pipeline instead.
  if (app.step2_at && !app.paid_at && !s.hsStep2 && (hubspotSyncOn() || paymentSyncOn())) {
    try {
      const r = await placeInApplicationPipeline(app, schema);
      await setSync(app.id, { hsStep2: ok(r), hsStep2Error: undefined }, { hubspot_deal_id: r.dealId, ...(r.contactId ? { hubspot_contact_id: r.contactId } : {}) });
      app.hubspot_deal_id = r.dealId;
      out.hsStep2 = "ok";
    } catch (err) { log.error("[sync step2]", err.message); await setSync(app.id, { hsStep2Error: fail(err) }); out.hsStep2 = err.message; }
  }

  // ── HubSpot: interview note (+ stage when the pipeline has one) ──────────
  if (app.interview_at && !s.hsInterview && (hubspotSyncOn() || paymentSyncOn())) {
    try {
      const { contactId, dealId } = await resolveHubspot(app, schema);
      const when = app.interview?.label || app.interview?.start || "a time chosen in the scheduler";
      // A meeting found in HubSpot is already on the timeline — no note.
      if (app.interview?.source !== "hubspot") {
        await HS.addNote(`<p><strong>Admissions interview booked</strong> via the online application: ${escapeHtml(when)}.</p>`, { contactId, dealId });
      }
      if (dealId) {
        const deal = await HS.getDeal(dealId);
        const pipes = await HS.dealPipelines();
        const pipe = pipes.find((p) => p.id === String(deal?.properties?.pipeline));
        const st = R.findStage(pipe, "interviewBooked");
        // PD Applications, or a program pipeline still at "Application Fee
        // Received" (interview booked after paying) — never backwards.
        if (st && pipe && R.isForward(pipe, deal?.properties?.dealstage, st)) await HS.updateDeal(dealId, { dealstage: st.id });
      }
      await setSync(app.id, { hsInterview: ok() });
      out.hsInterview = "ok";
    } catch (err) { log.error("[sync interview]", err.message); await setSync(app.id, { hsInterview: undefined, hsInterviewError: fail(err) }); out.hsInterview = err.message; }
  }

  // ── HubSpot: application fee paid → program pipeline ─────────────────────
  if (app.paid_at && !s.hsPaid && paymentSyncOn()) {
    try {
      const res = await applyAppFee(app, schema);
      await setSync(app.id, { hsPaid: ok(res), hsPaidError: undefined }, { hubspot_deal_id: res.dealId, ...(res.contactId ? { hubspot_contact_id: res.contactId } : {}) });
      app.hubspot_deal_id = res.dealId;
      out.hsPaid = "ok";
    } catch (err) { log.error("[sync paid]", err.message); await setSync(app.id, { hsPaidError: fail(err) }); out.hsPaid = err.message; }
  }
  // ── HubSpot: parents + Pacific Discovery program record (application in) ─
  // Parents are created/updated (by email) and linked to the student and the
  // deal once the full application is in; after the fee is paid, student,
  // parents and deal are linked to the matching program record
  // (custom object 2-58411705) with the Student / Parent labels the portals
  // use to decide which tabs to show. Each part is idempotent; the program
  // link retries on every later sync until a matching record exists.
  // The program record link waits for the application fee: only paid
  // applicants are put on a program. (An older "couldn't link" error on an
  // unpaid application is cleared — it will be retried once they pay.)
  if (!app.paid_at && !s.hsProgram && s.hsProgramError) await setSync(app.id, { hsProgramError: undefined });
  const wantFamily = !s.hsFamily;
  const wantProgram = !s.hsProgram && !!app.paid_at;
  if (app.step2_at && (hubspotSyncOn() || paymentSyncOn()) && (wantFamily || wantProgram)) {
    try {
      const r = await linkFamilyAndProgram(app, schema, { family: wantFamily, program: wantProgram });
      const patch = {};
      if (r.family) patch.hsFamily = ok(r.family);
      if (r.program?.record) { patch.hsProgram = ok(r.program); patch.hsProgramError = undefined; }
      else if (r.program) patch.hsProgramError = { ok: false, at: new Date().toISOString(), error: r.program.reason, candidates: r.program.candidates };
      if (r.family) patch.hsFamilyError = undefined;
      await setSync(app.id, patch);
      out.hsFamily = "ok"; out.hsProgram = r.program?.record ? "ok" : r.program?.reason;
    } catch (err) { log.error("[sync family]", err.message); await setSync(app.id, { hsFamilyError: fail(err) }); out.hsFamily = err.message; }
  }

  return out;
}

/**
 * Put the deal in the application pipeline ("PD Applications", or
 * HUBSPOT_APPLICATION_PIPELINE) at Application Complete — creating the deal if
 * neither pd-apply nor the Zap has made one yet.
 */
export async function placeInApplicationPipeline(app, schema) {
  const pipes = await HS.dealPipelines();
  const applicant = R.findApplicantPipeline(pipes, process.env.HUBSPOT_APPLICATION_PIPELINE);
  if (!applicant) throw new Error(`No application pipeline in HubSpot (looked for "${process.env.HUBSPOT_APPLICATION_PIPELINE || "PD Applications"}")`);
  const stage = R.findStage(applicant, "applicationComplete") || R.findStage(applicant, "applicationReceived") || applicant.stages?.[0];
  const { contactId, dealId: found } = await resolveHubspot(app, schema);
  const dealId = found || (await createApplicantDeal({ ...app, hubspot_contact_id: contactId }, schema)).id;
  const deal = await HS.getDeal(dealId);
  const p = deal?.properties || {};
  const { facts, pdProgram } = await pdProgramFor(schema, app);
  const update = {
    ...hubspotProps(schema, app.answers || {}, "deal"),
    pipeline: applicant.id,
    dealstage: stage?.id,
    ...(!Number(p.amount) && facts.price != null ? { amount: String(facts.price) } : {}),
    ...(!p.pd_program && pdProgram ? { pd_program: pdProgram } : {}),
    ...(!p.travel_year && facts.year ? { travel_year: String(facts.year) } : {}),
  };
  const r = await HS.updateDeal(dealId, update);
  return { dealId: String(dealId), contactId, pipeline: applicant.label, stage: stage?.label || null, movedFrom: p.pipeline && p.pipeline !== applicant.id ? p.pipeline : undefined, dropped: r.dropped };
}

/**
 * Parents → student + deal, and student/parents/deal → program record.
 * Labels: contact↔contact "Parent", deal→contact "Student" / "Parent",
 * contact→program "Student" / "Parent" (each overridable by env, falls back
 * to the closest-named label, then to an unlabelled association).
 */
export async function linkFamilyAndProgram(app, schema, { family = true, program = true } = {}) {
  const { contactId } = await resolveHubspot(app, schema);
  const dealId = app.hubspot_deal_id;
  if (!contactId) throw new Error("Student contact is not in HubSpot yet");
  if (!dealId) throw new Error("The deal is not in HubSpot yet — will retry");
  const OBJ = R.PROGRAM_OBJECT_TYPE;
  const env = (k, d) => process.env[k] || d;
  const [ccParent, dealStudent, dealParent] = await Promise.all([
    HS.findLabel("contacts", "contacts", env("HUBSPOT_PARENT_LABEL", "Parent"), /parent|guardian/i),
    HS.findLabel("deals", "contacts", env("HUBSPOT_DEAL_STUDENT_LABEL", "Student"), /student/i),
    HS.findLabel("deals", "contacts", env("HUBSPOT_DEAL_PARENT_LABEL", "Parent"), /parent|guardian/i),
  ]);
  const out = { family: null, program: null };

  // Parents (always resolved — the program step needs their ids too).
  const parents = [];
  for (const p of R.parentContacts(app.answers || {}, app.email)) {
    const c = await HS.upsertContact(p.props.email, { ...p.props, company_tag: env("HUBSPOT_COMPANY_TAG", "Pacific Discovery") });
    parents.push({ id: c.id, email: p.props.email, which: p.which, created: c.created, dropped: c.dropped });
  }

  if (family) {
    await HS.associate("deals", dealId, "contacts", contactId, dealStudent);
    for (const p of parents) {
      await HS.associate("contacts", p.id, "contacts", contactId, ccParent);
      await HS.associate("deals", dealId, "contacts", p.id, dealParent);
    }
    out.family = {
      parents: parents.map(({ id, email, which, created }) => ({ id, email, which, created })),
      labels: { parent: ccParent?.label || null, dealStudent: dealStudent?.label || null, dealParent: dealParent?.label || null },
    };
  }

  if (program) {
    const facts = K.enrolmentFacts(schema, app.answers || {});
    const { pdProgram } = await pdProgramFor(schema, app);
    const records = await HS.programRecords(OBJ);
    const m = R.matchProgramRecord(records, { program: facts.program, pdProgram, programType: facts.programType, season: facts.season, year: facts.year });
    const links = [];
    let linkError = null;
    if (m.record) {
      const studentLabel = env("HUBSPOT_PROGRAM_STUDENT_LABEL", "Student");
      const parentLabel = env("HUBSPOT_PROGRAM_PARENT_LABEL", "Parent");
      try {
        links.push({ who: "student", contactId, ...(await HS.associateWithRole(contactId, OBJ, m.record.id, studentLabel, /student/i)) });
        for (const p of parents) links.push({ who: p.which, contactId: p.id, ...(await HS.associateWithRole(p.id, OBJ, m.record.id, parentLabel, /parent|guardian/i)) });
        await HS.associate("deals", dealId, OBJ, m.record.id, null);
      } catch (err) { linkError = err.message; }
    }
    out.program = linkError
      ? { record: null, reason: `Program record ${m.record.name}: ${linkError}`, candidates: m.candidates, links }
      : { record: m.record, reason: m.reason, candidates: m.candidates, links };
  }
  return out;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
}

async function pdProgramFor(schema, app) {
  const facts = K.enrolmentFacts(schema, app.answers || {});
  const options = await HS.propertyOptions("deals", "pd_program").catch(() => []);
  return { facts, pdProgram: R.matchPdProgram(options, facts.program, facts.pdProgram) };
}

async function createApplicantDeal(app, schema) {
  // A deal the Zap (or a previous attempt) already made for this program wins.
  const existing = await findApplicantDeal(app, schema);
  if (existing) return { id: existing.id, reused: true, dropped: [] };
  const pipes = await HS.dealPipelines();
  const applicant = R.findApplicantPipeline(pipes, process.env.HUBSPOT_APPLICATION_PIPELINE);
  const stage = R.findStage(applicant, "applicationReceived") || applicant?.stages?.[0];
  const { facts, pdProgram } = await pdProgramFor(schema, app);
  const props = {
    dealname: `${app.first_name} ${app.last_name} - ${app.program}`.trim(),
    pipeline: applicant?.id,
    dealstage: stage?.id,
    amount: facts.price != null ? String(facts.price) : undefined,
    pd_program: pdProgram || undefined,
    travel_year: facts.year || undefined,
    ...hubspotProps(schema, app.answers || {}, "deal"),
  };
  return HS.createDeal(props, app.hubspot_contact_id);
}

/** Newest open deal for this contact that looks like this application. */
async function findApplicantDeal(app, schema) {
  if (!app.hubspot_contact_id) return null;
  const deals = await HS.contactDeals(app.hubspot_contact_id);
  if (!deals.length) return null;
  const pipes = await HS.dealPipelines();
  const applicant = R.findApplicantPipeline(pipes, process.env.HUBSPOT_APPLICATION_PIPELINE);
  const prog = String(app.program || "").toLowerCase();
  const created = new Date(app.created_at || Date.now()).getTime();
  const recent = (d) => Math.abs(new Date(d.properties?.createdate || 0).getTime() - created) < 1000 * 60 * 60 * 24 * 45;
  const nameHit = (d) => prog && String(d.properties?.dealname || "").toLowerCase().includes(prog.split(" ")[0]);
  return deals.find((d) => applicant && d.properties?.pipeline === applicant.id && recent(d) && nameHit(d))
    || deals.find((d) => applicant && d.properties?.pipeline === applicant.id && recent(d))
    || deals.find((d) => recent(d) && nameHit(d) && !/closed|lost|cancel/i.test(String(d.properties?.dealstage || "")))
    || null;
}

async function resolveHubspot(app, schema) {
  let contactId = app.hubspot_contact_id;
  if (!contactId) {
    const c = await HS.findContactByEmail(app.email);
    contactId = c?.id ? String(c.id) : null;
    if (!contactId) {
      const made = await HS.upsertContact(app.email, { ...hubspotProps(schema, app.answers || {}, "contact"), company_tag: process.env.HUBSPOT_COMPANY_TAG || "Pacific Discovery" });
      contactId = made.id;
    }
    await setSync(app.id, {}, { hubspot_contact_id: contactId });
    app.hubspot_contact_id = contactId;
  }
  let dealId = app.hubspot_deal_id;
  if (!dealId) {
    const d = await findApplicantDeal(app, schema);
    dealId = d?.id ? String(d.id) : null;
  }
  return { contactId, dealId };
}

/**
 * The application-fee move: program pipeline chosen from program type +
 * season, stage "Application Fee Received", PD Program, travel year, and the
 * payment written into the first empty payment_N.
 */
export async function applyAppFee(app, schema) {
  const { contactId, dealId: found } = await resolveHubspot(app, schema);
  let dealId = found;
  if (!dealId) dealId = (await createApplicantDeal({ ...app, hubspot_contact_id: contactId }, schema)).id;
  const deal = await HS.getDeal(dealId);
  const pipes = await HS.dealPipelines();
  const { facts, pdProgram } = await pdProgramFor(schema, app);
  const label = R.targetPipelineLabel(facts.programType, facts.season);
  const pipeline = R.findPipeline(pipes, label);
  // Interview already booked (step 3, or found in HubSpot) → straight to
  // "Interview"; otherwise "Application Fee Received".
  const feeStage = pipeline ? R.findStage(pipeline, "appFee") : null;
  const ivStage = pipeline && app.interview_at ? R.findStage(pipeline, "interviewBooked") : null;
  let stage = feeStage ? (ivStage || feeStage) : null;
  // Already further along in this pipeline (e.g. accepted before paying the
  // fee): record the payment, never move the deal backwards.
  if (stage && String(deal?.properties?.pipeline) === String(pipeline.id) && !R.isForward(pipeline, deal?.properties?.dealstage, stage)) stage = null;
  const pay = app.payment || {};
  const update = R.appFeeDealUpdate({
    facts, pipeline: stage || String(deal?.properties?.pipeline) === String(pipeline?.id) ? pipeline : null, stage, pdProgram, dealProps: deal?.properties || {},
    payment: { amount: pay.base ?? 250, reference: pay.reference, date: pay.paidAt || new Date().toISOString() },
  });
  const r = await HS.updateDeal(dealId, update);
  return {
    dealId: String(dealId), contactId, pipeline: pipeline?.label || null, stage: stage?.label || null,
    pdProgram: pdProgram || null, travelYear: facts.year, dropped: r.dropped,
    warning: !pipeline ? `No pipeline for ${facts.programType}/${facts.season}` : !stage ? `No "Application Fee Received" stage in ${pipeline.label}` : undefined,
  };
}

/**
 * Move a deal from "PD Applications" into its program pipeline at stage
 * `kind` (e.g. accepted before the fee was paid). Returns { pipeline, stage } or null.
 */
export async function moveToProgramPipeline(app, schema, kind, deal = null) {
  if (!app.hubspot_deal_id) return null;
  const d = deal || await HS.getDeal(app.hubspot_deal_id);
  const pipes = await HS.dealPipelines();
  const { facts, pdProgram } = await pdProgramFor(schema, app);
  const programType = facts.programType || app.program_type || K.programByName(schema, app.program)?.type || null;
  const season = facts.season || app.season || (/(spring|summer|fall)/i.exec(app.term || "")?.[1] || "").toLowerCase() || null;
  const pipeline = R.findPipeline(pipes, R.targetPipelineLabel(programType, season));
  const stage = pipeline ? R.findStage(pipeline, kind) : null;
  if (!stage) return null;
  const update = R.appFeeDealUpdate({ facts, pipeline, stage, pdProgram, dealProps: d?.properties || {}, payment: null });
  await HS.updateDeal(app.hubspot_deal_id, update);
  return { pipeline: pipeline.label, stage: stage.label };
}

/**
 * Kick off the sync in the background function (15-minute limit), falling
 * back to running it inline if the background call can't be made.
 */
export async function triggerSync(appId, { schema } = {}) {
  const base = (process.env.URL || process.env.APPLY_SITE_URL || "").replace(/\/+$/, "");
  if (base && process.env.APPLY_SERVICE_KEY) {
    try {
      const res = await fetch(`${base}/.netlify/functions/apply-sync-background`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-apply-key": process.env.APPLY_SERVICE_KEY },
        body: JSON.stringify({ id: appId }),
      });
      if (res.status === 202 || res.ok) return { mode: "background" };
    } catch (err) { console.warn("[triggerSync] background call failed:", err.message); }
  }
  try { return { mode: "inline", result: await syncApplication(appId, { schema, inline: true }) }; }
  catch (err) { console.error("[triggerSync] inline sync failed:", err.message); return { mode: "inline", error: err.message }; }
}
