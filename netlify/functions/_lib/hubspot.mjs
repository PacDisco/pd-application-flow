// Minimal HubSpot client for the application flow.
// Env: HUBSPOT_TOKEN (private app; needs crm.objects.contacts.read/write,
//      crm.objects.deals.read/write, crm.schemas.deals.read; and
//      crm.schemas.contacts.write to add new program/term/year dropdown options).
//
// Property writes are resilient: if HubSpot rejects a property (renamed,
// deleted, wrong enumeration value) the call is retried WITHOUT it and the
// dropped names are reported, so one bad mapping in the dashboard never
// blocks a contact or deal from being created.

const BASE = "https://api.hubapi.com";

function token() {
  const t = process.env.HUBSPOT_TOKEN || process.env.HUBSPOT_API_KEY || process.env.HUBSPOT_PRIVATE_APP_TOKEN;
  if (!t) throw new Error("HUBSPOT_TOKEN is not configured");
  return t;
}

export async function hs(path, { method = "GET", body, fetchImpl = fetch } = {}) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const res = await fetchImpl(`${BASE}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token()}`, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 429 || res.status >= 500) {
      await new Promise((r) => setTimeout(r, 400 * 2 ** attempt));
      continue;
    }
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = { message: text }; }
    if (!res.ok) {
      const err = new Error(`HubSpot ${method} ${path.split("?")[0]} → ${res.status}: ${data?.message || text}`.slice(0, 600));
      err.status = res.status; err.body = data;
      throw err;
    }
    return data;
  }
  throw new Error(`HubSpot ${method} ${path} kept failing (rate limited)`);
}

// ── which HubSpot account is this token for? ───────────────────────────────
// A token from another HubSpot account (a sandbox, a test portal, another
// brand) works perfectly — contacts are created, the sync reports "Synced" —
// they just land somewhere nobody looks. So every sync checks the token's
// account against HUBSPOT_PORTAL_ID (default 3855728, the Pacific Discovery
// portal) and refuses to write anywhere else.

export const expectedPortal = () => String(process.env.HUBSPOT_PORTAL_ID || "3855728").trim();

let _portal = null;
/** @returns {{ checked: boolean, portalId?: string }} — throws when the token is for another account. */
export async function checkPortal({ fresh = false } = {}) {
  if (!fresh && _portal && Date.now() - _portal.at < 10 * 60 * 1000) {
    if (_portal.error) throw _portal.error;
    return _portal.result;
  }
  let result = { checked: false };
  let error = null;
  try {
    const info = await hs("/account-info/v3/details");
    const id = String(info?.portalId ?? "");
    if (id) {
      result = { checked: true, portalId: id };
      if (id !== expectedPortal()) {
        error = Object.assign(new Error(`HUBSPOT_TOKEN belongs to HubSpot account ${id}, not ${expectedPortal()} — nothing was written. Replace HUBSPOT_TOKEN on the pd-apply Netlify site with a private-app token from account ${expectedPortal()} (or set HUBSPOT_PORTAL_ID if ${id} really is the right account).`), { code: "WRONG_PORTAL" });
      }
    }
  } catch (err) {
    // No permission to read account info (or not available): don't block the sync.
    if (![401, 403, 404].includes(err.status)) throw err;
  }
  _portal = { at: Date.now(), result, error };
  if (error) throw error;
  return result;
}
export function __resetPortalCheck() { _portal = null; }

/** Property names HubSpot complained about in a 400. */
export function badProperties(err) {
  const names = new Set();
  const scan = (s) => {
    for (const m of String(s || "").matchAll(/Property \\?"?([a-z0-9_]+)\\?"? does not exist/gi)) names.add(m[1]);
    for (const m of String(s || "").matchAll(/"name":"([a-z0-9_]+)"/gi)) names.add(m[1]);
  };
  scan(err?.body?.message);
  for (const e of err?.body?.errors || []) { scan(e.message); if (e.context?.propertyName) e.context.propertyName.forEach((n) => names.add(n)); }
  return [...names];
}

/** Run a property write; on 400, drop the offending properties and retry. */
async function withPropRetry(props, fn) {
  let current = { ...props };
  const dropped = [];
  for (let i = 0; i < 4; i += 1) {
    try {
      const out = await fn(current);
      return { result: out, dropped };
    } catch (err) {
      if (err.status !== 400) throw err;
      const bad = badProperties(err).filter((n) => n in current);
      if (!bad.length) throw err;
      for (const b of bad) { dropped.push(b); delete current[b]; }
    }
  }
  throw new Error(`HubSpot rejected properties: ${dropped.join(", ")}`);
}

