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

await t("program, travel term and WhatsApp go on the contact", () => {
  const prog = schema.programs.find((p) => p.active).name;
  const p = hubspotProps(schema, { ...answers, program: prog, term: "Spring 2027" }, "contact");
  assert.equal(p.pd_program_interest, prog);
  assert.equal(p.my_interest_is_for, "Spring 2027");
  assert.equal(p.pd_travel_season, "Spring");
  assert.equal(p.pd_travel_year, "2027");
  assert.equal(p.hs_whatsapp_phone_number, "+14155550100");
  assert.equal(p.mobilephone, "+1 4155550100");
  assert.equal(hubspotProps(schema, { ...answers, program: prog, term: "Spring 2027" }, "deal").pd_travel_season, undefined);
});

await t("new programs / terms / years are added as HubSpot options; other fields aren't", async () => {
  const defs = {
    pd_program_interest: [{ value: "Hawaii Mini Semester", label: "Hawaii Mini Semester", displayOrder: 0 }],
    my_interest_is_for: [{ value: "Spring 2027", label: "Spring 2027", displayOrder: 4 }],
    pd_travel_year: [{ value: "2028", label: "2028", displayOrder: 1 }],
    gender: [{ value: "Female", label: "Female" }],
  };
  const patches = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const name = String(url).split("/").pop();
    if (init.method === "PATCH") {
      const body = JSON.parse(init.body);
      patches.push({ name, options: body.options });
      defs[name] = body.options;
      return new Response(JSON.stringify({ name, options: body.options }), { status: 200 });
    }
    return new Response(JSON.stringify({ name, options: defs[name] || [] }), { status: 200 });
  };
  try {
    const r = await HS.fitEnumerations("contacts", {
      pd_program_interest: "Morocco Mini Semester", my_interest_is_for: "Spring 2029", pd_travel_year: "2029",
      gender: "Prefer to self-describe",
    });
    assert.equal(r.props.pd_program_interest, "Morocco Mini Semester");
    assert.equal(r.props.my_interest_is_for, "Spring 2029");
    assert.equal(r.props.pd_travel_year, "2029");
    assert.equal(r.props.gender, undefined, "gender is not auto-extended");
    assert.equal(r.added.length, 3);
    const term = patches.find((p) => p.name === "my_interest_is_for");
    assert.equal(term.options.length, 2, "existing options kept");
    assert.equal(term.options[1].displayOrder, 5);
    // Already added → matched, no second PATCH.
    const before = patches.length;
    const again = await HS.fitEnumerations("contacts", { my_interest_is_for: "Spring 2029" });
    assert.equal(again.props.my_interest_is_for, "Spring 2029");
    assert.equal(patches.length, before);
    // Bad shapes are dropped, never added.
    const bad = await HS.fitEnumerations("contacts", { my_interest_is_for: "next spring maybe", pd_travel_year: "29" });
    assert.equal(bad.props.my_interest_is_for, undefined);
    assert.equal(bad.props.pd_travel_year, undefined);
    assert.equal(patches.length, before);
  } finally { globalThis.fetch = realFetch; }
});

await t("quiz: travel answer and WhatsApp go on the contact", async () => {
  process.env.DATABASE_URL ||= "postgres://x:y@localhost/z";
  const { quizExtraContactProps } = await import("../netlify/functions/_lib/quiz.mjs");
  assert.deepEqual(quizExtraContactProps({ travelWhen: "Fall 2027", mobile: { cc: "1", number: "805 721 2422" } }),
    { my_interest_is_for: "Fall 2027", hs_whatsapp_phone_number: "+18057212422" });
  assert.equal(quizExtraContactProps({ travelWhen: "Not sure yet" }).my_interest_is_for, "Sometime in the future");
  assert.deepEqual(quizExtraContactProps({}), {});
});

console.log(`\n${passed} contact-property tests passed`);
