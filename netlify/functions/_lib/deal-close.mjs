// Withdrawn applications → their HubSpot deal is closed.
//
// The dashboard can withdraw an application by setting its status directly,
// so this runs as a sweep (hourly, from apply-reminders.mjs) rather than only
// inside a "withdraw" call: any application with status 'withdrawn' whose deal
// hasn't been closed yet is handled, however it was withdrawn. The first runs
// also clear the backlog.
//
//   no deposit paid  → "Closed Lost" in the deal's current pipeline
//   deposit paid     → "Cancelled" (they keep what's paid, per the terms),
//                      or "Closed Lost" where the pipeline has no Cancelled stage
//
// Safety:
//   • a deal shared with another application that is NOT withdrawn is left
//     alone (duplicate applications can point at the same deal);
//   • a deal that is already closed (won, lost or cancelled) is left alone;
//   • a deal at "Deposit Paid" when pd-apply has no record of a deposit is
//     left alone and flagged — the money may have come in another way.
// The outcome is recorded on the application as sync.hsLost.

import { db } from "./db.mjs";
import * as A from "./applications.mjs";
import * as HS from "./hubspot.mjs";
import * as R from "./routing.mjs";

export const MAX_PER_RUN = 25;
const ok = (extra = {}) => ({ ok: true, at: new Date().toISOString(), ...extra });
const fail = (error, extra = {}) => ({ ok: false, at: new Date().toISOString(), error, ...extra });

/** Did they pay the deposit (or more) through pd-apply / admissions? */
export function depositPaid(enrolment) {
  const e = enrolment || {};
  return e.deposit?.status === "paid" || !!e.prepaid || (e.schedule || []).some((p) => p.status === "paid");
}

/**
 * Which stage to move the deal to, or why not. Pure (tested).
 *   { stage } | { skip: reason } | { error: message }
 */
export function closeTarget(pipeline, currentStageId, { deposit = false } = {}) {
  if (!pipeline) return { error: "The deal's pipeline wasn't found in HubSpot." };
  const cur = (pipeline.stages || []).find((s) => String(s.id) === String(currentStageId));
  if (cur && /closed|cancel/i.test(cur.label || "")) return { skip: `already ${cur.label}` };
  if (cur && !deposit && R.findStage(pipeline, "depositPaid")?.id === cur.id) {
    return { error: "The deal is at Deposit Paid but pd-apply has no deposit on record — check it before closing." };
  }
  const stage = (deposit ? R.findStage(pipeline, "cancelled") : null) || R.findStage(pipeline, "closedLost");
  if (!stage) return { error: `"${pipeline.label}" has no Closed Lost stage.` };
  return { stage };
}

/** One pass (or just `ids`, e.g. straight after the dashboard's Withdraw). Returns a summary. */
export async function closeWithdrawnDeals({ log = console, limit = MAX_PER_RUN, ids = null } = {}) {
  const out = { checked: 0, closed: 0, skipped: 0, failed: 0 };
  if (!(process.env.HUBSPOT_TOKEN || process.env.HUBSPOT_API_KEY || process.env.HUBSPOT_PRIVATE_APP_TOKEN)) { out.off = true; return out; }
  const rows = await db().query(
    `SELECT id, email, hubspot_deal_id, enrolment, sync FROM applications
      WHERE status = 'withdrawn' AND hubspot_deal_id IS NOT NULL
        AND NOT (COALESCE(sync, '{}'::jsonb) ? 'hsLost')
        AND ($2::uuid[] IS NULL OR id = ANY($2::uuid[]))
      ORDER BY updated_at DESC LIMIT $1`, [limit, ids && ids.length ? ids : null]);
  if (!rows.length) return out;
  try { await HS.checkPortal(); } catch (err) { log.error("[close-withdrawn] portal:", err.message); out.error = err.message; return out; }
  const pipes = await HS.dealPipelines();
  for (const app of rows) {
    out.checked++;
    try {
      const shared = await db().query(
        `SELECT 1 FROM applications WHERE hubspot_deal_id = $1 AND id <> $2 AND status <> 'withdrawn' LIMIT 1`,
        [app.hubspot_deal_id, app.id]);
      if (shared.length) {
        await A.setSyncPatch(app.id, { hsLost: ok({ skipped: "deal shared with an application that isn't withdrawn" }) });
        out.skipped++; continue;
      }
      let deal;
      try { deal = await HS.getDeal(app.hubspot_deal_id); }
      catch (err) {
        if (err.status === 404) { await A.setSyncPatch(app.id, { hsLost: ok({ skipped: "deal no longer in HubSpot" }) }); out.skipped++; continue; }
        throw err;
      }
      const pipe = pipes.find((p) => p.id === String(deal?.properties?.pipeline));
      const deposit = depositPaid(app.enrolment);
      const t = closeTarget(pipe, deal?.properties?.dealstage, { deposit });
      if (t.skip) { await A.setSyncPatch(app.id, { hsLost: ok({ skipped: t.skip }) }); out.skipped++; continue; }
      if (t.error) { await A.setSyncPatch(app.id, { hsLost: fail(t.error) }); out.failed++; continue; }
      const reason = String(app.enrolment?.withdrawn?.reason || "").trim();
      await HS.updateDeal(app.hubspot_deal_id, {
        dealstage: t.stage.id,
        closed_lost_reason: reason ? `Withdrawn: ${reason}`.slice(0, 250) : "Withdrawn (application dashboard)",
      });
      await A.setSyncPatch(app.id, { hsLost: ok({ stage: t.stage.label, pipeline: pipe.label }) });
      out.closed++;
    } catch (err) {
      log.error("[close-withdrawn]", app.id, err.message);
      // Recorded so it shows as "needs a look"; cleared (and retried) by the dashboard's Retry sync.
      await A.setSyncPatch(app.id, { hsLost: fail(String(err.message).slice(0, 300)) }).catch(() => {});
      out.failed++;
    }
  }
  return out;
}
