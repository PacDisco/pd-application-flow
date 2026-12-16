// Personal referral links for students and alumni.
//
//   apply.pacificdiscovery.org/referrals   a student enters their email; if
//                                          they're on a Pacific Discovery trip
//                                          (deposit paid or later) they get a
//                                          sign-in link and then their own link
//   apply.pacificdiscovery.org/r/<code>    the friend's invite page; it stores
//                                          the code in the `pd_ref` cookie
//                                          (.pacificdiscovery.org, 90 days,
//                                          the most recent link wins)
//
// When that friend takes the quiz or starts an application, the code travels
// in `attribution.ref`. The friend is recorded in `referrals` (source 'link'),
// their HubSpot contact gets the pd_referred_by* properties and is associated
// to the referrer ("Referred by"), and admissions is told to apply the friend
// discount. The hourly sweep (apply-reminders.mjs) follows each friend; when
// their tuition is PAID IN FULL the reward becomes "due" and admissions (and
// the referrer) are emailed. (A deposit alone only moves them to "enrolled".) Rewards are paid by hand and marked paid in the
// dashboard (Referral Form → Referral links). Nothing here moves money.
//
// Tables: MIGRATION-referral-links.sql (pd-dashboard).

import { db } from "./db.mjs";
import { newToken, hashToken, siteUrl } from "./http.mjs";
import * as HS from "./hubspot.mjs";
import * as R from "./routing.mjs";
import { depositPaid } from "./deal-close.mjs";
import { fullyPaid } from "./payments.mjs";
import { totalPaidForDeal } from "./deal-payments.mjs";
import { sendMail, alertRecipients, EMAIL_LOGO_URL } from "./notify.mjs";
import { DEFAULT_SETTINGS, mergeSettings, fill, textVars, usd, cleanCode, newCode, slugName, settingsFor, rewardFor, commissionText, KIND_LABELS, cleanKind } from "../../../public/referral-links-kit.mjs";
import { dealPaid } from "./deal-paid.mjs";
import { paidSoFar } from "./enrol.mjs";

export { DEFAULT_SETTINGS, fill, textVars, cleanCode, newCode, slugName, settingsFor, rewardFor };

export const LOGIN_TTL_MIN = 30;
export const SESSION_TTL_DAYS = 30;
export const SEND_LINK_TTL_DAYS = 7;
export const COOKIE = "pd_ref";
export const ASSOCIATION_LABEL = "Referred by";
export const REFERRER_TYPE = "Student / alum (referral link)";
/** HubSpot pd_referrer_type for each kind of referrer. */
export const referrerType = (kind) => `${KIND_LABELS[cleanKind(kind)]} (referral link)`;
/** What the reward is called, per kind (emails, dashboard). */
export const REWARD_WORD = { student: "referral reward", parent: "referral reward", agent: "commission", advisor: "referral", instructor: "referral bonus" };
const HUBSPOT_PORTAL_ID = process.env.HUBSPOT_PORTAL_ID || "3855728";

// ── settings ────────────────────────────────────────────────────────────────

let _settings = null;
export function __resetSettings() { _settings = null; }

/** Saved settings over the defaults, cached 30 s per warm container. */
export async function settings({ fresh = false } = {}) {
  if (!fresh && _settings && Date.now() - _settings.at < 30_000) return _settings.value;
  let saved = {};
  try { saved = (await db()`SELECT settings FROM referral_settings WHERE id = 'pd'`)[0]?.settings || {}; }
  catch (err) { console.warn("[referral-links] settings read failed:", err.message); }
  const value = mergeSettings(saved);
  _settings = { at: Date.now(), value };
  return value;
}


// ── codes ───────────────────────────────────────────────────────────────────

/** Copies the referral code the browser sent onto the sanitized attribution. */
export function withRef(attribution, raw) {
  const ref = cleanCode(raw);
  return ref ? { ...(attribution || {}), ref } : attribution;
}

// ── activity log (dashboard → Referral links → Activity) ────────────────────
export const EVENT_TYPES = ["joined", "signin", "visit", "share", "download", "qr", "referred", "stage", "reward_due", "reward_paid", "email", "unsubscribe", "page"];
export const SHARE_CHANNELS = ["copy_link", "copy_message", "whatsapp", "sms", "email", "native", "copy_text"];

/** Record one thing a referrer did (or that happened to their referrals). Never throws. */
export async function logEvent(code, type, detail = {}) {
  if (!code || !EVENT_TYPES.includes(type)) return;
  try { await db().query(`INSERT INTO referral_events (code, type, detail) VALUES ($1, $2, $3)`, [code, type, JSON.stringify(detail || {})]); }
  catch (err) { if (!/referral_events/.test(err.message)) console.warn("[referral event]", type, err.message); }
}

/** Where a visit came from, from the visitor's document.referrer. Pure (tested). */
export function visitSource(ref) {
  let host = "";
  try { host = new URL(String(ref || "")).hostname.replace(/^www\./, "").toLowerCase(); } catch { return "direct"; }
  if (!host) return "direct";
  const known = [[/whatsapp/, "WhatsApp"], [/instagram/, "Instagram"], [/facebook|^fb\.|messenger/, "Facebook"], [/^t\.co$|twitter|^x\.com$/, "X"],
    [/linkedin|lnkd/, "LinkedIn"], [/tiktok/, "TikTok"], [/snapchat/, "Snapchat"], [/mail\.google|outlook|mail\.yahoo|^mail\./, "Email"], [/google\./, "Google"], [/pacificdiscovery\.org$/, "pacificdiscovery.org"]];
  for (const [re, name] of known) if (re.test(host)) return name;
  return host.slice(0, 60);
}

export const linkFor = (code) => `${siteUrl()}/r/${code}`;

export async function codeByEmail(email) {
  return (await db().query(`SELECT * FROM referral_codes WHERE lower(email) = lower($1)`, [String(email || "")]))[0] || null;
}
export async function codeRow(code) {
  const c = cleanCode(code);
  return c ? (await db().query(`SELECT * FROM referral_codes WHERE code = $1`, [c]))[0] || null : null;
}

