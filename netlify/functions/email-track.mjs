// Email open pixel and click redirect (see _lib/email-tracking.mjs).
//   GET /api/e/o/<sendId>.gif           → records an open, returns a 1×1 transparent GIF
//   GET /api/e/c/<sendId>?u=<url>&s=<sig> → records a click, 302 to <url>
// A click with a bad signature goes to the application site instead, so this
// can't be used as an open redirect.

import { recordEvent, verify } from "./_lib/email-tracking.mjs";
import { siteUrl } from "./_lib/http.mjs";

export const config = { path: "/api/e/*" };

const GIF = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async (req) => {
  const url = new URL(req.url);
  const ua = req.headers.get("user-agent") || "";
  const open = /^\/api\/e\/o\/([^/]+)\.gif$/.exec(url.pathname);
  if (open) {
    if (UUID.test(open[1])) await recordEvent(open[1], "open", { ua });
    return new Response(GIF, { status: 200, headers: {
      "Content-Type": "image/gif", "Cache-Control": "no-store, no-cache, must-revalidate, private", "Content-Length": String(GIF.length),
    } });
  }
  const click = /^\/api\/e\/c\/([^/]+)$/.exec(url.pathname);
  if (click) {
    const id = click[1];
    const target = url.searchParams.get("u") || "";
    const ok = UUID.test(id) && /^https?:\/\//i.test(target) && verify(id, target, url.searchParams.get("s"));
    if (!ok) return Response.redirect(siteUrl() || "https://www.pacificdiscovery.org", 302);
    await recordEvent(id, "click", { url: target, ua });
    return new Response(null, { status: 302, headers: { Location: target, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
  }
  return new Response("Not found", { status: 404 });
};
