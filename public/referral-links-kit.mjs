// referral-links-kit.mjs — personal referral links: default wording and amounts,
// placeholder filling, code rules. Pure functions only.
// Shared by pd-apply (netlify/functions/_lib/referral-links.mjs) and the
// dashboard editor (pinned copy in pd-dashboard/apply-form/referral-links-kit.mjs;
// after changing it here run `npm run sync:form-kit` in pd-dashboard).
//
// Placeholders in the wording: {reward} {discount} {referrer} {org} {link}
//
// Three kinds of referrer, each with its own reward, friend discount and wording:
//   student     students and alumni (qualify from their HubSpot deal) — top-level settings
//   agent       added by hand; commission is a % of tuition or a fixed amount,
//               with an optional per-agent override (referral_codes.commission_*)
//   instructor  added by hand; a fixed amount per student by default
//   parent      parents of students and alumni; added by hand (or in bulk by SQL);
//               a fixed reward like students, with wording written for a parent
//   advisor     gap-year/college advisors; added by hand. No reward and no friend
//               discount, ever (NO_REWARD_KINDS / NO_DISCOUNT_KINDS): the link only
//               records that the student came from them.
// A friend discount of 0 means the friend keeps the pay-in-full discount.
// Agents' and advisors' students never get a friend discount.

export const DEFAULT_SETTINGS = {
  enabled: true,
  referrerReward: 500,
  friendDiscount: 500,
  rewardLabel: '{reward}',
  referrerIntro: 'Share your personal link with anyone thinking about a gap year: younger brothers and sisters, cousins, friends still in high school. When someone you refer enrolls and their tuition is paid in full, you get {reward} as a thank-you. They get {discount} off their tuition.',
  shareMessage: "I traveled with Pacific Discovery and it was the best thing I've done. If you're thinking about a gap year, have a look. Apply through my link and you'll get {discount} off: {link}",
  inviteHeadline: "{referrer} thinks you'd love Pacific Discovery",
  inviteBody: "{referrer} traveled with Pacific Discovery and sent you this personal invite. Small groups, expert instructors, and a semester or summer you'll talk about for years. Start your application through this page and you'll get {discount} off your program tuition.",
  smallPrint: "The {discount} discount comes off tuition for a new student who applies through this link, in place of the pay-in-full discount. The {reward} thank-you is paid once that student's tuition has been paid in full. One referrer per new student, and you can't refer yourself.",
  // The friend's invite page: no mention of the referrer's reward.
  inviteSmallPrint: 'The {discount} discount comes off tuition for a new student who applies through this link, in place of the pay-in-full discount. One discount per student.',
  notifyEmails: '',
  // Invite pages referrers can personalise (logo/photo, note, contact details).
  profileKinds: ['agent', 'advisor'],
  profileApproval: true,
  emailReferrerOnEnrol: true,
};

/** Which setting keys hold wording (for the editor). */
export const TEXT_KEYS = ['rewardLabel', 'referrerIntro', 'shareMessage', 'inviteHeadline', 'inviteBody', 'smallPrint', 'inviteSmallPrint'];

export const KINDS = ['student', 'parent', 'agent', 'advisor', 'instructor'];
export const KIND_LABELS = { student: 'Student / alum', parent: 'Parent', agent: 'Agent', advisor: 'Advisor', instructor: 'Instructor' };
/** Referrer types that never earn a reward or commission. */
export const NO_REWARD_KINDS = ['advisor'];
/** Referrer types whose students never get a friend discount (they keep the pay-in-full discount). */
export const NO_DISCOUNT_KINDS = ['agent', 'advisor'];
export const cleanKind = (v) => (KINDS.includes(String(v)) ? String(v) : 'student');