const clean = (props) => Object.fromEntries(Object.entries(props || {}).filter(([, v]) => v !== undefined && v !== null && v !== ""));

// ── contacts ───────────────────────────────────────────────────────────────

export async function findContactByEmail(email) {
  const data = await hs("/crm/v3/objects/contacts/search", {
    method: "POST",
    body: { filterGroups: [{ filters: [{ propertyName: "email", operator: "EQ", value: String(email).toLowerCase() }] }], properties: ["email", "firstname", "lastname"], limit: 1 },
  });
  return data?.results?.[0] || null;
}

/**
 * Dropdown / radio / checkbox properties only accept their internal option
 * values. The form sends the answer as text ("United States", "Female"), so
 * each value is matched to an option — by value, then by label, ignoring
 * case — before writing. Multi-answers ("A, B") become "a;b". A value with no
 * matching option is left out and reported, instead of making HubSpot reject
 * the write. Non-enumeration properties pass through untouched. If HubSpot
 * won't show a property's definition (missing schema scope), the value is
 * sent as-is and withPropRetry still protects the write.
 */
const PLAIN_TEXT = new Set(["email", "firstname", "lastname", "mobilephone", "phone", "address", "city", "state", "zip"]);

/**
 * Dropdowns that grow with the program list. When a value isn't an option
 * yet (a new program, a new term or year), the option is ADDED to the
 * HubSpot property instead of the value being dropped. Only these
 * properties, and only values of the expected shape, so a typo elsewhere
 * can't fill a dropdown with junk. Needs the private app scope
 * crm.schemas.contacts.write; without it the value is dropped and reported.
 */
