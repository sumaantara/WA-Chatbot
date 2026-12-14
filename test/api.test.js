import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { createServer } from "node:http";

import { createApiRouter } from "../src/routes/api.js";

async function createHarness({ leads = [], botContacts = [], bookings = [], ticketMappings = [] } = {}) {
  const calls = [];
  const app = express();
  app.use("/api", createApiRouter({
    pool: { testing: true },
    integrationToken: "granola-test-token",
    loadLeads: async () => ({ leads }),
    query: async (sql, params = []) => {
      calls.push({ sql, params });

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
  };
}

const matchingLead = {
  LEAD_ID: "82800601",
  FIRST_NAME: "Hilyah",
  LAST_NAME: "Example",
  EMAIL: "hilyah@example.com",
  PHONE: "+61400000000",
};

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
