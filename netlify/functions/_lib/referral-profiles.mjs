// Personal invite pages: referrers (agents by default — settings.profileKinds)
// change their own /r/<code> page: headline, text (any language), logo/photo
// and contact details. With settings.profileApproval on (the default), changes
// wait in `pending` until approved in the dashboard (Referral links → Page
// changes); friends keep seeing `live`. The small print stays ours.
//
// Tables: referral_profiles, referral_profile_images (MIGRATION-referral-links.sql).

import { db } from "./db.mjs";
import { siteUrl } from "./http.mjs";
import { sendMail } from "./notify.mjs";
import { settings, settingsFor, textVars, fill, logEvent, notifyList, shell, codeRow } from "./referral-links.mjs";
import { cleanProfile, profileChanges, PROFILE_FIELDS } from "../../../public/referral-links-kit.mjs";

export const IMAGE_MAX_BYTES = 800 * 1024;
const IMAGE_TYPES = { "image/png": [0x89, 0x50, 0x4e, 0x47], "image/jpeg": [0xff, 0xd8, 0xff], "image/webp": null };
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const err = (msg, status = 422, extra = {}) => Object.assign(new Error(msg), { status, ...extra });

export async function getProfile(code) {
  try {
    return (await db().query(`SELECT * FROM referral_profiles WHERE code = $1`, [code]))[0]
      || { code, live: {}, pending: null, status: "none", locked: false };
  } catch (e) {
    if (/referral_profiles/.test(e.message)) return { code, live: {}, pending: null, status: "none", locked: false, off: true };
    throw e;
  }
}

/** Can this person change their invite page? */
export function canEdit(row, prof, st) {
  return !!row?.active && !prof?.off && !prof?.locked && (st.profileKinds || []).includes(row.referrer_kind || "student");
}

export const imageUrl = (id) => (id ? `${siteUrl()}/api/referral-link/image?id=${id}` : null);

/** Their page as friends see it, ready for the invite page. */
export function publicProfile(live) {
  const p = live || {};
  const out = {};
  for (const k of ["headline", "text", "email", "phone", "whatsapp", "website"]) if (p[k]) out[k] = p[k];
  if (p.imageId) out.image = imageUrl(p.imageId);
  return out;
}

/** For the referrer's own page: what's live, what's waiting, and the standard wording to start from. */
export async function pageState(row, st = null) {
  st = st || await settings();
  const prof = await getProfile(row.code);
  const allowed = canEdit(row, prof, st);
  const conf = settingsFor(st, row.referrer_kind, row);
  const referrer = `${row.first_name || "A friend"}${row.last_name ? ` ${String(row.last_name).trim()[0].toUpperCase()}.` : ""}`;
  const vars = textVars(conf, { referrer, orgName: row.org_name || "" });
  return {
    allowed, approval: !!st.profileApproval, locked: !!prof.locked, status: prof.status,
    live: prof.live || {}, pending: prof.pending || null, reviewNote: prof.status === "rejected" ? prof.review_note || "" : "",
    images: { live: imageUrl(prof.live?.imageId), pending: imageUrl(prof.pending?.imageId) },
    standard: { headline: fill(conf.inviteHeadline, vars), text: fill(conf.inviteBody, vars) },
  };
}

function sniff(bytes, mime) {
  if (mime === "image/webp") return bytes.length > 12 && bytes.subarray(0, 4).toString() === "RIFF" && bytes.subarray(8, 12).toString() === "WEBP";
  const sig = IMAGE_TYPES[mime];
  return !!sig && sig.every((b, i) => bytes[i] === b);
}

