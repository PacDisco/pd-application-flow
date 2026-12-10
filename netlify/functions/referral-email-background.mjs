// Sends one referrer email (see _lib/referral-emails.mjs). Body: { id }.
// Background function (up to 15 minutes). Requires the x-apply-key service header.
import { safeEqual } from "./_lib/http.mjs";
import { run } from "./_lib/referral-emails.mjs";

export const handler = async (event) => {
  const key = process.env.APPLY_SERVICE_KEY;
  const given = event.headers?.["x-apply-key"] || event.headers?.["X-Apply-Key"];
  if (!key || !safeEqual(given, key)) return { statusCode: 403, body: "Forbidden" };
  let body;
  try { body = JSON.parse(event.body || "{}"); } catch { return { statusCode: 400, body: "Bad request" }; }
  const result = await run(body.id);
  console.log("[referral-email]", body.id, JSON.stringify(result));
  return { statusCode: 200, body: "ok" };
};
