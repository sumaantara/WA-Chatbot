import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { createServer } from "node:http";

import { createApiRouter } from "../src/routes/api.js";

async function createHarness({ leads = [], botContacts = [], bookings = [], ticketMappings = [], acuityLeadLookup = null, requireHttps = false } = {}) {
  const calls = [];
  const initialAssessments = new Map();
  const app = express();
  app.set("trust proxy", 1);
  app.use("/api", createApiRouter({
    pool: { testing: true },
    integrationToken: "granola-test-token",
    assessmentToken: "assessment-test-token",
    requireHttps: () => requireHttps,
    loadLeads: async () => ({ leads }),
    findOrCreateAcuityLead: acuityLeadLookup || (async () => ({ status: "NO_MATCH", candidates: [] })),
    query: async (sql, params = []) => {
      calls.push({ sql, params });

      if (sql.includes("INSERT INTO initial_assessments")) {
        const [leadId, category, stage, answers, missingFields, collectedAt] = params;
        initialAssessments.set(leadId, {
          lead_id: leadId,
          category,
          stage,
          assessment_answers: JSON.parse(answers),
          missing_fields: missingFields,
          collected_at: collectedAt,
        });
        return { rows: [{ lead_id: leadId }] };
      }

      if (sql.includes("FROM case_tickets AS ticket")) return { rows: ticketMappings };
      if (sql.includes("FROM bot_contacts")) return { rows: botContacts };
      if (sql.includes("FROM consultation_bookings")) return { rows: bookings };

      if (sql.includes("INSERT INTO meeting_summaries")) {
        return {
          rows: [{
            id: 501,
            insightly_lead_id: params[0],
            workflow_status: params[12],
            review_reason: params[13],
            case_manager_category: params[14],
          }],
        };
      }

      if (sql.includes("INSERT INTO consultation_bookings")) {
        return {
          rows: [{
            id: 701,
            insightly_lead_id: params[1],
            paid: params[11],
            canceled: params[12],
          }],
        };
      }

      throw new Error(`Unexpected SQL in test: ${sql}`);
    },
  }));

  const server = createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  return {
    calls,
    initialAssessments,
    close: () => new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    }),
    postGranola: (payload, token = "granola-test-token") => fetch(`${baseUrl}/api/granola`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(payload),
    }),
    postAcuity: (payload, token = "granola-test-token") => fetch(`${baseUrl}/api/acuity`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(payload),
    }),
    postInitialAssessment: (payload, token = "assessment-test-token", { secure = true, headers = {}, rawBody } = {}) => fetch(`${baseUrl}/api/initial-assessments`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(secure ? { "x-forwarded-proto": "https" } : {}),
        ...headers,
      },
      body: rawBody === undefined ? JSON.stringify(payload) : rawBody,
    }),
  };
}

const initialAssessmentAnswers = {
  full_name: "Test Client",
  date_of_birth_or_age: "1990-01-01",
  current_location: "Offshore, Indonesia",
  nationality_citizenship: "Indonesia",
  marital_status: "Single",
  children: "N/A",
  previous_relationship: "N/A",
  health_issue: "No",
  character_issue: "No",
  family_whereabouts: "Indonesia",
  relatives_partners_in_australia: "N/A",
  australian_visa: "N/A",
  arrival_date: "N/A",
  breach_of_visa_conditions: "No",
  visa_refusal: "No",
  visa_cancellation: "No",
  overstay: "No",
  immigration_travel_history: "Indonesia",
  current_occupation: "Engineer",
  occupation_preference: "Engineer",
  english_test: "Yes",
  english_test_type: "IELTS",
  english_test_date: "2026-01-15",
  previous_australian_company_sponsorship: "No",
  skills_assessment: "No",
  education_history: "Bachelor degree",
  work_experience: "Five years",
};

function validInitialAssessment(overrides = {}) {
  return {
    lead_id: "82800601",
    category: "family_visa",
    stage: "pre_payment",
    assessment_answers: { ...initialAssessmentAnswers },
    missing_fields: [],
    collected_at: "2026-12-17T06:00:00.000Z",
    ...overrides,
  };
}

const matchingLead = {
  LEAD_ID: "82800601",
  FIRST_NAME: "Hilyah",
  LAST_NAME: "Example",
  EMAIL: "hilyah@example.com",
  PHONE: "+61400000000",
};

