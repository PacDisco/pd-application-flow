// Background work for one quiz response: the result email (_lib/quiz-email.mjs)
// and the HubSpot sync (_lib/quiz.mjs). Body: { id, force? }.
// Requires the x-apply-key service header.
import { safeEqual } from "./_lib/http.mjs";
import { publishedQuiz, syncQuiz } from "./_lib/quiz.mjs";
import { sendResultEmail, logOnHubspot } from "./_lib/quiz-email.mjs";

export const handler = async (event) => {
  const key = process.env.APPLY_SERVICE_KEY;
  const given = event.headers?.["x-apply-key"] || event.headers?.["X-Apply-Key"];
  if (!key || !safeEqual(given, key)) return { statusCode: 403, body: "Forbidden" };
  let body;
  try { body = JSON.parse(event.body || "{}"); } catch { return { statusCode: 400, body: "Bad request" }; }
  const { schema } = await publishedQuiz({ fresh: true });
  // Result email first (they're waiting for it), then HubSpot, then the email on
  // the contact's timeline once the contact exists. Each step is once-only.
  const email = await sendResultEmail(body.id, { schema });
  const result = await syncQuiz(body.id, { schema, force: !!body.force });
  const logged = await logOnHubspot(body.id, { schema });
  console.log("[quiz-sync]", body.id, JSON.stringify({ email, result, logged }));
  return { statusCode: 200, body: "ok" };
};