export const AUTO_OPTIONS = {
  contacts: {
    pd_program_interest: (v) => /^[\p{L}\p{N}][\p{L}\p{N} &'()\-–,.\/]{2,99}$/u.test(v),
    my_interest_is_for: (v) => /^(Spring|Summer|Fall) 20\d\d$/.test(v),
    pd_travel_year: (v) => /^20\d\d$/.test(v),
  },
};

/** Add one option to an enumeration property (keeps every existing option). */
export async function addPropertyOption(objectType, name, value) {
  const def = await hs(`/crm/v3/properties/${objectType}/${name}`);
  const current = def?.options || [];
  if (current.some((o) => String(o.value).toLowerCase() === value.toLowerCase())) return { added: false };
  const maxOrder = Math.max(-1, ...current.map((o) => Number(o.displayOrder ?? -1)));
  const options = [...current.map(({ label, value: v, displayOrder, hidden, description }) => ({ label, value: v, displayOrder, hidden: !!hidden, ...(description ? { description } : {}) })),
    { label: value, value, displayOrder: maxOrder + 1, hidden: false }];
  await hs(`/crm/v3/properties/${objectType}/${name}`, { method: "PATCH", body: { options } });
  _opts.delete(`${objectType}:${name}`);
  return { added: true };
}

export async function fitEnumerations(objectType, props) {
  const out = { ...props };
  const unmatched = [];
  const added = [];
  const norm = (s) => String(s ?? "").trim().toLowerCase();
  for (const [name, raw] of Object.entries(props)) {
    if (PLAIN_TEXT.has(name) || raw == null || raw === "") continue;
    let options;
    try { options = await propertyOptions(objectType, name); } catch { continue; }
    if (!options?.length) continue;
    const usable = options.filter((o) => !o.hidden && o.value !== "");
    const find = (v) => {
      const n = norm(v);
      return usable.find((o) => o.value === String(v).trim())
        || usable.find((o) => norm(o.value) === n)
        || usable.find((o) => norm(o.label) === n);
    };
    const whole = find(raw);
    if (whole) { out[name] = whole.value; continue; }
    const parts = String(raw).split(/\s*[;,]\s*/).filter(Boolean);
    const hits = parts.length > 1 ? parts.map(find) : [];
    if (hits.length && hits.every(Boolean)) { out[name] = hits.map((o) => o.value).join(";"); continue; }
    const value = String(raw).trim();
    const allowed = AUTO_OPTIONS[objectType]?.[name];
    if (allowed && allowed(value)) {
      try {
        await addPropertyOption(objectType, name, value);
        out[name] = value;
        added.push(`${name}: "${value}"`);
        continue;
      } catch (err) {
        unmatched.push(`${name} ("${value.slice(0, 60)}" is not a HubSpot option and couldn't be added: ${String(err.message).slice(0, 120)})`);
        delete out[name];
        continue;
      }
    }
    delete out[name];
    unmatched.push(`${name} ("${String(raw).slice(0, 60)}" is not a HubSpot option)`);
  }
  if (added.length) console.log("[hubspot] added dropdown options:", added.join(", "));
  return { props: out, unmatched, added };
}

/** Create or update the contact. Returns { id, dropped }. */
export async function upsertContact(email, props) {
  const existing = await findContactByEmail(email);
  const fitted = await fitEnumerations("contacts", clean({ ...props, email: String(email).toLowerCase() }));
  const body = fitted.props;
  if (existing) {
    const { dropped } = await withPropRetry(body, (p) => hs(`/crm/v3/objects/contacts/${existing.id}`, { method: "PATCH", body: { properties: p } }));
    return { id: String(existing.id), created: false, dropped: [...fitted.unmatched, ...dropped] };
  }
  try {
    const { result, dropped } = await withPropRetry(body, (p) => hs("/crm/v3/objects/contacts", { method: "POST", body: { properties: p } }));
    return { id: String(result.id), created: true, dropped: [...fitted.unmatched, ...dropped] };
  } catch (err) {
    // Lost a race with the HubSpot forms tracker / another submission.
    if (err.status === 409) {
      const again = await findContactByEmail(email);
      if (again) return upsertContact(email, props);
    }
    throw err;
  }
}

/** Read some properties of a contact. */
export async function getContact(id, properties = []) {
  const q = properties.length ? `?properties=${properties.map(encodeURIComponent).join(",")}` : "";
  return hs(`/crm/v3/objects/contacts/${encodeURIComponent(id)}${q}`);
}

/** PATCH a contact, dropping properties the portal doesn't have. Returns { dropped }. */
export async function patchContact(id, props) {
  const fitted = await fitEnumerations("contacts", clean(props));
  const body = fitted.props;
  if (!Object.keys(body).length) return { dropped: fitted.unmatched };
  const { dropped } = await withPropRetry(body, (p) => hs(`/crm/v3/objects/contacts/${id}`, { method: "PATCH", body: { properties: p } }));
  return { dropped: [...fitted.unmatched, ...dropped] };
}

/** Poll until a contact with this email exists (HubSpot processes form submissions asynchronously). */
export async function waitForContact(email, { timeoutMs = 30000, everyMs = 2500, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const c = await findContactByEmail(email);
    if (c) return c;
    if (Date.now() + everyMs > until) return null;
    await sleep(everyMs);
  }
}

// ── pipelines / properties ─────────────────────────────────────────────────

let _pipes = null;
export async function dealPipelines() {
  if (_pipes && Date.now() - _pipes.at < 10 * 60 * 1000) return _pipes.list;
  const data = await hs("/crm/v3/pipelines/deals");
  _pipes = { at: Date.now(), list: (data?.results || []).map((p) => ({ id: String(p.id), label: p.label, stages: (p.stages || []).map((s) => ({ id: String(s.id), label: s.label, displayOrder: s.displayOrder })) })) };
  return _pipes.list;
}

const _opts = new Map();
export async function propertyOptions(objectType, name) {
  const key = `${objectType}:${name}`;
  const hit = _opts.get(key);
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.options;
  try {
    const data = await hs(`/crm/v3/properties/${objectType}/${name}`);
    const options = (data?.options || []).map((o) => ({ value: o.value, label: o.label, hidden: !!o.hidden }));
    _opts.set(key, { at: Date.now(), options });
    return options;
  } catch (err) {
    if (err.status === 404) { _opts.set(key, { at: Date.now(), options: [] }); return []; }
    throw err;
  }
}

// ── deals ──────────────────────────────────────────────────────────────────

const DEAL_PROPS = ["dealname", "pipeline", "dealstage", "amount", "pd_program", "travel_year", "createdate", "total_amount_paid", ...Array.from({ length: 10 }, (_, i) => `payment_${i + 1}`)];

export async function getDeal(id) {
  return hs(`/crm/v3/objects/deals/${id}?properties=${DEAL_PROPS.join(",")}`);
}

/** Several deals at once (up to 100). */
export async function getDeals(ids) {
  const list = [...new Set((ids || []).map(String))].slice(0, 100);
  if (!list.length) return [];
  const data = await hs("/crm/v3/objects/deals/batch/read", { method: "POST", body: { properties: DEAL_PROPS, inputs: list.map((id) => ({ id })) } });
  return data?.results || [];
}

export async function contactDeals(contactId) {
  const assoc = await hs(`/crm/v4/objects/contacts/${contactId}/associations/deals?limit=100`);
  const ids = (assoc?.results || []).map((r) => String(r.toObjectId));
  if (!ids.length) return [];
  const data = await hs("/crm/v3/objects/deals/batch/read", { method: "POST", body: { properties: DEAL_PROPS, inputs: ids.map((id) => ({ id })) } });
  return (data?.results || []).sort((a, b) => new Date(b.properties?.createdate || 0) - new Date(a.properties?.createdate || 0));
}

export async function createDeal(props, contactId) {
  const { result, dropped } = await withPropRetry(clean(props), (p) => hs("/crm/v3/objects/deals", {
    method: "POST",
    body: {
      properties: p,
      associations: contactId ? [{ to: { id: String(contactId) }, types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: 3 }] }] : [],
    },
  }));
  return { id: String(result.id), dropped };
}