/** The person's code, created when they don't have one yet. */
export async function ensureCode({ email, first, last, contactId = null, basis = null, createdBy = "self" }) {
  const have = await codeByEmail(email);
  if (have) {
    if ((contactId && !have.hubspot_contact_id) || (basis && !have.basis) || (first && !have.first_name)) {
      const rows = await db().query(
        `UPDATE referral_codes SET hubspot_contact_id = COALESCE(hubspot_contact_id, $2), basis = COALESCE(basis, $3),
                first_name = COALESCE(first_name, $4), last_name = COALESCE(last_name, $5) WHERE code = $1 RETURNING *`,
        [have.code, contactId, basis, first || null, last || null]);
      return rows[0];
    }
    return have;
  }
  for (let i = 0; i < 6; i++) {
    const code = newCode(first);
    const rows = await db().query(
      `INSERT INTO referral_codes (code, email, first_name, last_name, hubspot_contact_id, basis, created_by)
       VALUES ($1, lower($2), $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING RETURNING *`,
      [code, email, first || null, last || null, contactId, basis, createdBy]);
    if (rows[0]) { await logEvent(rows[0].code, "joined", { by: createdBy }); return rows[0]; }
    const again = await codeByEmail(email); // another request created it
    if (again) return again;
  }
  throw new Error("Couldn't create a referral code.");
}

// ── who may have a link ────────────────────────────────────────────────────
// A student whose deal is at Deposit Paid or later in a Pacific Discovery
// program pipeline (not PD Applications, not lost/cancelled), or whose
// pd-apply application has a deposit. Parents associated to a deal with the
// Parent label (and no Student label) don't qualify on their own; they get a
// link when added in the dashboard (type Parent) or seeded in bulk by SQL.
// Anyone else can be added by hand in the dashboard.

export const STUDENT_STAGE = /deposit\s*(paid|received)|customer|closed\s*won|^won$|enrol+ed|alumni|on\s*program|travel+ing|returned|completed?$/i;
export const NOT_STUDENT_STAGE = /lost|cancel|declin|withdr|refund/i;

