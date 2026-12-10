// Personal referral links (see _lib/referral-links.mjs).
//
// Public:
//   POST /api/referral-link/request { email, hp }    email a sign-in link (same answer whoever asks)
//   POST /api/referral-link/login   { token }        one-time link → { session, profile }
//   GET  /api/referral-link/me      Authorization: Bearer <session> → { profile }
//   GET  /api/referral-link/invite?code=             the friend's invite page → { invite } (counts a view)
//   GET  /api/referral-link/material?id=             counts a download, redirects to the file/link
//   GET  /api/referral-link/qr?code=&format=png|svg  QR code of a referrer's link (&download=1 to save)
// Service (x-apply-key, the dashboard):
//   POST /api/referral-link/send-link { code }       email the person their link (+ a 7-day sign-in)
//   POST /api/referral-link/sweep     { ids? }       run the reward sweep now
//   POST /api/referral-link/check     { email }      would this email qualify? → { ok, basis, reason }

import { json, readJson, errorResponse, serviceOk } from "./_lib/http.mjs";
import * as RL from "./_lib/referral-links.mjs";

export const config = { path: "/api/referral-link/*" };

const bearer = (req) => (/^Bearer\s+(.+)$/i.exec(req.headers.get("authorization") || "")?.[1] || "").trim();

export default async (req, context) => {
  const url = new URL(req.url);
  const route = url.pathname.replace(/^\/api\/referral-link\/?/, "").replace(/\/+$/, "");
  try {
    if (req.method === "GET" && route === "invite") {
      const inv = await RL.invite(url.searchParams.get("code"), { count: url.searchParams.get("preview") !== "1" });
      return inv ? json({ invite: inv }) : json({ error: "This invite link isn't active." }, 404);
    }
    // Materials: count the download, then send them to the file or link.
    if (req.method === "GET" && route === "material") {
      const to = await RL.materialUrl(url.searchParams.get("id"));
      return to ? Response.redirect(to, 302) : json({ error: "This file isn't available any more." }, 404);
    }
    // QR code of a referrer's link, for flyers and booth signs.
    if (req.method === "GET" && route === "qr") {
      const q = await RL.qrFor(url.searchParams.get("code"), url.searchParams.get("format") === "svg" ? "svg" : "png");
      if (!q) return json({ error: "This link isn't active." }, 404);
      return new Response(q.body, { headers: { "Content-Type": q.type, "Cache-Control": "public, max-age=86400",
        "Content-Disposition": `${url.searchParams.get("download") ? "attachment" : "inline"}; filename="${q.name}"` } });
    }
    if (req.method === "GET" && route === "me") {
      const row = await RL.bySession(bearer(req));
      if (!row) return json({ error: "Please sign in again." }, 401);
      if (!row.active) return json({ error: "This referral link has been turned off. Please contact admissions@pacificdiscovery.org." }, 403);
      return json({ profile: await RL.profile(row) });
    }
    if (req.method !== "POST") return json({ error: "Not found" }, 404);
    const body = await readJson(req, 16 * 1024);
    if (route === "request") {
      if (body.hp) return json({ ok: true }); // honeypot: look the same, do nothing
      const ip = context?.ip || req.headers.get("x-nf-client-connection-ip") || null;
      await RL.requestLogin({ email: body.email, ip });
      return json({ ok: true });
    }
    if (route === "login") return json(await RL.exchangeLogin(body.token));
    if (!serviceOk(req)) return json({ error: "Forbidden" }, 403);
    if (route === "send-link") return json(await RL.sendLinkTo(body.code));
    if (route === "sweep") return json({ result: await RL.runSweep({ ids: Array.isArray(body.ids) ? body.ids : null }) });
    if (route === "check") { const r = await RL.eligibility(body.email); return json({ ok: r.ok, basis: r.basis || null, reason: r.reason || null, contactId: r.contactId || null }); }
    return json({ error: "Not found" }, 404);
  } catch (err) {
    return errorResponse(err, `referral-link:${route}`);
  }
};