test("Initial Assessment requires its Bearer token and rejects other token transports", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const missing = await harness.postInitialAssessment(validInitialAssessment(), null);
  assert.equal(missing.status, 401);

  const nonBearer = await harness.postInitialAssessment(validInitialAssessment(), null, {
    headers: { "x-api-key": "assessment-test-token" },
  });
  assert.equal(nonBearer.status, 401);
  assert.deepEqual(harness.calls, []);
});

test("Initial Assessment validates required fields, types, enums, missing fields and ISO timestamp", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const invalidPayloads = [
    validInitialAssessment({ category: "other" }),
    validInitialAssessment({ stage: "consultation" }),
    validInitialAssessment({ collected_at: "2026-02-30T12:00:00Z" }),
    validInitialAssessment({ missing_fields: ["full_name"] }),
    validInitialAssessment({
      assessment_answers: { ...initialAssessmentAnswers, full_name: 42 },
    }),
    validInitialAssessment({
      assessment_answers: Object.fromEntries(
        Object.entries(initialAssessmentAnswers).filter(([field]) => field !== "work_experience")
      ),
    }),
  ];

  for (const payload of invalidPayloads) {
    const response = await harness.postInitialAssessment(payload);
    assert.equal(response.status, 400);
    const body = await response.json();
    assert.equal(body.ok, false);
    assert.ok(Array.isArray(body.details) && body.details.length > 0);
  }
  assert.deepEqual(harness.calls, []);
});

test("Initial Assessment requires HTTPS when configured for deployment", async (t) => {
  const harness = await createHarness({ requireHttps: true });
  t.after(() => harness.close());

  const response = await harness.postInitialAssessment(validInitialAssessment(), "assessment-test-token", {
    secure: false,
  });
  assert.equal(response.status, 426);
  assert.deepEqual(harness.calls, []);
});

test("Initial Assessment requires JSON content type and rejects malformed JSON", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const wrongContentType = await harness.postInitialAssessment(validInitialAssessment(), "assessment-test-token", {
    headers: { "content-type": "text/plain" },
  });
  assert.equal(wrongContentType.status, 400);

  const malformedJson = await harness.postInitialAssessment(null, "assessment-test-token", {
    rawBody: "{",
  });
  assert.equal(malformedJson.status, 400);
  assert.deepEqual(harness.calls, []);
});

test("Initial Assessment stores the first payload for a Lead", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const response = await harness.postInitialAssessment(validInitialAssessment());
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    ok: true,
    lead_id: "82800601",
    updated: true,
  });

  const insert = harness.calls.find((call) => call.sql.includes("INSERT INTO initial_assessments"));
  assert.ok(insert);
  assert.match(insert.sql, /ON CONFLICT \(lead_id\) DO UPDATE/);
  assert.equal(insert.params[0], "82800601");
  assert.equal(harness.initialAssessments.size, 1);
});

test("Initial Assessment UPSERT replaces corrected data for the same Lead", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  await harness.postInitialAssessment(validInitialAssessment());
  const correctedAnswers = { ...initialAssessmentAnswers, current_occupation: "Registered Nurse" };
  const corrected = validInitialAssessment({
    category: "gsm_working_visa",
    stage: "pre_consultation",
    assessment_answers: correctedAnswers,
    collected_at: "2026-12-17T07:00:00.000Z",
  });
  const response = await harness.postInitialAssessment(corrected);

  assert.equal(response.status, 200);
  assert.equal(harness.calls.filter((call) => call.sql.includes("INSERT INTO initial_assessments")).length, 2);
  assert.equal(harness.initialAssessments.size, 1);
  assert.equal(harness.initialAssessments.get("82800601").category, "gsm_working_visa");
  assert.equal(harness.initialAssessments.get("82800601").assessment_answers.current_occupation, "Registered Nurse");
});

test("Acuity mencocokkan email ke Lead dari consultation_bookings", async (t) => {
  const harness = await createHarness({
    bookings: [{
      id: "82800601",
      name: "Hilyah Example",
      email: "hilyah@example.com",
    }],
  });
  t.after(() => harness.close());

  const response = await harness.postAcuity({
    id: "acuity-email-match",
    email: "Hilyah@Example.com",
  });

  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.lead_id, "82800601");

  const insert = harness.calls.find((call) => call.sql.includes("INSERT INTO consultation_bookings"));
  assert.ok(insert);
  assert.equal(insert.params[1], "82800601");
});

