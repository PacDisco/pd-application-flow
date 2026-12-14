// quiz-kit.mjs — the gap-year quiz: scoring, results, HubSpot mapping, lint.
// Shared by the quiz page, the quiz API and the dashboard editor (pinned copy
// in pd-dashboard/apply-form/). Pure functions only.
//
// A quiz is a form-kit schema with two steps — "quiz" (one question per
// section, shown one at a time) and "contact" — plus:
//
//   archetypes: [{ key, name, headline, html, ctaLabel, ctaUrl, hubspotValue }]
//                 list order = tie-break order
//   field.scores: { "<option text>": ["adventurer", "seeker"] }
//                 picking that option gives each listed archetype one point.
//                 For a checkbox question an archetype scores at most once,
//                 however many of its options are ticked (as on Jotform).
//   settings: introTitle, introBody, startLabel, submitLabel, hubspotFormGuid,
//             leadStatus, archetypeProperty, answersProperty, secondaryCta…
//   settings.resultEmail: { on, subject, body }   the result email (see below)
//   archetype.email:      { subject, text }       per-result wording (optional)

import { allFields, stepFields, valueText, isEmptyValue, lintSchema as lintForm } from './form-kit.mjs';

export const QUIZ_FORM_ID = 'pd-quiz';

const norm = (s) => String(s ?? '').trim().toLowerCase();

/** { scores: { key: n }, archetype: key, ranked: [{ key, score }] } */
export function scoreQuiz(schema, values) {
  const arch = schema?.archetypes || [];
  const scores = Object.fromEntries(arch.map((a) => [a.key, 0]));
  for (const field of stepFields(schema, 'quiz')) {
    const map = field.scores;
    if (!map) continue;
    const lookup = new Map(Object.entries(map).map(([k, v]) => [norm(k), v]));
    const v = values?.[field.key];
    const picked = Array.isArray(v) ? v : v == null || v === '' ? [] : [v];
    const got = new Set();
    for (const p of picked) for (const k of lookup.get(norm(p)) || []) got.add(k);
    for (const k of got) if (k in scores) scores[k] += 1;
  }
  const ranked = arch.map((a, i) => ({ key: a.key, score: scores[a.key], i })).sort((a, b) => b.score - a.score || a.i - b.i);
  return { scores, archetype: ranked[0]?.key || null, ranked: ranked.map(({ key, score }) => ({ key, score })) };
}

export function archetypeByKey(schema, key) {
  return (schema?.archetypes || []).find((a) => a.key === key) || null;
}

/** "Question: answer" lines, for the HubSpot answers property and emails. */
export function answersText(schema, values) {
  const lines = [];
  for (const field of stepFields(schema, 'quiz')) {
    const v = values?.[field.key];
    if (isEmptyValue(field, v)) continue;
    lines.push(`${field.label}: ${valueText(field, v)}`);
  }
  return lines.join('\n');
}

/** Contact properties from the quiz (answers mapped in the editor + result). */
export function quizContactProps(schema, values, archetypeKey, { date } = {}) {
  const props = {};
  for (const { field } of allFields(schema)) {
    const map = field.hubspot?.contact;
    const v = values?.[field.key];
    if (!map || v == null || v === '') continue;
    if (typeof map === 'object' && field.type === 'fullname') {
      if (map.first) props[map.first] = v.first || '';
      if (map.last) props[map.last] = v.last || '';
    } else if (typeof map === 'string') {
      props[map] = field.type === 'checkbox' && Array.isArray(v) ? v.join(';') : valueText(field, v);
    }
  }
  const st = schema?.settings || {};
  const a = archetypeByKey(schema, archetypeKey);
  if (a && st.archetypeProperty !== '') props[st.archetypeProperty || 'pd_quiz_archetype'] = a.hubspotValue || a.name;
  if (st.answersProperty !== '') props[st.answersProperty || 'pd_quiz_answers'] = answersText(schema, values).slice(0, 65000);
  props.pd_quiz_date = date || new Date().toISOString().slice(0, 10);
  if (st.leadStatus) props.hs_lead_status = st.leadStatus;
  return props;
}