/** Parents, agents and instructors: amounts and wording (settings.kinds.parent / .agent / .instructor). */
export const KIND_DEFAULTS = {
  parent: {
    commissionType: 'fixed',
    commission: 500,
    friendDiscount: 500,
    rewardLabel: '{reward}',
    referrerIntro: "Share your personal link with other families whose son or daughter is thinking about a gap year. When a student you refer enrolls and their tuition is paid in full, you get {reward} as a thank-you. They get {discount} off their tuition.",
    shareMessage: "Our family had a wonderful experience with Pacific Discovery. If your son or daughter is thinking about a gap year, have a look. Apply through our link and you'll get {discount} off: {link}",
    inviteHeadline: "{referrer} thinks your family would love Pacific Discovery",
    inviteBody: "{referrer}'s family traveled with Pacific Discovery and sent you this personal invite. Small groups, expert instructors, and a semester or summer your student will talk about for years. Start an application through this page and you'll get {discount} off your program tuition.",
    smallPrint: "The {discount} discount comes off tuition for a new student who applies through this link, in place of the pay-in-full discount. The {reward} thank-you is paid once that student's tuition has been paid in full. One referrer per new student.",
    inviteSmallPrint: 'The {discount} discount comes off tuition for a new student who applies through this link, in place of the pay-in-full discount. One discount per student.',
  },
  agent: {
    commissionType: 'percent',  // 'percent' of tuition | 'fixed' amount
    commission: 10,
    friendDiscount: 0,
    rewardLabel: 'a commission of {reward}',
    referrerIntro: 'Share your personal link with students and families you work with. When a student who applies through it enrolls and their tuition is paid in full, you earn {reward}. Your link keeps track for you.',
    shareMessage: "Here's Pacific Discovery, the gap year program I mentioned: small groups, expert instructors, semesters and summers for 17–22 year olds. Have a look and start an application through this link: {link}",
    inviteHeadline: '{referrer} recommends Pacific Discovery',
    inviteBody: '{referrer}{org} recommends Pacific Discovery for your gap year. Small groups, expert instructors, and a semester or summer you\'ll talk about for years. Start your application through this page so they can support you along the way.',
    smallPrint: 'Commission is paid once the student\'s tuition has been paid in full, under the terms of your agreement with Pacific Discovery. One referrer per new student.',
    inviteSmallPrint: '',
  },
  advisor: {
    commissionType: 'fixed',
    commission: 0,
    friendDiscount: 0,
    rewardLabel: '',
    referrerIntro: "Share your personal link with students and families you advise. When a student applies through it, we know they came from you, and you can follow their progress on this page.",
    shareMessage: "Here's Pacific Discovery, the gap year program I mentioned: small groups, expert instructors, semesters and summers for 17–22 year olds. Have a look and start an application through this link: {link}",
    inviteHeadline: '{referrer} recommends Pacific Discovery',
    inviteBody: '{referrer}{org} recommends Pacific Discovery for your gap year. Small groups, expert instructors, and a semester or summer you\'ll talk about for years. Start your application through this page so they can support you along the way.',
    smallPrint: "Your link doesn't change the price for your students: there's no referral fee or referral discount, and they keep our usual discounts. One referrer per new student.",
    inviteSmallPrint: '',
  },
  instructor: {
    commissionType: 'fixed',
    commission: 250,
    friendDiscount: 500,
    rewardLabel: 'a {reward} referral bonus',
    referrerIntro: 'Share your personal link with anyone thinking about a gap year. When someone you refer enrolls and their tuition is paid in full, you get {reward}. They get {discount} off their tuition.',
    shareMessage: "I'm an instructor with Pacific Discovery, and if you're thinking about a gap year I'd love you to have a look. Apply through my link and you'll get {discount} off: {link}",
    inviteHeadline: "{referrer} thinks you'd love Pacific Discovery",
    inviteBody: "{referrer} leads Pacific Discovery programs and sent you this personal invite. Small groups, expert instructors, and a semester or summer you'll talk about for years. Start your application through this page and you'll get {discount} off your program tuition.",
    smallPrint: "The {discount} discount comes off tuition for a new student who applies through your link, in place of the pay-in-full discount. The referral bonus is paid once that student's tuition has been paid in full. One referrer per new student.",
    inviteSmallPrint: 'The {discount} discount comes off tuition for a new student who applies through this link, in place of the pay-in-full discount. One discount per student.',
  },
};
const KIND_KEYS = Object.keys(KIND_DEFAULTS.agent);

