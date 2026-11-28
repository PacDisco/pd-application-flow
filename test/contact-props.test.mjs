// Contact properties: built-in defaults, address split, dropdown matching.
// No services needed — HubSpot is faked with a fetch stub.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

process.env.HUBSPOT_TOKEN = "test";
const { hubspotProps, DEFAULT_CONTACT_MAP } = await import("../netlify/functions/_lib/applications.mjs");
const HS = await import("../netlify/functions/_lib/hubspot.mjs");

const schema = JSON.parse(readFileSync(new URL("../scripts/seed-schema.json", import.meta.url)));
let passed = 0;
const t = async (name, fn) => { await fn(); passed += 1; console.log("  ✓", name); };

const answers = {
  name: { first: "Ann", last: "Lee" },
  email: "ann@example.com",
  mobile: { cc: "1", number: "4155550100" },
  dob: "2007-04-02",
  gender: "Female",
  pronouns: "she/her",
  homeAddress: { addr_line1: "1 Main St", addr_line2: "Apt 2", city: "Paso Robles", state: "CA", postal: "93446" },
  homeCountry: "United States",
  highSchool: "PRHS",
  schoolYear: "High School - Senior",
  passportNumber: "X1234567",
  passportCountry: "United States",
  respiratory: "Yes",
};

await t("defaults fill the student's details when the editor has no mapping", () => {
  const p = hubspotProps(schema, answers, "contact");
  assert.equal(p.firstname, "Ann");
  assert.equal(p.lastname, "Lee");
  assert.equal(p.mobilephone, "+1 4155550100");
  assert.equal(p.date_of_birth_, "2007-04-02");
  assert.equal(p.gender, "Female");
  assert.equal(p.preferred_pronouns, "she/her");
  assert.equal(p.address, "1 Main St, Apt 2");
  assert.equal(p.city, "Paso Robles");
  assert.equal(p.state, "CA");
  assert.equal(p.zip, "93446");
  assert.equal(p.country, "United States");
  assert.equal(p.high_school, "PRHS");
  assert.equal(p.school_year, "High School - Senior");
});

await t("sensitive and unlisted fields are never sent by default", () => {
  const p = hubspotProps(schema, answers, "contact");
  const sent = JSON.stringify(p);
  assert.ok(!sent.includes("X1234567"));
  assert.equal(Object.values(p).filter((v) => v === "Yes").length, 0);
});

await t("an editor mapping wins over the default; deals get no defaults", () => {
  const s = structuredClone(schema);
  for (const step of s.steps) for (const sec of step.sections || []) for (const f of sec.fields || []) {
    if (f.key === "dob") f.hubspot = { contact: "date_of_birth" };
  }
  const p = hubspotProps(s, answers, "contact");
  assert.equal(p.date_of_birth, "2007-04-02");
  assert.equal(p.date_of_birth_, undefined);
  assert.deepEqual(hubspotProps(schema, answers, "deal"), {});
  assert.ok(DEFAULT_CONTACT_MAP.homeAddress);
});

await t("dropdown values are matched to HubSpot options; misses are reported, not sent", async () => {
  const defs = {
    gender: [{ value: "Male", label: "Male" }, { value: "Female", label: "Female" }],
    country: [{ value: "United States", label: "United States" }, { value: "us", label: "us" }],
    program__c: [{ value: "seag", label: "Southeast Asia Gap Semester" }, { value: "sag", label: "South America Gap Semester" }],
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const name = String(url).split("/").pop();
    const body = defs[name] ? { name, options: defs[name] } : { name, options: [] };
    return new Response(JSON.stringify(body), { status: 200 });
  };
  try {
    const r = await HS.fitEnumerations("contacts", {
      email: "a@b.c", gender: "female", country: "United States", program__c: "Southeast Asia Gap Semester, South America Gap Semester",
      high_school: "PRHS",
    });
    assert.equal(r.props.gender, "Female");
    assert.equal(r.props.country, "United States");
    assert.equal(r.props.program__c, "seag;sag");
    assert.equal(r.props.high_school, "PRHS");
    const r2 = await HS.fitEnumerations("contacts", { gender: "Prefer to self-describe" });
    assert.equal(r2.props.gender, undefined);
    assert.equal(r2.unmatched.length, 1);
  } finally { globalThis.fetch = realFetch; }
});

console.log(`\n${passed} contact-property tests passed`);