/** What the browser needs (no integration details). */
export function publicQuiz(schema) {
  const steps = (schema.steps || []).map((st) => ({
    ...st,
    sections: (st.sections || []).map((sec) => ({ ...sec, fields: (sec.fields || []).map(({ hubspot, jfQid, ...f }) => f) })),
  }));
  const { hubspotFormGuid, leadStatus, archetypeProperty, answersProperty, jotformFormId, resultEmail, ...settings } = schema.settings || {};
  const archetypes = (schema.archetypes || []).map(({ email, ...a }) => a);
  return { kind: 'quiz', title: schema.title, settings, archetypes, steps, programs: [], terms: [], lists: schema.lists || {} };
}

const SAFE_URL = /^(\/|https:\/\/)/i;

export function lintQuiz(schema) {
  const out = [];
  const err = (message) => out.push({ level: 'error', message });
  const warn = (message) => out.push({ level: 'warn', message });
  if (!schema || schema.kind !== 'quiz') { err('This is not a quiz.'); return out; }
  const arch = schema.archetypes || [];
  if (arch.length < 2) err('Add at least two results.');
  const keys = new Set();
  for (const a of arch) {
    if (!a.key || !/^[a-z0-9_-]+$/i.test(a.key)) err(`Result "${a.name || '?'}" needs a short key (letters, numbers, - or _).`);
    if (keys.has(a.key)) err(`Two results share the key "${a.key}".`);
    keys.add(a.key);
    if (!a.name) err('Every result needs a name.');
    if (!String(a.html || '').trim()) warn(`"${a.name || a.key}" has no result text.`);
    if (a.ctaUrl && !SAFE_URL.test(a.ctaUrl)) err(`"${a.name}": the button link must start with / or https://`);
    if (/<\s*script|javascript:/i.test(String(a.html || ''))) err(`"${a.name}" contains a script — remove it.`);
  }
  const quiz = stepFields(schema, 'quiz');
  if (!quiz.length) err('Add at least one question.');
  const reach = Object.fromEntries([...keys].map((k) => [k, 0]));
  for (const f of quiz) {
    if (!['radio', 'select', 'checkbox'].includes(f.type) && f.scores) warn(`"${f.label}" is scored but isn't a choice question.`);
    for (const [opt, ks] of Object.entries(f.scores || {})) {
      if (!(f.options || []).map(norm).includes(norm(opt))) warn(`"${f.label}": scoring refers to "${opt}", which is no longer an option.`);
      for (const k of ks) { if (!keys.has(k)) err(`"${f.label}": scoring refers to a result that doesn't exist ("${k}").`); else reach[k] += 1; }
    }
  }
  for (const [k, n] of Object.entries(reach)) if (!n) warn(`No answer scores for "${archetypeByKey(schema, k)?.name || k}" — nobody can get that result.`);
  for (const m of lintResultEmail(schema)) out.push(m);
  const contact = stepFields(schema, 'contact');
  if (!contact.find((f) => f.key === 'email' && f.type === 'email')) err('The details page needs an email field with the key "email".');
  for (const l of lintForm({ ...schema, programs: [], terms: [] })) {
    if (/program|travel date|term/i.test(l.message)) continue; // application-only checks
    out.push(l);
  }
  return out;
}

// ── result email ────────────────────────────────────────────────────────────
//
// Sent to the person who took the quiz, straight after they finish (pd-apply
// _lib/quiz-email.mjs). Written in the dashboard: one shared subject + body,
// and per result an optional subject and its own text. Plain text with
// placeholders; Enter = new line, a blank line = new paragraph, and each extra
// blank line adds a line of space; links become clickable.
//
//   {first_name}  their first name ("there" if we don't have one)
//   {result}      the result's name             {headline}  the result page heading
//   {result_text} the result's email text, or (if it has none) its result page text
//   {programs}    the programs picked for that result, as links
//   {button}      the result's button (e.g. Start your application)
//   {link}        the address that button goes to
//
// {result_text}, {programs} and {button} are blocks: put each on its own line.