export async function updateDeal(id, props) {
  const body = clean(props);
  if (!Object.keys(body).length) return { dropped: [] };
  const { dropped } = await withPropRetry(body, (p) => hs(`/crm/v3/objects/deals/${id}`, { method: "PATCH", body: { properties: p } }));
  return { dropped };
}

/** Attach a note to the contact (and deal) — used for the interview booking. */
export async function addNote(html, { contactId, dealId } = {}) {
  const associations = [];
  if (contactId) associations.push({ to: { id: String(contactId) }, types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: 202 }] });
  if (dealId) associations.push({ to: { id: String(dealId) }, types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: 214 }] });
  return hs("/crm/v3/objects/notes", { method: "POST", body: { properties: { hs_note_body: html, hs_timestamp: new Date().toISOString() }, associations } });
}

/** Meetings on a contact's timeline (newest first, up to 50). */
export async function contactMeetings(contactId) {
  const assoc = await hs(`/crm/v4/objects/contacts/${contactId}/associations/meetings?limit=100`);
  const ids = (assoc?.results || []).map((r) => String(r.toObjectId)).slice(-50);
  if (!ids.length) return [];
  const data = await hs("/crm/v3/objects/meetings/batch/read", {
    method: "POST",
    body: {
      inputs: ids.map((id) => ({ id })),
      properties: ["hs_meeting_title", "hs_meeting_start_time", "hs_meeting_end_time", "hs_meeting_outcome", "hs_createdate", "hs_meeting_source"],
    },
  });
  return (data?.results || []).map((m) => ({
    id: String(m.id),
    title: m.properties?.hs_meeting_title || "",
    start: m.properties?.hs_meeting_start_time || null,
    outcome: m.properties?.hs_meeting_outcome || "",
    createdAt: m.properties?.hs_createdate || null,
    source: m.properties?.hs_meeting_source || "",
  }));
}

/**
 * Log an email we sent on the contacts' (and deal's) activity timeline, as a
 * logged outgoing email (CRM Emails object). HubSpot-defined association
 * types: email→contact 198, email→deal 210.
 */
export async function logEmail({ subject, html, text, from, to = [], contactIds = [], dealId = null, at = new Date() }) {
  const associations = [];
  for (const id of [...new Set(contactIds.filter(Boolean).map(String))]) {
    associations.push({ to: { id }, types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: 198 }] });
  }
  if (dealId) associations.push({ to: { id: String(dealId) }, types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: 210 }] });
  const addr = (s) => { const m = /<([^>]+)>/.exec(String(s || "")); return (m ? m[1] : String(s || "")).trim(); };
  const name = (s) => { const m = /^"?([^"<]+)"?\s*</.exec(String(s || "")); return m ? m[1].trim() : ""; };
  const headers = { from: { email: addr(from), firstName: name(from) }, to: to.map((email) => ({ email })), cc: [], bcc: [] };
  return hs("/crm/v3/objects/emails", {
    method: "POST",
    body: {
      properties: {
        hs_timestamp: new Date(at).toISOString(),
        hs_email_direction: "EMAIL",
        hs_email_status: "SENT",
        hs_email_subject: String(subject || "").slice(0, 500),
        hs_email_html: html || "",
        hs_email_text: text || "",
        hs_email_headers: JSON.stringify(headers),
      },
      associations,
    },
  });
}

