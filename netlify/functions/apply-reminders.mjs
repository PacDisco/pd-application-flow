// Hourly:
//   • application-fee reminders to families who finished the full application
//     but haven't paid (_lib/reminders.mjs; off until switched on in the dashboard);
//   • "finish your application" emails to students who started but never sent
//     the full application (_lib/start-reminders.mjs; on unless switched off);
//   • withdrawn applications → HubSpot deal to Closed Lost / Cancelled
//     (_lib/deal-close.mjs);
//   • referral links: follow each referred friend; deposit paid → reward due
//     (_lib/referral-links.mjs).
// Each part runs on its own, so one failing doesn't stop the others.
import { publishedSchema } from "./_lib/db.mjs";
import { runReminders } from "./_lib/reminders.mjs";
import { runStartReminders } from "./_lib/start-reminders.mjs";
import { closeWithdrawnDeals } from "./_lib/deal-close.mjs";
import { runSweep as referralSweep } from "./_lib/referral-links.mjs";
import { resumeStalled as resumeReferralEmails } from "./_lib/referral-emails.mjs";

export const config = { schedule: "@hourly" };

export default async () => {
  let schema = null;
  try { ({ schema } = await publishedSchema({ fresh: true })); }
  catch (err) { console.error("[apply-reminders] schema:", err.message); }
  const run = async (name, fn) => {
    try { console.log(`[${name}]`, JSON.stringify(await fn())); }
    catch (err) { console.error(`[${name}] failed:`, err.message); }
  };
  if (schema) {
    await run("apply-reminders", () => runReminders({ schema }));
    await run("start-reminders", () => runStartReminders({ schema }));
  }
  await run("close-withdrawn", () => closeWithdrawnDeals());
  await run("referral-sweep", () => referralSweep());
  await run("referral-emails", () => resumeReferralEmails());
};