/** A logo or photo (PNG, JPEG or WebP, up to 800 KB). Returns { id, url }. */
export async function saveImage(row, { mime, data }) {
  const st = await settings();
  if (!canEdit(row, await getProfile(row.code), st)) throw err("Editing your page isn't turned on.", 403);
  const m = String(mime || "").toLowerCase();
  if (!(m in IMAGE_TYPES)) throw err("Use a PNG, JPEG or WebP image.");
  const bytes = Buffer.from(String(data || ""), "base64");
  if (!bytes.length) throw err("The image is empty.");
  if (bytes.length > IMAGE_MAX_BYTES) throw err("That image is too big. Use one under 800 KB.", 413);
  if (!sniff(bytes, m)) throw err("That file isn't a PNG, JPEG or WebP image.");
  const [r] = await db().query(`INSERT INTO referral_profile_images (code, mime, bytes, size) VALUES ($1, $2, $3, $4) RETURNING id`, [row.code, m, bytes, bytes.length]);
  return { id: r.id, url: imageUrl(r.id) };
}

export async function image(id) {
  if (!/^[0-9a-f-]{36}$/i.test(String(id || ""))) return null;
  return (await db().query(`SELECT mime, bytes FROM referral_profile_images WHERE id = $1`, [id]))[0] || null;
}

/** Save their changes: live straight away, or waiting for approval. */
export async function submit(row, input) {
  const st = await settings({ fresh: true });
  const prof = await getProfile(row.code);
  if (prof.off) throw err("Page editing isn't set up yet.", 503);
  if (!canEdit(row, prof, st)) throw err(prof.locked ? "Editing your page has been turned off. Please contact admissions@pacificdiscovery.org." : "Editing your page isn't turned on.", 403);
  const { profile, errors } = cleanProfile(input);
  if (Object.keys(errors).length) throw err(Object.values(errors)[0], 422, { errors });
  if (profile.imageId) {
    const own = (await db().query(`SELECT 1 FROM referral_profile_images WHERE id = $1 AND code = $2`, [profile.imageId, row.code]))[0];
    if (!own) throw err("Upload the image again.");
  }
  // Same as the standard wording → not an override.
  const std = (await pageState(row, st)).standard;
  if (profile.headline === std.headline) delete profile.headline;
  if (profile.text === std.text) delete profile.text;
  const changed = profileChanges(prof.live || {}, profile);
  if (!changed.length) {
    if (prof.status !== "none") await db().query(`UPDATE referral_profiles SET pending = NULL, status = 'none', updated_at = now() WHERE code = $1`, [row.code]);
    return { ok: true, unchanged: true, state: await pageState(row, st) };
  }
  if (st.profileApproval) {
    await db().query(
      `INSERT INTO referral_profiles (code, pending, status, submitted_at, review_note, updated_at) VALUES ($1, $2, 'pending', now(), NULL, now())
       ON CONFLICT (code) DO UPDATE SET pending = $2, status = 'pending', submitted_at = now(), review_note = NULL, updated_at = now()`,
      [row.code, JSON.stringify(profile)]);
    await logEvent(row.code, "page", { action: "submitted", fields: changed });
    await alertAdmissions(row, changed, st).catch((e) => console.error("[referral page] alert:", e.message));
    return { ok: true, waiting: true, state: await pageState(row, st) };
  }
  await db().query(
    `INSERT INTO referral_profiles (code, live, pending, status, updated_at) VALUES ($1, $2, NULL, 'none', now())
     ON CONFLICT (code) DO UPDATE SET live = $2, pending = NULL, status = 'none', review_note = NULL, updated_at = now()`,
    [row.code, JSON.stringify(profile)]);
  await logEvent(row.code, "page", { action: "published", fields: changed });
  return { ok: true, live: true, state: await pageState(row, st) };
}

export async function withdraw(row) {
  await db().query(`UPDATE referral_profiles SET pending = NULL, status = 'none', review_note = NULL, updated_at = now() WHERE code = $1`, [row.code]);
  await logEvent(row.code, "page", { action: "withdrawn" });
  return { ok: true, state: await pageState(row) };
}