export function pdPipeline(pipe) {
  if (!pipe || R.APPLICANT_PIPELINE.test(pipe.label || "")) return false;
  const extra = String(process.env.REFERRAL_PIPELINES || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  const ids = Object.values(R.KNOWN_PIPELINE_IDS);
  const names = Object.keys(R.KNOWN_PIPELINE_IDS).map((s) => s.toLowerCase());
  const label = String(pipe.label || "").trim().toLowerCase();
  return ids.includes(String(pipe.id)) || names.includes(label) || extra.includes(label) || extra.includes(String(pipe.id));
}

/** The stage that makes a deal count as "on a trip", or null. Pure (tested). */
export function studentStage(pipe, stageId) {
  if (!pdPipeline(pipe)) return null;
  const stage = (pipe.stages || []).find((s) => String(s.id) === String(stageId));
  if (!stage || NOT_STUDENT_STAGE.test(stage.label || "") || !STUDENT_STAGE.test(stage.label || "")) return null;
  return stage;
}

/** Association rows → deal ids where this contact is the student (not only a parent). Pure (tested). */
export function studentDealIds(assocResults) {
  return (assocResults || []).filter((r) => {
    const labels = (r.associationTypes || []).map((t) => String(t.label || "")).filter(Boolean);
    const parentOnly = labels.some((l) => /parent|guardian/i.test(l)) && !labels.some((l) => /student/i.test(l));
    return !parentOnly;
  }).map((r) => String(r.toObjectId));
}

const hubspotOn = () => !!(process.env.HUBSPOT_TOKEN || process.env.HUBSPOT_API_KEY || process.env.HUBSPOT_PRIVATE_APP_TOKEN);

/** A PD trip on this contact's deals → { basis, dealId } or null. */
export async function contactTrip(contactId) {
  const assoc = await HS.hs(`/crm/v4/objects/contacts/${contactId}/associations/deals?limit=100`);
  const ids = studentDealIds(assoc?.results);
  if (!ids.length) return null;
  const [deals, pipes] = await Promise.all([HS.getDeals(ids), HS.dealPipelines()]);
  for (const d of deals) {
    const pipe = pipes.find((p) => String(p.id) === String(d.properties?.pipeline));
    const stage = studentStage(pipe, d.properties?.dealstage);
    if (stage) return { basis: `${d.properties?.pd_program || pipe.label} · ${stage.label}`, dealId: String(d.id) };
  }
  return null;
}

/**
 * How far a referred friend's PD deals have got: "paid in full" (Closed Won,
 * or the payments logged on the deal cover its amount), "enrolled" (Deposit
 * Paid or later), or null. Pure (tested).
 */
export function dealProgress(deals, pipes) {
  let best = null;
  for (const d of deals || []) {
    const pipe = (pipes || []).find((p) => String(p.id) === String(d.properties?.pipeline));
    const stage = studentStage(pipe, d.properties?.dealstage);
    if (!stage) continue;
    const amount = Number(d.properties?.amount) || 0;
    const { totalPaid } = totalPaidForDeal(d.properties || {});
    const label = `${d.properties?.pd_program || pipe.label} · ${stage.label}`;
    if (R.STAGES.closedWon.some((re) => re.test(stage.label)) || (amount > 0 && totalPaid >= amount - 0.5)) return { stage: "paid in full", basis: label, amount, totalPaid, dealId: String(d.id) };
    best = best || { stage: "enrolled", basis: label, amount, totalPaid, dealId: String(d.id) };
  }
  return best;
}

export async function contactProgress(contactId) {
  const assoc = await HS.hs(`/crm/v4/objects/contacts/${contactId}/associations/deals?limit=100`);
  const ids = studentDealIds(assoc?.results);
  if (!ids.length) return null;
  const [deals, pipes] = await Promise.all([HS.getDeals(ids), HS.dealPipelines()]);
  return dealProgress(deals, pipes);
}

/** { ok, basis, contactId, first, last } — never throws for "not found". */
export async function eligibility(email) {
  const e = String(email || "").trim().toLowerCase();
  const have = await codeByEmail(e);
  if (have) return have.active ? { ok: true, basis: have.basis, contactId: have.hubspot_contact_id, first: have.first_name, last: have.last_name, existing: true } : { ok: false, reason: "inactive" };
  // pd-apply's own record: a deposit on an application under this email.
  const apps = await db().query(
    `SELECT program, term, first_name, last_name, enrolment, hubspot_contact_id FROM applications
      WHERE lower(email) = $1 AND step1_at IS NOT NULL ORDER BY created_at DESC LIMIT 10`, [e]);
  const paid = apps.find((a) => depositPaid(a.enrolment));
  if (paid) return { ok: true, basis: `${paid.program || "Program"}${paid.term ? ` (${paid.term})` : ""} · deposit paid`, contactId: paid.hubspot_contact_id || null, first: paid.first_name, last: paid.last_name };
  if (!hubspotOn()) return { ok: false, reason: "no deposit on record" };
  await HS.checkPortal();
  const c = await HS.findContactByEmail(e);
  if (!c) return { ok: false, reason: "no HubSpot contact" };
  const trip = await contactTrip(c.id);
  if (!trip) return { ok: false, reason: "no PD trip on the contact's deals", contactId: String(c.id) };
  return { ok: true, basis: trip.basis, contactId: String(c.id), first: c.properties?.firstname || "", last: c.properties?.lastname || "" };
}

// ── sign-in ─────────────────────────────────────────────────────────────────

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/**
 * Always answers the same way (so the page never reveals who is a student).
 * Eligible → a sign-in link by email. Not eligible → an email saying so,
 * with a reply-to admissions. Rate limited per email and per IP.
 */
export async function requestLogin({ email, ip }) {
  const e = String(email || "").trim().toLowerCase();
  if (!EMAIL_RE.test(e) || e.length > 200) throw Object.assign(new Error("Please enter a valid email address."), { status: 422 });
  const st = await settings();
  if (!st.enabled) throw Object.assign(new Error("Referral links are paused at the moment. Please check back soon."), { status: 503 });
  const [{ byEmail }] = await db().query(`SELECT count(*)::int AS "byEmail" FROM referral_logins WHERE kind = 'login' AND lower(email) = $1 AND created_at > now() - interval '1 hour'`, [e]);
  const [{ byIp }] = ip ? await db().query(`SELECT count(*)::int AS "byIp" FROM referral_logins WHERE kind = 'login' AND ip = $1 AND created_at > now() - interval '1 hour'`, [ip]) : [{ byIp: 0 }];
  if (byEmail >= 5 || byIp >= 20) throw Object.assign(new Error("Too many requests. Please wait a while and try again."), { status: 429 });

  let el;
  try { el = await eligibility(e); }
  catch (err) { console.error("[referral-links] eligibility:", err.message); throw Object.assign(new Error("We couldn't check that right now. Please try again in a few minutes."), { status: 503 }); }
  if (!el.ok) {
    // Logged as a login row with no code, so it still counts toward the rate limit.
    await db().query(`INSERT INTO referral_logins (token_hash, kind, email, expires_at, ip) VALUES ($1, 'login', $2, now(), $3)`, [hashToken(newToken()), e, ip || null]);
    if (el.reason !== "inactive") await sendMail(notFoundEmail(e)).catch((err) => console.error("[referral-links] not-found email:", err.message));
    return { ok: true, sent: false, reason: el.reason };
  }
  const row = await ensureCode({ email: e, first: el.first, last: el.last, contactId: el.contactId, basis: el.basis });
  const token = await loginToken(row, { ip, minutes: LOGIN_TTL_MIN });
  await sendMail(loginEmail(row, token, st));
  return { ok: true, sent: true, code: row.code };
}

export async function loginToken(row, { ip = null, minutes = LOGIN_TTL_MIN } = {}) {
  const token = newToken();
  await db().query(
    `INSERT INTO referral_logins (token_hash, kind, email, code, expires_at, ip) VALUES ($1, 'login', $2, $3, now() + ($4 || ' minutes')::interval, $5)`,
    [hashToken(token), row.email, row.code, String(minutes), ip]);
  return token;
}

/** One-time link → 30-day session token. */
export async function exchangeLogin(token) {
  const rows = await db().query(
    `UPDATE referral_logins SET used_at = now()
      WHERE token_hash = $1 AND kind = 'login' AND used_at IS NULL AND expires_at > now() AND code IS NOT NULL
      RETURNING email, code`, [hashToken(String(token || ""))]);
  if (!rows[0]) throw Object.assign(new Error("That sign-in link has expired or was already used. Enter your email to get a new one."), { status: 401 });
  const row = await codeRow(rows[0].code);
  if (!row?.active) throw Object.assign(new Error("This referral link has been turned off. Please contact admissions@pacificdiscovery.org."), { status: 403 });
  const session = newToken();
  await db().query(
    `INSERT INTO referral_logins (token_hash, kind, email, code, expires_at) VALUES ($1, 'session', $2, $3, now() + ($4 || ' days')::interval)`,
    [hashToken(session), row.email, row.code, String(SESSION_TTL_DAYS)]);
  await db().query(`UPDATE referral_codes SET last_login_at = now() WHERE code = $1`, [row.code]);
  await logEvent(row.code, "signin");
  return { session, profile: await profile(row) };
}

export async function bySession(session) {
  if (!session) return null;
  const rows = await db().query(
    `SELECT c.* FROM referral_logins l JOIN referral_codes c ON c.code = l.code
      WHERE l.token_hash = $1 AND l.kind = 'session' AND l.expires_at > now()`, [hashToken(String(session))]);
  return rows[0] || null;
}

const STAGE_LABEL = {
  lead: "Interested", applied: "Started an application", "application complete": "Applied",
  enrolled: "Enrolled", "paid in full": "Enrolled and paid", withdrawn: "Not going ahead", duplicate: "Referred by someone else first",
};
const initial = (s) => (s ? `${String(s).trim()[0].toUpperCase()}.` : "");

/** What the referrer sees: their link, the wording, and their friends (first name + initial only). */
export async function profile(row) {
  const st = await settings();
  const link = linkFor(row.code);
  const conf = settingsFor(st, row.referrer_kind, row);
  const vars = textVars(conf, { link, name: row.first_name || "", referrer: row.first_name || "A friend", orgName: row.org_name || "" });
  const refs = await db().query(
    `SELECT referred_first_name, referred_last_name, stage, reward_status, reward_amount, created_at FROM referrals
      WHERE source = 'link' AND ref_code = $1 AND stage IS DISTINCT FROM 'self' ORDER BY created_at DESC LIMIT 100`, [row.code]);
  const materials = await materialsFor(conf.kind, { ...vars, code: row.code });
  const page = await (await import("./referral-profiles.mjs")).pageState(row, st);
  return {
    code: row.code, link, firstName: row.first_name || "", active: row.active, kind: conf.kind, materials, page,
    qr: { png: `${siteUrl()}/api/referral-link/qr?code=${row.code}&format=png`, svg: `${siteUrl()}/api/referral-link/qr?code=${row.code}&format=svg` },
    intro: fill(conf.referrerIntro, vars), shareMessage: fill(conf.shareMessage, vars), smallPrint: fill(conf.smallPrint, vars),
    reward: vars.reward, discount: vars.discount, clicks: row.clicks || 0, noReward: !!conf.noReward,
    referrals: refs.map((r) => ({
      name: `${r.referred_first_name || "Someone"} ${initial(r.referred_last_name)}`.trim(),
      stage: STAGE_LABEL[r.stage] || "Interested",
      reward: r.reward_status === "paid" ? "Paid" : r.reward_status === "due" ? "On its way" : "",
      at: r.created_at,
    })),
  };
}

// ── materials (dashboard → Referral links → Materials) ──────────────────────

/** Active materials for one referrer type. Texts come back filled in with their link. */
export async function materialsFor(kind, vars = {}) {
  let rows;
  try {
    rows = await db().query(
      `SELECT id, title, description, mode, url, file_name, file_size, mime, body FROM referral_materials
        WHERE active AND (cardinality(kinds) = 0 OR $1 = ANY(kinds)) ORDER BY sort, created_at`, [kind]);
  } catch (err) {
    if (/referral_materials/.test(err.message)) return []; // table not created yet
    throw err;
  }
  return rows.map((m) => ({
    id: m.id, title: m.title, description: m.description || "", mode: m.mode,
    // Files and links go through the counter (GET /api/referral-link/material?id=).
    ...(m.mode === "text" ? { text: fill(m.body, vars) } : { href: `${siteUrl()}/api/referral-link/material?id=${m.id}${vars.code ? `&c=${vars.code}` : ""}`, fileName: m.file_name || "", size: m.file_size || null, mime: m.mime || "" }),
  }));
}

/** Count a download and return where it lives. null when it's off or unknown. */
export async function materialUrl(id, code = null) {
  if (!/^[0-9a-f-]{36}$/i.test(String(id || ""))) return null;
  const rows = await db().query(
    `UPDATE referral_materials SET downloads = downloads + 1 WHERE id = $1 AND active AND mode <> 'text' RETURNING url, title, mode`, [id]);
  const c = cleanCode(code);
  if (rows[0] && c) await logEvent(c, "download", { title: rows[0].title, mode: rows[0].mode });
  return rows[0]?.url || null;
}

/** QR code of a referrer's link (PNG or SVG). null when the code is unknown or off. */
export async function qrFor(code, format = "png") {
  const row = await codeRow(code);
  if (!row?.active) return null;
  const QR = (await import("qrcode")).default;
  const opts = { errorCorrectionLevel: "M", margin: 2, color: { dark: "#1f2a30", light: "#ffffff" } };
  return format === "svg"
    ? { type: "image/svg+xml", body: await QR.toString(linkFor(row.code), { ...opts, type: "svg" }), name: `pacific-discovery-${row.code}.svg` }
    : { type: "image/png", body: await QR.toBuffer(linkFor(row.code), { ...opts, width: 1200 }), name: `pacific-discovery-${row.code}.png` };
}

/** The referrer's own page reports a share (copy, WhatsApp, text, email…). */
export async function trackShare(row, { type, channel, id }) {
  if (type === "share" && SHARE_CHANNELS.includes(channel)) await logEvent(row.code, "share", { channel, ...(id ? { material: String(id).slice(0, 40) } : {}) });
  else if (type === "qr" && ["png", "svg"].includes(channel)) await logEvent(row.code, "qr", { format: channel });
  else throw Object.assign(new Error("Unknown activity."), { status: 422 });
  return { ok: true };
}

/** The friend's invite page. Counts a view. null when the code is unknown or off. */
export async function invite(code, { count = true, from = "" } = {}) {
  const row = await codeRow(code);
  const st = await settings();
  if (!row?.active || !st.enabled) return null;
  if (count) {
    await db().query(`UPDATE referral_codes SET clicks = clicks + 1, last_click_at = now() WHERE code = $1`, [row.code]);
    await logEvent(row.code, "visit", { from: visitSource(from) });
  }
  const referrer = `${row.first_name || "A friend"}${row.last_name ? ` ${initial(row.last_name)}` : ""}`.trim();
  const conf = settingsFor(st, row.referrer_kind, row);
  const vars = textVars(conf, { referrer, link: linkFor(row.code), orgName: row.org_name || "" });
  // Their own headline/text, logo and contact details (approved), if they've set any.
  const PR = await import("./referral-profiles.mjs");
  const own = PR.publicProfile((await PR.getProfile(row.code)).live);
  // Their wording only gets the safe placeholders — never {reward}.
  const safe = { referrer, org: vars.org, discount: vars.discount };
  return {
    code: row.code, referrer, firstName: row.first_name || "", kind: conf.kind, org: row.org_name || "",
    // Friend-facing: never the referrer's reward or commission.
    headline: own.headline ? fill(own.headline, safe) : fill(conf.inviteHeadline, vars),
    body: own.text ? fill(own.text, safe) : fill(conf.inviteBody, vars),
    smallPrint: fill(conf.inviteSmallPrint, vars),
    discount: conf.friendDiscount > 0 ? vars.discount : "",
    contact: { email: own.email || "", phone: own.phone || "", whatsapp: own.whatsapp || "", website: own.website || "", image: own.image || "" },
  };
}

// ── friends ─────────────────────────────────────────────────────────────────

/**
 * Record (or update) the friend's referral row. Idempotent per (code, email).
 * Returns the row, or { skipped } when the code is unknown/off or it's a self-referral.
 */
export async function recordFriend({ code, email, first, last, applicationId = null, quizResponseId = null, attribution = null }) {
  const row = await codeRow(code);
  const friend = String(email || "").trim().toLowerCase();
  if (!row || !row.active || !friend) return { skipped: "unknown or inactive code" };
  if (friend === String(row.email).toLowerCase()) return { skipped: "self-referral" };
  const st = await settings();
  const conf = settingsFor(st, row.referrer_kind, row);
  // Already credited to someone else's link → recorded, never rewarded.
  const other = (await db().query(
    `SELECT ref_code FROM referrals WHERE source = 'link' AND lower(referred_email) = $1 AND ref_code <> $2
        AND stage IS DISTINCT FROM 'duplicate' ORDER BY created_at LIMIT 1`, [friend, row.code]))[0];
  const stage = other ? "duplicate" : applicationId ? "applied" : "lead";
  const prev = (await db().query(`SELECT stage FROM referrals WHERE source = 'link' AND ref_code = $1 AND lower(referred_email) = $2`, [row.code, friend]))[0];
  const rows = await db().query(
    `INSERT INTO referrals (source, ref_code, referrer_type, referrer_email, referrer_first_name, referrer_last_name,
        referred_email, referred_first_name, referred_last_name, application_id, quiz_response_id, attribution,
        stage, stage_at, reward_status, friend_discount, reward_note, referrer_contact_id, referrer_kind, sync)
     VALUES ('link', $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, now(), $13, $14, $15, $16, $17, '{}'::jsonb)
     ON CONFLICT (ref_code, lower(referred_email)) WHERE source = 'link' DO UPDATE SET
        application_id      = COALESCE(referrals.application_id, EXCLUDED.application_id),
        quiz_response_id    = COALESCE(referrals.quiz_response_id, EXCLUDED.quiz_response_id),
        referred_first_name = COALESCE(referrals.referred_first_name, EXCLUDED.referred_first_name),
        referred_last_name  = COALESCE(referrals.referred_last_name, EXCLUDED.referred_last_name),
        stage    = CASE WHEN referrals.stage = 'lead' AND EXCLUDED.application_id IS NOT NULL THEN 'applied' ELSE referrals.stage END,
        stage_at = CASE WHEN referrals.stage = 'lead' AND EXCLUDED.application_id IS NOT NULL THEN now() ELSE referrals.stage_at END
     RETURNING *`,
    [row.code, referrerType(conf.kind), row.email, row.first_name, row.last_name, friend, first || null, last || null,
      applicationId, quizResponseId, JSON.stringify(attribution || {}), stage, other ? "void" : "none",
      conf.friendDiscount, other ? `Already referred through ${other.ref_code}` : null, row.hubspot_contact_id, conf.kind]);
  const r = rows[0];
  const who = `${r.referred_first_name || "Someone"} ${initial(r.referred_last_name)}`.trim();
  if (!prev) await logEvent(row.code, "referred", { friend: who, stage: r.stage, via: applicationId ? "application" : quizResponseId ? "quiz" : "" });
  else if (prev.stage !== r.stage) await logEvent(row.code, "stage", { friend: who, stage: r.stage });
  return r;
}

async function patchReferral(id, sync = {}, cols = {}) {
  const sets = ["sync = COALESCE(sync, '{}'::jsonb) || $2::jsonb"];
  const vals = [id, JSON.stringify(sync)];
  for (const [k, v] of Object.entries(cols)) {
    if (!["referred_contact_id", "referrer_contact_id", "referred_existed", "application_id", "stage", "stage_at", "checked_at"].includes(k)) continue;
    vals.push(v); sets.push(`${k} = $${vals.length}`);
  }
  return (await db().query(`UPDATE referrals SET ${sets.join(", ")} WHERE id = $1 RETURNING *`, vals))[0];
}

const ok = (extra = {}) => ({ ok: true, at: new Date().toISOString(), ...extra });
const fail = (err) => ({ ok: false, at: new Date().toISOString(), error: String(err?.message || err).slice(0, 300) });
const today = () => new Date().toISOString().slice(0, 10);

/** Friend's contact ← referral properties + "Referred by" association; referrer ← code + log line. */
export async function linkInHubSpot(ref, friendContactId) {
  const code = await codeRow(ref.ref_code);
  const out = {};
  const cols = { referred_contact_id: String(friendContactId) };
  // Referrer's contact.
  let referrerId = ref.referrer_contact_id || code?.hubspot_contact_id || null;
  if (!referrerId) {
    const c = await HS.findContactByEmail(ref.referrer_email).catch(() => null);
    referrerId = c ? String(c.id) : null;
    if (referrerId) await db().query(`UPDATE referral_codes SET hubspot_contact_id = $2 WHERE code = $1 AND hubspot_contact_id IS NULL`, [ref.ref_code, referrerId]);
  }
  if (referrerId) cols.referrer_contact_id = referrerId;

  // Friend: never take over someone else's referral.
  try {
    const cur = await HS.getContact(friendContactId, ["pd_referred_by_email", "createdate"]);
    const prev = String(cur?.properties?.pd_referred_by_email || "").toLowerCase();
    cols.referred_existed = !!cur?.properties?.createdate && new Date(cur.properties.createdate) < new Date(new Date(ref.created_at).getTime() - 10 * 60 * 1000);
    if (prev && prev !== String(ref.referrer_email).toLowerCase()) out.referred = ok({ skipped: `already referred by ${prev}` });
    else if (ref.stage === "duplicate") out.referred = ok({ skipped: "credited to an earlier link" });
    else {
      const name = `${ref.referrer_first_name || ""} ${ref.referrer_last_name || ""}`.trim() || ref.referrer_email;
      const r = await HS.patchContact(friendContactId, {
        pd_referred_by: name, pd_referred_by_email: ref.referrer_email, pd_referrer_type: ref.referrer_type || REFERRER_TYPE,
        pd_referral_date: today(), pd_referred_by_code: ref.ref_code,
        pd_referral_details: `Referral link ${linkFor(ref.ref_code)}${Number(ref.friend_discount) > 0 ? ` · friend discount ${usd(ref.friend_discount)}` : ""}`,
      });
      out.referred = ok({ dropped: r?.dropped });
    }
  } catch (err) { out.referred = fail(err); }

  if (referrerId && out.referred?.ok && !out.referred.skipped) {
    try {
      const label = await HS.findLabel("contacts", "contacts", ASSOCIATION_LABEL, /referred\s*by/i);
      await HS.associate("contacts", friendContactId, "contacts", referrerId, label);
      out.association = ok({ label: label?.label || "(unlabelled — create the “Referred by” label in the dashboard)" });
    } catch (err) { out.association = fail(err); }
    try {
      const cur = await HS.getContact(referrerId, ["pd_referrals_made", "pd_referral_code"]);
      const made = String(cur?.properties?.pd_referrals_made || "");
      const line = `${today()}: ${`${ref.referred_first_name || ""} ${ref.referred_last_name || ""}`.trim() || ref.referred_email} <${ref.referred_email}> (link)`;
      const props = { pd_referral_code: ref.ref_code };
      if (!made.includes(`<${ref.referred_email}>`)) props.pd_referrals_made = [made.trim(), line].filter(Boolean).join("\n").slice(-60000);
      const r = await HS.patchContact(referrerId, props);
      out.referrer = ok({ dropped: r?.dropped });
    } catch (err) { out.referrer = fail(err); }
  }
  return patchReferral(ref.id, out, cols);
}

/** Admissions: "this applicant came through X's link — apply the discount". Once per referral. */
async function alertAdmissionsOfApplicant(ref, app) {
  if (ref.sync?.alert?.ok || ref.stage === "duplicate") return ref;
  const st = await settings();
  const to = notifyList(st);
  if (!to.length) return ref;
  const code = await codeRow(ref.ref_code);
  const conf = settingsFor(st, code?.referrer_kind || ref.referrer_kind, code);
  const name = `${app.first_name || ""} ${app.last_name || ""}`.trim() || app.email;
  const by = `${ref.referrer_first_name || ""} ${ref.referrer_last_name || ""}`.trim() || ref.referrer_email;
  const who = conf.kind === "student" ? by : `${by} (${KIND_LABELS[conf.kind].toLowerCase()}${code?.org_name ? `, ${code.org_name}` : ""})`;
  const hasDiscount = Number(ref.friend_discount) > 0;
  const lines = [
    `${name} (${app.email}) started an application through ${who}'s referral link (${ref.ref_code}).`,
    app.program ? `Program: ${app.program}${app.term ? ` (${app.term})` : ""}` : "",
    hasDiscount ? `Friend discount: ${usd(ref.friend_discount)}. Take it off the HubSpot deal amount before you accept them, so the acceptance page and payment plan use the reduced price.` : "No friend discount for this referral; their normal discounts apply.",
    hasDiscount ? "They won't be offered the pay-in-full discount (the referral discount replaces it). The two-instalment discount still applies." : "",
    `${REWARD_WORD[conf.kind][0].toUpperCase()}${REWARD_WORD[conf.kind].slice(1)}: ${commissionText(conf.commissionType, conf.commission)}, once their tuition is paid in full. The dashboard will flag it.`,
  ].filter(Boolean);
  try {
    await sendMail(adminEmail(to, `Referral: ${name} — via ${by}`, lines, { replyTo: app.email, dealId: app.hubspot_deal_id }));
    return patchReferral(ref.id, { alert: ok({ to }) });
  } catch (err) { return patchReferral(ref.id, { alert: fail(err) }); }
}

/**
 * The application came through a credited referral link → recorded on its
 * enrolment, which turns off the pay-in-full discount (enrol.mjs
 * familyDiscounts / makeOffer). Duplicates (credited to someone else) aren't marked.
 */
export async function markApplicationReferred(appId, ref) {
  if (!appId || !ref || ref.stage === "duplicate" || ref.reward_status === "void") return false;
  if (!(Number(ref.friend_discount) > 0)) return false; // no friend discount → they keep the pay-in-full discount
  const rows = await db().query(
    `UPDATE applications SET enrolment = COALESCE(enrolment, '{}'::jsonb) || jsonb_build_object('referral', $2::jsonb), updated_at = now()
      WHERE id = $1 AND NOT (COALESCE(enrolment, '{}'::jsonb) ? 'referral') RETURNING id`,
    [appId, JSON.stringify({ code: ref.ref_code, referralId: ref.id, friendDiscount: Number(ref.friend_discount) || 0, at: new Date().toISOString() })]);
  return rows.length > 0;
}

/** From the application sync: record, link in HubSpot, tell admissions. */
export async function syncForApplication(app, { hubspot = true } = {}) {
  const code = app.attribution?.ref;
  if (!code) return { skipped: "no referral code" };
  let ref = await recordFriend({ code, email: app.email, first: app.first_name, last: app.last_name, applicationId: app.id, attribution: app.attribution });
  if (ref.skipped) return ref;
  await markApplicationReferred(app.id, ref);
  if (hubspot && app.hubspot_contact_id && !ref.sync?.referred?.ok) ref = await linkInHubSpot(ref, app.hubspot_contact_id);
  ref = await alertAdmissionsOfApplicant(ref, app);
  return { id: ref.id, code: ref.ref_code, stage: ref.stage, referred: ref.sync?.referred?.ok ? "ok" : ref.sync?.referred?.error || "pending" };
}

/** From the quiz sync. */
export async function syncForQuiz(resp, contactId) {
  const code = resp.attribution?.ref;
  if (!code) return { skipped: "no referral code" };
  let ref = await recordFriend({ code, email: resp.email, first: resp.first_name, last: resp.last_name, quizResponseId: resp.id, attribution: resp.attribution });
  if (ref.skipped) return ref;
  if (contactId && !ref.sync?.referred?.ok) ref = await linkInHubSpot(ref, contactId);
  return { id: ref.id, code: ref.ref_code, stage: ref.stage };
}

// ── hourly sweep: follow each friend; deposit → reward due ─────────────────

export const SWEEP_LIMIT = 40;

/** Where a friend's application has got to. Pure (tested). */
export function stageFromApplication(app) {
  if (!app) return null;
  if (fullyPaid(app.enrolment)) return "paid in full";
  if (depositPaid(app.enrolment)) return "enrolled";
  if (app.status === "withdrawn") return "withdrawn";
  if (app.step2_at) return "application complete";
  if (app.step1_at) return "applied";
  return "lead";
}

export async function runSweep({ log = console, limit = SWEEP_LIMIT, ids = null } = {}) {
  const out = { checked: 0, advanced: 0, due: 0, failed: 0 };
  let rows;
  try {
    rows = await db().query(
      `SELECT * FROM referrals
        WHERE source = 'link' AND reward_status = 'none' AND stage NOT IN ('duplicate', 'self')
          AND created_at > now() - interval '18 months'
          AND ($2::uuid[] IS NOT NULL OR checked_at IS NULL OR checked_at < now() - interval '50 minutes')
          AND ($2::uuid[] IS NULL OR id = ANY($2::uuid[]))
        ORDER BY checked_at NULLS FIRST, created_at LIMIT $1`, [limit, ids && ids.length ? ids : null]);
  } catch (err) {
    if (/referral|column/.test(err.message)) { out.off = "run MIGRATION-referral-links.sql"; return out; }
    throw err;
  }
  if (!rows.length) return out;
  const st = await settings({ fresh: true });
  let pipesOk = hubspotOn();
  for (const ref of rows) {
    out.checked++;
    try {
      const app = ref.application_id
        ? (await db().query(`SELECT * FROM applications WHERE id = $1`, [ref.application_id]))[0]
        : (await db().query(`SELECT * FROM applications WHERE lower(email) = $1 AND step1_at IS NOT NULL ORDER BY (enrolment ? 'deposit') DESC, created_at DESC LIMIT 1`, [String(ref.referred_email).toLowerCase()]))[0];
      let stage = stageFromApplication(app) || ref.stage || "lead";
      let basis = stage === "paid in full" ? "paid in full in pd-apply" : null;
      // Payments recorded only in HubSpot (older flow, wires logged on the deal, Closed Won by hand).
      const contactId = ref.referred_contact_id || app?.hubspot_contact_id;
      if (stage !== "paid in full" && pipesOk && contactId) {
        try {
          const pr = await contactProgress(contactId);
          if (pr && (pr.stage === "paid in full" || !["enrolled", "paid in full"].includes(stage))) { stage = pr.stage; basis = pr.basis; }
        } catch (err) { log.warn?.("[referral sweep] HubSpot:", err.message); if (err.status === 401 || err.status === 403) pipesOk = false; }
      }
      const cols = { checked_at: new Date().toISOString() };
      if (app && !ref.application_id) { cols.application_id = app.id; await markApplicationReferred(app.id, ref); }
      if (stage !== ref.stage) {
        cols.stage = stage; cols.stage_at = new Date().toISOString(); out.advanced++;
        await logEvent(ref.ref_code, "stage", { friend: `${ref.referred_first_name || "Someone"} ${initial(ref.referred_last_name)}`.trim(), stage });
      }
      let next = await patchReferral(ref.id, {}, cols);
      // The reward is earned when the friend's tuition is paid in full.
      if (stage === "paid in full") {
        const code = await codeRow(ref.ref_code);
        const conf = settingsFor(st, code?.referrer_kind || ref.referrer_kind, code);
        if (conf.noReward) {
          // Advisors: nothing to pay. Close it so the sweep stops checking, and tell them their student is going.
          const closed = (await db().query(
            `UPDATE referrals SET reward_status = 'n/a', referrer_kind = COALESCE(referrer_kind, $2) WHERE id = $1 AND reward_status = 'none' RETURNING *`, [ref.id, conf.kind]))[0];
          if (closed && st.emailReferrerOnEnrol) {
            try { await sendMail(referrerEnrolledEmail(closed, st, conf)); await patchReferral(ref.id, { referrerEmail: ok() }); }
            catch (err) { log.error?.("[referral sweep] referrer email:", err.message); await patchReferral(ref.id, { referrerEmail: fail(err) }); }
          }
          continue;
        }
        const base = conf.commissionType === "percent" ? await tuitionPaid(app, contactId, pipesOk) : 0;
        const r = rewardFor(conf, base);
        const claimed = (await db().query(
          `UPDATE referrals SET reward_status = 'due', reward_due_at = now(), reward_amount = $2, reward_basis = $3,
              referrer_kind = COALESCE(referrer_kind, $4)
            WHERE id = $1 AND reward_status = 'none' RETURNING *`, [ref.id, r.amount, conf.commissionType === "percent" ? (base ? `${r.basis} paid` : r.basis) : null, conf.kind]))[0];
        if (claimed) {
          out.due++; next = claimed;
          await logEvent(ref.ref_code, "reward_due", { friend: `${ref.referred_first_name || "Someone"} ${initial(ref.referred_last_name)}`.trim(), amount: Number(claimed.reward_amount) });
          await rewardDueEmails(next, app, st, basis, log, conf);
        }
      }
    } catch (err) {
      out.failed++;
      log.error?.("[referral sweep]", ref.id, err.message);
      await db().query(`UPDATE referrals SET checked_at = now(), sync = COALESCE(sync, '{}'::jsonb) || $2::jsonb WHERE id = $1`, [ref.id, JSON.stringify({ sweep: fail(err) })]).catch(() => {});
    }
  }
  return out;
}

/**
 * Tuition the friend's family has actually paid (for % commissions): the
 * payments logged on their HubSpot deal plus pd-apply's own record (paidSoFar),
 * card surcharges excluded. Falls back to the deal amount, then the offer.
 */
export async function tuitionPaid(app, contactId, hubspot = true) {
  let paid = 0; let amount = 0;
  if (app?.hubspot_deal_id && hubspot) {
    const dp = await dealPaid(app, { fresh: true }).catch(() => null);
    paid = paidSoFar(app, app.enrolment || {}, dp);
    amount = Number(dp?.amount) || 0;
  } else if (app) paid = paidSoFar(app, app.enrolment || {}, null);
  if (!paid && contactId && hubspot) {
    const pr = await contactProgress(contactId).catch(() => null);
    paid = Number(pr?.totalPaid) || 0; amount = amount || Number(pr?.amount) || 0;
  }
  return paid || amount || Number(app?.enrolment?.offer?.tuition) || 0;
}

async function rewardDueEmails(ref, app, st, basis, log, conf = settingsFor(st, ref.referrer_kind)) {
  const friend = `${ref.referred_first_name || ""} ${ref.referred_last_name || ""}`.trim() || ref.referred_email;
  const by = `${ref.referrer_first_name || ""} ${ref.referrer_last_name || ""}`.trim() || ref.referrer_email;
  const sync = {};
  const to = notifyList(st);
  if (to.length) {
    try {
      const word = REWARD_WORD[conf.kind];
      await sendMail(adminEmail(to, `${word[0].toUpperCase()}${word.slice(1)} due: ${by} (${usd(ref.reward_amount)})`, [
        `${friend} has paid their tuition in full${basis ? ` (${basis})` : ""}. They came through ${by}'s referral link (${ref.ref_code}${conf.kind !== "student" ? `, ${KIND_LABELS[conf.kind].toLowerCase()}` : ""}).`,
        `Pay ${by} <${ref.referrer_email}> the ${usd(ref.reward_amount)} ${word}${ref.reward_basis ? ` (${ref.reward_basis})` : ""}, then mark it paid in the dashboard: Referral Form → Referral links.`,
        Number(ref.friend_discount) > 0 ? `Check that ${friend}'s ${usd(ref.friend_discount)} friend discount is on their HubSpot deal.` : "",
      ].filter(Boolean), { replyTo: ref.referrer_email, dealId: app?.hubspot_deal_id }));
      sync.dueAlert = ok({ to });
    } catch (err) { log.error?.("[referral sweep] admin email:", err.message); sync.dueAlert = fail(err); }
  }
  if (st.emailReferrerOnEnrol) {
    try { await sendMail(referrerEnrolledEmail(ref, st, conf)); sync.referrerEmail = ok(); }
    catch (err) { log.error?.("[referral sweep] referrer email:", err.message); sync.referrerEmail = fail(err); }
  }
  await patchReferral(ref.id, sync);
}

// ── emails ──────────────────────────────────────────────────────────────────

const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const from = () => `"Pacific Discovery" <${process.env.SMTP_USER}>`;
const ADMISSIONS = "admissions@pacificdiscovery.org";

export function notifyList(st) {
  const own = String(st?.notifyEmails || "").split(",").map((s) => s.trim()).filter((s) => EMAIL_RE.test(s));
  return own.length ? own : alertRecipients();
}

export function shell(inner) {
  return `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.55;color:#2f2f2f;max-width:560px;margin:0 auto">
  ${EMAIL_LOGO_URL ? `<p><img src="${esc(EMAIL_LOGO_URL)}" alt="Pacific Discovery" width="150" style="display:block;height:auto"></p>` : ""}${inner}
  <p style="font-size:12px;color:#6b7378;margin-top:28px">Pacific Discovery · Questions? Reply to this email or write to ${ADMISSIONS}.</p></div>`;
}
const button = (href, label) => `<p style="margin:22px 0"><a href="${esc(href)}" style="background:#288195;color:#fff;text-decoration:none;padding:12px 20px;border-radius:8px;font-weight:bold;display:inline-block">${esc(label)}</a></p>`;

export function loginEmail(row, token, st, { days = 0 } = {}) {
  const url = `${siteUrl()}/referrals?login=${encodeURIComponent(token)}`;
  const hi = row.first_name ? `Hi ${row.first_name},` : "Hi,";
  const valid = days ? `${days} days` : `${LOGIN_TTL_MIN} minutes`;
  const conf = settingsFor(st, row.referrer_kind, row);
  const vars = textVars(conf, { link: linkFor(row.code) });
  const offer = conf.noReward ? "When a student applies through your link, you can follow their progress on your referral page."
    : `When someone you refer enrolls and their tuition is paid in full, you get ${vars.reward}${conf.friendDiscount > 0 ? `, and they get ${vars.discount} off tuition` : ""}.`;
  return {
    from: from(), to: row.email, replyTo: ADMISSIONS,
    subject: "Your Pacific Discovery referral link",
    text: `${hi}\n\nOpen this link to see your personal referral link and the people you've referred (it works for ${valid}):\n${url}\n\nYour referral link: ${linkFor(row.code)}\n\n${offer}\n\nPacific Discovery`,
    html: shell(`<p>${esc(hi)}</p><p>Open your referral page to copy your personal link, share it, and see who you've referred.</p>${button(url, "Open my referral page")}
      <p style="font-size:13px;color:#6b7378">This button works for ${esc(valid)}. Your link itself never expires: <a href="${esc(linkFor(row.code))}">${esc(linkFor(row.code))}</a></p>`),
  };
}

export function notFoundEmail(email) {
  return {
    from: from(), to: email, replyTo: ADMISSIONS,
    subject: "Your Pacific Discovery referral link",
    text: `Hi,\n\nSomeone (hopefully you) asked for a Pacific Discovery referral link for this email address. We couldn't find a Pacific Discovery trip under it.\n\nIf you traveled with us using a different email, try that one at ${siteUrl()}/referrals. Or just reply to this email and we'll set your link up.\n\nPacific Discovery`,
    html: shell(`<p>Hi,</p><p>Someone (hopefully you) asked for a Pacific Discovery referral link for this email address. We couldn't find a Pacific Discovery trip under it.</p>
      <p>If you traveled with us using a different email, <a href="${esc(siteUrl())}/referrals">try that one</a>. Or just reply to this email and we'll set your link up.</p>`),
  };
}

export function referrerEnrolledEmail(ref, st, conf = settingsFor(st, ref.referrer_kind)) {
  const hi = ref.referrer_first_name ? `Hi ${ref.referrer_first_name},` : "Hi,";
  const friend = ref.referred_first_name || "Your friend";
  if (conf.noReward) {
    const who = ref.referred_first_name || "A student you referred";
    return {
      from: from(), to: ref.referrer_email, replyTo: ADMISSIONS,
      subject: `${who} is going with Pacific Discovery!`,
      text: `${hi}\n\n${who} is all set for their Pacific Discovery program, and they came through your link. Thank you for sending them our way.\n\nYour link still works: ${linkFor(ref.ref_code)}\n\nPacific Discovery`,
      html: shell(`<p>${esc(hi)}</p><p><strong>${esc(who)}</strong> is all set for their Pacific Discovery program, and they came through your link. Thank you for sending them our way.</p>
        <p>Your link still works: <a href="${esc(linkFor(ref.ref_code))}">${esc(linkFor(ref.ref_code))}</a></p>`),
    };
  }
  const amount = fill(conf.rewardLabel || "{reward}", { reward: usd(ref.reward_amount ?? conf.commission) });
  const reward = conf.kind === "student" ? `${amount} thank-you` : `${usd(ref.reward_amount ?? conf.commission)} ${REWARD_WORD[conf.kind]}`;
  const how = conf.kind === "agent" ? "it will be paid under your agreement with Pacific Discovery" : "our team will be in touch about how you'd like to receive it";
  return {
    from: from(), to: ref.referrer_email, replyTo: ADMISSIONS,
    subject: `${friend} is going with Pacific Discovery!`,
    text: `${hi}\n\n${friend} is all set for their Pacific Discovery program, and they came through your referral link. Thank you! Your ${reward} is on its way; ${how}.\n\nYour link still works, so keep sharing: ${linkFor(ref.ref_code)}\n\nPacific Discovery`,
    html: shell(`<p>${esc(hi)}</p><p><strong>${esc(friend)}</strong> is all set for their Pacific Discovery program, and they came through your referral link. Thank you!</p>
      <p>Your ${esc(reward)} is on its way; ${esc(how)}.</p>
      <p>Your link still works, so keep sharing: <a href="${esc(linkFor(ref.ref_code))}">${esc(linkFor(ref.ref_code))}</a></p>`),
  };
}

export function sendLinkEmail(row, token, st) { return loginEmail(row, token, st, { days: SEND_LINK_TTL_DAYS }); }

function adminEmail(to, subject, lines, { replyTo = null, dealId = null } = {}) {
  const dash = `${(process.env.DASHBOARD_URL || "https://dashboard.pacificdiscovery.org").replace(/\/+$/, "")}/apply-form/referral.html#links`;
  const links = [["Referral links dashboard", dash]];
  if (dealId) links.unshift(["Open deal in HubSpot", `https://app.hubspot.com/contacts/${HUBSPOT_PORTAL_ID}/record/0-3/${dealId}`]);
  return {
    from: `"${process.env.SMTP_FROM_NAME || "Pacific Discovery Applications"}" <${process.env.SMTP_USER}>`,
    to: to.join(", "), ...(replyTo ? { replyTo } : {}), subject,
    text: [...lines, "", ...links.map(([k, u]) => `${k}: ${u}`)].join("\n"),
    html: `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#2f2f2f;max-width:620px">${lines.map((l) => `<p style="margin:0 0 8px">${esc(l)}</p>`).join("")}
      <p>${links.map(([k, u]) => `<a href="${esc(u)}" style="color:#288195;margin-right:16px">${esc(k)}</a>`).join("")}</p></div>`,
  };
}

/** Dashboard "Email them their link": a sign-in link valid for 7 days. */
export async function sendLinkTo(code) {
  const row = await codeRow(code);
  if (!row) throw Object.assign(new Error("Unknown code."), { status: 404 });
  if (!row.active) throw Object.assign(new Error("This link is turned off. Turn it on first."), { status: 409 });
  const token = await loginToken(row, { minutes: SEND_LINK_TTL_DAYS * 24 * 60 });
  await sendMail(sendLinkEmail(row, token, await settings({ fresh: true })));
  return { ok: true, to: row.email };
}