export const RESULT_EMAIL_PLACEHOLDERS = ['first_name', 'result', 'headline', 'result_text', 'programs', 'button', 'link'];
const BLOCK_TOKENS = ['result_text', 'programs', 'button'];
export const EMAIL_LOGO = 'https://comms.pureexploration.nz/hs-fs/hubfs/PD-Logo-Colour-Stacked.png?width=560&upscale=true&name=PD-Logo-Colour-Stacked.png';
export const DEFAULT_RESULT_EMAIL = {
  on: false,
  subject: '{first_name}, your gap year quiz result: {result}',
  body: `Hi {first_name},

Thanks for taking the Pacific Discovery gap year quiz! Your result: {result}.

{result_text}

{programs}

{button}

Want to talk it through? Just reply to this email and one of our advisors will help you plan your gap year.

The Pacific Discovery team`,
};

/** The email settings with defaults filled in. */
export function resultEmailSettings(schema) {
  const e = schema?.settings?.resultEmail || {};
  return { on: !!e.on, subject: e.subject ?? DEFAULT_RESULT_EMAIL.subject, body: e.body ?? DEFAULT_RESULT_EMAIL.body };
}

const escE = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const LINK = 'color:#288195';
const P = 'margin:0 0 14px;font-size:15px;line-height:1.55;color:#2f2f2f';
const linkify = (escaped) => escaped.replace(/(https?:\/\/[^\s<]+[^\s<.,;:!?)\]'"])/g, `<a href="$1" style="${LINK}">$1</a>`);
const PROGRAMS_BLOCK = /\s*<div class="quiz-programs">([\s\S]*?<\/ul>)\s*<\/div>\s*/i;

/**
 * Plain text → paragraphs. A blank line starts a new paragraph; each EXTRA
 * blank line adds one line of space (gap = how many extra lines before it).
 */
function paragraphs(text) {
  const t = String(text || '').replace(/\r/g, '').replace(/[ \t]+$/gm, '').replace(/^\n+|\n+$/g, '');
  if (!t) return [];
  const parts = t.split(/(\n{2,})/);
  const out = [];
  for (let i = 0; i < parts.length; i += 2) out.push({ text: parts[i], gap: i ? parts[i - 1].length - 2 : 0 });
  return out;
}
const spacer = (n) => (n > 0 ? `<div style="height:${n * 22}px;line-height:${n * 22}px;font-size:1px">&nbsp;</div>` : '');
/** Plain text → email paragraphs. */
function textBlocks(text) {
  return paragraphs(text).map((p) => spacer(p.gap) + `<p style="${P}">${linkify(escE(p.text)).replace(/\n/g, '<br>')}</p>`).join('\n');
}

/**
 * Result page HTML → email-safe HTML: only simple tags, only http(s)/mailto
 * links, inline styles. Works without a DOM (runs on the server). Pure.
 */
export function emailSafeHtml(html) {
  const keep = { p: P, br: '', strong: '', b: '', em: '', i: '', u: '', ul: 'margin:0 0 14px;padding-left:22px;font-size:15px;line-height:1.55;color:#2f2f2f', ol: 'margin:0 0 14px;padding-left:22px;font-size:15px;line-height:1.55;color:#2f2f2f', li: 'margin:0 0 4px', h3: 'margin:18px 0 8px;font-size:17px;color:#212121', h4: 'margin:16px 0 6px;font-size:15px;color:#212121', a: LINK, span: '' };
  return String(html || '')
    .replace(/<(script|style|iframe|object|template)[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<\/?([a-z][a-z0-9]*)\b([^>]*)>/gi, (m, tag, attrs) => {
      const t = tag.toLowerCase();
      if (!(t in keep)) return '';
      if (m.startsWith('</')) return t === 'br' ? '' : `</${t}>`;
      if (t === 'br') return '<br>';
      if (t === 'a') {
        const h = /\bhref\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
        const href = h ? (h[2] ?? h[3] ?? h[4] ?? '').replace(/&amp;/g, '&') : '';
        return /^(https?:|mailto:)/i.test(href.trim()) ? `<a href="${escE(href.trim())}" style="${LINK}">` : '<a>';
      }
      return keep[t] ? `<${t} style="${keep[t]}">` : `<${t}>`;
    })
    .trim();
}
/** HTML → readable plain text (for the text part of the email). */
function htmlText(html) {
  return String(html || '')
    .replace(/<a\b[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (m, h, t) => { const label = t.replace(/<[^>]+>/g, '').trim(); return label && label !== h ? `${label} (${h.replace(/&amp;/g, '&')})` : h.replace(/&amp;/g, '&'); })
    .replace(/<li[^>]*>/gi, '• ').replace(/<\/(p|li|h3|h4|ul|ol)>/gi, '\n').replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
    .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** Where the result's button goes, as a full address with email tracking tags. */
export function resultButtonUrl(a, site) {
  const raw = String(a?.ctaUrl || '/').trim();
  const base = String(site || 'https://apply.pacificdiscovery.org').replace(/\/+$/, '');
  let u;
  try { u = new URL(raw.startsWith('/') ? base + raw : raw); } catch { u = new URL(`${base}/`); }
  if (!/^https?:$/.test(u.protocol)) u = new URL(`${base}/`);
  for (const [k, v] of [['utm_source', 'quiz-result-email'], ['utm_medium', 'email'], ['utm_campaign', 'gap-year-quiz']]) if (!u.searchParams.has(k)) u.searchParams.set(k, v);
  return u.toString();
}

function buttonHtml(label, href) {
  return `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:8px 0 18px"><tr><td style="background:#288195;border-radius:999px"><a href="${escE(href)}" style="display:inline-block;padding:13px 26px;color:#ffffff;text-decoration:none;font-weight:bold;font-size:15px;font-family:Arial,Helvetica,sans-serif">${escE(label)} &rarr;</a></td></tr></table>`;
}

/** Problems with the email settings, as lint messages. Pure. */
export function lintResultEmail(schema) {
  const out = [];
  const e = resultEmailSettings(schema);
  const check = (where, text) => {
    const bad = [...new Set([...String(text || '').matchAll(/\{(\w+)\}/g)].map((m) => m[1]).filter((k) => !RESULT_EMAIL_PLACEHOLDERS.includes(k)))];
    if (bad.length) out.push({ level: 'error', message: `${where}: unknown placeholder {${bad.join('}, {')}}. You can use {${RESULT_EMAIL_PLACEHOLDERS.join('}, {')}}.` });
  };
  check('Result email subject', e.subject);
  check('Result email', e.body);
  for (const a of schema?.archetypes || []) {
    check(`"${a.name || a.key}" email subject`, a.email?.subject);
    const t = String(a.email?.text || '');
    check(`"${a.name || a.key}" email text`, t);
    if (/\{(result_text|button|programs)\}/.test(t)) out.push({ level: 'error', message: `"${a.name || a.key}" email text can't contain {result_text}, {programs} or {button} — those go in the shared email.` });
  }
  if (e.on) {
    if (!String(e.subject).trim()) out.push({ level: 'error', message: 'The result email needs a subject (or turn it off).' });
    if (!String(e.body).trim()) out.push({ level: 'error', message: 'The result email is empty (or turn it off).' });
    else if (!/\{result_text\}/.test(e.body)) out.push({ level: 'warn', message: 'The result email has no {result_text}, so it won\'t change with the result.' });
    for (const tok of BLOCK_TOKENS) {
      if (String(e.body).split(/\n{2,}/).some((p) => p.includes(`{${tok}}`) && p.trim() !== `{${tok}}`)) out.push({ level: 'warn', message: `In the result email, put {${tok}} on a line of its own.` });
    }
  }
  return out;
}

/**
 * One person's result email: { subject, text, html }, or null if there's no
 * such result. `site` = the apply site (for the button), `logo` = logo URL.
 * Used by pd-apply to send and by the dashboard to preview. Pure.
 */
export function renderResultEmail(schema, archetypeKey, { firstName = '', site = '', logo = EMAIL_LOGO } = {}) {
  const a = archetypeByKey(schema, archetypeKey);
  if (!a) return null;
  const e = resultEmailSettings(schema);
  const first = String(firstName || '').trim() || 'there';
  const href = resultButtonUrl(a, site);
  const label = a.ctaLabel || 'Start your application';
  const own = String(a.email?.text || '').trim();
  const pageHtml = String(a.html || '');
  const block = PROGRAMS_BLOCK.exec(pageHtml);
  const pageBody = pageHtml.replace(PROGRAMS_BLOCK, '').trim();
  const inline = { first_name: first, result: a.name || '', headline: a.headline || a.name || '', link: href };
  const fillText = (t) => String(t || '').replace(/\{(\w+)\}/g, (m, k) => (k in inline ? inline[k] : m));

  const resultHtml = own ? textBlocks(fillText(own)) : emailSafeHtml(pageBody);
  const resultText = own ? fillText(own) : htmlText(resultHtml);
  const programsHtml = block ? emailSafeHtml(block[1]) : '';
  const programsText = programsHtml ? htmlText(programsHtml) : '';
  const blocks = {
    result_text: { html: resultHtml, text: resultText },
    programs: { html: programsHtml, text: programsText },
    button: { html: buttonHtml(label, href), text: `${label}: ${href}` },
  };

  const subject = fillText(String(a.email?.subject || '').trim() || e.subject).replace(/\s+/g, ' ').trim();
  const htmlParts = []; const textParts = [];
  for (const { text: p, gap } of paragraphs(e.body)) {
    const only = /^\s*\{(result_text|programs|button)\}\s*$/.exec(p);
    let html; let text;
    if (only) ({ html, text } = blocks[only[1]]);
    else {
      // A block token mixed into a sentence: drop in its text.
      text = fillText(p).replace(/\{(result_text|programs|button)\}/g, (m, k) => blocks[k].text).replace(/^\n+|\n+$/g, '');
      html = text.trim() ? `<p style="${P}">${linkify(escE(text)).replace(/\n/g, '<br>')}</p>` : '';
    }
    if (html) htmlParts.push(spacer(gap) + html);
    if (text) textParts.push('\n'.repeat(Math.max(0, gap)) + text);
  }
  const html = `<!doctype html><html><body style="margin:0;padding:0;background:#f4f6f7">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f6f7"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:620px;background:#ffffff;border:1px solid #e1e6e8;border-radius:12px;font-family:Arial,Helvetica,sans-serif">
  <tr><td align="center" style="padding:26px 28px 18px;border-bottom:4px solid #288195;border-radius:12px 12px 0 0">${logo ? `<img src="${escE(logo)}" width="220" alt="Pacific Discovery" style="display:block;width:220px;max-width:70%;height:auto;border:0">` : '<strong style="font-size:20px;color:#288195">Pacific Discovery</strong>'}</td></tr>
  <tr><td style="padding:26px 28px 12px">
    <p style="margin:0 0 6px;font-size:13px;font-weight:bold;color:#4f7f22;text-transform:uppercase;letter-spacing:.04em">Your quiz result</p>
    <h1 style="margin:0 0 18px;font-family:Georgia,'Times New Roman',serif;font-weight:normal;font-size:28px;line-height:1.2;color:#212121">${escE(inline.headline)}</h1>
    ${htmlParts.join('\n    ')}
  </td></tr>
</table>
<p style="font-family:Arial,Helvetica,sans-serif;font-size:11px;color:#8a9296;margin:14px 0 0">Pacific Discovery · EDA Group Limited · <a href="https://www.pacificdiscovery.org" style="color:#8a9296">pacificdiscovery.org</a><br>You're getting this because you took our gap year quiz.</p>
</td></tr></table></body></html>`;
  const text = `${textParts.join('\n\n')}\n\n—\nPacific Discovery · pacificdiscovery.org\nYou're getting this because you took our gap year quiz.`;
  return { subject, text, html };
}
