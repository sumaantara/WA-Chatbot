// Endpoint integrasi (dipanggil Zapier, BUKAN dibuka di browser):
//   POST /api/granola  -> meeting summary dari Granola (trigger "Note Added to
//                         Granola Folder" / "Note Shared to Zapier")
//   POST /api/acuity   -> booking & status bayar dari Acuity (trigger
//                         "New Appointment" / "Appointment Rescheduled" /
//                         "Appointment Canceled")
//   POST /api/initial-assessments -> jawaban assessment chatbot, terpisah dari
//                                   Meeting Summary dan LOA
//   GET  /api/health   -> cek dashboard hidup (tanpa token)
//
// Granola/Acuity memakai INTEGRATION_TOKEN lewat Bearer, X-Api-Key, atau query.
// Initial Assessment memakai ASSESSMENT_DASHBOARD_TOKEN lewat Bearer saja.

import crypto from "node:crypto";
import express from "express";
import { query, pool } from "../lib/db.js";
import { loadLeads } from "../lib/data.js";
import { normEmail, normPhone, extractEmails } from "../lib/match.js";
import { buildGranolaTitle, classifyCaseManagerCategory, extractCaseTicketCodes, normalizeName, resolveUniqueMatch, structureGranolaSummary } from "../lib/granola.js";
import { exportInitialAssessmentToInsightly, findOrCreateAcuityLead } from "../lib/insightly.js";

const INITIAL_ASSESSMENT_CATEGORIES = new Set(["family_visa", "gsm_working_visa"]);
const INITIAL_ASSESSMENT_STAGES = new Set(["pre_payment", "payment", "pre_consultation"]);
const INITIAL_ASSESSMENT_ANSWER_FIELDS = [
  "full_name",
  "date_of_birth_or_age",
  "current_location",
  "nationality_citizenship",
  "marital_status",
  "children",
  "previous_relationship",
  "health_issue",
  "character_issue",
  "family_whereabouts",
  "relatives_partners_in_australia",
  "australian_visa",
  "arrival_date",
  "breach_of_visa_conditions",
  "visa_refusal",
  "visa_cancellation",
  "overstay",
  "immigration_travel_history",
  "current_occupation",
  "occupation_preference",
  "english_test",
  "english_test_type",
  "english_test_date",
  "previous_australian_company_sponsorship",
  "skills_assessment",
  "education_history",
  "work_experience",
];
const INITIAL_ASSESSMENT_BODY_FIELDS = [
  "lead_id",
  "category",
  "stage",
  "assessment_answers",
  "missing_fields",
  "collected_at",
];

