// terms-kit.mjs — the Program Terms & Conditions document format.
//
// Pure functions, no DOM. Used by:
//   - pd-apply functions     /api/terms, the applicant emails
//   - pd-apply/public        /terms page and terms-embed.js (website)
//   - pd-dashboard/apply-form  pinned copy for the Terms tab preview
//                              (keep in step with pd-apply/public/terms-kit.mjs)
//
// The document is plain text with a small Markdown subset, so admissions can
// edit it without HTML and it renders the same everywhere:
//   # Heading            ## Sub-heading        ### Minor heading
//   1. numbered item     - bullet item
//   **bold**  *italic*   [link text](https://…)
//   blank line = new paragraph
// Everything else is escaped. Only http(s) and mailto links are kept.

export const TERMS_DOC_ID = 'program-terms';

export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function inline(text) {
  let s = esc(text);
  // links first, so * inside URLs is left alone
  s = s.replace(/\[([^\]]+)\]\(((?:https?:\/\/|mailto:)[^\s)]+)\)/g, (_, t, u) => `<a href="${u}" target="_blank" rel="noopener">${t}</a>`);
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>');
  return s;
}

/** Markdown subset → { blocks } (the parsed structure). */
export function parseTerms(md) {
  const lines = String(md ?? '').replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  let para = [];
  let list = null;
  const flushPara = () => { if (para.length) { blocks.push({ type: 'p', text: para.join(' ') }); para = []; } };
  const flushList = () => { if (list) { blocks.push(list); list = null; } };
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) { flushPara(); flushList(); continue; }
    const h = /^(#{1,3})\s+(.*)$/.exec(line);
    if (h) { flushPara(); flushList(); blocks.push({ type: `h${h[1].length}`, text: h[2] }); continue; }
    const ol = /^(\d+)[.)]\s+(.*)$/.exec(line);
    const ul = /^[-*•]\s+(.*)$/.exec(line);
    if (ol || ul) {
      flushPara();
      const type = ol ? 'ol' : 'ul';
      if (!list || list.type !== type) { flushList(); list = { type, items: [], start: ol ? Number(ol[1]) : undefined }; }
      list.items.push(ol ? ol[2] : ul[1]);
      continue;
    }
    if (list) {
      // a continuation line belongs to the last list item
      list.items[list.items.length - 1] += ` ${line}`;
      continue;
    }
    para.push(line);
  }
  flushPara(); flushList();
  return blocks;
}

/** Safe HTML for web pages (no styles — the page styles it). */
export function termsToHtml(md) {
  return parseTerms(md).map((b) => {
    if (b.type === 'p') return `<p>${inline(b.text)}</p>`;
    if (b.type === 'ol' || b.type === 'ul') {
      const start = b.type === 'ol' && b.start && b.start !== 1 ? ` start="${b.start}"` : '';
      return `<${b.type}${start}>${b.items.map((i) => `<li>${inline(i)}</li>`).join('')}</${b.type}>`;
    }
    return `<${b.type}>${inline(b.text)}</${b.type}>`;
  }).join('\n');
}

/**
 * HTML for emails: inline styles only (mail clients drop <style>).
 * `size` is the body font size — 13 for the terms, 15 for a message.
 */
/** A bulletproof email button (table-based, so Outlook draws it). */
export function emailButton(text, href, { secondary = false } = {}) {
  const bg = secondary ? '#ffffff' : '#288195';
  const fg = secondary ? '#288195' : '#ffffff';
  return `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:6px 0 18px"><tr><td style="border-radius:8px;background:${bg};border:2px solid #288195">`
    + `<a href="${esc(href)}" target="_blank" rel="noopener" style="display:inline-block;padding:12px 24px;font-family:Arial,Helvetica,sans-serif;font-size:15px;font-weight:bold;color:${fg};text-decoration:none;border-radius:8px">${esc(text)}</a>`
    + '</td></tr></table>';
}

const LONE_LINK = /^\[([^\]]+)\]\(((?:https?:\/\/|mailto:)[^\s)]+)\)$/;

