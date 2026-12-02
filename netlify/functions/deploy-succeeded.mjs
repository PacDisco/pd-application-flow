// Netlify event function: runs automatically after every successful deploy
// (the file name "deploy-succeeded" is what makes Netlify call it).
//
// It starts the contact backfill (push contact properties for every
// application) in the background function, so new contact mappings reach
// existing HubSpot contacts without anyone handling APPLY_SERVICE_KEY.
// Cheap to repeat: a contact whose properties haven't changed since the last
// push is skipped without calling HubSpot.
//
// Production deploys only. Set BACKFILL_ON_DEPLOY=off to turn it off.
// Result: Netlify → Logs → Functions → apply-sync-background, line
// "[apply-sync backfill]".

export const handler = async (event) => {
  if (String(process.env.BACKFILL_ON_DEPLOY || "").toLowerCase() === "off") {
    console.log("[deploy-succeeded] backfill off (BACKFILL_ON_DEPLOY=off)");
    return { statusCode: 200, body: "off" };
  }
  let context = "";
  try { context = JSON.parse(event.body || "{}")?.payload?.context || ""; } catch { /* unknown */ }
  if (context && context !== "production") {
    console.log(`[deploy-succeeded] ${context} deploy — backfill skipped`);
    return { statusCode: 200, body: "skipped" };
  }
  const base = (process.env.URL || process.env.APPLY_SITE_URL || "").replace(/\/+$/, "");
  const key = process.env.APPLY_SERVICE_KEY;
  if (!base || !key) {
    console.warn("[deploy-succeeded] URL or APPLY_SERVICE_KEY missing — backfill not started");
    return { statusCode: 200, body: "not configured" };
  }
  try {
    const res = await fetch(`${base}/.netlify/functions/apply-sync-background`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-apply-key": key },
      body: JSON.stringify({ backfill: true }),
    });
    console.log(`[deploy-succeeded] contact backfill started (${res.status})`);
  } catch (err) {
    console.error("[deploy-succeeded] could not start the backfill:", err.message);
  }
  return { statusCode: 200, body: "ok" };
};
