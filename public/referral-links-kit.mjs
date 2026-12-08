// referral-links-kit.mjs — personal referral links: default wording and amounts,
// placeholder filling, code rules. Pure functions only.
// Shared by pd-apply (netlify/functions/_lib/referral-links.mjs) and the
// dashboard editor (pinned copy in pd-dashboard/apply-form/referral-links-kit.mjs;
// after changing it here run `npm run sync:form-kit` in pd-dashboard).
//
// Placeholders in the wording: {reward} {discount} {referrer} {link}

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
  emailReferrerOnEnrol: true,
};

/** Which setting keys hold wording (for the editor). */
export const TEXT_KEYS = ['rewardLabel', 'referrerIntro', 'shareMessage', 'inviteHeadline', 'inviteBody', 'smallPrint', 'inviteSmallPrint'];

export const money = (v) => { const n = Math.round(Number(v) * 100) / 100; return Number.isFinite(n) && n >= 0 ? n : 0; };
export const usd = (n) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: Number.isInteger(Number(n)) ? 0 : 2 }).format(Number(n) || 0);

/** Saved settings over the defaults; blank values fall back to the default. */
export function mergeSettings(saved) {
  const value = { ...DEFAULT_SETTINGS };
  for (const [k, v] of Object.entries(saved || {})) if (k in DEFAULT_SETTINGS && v !== null && v !== undefined && v !== '') value[k] = v;
  value.referrerReward = money(value.referrerReward);
  value.friendDiscount = money(value.friendDiscount);
  value.enabled = value.enabled !== false && value.enabled !== 'false';
  value.emailReferrerOnEnrol = value.emailReferrerOnEnrol !== false && value.emailReferrerOnEnrol !== 'false';
  return value;
}

/** Fill {placeholders}; unknown ones are left as they are. */
export function fill(tpl, vars = {}) {
  return String(tpl || '').replace(/\{(\w+)\}/g, (m, k) => (vars[k] != null ? String(vars[k]) : m));
}

export function textVars(st, extra = {}) {
  const reward = fill(st.rewardLabel || '{reward}', { reward: usd(st.referrerReward) });
  return { reward, discount: usd(st.friendDiscount), ...extra };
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
  return { settings: out, errors };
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