export const money = (v) => { const n = Math.round(Number(v) * 100) / 100; return Number.isFinite(n) && n >= 0 ? n : 0; };
export const usd = (n) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: Number.isInteger(Number(n)) ? 0 : 2 }).format(Number(n) || 0);

/** Saved settings over the defaults; blank values fall back to the default. */
export function mergeSettings(saved) {
  const value = { ...DEFAULT_SETTINGS };
  for (const [k, v] of Object.entries(saved || {})) if (k in DEFAULT_SETTINGS && v !== null && v !== undefined && v !== '') value[k] = v;
  value.referrerReward = money(value.referrerReward);
  value.friendDiscount = money(value.friendDiscount);
  value.enabled = value.enabled !== false && value.enabled !== 'false';
  value.profileKinds = Array.isArray(saved?.profileKinds) ? saved.profileKinds.filter((k) => KINDS.includes(k)) : [...DEFAULT_SETTINGS.profileKinds];
  value.profileApproval = saved?.profileApproval !== false && saved?.profileApproval !== 'false';

  value.kinds = {};
  for (const kind of Object.keys(KIND_DEFAULTS)) {
    const k = { ...KIND_DEFAULTS[kind] };
    for (const [key, v] of Object.entries(saved?.kinds?.[kind] || {})) if (key in k && v !== null && v !== undefined && v !== '') k[key] = v;
    k.commissionType = k.commissionType === 'fixed' ? 'fixed' : 'percent';
    k.commission = money(k.commission);
    k.friendDiscount = money(k.friendDiscount);
    if (NO_REWARD_KINDS.includes(kind)) { k.commissionType = 'fixed'; k.commission = 0; }
    if (NO_DISCOUNT_KINDS.includes(kind)) k.friendDiscount = 0;
    value.kinds[kind] = k;
  }
  value.emailReferrerOnEnrol = value.emailReferrerOnEnrol !== false && value.emailReferrerOnEnrol !== 'false';
  return value;
}

/** Fill {placeholders}; unknown ones are left as they are. */
export function fill(tpl, vars = {}) {
  return String(tpl || '').replace(/\{(\w+)\}/g, (m, k) => (vars[k] != null ? String(vars[k]) : m));
}

/** "10% of tuition" or "$250". */
export function commissionText(type, value) {
  return type === 'percent' ? `${Number(value) || 0}% of tuition paid` : usd(value);
}

/**
 * One kind's settings, flat: { kind, commissionType, commission, friendDiscount,
 * rewardLabel, referrerIntro, shareMessage, inviteHeadline, inviteBody, smallPrint,
 * inviteSmallPrint }. `code` (a referral_codes row) can override the commission.
 */
export function settingsFor(st, kind, code = null) {
  const k = cleanKind(kind);
  const base = k === 'student'
    ? { commissionType: 'fixed', commission: st.referrerReward, friendDiscount: st.friendDiscount, rewardLabel: st.rewardLabel, referrerIntro: st.referrerIntro,
        shareMessage: st.shareMessage, inviteHeadline: st.inviteHeadline, inviteBody: st.inviteBody, smallPrint: st.smallPrint, inviteSmallPrint: st.inviteSmallPrint }
    : { ...(st.kinds?.[k] || KIND_DEFAULTS[k]) };
  if (code && code.commission_value != null && code.commission_value !== '' && ['fixed', 'percent'].includes(code.commission_type)) {
    base.commissionType = code.commission_type; base.commission = money(code.commission_value); base.override = true;
  }
  if (NO_REWARD_KINDS.includes(k)) { base.commissionType = 'fixed'; base.commission = 0; base.noReward = true; delete base.override; }
  if (NO_DISCOUNT_KINDS.includes(k)) base.friendDiscount = 0;
  return { kind: k, ...base };
}

