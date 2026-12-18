import test from "node:test";
import assert from "node:assert/strict";
import {
  buildGranolaTitle,
  classifyCaseManagerCategory,
  extractCaseTicketCodes,
  normalizeName,
  resolveUniqueMatch,
  structureGranolaSummary,
} from "../src/lib/granola.js";
import { buildLoaPreview } from "../src/lib/loa.js";
import { enrichDashboardLeads } from "../src/lib/data.js";

test("Ticket 13 category maps refusal/cancellation/overstay to family_visa", () => {
  assert.equal(classifyCaseManagerCategory("refusal-cancellation-overstay"), "family_visa");
});

test("student and unknown categories stay unassigned", () => {
  assert.equal(classifyCaseManagerCategory("student"), null);
  assert.equal(classifyCaseManagerCategory("unmapped-category"), null);
});

test("title uses RMA, client and consultation date", () => {
  assert.equal(
    buildGranolaTitle({ rmaName: "Indah Melindasari", clientName: "Hilyah Kamilah", meetingDate: "2026-12-09" }),
    "Indah Melindasari_Hilyah Kamilah_2026-12-09"
  );
});

test("name normalization handles case and punctuation", () => {
  assert.equal(normalizeName("Hilyah  Kamilah"), normalizeName("hilyah-kamilah"));
});

test("ticket codes are extracted uniquely from Granola note fields", () => {
  assert.deepEqual(
    extractCaseTicketCodes("TKT-1796629636052-509", "case tkt-1796629636052-509"),
    ["tkt-1796629636052-509"],
  );
});

test("only one distinct Lead can be auto-matched", () => {
  const unique = resolveUniqueMatch([{ id: 82800601, name: "Hilyah" }, { id: "82800601", email: "h@example.test" }]);
  assert.equal(unique.status, "MATCHED");
  assert.equal(unique.match.id, "82800601");

  const ambiguous = resolveUniqueMatch([{ id: 1 }, { id: 2 }]);
  assert.equal(ambiguous.status, "NEEDS_REVIEW");
  assert.equal(ambiguous.match, null);
});

test("summary always has four headings and does not invent missing section content", () => {
  const result = structureGranolaSummary("## Visa Strategy\nConsider subclass 482.");
  assert.match(result, /## Client Profile/);
  assert.match(result, /## Visa Strategy\nConsider subclass 482\./);
  assert.match(result, /## Risk\/Compliance/);
  assert.match(result, /## Scope of Advice/);
  assert.equal((result.match(/Belum tersedia dalam ringkasan sumber\./g) || []).length, 3);
});

test("unstructured chatbot notes remain visible as source notes", () => {
  const source = "Case Ticket: TKT-1796629636052-509\nPengguna ingin mengajukan banding.";
  assert.equal(structureGranolaSummary(source), `## Source Notes\n${source}`);
});

test("meeting summary becomes the stage only after the client has paid", () => {
  const rawLead = {
    LEAD_ID: "82800601",
    FIRST_NAME: "Hilyah",
    LAST_NAME: "Example",
    EMAIL: "hilyah@example.com",
  };
  const summary = {
    id: 501,
    insightly_lead_id: "82800601",
  };
  const unpaid = enrichDashboardLeads(
    [rawLead],
    { contacts: [], bookings: [{ id: 701, insightly_lead_id: "82800601", paid: false, canceled: false }], summaries: [summary] }
  )[0];
  assert.equal(unpaid.stage, "booked");
  assert.equal(unpaid.meetingSummaryReady, false);

  const paid = enrichDashboardLeads(
    [rawLead],
    { contacts: [], bookings: [{ id: 701, insightly_lead_id: "82800601", paid: true, canceled: false }], summaries: [summary] }
  )[0];
  assert.equal(paid.stage, "summary");
  assert.equal(paid.meetingSummaryReady, true);
});

test("LOA preview uses only supplied meeting details and flags missing information", () => {
  const preview = buildLoaPreview({
    lead_name: "Hilyah Example",
    consultant_name: "Indah RMA",
    meeting_date: "2026-12-09",
    case_manager_category: "family_visa",
    structured_summary: [
      "## Client Profile",
      "Client is currently in Australia.",
      "## Visa Strategy",
      "Discussed partner visa options.",
      "## Risk/Compliance",
      "Previous refusal needs review.",
      "## Scope of Advice",
      "Initial consultation only.",
    ].join("\n"),
  });

  assert.equal(preview.clientName, "Hilyah Example");
  assert.equal(preview.category, "Family visa");
  assert.equal(preview.sections[1].content, "Discussed partner visa options.");
  assert.deepEqual(preview.missingItems, []);
});

test("LOA preview does not invent absent advice and flags incomplete details", () => {
  const preview = buildLoaPreview({
    structured_summary: "## Visa Strategy\nBelum tersedia dalam ringkasan sumber.",
  });

  assert.equal(preview.clientName, "Perlu dikonfirmasi");
  assert.equal(preview.sections[1].content, "Belum tersedia dalam ringkasan sumber.");
  assert.ok(preview.missingItems.length > 0);
  assert.ok(preview.missingItems.some((item) => item.includes("Nama RMA")));
});