function isIsoTimestamp(value) {
  if (typeof value !== "string") return false;
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!match) return false;

  const date = new Date(`${match[1]}T00:00:00.000Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== match[1]) return false;
  if (Number(match[2]) > 23 || Number(match[3]) > 59 || Number(match[4]) > 59) return false;
  if (match[5] !== "Z") {
    const [offsetHours, offsetMinutes] = match[5].slice(1).split(":").map(Number);
    if (offsetHours > 23 || offsetMinutes > 59) return false;
  }
  return Number.isFinite(Date.parse(value));
}

function validateInitialAssessment(body) {
  const errors = [];
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { errors: ["Body harus berupa object JSON."] };
  }

  for (const field of INITIAL_ASSESSMENT_BODY_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(body, field)) errors.push(`Field '${field}' wajib diisi.`);
  }
  if (Object.keys(body).some((field) => !INITIAL_ASSESSMENT_BODY_FIELDS.includes(field))) {
    errors.push("Body berisi field yang tidak didukung.");
  }

  if (typeof body.lead_id !== "string" || !body.lead_id.trim()) {
    errors.push("Field 'lead_id' harus berupa string yang tidak kosong.");
  }
  if (!INITIAL_ASSESSMENT_CATEGORIES.has(body.category)) {
    errors.push("Field 'category' harus 'family_visa' atau 'gsm_working_visa'.");
  }
  if (!INITIAL_ASSESSMENT_STAGES.has(body.stage)) {
    errors.push("Field 'stage' harus 'pre_payment', 'payment', atau 'pre_consultation'.");
  }

  const answers = body.assessment_answers;
  if (!answers || typeof answers !== "object" || Array.isArray(answers)) {
    errors.push("Field 'assessment_answers' harus berupa object.");
  } else {
    for (const field of INITIAL_ASSESSMENT_ANSWER_FIELDS) {
      if (!Object.prototype.hasOwnProperty.call(answers, field)) {
        errors.push(`Field 'assessment_answers.${field}' wajib diisi.`);
      } else if (typeof answers[field] !== "string" || !answers[field].trim()) {
        errors.push(`Field 'assessment_answers.${field}' harus berupa string yang tidak kosong.`);
      }
    }
    if (Object.keys(answers).some((field) => !INITIAL_ASSESSMENT_ANSWER_FIELDS.includes(field))) {
      errors.push("'assessment_answers' berisi field yang tidak didukung.");
    }
  }

  if (!Array.isArray(body.missing_fields)) {
    errors.push("Field 'missing_fields' harus berupa array.");
  } else if (body.missing_fields.length > 0) {
    errors.push("Field 'missing_fields' harus kosong sebelum assessment dikirim.");
  }

  if (!isIsoTimestamp(body.collected_at)) {
    errors.push("Field 'collected_at' harus berupa timestamp ISO 8601 valid dengan zona waktu.");
  }

  if (errors.length) return { errors };
  return {
    errors,
    payload: {
      lead_id: body.lead_id.trim(),
      category: body.category,
      stage: body.stage,
      assessment_answers: Object.fromEntries(
        INITIAL_ASSESSMENT_ANSWER_FIELDS.map((field) => [field, answers[field].trim()])
      ),
      missing_fields: [],
      collected_at: new Date(body.collected_at).toISOString(),
    },
  };
}

/**
 * Membuat API router dengan dependency yang bisa diganti saat pengujian.
 * Default tetap memakai koneksi database dan sumber Lead produksi.
 */
export function createApiRouter({
  query: dbQuery = query,
  pool: dbPool = pool,
  loadLeads: getLeads = loadLeads,
  findOrCreateAcuityLead: acuityLeadLookup = findOrCreateAcuityLead,
  integrationToken = () => process.env.INTEGRATION_TOKEN,
  assessmentToken = () => process.env.ASSESSMENT_DASHBOARD_TOKEN,
  requireHttps = () => process.env.NODE_ENV === "production",
} = {}) {
  const router = express.Router();

  async function syncInitialAssessmentNote(assessment, booking) {
    const managerCategory = assessment.category === "gsm_working_visa" ? "working_visa" : "family_visa";
    const managersResult = await dbQuery(
      "SELECT display_name FROM dashboard_users WHERE role = 'case_manager' AND is_active = true AND case_manager_category = $1 ORDER BY id",
      [managerCategory]
    );
    if (managersResult.rows.length !== 1) {
      throw new Error(`Harus ada tepat satu Case Manager aktif untuk kategori ${managerCategory}; ditemukan ${managersResult.rows.length}.`);
    }
    return exportInitialAssessmentToInsightly(assessment, {
      caseManagerName: managersResult.rows[0].display_name,
      rmaName: booking.rma_name,
      appointmentAt: booking.appointment_at,
    });
  }

const OWN_DOMAINS = (process.env.COMPANY_EMAIL_DOMAINS || "onederland.com.au,onederland.com")
  .split(",")
  .map((d) => d.trim().toLowerCase())
  .filter(Boolean);

function tokensMatch(a, b) {
  const ba = Buffer.from(String(a || ""));
  const bb = Buffer.from(String(b || ""));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function requireToken(req, res, next) {
  const expected = typeof integrationToken === "function" ? integrationToken() : integrationToken;
  if (!expected) {
    return res.status(503).json({ ok: false, error: "INTEGRATION_TOKEN belum diisi di environment dashboard." });
  }
  const header = req.get("authorization") || "";
  const given = header.startsWith("Bearer ") ? header.slice(7) : req.get("x-api-key") || req.query.token;
  if (!tokensMatch(given, expected)) {
    return res.status(401).json({ ok: false, error: "Token salah atau tidak ada." });
  }
  if (!dbPool) return res.status(503).json({ ok: false, error: "DATABASE_URL belum diisi." });
  next();
}

function requireAssessmentToken(req, res, next) {
  const expected = typeof assessmentToken === "function" ? assessmentToken() : assessmentToken;
  if (!expected) {
    return res.status(503).json({ ok: false, error: "ASSESSMENT_DASHBOARD_TOKEN belum dikonfigurasi." });
  }
  const authorization = req.get("authorization") || "";
  const match = /^Bearer ([^\s]+)$/i.exec(authorization);
  if (!match || !tokensMatch(match[1], expected)) {
    return res.status(401).json({ ok: false, error: "Autentikasi Bearer gagal." });
  }
  if (!dbPool) return res.status(503).json({ ok: false, error: "DATABASE_URL belum diisi." });
  next();
}

function requireAssessmentHttps(req, res, next) {
  const httpsRequired = typeof requireHttps === "function" ? requireHttps() : requireHttps;
  if (httpsRequired && !req.secure) {
    return res.status(426).json({ ok: false, error: "Endpoint hanya menerima koneksi HTTPS." });
  }
  next();
}

// Zapier kadang mengirim nama field dengan gaya berbeda (snake_case,
// camelCase, atau label dengan spasi) -- ambil nilai pertama yang ada.
function pick(body, ...names) {
  for (const name of names) {
    const variants = [name, name.toLowerCase(), name.replace(/_([a-z])/g, (_, c) => c.toUpperCase()), name.replace(/_/g, " ")];
    for (const v of variants) {
      const val = body[v];
      if (val !== undefined && val !== null && String(val).trim() !== "") return val;
    }
  }
  return null;
}

function asText(value) {
  if (value == null) return null;
  if (Array.isArray(value)) return value.map(asText).filter(Boolean).join(", ");
  if (typeof value === "object") {
    const name = value.name || value.full_name || "";
    const email = value.email || "";
    return [name, email && `<${email}>`].filter(Boolean).join(" ") || JSON.stringify(value);
  }
  return String(value);
}

function toTimestamp(value) {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function toNumber(value) {
  if (value == null || value === "") return null;
  const n = Number(String(value).replace(/[^0-9.-]/g, ""));
  return Number.isNaN(n) ? null : n;
}

function isOwnEmail(email) {
  return OWN_DOMAINS.some((d) => email.endsWith(`@${d}`));
}

/**
 * Cari lead Insightly (dari bot WA) lewat email, telepon, nama, atau kode tiket.
 * Urutan: lead Insightly -> booking yang sudah terhubung -> kontak bot.
 */
async function findLeadFor({ emails = [], phone = null, clientName = null, caseTicketCodes = [] }) {
  const keys = [...new Set(emails.map(normEmail).filter(Boolean))];
  const phoneKey = normPhone(phone);
  const nameKey = normalizeName(clientName);
  const ticketCodes = [...new Set(caseTicketCodes.map((code) => String(code).toLowerCase()))];
  if (!keys.length && !phoneKey && !nameKey && !ticketCodes.length) {
    return resolveUniqueMatch([]);
  }

  if (ticketCodes.length) {
    const ticketResult = await dbQuery(
      `SELECT COALESCE(ticket.insightly_lead_id, bot_contact.insightly_lead_id) AS id,
              bot_contact.name,
              bot_contact.email
       FROM case_tickets AS ticket
       LEFT JOIN bot_contacts AS bot_contact ON bot_contact.jid = ticket.contact_jid
       WHERE lower(ticket.ticket_code) = ANY($1)
         AND ticket.deleted_at IS NULL
         AND COALESCE(ticket.insightly_lead_id, bot_contact.insightly_lead_id) IS NOT NULL`,
      [ticketCodes]
    );
    const ticketMatch = resolveUniqueMatch(ticketResult.rows);
    if (ticketMatch.candidates.length) {
      return ticketMatch.status === "MATCHED"
        ? { ...ticketMatch, ...ticketMatch.match }
        : ticketMatch;
    }
  }

  const candidates = [];
  const { leads } = await getLeads();
  for (const lead of leads) {
    const emailMatch = keys.includes(normEmail(lead.EMAIL));
    const phoneMatch = phoneKey && normPhone(lead.PHONE) === phoneKey;
    const nameMatch = nameKey && normalizeName([lead.FIRST_NAME, lead.LAST_NAME].filter(Boolean).join(" ")) === nameKey;
    const leadDescription = String(lead.LEAD_DESCRIPTION || "").toLowerCase();
    const ticketMatch = ticketCodes.some((code) => leadDescription.includes(`[case ticket: ${code}]`));
    if (emailMatch || phoneMatch || nameMatch || ticketMatch) {
      candidates.push({
        id: String(lead.LEAD_ID),
        name: [lead.FIRST_NAME, lead.LAST_NAME].filter(Boolean).join(" "),
        email: lead.EMAIL || null,
      });
    }
  }

  const contactResult = await dbQuery(
    "SELECT insightly_lead_id AS id, name, email, phone FROM bot_contacts WHERE insightly_lead_id IS NOT NULL"
  );
  for (const row of contactResult.rows) {
    const emailMatch = keys.includes(normEmail(row.email));
    const phoneMatch = phoneKey && normPhone(row.phone) === phoneKey;
    const nameMatch = nameKey && normalizeName(row.name) === nameKey;
    if (emailMatch || phoneMatch || nameMatch) {
      candidates.push({ id: String(row.id), name: row.name, email: row.email || null });
    }
  }
  if (keys.length) {
    const bookingResult = await dbQuery(
      "SELECT insightly_lead_id AS id, client_name AS name, email FROM consultation_bookings WHERE insightly_lead_id IS NOT NULL AND lower(email) = ANY($1)",
      [keys]
    );
    for (const row of bookingResult.rows) candidates.push({ id: String(row.id), name: row.name, email: row.email });
  }
  const matchResult = resolveUniqueMatch(candidates);
  return matchResult.status === "MATCHED" ? { ...matchResult, ...matchResult.match } : matchResult;
}

router.post(
  "/initial-assessments",
  requireAssessmentToken,
  requireAssessmentHttps,
  (req, res, next) => {
    if (!req.is("application/json")) {
      return res.status(400).json({ ok: false, error: "Content-Type harus application/json." });
    }
    next();
  },
  express.json({ limit: "256kb" }),
  async (req, res) => {
    const { errors, payload } = validateInitialAssessment(req.body);
    if (errors.length) {
      return res.status(400).json({ ok: false, error: "Payload Initial Assessment tidak valid.", details: errors });
    }

    try {
      const result = await dbQuery(
        `INSERT INTO initial_assessments
           (lead_id, category, stage, assessment_answers, missing_fields, collected_at)
         VALUES ($1, $2, $3, $4::jsonb, $5::text[], $6::timestamptz)
         ON CONFLICT (lead_id) DO UPDATE SET
           category = EXCLUDED.category,
           stage = EXCLUDED.stage,
           assessment_answers = EXCLUDED.assessment_answers,
           missing_fields = EXCLUDED.missing_fields,
           collected_at = EXCLUDED.collected_at,
           updated_at = now()
         RETURNING lead_id`,
        [
          payload.lead_id,
          payload.category,
          payload.stage,
          JSON.stringify(payload.assessment_answers),
          payload.missing_fields,
          payload.collected_at,
        ]
      );
      if (!result.rows[0]) throw new Error("Initial Assessment upsert returned no row.");
      const bookingResult = await dbQuery(
        `SELECT rma_name, appointment_at FROM consultation_bookings
         WHERE insightly_lead_id = $1 AND canceled = false
         ORDER BY appointment_at DESC NULLS LAST, updated_at DESC LIMIT 1`,
        [result.rows[0].lead_id]
      );
      let noteAction = "waiting_for_booking";
      if (bookingResult.rows[0]) {
        try {
          noteAction = (await syncInitialAssessmentNote(payload, bookingResult.rows[0])).action;
        } catch (err) {
          console.error("[api/initial-assessments] Assessment tersimpan, sinkronisasi Note gagal:", err.message);
          return res.status(502).json({ ok: false, stored: true, lead_id: result.rows[0].lead_id, error: "Assessment tersimpan, tetapi Note Insightly gagal dibuat/diperbarui." });
        }
      }
      res.status(200).json({ ok: true, lead_id: result.rows[0].lead_id, updated: true, insightly_note: noteAction });
    } catch {
      console.error("[api/initial-assessments] Penyimpanan Initial Assessment gagal.");
      res.status(500).json({ ok: false, error: "Gagal menyimpan Initial Assessment." });
      return;
    }

  }
);

router.use(express.json({ limit: "5mb" }));
router.use(express.urlencoded({ extended: true, limit: "5mb" }));

router.get("/health", (req, res) => {
  res.json({ ok: true, time: new Date().toISOString() });
});

// ---------------------------------------------------------------------------
// Granola -> meeting summary
// ---------------------------------------------------------------------------
router.post("/granola", requireToken, async (req, res) => {
  try {
    const body = req.body || {};
    const sourceSummary = asText(pick(body, "summary", "enhanced_notes", "notes_markdown"));
    const personalNotes = asText(pick(body, "personal_notes", "my_notes", "notes"));
    const transcript = asText(pick(body, "transcript"));
    const noteTitle = asText(pick(body, "title", "note_title"));
    if (!sourceSummary && !personalNotes) {
      return res.status(400).json({ ok: false, error: "Field 'summary' kosong -- petakan field Summary dari Granola di Zapier." });
    }

    const attendees = asText(pick(body, "attendees", "attendee_emails", "participants"));
    const creatorEmail = normEmail(pick(body, "creator_email"));
    // Zapier should send the connected Granola account explicitly. Creator email
    // is a safe fallback when Granola uses that account as the note creator.
    const sourceAccountEmail = normEmail(pick(body, "source_account_email", "granola_account_email")) || creatorEmail || "unknown";
    const creatorName = asText(pick(body, "creator_name", "creator", "rma_name", "consultant_name"));
    const clientName = asText(pick(body, "client_name", "lead_name"));
    const noteUrl = asText(pick(body, "link", "note_url", "url"));
    const noteId = asText(pick(body, "note_id", "id")) || noteUrl || null;
    const meetingAt = toTimestamp(pick(body, "meeting_date", "start_time", "calendar_event_start", "start"));
    const meetingDate = meetingAt ? meetingAt.slice(0, 10) : new Date().toISOString().slice(0, 10);
    const explicitEmail = normEmail(pick(body, "lead_email", "client_email"));
    const phone = asText(pick(body, "client_phone", "lead_phone", "phone"));
    const visaCategory = asText(pick(body, "visa_category", "case_category"));

    const candidateEmails = [
      ...(explicitEmail ? [explicitEmail] : []),
      ...extractEmails(attendees).filter((email) => email !== creatorEmail && !isOwnEmail(email)),
    ];
    const caseTicketCodes = extractCaseTicketCodes(sourceSummary, personalNotes, transcript, noteTitle);
    const matchResult = await findLeadFor({ emails: candidateEmails, phone, clientName, caseTicketCodes });
    const lead = matchResult.status === "MATCHED" ? matchResult.match : null;
    const caseManagerCategory = classifyCaseManagerCategory(visaCategory);
    const missingExternalId = !noteId;

    const workflowStatus =
      !missingExternalId && lead && caseManagerCategory
        ? "NORMALIZED"
        : "NEEDS_REVIEW";

    const reviewReason = missingExternalId
      ? "Granola tidak mengirim note_id maupun URL; identitas catatan perlu ditinjau."
      : !lead
        ? matchResult.reason
        : !caseManagerCategory
          ? `Kategori case manager belum terpetakan: ${visaCategory || "kosong"}`
          : null;

    const title = buildGranolaTitle({
      rmaName: creatorName ? creatorName.replace(/\s*<[^>]*>\s*/g, "").trim() : null,
      clientName: lead?.name || clientName,
      meetingDate,
      fallbackTitle: noteTitle,
    });
    const structuredSummary = structureGranolaSummary(sourceSummary || personalNotes);

    const result = await dbQuery(
      `INSERT INTO meeting_summaries
         (insightly_lead_id, lead_name, lead_email, meeting_date, consultant_name, summary,
          source, title, attendees, personal_notes, transcript, external_url, external_id,
          workflow_status, review_reason, case_manager_category, source_summary, structured_summary, source_account_email)
       VALUES ($1,$2,$3,$4,$5,$6,'granola',$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
       ON CONFLICT (source, source_account_email, external_id) WHERE external_id IS NOT NULL DO UPDATE SET
         summary = CASE WHEN meeting_summaries.workflow_status IN ('READY_FOR_LOA','MANUALLY_REVIEWED') THEN meeting_summaries.summary ELSE EXCLUDED.summary END,
         structured_summary = CASE WHEN meeting_summaries.workflow_status IN ('READY_FOR_LOA','MANUALLY_REVIEWED') THEN meeting_summaries.structured_summary ELSE EXCLUDED.structured_summary END,
         source_summary = CASE WHEN meeting_summaries.workflow_status IN ('READY_FOR_LOA','MANUALLY_REVIEWED') THEN meeting_summaries.source_summary ELSE COALESCE(EXCLUDED.source_summary, meeting_summaries.source_summary) END,
         title = CASE WHEN meeting_summaries.workflow_status IN ('READY_FOR_LOA','MANUALLY_REVIEWED') THEN meeting_summaries.title ELSE COALESCE(EXCLUDED.title, meeting_summaries.title) END,
         attendees = CASE WHEN meeting_summaries.workflow_status IN ('READY_FOR_LOA','MANUALLY_REVIEWED') THEN meeting_summaries.attendees ELSE COALESCE(EXCLUDED.attendees, meeting_summaries.attendees) END,
         personal_notes = CASE WHEN meeting_summaries.workflow_status IN ('READY_FOR_LOA','MANUALLY_REVIEWED') THEN meeting_summaries.personal_notes ELSE COALESCE(EXCLUDED.personal_notes, meeting_summaries.personal_notes) END,
         transcript = CASE WHEN meeting_summaries.workflow_status IN ('READY_FOR_LOA','MANUALLY_REVIEWED') THEN meeting_summaries.transcript ELSE COALESCE(EXCLUDED.transcript, meeting_summaries.transcript) END,
         external_url = CASE WHEN meeting_summaries.workflow_status IN ('READY_FOR_LOA','MANUALLY_REVIEWED') THEN meeting_summaries.external_url ELSE COALESCE(EXCLUDED.external_url, meeting_summaries.external_url) END,
         insightly_lead_id = COALESCE(meeting_summaries.insightly_lead_id, EXCLUDED.insightly_lead_id),
         lead_name = COALESCE(meeting_summaries.lead_name, EXCLUDED.lead_name),
         lead_email = COALESCE(meeting_summaries.lead_email, EXCLUDED.lead_email),
         workflow_status = CASE WHEN meeting_summaries.workflow_status IN ('READY_FOR_LOA','MANUALLY_REVIEWED') THEN meeting_summaries.workflow_status ELSE EXCLUDED.workflow_status END,
         review_reason = CASE WHEN meeting_summaries.workflow_status IN ('READY_FOR_LOA','MANUALLY_REVIEWED') THEN meeting_summaries.review_reason ELSE EXCLUDED.review_reason END,
         case_manager_category = COALESCE(meeting_summaries.case_manager_category, EXCLUDED.case_manager_category),
         updated_at = now()
       RETURNING id, insightly_lead_id, workflow_status, review_reason, case_manager_category`,
      [
        lead?.id || null,
        lead?.name || clientName || null,
        lead?.email || explicitEmail || candidateEmails[0] || null,
        meetingDate,
        creatorName ? creatorName.replace(/\s*<[^>]*>\s*/g, "").trim() : null,
        structuredSummary,
        title,
        attendees,
        personalNotes,
        transcript,
        noteUrl,
        noteId,
        workflowStatus,
        reviewReason,
        caseManagerCategory,
        sourceSummary || personalNotes,
        structuredSummary,
        sourceAccountEmail,
      ]
    );

    const row = result.rows[0];
    console.log(`[api/granola] Summary "${title}" diterima (id ${row.id}) -- status=${row.workflow_status}.`);
    res.json({
      ok: true,
      summary_id: row.id,
      matched: Boolean(row.insightly_lead_id),
      lead_id: row.insightly_lead_id,
      workflow_status: row.workflow_status,
      review_reason: row.review_reason,
      case_manager_category: row.case_manager_category,
      ticket_linked: false,
      matching_candidates: matchResult.candidates.length,
    });
  } catch (err) {
    console.error("[api/granola] Error:", err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ---------------------------------------------------------------------------
// Acuity -> booking & status bayar// ---------------------------------------------------------------------------
// Acuity -> booking & status bayar
// ---------------------------------------------------------------------------
router.post("/acuity", requireToken, async (req, res) => {
  try {
    const b = req.body || {};
    const appointmentId = asText(pick(b, "id", "appointment_id"));
    if (!appointmentId) {
      return res.status(400).json({ ok: false, error: "Field 'id' (ID appointment Acuity) wajib diisi." });
    }
    const email = normEmail(pick(b, "email"));
    const phone = asText(pick(b, "phone"));
    const name =
      asText(pick(b, "client_name", "name")) ||
      [asText(pick(b, "first_name", "firstname")), asText(pick(b, "last_name", "lastname"))].filter(Boolean).join(" ") ||
      null;
    const price = toNumber(pick(b, "price"));
    const amountPaid = toNumber(pick(b, "amount_paid", "amountpaid"));
    const paidRaw = String(pick(b, "paid") ?? "").toLowerCase();
    const paid = ["yes", "true", "1", "paid"].includes(paidRaw) || (amountPaid != null && amountPaid > 0);
    const statusRaw = String(pick(b, "status", "action", "event") ?? "").toLowerCase();
    const canceled = /cancel/.test(statusRaw) || ["true", "1", "yes"].includes(String(pick(b, "canceled", "cancelled") ?? "").toLowerCase());

    const leadMatch = await findLeadFor({ emails: email ? [email] : [], phone, clientName: name });
    let lead = leadMatch.status === "MATCHED" ? leadMatch.match : null;

    if (!lead && leadMatch.status === "NEEDS_REVIEW" && leadMatch.candidates.length === 0) {
      const acuityLeadMatch = await acuityLeadLookup({
        email,
        phone,
        name,
      });
      if (acuityLeadMatch.status === "MATCHED") {
        lead = acuityLeadMatch.match;
      }
    }

    const result = await dbQuery(
      `INSERT INTO consultation_bookings
         (source, acuity_appointment_id, insightly_lead_id, client_name, email, phone, appointment_type,
          rma_name, appointment_at, price, amount_paid, currency, paid, canceled)
       VALUES ('acuity',$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
       ON CONFLICT (acuity_appointment_id) DO UPDATE SET
         insightly_lead_id = COALESCE(consultation_bookings.insightly_lead_id, EXCLUDED.insightly_lead_id),
         client_name = COALESCE(EXCLUDED.client_name, consultation_bookings.client_name),
         email = COALESCE(EXCLUDED.email, consultation_bookings.email),
         phone = COALESCE(EXCLUDED.phone, consultation_bookings.phone),
         appointment_type = COALESCE(EXCLUDED.appointment_type, consultation_bookings.appointment_type),
         rma_name = COALESCE(EXCLUDED.rma_name, consultation_bookings.rma_name),
         appointment_at = COALESCE(EXCLUDED.appointment_at, consultation_bookings.appointment_at),
         price = COALESCE(EXCLUDED.price, consultation_bookings.price),
         amount_paid = COALESCE(EXCLUDED.amount_paid, consultation_bookings.amount_paid),
         currency = COALESCE(EXCLUDED.currency, consultation_bookings.currency),
         paid = consultation_bookings.paid OR EXCLUDED.paid,
         canceled = EXCLUDED.canceled,
         updated_at = now()
       RETURNING id, insightly_lead_id, paid, canceled, rma_name, appointment_at`,
      [
        appointmentId,
        lead?.id || null,
        name,
        email,
        phone,
        asText(pick(b, "type", "appointment_type")),
        asText(pick(b, "calendar", "rma", "rma_name")),
        toTimestamp(pick(b, "datetime", "appointment_at", "start_time")),
        price,
        amountPaid,
        asText(pick(b, "currency")),
        paid,
        canceled,
      ]
    );
    const row = result.rows[0];
    let assessmentNote = "waiting_for_assessment_or_active_booking";
    if (row.insightly_lead_id && !row.canceled) {
      const assessmentResult = await dbQuery(
        "SELECT lead_id, category, stage, assessment_answers, missing_fields, collected_at FROM initial_assessments WHERE lead_id = $1",
        [String(row.insightly_lead_id)]
      );
      const assessment = assessmentResult.rows[0];
      if (assessment) {
        const note = await syncInitialAssessmentNote(assessment, row);
        assessmentNote = note.action;
      }
    }
    console.log(
      `[api/acuity] Booking ${appointmentId} (${email || "tanpa email"}) disimpan -- paid=${row.paid}, canceled=${row.canceled}, lead=${row.insightly_lead_id || "belum terhubung"}.`
    );
    res.json({ ok: true, booking_id: row.id, paid: row.paid, canceled: row.canceled, lead_id: row.insightly_lead_id, assessment_note: assessmentNote });
  } catch (err) {
    console.error("[api/acuity] Error:", err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

router.use((err, req, res, next) => {
  if (req.path === "/initial-assessments") {
    const message = err?.type === "entity.too.large"
      ? "Ukuran payload Initial Assessment melebihi batas."
      : "Body Initial Assessment harus berupa JSON valid.";
    return res.status(400).json({ ok: false, error: message });
  }
  next(err);
});

  return router;
}

export default createApiRouter();