/** The reward for one paid-in-full friend: { amount, basis }. Pure. */
export function rewardFor(conf, tuition) {
  if (conf.commissionType === 'percent') {
    const t = money(tuition);
    return { amount: money(Math.round(t * conf.commission) / 100), basis: t ? `${conf.commission}% of ${usd(t)}` : `${conf.commission}% of tuition (tuition unknown)` };
  }
  return { amount: money(conf.commission), basis: 'fixed' };
}

/** Placeholder values. Works with the student settings (old shape) or a settingsFor() result. */
export function textVars(st, extra = {}) {
  const conf = st.commissionType ? st : settingsFor(st, 'student');
  const reward = conf.noReward ? '' : fill(conf.rewardLabel || '{reward}', { reward: commissionText(conf.commissionType, conf.commission) });
  const org = extra.orgName ? ` from ${extra.orgName}` : '';
  return { reward, discount: usd(conf.friendDiscount), org, ...extra };
}

/** Settings as the dashboard saves them: only known keys, trimmed, amounts as numbers. Returns { settings, errors }. */
export function cleanSettings(input) {
  const errors = {};
  const out = {};
  for (const k of Object.keys(DEFAULT_SETTINGS)) {
    if (!(k in (input || {}))) continue;
    const v = input[k];
    if (k === 'enabled' || k === 'emailReferrerOnEnrol') out[k] = !!v;
    else if (k === 'referrerReward' || k === 'friendDiscount') {
      const n = Number(v);
      if (v === '' || v == null) continue;
      if (!Number.isFinite(n) || n < 0 || n > 20000) errors[k] = 'Enter an amount between 0 and 20,000.';
      else out[k] = money(n);
    } else if (k === 'notifyEmails') {
      const list = String(v || '').split(',').map((s) => s.trim()).filter(Boolean);
      const bad = list.filter((s) => !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(s));
      if (bad.length) errors[k] = `Not an email: ${bad.join(', ')}`;
      else out[k] = list.join(', ');
    } else out[k] = String(v ?? '').trim().slice(0, 1200);
  }
  if (out.shareMessage && !out.shareMessage.includes('{link}')) errors.shareMessage = 'The share message needs {link} in it, or friends get no link.';
  if ('profileKinds' in (input || {})) out.profileKinds = (Array.isArray(input.profileKinds) ? input.profileKinds : []).filter((k) => KINDS.includes(k));
  if ('profileApproval' in (input || {})) out.profileApproval = !!input.profileApproval;
  if (input && input.kinds && typeof input.kinds === 'object') {
    out.kinds = {};
    for (const kind of Object.keys(KIND_DEFAULTS)) {
      const src = input.kinds[kind]; if (!src || typeof src !== 'object') continue;
      const k = {};
      for (const key of KIND_KEYS) {
        if (!(key in src)) continue;
        const v = src[key];
        if (key === 'commissionType') { if (v === 'fixed' || v === 'percent') k[key] = v; }
        else if (key === 'commission' || key === 'friendDiscount') {
          if (v === '' || v == null) continue;
          const n = Number(v);
          const max = key === 'commission' && (src.commissionType || KIND_DEFAULTS[kind].commissionType) === 'percent' ? 100 : 20000;
          if (!Number.isFinite(n) || n < 0 || n > max) errors[`${kind}.${key}`] = `${KIND_LABELS[kind]}: enter ${max === 100 ? 'a percentage between 0 and 100' : 'an amount between 0 and 20,000'}.`;
          else k[key] = money(n);
        } else k[key] = String(v ?? '').trim().slice(0, 1200);
      }
      if (k.shareMessage && !k.shareMessage.includes('{link}')) errors[`${kind}.shareMessage`] = `${KIND_LABELS[kind]}: the share message needs {link} in it.`;
      out.kinds[kind] = k;
    }
  }
  return { settings: out, errors };
}

