// funding-kit.mjs — the "Program cost & how you plan to pay" screen between
// step 1 and step 2. Pure: used by the browser (render) and the server
// (validate), so both check exactly the same thing.
//
// The answer is saved on the application as answers.funding =
// { sources: [...], plan, tuition, at }. It is not sent to HubSpot, Jotform
// or email. Wording and choices can be overridden with schema.settings.funding
// (same keys as FUNDING_DEFAULTS); `enabled: false` turns the screen off.

export const FUNDING_DEFAULTS = {
  enabled: true,
  title: 'Program cost & how you plan to pay',
  body: "Here's the tuition for the program you chose. Let us know how you're planning to cover it. This helps our admissions team support you, and doesn't commit you to anything.",
  tuitionLabel: 'Program tuition',
  sourcesLabel: 'How will the program be paid for? Select all that apply',
  sources: [
    'Parents / family',
    'My own savings or earnings',
    'Scholarship or grant',
    '529 or education savings plan',
    'Student or private loan',
    'Not sure yet',
  ],
  planLabel: 'How would you prefer to pay?',
  plans: ['Pay in full', 'Two instalments', 'Monthly payments', 'Not sure yet'],
  planHelp: 'Payment plan options are confirmed when you are accepted. Which ones are available depends on how far ahead of the start date that is.',
  submitLabel: 'Continue to the application',
};

const list = (v, fallback) => {
  const out = Array.isArray(v) ? v.map((s) => String(s || '').trim()).filter(Boolean) : [];
  return out.length ? out : fallback;
};

/** Defaults merged with the dashboard's settings.funding. */
export function fundingSettings(schema) {
  const s = schema?.settings?.funding || {};
  const d = FUNDING_DEFAULTS;
  const text = (k) => (typeof s[k] === 'string' && s[k].trim() ? s[k] : d[k]);
  return {
    enabled: s.enabled !== false,
    title: text('title'), body: text('body'), tuitionLabel: text('tuitionLabel'),
    sourcesLabel: text('sourcesLabel'), planLabel: text('planLabel'), planHelp: text('planHelp'),
    submitLabel: text('submitLabel'),
    sources: list(s.sources, d.sources),
    plans: list(s.plans, d.plans),
  };
}

/** A one-step form-kit schema for the two questions (render + validate). */
export function fundingForm(schema) {
  const f = fundingSettings(schema);
  return {
    lists: {}, programs: [], terms: [], settings: {},
    steps: [{
      key: 'funding', title: f.title,
      sections: [{
        key: 'funding',
        fields: [
          { key: 'sources', type: 'checkbox', label: f.sourcesLabel, required: true, options: f.sources },
          { key: 'plan', type: 'radio', label: f.planLabel, required: true, options: f.plans, help: f.planHelp },
        ],
      }],
    }],
  };
}

/**
 * Check the answers. Returns { ok, errors, value } where value is
 * { sources, plan } using the exact option wording.
 */
export function validateFunding(schema, values = {}) {
  const f = fundingSettings(schema);
  const norm = (s) => String(s ?? '').trim().toLowerCase();
  const pick = (opts, v) => opts.find((o) => norm(o) === norm(v));
  const raw = Array.isArray(values.sources) ? values.sources : values.sources ? [values.sources] : [];
  const sources = [...new Set(raw.map((v) => pick(f.sources, v)).filter(Boolean))];
  const plan = pick(f.plans, values.plan) || null;
  const errors = {};
  if (!sources.length) errors.sources = 'Please choose at least one option.';
  if (!plan) errors.plan = 'Please choose one of the options.';
  return { ok: !Object.keys(errors).length, errors, value: { sources, plan } };
}