// ── associations ───────────────────────────────────────────────────────────

const _labels = new Map();
/** Association types between two object types: [{ category, typeId, label }]. */
export async function associationLabels(fromType, toType) {
  const key = `${fromType}>${toType}`;
  const hit = _labels.get(key);
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.list;
  const data = await hs(`/crm/v4/associations/${fromType}/${toType}/labels`);
  const list = (data?.results || []).map((r) => ({ category: r.category, typeId: Number(r.typeId), label: r.label || null }));
  _labels.set(key, { at: Date.now(), list });
  return list;
}

/** Find a labelled association type: exact label first, then a regex fallback. */
export async function findLabel(fromType, toType, exact, fallbackRe) {
  const list = await associationLabels(fromType, toType).catch(() => []);
  const want = String(exact || "").trim().toLowerCase();
  return list.find((l) => (l.label || "").trim().toLowerCase() === want)
    || (fallbackRe ? list.find((l) => fallbackRe.test(l.label || "") && !/dnu|do not use/i.test(l.label || "")) : null)
    || null;
}

/**
 * Associate two records. With `type` ({category,typeId}) the labelled
 * association is added (on top of the default one); without it, the default
 * unlabelled association is created. Both calls are idempotent.
 */
export async function associate(fromType, fromId, toType, toId, type = null) {
  await hs(`/crm/v4/objects/${fromType}/${fromId}/associations/default/${toType}/${toId}`, { method: "PUT" });
  if (type) {
    await hs(`/crm/v4/objects/${fromType}/${fromId}/associations/${toType}/${toId}`, {
      method: "PUT",
      body: [{ associationCategory: type.category || "USER_DEFINED", associationTypeId: Number(type.typeId) }],
    });
  }
}

/** Remove every association (all labels) between two records. */
export async function unassociate(fromType, fromId, toType, toId) {
  await hs(`/crm/v4/objects/${fromType}/${fromId}/associations/${toType}/${toId}`, { method: "DELETE" });
}

let _programs = null;
/** Every Pacific Discovery program record (cached 10 minutes). */
export async function programRecords(objectType) {
  if (_programs && Date.now() - _programs.at < 10 * 60 * 1000) return _programs.list;
  const props = ["pacific_discovery_program", "program_name", "portal_title", "program_start_date", "program_end_date"];
  const list = [];
  let after = null;
  for (let i = 0; i < 50; i += 1) {
    const qs = new URLSearchParams({ limit: "100", properties: props.join(",") });
    if (after) qs.set("after", after);
    const page = await hs(`/crm/v3/objects/${objectType}?${qs}`);
    list.push(...(page?.results || []));
    after = page?.paging?.next?.after || null;
    if (!after) break;
  }
  _programs = { at: Date.now(), list };
  return list;
}

/**
 * Associate a contact with a program record using a PAIRED label (the program
 * object's labels come in pairs: the contact side reads "Program", the
 * program side reads "Student" / "Parent" / "Instructor").
 *
 * HubSpot only accepts a paired type id in its own direction, and which
 * direction holds "Student" depends on how the pair was created — so this
 * tries contact→program first, then program→contact, with the type id that
 * direction's label list gives for that name. Afterwards it reads the
 * association back and confirms the label is really there.
 *
 * Returns { label, typeId, direction, verified }.
 */