/** A per-referrer commission override → { type, value } (both null = use the default) or { error }. */
export function cleanCommission(type, value) {
  if (value === '' || value == null) return { type: null, value: null };
  const t = type === 'percent' ? 'percent' : type === 'fixed' ? 'fixed' : null;
  if (!t) return { error: 'Choose percent or fixed amount.' };
  const n = Number(value);
  const max = t === 'percent' ? 100 : 20000;
  if (!Number.isFinite(n) || n < 0 || n > max) return { error: t === 'percent' ? 'Enter a percentage between 0 and 100.' : 'Enter an amount between 0 and 20,000.' };
  return { type: t, value: money(n) };
}

const CODE_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** A safe code or '' (lowercase letters, digits and single dashes, 3–40 characters). */
export function cleanCode(v) {
  const s = String(v || '').trim().toLowerCase();
  return s.length >= 3 && s.length <= 40 && CODE_RE.test(s) ? s : '';
}

const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789'; // no 0/o, 1/l/i
/** First name → the readable start of a code ('Zoë' → 'zoe'). */
export function slugName(first) {
  const s = String(first || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 14);
  return s.length >= 2 ? s : 'pd';
}
/** A new code, e.g. 'sam-k7q2'. `rand` = 4 random bytes (tests pass their own). */
export function newCode(first, rand = globalThis.crypto.getRandomValues(new Uint8Array(4))) {
  let tail = '';
  for (const b of rand) tail += ALPHABET[b % ALPHABET.length];
  return `${slugName(first)}-${tail}`;
}


// ── invite pages referrers personalise ──────────────────────────────────────
export const PROFILE_HEADLINE_MAX = 120;
export const PROFILE_TEXT_MAX = 900;
// headline + text replace the type's invite wording (in any language they like); the small print stays ours.
export const PROFILE_FIELDS = ['headline', 'text', 'email', 'phone', 'whatsapp', 'website', 'imageId'];

/** What a referrer may put on their invite page. → { profile, errors }. Pure (tested). */
export function cleanProfile(input = {}) {
  const errors = {};
  const out = {};
  const str = (v) => String(v ?? '').trim();
  const headline = str(input.headline).replace(/\s+/g, ' ');
  if (headline.length > PROFILE_HEADLINE_MAX) errors.headline = `Keep the headline under ${PROFILE_HEADLINE_MAX} characters.`;
  else if (/https?:\/\/|www\./i.test(headline)) errors.headline = 'Put links in the website box.';
  else if (headline) out.headline = headline;
  const text = str(input.text).replace(/\r/g, '').replace(/\n{3,}/g, '\n\n');
  if (text.length > PROFILE_TEXT_MAX) errors.text = `Keep the text under ${PROFILE_TEXT_MAX} characters.`;
  else if (/https?:\/\/|www\./i.test(text)) errors.text = 'Put links in the website box, not the text.';
  else if (text) out.text = text;
  const email = str(input.email).toLowerCase();
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) errors.email = 'That email address doesn’t look right.';
  else if (email) out.email = email.slice(0, 200);
  for (const k of ['phone', 'whatsapp']) {
    const v = str(input[k]);
    if (!v) continue;
    const digits = v.replace(/[^\d]/g, '');
    if (!/^\+?[\d\s().-]{6,24}$/.test(v) || digits.length < 6 || digits.length > 16) errors[k] = 'Use a phone number with the country code, e.g. +31 6 1234 5678.';
    else out[k] = v.replace(/\s+/g, ' ');
  }
  let site = str(input.website);
  if (site && !/^https?:\/\//i.test(site)) site = `https://${site}`;
  if (site) {
    try { const u = new URL(site); if (!/^https?:$/.test(u.protocol) || !u.hostname.includes('.')) throw new Error(); out.website = u.toString().slice(0, 300); }
    catch { errors.website = 'That website address doesn’t look right.'; }
  }
  if (input.imageId) { if (/^[0-9a-f-]{36}$/i.test(str(input.imageId))) out.imageId = str(input.imageId); else errors.imageId = 'Upload the image again.'; }
  return { profile: out, errors };
}

/** Which fields differ between two profiles (for the approval view). Pure. */
export function profileChanges(a = {}, b = {}) {
  return PROFILE_FIELDS.filter((k) => (a?.[k] || '') !== (b?.[k] || ''));
}