export function termsToEmailHtml(md, { size = 13, buttons = false } = {}) {
  const st = {
    h1: `font-size:${size + 4}px;margin:20px 0 8px;color:#2f2f2f`,
    h2: `font-size:${size + 2}px;margin:18px 0 6px;color:#2f2f2f`,
    h3: `font-size:${size + 1}px;margin:14px 0 4px;color:#2f2f2f`,
    p: `font-size:${size}px;line-height:1.55;margin:0 0 12px;color:#3a3a3a`,
    list: `font-size:${size}px;line-height:1.55;margin:0 0 12px;padding-left:20px;color:#3a3a3a`,
  };
  return parseTerms(md).map((b) => {
    // A link on its own line becomes a button (in messages, not the terms).
    const lone = buttons && b.type === 'p' ? LONE_LINK.exec(b.text.trim()) : null;
    if (lone) return emailButton(lone[1], lone[2]);
    if (b.type === 'p') return `<p style="${st.p}">${inline(b.text)}</p>`;
    if (b.type === 'ol' || b.type === 'ul') return `<${b.type} style="${st.list}">${b.items.map((i) => `<li style="margin:0 0 4px">${inline(i)}</li>`).join('')}</${b.type}>`;
    return `<${b.type} style="${st[b.type]}">${inline(b.text)}</${b.type}>`;
  }).join('\n');
}

/** Plain text (email text part). */
export function termsToText(md) {
  return parseTerms(md).map((b) => {
    const strip = (t) => String(t).replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1 ($2)').replace(/\*\*?([^*]+)\*\*?/g, '$1');
    if (b.type === 'ol') return b.items.map((i, n) => `${(b.start || 1) + n}. ${strip(i)}`).join('\n');
    if (b.type === 'ul') return b.items.map((i) => `- ${strip(i)}`).join('\n');
    if (b.type === 'h1' || b.type === 'h2') return strip(b.text).toUpperCase();
    return strip(b.text);
  }).join('\n\n');
}

/**
 * Fill {placeholders} in an editable message. Unknown placeholders are left as
 * they are so a typo is visible in the test email rather than silently blank.
 */
export function fillTemplate(tpl, vars) {
  return String(tpl ?? '').replace(/\{(\w+)\}/g, (m, k) => (vars[k] !== undefined && vars[k] !== null ? String(vars[k]) : m));
}

/**
 * Website HTML → this format. Used once, to import the existing terms page.
 * Deliberately simple: headings, paragraphs, list items, bold, links.
 */