export async function associateWithRole(contactId, objectType, recordId, roleLabel, fallbackRe) {
  // Plain association first, so the records are linked even if labelling fails.
  await hs(`/crm/v4/objects/contacts/${contactId}/associations/default/${objectType}/${recordId}`, { method: "PUT" });
  const want = String(roleLabel).trim().toLowerCase();
  const pick = (list) => list.find((l) => (l.label || "").trim().toLowerCase() === want)
    || (fallbackRe ? list.find((l) => fallbackRe.test(l.label || "") && !/dnu|do not use/i.test(l.label || "")) : null);
  const fwd = pick(await associationLabels("contacts", objectType).catch(() => []));
  const rev = pick(await associationLabels(objectType, "contacts").catch(() => []));
  const attempts = [];
  if (fwd) attempts.push(["contacts→program", () => hs(`/crm/v4/objects/contacts/${contactId}/associations/${objectType}/${recordId}`, { method: "PUT", body: [{ associationCategory: fwd.category || "USER_DEFINED", associationTypeId: Number(fwd.typeId) }] }), fwd]);
  if (rev) attempts.push(["program→contacts", () => hs(`/crm/v4/objects/${objectType}/${recordId}/associations/contacts/${contactId}`, { method: "PUT", body: [{ associationCategory: rev.category || "USER_DEFINED", associationTypeId: Number(rev.typeId) }] }), rev]);
  if (!attempts.length) throw new Error(`No "${roleLabel}" association label exists between contacts and the program object`);
  const errors = [];
  for (const [direction, run, type] of attempts) {
    try {
      await run();
      const check = await roleCheck(contactId, objectType, recordId, roleLabel, type.typeId);
      if (check.result !== false) return { label: type.label, typeId: type.typeId, direction, verified: check.result };
      errors.push(`${direction}: wrote type ${type.typeId} ("${type.label}") but read-back shows ${check.seen.join("; ")}`);
    } catch (err) { errors.push(`${direction}: ${err.message}`); }
  }
  throw new Error(`Couldn't add the "${roleLabel}" label — ${errors.join(" | ")}`);
}

/** Association types on one record → another, read from `fromType`'s side. null if not associated. */
async function assocTypesBetween(fromType, fromId, toType, toId) {
  let after = null;
  for (let i = 0; i < 20; i += 1) {
    const qs = new URLSearchParams({ limit: "500" });
    if (after) qs.set("after", after);
    const data = await hs(`/crm/v4/objects/${fromType}/${fromId}/associations/${toType}?${qs}`);
    const row = (data?.results || []).find((r) => String(r.toObjectId) === String(toId));
    if (row) return row.associationTypes || [];
    after = data?.paging?.next?.after || null;
    if (!after) break;
  }
  return null;
}

/**
 * Is `contactId` linked to the program record with the `roleLabel` label?
 * true / false, or null when it can't be read back.
 *
 * A paired label only shows on its own side: read from the contact, HubSpot
 * returns the contact-side half of the pair ("Program", a different type id),
 * never "Student". So both sides are checked — the program side is where
 * "Student" / "Parent" actually appear. `typeId` (the id just written) counts
 * as a match on either side.
 */
export async function hasRole(contactId, objectType, recordId, roleLabel, typeId = null) {
  return (await roleCheck(contactId, objectType, recordId, roleLabel, typeId)).result;
}

/** hasRole plus `seen`: what each side actually returned, for the sync error. */
export async function roleCheck(contactId, objectType, recordId, roleLabel, typeId = null) {
  const want = String(roleLabel).trim().toLowerCase();
  const fmt = (t) => `${t.typeId}${t.label ? ` "${t.label}"` : ""}`;
  const seen = [];
  let readable = false;
  const sides = [["program side", objectType, recordId, "contacts", contactId], ["contact side", "contacts", contactId, objectType, recordId]];
  for (const [name, fromType, fromId, toType, toId] of sides) {
    try {
      const types = await assocTypesBetween(fromType, fromId, toType, toId);
      readable = true;
      if (!types) { seen.push(`${name}: not linked`); continue; }
      seen.push(`${name}: ${types.map(fmt).join(", ") || "no types"}`);
      if (typeId != null && types.some((t) => Number(t.typeId) === Number(typeId))) return { result: true, seen };
      if (types.some((t) => (t.label || "").trim().toLowerCase() === want)) return { result: true, seen };
      // Labels can come back null — look the type ids up in that direction's label list.
      const defs = await associationLabels(fromType, toType).catch(() => []);
      const ids = new Set(types.map((t) => Number(t.typeId)));
      if (defs.some((d) => ids.has(Number(d.typeId)) && (d.label || "").trim().toLowerCase() === want)) return { result: true, seen };
    } catch (err) { seen.push(`${name}: couldn't read (${String(err.message).slice(0, 120)})`); }
  }
  return { result: readable ? false : null, seen };
}
