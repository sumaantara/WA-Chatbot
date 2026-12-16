import test from "node:test";
import assert from "node:assert/strict";

process.env.INSIGHTLY_API_KEY = "test-api-key";
process.env.INSIGHTLY_POD = "na1";
const { exportMeetingSummaryToInsightly } = await import("../src/lib/insightly.js");
const { buildLoaStudioDocument } = await import("../src/lib/loa-studio.js");

const summary = {
  id: 501,
  insightly_lead_id: "82800601",
  title: "Consultation summary",
  meeting_date: "2026-12-09",
  consultant_name: "Indah RMA",
  attendees: "Client and consultant",
  summary: "Discussed visa options.",
  personal_notes: "Private internal note.",
  transcript: "Private transcript.",
  external_url: "https://granola.example/notes/501",
};

function mockFetch(t, handler) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = handler;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("exports a summary as a Note on its linked Lead and updates that Note on retry", async (t) => {
  const requests = [];
  mockFetch(t, async (url, options = {}) => {
    const request = { url: String(url), ...options };
    requests.push(request);
    if (request.url.endsWith("/Leads/82800601")) {
      return jsonResponse({ LEAD_ID: 82800601 });
    }
    if (request.url.includes("/Leads/82800601/Notes") && !request.method) {
      return jsonResponse([]);
    }
    if (request.url.endsWith("/Leads/82800601/Notes") && request.method === "POST") {
      return jsonResponse({ NOTE_ID: 9001 }, 201);
    }
    if (request.url.endsWith("/Leads/82800601/Notes") && request.method === "PUT") {
      return jsonResponse({ NOTE_ID: 9001 }, 201);
    }
    throw new Error(`Unexpected Insightly request: ${request.method || "GET"} ${request.url}`);
  });

  const created = await exportMeetingSummaryToInsightly(summary);
  assert.deepEqual(created, { noteId: "9001", action: "created" });
  const createRequest = requests.find((request) => request.method === "POST");
  const note = JSON.parse(createRequest.body);
  assert.equal(note.TITLE, "Consultation summary");
  assert.match(note.BODY, /\[Dashboard Meeting Summary: 501\]/);
  assert.match(note.BODY, /Discussed visa options\./);
  assert.match(note.BODY, /https:\/\/granola\.example\/notes\/501/);
  assert.doesNotMatch(note.BODY, /Private internal note|Private transcript/);

  const updated = await exportMeetingSummaryToInsightly({
    ...summary,
    insightly_note_id: "9001",
    insightly_note_lead_id: "82800601",
  });
  assert.deepEqual(updated, { noteId: "9001", action: "updated" });
  assert.equal(requests.filter((request) => request.method === "POST").length, 1);
  assert.equal(requests.filter((request) => request.method === "PUT").length, 1);
});

test("recovers an existing Insightly Note after a lost local export record", async (t) => {
  const requests = [];
  let createdNote;
  mockFetch(t, async (url, options = {}) => {
    const request = { url: String(url), ...options };
    requests.push(request);
    if (request.url.endsWith("/Leads/82800601")) {
      return jsonResponse({ LEAD_ID: 82800601 });
    }
    if (request.url.includes("/Leads/82800601/Notes") && !request.method) {
      return jsonResponse(createdNote ? [createdNote] : []);
    }
    if (request.url.endsWith("/Leads/82800601/Notes") && request.method === "POST") {
      createdNote = { ...JSON.parse(request.body), NOTE_ID: 9002 };
      return jsonResponse(createdNote, 201);
    }
    if (request.url.endsWith("/Leads/82800601/Notes") && request.method === "PUT") {
      return jsonResponse({ NOTE_ID: 9002 }, 201);
    }
    throw new Error(`Unexpected Insightly request: ${request.method || "GET"} ${request.url}`);
  });

  assert.deepEqual(await exportMeetingSummaryToInsightly(summary), {
    noteId: "9002",
    action: "created",
  });
  assert.deepEqual(await exportMeetingSummaryToInsightly(summary), {
    noteId: "9002",
    action: "updated",
  });
  assert.equal(requests.filter((request) => request.method === "POST").length, 1);
});

test("does not export an unlinked summary", async () => {
  await assert.rejects(
    exportMeetingSummaryToInsightly({ ...summary, insightly_lead_id: null }),
    /dihubungkan ke Lead Insightly/
  );
});

test("prefills an editable LOA draft without exposing meeting notes as client advice", () => {
  const source = "</script><script>alert('x')</script>";
  const html = buildLoaStudioDocument("<html><body></body></html>", {
    lead_name: "Client <Example>",
    lead_email: "client@example.com",
    meeting_date: "2026-12-09",
    consultant_name: "Indah RMA",
    summary: source,
    source: "granola",
    case_manager_category: "family_visa",
  });

  assert.match(html, /"teamCode":"FM"/);
  assert.match(html, /setApplicantField\("Full name", data\.clientName\)/);
  assert.match(html, /setField\("v8RawNotes", data\.meetingSummary\)/);
  assert.doesNotMatch(html, /<\/script><script>alert\('x'\)<\/script>/);
  assert.match(html, /\\u003c\/script\\u003e/);
  assert.match(html, /09 Dec 2026/);
});

test("adds safe dashboard save and RMA finalization controls to a saved LOA case", () => {
  const caseData = {
    schema: "ONEderlandDocumentStudio",
    version: 8,
    fields: { v8RawNotes: "</script><script>alert('x')</script>" },
  };
  const html = buildLoaStudioDocument("<html><body><div class=\"adminbtns\"></div></body></html>", {}, {
    caseData,
    saveUrl: "/leads/42/loa/9/draft",
    finalizeUrl: "/leads/42/loa/9/finalize",
  });

  assert.match(html, /window\.restoreCase\(settings\.caseData\)/);
  assert.match(html, /\/leads\/42\/loa\/9\/draft/);
  assert.match(html, /\/leads\/42\/loa\/9\/finalize/);
  assert.match(html, /response\.headers\.get\("content-type"\)/);
  assert.match(html, /draft belum tersimpan/);
  assert.match(html, /Setujui & finalkan/);
  assert.doesNotMatch(html, /<\/script><script>alert\('x'\)<\/script>/);
  assert.match(html, /\\u003c\/script\\u003e/);
});

test("restores finalized LOA cases in a read-only viewer with document export available", () => {
  const html = buildLoaStudioDocument("<html><body><div class=\"adminbtns\"></div></body></html>", {}, {
    caseData: { schema: "ONEderlandDocumentStudio", version: 8, fields: {} },
    finalized: true,
  });

  assert.match(html, /"finalized":true/);
  assert.match(html, /approvedFingerprint = window\.caseFingerprint\(\)/);
  assert.match(html, /LOA final tersimpan/);
  assert.match(html, /Print \/ Save PDF/);
  assert.ok(html.indexOf("status.textContent = \"LOA final tersimpan") < html.indexOf("makeButton(settings.caseData ?"));
});

test("rejects LOA templates without a closing body tag", () => {
  assert.throws(
    () => buildLoaStudioDocument("<html></html>", {}),
    /missing its closing body tag/
  );
});

test("injects LOA prefill before the actual body close, not one inside a script string", () => {
  const template = '<html><body><script>const wordHtml = "<body></body>";</script></body></html>';
  const html = buildLoaStudioDocument(template, {});
  const originalScriptClose = html.indexOf("</script>");
  const prefill = html.indexOf("const data =");
  const bodyClose = html.lastIndexOf("</body>");

  assert.ok(originalScriptClose < prefill);
  assert.ok(prefill < bodyClose);
});