test("Acuity mencocokkan nomor telepon ke Lead dari bot_contacts", async (t) => {
  const harness = await createHarness({
    botContacts: [{
      id: "82800601",
      name: "Hilyah Example",
      email: "hilyah@example.com",
      phone: "+61400000000",
    }],
  });
  t.after(() => harness.close());

  const response = await harness.postAcuity({
    id: "acuity-phone-match",
    phone: "+61 400 000 000",
  });

  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.lead_id, "82800601");

  const insert = harness.calls.find((call) => call.sql.includes("INSERT INTO consultation_bookings"));
  assert.ok(insert);
  assert.equal(insert.params[1], "82800601");
});

test("Acuity menyimpan booking tanpa menghubungkan Lead jika tidak ada kecocokan", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const response = await harness.postAcuity({
    id: "acuity-no-match",
    email: "unknown@example.com",
    phone: "+61499999999",
  });

  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.lead_id, null);

  const insert = harness.calls.find((call) => call.sql.includes("INSERT INTO consultation_bookings"));
  assert.ok(insert);
  assert.equal(insert.params[1], null);
});

test("Acuity membuat Lead baru untuk klien baru yang tidak ada di mapping lokal", async (t) => {
  let lookupParams;
  const harness = await createHarness({
    acuityLeadLookup: async (params) => {
      lookupParams = params;
      return {
        status: "MATCHED",
        created: true,
        match: { id: "82800999", name: params.name, email: params.email },
      };
    },
  });
  t.after(() => harness.close());

  const response = await harness.postAcuity({
    id: "acuity-new-client",
    first_name: "New",
    last_name: "Client",
    email: "new.client@example.com",
    phone: "+61 400 111 222",
  });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    ok: true,
    booking_id: 701,
    paid: false,
    canceled: false,
    lead_id: "82800999",
  });
  assert.deepEqual(lookupParams, {
    email: "new.client@example.com",
    phone: "+61 400 111 222",
    name: "New Client",
  });
  const insert = harness.calls.find((call) => call.sql.includes("INSERT INTO consultation_bookings"));
  assert.equal(insert.params[1], "82800999");
});

test("Acuity tidak memilih Lead secara otomatis jika kandidat ambigu", async (t) => {
  const harness = await createHarness({
    leads: [
      { ...matchingLead, LEAD_ID: "82800601" },
      { ...matchingLead, LEAD_ID: "82800602" },
    ],
  });
  t.after(() => harness.close());

  const response = await harness.postAcuity({
    id: "acuity-ambiguous",
    email: "hilyah@example.com",
  });

  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.lead_id, null);

  const insert = harness.calls.find((call) => call.sql.includes("INSERT INTO consultation_bookings"));
  assert.ok(insert);
  assert.equal(insert.params[1], null);
});

test("Granola tanpa note_id dan URL tetap tersimpan dengan NEEDS_REVIEW", async (t) => {
  const harness = await createHarness({ leads: [matchingLead] });
  t.after(() => harness.close());

  const response = await harness.postGranola({
    summary: "## Client Profile\nClient details\n## Visa Strategy\nReview options",
    client_name: "Hilyah Example",
    lead_email: "hilyah@example.com",
    visa_category: "refusal-cancellation-overstay",
  });

  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.workflow_status, "NEEDS_REVIEW");
  assert.match(body.review_reason, /tidak mengirim note_id maupun URL/i);
  assert.equal(body.matched, true);

  const insert = harness.calls.find((call) => call.sql.includes("INSERT INTO meeting_summaries"));
  assert.ok(insert, "meeting summary should be inserted");
  assert.equal(insert.params[10], null, "external_url should be null");
  assert.equal(insert.params[11], null, "external_id should be null");
  assert.equal(insert.params[12], "NEEDS_REVIEW", "workflow should require review");
});

test("Granola dengan ID eksternal dan satu Lead unik dapat berstatus NORMALIZED", async (t) => {
  const harness = await createHarness({ leads: [matchingLead] });
  t.after(() => harness.close());

  const response = await harness.postGranola({
    note_id: "granola-note-001",
    summary: "## Client Profile\nClient details\n## Visa Strategy\nReview options",
    client_name: "Hilyah Example",
    lead_email: "hilyah@example.com",
    visa_category: "refusal-cancellation-overstay",
  });

  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.workflow_status, "NORMALIZED");
  assert.equal(body.lead_id, "82800601");
  assert.equal(body.case_manager_category, "family_visa");
});

