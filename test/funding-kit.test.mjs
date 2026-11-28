// Cost + how-you'll-pay screen: settings, validation, and where it sits in the flow.
import assert from 'node:assert/strict';
import { fundingSettings, fundingForm, validateFunding, FUNDING_DEFAULTS } from '../public/funding-kit.mjs';
import * as K from '../public/form-kit.mjs';

let passed = 0;
const t = (name, fn) => { fn(); passed += 1; console.log('  ✓', name); };

t('defaults when the dashboard sets nothing', () => {
  const f = fundingSettings({ settings: {} });
  assert.equal(f.enabled, true);
  assert.deepEqual(f.sources, FUNDING_DEFAULTS.sources);
  assert.deepEqual(f.plans, FUNDING_DEFAULTS.plans);
});

t('dashboard overrides wording/choices; blank lists fall back; can be switched off', () => {
  const f = fundingSettings({ settings: { funding: { title: 'Paying for your program', plans: ['Upfront', ' '], sources: [] } } });
  assert.equal(f.title, 'Paying for your program');
  assert.deepEqual(f.plans, ['Upfront']);
  assert.deepEqual(f.sources, FUNDING_DEFAULTS.sources);
  assert.equal(fundingSettings({ settings: { funding: { enabled: false } } }).enabled, false);
});

t('valid answers come back in the exact option wording; unknown choices are ignored', () => {
  const r = validateFunding({}, { sources: ['parents / family', 'Hack', 'Parents / family'], plan: 'monthly payments' });
  assert.equal(r.ok, true);
  assert.deepEqual(r.value, { sources: ['Parents / family'], plan: 'Monthly payments' });
});

t('both questions are required', () => {
  const r = validateFunding({}, { sources: ['Hack'], plan: 'Weekly' });
  assert.equal(r.ok, false);
  assert.ok(r.errors.sources && r.errors.plan);
});

t('the screen form uses form-kit field types the engine knows', () => {
  const fields = K.stepFields(fundingForm({}), 'funding');
  assert.deepEqual(fields.map((f) => [f.key, f.type, f.required]), [['sources', 'checkbox', true], ['plan', 'radio', true]]);
  const v = K.validateStep(fundingForm({}), 'funding', { sources: ['Scholarship or grant'], plan: 'Pay in full' });
  assert.equal(v.ok, true);
});

console.log(`\nfunding-kit: ${passed} passed`);