/** Dashboard: approve (pending → live) or send back with a note. Emails the referrer. */
export async function review({ code, decision, note, by }) {
  const row = await codeRow(code);
  if (!row) throw err("Unknown code.", 404);
  const prof = await getProfile(row.code);
  if (prof.status !== "pending" || !prof.pending) throw err("There are no changes waiting for this person.", 409);
  const why = String(note || "").trim().slice(0, 600);
  if (decision === "approve") {
    await db().query(
      `UPDATE referral_profiles SET live = pending, pending = NULL, status = 'none', review_note = NULL, reviewed_by = $2, reviewed_at = now(), updated_at = now() WHERE code = $1`,
      [row.code, by || null]);
    await logEvent(row.code, "page", { action: "approved", by: by || "" });
    await sendMail(reviewEmail(row, true, why)).catch((e) => console.error("[referral page] email:", e.message));
  } else if (decision === "reject") {
    if (!why) throw err("Say what needs changing, so they can fix it.");
    await db().query(
      `UPDATE referral_profiles SET status = 'rejected', review_note = $2, reviewed_by = $3, reviewed_at = now(), updated_at = now() WHERE code = $1`,
      [row.code, why, by || null]);
    await logEvent(row.code, "page", { action: "rejected", by: by || "", note: why.slice(0, 200) });
    await sendMail(reviewEmail(row, false, why)).catch((e) => console.error("[referral page] email:", e.message));
  } else throw err("Approve or reject.");
  return { ok: true };
}

/** Dashboard: put their page back to the standard wording (removes everything they added). */
export async function reset({ code, by }) {
  const rows = await db().query(`UPDATE referral_profiles SET live = '{}'::jsonb, pending = NULL, status = 'none', updated_at = now() WHERE code = $1 RETURNING code`, [code]);
  if (rows[0]) await logEvent(code, "page", { action: "reset", by: by || "" });
  return { ok: rows.length > 0 };
}

// ── emails ──────────────────────────────────────────────────────────────────

const FIELD_LABEL = { headline: "headline", text: "text", email: "email", phone: "phone", whatsapp: "WhatsApp", website: "website", imageId: "logo/photo" };

async function alertAdmissions(row, changed, st) {
  const to = notifyList(st);
  if (!to.length) return;
  const who = `${row.first_name || ""} ${row.last_name || ""}`.trim() || row.email;
  const dash = `${(process.env.DASHBOARD_URL || "https://dashboard.pacificdiscovery.org").replace(/\/+$/, "")}/apply-form/referral.html#links`;
  const what = changed.map((k) => FIELD_LABEL[k] || k).join(", ");
  await sendMail({
    from: `"${process.env.SMTP_FROM_NAME || "Pacific Discovery Applications"}" <${process.env.SMTP_USER}>`, to: to.join(", "), replyTo: row.email,
    subject: `Invite page changes to approve: ${who}${row.org_name ? ` (${row.org_name})` : ""}`,
    text: `${who} changed their invite page (${what}). It stays as it was until you approve it.\n\nReview it: ${dash} → Page changes`,
    html: `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#2f2f2f"><p>${esc(who)} changed their invite page (${esc(what)}). It stays as it was until you approve it.</p><p><a href="${esc(dash)}" style="color:#288195">Review it in the dashboard</a> → Page changes</p></div>`,
  });
}

function reviewEmail(row, approved, note) {
  const hi = row.first_name ? `Hi ${row.first_name},` : "Hi,";
  const link = `${siteUrl()}/r/${row.code}`;
  const page = `${siteUrl()}/referrals`;
  const body = approved
    ? [`Your invite page changes are live: ${link}`, note ? `Note from our team: ${note}` : ""]
    : [`We couldn't publish your invite page changes yet:`, note, `You can update them on your referral page: ${page}`];
  return {
    from: `"Pacific Discovery" <${process.env.SMTP_USER}>`, to: row.email, replyTo: "admissions@pacificdiscovery.org",
    subject: approved ? "Your invite page is updated" : "Your invite page changes need a small edit",
    text: [hi, "", ...body.filter(Boolean), "", "Pacific Discovery"].join("\n"),
    html: shell(`<p>${esc(hi)}</p>${body.filter(Boolean).map((l) => `<p>${esc(l).replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" style="color:#288195">$1</a>')}</p>`).join("")}`),
  };
}

export { PROFILE_FIELDS };