test("Granola mencocokkan kode tiket ke lead tanpa client_phone", async (t) => {
  const ticketCode = "TKT-1796629636052-509";
  const lead = {
    ...matchingLead,
    LEAD_DESCRIPTION: `[Case Ticket: ${ticketCode}]\nTicket code: ${ticketCode}\n[/Case Ticket: ${ticketCode}]`,
  };
  const harness = await createHarness({ leads: [lead] });
  t.after(() => harness.close());

  const response = await harness.postGranola({
    note_id: "granola-note-ticket-match",
    title: `Ringkasan chatbot - Hilyah Example - ${ticketCode}`,
    summary: `Case Ticket: ${ticketCode}\nPengguna mengatakan visanya ditolak.`,
    visa_category: "refusal-cancellation-overstay",
  });

  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.matched, true);
  assert.equal(body.lead_id, "82800601");

  const insert = harness.calls.find((call) => call.sql.includes("INSERT INTO meeting_summaries"));
  assert.ok(insert);
  assert.equal(insert.params[0], "82800601");
});

test("Granola mencari lead dari relasi tiket tersimpan di database", async (t) => {
  const ticketCode = "TKT-1796629636052-509";
  const harness = await createHarness({
    ticketMappings: [{
      id: "82800601",
      name: "Hilyah Kamilah",
      email: null,
    }],
  });
  t.after(() => harness.close());

  const response = await harness.postGranola({
    note_id: "granola-note-stored-ticket-match",
    title: `Ringkasan chatbot - ${ticketCode}`,
    summary: `Case Ticket: ${ticketCode}\nPengguna ingin mengajukan banding.`,
  });

  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.matched, true);
  assert.equal(body.lead_id, "82800601");

  const insert = harness.calls.find((call) => call.sql.includes("INSERT INTO meeting_summaries"));
  assert.ok(insert);
  assert.equal(insert.params[0], "82800601");
  assert.equal(insert.params[1], "Hilyah Kamilah");
});

test("Granola tidak menghubungkan kode tiket jika lebih dari satu lead cocok", async (t) => {
  const ticketCode = "TKT-1796629636052-509";
  const leadDescription = `[Case Ticket: ${ticketCode}]\n[/Case Ticket: ${ticketCode}]`;
  const harness = await createHarness({
    leads: [
      { ...matchingLead, LEAD_DESCRIPTION: leadDescription },
      { ...matchingLead, LEAD_ID: "82800602", LEAD_DESCRIPTION: leadDescription },
    ],
  });
  t.after(() => harness.close());

  const response = await harness.postGranola({
    note_id: "granola-note-ambiguous-ticket",
    summary: `Case Ticket: ${ticketCode}`,
    visa_category: "refusal-cancellation-overstay",
  });

  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.matched, false);
  assert.equal(body.lead_id, null);
});

test("Granola menolak request tanpa token sebelum query database", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  const response = await harness.postGranola({
    note_id: "granola-note-unauthorized",
    summary: "Meeting notes",
  }, null);

  assert.equal(response.status, 401);
  assert.deepEqual(harness.calls, []);
});

test("upsert SQL melindungi semua konten saat status sudah direview", async (t) => {
  const harness = await createHarness({ leads: [matchingLead] });
  t.after(() => harness.close());

  const response = await harness.postGranola({
    note_id: "granola-note-protected",
    summary: "## Client Profile\nNew source content",
    client_name: "Hilyah Example",
    lead_email: "hilyah@example.com",
    visa_category: "refusal-cancellation-overstay",
  });

  assert.equal(response.status, 200);
  const insert = harness.calls.find((call) => call.sql.includes("INSERT INTO meeting_summaries"));
  assert.ok(insert);

  for (const column of [
    "summary",
    "structured_summary",
    "source_summary",
    "title",
    "attendees",
    "personal_notes",
    "transcript",
    "external_url",
  ]) {
    assert.match(
      insert.sql,
      new RegExp(`${column} = CASE WHEN meeting_summaries\\.workflow_status IN \\('READY_FOR_LOA','MANUALLY_REVIEWED'\\)`),
      `${column} should be protected after manual review`,
    );
  }
});
