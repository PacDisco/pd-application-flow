// Personal referral links (see _lib/referral-links.mjs).
//
// Public:
//   POST /api/referral-link/request { email, hp }    email a sign-in link (same answer whoever asks)
//   POST /api/referral-link/login   { token }        one-time link → { session, profile }
//   GET  /api/referral-link/me      Authorization: Bearer <session> → { profile }
//   GET  /api/referral-link/invite?code=             the friend's invite page → { invite } (counts a view)
//   GET  /api/referral-link/material?id=             counts a download, redirects to the file/link
//   GET  /api/referral-link/qr?code=&format=png|svg  QR code of a referrer's link (&download=1 to save; logged)
//   POST /api/referral-link/track   { type: 'share', channel }  Bearer <session>  a share, for Activity
//   POST /api/referral-link/page-save | page-image | page-withdraw  Bearer <session>  their invite page
//   GET  /api/referral-link/image?id=                a logo/photo on an invite page
// Service: POST page-review { code, decision: approve|reject, note, by }, page-reset { code, by }
// Service (x-apply-key, the dashboard):
//   POST /api/referral-link/send-link { code }       email the person their link (+ a 7-day sign-in)
//   POST /api/referral-link/sweep     { ids? }       run the reward sweep now
//   POST /api/referral-link/check     { email }      would this email qualify? → { ok, basis, reason }
//   POST /api/referral-link/email-preview { subject, body, kinds }    count + a rendered sample
//   POST /api/referral-link/email-test    { subject, body, kinds, to } a [TEST] copy
//   POST /api/referral-link/email-send    { subject, body, kinds, by } save + send in the background
//   POST /api/referral-link/email-run     { id }                       send more now (inline, 20 s)
//   POST /api/referral-link/email-cancel  { id }
// Public: GET|POST /api/referral-link/unsubscribe?c=&t=   from the footer of every referrer email

import { json, readJson, errorResponse, serviceOk } from "./_lib/http.mjs";
import * as RL from "./_lib/referral-links.mjs";
import * as EM from "./_lib/referral-emails.mjs";
import * as PR from "./_lib/referral-profiles.mjs";

export const config = { path: "/api/referral-link/*" };

const bearer = (req) => (/^Bearer\s+(.+)$/i.exec(req.headers.get("authorization") || "")?.[1] || "").trim();

export default async (req, context) => {
  const url = new URL(req.url);
  const route = url.pathname.replace(/^\/api\/referral-link\/?/, "").replace(/\/+$/, "");
  try {
    if (req.method === "GET" && route === "invite") {
      const inv = await RL.invite(url.searchParams.get("code"), { count: url.searchParams.get("preview") !== "1", from: url.searchParams.get("from") || "" });
      return inv ? json({ invite: inv }) : json({ error: "This invite link isn't active." }, 404);
    }
    // One-click unsubscribe from referral emails (GET from the email, POST from mail apps).
    if (route === "unsubscribe") {
      const done = await EM.unsubscribe(url.searchParams.get("c"), url.searchParams.get("t"));
      if (req.method === "POST") return json({ ok: done });
      return new Response(unsubPage(done), { status: done ? 200 : 400, headers: { "Content-Type": "text/html; charset=utf-8" } });
    }
    // Materials: count the download, then send them to the file or link.
    if (req.method === "GET" && route === "material") {
      const to = await RL.materialUrl(url.searchParams.get("id"), url.searchParams.get("c"));
      return to ? Response.redirect(to, 302) : json({ error: "This file isn't available any more." }, 404);
    }
    // Logos/photos referrers put on their invite page.
    if (req.method === "GET" && route === "image") {
      const img = await PR.image(url.searchParams.get("id"));
      if (!img) return json({ error: "Not found" }, 404);
      return new Response(img.bytes, { headers: { "Content-Type": img.mime, "Cache-Control": "public, max-age=31536000, immutable", "X-Content-Type-Options": "nosniff" } });
    }
    // QR code of a referrer's link, for flyers and booth signs.
    if (req.method === "GET" && route === "qr") {
      const q = await RL.qrFor(url.searchParams.get("code"), url.searchParams.get("format") === "svg" ? "svg" : "png");
      if (!q) return json({ error: "This link isn't active." }, 404);
      if (url.searchParams.get("download")) await RL.logEvent(RL.cleanCode(url.searchParams.get("code")), "qr", { format: url.searchParams.get("format") === "svg" ? "svg" : "png" });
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
    // Images (base64) are the only big bodies: 800 KB → ~1.1 MB.
    const body = await readJson(req, route === "page-image" ? 1_200_000 : 16 * 1024);
    if (route === "request") {
      if (body.hp) return json({ ok: true }); // honeypot: look the same, do nothing
      const ip = context?.ip || req.headers.get("x-nf-client-connection-ip") || null;
      await RL.requestLogin({ email: body.email, ip });
      return json({ ok: true });
    }
    if (route === "login") return json(await RL.exchangeLogin(body.token));
    // The referrer's page reports shares (copy link, WhatsApp, text, email, …) for Activity.
    // Their invite page: save (live or waiting for approval), upload a logo/photo, withdraw.
    if (route === "page-save" || route === "page-image" || route === "page-withdraw") {
      const row = await RL.bySession(bearer(req));
      if (!row) return json({ error: "Please sign in again." }, 401);
      if (route === "page-image") return json(await PR.saveImage(row, body));
      if (route === "page-withdraw") return json(await PR.withdraw(row));
      try { return json(await PR.submit(row, body)); }
      catch (e) { if (e.errors) return json({ error: e.message, errors: e.errors }, e.status || 422); throw e; }
    }
    if (route === "track") {
      const row = await RL.bySession(bearer(req));
      if (!row) return json({ error: "Please sign in again." }, 401);
      return json(await RL.trackShare(row, body));
    }
    if (!serviceOk(req)) return json({ error: "Forbidden" }, 403);
    if (route === "send-link") return json(await RL.sendLinkTo(body.code));
    if (route === "sweep") return json({ result: await RL.runSweep({ ids: Array.isArray(body.ids) ? body.ids : null }) });
    if (route === "page-review") return json(await PR.review(body));
    if (route === "page-reset") return json(await PR.reset(body));
    if (route === "email-preview") return json(await EM.preview(body));
    if (route === "email-test") return json(await EM.sendTest(body));
    if (route === "email-send") { const e = await EM.create(body); return json({ ok: true, email: e, ...(await EM.start(e.id)) }); }
    if (route === "email-run") return json(await EM.run(body.id, { budgetMs: 20_000 }));
    if (route === "email-cancel") return json(await EM.cancel(body.id));
    if (route === "check") { const r = await RL.eligibility(body.email); return json({ ok: r.ok, basis: r.basis || null, reason: r.reason || null, contactId: r.contactId || null }); }
    return json({ error: "Not found" }, 404);
  } catch (err) {
    return errorResponse(err, `referral-link:${route}`);
  }
};

const unsubPage = (done) => `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>Pacific Discovery</title><link rel="stylesheet" href="/referral-page.css"></head><body><header class="top"><div class="top__in"><img src="/pacific-discovery-logo.png" alt="Pacific Discovery" width="142" height="34"></div></header>
<main class="wrap"><section class="card"><h1 class="serif">${done ? "You're unsubscribed" : "That link didn't work"}</h1>
<p class="lede">${done ? "You won't get referral program emails from us any more. Your referral link still works." : "Please email admissions@pacificdiscovery.org and we'll take you off the list."}</p></section></main></body></html>`;