export function htmlToTerms(html) {
  let s = String(html ?? '');
  s = s.replace(/<(script|style|noscript|svg|header|footer|nav)[\s\S]*?<\/\1>/gi, '');
  s = s.replace(/<a\s[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_, u, t) => (/^(https?:|mailto:)/i.test(u) ? `[${t.replace(/<[^>]+>/g, '').trim()}](${u})` : t));
  s = s.replace(/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_, __, t) => { const x = t.replace(/<[^>]+>/g, '').trim(); return x ? `**${x}**` : ''; });
  s = s.replace(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi, '\n\n# $1\n\n');
  s = s.replace(/<h2\b[^>]*>([\s\S]*?)<\/h2>/gi, '\n\n## $1\n\n');
  s = s.replace(/<h[3-6]\b[^>]*>([\s\S]*?)<\/h[3-6]>/gi, '\n\n### $1\n\n');
  s = s.replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, '\n- $1');
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<\/(p|div|ul|ol|section|article|table|tr)>/gi, '\n\n');
  s = s.replace(/<[^>]+>/g, '');
  s = s.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;|&rsquo;|&lsquo;/g, "'").replace(/&ldquo;|&rdquo;/g, '"')
    .replace(/&ndash;/g, '–').replace(/&mdash;/g, '—').replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
  s = s.split('\n').map((l) => l.replace(/[ \t]+/g, ' ').trim()).join('\n');
  s = s.replace(/^(#{1,3}) \*\*(.*)\*\*$/gm, '$1 $2').replace(/^- \s*$/gm, '');
  return s.replace(/\n{3,}/g, '\n\n').trim();
}

// ── editable messages: defaults ────────────────────────────────────────────
// Stored in the published form schema under settings.texts / settings.emails
// (Apply Form → Fee, interview & text). Empty = use these.

export const DEFAULT_FEE_POLICY =
  'Your {fee} application fee is refunded in full if your application isn\'t accepted. Otherwise it is non-refundable. It counts toward your total tuition.';

export const DEFAULT_EMAILS = {
  feeConfirmation: {
    subject: 'Application received — {program}',
    body: [
      'Hi {firstName},',
      '',
      'Thank you for applying to **{program}** ({term}). We\'ve received your application fee of {fee}.',
      '',
      '{interviewButton}',
      '',
      '**What happens next**',
      '',
      '- {interview}',
      '- Our admissions team will review your application.',
      '- If you\'re accepted, we\'ll email you a link to confirm your place and choose how you\'d like to pay.',
      '',
      'Your application fee counts toward your total tuition. It is refunded in full if your application isn\'t accepted; otherwise it is non-refundable.',
      '',
      'Payment: {total} on {date} (reference {reference})',
      '',
      'Pacific Discovery Admissions',
    ].join('\n'),
  },
};

// Application fee not paid: sent 1, 4, 10 and 21 days after the full
// application is in (see netlify/functions/_lib/reminders.mjs). {link} is a
// personal "continue your application" link; {nextStep} says what's left.
const SIGN_OFF = ['', 'Pacific Discovery Admissions'];
DEFAULT_EMAILS.feeReminder1 = {
  subject: 'Your Pacific Discovery application is almost done',
  body: [
    'Hi {firstName},',
    '',
    'Thanks for completing your application for **{program}** ({term}). There\'s one step left: {nextStep}',
    '',
    '[Finish my application]({link})',
    '',
    'Your {fee} application fee counts toward your tuition, and it\'s refunded in full if your application isn\'t accepted.',
    ...SIGN_OFF,
  ].join('\n'),
};
DEFAULT_EMAILS.feeReminder2 = {
  subject: 'Still thinking about {program}?',
  body: [
    'Hi {firstName},',
    '',
    'Your application for **{program}** ({term}) is waiting for you. To finish it: {nextStep}',
    '',
    '[Finish my application]({link})',
    '',
    'Places on each program are limited, and we review applications in the order we receive them.',
    '',
    'If anything is holding you back — dates, cost, or questions about the program — book a call with an admissions advisor below, or reply to this email.',
    '',
    'Pacific Discovery Admissions',
  ].join('\n'),
};
DEFAULT_EMAILS.feeReminder3 = {
  subject: 'Checking in about your application',
  body: [
    'Hi {firstName},',
    '',
    'I wanted to check in personally about your application for **{program}** ({term}). We\'d love to see it through, and it only takes a few minutes to finish: {nextStep}',
    '',
    '[Finish my application]({link})',
    '',
    'If you\'d like to talk anything through first, book a time with one of our admissions advisors using the button below.',
    '',
    'Pacific Discovery Admissions',
  ].join('\n'),
};
DEFAULT_EMAILS.feeReminder4 = {
  subject: 'Should we keep your application open?',
  body: [
    'Hi {firstName},',
    '',
    'We haven\'t received the application fee for your **{program}** ({term}) application yet, so we\'ll close your application on {closeDate} unless we hear from you.',
    '',
    'If you\'d still like to join us, you can finish here:',
    '',
    '[Finish my application]({link})',
    '',
    'If your plans have changed, no problem at all — reply and let us know, and we\'ll stop these reminders.',
    '',
    'Pacific Discovery Admissions',
  ].join('\n'),
};

// Started (step 1) but never sent the full application: sent 4 hours, 2, 5
// and 10 days after starting (see netlify/functions/_lib/start-reminders.mjs).
// {startLine} and {planLine} are built from the departure's real start date
// (HubSpot program record) and are empty when it isn't known, so nothing here
// promises a date or a deadline that isn't true.
DEFAULT_EMAILS.startReminder1 = {
  subject: 'Your {program} application is saved — about 10 minutes to finish',
  body: [
    'Hi {firstName},',
    '',
    'You\'ve started your application for **{program}** ({term}) — nice work. Everything you entered is saved.',
    '',
    'The next part is the full application, which takes most people 10–15 minutes. After that you book a short interview with our admissions team.',
    '',
    '[Finish my application]({link})',
    '',
    '{startLine}',
    ...SIGN_OFF,
  ].join('\n'),
};
DEFAULT_EMAILS.startReminder2 = {
  subject: '{program} {term}: places are limited',
  body: [
    'Hi {firstName},',
    '',
    'Your **{program}** ({term}) application is still waiting for you.',
    '',
    'Our groups are small, so places on each departure are limited — and we review completed applications in the order they come in. Finishing now keeps you in line for a place.',
    '',
    '{planLine}',
    '',
    '[Finish my application]({link})',
    ...SIGN_OFF,
  ].join('\n'),
};
DEFAULT_EMAILS.startReminder3 = {
  subject: 'Don\'t miss your place on {program}',
  body: [
    'Hi {firstName},',
    '',
    '{startLine}',
    '',
    'Students who finish their application earlier get the most choice — of payment options, and of time to prepare for the trip.',
    '',
    '{planLine}',
    '',
    '[Finish my application]({link})',
    '',
    'If something is holding you back — cost, dates, or questions about the program — book a call with an advisor below, or just reply to this email.',
    ...SIGN_OFF,
  ].join('\n'),
};
DEFAULT_EMAILS.startReminder4 = {
  subject: 'We\'ll close your {program} application on {closeDate}',
  body: [
    'Hi {firstName},',
    '',
    'We haven\'t received your full application for **{program}** ({term}), so we\'ll close it on **{closeDate}** unless you finish it before then.',
    '',
    '[Finish my application]({link})',
    '',
    'If your plans have changed, no problem — reply and let us know and we\'ll stop these emails.',
    ...SIGN_OFF,
  ].join('\n'),
};

// Admissions decided not to offer a place (dashboard → Applications → Decline).
DEFAULT_EMAILS.declined = {
  subject: 'Your Pacific Discovery application',
  body: [
    'Hi {firstName},',
    '',
    'Thank you for applying to **{program}** ({term}), and for the time you spent on your application and interview.',
    '',
    'After careful consideration, we\'re not able to offer you a place on this program.',
    '',
    '{message}',
    '',
    '{refund}',
    '',
    'We really appreciate your interest in Pacific Discovery and wish you all the best with your plans.',
    '',
    'Pacific Discovery Admissions',
  ].join('\n'),
};

// Accepted (dashboard → Accept): the personal link to confirm their place.
DEFAULT_EMAILS.accepted = {
  subject: 'Congratulations — you\'re accepted to {program}!',
  body: [
    'Hi {firstName},',
    '',
    'Congratulations! We\'re delighted to offer you a place on **{program}** ({term}), starting {startDate}.',
    '',
    '{message}',
    '',
    'To confirm your place, use the button below. {howToPay}',
    '',
    '[Confirm my place]({link})',
    '',
    'Your application fee and deposit both count toward your total tuition of {tuition}.',
    '',
    '{flights}',
    '',
    '{insurance}',
    '',
    'Pacific Discovery Admissions',
  ].join('\n'),
};

// Deposit paid: place confirmed, the payment plan, and the student portal.
DEFAULT_EMAILS.enrolled = {
  subject: 'Your place is confirmed — {program}',
  body: [
    'Hi {firstName},',
    '',
    'Your place on **{program}** ({term}) is confirmed — we\'ve received your payment of {paidToday}. We can\'t wait to have you with us!',
    '',
    '**Your payment plan: {planName}**',
    '',
    '{schedule}',
    '',
    '{scheduleNote}',
    '',
    '**Your student portal**',
    '',
    'Pre-departure information, forms and your payments all live in the student portal. Sign in with {email} — the first time, choose "Forgot password" to set one.',
    '',
    '[Open the student portal]({portalUrl})',
    '',
    'Pacific Discovery Admissions',
  ].join('\n'),
};

// Accepted but the deposit isn't paid yet (in the days before the plan discounts end).
DEFAULT_EMAILS.depositReminder = {
  subject: 'Reminder: confirm your place on {program}',
  body: [
    'Hi {firstName},',
    '',
    'Just a reminder to confirm your place on **{program}** ({term}): choose how you\'d like to pay and pay your {deposit} deposit.',
    '',
    '{savingsLine}',
    '',
    '[Confirm my place]({link})',
    '',
    'Pacific Discovery Admissions',
  ].join('\n'),
};

// 3 days before an automatic instalment.
DEFAULT_EMAILS.paymentUpcoming = {
  subject: 'Your next payment for {program}',
  body: [
    'Hi {firstName},',
    '',
    'This is a heads-up that your next tuition payment of **{amount}** for {program} will be charged to your {method} on **{date}**.',
    '',
    '{balanceLine}',
    '',
    'If you\'d like to use a different card or bank account, you can change it here before then:',
    '',
    '[Update my payment method]({link})',
    '',
    'Pacific Discovery Admissions',
  ].join('\n'),
};

// An instalment (automatic or paid from the page) went through.
DEFAULT_EMAILS.paymentReceived = {
  subject: 'Payment received — {program}',
  body: [
    'Hi {firstName},',
    '',
    'Thank you — we\'ve received your payment of **{amount}** for {program} ({term}).',
    '',
    '{balanceLine}',
    '',
    '[View my payments]({link})',
    '',
    'Pacific Discovery Admissions',
  ].join('\n'),
};

// An automatic instalment didn't go through.
DEFAULT_EMAILS.paymentFailed = {
  subject: 'Action needed: your payment for {program}',
  body: [
    'Hi {firstName},',
    '',
    'Your tuition payment of **{amount}** due {date} didn\'t go through ({reason}).',
    '',
    '{nextStep}',
    '',
    '[Pay or update my payment method]({link})',
    '',
    'Pacific Discovery Admissions',
  ].join('\n'),
};

// "Deposit now, balance later": the balance they pay themselves.
DEFAULT_EMAILS.balanceReminder = {
  subject: 'Your tuition balance for {program} is due {date}',
  body: [
    'Hi {firstName},',
    '',
    'Your remaining tuition of **{amount}** for {program} ({term}) is due by **{date}**. You can pay by card or bank account:',
    '',
    '{savingLine}',
    '',
    '[Pay my balance]({link})',
    '',
    '{wireDetails}',
    '',
    'Pacific Discovery Admissions',
  ].join('\n'),
};

// Admissions marked the deposit paid (bank transfer etc.): choose how to pay the rest.
DEFAULT_EMAILS.choosePlan = {
  subject: 'Your place is held — choose how to pay the rest of your tuition',
  body: [
    'Hi {firstName},',
    '',
    'Thank you — we\'ve received your {deposit} deposit, so your place on **{program}** ({term}) is held.',
    '',
    'Please choose how you\'d like to pay the rest of your tuition — monthly, in instalments or in full:',
    '',
    '[Choose my payment plan]({link})',
    '',
    'Pacific Discovery Admissions',
  ].join('\n'),
};

// Plan savings end soon (14 and 3 days before) — accepted, no plan chosen yet.
DEFAULT_EMAILS.savingsEnding = {
  subject: 'Your savings on {program} end {until}',
  body: [
    'Hi {firstName},',
    '',
    'A quick heads-up: when you confirm your place on **{program}** ({term}), you can {savings}.',
    '',
    'These savings are only available until **{until}** — after that, the full price applies.',
    '',
    '[Choose my payment plan]({link})',
    '',
    'Pacific Discovery Admissions',
  ].join('\n'),
};

// Plan savings end soon — on "balance later": pay the balance by then and save.
DEFAULT_EMAILS.payOffEnding = {
  subject: 'Last chance to save {saving} on {program}',
  body: [
    'Hi {firstName},',
    '',
    'You still have **{rest}** of tuition left to pay for **{program}** ({term}). If you pay it by **{until}**, we\'ll take **{saving}** off — you\'d pay {payNow} instead.',
    '',
    'After {until} the saving ends and the full balance applies.',
    '',
    '[Pay the rest and save {saving}]({link})',
    '',
    '{wireDetails}',
    '',
    'Pacific Discovery Admissions',
  ].join('\n'),
};

// Bank transfer (wire): the family chose to pay by bank transfer on the acceptance page.
DEFAULT_EMAILS.wireInstructions = {
  subject: 'Bank transfer details for {program}',
  body: [
    'Hi {firstName},',
    '',
    'Thanks for letting us know you\'ll pay by bank transfer. Please send **{amount}** (USD) to the account below, with **{reference}** as the payment reference:',
    '',
    '{details}',
    '',
    '{wireNote}',
    '',
    'Once your transfer arrives we\'ll confirm your place by email — bank transfers can take a few business days, so there\'s no need to worry if it isn\'t instant.',
    '',
    '[View my acceptance]({link})',
    '',
    'Pacific Discovery Admissions',
  ].join('\n'),
};

// Admissions changed the price on the HubSpot deal after the deposit: the remaining payments follow it.
DEFAULT_EMAILS.scheduleUpdated = {
  subject: 'Your payment schedule for {program} has been updated',
  body: [
    'Hi {firstName},',
    '',
    'The tuition for **{program}** ({term}) has been updated from {from} to **{to}**, so your remaining payments have changed:',
    '',
    '{schedule}',
    '',
    '{balanceLine}',
    '',
    '{changeNote}',
    '',
    '[View my payments]({link})',
    '',
    'Pacific Discovery Admissions',
  ].join('\n'),
};

// 5 days after the deposit: travel insurance, before the Cancel For Any Reason window closes.
DEFAULT_EMAILS.insuranceReminder = {
  subject: 'Travel insurance for {program} — Cancel For Any Reason window closes {cfarBy}',
  body: [
    'Hi {firstName},',
    '',
    'Now that your place on **{program}** ({term}) is confirmed, a quick reminder about travel insurance.',
    '',
    '{insurance}',
    '',
    'Pacific Discovery Admissions',
  ].join('\n'),
};

/** The placeholders each message understands, for the dashboard help text. */
const REMINDER_PLACEHOLDERS = ['firstName', 'program', 'term', 'fee', 'nextStep', 'link', 'closeDate'];
const START_REMINDER_PLACEHOLDERS = ['firstName', 'program', 'term', 'link', 'startLine', 'planLine', 'closeDate'];
export const EMAIL_PLACEHOLDERS = {
  feeConfirmation: ['firstName', 'studentName', 'program', 'term', 'fee', 'total', 'date', 'reference', 'interview', 'interviewButton', 'termsUrl'],
  feeReminder1: REMINDER_PLACEHOLDERS,
  feeReminder2: REMINDER_PLACEHOLDERS,
  feeReminder3: REMINDER_PLACEHOLDERS,
  feeReminder4: REMINDER_PLACEHOLDERS,
  startReminder1: START_REMINDER_PLACEHOLDERS,
  startReminder2: START_REMINDER_PLACEHOLDERS,
  startReminder3: START_REMINDER_PLACEHOLDERS,
  startReminder4: START_REMINDER_PLACEHOLDERS,
  declined: ['firstName', 'program', 'term', 'message', 'refund'],
  accepted: ['firstName', 'program', 'term', 'startDate', 'holdUntil', 'howToPay', 'deposit', 'tuition', 'message', 'flights', 'insurance', 'link'],
  insuranceReminder: ['firstName', 'program', 'term', 'insurance', 'cfarBy', 'link'],
  enrolled: ['firstName', 'program', 'term', 'paidToday', 'planName', 'schedule', 'scheduleNote', 'email', 'portalUrl'],
  depositReminder: ['firstName', 'program', 'term', 'holdUntil', 'deposit', 'savingsLine', 'link'],
  paymentUpcoming: ['firstName', 'program', 'term', 'amount', 'method', 'date', 'balanceLine', 'link'],
  paymentReceived: ['firstName', 'program', 'term', 'amount', 'balanceLine', 'link'],
  paymentFailed: ['firstName', 'program', 'term', 'amount', 'date', 'reason', 'nextStep', 'link'],
  balanceReminder: ['firstName', 'program', 'term', 'amount', 'date', 'savingLine', 'wireDetails', 'link'],
  choosePlan: ['firstName', 'program', 'term', 'deposit', 'link'],
  savingsEnding: ['firstName', 'program', 'term', 'savings', 'until', 'link'],
  payOffEnding: ['firstName', 'program', 'term', 'saving', 'rest', 'payNow', 'until', 'wireDetails', 'link'],
  scheduleUpdated: ['firstName', 'program', 'term', 'from', 'to', 'schedule', 'balanceLine', 'changeNote', 'link'],
  wireInstructions: ['firstName', 'program', 'term', 'amount', 'reference', 'details', 'wireNote', 'holdUntil', 'link'],
};

// ── bank transfer (wire) ───────────────────────────────────────────────────
// One "Label: value" per line; shown as a table on the acceptance page and a
// list in the email. Editable in the dashboard (Acceptance & deposit).
export const DEFAULT_WIRE_DETAILS = [
  'Account name: PACIFIC DISCOVERY LIMITED',
  'Account number: 216617201640',
  'Routing number (wire and ACH): 101019628',
  'Account type: Checking',
  'Bank: Wise US Inc, 108 W 13th St, Wilmington, DE 19801, United States',
  'SWIFT/BIC (from outside the US): TRWIUS35XXX',
].join('\n');
export const DEFAULT_WIRE_NOTE = 'From a US bank, send a domestic wire or ACH transfer using the routing number. From outside the US, send an international SWIFT transfer in US dollars, and ask your bank to cover the transfer fees so the full amount arrives.';

// ── flights (acceptance email) ─────────────────────────────────────────────
export const DEFAULT_FLIGHTS_NOTE = '**Please don\'t book any flights yet.** Our admissions team will send you the arrival time and meeting details for your program — only book once you have that information and admissions has approved your flights.';
/** The flights note for the acceptance email (dashboard: Acceptance & deposit → Flights note; empty uses the default). */
export function flightsNote(schema) {
  const s = schema?.settings?.acceptance || {};
  if (s.flightsNoteEnabled === false) return '';
  return String(s.flightsNote || '').trim() || DEFAULT_FLIGHTS_NOTE;
}

// ── travel insurance (acceptance email + 5 days after the deposit) ─────────
// World Nomads affiliate rules: no plan recommendations, no coverage claims
// about their products, approved copy only in referral emails, and a clear
// disclosure. Pacific Discovery's own requirement is stated as our policy.
export const DEFAULT_INSURANCE = {
  url: 'https://www.kqzyfj.com/click-101918016-17344096',
  requirement: 'Pacific Discovery requires every student to have travel insurance for their program, with at least $250,000 emergency medical and $700,000 emergency evacuation cover, including the activities on your program.',
  travelDays: 'Make sure your policy covers your whole trip — from the day you leave home to the day you get back, including your travel days on each side of the program{dates}.',
  partner: 'One option is World Nomads — you can get a quote and read exactly what each plan covers on their website.',
  linkLabel: 'Get a World Nomads quote',
  disclosure: 'Pacific Discovery is a World Nomads affiliate and may receive a fee if you buy a policy through this link. We aren\'t licensed to give insurance advice — please read the policy wording to check it suits you.',
};
/** Lives outside the US (the Country on their application). No country → treated as US. */
export function isInternationalCountry(country) {
  const c = String(country || '').trim();
  return !!c && !/^(united states( of america)?|usa?|u\.s\.a?\.?)$/i.test(c);
}
export const isInternationalApp = (app) => isInternationalCountry(app?.answers?.homeCountry || app?.answers?.homeAddress?.country);

/** { enabled, url, requirement, partner, linkLabel, disclosure } from the dashboard (Acceptance & deposit → Travel insurance). */
export function insuranceSettings(schema) {
  const s = schema?.settings?.insurance || {};
  const pick = (k) => String(s[k] || '').trim() || DEFAULT_INSURANCE[k];
  return { enabled: s.enabled !== false, url: pick('url'), requirement: pick('requirement'), travelDays: pick('travelDays'), partner: pick('partner'), linkLabel: pick('linkLabel'), disclosure: pick('disclosure') };
}

/** The affiliate link with CJ's `sid` sub-tracking tag (shows which email a sale came from in CJ reports). */
export function affiliateLink(url, sid = '') {
  if (!sid) return url;
  try {
    const u = new URL(url);
    u.searchParams.set('sid', sid);
    return u.toString();
  } catch { return url; }
}

/**
 * The travel insurance section for a family email (markdown), or "" when off.
 *   cfarBy  the date 7 days after their deposit, if known (day-5 email)
 *   sid     CJ sub-tracking tag for the link: "acceptance" / "day5"
 */
export function insuranceBlock(schema, { cfarBy = '', sid = '', start = '', end = '' } = {}) {
  const s = insuranceSettings(schema);
  if (!s.enabled) return '';
  // "{dates}" → " (the program runs September 9 – December 10, 2027)" when the dates are known.
  const fmt = (d) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
  const dates = /^\d{4}-\d{2}-\d{2}$/.test(start) && /^\d{4}-\d{2}-\d{2}$/.test(end) ? ` (the program itself runs ${fmt(start)} – ${fmt(end)})` : '';
  return [
    '**Travel insurance**',
    '',
    s.requirement,
    '',
    s.travelDays.replace('{dates}', dates),
    '',
    cfarBy
      ? `**Cancel For Any Reason (CFAR):** if you want this kind of cover, many policies only offer it within a short window after your first trip payment — often 7 days, which for you is **${cfarBy}**. After that it usually can't be added.`
      : '**Cancel For Any Reason (CFAR):** if you want this kind of cover, many policies only offer it within a short window after your first trip payment — often just 7 days — so it\'s worth arranging your insurance soon after paying your deposit.',
    '',
    s.partner,
    '',
    `[${s.linkLabel}](${affiliateLink(s.url, sid)})`,
    '',
    `*${s.disclosure}*`,
  ].join('\n');
}

/** { lines: [[label, value]], note } or null when switched off in the dashboard. */
export function wireDetails(schema) {
  const w = schema?.settings?.wire || {};
  if (w.enabled === false) return null;
  const text = String(w.details || '').trim() || DEFAULT_WIRE_DETAILS;
  const lines = text.split(/\n+/).map((l) => l.trim()).filter(Boolean).map((l) => {
    const i = l.indexOf(':');
    return i > 0 ? [l.slice(0, i).trim(), l.slice(i + 1).trim()] : ['', l];
  });
  if (!lines.length) return null;
  return { lines, note: String(w.note || '').trim() || DEFAULT_WIRE_NOTE };
}

/** How long an accepted applicant's place is held for the deposit (days). */
export function holdDays(schema) {
  const n = Number(schema?.settings?.acceptance?.holdDays);
  return Number.isFinite(n) && n >= 1 && n <= 60 ? Math.round(n) : 7;
}

/** Days after the full application is in. Index n → template feeReminder{n+1}. */
export const FEE_REMINDER_DAYS = [1, 4, 10, 21];
/** Days after the full application when an unpaid application is marked closed. */
export const FEE_CLOSE_DAYS = 28;
/** Hours after step 1 (started, full application not sent). Index n → template startReminder{n+1}. */
export const START_REMINDER_HOURS = [4, 48, 120, 240];
/** Days after step 1 when an unfinished application is marked closed (and reminders stop). */
export const START_CLOSE_DAYS = 14;

export function emailTemplate(schema, key) {
  const d = DEFAULT_EMAILS[key] || { subject: '', body: '' };
  const e = schema?.settings?.emails?.[key] || {};
  return {
    enabled: e.enabled !== false,
    subject: String(e.subject || '').trim() || d.subject,
    body: String(e.body || '').trim() || d.body,
  };
}

export function feePolicyText(schema, feeLabel) {
  const t = String(schema?.settings?.texts?.feePolicy || '').trim() || DEFAULT_FEE_POLICY;
  return fillTemplate(t, { fee: feeLabel });
}

// ── "talk to an advisor" block, at the foot of every family email ──────────
export const DEFAULT_ADVISOR_URL = 'https://meetings.hubspot.com/megan-mckelvey';
export const DEFAULT_ADVISOR_TEXT = 'Have questions? Book a time to talk with one of our admissions advisors — or just reply to this email.';

/** { url, text, label } or null when switched off (empty URL in the dashboard). */
export function advisorBlock(schema) {
  const a = schema?.settings?.advisor || {};
  if (a.enabled === false) return null;
  const url = String(a.url || '').trim() || DEFAULT_ADVISOR_URL;
  if (!/^https:\/\//i.test(url)) return null;
  return {
    url,
    text: String(a.text || '').trim() || DEFAULT_ADVISOR_TEXT,
    label: String(a.label || '').trim() || 'Book a call with an advisor',
  };
}

// The interview scheduler (the same HubSpot page as step 3 of the application).
export const DEFAULT_INTERVIEW_URL = 'https://meetings.hubspot.com/eda-admissions/pacific-discovery-interviews';

/** The booking link, prefilled with the student's name and email. */
export function interviewBookingUrl(schema, app) {
  const raw = String(schema?.settings?.meetingUrl || '').trim() || DEFAULT_INTERVIEW_URL;
  let u;
  try { u = new URL(raw); } catch { return DEFAULT_INTERVIEW_URL; }
  if (app?.first_name) u.searchParams.set('firstName', app.first_name);
  if (app?.last_name) u.searchParams.set('lastName', app.last_name);
  if (app?.email) u.searchParams.set('email', app.email);
  return u.toString();
}
